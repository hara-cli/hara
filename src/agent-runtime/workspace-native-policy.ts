// All paths come from Host admission and the registered installer, never model or renderer arguments.
import { join } from "node:path";
import { createHash } from "node:crypto";
import { attachWorkspaceNativePolicy, finishWorkspaceNativePolicy, publishWorkspaceNativeRisks, workspaceRuntimeStorage, type WorkspaceRunPermit } from "../workspace/execution.js";
import { workspaceStateHome } from "../workspace/resource-context.js";
import { createRuntimeExecutionPolicy, runtimeExecutionPolicyKey, workspaceRunPermissionTier,
  type RegisteredPolicyRuntime, type RuntimeExecutionPolicy, type RuntimeExecutionPolicyInput } from "./execution-policy.js";
import type { WorkspaceRuntimeInstaller } from "../workspace/runtime-install.js";
import { ControlledReadScopeUnavailable, prepareControlledReadScope, type ControlledReadRuntime } from "./controlled-read-scope.js";
import { runtimeFailureMessage } from "./failure-diagnostics.js";

type Resolved = Pick<ReturnType<WorkspaceRuntimeInstaller["resolveBound"]>, "command" | "env" | "loginSource"> & {
  proxyUrl?: string | null; realPath?: string; fingerprint?: string; registrationHash?: string;
};
export function workspaceRuntimePolicyInput(permit: WorkspaceRunPermit, runtimeId: RegisteredPolicyRuntime, resolved: Resolved,
  lifetime: "attempt" | "resident" = "attempt", installer?: WorkspaceRuntimeInstaller): RuntimeExecutionPolicyInput {
  if (runtimeId !== permit.binding.agent.runtimeId) throw new Error("Native policy runtime differs from the admitted binding");
  const home = resolved.env.HOME;
  if (!home) throw new Error("Native runtime login HOME is unavailable; no fallback was selected");
  if (installer && (runtimeId === "codex" || runtimeId === "claude" || runtimeId === "opencode" || runtimeId === "agy" || runtimeId === "gemini" || runtimeId === "kimi" || runtimeId === "copilot" || runtimeId === "cursor" || runtimeId === "grok")) return {
    runtimeId, managedProjectPermit: permit, tier: workspaceRunPermissionTier(permit), workRoot: permit.binding.project.root,
    ...installer.executionPolicyDirectories(runtimeId, resolved), lifetime, loginSource: resolved.loginSource,
  };
  const env = resolved.env;
  const runtimeHome = runtimeId === "codex" ? env.CODEX_HOME : runtimeId === "claude" ? env.CLAUDE_CONFIG_DIR
    : runtimeId === "opencode" && env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, "opencode") : undefined;
  return { runtimeId, managedProjectPermit: permit, tier: workspaceRunPermissionTier(permit), accountHome: home, workRoot: permit.binding.project.root,
    runtimeHome, protectedStateRoots: [workspaceRuntimeStorage(permit).run(() => workspaceStateHome())], lifetime, loginSource: resolved.loginSource };
}
export function workspaceRuntimeProcessKey(input: RuntimeExecutionPolicyInput, resolved: ReturnType<WorkspaceRuntimeInstaller["resolveBound"]>): string {
  const binding = input.managedProjectPermit?.binding;
  const scope = binding ? [binding.project, binding.host, binding.agent.agentId,
    binding.agent.agentEpoch, binding.agent.resourceBinding, resolved.realPath, resolved.fingerprint, resolved.registrationHash] : null;
  return createHash("sha256").update(JSON.stringify([runtimeExecutionPolicyKey(input), resolved.proxyUrl ?? null, scope])).digest("hex");
}

export function controlledReadFailure(installer: WorkspaceRuntimeInstaller, runtimeId: ControlledReadRuntime): string {
  return runtimeFailureMessage({ ...installer.failureContext(runtimeId), kind: "runtime_failed",
    admissionReason: "instruction_import_unverified", elapsedMs: 0 });
}

/** Only a prepared Workspace attempt can allocate this profile. The guard stays live across
 * the login query, endpoint, execution and confirmed drain. */
export async function prepareWorkspaceControlledRead(permit: WorkspaceRunPermit, runtimeId: ControlledReadRuntime,
  installer: WorkspaceRuntimeInstaller, signal: AbortSignal, assertAdmitted: () => void, cancel: AbortController) {
  const resolved = await installer.prepareBound(runtimeId, signal);
  assertAdmitted();
  const base = workspaceRuntimePolicyInput(permit, runtimeId, resolved, "attempt", installer);
  if (!base.runtimeHome || !installer.requiresControlledNativeRead(runtimeId, base.tier) || signal.aborted) throw new ControlledReadScopeUnavailable();
  const controlledReadScope = prepareControlledReadScope({ runtimeId, profiles: installer.reviewedControlledNativeReads(), resolved,
    accountHome: base.accountHome, runtimeHome: base.runtimeHome, workRoot: base.workRoot, protectedStateRoots: base.protectedStateRoots ?? [] });
  const input = { ...base, controlledReadScope };
  const assertCurrent = () => {
    try {
      assertAdmitted();
      const identity = installer.boundLoginIdentity(runtimeId), proxy = installer.proxy.read();
      if (signal.aborted || identity.registrationHash !== resolved.registrationHash || identity.loginSource !== resolved.loginSource
        || proxy.readOnly || proxy.revision !== resolved.proxyRevision || proxy.proxyUrl !== resolved.proxyUrl) throw new ControlledReadScopeUnavailable();
      controlledReadScope.assertCurrent();
    } catch {
      cancel.abort();
      throw new ControlledReadScopeUnavailable();
    }
  };
  assertCurrent();
  const policy = createRuntimeExecutionPolicy(input);
  const watch = setInterval(() => {
    try { assertCurrent(); } catch { clearInterval(watch); }
  }, 500);
  watch.unref();
  return { resolved, input, policy, assertCurrent, async close() { clearInterval(watch); await policy.close(); } };
}
// Two native attempts sharing the directory cannot claim each other's changes as completion proof.
const writers = new Map<string, Set<RuntimeExecutionPolicy>>();
const attached = new WeakSet<RuntimeExecutionPolicy>();
const hostWriters = new Map<string, number>();
export function beginWorkspaceNativePolicy(permit: WorkspaceRunPermit, policy: RuntimeExecutionPolicy): void {
  if (attached.has(policy)) return;
  policy.beginAttempt(permit.binding.runId);
  attachWorkspaceNativePolicy(permit, policy);
  const peers = writers.get(policy.evidenceRoot) ?? new Set();
  if (peers.size || hostWriters.has(policy.evidenceRoot)) { policy.invalidateEvidence(); for (const peer of peers) peer.invalidateEvidence(); }
  peers.add(policy); writers.set(policy.evidenceRoot, peers); attached.add(policy);
}
export function newWorkspaceNativePolicy(permit: WorkspaceRunPermit, runtimeId: RegisteredPolicyRuntime, resolved: Resolved, installer?: WorkspaceRuntimeInstaller): RuntimeExecutionPolicy {
  const policy = createRuntimeExecutionPolicy(workspaceRuntimePolicyInput(permit, runtimeId, resolved, "attempt", installer));
  try { beginWorkspaceNativePolicy(permit, policy); return policy; } catch (error) { void policy.close(); throw error; }
}
export async function endWorkspaceNativePolicy(permit: WorkspaceRunPermit, policy: RuntimeExecutionPolicy, input: { keepResidentRoot?: boolean } = {}): Promise<void> {
  if (!attached.has(policy)) return;
  await policy.drainAttempt({ keepResidentRoot: input.keepResidentRoot === true });
  finishWorkspaceNativePolicy(permit, policy);
  attached.delete(policy); const peers = writers.get(policy.evidenceRoot); peers?.delete(policy); if (!peers?.size) writers.delete(policy.evidenceRoot);
}
/** Register only a concrete Host file commit, not an idle parent attempt. New native writers see it too. */
export function beginWorkspaceHostWrite(evidenceRoot: string): () => void {
  hostWriters.set(evidenceRoot, (hostWriters.get(evidenceRoot) ?? 0) + 1);
  invalidateWorkspaceNativeEvidenceForHostWrite(evidenceRoot);
  let closed = false;
  return () => { if (closed) return; closed = true; invalidateWorkspaceNativeEvidenceForHostWrite(evidenceRoot);
    const count = (hostWriters.get(evidenceRoot) ?? 1) - 1; if (count) hostWriters.set(evidenceRoot, count); else hostWriters.delete(evidenceRoot); };
}
/** Actual Host writes in the shared scan root must never become another native attempt's evidence. */
export function invalidateWorkspaceNativeEvidenceForHostWrite(evidenceRoot: string): void {
  for (const policy of writers.get(evidenceRoot) ?? []) policy.invalidateEvidence();
}
/** Bounded documented native item events. No arbitrary text is accepted as a write receipt. */
export function observeWorkspaceNativeItem(permit: WorkspaceRunPermit, policy: RuntimeExecutionPolicy, item: Record<string, unknown>, status: "started" | "completed"): void {
  if (["commandExecution", "command_execution"].includes(String(item.type))) {
    policy.observeNativeEvent({ type: "command", status, ...(typeof item.command === "string" ? { command: item.command.slice(0, 8192) } : {}) });
  } else if (["fileChange", "file_change"].includes(String(item.type)) && Array.isArray(item.changes)) {
    for (const change of item.changes.slice(0, 256)) if (change && typeof change.path === "string") {
      const kind = typeof change.kind === "string" ? change.kind : change.kind?.type;
      policy.observeNativeEvent({ type: "file", status, path: change.path, operation: String(kind ?? "change") });
    }
  }
  publishWorkspaceNativeRisks(permit);
}
