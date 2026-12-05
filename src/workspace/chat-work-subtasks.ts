import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import type { NeutralMsg } from "../providers/types.js";
import { redactKnownSecrets } from "../security/secrets.js";
import { lexicalSensitiveFileReason } from "../security/sensitive-files.js";
import { isWorkspaceAgentId } from "./agent-binding.js";
import { CREDENTIAL_ARGUMENT_PATTERN, WORKSPACE_CHAT_WORK_HIDDEN } from "./chat-work-commands.js";
import { workspaceFileLinkMessageRef, type WorkspaceFileLinkMessageRef } from "./file-link-source.js";
import { exact, plain, positive, UUID, WorkspaceJsonState } from "./local-state.js";
import { sameWorkspaceResourceBinding, type WorkspaceResourceBinding, type WorkspaceResourceStorage } from "./resource-context.js";
import type { RuntimeStageReport } from "./runtime-stage-events.js";

export const WORKSPACE_LIVE_SUBTASKS_CAPABILITY = "workspace.live-trace.subtasks.v1";
export const WORKSPACE_CHAT_WORK_SUBTASKS_CAPABILITY = "workspace.chat-work.subtasks.v1";

export const MAX_SUBTASKS = 16;
export const MAX_SUBTASK_STEPS = 10_000;
export const MAX_SUBTASK_NAME_CHARS = 40;
export const MAX_SUBTASK_LABEL_CHARS = 60;
const MAX_SUBTASK_SIDECAR_BYTES = 4 * 1024 * 1024;
const MAX_SAVED_SUBTASK_CARDS = 512;
const MAX_RAW_TEXT_CHARS = 8192;

const HEX = /^[a-f0-9]{64}$/u;
const RAW_ESC = /[\x1b\x90\x9b\x9d]/u;
const DISALLOWED_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const STRIP_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const LINE_SPLIT = /[\r\n\u2028\u2029]+/u;
// Strict path rule matching chat-work.ts:153 workQuery, plus URL schemes, www., and emails (B1)
const STRICT_PATH_OR_LOCATOR = /[\\/\u2044\u2215\u29f8]|%[\da-f]{2}|(?:^|\s)~|\b[a-z]:|[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\S+@\S+\.\S+/iu;
const TOKEN_PREFIX = /(?:\b(?:sk[-_][A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{16,}|A(?:KIA|SIA)[0-9A-Z]{16})\b|\bBearer\s+[A-Za-z0-9._~+/=-]{6,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/iu;

export type WorkSubtaskStatus = "running" | "completed" | "error" | "cancelled";
export type WorkSubtaskResultCode =
  | "verified"
  | "retained_receipt"
  | "needs_input"
  | "usage_exhausted"
  | "cancelled"
  | "failed";

/** Closed Host core tool whitelist (M3 / N-b). Unknown, MCP, or extension tools map to "other". */
export const SUBTASK_CORE_TOOL_NAMES = Object.freeze([
  "workspace_read",
  "workspace_write",
  "workspace_verify",
  "workspace_search",
  "workspace_project_memory",
  "workspace_folder_request",
  "workspace_memory_search",
  "workspace_memory_write",
  "workspace_memory_promote",
  "workspace_instruction_update",
  "workspace_native_evidence",
  "ask_user",
  "read_file",
  "write_file",
  "edit_file",
  "ls",
  "grep",
  "bash",
  "shell",
  "other",
] as const);
export type SubtaskCoreToolName = typeof SUBTASK_CORE_TOOL_NAMES[number];
const CORE_TOOL_SET: ReadonlySet<string> = new Set(SUBTASK_CORE_TOOL_NAMES);

export function normalizeSubtaskToolName(raw: unknown): SubtaskCoreToolName | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  return CORE_TOOL_SET.has(trimmed) ? (trimmed as SubtaskCoreToolName) : "other";
}

export interface WorkSubtaskItem {
  id: string;
  startSeq: number;
  agentId: string;
  name: string;
  taskLabel: string;
  status: WorkSubtaskStatus;
  startedOffsetMs: number;
  durationMs: number | null;
  steps: number;
  lastToolName?: SubtaskCoreToolName;
  resultCode?: WorkSubtaskResultCode;
  cancellable?: boolean;
}

export interface WorkSubtaskLiveSnapshot {
  items: readonly WorkSubtaskItem[];
  moreSubtasks?: number;
}

export interface SavedSubtaskCard {
  attemptId: string;
  runId: string;
  agentEpoch: number;
  reply: WorkspaceFileLinkMessageRef;
  subtasks: WorkSubtaskItem[];
  moreSubtasks?: number;
}

const codePoints = (value: string) => Array.from(value);
const clampSteps = (value: number): number =>
  Number.isFinite(value) ? Math.min(MAX_SUBTASK_STEPS, Math.max(0, Math.floor(value))) : 0;

/**
 * Shared B1 sanitizer for both `taskLabel` (max 60) and `name` (max 40).
 * Scans the FULL raw text (raw + NFKC) BEFORE first-line extraction or truncation.
 * Total length INCLUDING trailing "…" never exceeds `maxChars` (N-a).
 */
export function sanitizeSubtaskText(
  raw: unknown,
  maxChars: number,
  knownSecrets: readonly (string | undefined)[] = [],
): string {
  if (typeof raw !== "string" || !raw.length || raw.length > MAX_RAW_TEXT_CHARS) return WORKSPACE_CHAT_WORK_HIDDEN;
  const stripped = stripVTControlCharacters(raw);
  if (RAW_ESC.test(stripped)) return WORKSPACE_CHAT_WORK_HIDDEN;

  // Full-text scan (raw, NFKC, format-stripped, and format-stripped NFKC) before taking first line or truncating (B1 / H1)
  const deformat = stripped.replace(/\p{Cf}/gu, "");
  for (const candidate of [stripped, stripped.normalize("NFKC"), deformat, deformat.normalize("NFKC")]) {
    if (STRICT_PATH_OR_LOCATOR.test(candidate)) return WORKSPACE_CHAT_WORK_HIDDEN;
    if (CREDENTIAL_ARGUMENT_PATTERN.test(candidate)) return WORKSPACE_CHAT_WORK_HIDDEN;
    if (TOKEN_PREFIX.test(candidate)) return WORKSPACE_CHAT_WORK_HIDDEN;
    if (redactKnownSecrets(candidate, knownSecrets).redactions.length > 0) return WORKSPACE_CHAT_WORK_HIDDEN;
    if (lexicalSensitiveFileReason(candidate)) return WORKSPACE_CHAT_WORK_HIDDEN;
  }

  // Split on \r, \n, U+2028, U+2029 and take the first non-empty line
  const firstLine = stripped
    .split(LINE_SPLIT)
    .map(part => part.replace(STRIP_CHARS, " ").replace(/\s+/gu, " ").trim())
    .find(Boolean);
  if (!firstLine) return WORKSPACE_CHAT_WORK_HIDDEN;

  const chars = codePoints(firstLine);
  if (chars.length <= maxChars) return firstLine;
  return chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd() + "…";
}

export function sanitizeSubtaskName(raw: unknown, knownSecrets: readonly (string | undefined)[] = []): string {
  return sanitizeSubtaskText(raw, MAX_SUBTASK_NAME_CHARS, knownSecrets);
}

export function sanitizeSubtaskTaskLabel(raw: unknown, knownSecrets: readonly (string | undefined)[] = []): string {
  return sanitizeSubtaskText(raw, MAX_SUBTASK_LABEL_CHARS, knownSecrets);
}

/**
 * R1 strict priority order for settling a child run:
 * 1. cancelled (user stop latch or child.signal.aborted)
 * 2. needs_input (task.status === "paused" && checkpoint.completion.state === "awaiting_user")
 * 3. verified (outcome.status === "completed" && task.status === "completed" && checkpoint.completion.state === "verified")
 * 4. failed (everything else: empty, halted, error, unverified)
 */
export function classifySubtaskOutcome(input: {
  cancelled?: boolean;
  childSignalAborted?: boolean;
  outcomeStatus?: string;
  taskStatus?: string;
  completionState?: string;
}): { status: Exclude<WorkSubtaskStatus, "running">; resultCode: WorkSubtaskResultCode } {
  if (input.cancelled || input.childSignalAborted) {
    return { status: "cancelled", resultCode: "cancelled" };
  }
  if (input.taskStatus === "paused" && input.completionState === "awaiting_user") {
    return { status: "completed", resultCode: "needs_input" };
  }
  if (input.outcomeStatus === "completed" && input.taskStatus === "completed" && input.completionState === "verified") {
    return { status: "completed", resultCode: "verified" };
  }
  return { status: "error", resultCode: "failed" };
}

function validDisplayField(value: unknown, maxChars: number): value is string {
  if (typeof value !== "string" || !value) return false;
  if (value === WORKSPACE_CHAT_WORK_HIDDEN) return true;
  return !DISALLOWED_CHARS.test(value) && codePoints(value).length <= maxChars;
}

function validStatusResultPair(status: WorkSubtaskStatus, resultCode: unknown): boolean {
  if (status === "running") return resultCode === undefined;
  if (status === "completed") return resultCode === "verified" || resultCode === "retained_receipt" || resultCode === "needs_input";
  if (status === "error") return resultCode === "failed" || resultCode === "usage_exhausted";
  if (status === "cancelled") return resultCode === "cancelled";
  return false;
}

export function isWorkSubtaskItem(value: unknown, mode: "live" | "persisted" = "persisted"): value is WorkSubtaskItem {
  if (!plain(value)) return false;
  const optional = ["lastToolName", "resultCode", "cancellable"].filter(k => Object.hasOwn(value, k));
  if (!exact(value, ["id", "startSeq", "agentId", "name", "taskLabel", "status", "startedOffsetMs", "durationMs", "steps", ...optional])) {
    return false;
  }
  if (typeof value.id !== "string" || !UUID.test(value.id)) return false;
  if (typeof value.startSeq !== "number" || !Number.isSafeInteger(value.startSeq) || value.startSeq <= 0 || value.startSeq > 1_000_000) return false;
  if (!isWorkspaceAgentId(value.agentId)) return false;
  if (!validDisplayField(value.name, MAX_SUBTASK_NAME_CHARS)) return false;
  if (!validDisplayField(value.taskLabel, MAX_SUBTASK_LABEL_CHARS)) return false;
  if (!["running", "completed", "error", "cancelled"].includes(String(value.status))) return false;
  const status = value.status as WorkSubtaskStatus;
  if (mode === "persisted" && status === "running") return false;
  if (typeof value.startedOffsetMs !== "number" || !Number.isSafeInteger(value.startedOffsetMs) || value.startedOffsetMs < 0) return false;
  if (status === "running") {
    if (value.durationMs !== null) return false;
  } else if (typeof value.durationMs !== "number" || !Number.isSafeInteger(value.durationMs) || value.durationMs < 0) {
    return false;
  }
  if (typeof value.steps !== "number" || !Number.isSafeInteger(value.steps) || value.steps < 0 || value.steps > MAX_SUBTASK_STEPS) return false;
  if (!validStatusResultPair(status, value.resultCode)) return false;
  if (Object.hasOwn(value, "lastToolName")) {
    if (mode === "persisted" || status !== "running" || typeof value.lastToolName !== "string" || !CORE_TOOL_SET.has(value.lastToolName)) return false;
  }
  if (Object.hasOwn(value, "cancellable")) {
    if (mode === "persisted" || status !== "running" || typeof value.cancellable !== "boolean") return false;
  }
  return true;
}

export function isWorkSubtaskList(
  items: unknown,
  moreSubtasks: unknown,
  mode: "live" | "persisted" = "persisted",
): items is WorkSubtaskItem[] {
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_SUBTASKS) return false;
  const seenIds = new Set<string>();
  let prevSeq = 0;
  for (const row of items) {
    if (!isWorkSubtaskItem(row, mode)) return false;
    if (seenIds.has(row.id) || row.startSeq <= prevSeq) return false;
    seenIds.add(row.id);
    prevSeq = row.startSeq;
  }
  if (moreSubtasks !== undefined) {
    if (typeof moreSubtasks !== "number" || !Number.isSafeInteger(moreSubtasks) || moreSubtasks <= 0 || moreSubtasks > 10_000) return false;
  }
  return true;
}

/** Verify that a persisted subtask item corresponds to an observed agent_contact tool_call start event in the parent report. */
export function workSubtaskEndsInReport(item: WorkSubtaskItem, report: RuntimeStageReport): boolean {
  const starts = report.events.filter(
    event => event.kind === "tool_call" && event.phase === "start" && event.toolName === "agent_contact" && event.seq === item.startSeq,
  );
  return starts.length === 1;
}

interface LiveSubtaskEntry {
  item: WorkSubtaskItem;
  readLiveChild?: () => { steps: number; lastToolName?: SubtaskCoreToolName } | undefined;
}

/**
 * Parent-job-owned collector (never acquired via AsyncLocalStorage, M4).
 * Freezes terminal state in-closure immediately after child.promise settles (M5).
 */
export class WorkSubtaskCollector {
  private readonly entries: LiveSubtaskEntry[] = [];
  private overflowCount = 0;
  private closed = false;

  constructor(private readonly knownSecrets: readonly (string | undefined)[] = []) {}

  private push(entry: LiveSubtaskEntry): boolean {
    if (this.closed) return false;
    if (this.entries.length >= MAX_SUBTASKS) {
      this.overflowCount++;
      return false;
    }
    this.entries.push(entry);
    return true;
  }

  recordUsageExhausted(startSeq: number | undefined, agentId: string, displayName: string, task: string, startedOffsetMs: number): void {
    if (this.closed || !startSeq || !isWorkspaceAgentId(agentId)) return;
    this.push({
      item: {
        id: randomUUID(),
        startSeq,
        agentId,
        name: sanitizeSubtaskName(displayName, this.knownSecrets),
        taskLabel: sanitizeSubtaskTaskLabel(task, this.knownSecrets),
        status: "error",
        startedOffsetMs: Math.max(0, Math.floor(startedOffsetMs)),
        durationMs: 0,
        steps: 0,
        resultCode: "usage_exhausted",
      },
    });
  }

  recordRetainedReceipt(startSeq: number | undefined, priorRunId: string, agentId: string, displayName: string, task: string, startedOffsetMs: number): void {
    if (this.closed || !startSeq || !UUID.test(priorRunId) || !isWorkspaceAgentId(agentId)) return;
    this.push({
      item: {
        id: priorRunId,
        startSeq,
        agentId,
        name: sanitizeSubtaskName(displayName, this.knownSecrets),
        taskLabel: sanitizeSubtaskTaskLabel(task, this.knownSecrets),
        status: "completed",
        startedOffsetMs: Math.max(0, Math.floor(startedOffsetMs)),
        durationMs: 0,
        steps: 0,
        resultCode: "retained_receipt",
      },
    });
  }

  /**
   * Two-phase delegation tracking (B2-1):
   * 1) Allocates a placeholder item with a synthetic UUID and cancellable=false before host.start().
   * 2) bindChild() replaces id with receipt.runId and binds live child stage reader.
   * 3) settle() freezes terminal state in-closure immediately after await child.promise (or on start throw).
   */
  beginPending(startSeq: number | undefined, agentId: string, displayName: string, task: string, startedOffsetMs: number) {
    if (this.closed || !startSeq || !isWorkspaceAgentId(agentId)) return undefined;
    const entry: LiveSubtaskEntry = {
      item: {
        id: randomUUID(),
        startSeq,
        agentId,
        name: sanitizeSubtaskName(displayName, this.knownSecrets),
        taskLabel: sanitizeSubtaskTaskLabel(task, this.knownSecrets),
        status: "running",
        startedOffsetMs: Math.max(0, Math.floor(startedOffsetMs)),
        durationMs: null,
        steps: 0,
        cancellable: false,
      },
    };
    if (!this.push(entry)) return undefined;
    const startedAt = Date.now();
    let settled = false;
    return {
      bindChild(childRunId: string, readLiveChild: () => { steps: number; lastToolName?: SubtaskCoreToolName } | undefined, cancellable: boolean) {
        if (settled || !UUID.test(childRunId)) return;
        entry.item.id = childRunId;
        entry.item.cancellable = cancellable;
        entry.readLiveChild = readLiveChild;
      },
      settle(result: { status: Exclude<WorkSubtaskStatus, "running">; resultCode: WorkSubtaskResultCode; steps?: number; durationMs?: number }) {
        if (settled) return;
        settled = true;
        const live = entry.readLiveChild?.();
        entry.readLiveChild = undefined;
        entry.item.status = result.status;
        entry.item.resultCode = result.resultCode;
        entry.item.steps = clampSteps(result.steps ?? live?.steps ?? entry.item.steps);
        entry.item.durationMs = Math.max(0, Math.floor(result.durationMs ?? (Date.now() - startedAt)));
        delete entry.item.lastToolName;
        delete entry.item.cancellable;
      },
    };
  }

  snapshot(): WorkSubtaskLiveSnapshot | undefined {
    if (this.closed || !this.entries.length) return undefined;
    const items = this.entries.map(entry => {
      const base = entry.item;
      if (base.status === "running" && entry.readLiveChild) {
        const live = entry.readLiveChild();
        return Object.freeze({
          ...base,
          steps: clampSteps(live?.steps ?? base.steps),
          ...(live?.lastToolName ? { lastToolName: live.lastToolName } : {}),
        });
      }
      return Object.freeze({ ...base });
    });
    return Object.freeze({
      items: Object.freeze(items),
      ...(this.overflowCount > 0 ? { moreSubtasks: this.overflowCount } : {}),
    });
  }

  finish(): { subtasks: WorkSubtaskItem[]; moreSubtasks?: number } | undefined {
    this.closed = true;
    const terminal = this.entries
      .filter(entry => entry.item.status !== "running")
      .map(({ item }) => ({
        id: item.id,
        startSeq: item.startSeq,
        agentId: item.agentId,
        name: item.name,
        taskLabel: item.taskLabel,
        status: item.status,
        startedOffsetMs: item.startedOffsetMs,
        durationMs: item.durationMs,
        steps: clampSteps(item.steps),
        resultCode: item.resultCode!,
      }));
    if (!terminal.length) return undefined;
    return {
      subtasks: terminal,
      ...(this.overflowCount > 0 ? { moreSubtasks: this.overflowCount } : {}),
    };
  }

  discard(): void {
    this.closed = true;
    this.entries.length = 0;
    this.overflowCount = 0;
  }
}

interface SubtaskSidecarArchive {
  revision: number;
  generation: WorkspaceResourceBinding;
  agentId: string;
  sessionId: string;
  cards: SavedSubtaskCard[];
}

function matchesReply(card: SavedSubtaskCard, history: readonly NeutralMsg[]): boolean {
  return workspaceFileLinkMessageRef(history, card.reply.historyIndex)?.digest === card.reply.digest;
}

function parseSavedSubtaskCard(value: unknown): value is SavedSubtaskCard {
  if (!plain(value) || !exact(value, ["attemptId", "runId", "agentEpoch", "reply", "subtasks",
    ...(Object.hasOwn(value, "moreSubtasks") ? ["moreSubtasks"] : [])])) return false;
  if (typeof value.attemptId !== "string" || !UUID.test(value.attemptId)) return false;
  if (typeof value.runId !== "string" || !UUID.test(value.runId)) return false;
  if (!positive(value.agentEpoch)) return false;
  if (!plain(value.reply) || !exact(value.reply, ["historyIndex", "digest"])
    || typeof value.reply.historyIndex !== "number" || !Number.isSafeInteger(value.reply.historyIndex)
    || value.reply.historyIndex < 0 || value.reply.historyIndex >= 4000
    || typeof value.reply.digest !== "string" || !HEX.test(value.reply.digest)) return false;
  return isWorkSubtaskList(value.subtasks, value.moreSubtasks, "persisted");
}

/**
 * M6 independent sidecar archive (`conversation-work-subtasks-<sessionId>.json`).
 * Never modifies `conversation-work-<sessionId>.json` so rolling back to an older Core
 * leaves existing chat-work cards completely intact.
 */
export class WorkspaceChatWorkSubtaskStore {
  private readonly state: WorkspaceJsonState<SubtaskSidecarArchive>;

  constructor(storage: WorkspaceResourceStorage, agentId: string, sessionId: string) {
    if (!isWorkspaceAgentId(agentId) || sessionId !== agentId.slice(3)) throw new Error("Invalid subtask sidecar owner");
    this.state = new WorkspaceJsonState<SubtaskSidecarArchive>(storage, `conversation-work-subtasks-${sessionId}.json`, value => {
      if (!plain(value) || !exact(value, ["revision", "generation", "agentId", "sessionId", "cards"]) || !positive(value.revision)
        || value.agentId !== agentId || value.sessionId !== sessionId
        || !sameWorkspaceResourceBinding(value.generation as WorkspaceResourceBinding, this.state.binding())
        || !Array.isArray(value.cards) || value.cards.length > MAX_SAVED_SUBTASK_CARDS || !value.cards.every(parseSavedSubtaskCard)
        || new Set(value.cards.map(row => row.attemptId)).size !== value.cards.length) {
        throw new Error("Invalid local subtask sidecar archive");
      }
      return value as unknown as SubtaskSidecarArchive;
    }, () => ({ revision: 0, generation: this.state.binding(), agentId, sessionId, cards: [] }), MAX_SUBTASK_SIDECAR_BYTES);
  }

  read(attemptId: string, history: readonly NeutralMsg[]): SavedSubtaskCard | undefined {
    const card = this.state.read().cards.find(row => row.attemptId === attemptId);
    return card && matchesReply(card, history) ? card : undefined;
  }

  save(card: SavedSubtaskCard, history: readonly NeutralMsg[]): void {
    if (!parseSavedSubtaskCard(card) || !matchesReply(card, history)) return;
    const state = this.state.read();
    const cards = [...state.cards.filter(row => row.attemptId !== card.attemptId && matchesReply(row, history)), card]
      .slice(-MAX_SAVED_SUBTASK_CARDS);
    let available = MAX_SUBTASK_SIDECAR_BYTES - 4096;
    let start = cards.length;
    while (start > 0) {
      available -= Buffer.byteLength(JSON.stringify(cards[start - 1])) + 1;
      if (available < 0) break;
      start--;
    }
    this.state.update(state.revision, current => ({ ...current, cards: cards.slice(start) }));
  }

  clear(): void { this.state.remove(); }
}
