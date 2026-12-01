// Shared provider construction for the interactive CLI, Desktop serve, gateway approval/judge calls, and
// connection tests. Every path must interpret auth:none/OAuth/wire-protocol targets identically.
import { providerIsLocal, type HaraConfig } from "../config.js";
import { createModelFetch, userModelFetch } from "../network/model-fetch.js";
import { getValidQwenAuth } from "./qwen-oauth.js";
import { createAnthropicProvider } from "./anthropic.js";
import { createOpenAIProvider } from "./openai.js";
import { createResponsesProvider } from "./responses.js";
import { classifyVision } from "../vision.js";
import { isOfficialTokenPlanOpenAIEndpoint } from "./alibaba.js";
import { resolvePlatform } from "./registry.js";
import {
  isOfficialVolcengineAgentPlanEndpoint,
  isOfficialVolcengineCodingPlanEndpoint,
  isVolcengineAgentPlanUnsupportedModelError,
  VOLCENGINE_AGENT_PLAN_AUTO_FALLBACK_MODEL,
} from "./volcengine.js";
import type { Provider, TurnResult } from "./types.js";
import type { ProviderTarget } from "./target.js";
import { withProviderRetry } from "./retry.js";

function emptyFailedTurn(result: TurnResult): boolean {
  return result.stop === "error"
    && result.text === ""
    && result.toolUses.length === 0
    && (result.usage?.output ?? 0) === 0;
}

/** Keep Ark's documented `auto` router as the visible model while tolerating the subset of Agent Plan
 * keys that currently accept only the stable Codex alias. The retry is intentionally narrow: it can run
 * only before any streamed output/tool call, and only for Ark's exact unsupported-model response. */
export function withVolcengineAgentPlanAutoFallback(primary: Provider, fallback: Provider, requireHttpRejection = false): Provider {
  return {
    ...primary,
    async turn(args) {
      let streamActivity = false;
      const result = await primary.turn({
        ...args,
        onActivity() {
          streamActivity = true;
          args.onActivity?.();
        },
        onText(delta) {
          if (delta) streamActivity = true;
          args.onText(delta);
        },
        onReasoning(delta) {
          if (delta) streamActivity = true;
          args.onReasoning?.(delta);
        },
      });
      if (
        args.signal?.aborted
        || streamActivity
        || !emptyFailedTurn(result)
        || (requireHttpRejection && !volcenginePlanModelRejection(result))
        || !isVolcengineAgentPlanUnsupportedModelError(result.errorMsg)
      ) {
        return result;
      }
      const recovered = await fallback.turn(args);
      if (!emptyFailedTurn(recovered) || !isVolcengineAgentPlanUnsupportedModelError(recovered.errorMsg)) {
        return recovered;
      }
      return {
        ...recovered,
        errorMsg: `${recovered.errorMsg ?? "Agent Plan rejected the compatibility model."} Verify that this is an Agent Plan dedicated API key, then choose a model enabled for the subscribed plan.`,
      };
    },
  };
}

function volcenginePlanModelRejection(result: TurnResult): boolean {
  const status = result.errorMetadata?.status;
  if (status !== 400 && status !== 404) return false;
  const detail = result.errorMsg?.replace(/^(?:[45]\d\d\s+)+/u, "");
  return /^(?:(?:the )?(?:requested |specified )?model does not support (?:the )?agent[ _-]plan\b|(?:请求|指定).{0,12}模型.{0,20}不支持.{0,12}agent[ _-]plan\b)/iu.test(detail ?? "");
}

/** Shared Ark Responses options. The Workspace wire replay requires an explicit HTTP admission
 * refusal, and the one-request settings probe omits replay entirely. */
export function createVolcenginePlanResponsesProvider(options: Parameters<typeof createResponsesProvider>[0],
  autoFallback?: "profile" | "http_rejection"): Provider {
  const responseOptions = { ...options, reasoningStyle: "volcengine_responses" as const, store: false };
  const primary = createResponsesProvider(responseOptions);
  if (!autoFallback || options.model.toLowerCase() !== "auto" || !isOfficialVolcengineAgentPlanEndpoint(options.baseURL)) return primary;
  return withVolcengineAgentPlanAutoFallback(primary,
    createResponsesProvider({ ...responseOptions, model: VOLCENGINE_AGENT_PLAN_AUTO_FALLBACK_MODEL }),
    autoFallback === "http_rejection");
}

export async function createProviderForTarget(
  target: ProviderTarget,
  reasoningEffort?: HaraConfig["reasoningEffort"],
  /** True when the engine picked `reasoningEffort` itself rather than a user or rule choosing it. Such a
   * value is advisory: an endpoint that rejects the field may be retried without it instead of failing the
   * whole call. An explicit selection is a latency/cost contract and always fails visibly. */
  options: { reasoningAdvisory?: boolean; supportsImages?: boolean } = {},
): Promise<Provider | null> {
  const { provider, apiKey, model, baseURL, proxy } = target;
  const fetch = proxy === undefined ? userModelFetch : createModelFetch(proxy);
  if (provider === "qwen-oauth") {
    const auth = await getValidQwenAuth();
    if (!auth) return null;
    return withProviderRetry(createOpenAIProvider({
      apiKey: auth.accessToken,
      baseURL: auth.baseURL,
      model,
      label: provider,
      reasoningEffort,
      supportsImages: options.supportsImages ?? classifyVision(provider, model) === "vision",
      fetch,
    }));
  }

  // The OpenAI SDK requires a non-empty constructor value even when a compatible local endpoint has no
  // authentication. This sentinel never leaves the process for cloud targets and local targets have already
  // discarded all user credentials at target resolution.
  const transportKey = apiKey ?? (providerIsLocal(provider) ? "hara-local-no-secret" : undefined);
  if (!transportKey) return null;
  const caps = resolvePlatform(provider, baseURL, undefined, model);
  const wire = caps.wireApi;
  if (wire === "anthropic") {
    return withProviderRetry(createAnthropicProvider({
      apiKey: transportKey, model, baseURL, reasoningEffort, fetch,
      supportsImages: options.supportsImages ?? classifyVision(provider, model) === "vision",
    }));
  }
  if (wire === "responses") {
    const alibabaTokenPlan = isOfficialTokenPlanOpenAIEndpoint(baseURL);
    const volcengineAgentPlan = isOfficialVolcengineAgentPlanEndpoint(baseURL);
    const volcengineCodingPlan = isOfficialVolcengineCodingPlanEndpoint(baseURL);
    const responseOptions = {
      apiKey: transportKey,
      model,
      baseURL,
      label: provider,
      reasoningEffort,
      reasoningStyle: caps.reasoning,
      supportsImages: options.supportsImages ?? classifyVision(provider, model) === "vision",
      ...(options.reasoningAdvisory ? { reasoningAdvisory: true } : {}),
      ...(alibabaTokenPlan ? { store: false, dashscopeSessionCache: true } : {}),
      omitAuthorization: providerIsLocal(provider),
      fetch,
    };
    return withProviderRetry(volcengineAgentPlan || volcengineCodingPlan
      ? createVolcenginePlanResponsesProvider(responseOptions, "profile")
      : createResponsesProvider(responseOptions));
  }
  return withProviderRetry(createOpenAIProvider({
    apiKey: transportKey,
    model,
    baseURL,
    label: provider,
    ...(options.reasoningAdvisory ? { reasoningAdvisory: true } : {}),
    reasoningEffort,
    supportsImages: options.supportsImages ?? classifyVision(provider, model) === "vision",
    omitAuthorization: providerIsLocal(provider),
    fetch,
  }));
}
