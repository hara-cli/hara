import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_RESET_MAX_MS, isClaudeProviderFailure, type ClaudeProviderFailure } from "../agent-runtime/claude-outcome.js";
import { isWorkspaceAgentId } from "./agent-binding.js";
import { canonical, exact, plain, positive, UUID, WorkspaceJsonState } from "./local-state.js";
import { sameWorkspaceResourceBinding, workspaceStateHome, type WorkspaceResourceBinding, type WorkspaceResourceStorage } from "./resource-context.js";
import type { WorkspaceRunBinding } from "./run-binding.js";

export const WORKSPACE_CLAUDE_OUTCOME_CAPABILITY = "workspace.runtime.claude-outcome.v1";
interface AttemptIdentity {
  runId: string; attemptId: string; agentEpoch: number; configRevision: number; authorityHash: string;
}
interface Failure { loginSource: "host" | "isolated"; failure: ClaudeProviderFailure }
export type WorkspaceClaudeFailure = Failure & { registrationHash: string };
type Evidence = AttemptIdentity & (WorkspaceClaudeFailure | (Failure & { registrationRevision: number }));
interface State { revision: number; resourceBinding: WorkspaceResourceBinding; sessionId: string; evidence: Evidence | null }
const SHA256 = /^[a-f0-9]{64}$/u;
const authorityHash = (host: WorkspaceRunBinding["host"]): string => createHash("sha256").update(canonical(host)).digest("hex");

/** A single optional row. The conversation file and provider store stay compatible with old Core. */
export class WorkspaceClaudeOutcomeStore {
  private readonly state: WorkspaceJsonState<State>;
  constructor(storage: WorkspaceResourceStorage, agentId: string) {
    if (!isWorkspaceAgentId(agentId)) throw new Error("Invalid Claude outcome conversation");
    const sessionId = agentId.slice(3);
    this.state = new WorkspaceJsonState(storage, "claude-outcome-" + sessionId + ".json", raw => {
      if (!plain(raw) || !exact(raw, ["revision", "resourceBinding", "sessionId", "evidence"])
        || !positive(raw.revision) || raw.sessionId !== sessionId
        || !sameWorkspaceResourceBinding(raw.resourceBinding as WorkspaceResourceBinding, this.state.binding())
        || !plain(raw.evidence) || !exact(raw.evidence, ["runId", "attemptId", "agentEpoch", "configRevision", "authorityHash", "loginSource", "failure",
          Object.hasOwn(raw.evidence, "registrationHash") ? "registrationHash" : "registrationRevision"])
        || typeof raw.evidence.runId !== "string" || !UUID.test(raw.evidence.runId)
        || typeof raw.evidence.attemptId !== "string" || !UUID.test(raw.evidence.attemptId)
        || !positive(raw.evidence.agentEpoch) || !positive(raw.evidence.configRevision)
        || (Object.hasOwn(raw.evidence, "registrationHash")
          ? typeof raw.evidence.registrationHash !== "string" || !SHA256.test(raw.evidence.registrationHash)
          : !positive(raw.evidence.registrationRevision))
        || typeof raw.evidence.authorityHash !== "string" || !SHA256.test(raw.evidence.authorityHash)
        || (raw.evidence.loginSource !== "host" && raw.evidence.loginSource !== "isolated")
        || !isClaudeProviderFailure(raw.evidence.failure)) throw new Error("Invalid Claude outcome evidence");
      return raw as unknown as State;
    }, () => ({ revision: 0, resourceBinding: this.state.binding(), sessionId, evidence: null }), 4096);
  }
  record(binding: WorkspaceRunBinding, attemptId: string, evidence: WorkspaceClaudeFailure): void {
    const current = this.state.read();
    if (binding.agent.runtimeId !== "claude" || binding.sessionId !== current.sessionId
      || !sameWorkspaceResourceBinding(binding.agent.resourceBinding, current.resourceBinding)) throw new Error("Claude outcome binding changed");
    this.state.update(current.revision, state => ({ ...state, evidence: {
      ...evidence, runId: binding.runId, attemptId, agentEpoch: binding.agent.agentEpoch,
      configRevision: binding.agent.configRevision, authorityHash: authorityHash(binding.host),
    } }));
  }
  read(binding: WorkspaceRunBinding, attemptId: string, current: {
    agentEpoch: number; configRevision: number; host: WorkspaceRunBinding["host"];
    loginSource: "host" | "isolated"; registrationHash: string; legacyRegistrationRevision: number;
  }, now = Date.now()) {
    const state = this.state.read(), evidence = state.evidence;
    if (!evidence || binding.agent.runtimeId !== "claude" || binding.sessionId !== state.sessionId
      || !sameWorkspaceResourceBinding(binding.agent.resourceBinding, state.resourceBinding)
      || evidence.runId !== binding.runId || evidence.attemptId !== attemptId
      || evidence.agentEpoch !== binding.agent.agentEpoch || evidence.agentEpoch !== current.agentEpoch
      || evidence.configRevision !== binding.agent.configRevision || evidence.configRevision !== current.configRevision
      || evidence.authorityHash !== authorityHash(binding.host) || evidence.authorityHash !== authorityHash(current.host)
      || evidence.loginSource !== current.loginSource
      || ("registrationHash" in evidence ? evidence.registrationHash !== current.registrationHash
        : evidence.registrationRevision !== current.legacyRegistrationRevision)) return undefined;
    const { resetAtMs, ...outcome } = evidence.failure;
    return { runtime: "claude" as const, loginSource: evidence.loginSource, runId: evidence.runId, attemptId: evidence.attemptId,
      ...outcome, ...(resetAtMs !== undefined && resetAtMs > now && resetAtMs - now <= CLAUDE_RESET_MAX_MS ? { resetAtMs } : {}) };
  }
  clear(): void { if (this.state.read().evidence) this.state.remove(); }
}

/** Use only with the authority of the just-revoked resource, or its current installer. */
export function clearWorkspaceClaudeOutcomes(storage: WorkspaceResourceStorage): void {
  storage.run(() => {
    for (const entry of readdirSync(join(workspaceStateHome(), ".hara"), { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.startsWith("claude-outcome-") || !entry.name.endsWith(".json")) continue;
      const agentId = "ag_" + entry.name.slice("claude-outcome-".length, -".json".length);
      if (!isWorkspaceAgentId(agentId)) continue;
      try { new WorkspaceClaudeOutcomeStore(storage, agentId).clear(); }
      catch { /* Never touch unverified files; revoked authority prevents projection. */ }
    }
  });
}
