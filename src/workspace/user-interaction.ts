import { coreText } from "../i18n/messages.js";
import { type Locale } from "../i18n/locale.js";
import { randomUUID } from "node:crypto";
import { redactSensitiveText } from "../security/secrets.js";
import { scanMemory } from "../memory/guard.js";
import { exact, plain, text, UUID, WorkspaceJsonState } from "./local-state.js";
import { sameWorkspaceResourceBinding, type WorkspaceResourceBinding, type WorkspaceResourceStorage } from "./resource-context.js";
import type { WorkspaceRunBinding } from "./run-binding.js";
import type { WorkspaceUsage } from "./conversations.js";
import type { WorkspaceQuestionCheck, WorkspaceToolRecoveryAction } from "./question-decisions.js";
import type { WorkspaceExecutionAudit } from "./execution-audit.js";

export type WorkspaceQuestionReason = "lookup_missing" | "lookup_ambiguous" | "tool_problem" | "budget_warning" | "runaway_guard" | "explicit";
/** Optional purpose of a question. rename_target: choose which existing colleague receives a requested new name. */
export type WorkspaceQuestionIntent = "rename_target";
export interface WorkspaceUserQuestion {
  id: string; reason: WorkspaceQuestionReason; question: string; options: string[];
  taskId: string; runId: string;
  header?: string; delivery?: "async"; intent?: WorkspaceQuestionIntent; messageKey?: `core.question.${WorkspaceQuestionReason}`;
}

// Unified Workspace interaction contract (Hara-owned; modelled on a request/decision pair). Every
// user-facing pause is one request kind on one channel. permission and plan_review are always sync.
export const WORKSPACE_INTERACTION_LIFECYCLE_CAPABILITY = "workspace.interaction-lifecycle.v1";
export const WORKSPACE_QUESTION_WITHDRAWAL_CAPABILITY = "workspace.question-withdrawal.v1";
export const isWorkspaceOrdinaryQuestion = (question: WorkspaceUserQuestion) => question.reason === "explicit" || question.reason === "lookup_ambiguous";
export type WorkspaceInteractionKind = "permission" | "ask_user_question" | "plan_review";
export type WorkspaceInteractionDelivery = "sync" | "async";
export type WorkspaceInteractionDismissReason = "paused" | "aborted" | "run_ended" | "superseded";
type RunEnd = "run_ended" | "aborted";
type WithdrawalEvidence = { afterMessageId: string; afterMessageAt: string };
export type WorkspaceClosedQuestion = { requestId: string; kind: "ask_user_question"; runId: string; taskId: string }
  & ({ outcome: RunEnd | "superseded" } | ({ outcome: "withdrawn" } & WithdrawalEvidence));
export interface WorkspaceAskUserQuestionRequest {
  requestId: string; kind: "ask_user_question"; delivery: WorkspaceInteractionDelivery;
  questions: { question: string; header?: string; options: string[]; optionDetails?: WorkspaceQuestionOption[] }[];
  metadata: { reason: WorkspaceQuestionReason; intent?: WorkspaceQuestionIntent; taskId: string; runId: string;
    failures?: ReturnType<WorkspaceExecutionAudit["recentToolFailures"]>; choices?: { action: WorkspaceToolRecoveryAction; recommended: boolean }[];
    headingTarget?: string; displayId?: string; canContinueWithAssumption?: true; canFollowUp?: true; why?: string; missing?: string; checked?: WorkspaceQuestionCheck[] };
}
export interface WorkspaceQuestionOption { label: string; note?: string; recommended?: true; source?: "workspace_roster" }
export const workspaceQuestionOptions = (question: WorkspaceUserQuestion): WorkspaceQuestionOption[] =>
  question.options.map(label => ({ label }));
export interface WorkspacePermissionRequest {
  requestId: string; kind: "permission"; delivery: "sync"; action: string; summary: string; requestedAt?: string; expiresAt?: string; metadata: { runId: string };
}
export interface WorkspacePlanReviewRequest {
  requestId: string; kind: "plan_review"; delivery: "sync"; plan: string; metadata: { taskId: string; runId: string };
}
export type WorkspaceInteractionRequest = WorkspaceAskUserQuestionRequest | WorkspacePermissionRequest | WorkspacePlanReviewRequest;
export type WorkspaceInteractionDecision =
  | { requestId: string; kind: "ask_user_question"; dismissed: false; answers: string[] }
  | { requestId: string; kind: "permission"; dismissed: false; behavior: "allow" | "deny" }
  | { requestId: string; kind: "plan_review"; dismissed: false; behavior: "approve" | "reject" }
  | { requestId: string; kind: WorkspaceInteractionKind; dismissed: true; reason: WorkspaceInteractionDismissReason };

/** Only an ask may be delivered asynchronously; an approval is never answered "later". */
export function assertWorkspaceInteractionDelivery(kind: WorkspaceInteractionKind, delivery: WorkspaceInteractionDelivery): void {
  if (delivery === "async" && kind !== "ask_user_question") throw new Error(`${kind} interactions are always synchronous`);
}
export function workspaceAskInteraction(q: WorkspaceUserQuestion): WorkspaceAskUserQuestionRequest {
  return { requestId: q.id, kind: "ask_user_question", delivery: q.delivery ?? "sync",
    questions: [{ question: q.question, ...(q.header ? { header: q.header } : {}), options: [...q.options],
      ...(q.options.length ? { optionDetails: workspaceQuestionOptions(q) } : {}) }],
    metadata: { reason: q.reason, ...(q.intent ? { intent: q.intent } : {}), taskId: q.taskId, runId: q.runId } };
}
export function workspacePermissionInteraction(card: { id: string; kind: string; runId: string; requestedAt?: string; expiresAt?: string; draft?: { displayName?: unknown } }): WorkspacePermissionRequest {
  assertWorkspaceInteractionDelivery("permission", "sync");
  const name = typeof card.draft?.displayName === "string" ? card.draft.displayName : "";
  return { requestId: card.id, kind: "permission", delivery: "sync", action: card.kind, summary: name ? `${card.kind}: ${name}` : card.kind,
    ...(card.requestedAt ? { requestedAt: card.requestedAt } : {}), ...(card.expiresAt ? { expiresAt: card.expiresAt } : {}), metadata: { runId: card.runId } };
}
/** plan_review has a reserved slot only; no Workspace producer or resolver exists yet. */
export function workspacePlanReviewInteraction(): never {
  throw new Error("plan_review interactions are not implemented in Workspace yet");
}

export interface WorkspaceAsyncAnswer { id: string; question: string; answer: string }
type Decision = { id: string } & ({ outcome: "answered" | WorkspaceInteractionDismissReason } | ({ outcome: "withdrawn" } & WithdrawalEvidence));
interface State {
  revision: number; resourceBinding: WorkspaceResourceBinding; runId: string; fuseNextAt: number;
  prepared: boolean; answeredQuestionIds: string[]; dismissed: boolean; referenceAcknowledged: boolean; misses: number; failures: number; budgetAcknowledged: boolean;
  question: WorkspaceUserQuestion | null;
  asyncQuestions: WorkspaceUserQuestion[]; asyncAnswers: WorkspaceAsyncAnswer[]; decisions: Decision[];
}
const LEGACY_KEYS = ["revision", "resourceBinding", "runId", "prepared", "answeredQuestionIds", "dismissed", "referenceAcknowledged", "misses", "failures", "budgetAcknowledged", "question"];
const QUESTION_KEYS = ["id", "reason", "question", "options", "taskId", "runId"], QUESTION_OPTIONAL = ["header", "delivery", "intent", "messageKey"];
const OUTCOMES = ["answered", "paused", "aborted", "run_ended", "superseded"];
function validWithdrawalEvidence(value: Record<string, unknown>): boolean {
  return typeof value.afterMessageId === "string" && UUID.test(value.afterMessageId) && value.afterMessageId !== value.id
    && typeof value.afterMessageAt === "string" && Number.isFinite(Date.parse(value.afterMessageAt))
    && new Date(value.afterMessageAt).toISOString() === value.afterMessageAt;
}
/** Unanswered async questions that may coexist in one run. */
export const MAX_ASYNC_QUESTIONS = 3;
// Batch admission treats roster enumeration as context work. Successful agent_list results do not
// count as missing references: enumeration has no query-specific resolved/missing evidence.
// Failed listings still enter observe()'s ordinary consecutive tool-failure counter.
const LOOKUPS = new Set(["workspace_context_lookup", "workspace_memory_search", "workspace_project_memory", "agent_list"]);
const REASONS = ["lookup_missing", "lookup_ambiguous", "tool_problem", "budget_warning", "runaway_guard", "explicit"];
function safe(value: string, cap: number): string {
  const result = redactSensitiveText(value).text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, cap);
  return scanMemory(result).ok ? result : "Please clarify the missing context.";
}
export function workspaceRenameTargetQuestion(newName: string, language: boolean | Locale): string {
  const name = safe(newName, 120);
  return coreText("core.question.rename", typeof language === "boolean" ? language ? "zh-Hans" : "en" : language, { name });
}

/** A run-bound gate, independent of model instructions. The caller owns the session lease; the JSON
 * store adds cross-process CAS/identity checks. The legacy miss counter remains readable. */
export class WorkspaceUserInteraction {
  private readonly state: WorkspaceJsonState<State>;
  private lookupBatch = false;
  private readonly locale: Locale;
  constructor(storage: WorkspaceResourceStorage, private readonly binding: Readonly<WorkspaceRunBinding>,
    private readonly taskId: string, language: boolean | Locale) {
    this.locale = typeof language === "boolean" ? language ? "zh-Hans" : "en" : language;
    const validQuestion = (q: unknown, delivery: "sync" | "async"): boolean => plain(q)
      && Object.keys(q).every(key => QUESTION_KEYS.includes(key) || QUESTION_OPTIONAL.includes(key)) && QUESTION_KEYS.every(key => Object.hasOwn(q, key))
      && typeof q.id === "string" && UUID.test(q.id) && REASONS.includes(String(q.reason)) && text(q.question, 800)
      && q.taskId === taskId && q.runId === binding.runId && Array.isArray(q.options) && q.options.length <= 8 && q.options.every(item => text(item, 300))
      && (q.messageKey === undefined || q.messageKey === `core.question.${q.reason}`)
      && (q.header === undefined || text(q.header, 120)) && (q.intent === undefined || q.intent === "rename_target")
      && (delivery === "async" ? q.delivery === "async" : q.delivery === undefined);
    this.state = new WorkspaceJsonState(storage, `interaction-${binding.runId}.json`, raw => {
      // Pre-interaction-v2 files lack the async/decision fields; read them as empty, write the full shape.
      const legacy = plain(raw) && exact(raw, LEGACY_KEYS) ? { ...raw, asyncQuestions: [], asyncAnswers: [], decisions: [] } : raw;
      const value = plain(legacy) && !Object.hasOwn(legacy, "fuseNextAt") ? { ...legacy, fuseNextAt: 100 } : legacy;
      if (!plain(value) || !exact(value, [...LEGACY_KEYS, "asyncQuestions", "asyncAnswers", "decisions", "fuseNextAt"])
        || !Number.isSafeInteger(value.fuseNextAt) || Number(value.fuseNextAt) < 100
        || !Array.isArray(value.asyncQuestions) || value.asyncQuestions.length > MAX_ASYNC_QUESTIONS || !value.asyncQuestions.every(q => validQuestion(q, "async"))
        || !Array.isArray(value.asyncAnswers) || value.asyncAnswers.length > MAX_ASYNC_QUESTIONS
        || !value.asyncAnswers.every(row => plain(row) && exact(row, ["id", "question", "answer"]) && typeof row.id === "string" && UUID.test(row.id) && text(row.question, 800) && text(row.answer, 2000))
        || !Array.isArray(value.decisions) || value.decisions.length > 64
        || !value.decisions.every(row => plain(row) && typeof row.id === "string" && UUID.test(row.id)
          && (row.outcome === "withdrawn" ? exact(row, ["id", "outcome", "afterMessageId", "afterMessageAt"]) && validWithdrawalEvidence(row)
            : exact(row, ["id", "outcome"]) && OUTCOMES.includes(String(row.outcome))))
        || !Number.isSafeInteger(value.revision) || Number(value.revision) < 0 || value.runId !== binding.runId
        || !sameWorkspaceResourceBinding(value.resourceBinding as WorkspaceResourceBinding, this.state.binding())
        || !Array.isArray(value.answeredQuestionIds) || value.answeredQuestionIds.length > 64
        || !value.answeredQuestionIds.every(id => typeof id === "string" && UUID.test(id))
        || new Set(value.answeredQuestionIds).size !== value.answeredQuestionIds.length
        || typeof value.dismissed !== "boolean" || typeof value.prepared !== "boolean" || typeof value.referenceAcknowledged !== "boolean" || typeof value.budgetAcknowledged !== "boolean"
        || !Number.isSafeInteger(value.misses) || Number(value.misses) < 0 || Number(value.misses) > 2
        || !Number.isSafeInteger(value.failures) || Number(value.failures) < 0 || Number(value.failures) > 2) throw new Error("invalid Workspace interaction state; execution refused");
      if (value.question !== null && !validQuestion(value.question, "sync")) throw new Error("invalid Workspace pending question; execution refused");
      return value as unknown as State;
    }, () => ({ revision: 0, resourceBinding: this.state.binding(), runId: binding.runId,
      fuseNextAt: 100, prepared: false, answeredQuestionIds: [], dismissed: false, referenceAcknowledged: false, misses: 0, failures: 0, budgetAcknowledged: false, question: null,
      asyncQuestions: [], asyncAnswers: [], decisions: [] }));
  }
  question(): WorkspaceUserQuestion | null { const s = this.state.read(); return s.dismissed ? null : s.question; }
  retainedQuestion(): WorkspaceUserQuestion | null { return this.state.read().question; }
  /** Every visible ask on the unified channel: the blocking sync question first, then async cards. */
  pendingInteractions(): WorkspaceAskUserQuestionRequest[] {
    const s = this.state.read();
    return [...(s.question && !s.dismissed ? [s.question] : []), ...s.asyncQuestions].map(workspaceAskInteraction);
  }
  /** The recorded resolution of a request, or null while it is still open/unknown. */
  decision(requestId: string): { requestId: string; dismissed: false } | { requestId: string; dismissed: true; reason: WorkspaceInteractionDismissReason | "withdrawn" } | null {
    const row = [...this.state.read().decisions].reverse().find(item => item.id === requestId);
    if (!row) return null;
    return row.outcome === "answered" ? { requestId, dismissed: false } : { requestId, dismissed: true, reason: row.outcome };
  }
  closedQuestions(ended?: RunEnd): WorkspaceClosedQuestion[] {
    const s = this.state.read();
    const open = new Set([...(s.question ? [s.question.id] : []), ...s.asyncQuestions.map(q => q.id)]);
    const latest = new Map(s.decisions.map(row => [row.id, row]));
    for (const id of open) {
      if (ended) latest.set(id, { id, outcome: ended });
      else latest.delete(id);
    }
    return [...latest.values()].flatMap<WorkspaceClosedQuestion>(row => {
      const identity = { requestId: row.id, kind: "ask_user_question" as const, runId: this.binding.runId, taskId: this.taskId };
      if (row.outcome === "withdrawn") return [{ ...identity, outcome: row.outcome, afterMessageId: row.afterMessageId, afterMessageAt: row.afterMessageAt }];
      return row.outcome === "run_ended" || row.outcome === "aborted" || row.outcome === "superseded" ? [{ ...identity, outcome: row.outcome }] : [];
    }).slice(-64);
  }
  ordinaryQuestion(id: string): WorkspaceUserQuestion | undefined {
    const state = this.state.read();
    const question = state.question?.id === id && !state.dismissed ? state.question : state.asyncQuestions.find(row => row.id === id);
    return question && isWorkspaceOrdinaryQuestion(question) ? question : undefined;
  }
  /** The Host owns the matching accepted follow-up and the conversation lease. */
  withdrawOrdinaryQuestion(id: string, evidence: WithdrawalEvidence): void {
    const state = this.state.read();
    const sync = state.question?.id === id && !state.dismissed ? state.question : undefined;
    const question = sync ?? state.asyncQuestions.find(row => row.id === id);
    const row = { id, outcome: "withdrawn" as const, ...evidence };
    if (!question || !isWorkspaceOrdinaryQuestion(question) || !validWithdrawalEvidence(row))
      throw new Error("Workspace ordinary question or follow-up changed");
    this.state.update(state.revision, value => ({ ...value, ...(sync ? { question: null, dismissed: false } : {}),
      asyncQuestions: value.asyncQuestions.filter(item => item.id !== id), decisions: [...value.decisions, row].slice(-64) }));
  }
  hasAsyncQuestions(): boolean { return this.state.read().asyncQuestions.length > 0; }
  isDismissed(): boolean { return this.state.read().dismissed; }
  /** Hide the sync card without answering it. The question stays retained: a continuation reopens it. */
  dismiss(reason: Extract<WorkspaceInteractionDismissReason, "paused" | "aborted"> = "paused"): void {
    const s = this.state.read();
    if (!s.dismissed && s.question) this.state.update(s.revision, value => ({ ...value, dismissed: true, decisions: [...value.decisions, { id: s.question!.id, outcome: reason }].slice(-64) }));
    else if (!s.dismissed) this.state.update(s.revision, value => ({ ...value, dismissed: true }));
  }
  /** Post a non-blocking ask. Work that does not depend on the answer may continue. */
  requestAsync(question: string, options: string[] = [], header?: string): WorkspaceUserQuestion {
    const s = this.state.read();
    if (!s.prepared) throw new Error("Workspace context preflight has not completed");
    if (s.asyncQuestions.length >= MAX_ASYNC_QUESTIONS) throw new Error(`At most ${MAX_ASYNC_QUESTIONS} async questions may wait at once; continue without asking again`);
    const label = header ? safe(header, 120) : "";
    const q: WorkspaceUserQuestion = { id: randomUUID(), reason: "explicit", question: safe(question, 800),
      options: options.slice(0, 8).map(option => safe(option, 300)).filter(Boolean), taskId: this.taskId, runId: this.binding.runId,
      ...(label ? { header: label } : {}), delivery: "async" };
    this.state.update(s.revision, value => ({ ...value, asyncQuestions: [...value.asyncQuestions, q] })); return q;
  }
  /** Record a user's answer to a still-open async question; it is delivered at the next model boundary. */
  answerAsync(questionId: string, answer: string): void {
    const s = this.state.read(), q = s.asyncQuestions.find(item => item.id === questionId);
    if (!q) throw new Error("Workspace async question was answered, dismissed or expired; refresh before answering");
    const value = redactSensitiveText(answer).text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, " ").trim().slice(0, 2000);
    if (!value) throw new Error("Workspace async answer is empty");
    this.state.update(s.revision, current => ({ ...current, asyncQuestions: current.asyncQuestions.filter(item => item.id !== questionId),
      asyncAnswers: [...current.asyncAnswers, { id: questionId, question: q.question, answer: value }],
      decisions: [...current.decisions, { id: questionId, outcome: "answered" as const }].slice(-64) }));
  }
  /** Take answers that arrived since the last model boundary (each is delivered once). */
  drainAsyncAnswers(): WorkspaceAsyncAnswer[] {
    const s = this.state.read(); if (!s.asyncAnswers.length) return [];
    this.state.update(s.revision, value => ({ ...value, asyncAnswers: [] })); return s.asyncAnswers;
  }
  closeAsync(reason: RunEnd): number { return this.closeQuestions(reason, false); }
  /** Ending the task consumes any remaining asks without creating an answer or approval. */
  closeQuestions(reason: RunEnd, includeSync = true): number {
    const s = this.state.read(), questions = [...(includeSync && s.question ? [s.question] : []), ...s.asyncQuestions];
    if (!questions.length && !s.asyncAnswers.length) return 0;
    this.state.update(s.revision, value => ({ ...value, ...(includeSync ? { question: null, dismissed: false } : {}), asyncQuestions: [], asyncAnswers: [],
      decisions: [...value.decisions, ...questions.map(q => ({ id: q.id, outcome: reason }))].slice(-64) }));
    return questions.length;
  }
  reconcile(decisions: readonly { callId: string; answer?: string }[] = []): void {
    const question = this.retainedQuestion();
    const decision = question && decisions.find(row => row.callId === question.id);
    if (!decision) return;
    if (question.reason === "tool_problem" && this.isDismissed() && decision.answer === "/continue") this.discardPausedToolQuestion(question.id);
    else this.answer(question.id);
  }
  discardPausedToolQuestion(questionId: string): void {
    const s = this.state.read();
    if (!s.question && s.decisions.some(row => row.id === questionId && row.outcome === "superseded")) return;
    if (!s.dismissed || s.question?.id !== questionId || s.question.reason !== "tool_problem") {
      throw new Error("Workspace paused tool question changed");
    }
    this.state.update(s.revision, value => ({ ...value, question: null, dismissed: false, failures: 0,
      decisions: [...value.decisions, { id: questionId, outcome: "superseded" as const }].slice(-64) }));
  }
  supersedeLookupMiss(questionId: string): void {
    const s = this.state.read();
    if (s.question?.reason !== "lookup_missing" || s.question.id !== questionId) {
      throw new Error("Workspace lookup question changed");
    }
    this.state.update(s.revision, value => ({ ...value, question: null, dismissed: false, misses: 0,
      decisions: [...value.decisions, { id: questionId, outcome: "superseded" as const }].slice(-64) }));
  }
  hasReferenceAnswer(): boolean { return this.state.read().referenceAcknowledged; }
  prepared(): void { const s = this.state.read(); this.state.update(s.revision, value => ({ ...value, prepared: true })); }
  /** Open the one sync ask. An existing gate question (lookup/tool/budget) is never replaced; a newer
   * different explicit ask supersedes an unanswered explicit one, whose card is then closed as dismissed. */
  request(reason: WorkspaceQuestionReason, question?: string, options: string[] = [],
    meta: { header?: string; intent?: WorkspaceQuestionIntent } = {}): WorkspaceUserQuestion {
    const s = this.state.read();
    const messageKey = `core.question.${reason}` as const;
    const label = meta.header ? safe(meta.header, 120) : "";
    const q: WorkspaceUserQuestion = { id: randomUUID(), reason, question: safe(question ?? coreText(messageKey, this.locale), 800), ...(question === undefined ? { messageKey } : {}),
      options: (reason === "runaway_guard" ? [coreText("core.question.continue", this.locale), coreText("core.question.stop", this.locale)] : options).slice(0, 8).map(option => safe(option, 300)).filter(Boolean), taskId: this.taskId, runId: this.binding.runId,
      ...(label ? { header: label } : {}), ...(meta.intent ? { intent: meta.intent } : {}) };
    const old = s.question;
    if (old && (old.reason !== "explicit" || reason !== "explicit"
      || (old.question === q.question && JSON.stringify(old.options) === JSON.stringify(q.options)))) return old;
    this.state.update(s.revision, value => ({ ...value, question: q, dismissed: false,
      decisions: old ? [...value.decisions, { id: old.id, outcome: "superseded" as const }].slice(-64) : value.decisions }));
    return q;
  }
  answer(questionId: string, observedCalls = 0): void {
    const s = this.state.read();
    if (s.answeredQuestionIds.includes(questionId)) return;
    if (!s.question || s.question.id !== questionId) throw new Error("Workspace question changed; refresh before answering");
    const referenceAnswer = ["lookup_missing", "lookup_ambiguous"].includes(s.question.reason);
    const reason = s.question.reason;
    this.state.update(s.revision, value => ({ ...value, question: null, answeredQuestionIds: [...value.answeredQuestionIds, questionId].slice(-64), dismissed: false,
      decisions: [...value.decisions, { id: questionId, outcome: "answered" as const }].slice(-64),
      misses: referenceAnswer ? 0 : value.misses, failures: reason === "tool_problem" ? 0 : value.failures,
      referenceAcknowledged: value.referenceAcknowledged || referenceAnswer,
      budgetAcknowledged: value.budgetAcknowledged || reason === "budget_warning",
      fuseNextAt: reason === "runaway_guard" ? Math.max(value.fuseNextAt, observedCalls) + 100 : value.fuseNextAt }));
  }
  check(usage: Readonly<WorkspaceUsage>, elapsedMs: number): WorkspaceUserQuestion | null {
    const s = this.state.read();
    if (s.question) {
      // A continuation may revisit a deliberately paused question. Reopen its display so the
      // retained question gates dispatch again; this is not an answer or a counter reset.
      if (s.dismissed) this.state.update(s.revision, value => ({ ...value, dismissed: false }));
      return s.question;
    }
    if (!s.prepared) throw new Error("Workspace context preflight has not completed");
    const b = this.binding.budget;
    if (b.mode === "interactive") return usage.modelCalls >= s.fuseNextAt ? this.request("runaway_guard") : null;
    if (!s.budgetAcknowledged && (usage.modelCalls >= Math.ceil(b.maxRounds * 0.8)
      || usage.toolCalls >= Math.ceil(b.maxToolCalls * 0.8)
      || usage.inputTokens + usage.outputTokens >= Math.ceil(b.maxTokens * 0.8)
      || elapsedMs >= b.timeoutMs * 0.8)) return this.request("budget_warning");
    return null;
  }
  beginBatch(names: readonly string[]): void { this.lookupBatch = names.some(name => LOOKUPS.has(name)); }
  admit(name: string): void {
    if (this.retainedQuestion()) throw new Error("Workspace is waiting for the user's answer; no action was dispatched");
    if (this.lookupBatch && !LOOKUPS.has(name) && name !== "ask_user") throw new Error("Resolve context in a separate lookup batch before executing other tools");
  }
  observe(name: string, result: unknown, failed: boolean, confirmedRetry = false): void {
    if (!failed && name === "workspace_context_lookup") {
      let parsed: Record<string, unknown> = {};
      try { const value: unknown = JSON.parse(typeof result === "string" ? result : ""); if (plain(value)) parsed = value; } catch { /* A malformed lookup is not proof of resolution. */ }
      if (parsed.status === "ambiguous") {
        const candidates = Array.isArray(parsed.candidates) ? [...new Set(parsed.candidates.filter(plain)
          .map(row => typeof row.label === "string" ? row.label : typeof row.name === "string" ? row.name : "").filter(Boolean))] : [];
        // A rename whose current colleague matches several people is a choice card, then agent_rename.
        const renameTo = typeof parsed.renameTo === "string" ? parsed.renameTo : "";
        if (candidates.length >= 2) {
          this.request("lookup_ambiguous", renameTo ? workspaceRenameTargetQuestion(renameTo, this.locale) : undefined, candidates,
            renameTo ? { intent: "rename_target" } : {}); return;
        }
      }
    }
    if (!failed) {
      const s = this.state.read();
      if (s.failures && !s.question) this.state.update(s.revision, value => ({ ...value, failures: 0 }));
      return;
    }
    const s = this.state.read(); if (s.question) return;
    const next = this.state.update(s.revision, value => ({ ...value, failures: confirmedRetry ? 2 : Math.min(2, value.failures + 1) }));
    if (next.failures >= 2) this.request("tool_problem");
  }
}
