import { createOpenAIProvider } from "../providers/openai.js";
import { createAnthropicProvider } from "../providers/anthropic.js";
import type { Provider } from "../providers/types.js";
import type { ScopedConnection, ScopedRunConnection } from "./scoped-connections.js";
import { resolveWorkspaceFileCredential } from "./file-credential.js";
import type { Effort } from "../providers/reasoning.js";

/** No ambient profile/env/OAuth fallback: the admitted Workspace generation is the whole audience. */
export function createWorkspaceProvider(connection: ScopedConnection, binding: ScopedRunConnection, probeFetch?: typeof fetch): Provider {
  if (connection.status !== "active" || connection.id !== binding.connectionId
    || connection.credentialGeneration !== binding.credentialGeneration || connection.revision !== binding.connectionRevision) {
    throw new Error("Workspace connection generation unavailable; no fallback selected");
  }
  const apiKey = connection.credentialFile ? resolveWorkspaceFileCredential(connection.credentialFile) : connection.apiKey;
  if (!apiKey) throw new Error("Workspace credential unavailable");
  const reasoningEffort = probeFetch ? undefined : (binding.reasoning as Effort | null) ?? undefined;
  const transport = probeFetch ? { fetch: probeFetch, maxOutputTokens: 64 } : {};
  // Deliberately no automatic retry/provider/model failover at this authority boundary.
  return connection.provider === "anthropic"
    ? createAnthropicProvider({ apiKey, baseURL: connection.baseURL, model: binding.model, reasoningEffort: probeFetch ? "off" : reasoningEffort, workspaceScoped: true, ...transport })
    : createOpenAIProvider({ apiKey, baseURL: connection.baseURL, model: binding.model, reasoningEffort, workspaceScoped: true, ...transport });
}
