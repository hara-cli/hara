import { createOpenAIProvider } from "../providers/openai.js";
import { createAnthropicProvider } from "../providers/anthropic.js";
import { createVolcenginePlanResponsesProvider } from "../providers/factory.js";
import { isOfficialVolcengineAgentPlanEndpoint, isOfficialVolcengineCodingPlanEndpoint,
  VOLCENGINE_AGENT_PLAN_BASE_URL, VOLCENGINE_CODING_PLAN_BASE_URL } from "../providers/volcengine.js";
import { createModelFetch, withWorkspaceModelProxy } from "../network/model-fetch.js";
import type { Provider } from "../providers/types.js";
import type { ScopedConnection, ScopedRunConnection } from "./scoped-connections.js";
import { resolveWorkspaceFileCredential } from "./file-credential.js";
import type { Effort } from "../providers/reasoning.js";

export const WORKSPACE_CONNECTION_RESPONSES_CAPABILITY = "workspace.connection-responses.v1";
const modelFetch = createModelFetch();

/** Workspace task and settings calls share this transport. Credential-bearing redirects are never followed. */
export function fetchWorkspaceConnection(input: RequestInfo | URL, init?: RequestInit) {
  return modelFetch(input, { ...init, redirect: "manual" });
}

/** No ambient profile/env/OAuth fallback: the admitted Workspace generation is the whole audience. */
export function createWorkspaceProvider(connection: ScopedConnection, binding: ScopedRunConnection,
  { probeFetch, assertCurrent, proxyUrl }: { probeFetch?: typeof fetch; assertCurrent?: () => void; proxyUrl?: string | null } = {}): Provider {
  if (connection.status !== "active" || connection.id !== binding.connectionId
    || connection.credentialGeneration !== binding.credentialGeneration || connection.revision !== binding.connectionRevision) {
    throw new Error("Workspace connection generation unavailable; no fallback selected");
  }
  const apiKey = connection.credentialFile ? resolveWorkspaceFileCredential(connection.credentialFile) : connection.apiKey;
  if (!apiKey) throw new Error("Workspace credential unavailable");
  const reasoningEffort = probeFetch ? undefined : (binding.reasoning as Effort | null) ?? undefined;
  const transport = {
    fetch: probeFetch ?? ((input: RequestInfo | URL, init?: RequestInit) => {
      assertCurrent?.();
      init?.signal?.throwIfAborted();
      return proxyUrl === undefined ? fetchWorkspaceConnection(input, init)
        : withWorkspaceModelProxy(proxyUrl, () => fetchWorkspaceConnection(input, init));
    }),
    ...(probeFetch ? { maxOutputTokens: 64 } : {}),
  };
  if (connection.provider === "openai") {
    const planBaseURL = isOfficialVolcengineAgentPlanEndpoint(connection.baseURL) ? VOLCENGINE_AGENT_PLAN_BASE_URL
      : isOfficialVolcengineCodingPlanEndpoint(connection.baseURL) ? VOLCENGINE_CODING_PLAN_BASE_URL : undefined;
    if (planBaseURL) {
      return createVolcenginePlanResponsesProvider({ apiKey, baseURL: planBaseURL, model: binding.model,
        label: connection.provider, reasoningEffort, workspaceScoped: true, ...transport,
      }, probeFetch ? undefined : "http_rejection");
    }
  }
  // Other connections have no automatic retry or provider/model failover.
  return connection.provider === "anthropic"
    ? createAnthropicProvider({ apiKey, baseURL: connection.baseURL, model: binding.model, reasoningEffort: probeFetch ? "off" : reasoningEffort, workspaceScoped: true, ...transport })
    : createOpenAIProvider({ apiKey, baseURL: connection.baseURL, model: binding.model, reasoningEffort, workspaceScoped: true, ...transport });
}
