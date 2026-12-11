import {
  providerDefaultBaseURL,
  providerDefaultModel,
  providerEnvKey,
  isProviderId,
  providerIsLocal,
  type HaraConfig,
  type ProviderId,
} from "../config.js";
import {
  getProfile,
  PERSONAL_ID,
  resolveActive,
  type ActiveResolution,
  type Profile,
} from "../profile/profile.js";
import { isOfficialTokenPlanOpenAIEndpoint } from "./alibaba.js";
import { isOfficialMiniMaxEndpoint } from "./minimax.js";
import {
  isOfficialVolcengineAgentPlanEndpoint,
  isOfficialVolcengineCodingPlanEndpoint,
} from "./volcengine.js";

export interface ProviderTarget {
  provider: ProviderId;
  apiKey?: string;
  baseURL?: string;
  model: string;
  /** User-owned proxy endpoint. Environment and Windows system proxy discovery still take precedence. */
  proxy?: string;
}

export interface ProviderTargetOverride {
  provider?: ProviderId;
  apiKey?: string;
  baseURL?: string;
  model?: string;
}

/** Resolve one persisted session's identity without consulting the mutable active-profile chain.
 * Personal remains backed by the live config.json view; named profiles come from profiles.json.
 * Returning null is intentional: callers must stop and ask the user to choose a replacement when a
 * session's profile was removed, rather than silently routing the old conversation through another
 * organization or the personal account. */
export function profileByIdForConfig(cfg: HaraConfig, profileId: string): Profile | null {
  if (profileId === PERSONAL_ID) {
    return {
      id: PERSONAL_ID,
      kind: "byok",
      label: "Personal",
      provider: cfg.provider,
      apiKey: cfg.apiKey,
      baseURL: cfg.baseURL,
      defaultModel: cfg.model,
      visionModel: cfg.visionModel,
      visionSource: cfg.visionSource,
      visionProvider: cfg.visionProvider,
      visionBaseURL: cfg.visionBaseURL,
      visionApiKey: cfg.visionApiKey,
    };
  }
  return getProfile(profileId) ?? null;
}

/** Resolve the identity profile for the same cwd used to load config. */
export function profileForConfig(cfg: HaraConfig): {
  profile: Profile;
  resolution: ActiveResolution;
} {
  const resolution = resolveActive(cfg.cwd);
  if (resolution.id !== PERSONAL_ID) {
    const profile = getProfile(resolution.id);
    if (profile) return { profile, resolution };
  }
  return {
    resolution: resolution.id === PERSONAL_ID
      ? resolution
      : { id: PERSONAL_ID, source: "fallback" },
    profile: profileByIdForConfig(cfg, PERSONAL_ID)!,
  };
}

/**
 * Resolve one BYOK/local transport target.
 *
 * A named Profile is an identity boundary: its vendor, credential and endpoint must not be replaced by
 * the always-populated personal/global config. Explicit HARA_* values remain one-shot overrides. The
 * personal profile and explicit auxiliary routes continue to use the merged config.
 */
export function resolveByokProviderTarget(
  cfg: HaraConfig,
  profile: Profile,
  auxiliaryOverride: boolean,
  env: NodeJS.ProcessEnv = process.env,
): ProviderTarget {
  const personalOrOverride = profile.id === "personal" || auxiliaryOverride;
  if (profile.provider && !isProviderId(profile.provider)) {
    throw new Error(`Profile "${profile.id}" has unknown provider "${profile.provider}"; select a supported provider for this profile.`);
  }
  const profileProvider: ProviderId =
    profile.provider && profile.provider !== "hara-gateway" ? profile.provider : "anthropic";
  const environmentProvider: ProviderId | undefined =
    isProviderId(env.HARA_PROVIDER) && env.HARA_PROVIDER !== "hara-gateway"
      ? env.HARA_PROVIDER
      : undefined;
  const configuredProvider: ProviderId =
    personalOrOverride
      ? (cfg.provider !== "hara-gateway" ? cfg.provider : profileProvider)
      : environmentProvider ?? profileProvider;
  const namedProviderChanged = !personalOrOverride && configuredProvider !== profileProvider;
  const baseURL = personalOrOverride
    ? cfg.baseURL ?? profile.baseURL ?? providerDefaultBaseURL(configuredProvider)
    : env.HARA_BASE_URL
      ?? (namedProviderChanged ? undefined : profile.baseURL)
      ?? providerDefaultBaseURL(configuredProvider);
  // Older Hara versions stored Token Plan as a generic OpenAI or Qwen route. Canonicalize the exact
  // official endpoint at runtime so model discovery, environment-key lookup and Desktop presentation all
  // converge on the new first-class provider without rewriting the user's private profile on read.
  const provider: ProviderId = isOfficialTokenPlanOpenAIEndpoint(baseURL)
    ? "token-plan"
    : isOfficialMiniMaxEndpoint(baseURL)
      ? "minimax-token-plan"
      : isOfficialVolcengineAgentPlanEndpoint(baseURL)
        ? "volcengine-agent-plan"
        : isOfficialVolcengineCodingPlanEndpoint(baseURL)
          ? "volcengine-coding-plan"
        : configuredProvider;
  const envKey = providerEnvKey(provider);
  const providerEnvApiKey = envKey ? env[envKey] : undefined;
  const savedProfileApiKey = profile.apiKey?.trim() || undefined;
  const candidateApiKey = personalOrOverride
    ? cfg.apiKey ?? savedProfileApiKey ?? env.HARA_API_KEY ?? providerEnvApiKey
    : env.HARA_API_KEY ?? (namedProviderChanged ? undefined : savedProfileApiKey) ?? providerEnvApiKey;
  // Ollama/LM Studio declare auth:none. Never forward a stale cloud key (including HARA_API_KEY) to a
  // loopback process that happens to occupy the configured port.
  const apiKey = providerIsLocal(provider) ? undefined : candidateApiKey;
  const profileModel = profile.model || profile.defaultModel || "";
  const model = personalOrOverride
    ? cfg.model || env.HARA_MODEL || profileModel
    : env.HARA_MODEL
      || (namedProviderChanged ? "" : profileModel)
      || providerDefaultModel(provider);
  return {
    provider,
    apiKey,
    baseURL,
    model,
    ...(cfg.proxy ? { proxy: cfg.proxy } : {}),
  };
}

/**
 * Apply an explicit runtime selection (session model, role model, router, fallback).
 *
 * A provider switch starts a fresh credential/endpoint boundary; absent fields use that provider's public
 * defaults and never inherit the previous profile's key or host.
 */
export function overrideProviderTarget(
  base: ProviderTarget,
  override: ProviderTargetOverride | undefined,
): ProviderTarget {
  if (!override) return base;
  const owns = (key: keyof ProviderTargetOverride): boolean =>
    Object.prototype.hasOwnProperty.call(override, key);
  const provider = override.provider ?? base.provider;
  const providerChanged = provider !== base.provider;
  const apiKey = providerIsLocal(provider)
    ? undefined
    : owns("apiKey")
      ? override.apiKey
      : providerChanged
        ? undefined
        : base.apiKey;
  const baseURL = owns("baseURL")
    ? override.baseURL
    : providerChanged
      ? providerDefaultBaseURL(provider)
      : base.baseURL;
  const model = owns("model") && override.model
    ? override.model
    : providerChanged
      ? providerDefaultModel(provider)
      : base.model;
  return {
    provider,
    apiKey,
    baseURL,
    model,
    ...(base.proxy ? { proxy: base.proxy } : {}),
  };
}

/** Gateway profiles own their default, while an explicit session/role model remains selectable. */
export function resolveGatewayModel(
  cfg: HaraConfig,
  profile: Profile,
  env: NodeJS.ProcessEnv = process.env,
  requestedModel?: string,
): string {
  return env.HARA_MODEL || requestedModel || profile.model || profile.defaultModel || cfg.model;
}
