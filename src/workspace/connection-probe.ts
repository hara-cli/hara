import { providerErrorMetadata } from "../providers/retry.js";
import type { TurnResult } from "../providers/types.js";
import { workspaceProviderFailure } from "./provider-recovery.js";
import { workspaceProviderOutcome, type WorkspaceProviderOutcome } from "./provider-outcome.js";
import { createWorkspaceProvider, fetchWorkspaceConnection } from "./provider.js";
import type { ScopedConnection, ScopedRunConnection } from "./scoped-connections.js";

export const WORKSPACE_CONNECTION_PROBE_CAPABILITY = "workspace.connection-probe.v1";
export const WORKSPACE_CONNECTION_PROBE_TIMEOUT_MS = 12_000;
export const workspaceConnectionProbeTimeout = { kind: "timeout", httpStatus: null, retryable: true } as const;
type ProbeOutcome = { kind: "available" } | WorkspaceProviderOutcome
  | { kind: "model_unavailable"; httpStatus: 400 | 404; retryable: false };

/** Only a fresh settings action can supply this frozen saved connection and its dispatch fence. */
export async function probeWorkspaceConnection(connection: ScopedConnection, binding: ScopedRunConnection,
  signal: AbortSignal, assertCurrent: () => void): Promise<ProbeOutcome> {
  let dispatched = false;
  const fetchOnce: typeof fetch = async (input, init) => {
    signal.throwIfAborted();
    assertCurrent();
    if (dispatched) throw new Error("Workspace connection probe already dispatched");
    dispatched = true;
    return fetchWorkspaceConnection(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
  };
  let result: TurnResult;
  try {
    result = await createWorkspaceProvider(connection, binding, { probeFetch: fetchOnce }).turn({
      system: "This is a connection check. Reply with OK.", history: [{ role: "user", content: "OK?" }], tools: [], onText() {}, signal,
    });
  } catch (error) {
    result = { text: "", toolUses: [], stop: "error", errorMsg: error instanceof Error ? error.message : "", errorMetadata: providerErrorMetadata(error) };
  }
  if (signal.aborted) return workspaceConnectionProbeTimeout;
  if (dispatched && result.stop === "end" && result.text.trim().length && !result.toolUses.length) return { kind: "available" };
  const message = result.errorMsg ?? "";
  const outcome = workspaceProviderOutcome(message, result.errorMetadata);
  const status = outcome.httpStatus;
  if (status === 404 || status === 400 && outcome.kind === "invalid_request"
    && workspaceProviderFailure(message, result.errorMetadata) === "connection_model_unavailable") {
    return { kind: "model_unavailable", httpStatus: status, retryable: false };
  }
  return outcome;
}
