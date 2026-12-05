import { agentLifecycleClaimProjectionFacts, type AgentLifecycleClaimProjection } from "./agent-command-control.js";
import type { NeutralMsg } from "../providers/types.js";
import { isTaskExecution, type TaskExecution } from "../session/task.js";
import { redactSensitiveValue } from "../security/secrets.js";
import { isWorkspaceAgentId } from "./agent-binding.js";
import { workspaceRunMatchesTask, type WorkspaceRunBinding } from "./run-binding.js";
import { sameWorkspaceResourceBinding, type WorkspaceResourceBinding, type WorkspaceResourceStorage } from "./resource-context.js";
import { canonical, exact, plain, positive, UUID, WorkspaceJsonState } from "./local-state.js";
import { channelSessionId } from "./channel-session.js";
import { WorkspaceChatWorkStore, type SavedConversationWork } from "./chat-work-store.js";
import { WorkspaceChatWorkSubtaskStore, type SavedSubtaskCard } from "./chat-work-subtasks.js";
import { workspaceFileLinkMessageRef } from "./file-link-source.js";
import { WorkspaceClaudeOutcomeStore, type WorkspaceClaudeFailure } from "./claude-outcome-store.js";
import { WorkspaceReplyIndex, WorkspaceReplyUnavailableError, type ReplyWrite } from "./reply-to.js";

export type WorkspaceAttemptState = "running" | "draining" | "completed" | "cancelled" | "interrupted" | "blocked";
export interface WorkspaceAttempt {
  attemptId: string;
  fence: number;
  runId: string;
  state: WorkspaceAttemptState;
  startedAt: string;
  endedAt: string | null;
}
export interface WorkspaceUsage { modelCalls: number; toolCalls: number; inputTokens: number; outputTokens: number }
export interface WorkspaceConversation {
  schemaVersion: 2;
  resourceBinding: WorkspaceResourceBinding;
  revision: number;
  sessionId: string;
  agentId: string;
  history: NeutralMsg[];
  task: TaskExecution | null;
  attempt: WorkspaceAttempt | null;
  /** Host-owned restriction for the current run, saved with the admission receipt. */
  recoveryRestriction?: { runId: string; kind: "unknown_outcome" | "assumption" };
  usage: WorkspaceUsage;
  runUsage: WorkspaceUsage;
  pastTasks: { task: TaskExecution; usage: WorkspaceUsage; endedAt: string }[];
  requests: { requestId: string; digest: string; taskId: string; runId: string }[];
}
const validTime = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
function usageValid(value: unknown): value is WorkspaceUsage {
  return plain(value) && exact(value, ["modelCalls", "toolCalls", "inputTokens", "outputTokens"])
    && Object.values(value).every(v => Number.isSafeInteger(v) && Number(v) >= 0);
}
function historyValid(value: unknown): value is NeutralMsg[] {
  if (!Array.isArray(value) || value.length > 4000) return false;
  return value.every(row => {
    if (!plain(row)) return false;
    if (row.role === "user") return exact(row, ["role", "content"]) && typeof row.content === "string" && row.content.length <= 24_000;
    if (row.role === "assistant") return Object.keys(row).every(key => ["role", "text", "toolUses", "continuation"].includes(key))
      && typeof row.text === "string" && row.text.length <= 200_000 && Array.isArray(row.toolUses) && row.toolUses.length <= 64
      && row.toolUses.every(use => plain(use) && typeof use.id === "string" && typeof use.name === "string" && plain(use.input));
    if (row.role === "tool") return exact(row, ["role", "results"]) && Array.isArray(row.results) && row.results.length <= 64
      && row.results.every(result => plain(result) && typeof result.id === "string" && typeof result.name === "string" && typeof result.content === "string"
        && Object.keys(result).every(key => ["id", "name", "content", "isError"].includes(key)));
    return false;
  });
}
/** Persist accounting during an open tool batch without publishing orphaned tool_use messages. */
export function closedWorkspaceHistory(history: NeutralMsg[]): NeutralMsg[] {
  for (let index = 0; index < history.length; index++) {
    const message = history[index]!;
    if (message.role === "tool") return history.slice(0, index); // an unpaired result is not canonical
    if (message.role !== "assistant" || !message.toolUses.length) continue;
    const result = history[index + 1];
    if (result?.role !== "tool" || result.results.length !== message.toolUses.length
      || message.toolUses.some(use => result.results.filter(row => row.id === use.id && row.name === use.name).length !== 1)) return history.slice(0, index);
    index++;
  }
  return history.slice();
}

export class WorkspaceRecoveryPendingError extends Error {
  constructor() { super("Workspace read-only recovery needs a user answer or a new user task"); }
}

/** New scoped history is intentionally not opened through legacy SessionHub/profile resume. */
export class WorkspaceConversationStore {
  private readonly state: WorkspaceJsonState<WorkspaceConversation>;
  private readonly replies?: WorkspaceReplyIndex;
  readonly sessionId: string;
  constructor(private readonly storage: WorkspaceResourceStorage, readonly agentId: string, channelId?: string) {
    if (!isWorkspaceAgentId(agentId)) throw new Error("invalid scoped conversation Agent");
    this.sessionId = channelId ? channelSessionId(channelId, agentId) : agentId.slice(3);
    const binding = () => this.state.binding();
    this.state = new WorkspaceJsonState<WorkspaceConversation>(storage, `conversation-${this.sessionId}.json`, value => {
      const fail = (): never => { throw new Error("invalid scoped conversation; history preserved and execution refused"); };
      if (!plain(value) || !exact(value, ["schemaVersion", "resourceBinding", "revision", "sessionId", "agentId", "history", "task", "attempt", "usage", "runUsage", "pastTasks", "requests",
        ...(Object.hasOwn(value, "recoveryRestriction") ? ["recoveryRestriction"] : [])])
        || value.schemaVersion !== 2 || !positive(value.revision) || value.sessionId !== this.sessionId || value.agentId !== agentId
        || !sameWorkspaceResourceBinding(value.resourceBinding as WorkspaceResourceBinding, binding()) || !historyValid(value.history)
        || closedWorkspaceHistory(value.history).length !== value.history.length
        || !usageValid(value.usage) || !usageValid(value.runUsage) || !Array.isArray(value.pastTasks) || value.pastTasks.length > 128
        || !Array.isArray(value.requests) || value.requests.length > 512) return fail();
      const requests = new Set<string>();
      for (const request of value.requests) {
        if (!plain(request) || !exact(request, ["requestId", "digest", "taskId", "runId"])
          || typeof request.requestId !== "string" || !UUID.test(request.requestId) || requests.has(request.requestId)
          || typeof request.digest !== "string" || !/^[a-f0-9]{64}$/.test(request.digest)
          || typeof request.taskId !== "string" || typeof request.runId !== "string") return fail();
        requests.add(request.requestId);
      }
      for (const archived of value.pastTasks) {
        if (!plain(archived) || !exact(archived, ["task", "usage", "endedAt"]) || !isTaskExecution(archived.task)
          || !workspaceRunMatchesTask(archived.task.workspaceRunBinding, archived.task)
          || !sameWorkspaceResourceBinding(archived.task.workspaceAgentBinding!.resourceBinding, binding())
          || archived.task.workspaceAgentBinding?.agentId !== agentId || archived.task.workspaceRunBinding?.sessionId !== this.sessionId
          || !usageValid(archived.usage) || !validTime(archived.endedAt)) return fail();
      }
      if (value.task !== null && (!isTaskExecution(value.task) || !workspaceRunMatchesTask(value.task.workspaceRunBinding, value.task)
        || !sameWorkspaceResourceBinding(value.task.workspaceAgentBinding!.resourceBinding, binding())
        || value.task.workspaceAgentBinding?.agentId !== agentId || value.task.workspaceRunBinding?.sessionId !== this.sessionId)) return fail();
      const recovery = value.recoveryRestriction;
      if (Object.hasOwn(value, "recoveryRestriction") && (!plain(recovery) || !exact(recovery, ["runId", "kind"])
        || typeof recovery.runId !== "string" || recovery.runId !== (value.task as TaskExecution | null)?.workspaceRunBinding?.runId
        || (recovery.kind !== "unknown_outcome" && recovery.kind !== "assumption"))) return fail();
      if (value.attempt !== null && (!plain(value.attempt)
        || !exact(value.attempt, ["attemptId", "fence", "runId", "state", "startedAt", "endedAt"])
        || typeof value.attempt.attemptId !== "string" || !UUID.test(value.attempt.attemptId) || !positive(value.attempt.fence)
        || !["running", "draining", "completed", "cancelled", "interrupted", "blocked"].includes(String(value.attempt.state))
        || !validTime(value.attempt.startedAt) || (value.attempt.endedAt !== null && !validTime(value.attempt.endedAt))
        || value.task === null || value.attempt.runId !== (value.task as TaskExecution).workspaceRunBinding?.runId)) return fail();
      return structuredClone(value) as unknown as WorkspaceConversation;
    }, () => ({ schemaVersion: 2, resourceBinding: binding(), revision: 0, sessionId: this.sessionId, agentId,
      history: [], task: null, attempt: null, usage: { modelCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
      runUsage: { modelCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 }, pastTasks: [], requests: [] }));
    if (!channelId) this.replies = new WorkspaceReplyIndex(storage, agentId, this.sessionId);
  }
  read(): WorkspaceConversation { return this.state.read(); }
  /** No await, no new lock order: the conversation lock always encloses the optional index. */
  withReplies<T>(observe: (index: WorkspaceReplyIndex, value: WorkspaceConversation) => T): T {
    if (!this.replies) throw new WorkspaceReplyUnavailableError();
    return this.state.withReadLock(() => observe(this.replies!, this.read()));
  }
  clearReplies(): void {
    if (this.replies) this.state.withReadLock(() => this.replies!.clear());
  }
  retainClaudeOutcome(binding: WorkspaceRunBinding, attemptId: string, evidence: WorkspaceClaudeFailure): void {
    if (binding.sessionId !== this.agentId.slice(3) || binding.sessionId !== this.sessionId) return;
    this.state.withReadLock(() => {
      const value = this.read(), attempt = value.attempt;
      if (attempt?.attemptId !== attemptId || attempt.runId !== binding.runId || attempt.state !== "blocked" || !attempt.endedAt
        || value.task?.lastOutcome !== "error" || value.task.workspaceRunBinding?.runId !== binding.runId) return;
      new WorkspaceClaudeOutcomeStore(this.storage, this.agentId).record(binding, attemptId, evidence);
    });
  }
  retainChatWork(runId: string, attemptId: string, historyStart: number,
    capture: (replyText?: string) => Pick<SavedConversationWork, "agentEpoch" | "tools" | "changeSet" | "contentGrantIds" | "commandWork" | "webSearches" | "webCitationMarkers"> & { currentGrantIds: string[] }): void {
    if (this.sessionId !== this.agentId.slice(3)) return;
    // Share the conversation lock with save/clear so a late completion cannot recreate a cleared card.
    this.state.withReadLock(() => {
      const value = this.read(), attempt = value.attempt;
      if (attempt?.attemptId !== attemptId || attempt.runId !== runId || !attempt.endedAt || value.history.length <= historyStart) return;
      const lastMsg = value.history[value.history.length - 1];
      const reply = workspaceFileLinkMessageRef(value.history, value.history.length - 1);
      if (!reply) return;
      const replyText = lastMsg?.role === "assistant" && typeof lastMsg.text === "string" ? lastMsg.text : undefined;
      const { currentGrantIds, ...work } = capture(replyText);
      new WorkspaceChatWorkStore(this.storage, this.agentId, this.sessionId).save({ ...work, attemptId, runId, reply }, value.history, currentGrantIds);
    });
  }
  retainSubtaskWork(runId: string, attemptId: string, historyStart: number,
    capture: () => Pick<SavedSubtaskCard, "agentEpoch" | "subtasks" | "moreSubtasks">): void {
    if (this.sessionId !== this.agentId.slice(3)) return;
    this.state.withReadLock(() => {
      const value = this.read(), attempt = value.attempt;
      if (attempt?.attemptId !== attemptId || attempt.runId !== runId || !attempt.endedAt || value.history.length <= historyStart) return;
      const reply = workspaceFileLinkMessageRef(value.history, value.history.length - 1);
      if (!reply) return;
      const work = capture();
      if (!work.subtasks.length) return;
      new WorkspaceChatWorkSubtaskStore(this.storage, this.agentId, this.sessionId).save({ ...work, attemptId, runId, reply }, value.history);
    });
  }
  pruneRevokedChatWork(currentGrantIds: () => readonly string[]): void {
    if (this.sessionId !== this.agentId.slice(3)) return;
    this.state.withReadLock(() => new WorkspaceChatWorkStore(this.storage, this.agentId, this.sessionId).pruneRevokedGrants(currentGrantIds()));
  }
  private prepare(value: WorkspaceConversation): WorkspaceConversation {
    if (value.sessionId !== this.sessionId || value.agentId !== this.agentId) throw new Error("conversation ownership cannot change");
    const safe = redactSensitiveValue(value).value;
    safe.resourceBinding = structuredClone(value.resourceBinding);
    if (value.task?.workspaceAgentBinding && safe.task) safe.task.workspaceAgentBinding = structuredClone(value.task.workspaceAgentBinding);
    if (value.task?.workspaceRunBinding && safe.task) safe.task.workspaceRunBinding = structuredClone(value.task.workspaceRunBinding);
    for (let index = 0; index < value.pastTasks.length; index++) {
      const task = value.pastTasks[index]!.task, target = safe.pastTasks[index]!.task;
      if (task.workspaceAgentBinding) target.workspaceAgentBinding = structuredClone(task.workspaceAgentBinding);
      if (task.workspaceRunBinding) target.workspaceRunBinding = structuredClone(task.workspaceRunBinding);
    }
    return safe;
  }
  /** Skip only an already durable, content-equivalent projection after a fresh verified read.
   * A changed request/checkpoint still takes the original writer lock, CAS and fsync path. */
  saveIfChanged(expectedRevision: number, value: WorkspaceConversation, replyWrite?: ReplyWrite): WorkspaceConversation {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error("invalid expected Workspace revision");
    const current = this.state.read();
    if (current.revision !== expectedRevision) throw new Error("Workspace state changed; refresh before writing");
    const safe = this.prepare(value);
    if (current.revision > 0 && canonical({ ...safe, revision: current.revision }) === canonical(current)) return current;
    return this.save(expectedRevision, value, undefined, replyWrite);
  }
  save(expectedRevision: number, value: WorkspaceConversation, claimProjection?: AgentLifecycleClaimProjection, replyWrite?: ReplyWrite): WorkspaceConversation {
    const safe = this.prepare(value);
    let replyStaged = false, replyCleared = false;
    const committed = this.state.update(expectedRevision, previous => {
      const claim = claimProjection === undefined ? undefined : agentLifecycleClaimProjectionFacts(claimProjection);
      if (claim && (claim.agentId !== value.agentId || claim.sessionId !== value.sessionId || claim.taskId !== value.task?.id
        || claim.runId !== value.task?.workspaceRunBinding?.runId || claim.requestId !== value.requests.at(-1)?.requestId
        || canonical(claim.scope) !== canonical(this.storage.scope) || !sameWorkspaceResourceBinding(claim.resourceBinding, this.state.binding())))
        throw new Error("Lifecycle claim projection scope changed");
      const newClaim = Boolean(claim && previous.task?.id === claim.taskId && previous.task.workspaceRunBinding?.runId === claim.previousRunId
        && claim.runId !== claim.previousRunId && claim.claimRevision > 1);
      if (newClaim && Object.values(previous.runUsage).some(value => value !== 0)) throw new Error("Never-issued claim contradicts recorded usage; retained");
      if (canonical(value.requests.slice(0, previous.requests.length)) !== canonical(previous.requests)
        || value.requests.length < previous.requests.length || value.requests.length > previous.requests.length + 1) throw new Error("Workspace request receipts cannot be rewritten");
      if (previous.attempt && value.attempt && value.attempt.fence < previous.attempt.fence) throw new Error("stale Workspace attempt fence");
      if (previous.attempt?.state === "running" && value.attempt?.attemptId !== previous.attempt.attemptId) throw new Error("running attempt must be recovered before replacement");
      if (previous.attempt && value.attempt?.attemptId !== previous.attempt.attemptId
        && (!value.attempt || value.attempt.fence <= previous.attempt.fence)) throw new Error("new Workspace attempt requires a higher fence");
      for (const key of Object.keys(previous.usage) as (keyof WorkspaceUsage)[]) {
        if (value.usage[key] < previous.usage[key]) throw new Error("Workspace cumulative usage cannot decrease");
        if (!newClaim && previous.task?.id === value.task?.id && value.runUsage[key] < previous.runUsage[key]) throw new Error("Workspace run budget cannot reset on resume");
      }
      if (previous.task && (previous.task.id !== value.task?.id || newClaim)) {
        if (value.pastTasks.length !== previous.pastTasks.length + 1
          || canonical(value.pastTasks.slice(0, -1)) !== canonical(previous.pastTasks)
          || canonical(value.pastTasks.at(-1)?.task) !== canonical(previous.task)
          || canonical(value.pastTasks.at(-1)?.usage) !== canonical(previous.runUsage)) throw new Error("previous Workspace task must be archived atomically");
      } else if (canonical(value.pastTasks) !== canonical(previous.pastTasks)) throw new Error("retained Workspace task history cannot be rewritten");
      if (this.sessionId === this.agentId.slice(3) && previous.history.length && !safe.history.length) {
        new WorkspaceChatWorkStore(this.storage, this.agentId, this.sessionId).clear();
        new WorkspaceChatWorkSubtaskStore(this.storage, this.agentId, this.sessionId).clear();
      }
      if (this.sessionId === this.agentId.slice(3) && previous.task?.workspaceRunBinding?.agent.runtimeId === "claude"
        && (previous.attempt?.attemptId !== safe.attempt?.attemptId || (previous.history.length && !safe.history.length))) {
        try { new WorkspaceClaudeOutcomeStore(this.storage, this.agentId).clear(); }
        catch { /* A stale optional receipt remains unreadable under the next attempt identity. */ }
      }
      if (this.replies) {
        replyCleared = previous.history.length > 0 && safe.history.length === 0;
        try { replyStaged = this.replies.stage(previous, { ...safe, revision: expectedRevision + 1 }, replyWrite); }
        catch {
          // A plain message/checkpoint must still be saved. A stale anchor cannot be read back
          // as a valid index. Only an explicitly quoted send requires a durable pre-CAS intent.
          if (replyWrite?.reply) throw new WorkspaceReplyUnavailableError();
        }
      } else if (replyWrite?.reply) throw new WorkspaceReplyUnavailableError();
      return safe;
    });
    if (this.replies && (replyStaged || replyCleared)) {
      try {
        this.withReplies((index, current) => {
          if (current.revision !== committed.revision) return; // a newer writer owns recovery
          if (replyCleared && !current.history.length) index.clear();
          else index.recover(current);
        });
      } catch {
        // The conversation is already committed. Never report a failed send here; an explicit
        // quoted caller confirms the accepted index before dispatch. Readers fail closed.
      }
    }
    return committed;
  }
}
