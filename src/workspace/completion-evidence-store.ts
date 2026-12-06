// Host-only dispatch receipts. No RPC/model input and no native diff evidence enters this journal.
import type { TaskExecution } from "../session/task.js";
import { createHash } from "node:crypto";
import { CompletionEvidenceLedger, completionEvidenceScope, parseCompletionEvidenceSnapshot, type CompletionEvidenceSnapshot } from "../agent/completion-evidence.js";
import { canonical, exact, plain, UUID, WorkspaceJsonState } from "./local-state.js";
import { sameWorkspaceResourceBinding, type WorkspaceResourceBinding, type WorkspaceResourceStorage } from "./resource-context.js";
import { freezeWorkspaceRunBinding, workspaceRunBindingsEqual, workspaceRunMatchesTask, type WorkspaceRunBinding } from "./run-binding.js";
import { WorkspaceProviderRecovery } from "./provider-recovery.js";

interface Document {
  schemaVersion: 1;
  revision: number;
  resourceBinding: WorkspaceResourceBinding;
  runBindingHash: string;
  snapshot: CompletionEvidenceSnapshot;
}
type CompletionRecovery = { previousTask: TaskExecution; currentTask: TaskExecution; answeredQuestionId?: string };
/** The whole frozen run binding, including task/Agent/connection/project/authority/budget, must match.
 * Per-operation updates are synchronous and atomic: persist pending before dispatch, success after
 * observation. A crash in between leaves an unusable receipt; it never authorizes automatic replay. */
function completionEvidenceState(storage: WorkspaceResourceStorage, input: WorkspaceRunBinding) {
  const binding = freezeWorkspaceRunBinding(input);
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const runBindingHash = hash(canonical(binding));
  const invalid = (): never => { throw new Error("Invalid private completion run binding; state was preserved"); };
  const state: WorkspaceJsonState<Document> = new WorkspaceJsonState<Document>(storage, "completion-" + hash(binding.runId) + ".json", value => {
    if (!plain(value) || !exact(value, ["schemaVersion", "revision", "resourceBinding", "runBindingHash", "snapshot"])
      || value.schemaVersion !== 1 || !Number.isSafeInteger(value.revision) || Number(value.revision) < 1
      || !sameWorkspaceResourceBinding(value.resourceBinding as WorkspaceResourceBinding, state.binding())
      || value.runBindingHash !== runBindingHash) return invalid();
    return { schemaVersion: 1, revision: Number(value.revision), resourceBinding: state.binding(), runBindingHash,
      snapshot: parseCompletionEvidenceSnapshot(value.snapshot) };
  }, () => ({ schemaVersion: 1, revision: 0, resourceBinding: state.binding(), runBindingHash,
    snapshot: { schemaVersion: 1, observations: [] } }));
  return state;
}

function completionBinding(storage: WorkspaceResourceStorage, input: WorkspaceRunBinding) {
  const current = freezeWorkspaceRunBinding(input);
  if (current.connection === null) return current;
  const connection = new WorkspaceProviderRecovery(storage, current.agent.agentId, undefined, current).completionConnection();
  return connection ? freezeWorkspaceRunBinding({ ...current, connection }) : current;
}

/** Keep the original ledger and its effect receipts. The private alias is valid only for the exact
 * replacement binding, so preparing it before conversation publication cannot change the old run. */
export function prepareWorkspaceCompletionConnectionReplacement(storage: WorkspaceResourceStorage, previous: WorkspaceRunBinding,
  replacement: WorkspaceRunBinding, resume?: CompletionRecovery): void {
  const next = freezeWorkspaceRunBinding(replacement);
  if (!workspaceRunBindingsEqual({ ...previous, connection: next.connection }, next))
    throw new Error("Workspace completion authority changed during connection replacement");
  const original = completionBinding(storage, previous);
  if (!original.connection || !next.connection) throw new Error("Workspace completion authority changed during connection replacement");
  const { snapshot } = completionEvidenceState(storage, original).read();
  if (snapshot.agentBoundaryAuthority || snapshot.effects?.some(effect => effect.state !== "completed")
    || snapshot.observations.some(observation => observation.mutating && (!observation.receipt || observation.ambiguous)))
    throw new Error("Workspace tool outcome must be resolved before changing the run connection");
  new WorkspaceProviderRecovery(storage, next.agent.agentId, undefined, next).prepareReplacement(next.runId, original.connection);
  // Validate the same lookup the resumed permit will use, before the request becomes accepted.
  createWorkspaceCompletionEvidence(storage, next, resume);
}

/** Read-only same-run C2 facts. Missing is unknown to the reader, never proof of no dispatch. */
export function readWorkspaceCompletionEffects(storage: WorkspaceResourceStorage, input: WorkspaceRunBinding): readonly Readonly<NonNullable<CompletionEvidenceSnapshot["effects"]>[number]>[] | null {
  const current = completionEvidenceState(storage, completionBinding(storage, input)).read();
  return current.revision === 0 ? null : Object.freeze((current.snapshot.effects ?? []).map(row => Object.freeze({ ...row })));
}

export function createWorkspaceCompletionEvidence(storage: WorkspaceResourceStorage, input: WorkspaceRunBinding, resume?: CompletionRecovery): CompletionEvidenceLedger {
  const binding = freezeWorkspaceRunBinding(input), original = completionBinding(storage, binding), state = completionEvidenceState(storage, original);
  const invalid = (): never => { throw new Error("Invalid private completion run binding; state was preserved"); };
  let current = state.read();
  let recovery: { previousScope: string; currentScope: string } | undefined;
  if (resume) {
    const { previousTask: before, currentTask: after } = resume;
    const authority = (task: TaskExecution) => canonical([task.id, task.objective, task.brief, task.steering ?? []]);
    const previousScope = completionEvidenceScope(before), currentScope = completionEvidenceScope(after);
    const priorDecisions = before.decisions ?? [], currentDecisions = after.decisions ?? [], answer = currentDecisions.at(-1);
    // A Host-validated pending question may add exactly its actual interactive answer. Defaults,
    // rewritten prior decisions, unknown questions and changed accepted scope cannot carry effects.
    const decisionsMatch = resume.answeredQuestionId === undefined
      ? canonical(priorDecisions) === canonical(currentDecisions)
      : UUID.test(resume.answeredQuestionId) && currentDecisions.length === priorDecisions.length + 1
        && canonical(currentDecisions.slice(0, -1)) === canonical(priorDecisions)
        && answer?.callId === resume.answeredQuestionId && answer.source === "interactive" && answer.turnId === before.turnId;
    if (!workspaceRunMatchesTask(before.workspaceRunBinding, before) || !workspaceRunMatchesTask(after.workspaceRunBinding, after)
      || !workspaceRunBindingsEqual(original, completionBinding(storage, before.workspaceRunBinding))
      || !workspaceRunBindingsEqual(binding, after.workspaceRunBinding)
      || authority(before) !== authority(after) || !decisionsMatch || !previousScope || !currentScope) return invalid();
    recovery = { previousScope, currentScope };
  }
  return new CompletionEvidenceLedger({ restored: current.snapshot, recovery, persist(snapshot) {
    current = state.update(current.revision, value => ({ ...value, snapshot }));
  } });
}
