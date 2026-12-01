import { createHash, createHmac, randomBytes } from "node:crypto";
import { join, normalize } from "node:path";
import { withPrivateStateLockSync } from "../security/private-state.js";
import { readdirSync, rmSync } from "./resource-fs.js";
import { currentWorkspaceResourceBinding, inspectWorkspaceResourceFile, workspaceResourceDirectory, workspaceStateHome } from "./resource-context.js";
import type { ProviderRetryEvent } from "../providers/types.js";
import type { Tool } from "../tools/registry.js";
import { exact, plain, text, UUID, WorkspaceJsonState } from "./local-state.js";
import { sameWorkspaceResourceBinding, type WorkspaceResourceBinding, type WorkspaceResourceStorage } from "./resource-context.js";
import { isSafeRuntimeTargetLabel } from "./runtime-tool-label.js";
import { isWorkspaceScopedFileTool } from "./scoped-tool-binding.js";

type Outcome = "running" | "completed" | "error" | "cancelled";
export type WorkspaceExecutionError = "provider_error" | "tool_error" | "thrown" | "cancelled" | "budget_exhausted" | null;
const TOOL_ACTIONS = ["read", "edit", "exec", "computer", "other"] as const;
const TOOL_FAILURE_CAUSES = ["transient", "permanent", "unknown_outcome", "permission", "auth", "unclassified"] as const;
const actionEpoch = randomBytes(16).toString("hex");
const actionSecret = randomBytes(32);
const actionKeyShape = /^[a-f0-9]{32}:[a-f0-9]{64}$/u;
export interface WorkspaceToolFailure {
  action: typeof TOOL_ACTIONS[number];
  cause: typeof TOOL_FAILURE_CAUSES[number];
  target?: string;
  outcome: "failed" | "unknown";
  retryable: boolean;
}

export function describeWorkspaceToolFailure(tool: Tool | undefined, target: string | undefined, error: unknown): WorkspaceToolFailure {
  const action = tool?.kind ?? "other";
  const visible = isSafeRuntimeTargetLabel(target) ? { target } : {};
  if (action !== "read" || tool?.trustBoundary === "external" || tool?.classify) {
    return { action, ...visible, cause: "unknown_outcome", outcome: "unknown", retryable: false };
  }
  // Only classify a registered read's fixed error code. Never interpret raw tool replies.
  let code: unknown;
  try { if (error instanceof Error) code = Object.getOwnPropertyDescriptor(error, "code")?.value; }
  catch { /* Uninspectable errors stay unclassified. */ }
  let cause: WorkspaceToolFailure["cause"] = "unclassified";
  if (code === "EACCES" || code === "EPERM" || code === "AUTHORIZATION_DENIED" || code === "HARA_PROTECTED_CONTEXT_FILE"
    || code === "HARA_FOLDER_AUTHORIZATION_REQUIRED" || code === "HARA_FOLDER_CREDENTIAL_BLOCKED") cause = "permission";
  else if (code === "EAUTH" || code === "AUTH_REQUIRED") cause = "auth";
  else if (code === "ETIMEDOUT" || code === "ECONNRESET" || code === "EAGAIN" || code === "EAI_AGAIN") cause = "transient";
  else if (code === "EINVAL" || code === "ENOENT" || code === "ENOTDIR" || code === "HARA_INVALID_UTF8"
    || code === "HARA_NOT_REGULAR_FILE" || code === "HARA_FILE_TOO_LARGE" || code === "HARA_HARD_LINKED_FILE") cause = "permanent";
  return { action, ...visible, cause, outcome: "failed", retryable: cause === "transient" };
}

function validToolFailure(row: unknown): boolean {
  return plain(row) && exact(row, ["action", "cause", "outcome", "retryable", ...(Object.hasOwn(row, "target") ? ["target"] : [])])
    && TOOL_ACTIONS.some(action => action === row.action) && TOOL_FAILURE_CAUSES.some(cause => cause === row.cause)
    && (row.outcome === "unknown" ? row.cause === "unknown_outcome" : row.outcome === "failed" && row.action === "read" && row.cause !== "unknown_outcome")
    && row.retryable === (row.outcome === "failed" && row.cause === "transient")
    && (!Object.hasOwn(row, "target") || isSafeRuntimeTargetLabel(row.target));
}

type Retry = Pick<ProviderRetryEvent, "attempt" | "nextAttempt" | "kind" | "delayMs" | "elapsedMs"> & { status: number | null };
export interface WorkspaceExecutionObservation {
  kind: "model" | "tool"; call: number; name: string; startedAt: number; endedAt: number | null;
  durationMs: number | null; outcome: Outcome; error: WorkspaceExecutionError;
  status: number | null; retryCount: number; retries: Retry[];
  toolFailure?: WorkspaceToolFailure;
  actionKey?: string;
}
interface Audit { revision: number; resourceBinding: WorkspaceResourceBinding; runId: string; agentId: string; operations: WorkspaceExecutionObservation[] }
const nonnegative = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const httpStatus = (value: unknown): value is number | null => value === null || (nonnegative(value) && value >= 100 && value <= 599);
const nullableNumber = (value: unknown) => value === null || nonnegative(value);
const keys = ["kind", "call", "name", "startedAt", "endedAt", "durationMs", "outcome", "error", "status", "retryCount", "retries"];
const retryKeys = ["attempt", "nextAttempt", "kind", "delayMs", "elapsedMs", "status"];
function valid(row: unknown): boolean {
  return plain(row) && exact(row, [...keys, ...["toolFailure", "actionKey"].filter(key => Object.hasOwn(row, key))])
    && (!Object.hasOwn(row, "toolFailure") || row.kind === "tool" && row.outcome === "error" && validToolFailure(row.toolFailure))
    && (!Object.hasOwn(row, "actionKey") || row.kind === "tool" && typeof row.actionKey === "string" && actionKeyShape.test(row.actionKey))
    && ["model", "tool"].includes(String(row.kind))
    && nonnegative(row.call) && row.call > 0 && typeof row.name === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(row.name)
    && nonnegative(row.startedAt) && nullableNumber(row.endedAt) && nullableNumber(row.durationMs)
    && ["running", "completed", "error", "cancelled"].includes(String(row.outcome))
    && (row.error === null || ["provider_error", "tool_error", "thrown", "cancelled", "budget_exhausted"].includes(String(row.error)))
    && httpStatus(row.status) && nonnegative(row.retryCount) && Array.isArray(row.retries) && row.retries.length <= 8
    && row.retries.length <= row.retryCount && row.retries.every(retry => plain(retry) && exact(retry, retryKeys)
      && nonnegative(retry.attempt) && retry.attempt > 0 && nonnegative(retry.nextAttempt) && retry.nextAttempt === retry.attempt + 1
      && ["rate_limit", "overloaded", "timeout", "transient"].includes(String(retry.kind))
      && nonnegative(retry.delayMs) && nonnegative(retry.elapsedMs) && httpStatus(retry.status))
    && (row.outcome === "running" ? row.endedAt === null && row.durationMs === null && row.error === null
      : row.endedAt !== null && row.durationMs !== null && Number(row.endedAt) >= row.startedAt);
}
export const WORKSPACE_EXECUTION_AUDIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function parseAudit(value: unknown, binding: WorkspaceResourceBinding, runId: string, agentId?: string): Audit {
  if (!plain(value) || !exact(value, ["revision", "resourceBinding", "runId", "agentId", "operations"])
    || !nonnegative(value.revision) || value.revision < 1 || value.runId !== runId || !text(value.agentId, 128)
    || (agentId !== undefined && value.agentId !== agentId)
    || !sameWorkspaceResourceBinding(value.resourceBinding as WorkspaceResourceBinding, binding)
    || !Array.isArray(value.operations) || value.operations.length > 320 || !value.operations.every(valid)) throw new Error("invalid Workspace execution audit");
  return value as unknown as Audit;
}

/** Opportunistic cleanup in one already-authorized Workspace; never recurse or follow a file alias.
 * Share the writer's per-file interprocess lock, then re-read and validate before fenced removal.
 * An unfinished row after a crash is unknown physical work, irrespective of its age or UI state.
 * These files are diagnostics only; budgets, checkpoints, receipts and session state are untouched. */
export function pruneWorkspaceExecutionAudits(storage: WorkspaceResourceStorage, now = Date.now()): { removed: number; held: number } {
  if (!nonnegative(now)) throw new Error("invalid execution audit cleanup time");
  return storage.run(() => {
    const directory = workspaceResourceDirectory([]), result = { removed: 0, held: 0 };
    for (const filename of readdirSync(directory)) {
      const match = /^execution-([a-f0-9-]{36})\.json$/.exec(filename);
      if (!match || !UUID.test(match[1]!)) continue;
      try {
        withPrivateStateLockSync(workspaceStateHome(), [], filename.slice(0, -5), () => {
          const file = inspectWorkspaceResourceFile(join(directory, filename), 4 * 1024 * 1024);
          if (!file.snapshot) return;
          const audit = parseAudit(JSON.parse(file.snapshot.text), currentWorkspaceResourceBinding()!, match[1]!);
          if (!audit.operations.length || audit.operations.some(row => row.outcome === "running")) { result.held++; return; }
          const endedAt = Math.max(...audit.operations.map(row => row.endedAt!));
          if (now < endedAt || now - endedAt < WORKSPACE_EXECUTION_AUDIT_TTL_MS) return;
          file.assertCurrent();
          rmSync(file.path);
          result.removed++;
        }, { attempts: 1 });
      } catch { result.held++; } // Invalid, busy or changed entries stay intact; never guess a replacement.
    }
    return result;
  });
}

/** Persist the start before dispatch and the end after physical settlement, including late cancellation.
 * Never retain arguments, output, prompt, reasoning, model names, full paths or raw exceptions.
 * Repeated tool executions are separate call rows; tools are never automatically retried here. */
export class WorkspaceExecutionAudit {
  private readonly state: WorkspaceJsonState<Audit>;
  constructor(storage: WorkspaceResourceStorage, runId: string, agentId: string) {
    this.state = new WorkspaceJsonState(storage, `execution-${runId}.json`, value => {
      return parseAudit(value, this.state.binding(), runId, agentId);
    }, () => ({ revision: 0, resourceBinding: this.state.binding(), runId, agentId, operations: [] }));
  }
  read(): Readonly<Audit> { return this.state.read(); }
  /** The consecutive failed calls that led to the current tool_problem gate. */
  recentToolErrors(rows = this.read().operations.filter(row => row.kind === "tool")) {
    const errors: WorkspaceExecutionObservation[] = [];
    for (let index = rows.length - 1; index >= 0 && errors.length < 2; index--) {
      const row = rows[index]!;
      if (row.outcome !== "error") break;
      // Host-generated folder authorization denials are audited but do not participate in the gate.
      if (row.error === "tool_error" && row.toolFailure?.cause === "permission") continue;
      errors.unshift(row);
    }
    return errors;
  }

  recentToolFailures() {
    return this.recentToolProblem().failures;
  }

  recentToolProblem() {
    const audit = this.read();
    const rows = audit.operations.filter(row => row.kind === "tool");
    const errors = this.recentToolErrors(rows);
    const failures = errors.flatMap((row, index) => {
      const key = row.actionKey;
      if (key && errors.slice(index + 1).some(later => later.actionKey === key)) return [];
      const earlier = rows.slice(0, rows.indexOf(row) + 1).filter(call => call.name === row.name);
      const attempts = key && earlier.every(call => call.actionKey?.slice(0, 32) === key.slice(0, 32))
        ? earlier.filter(call => call.actionKey === key).length : null;
      return [{ tool: row.name, call: row.call, lastAt: row.endedAt, durationMs: row.durationMs, attempts, technicalCode: row.error,
        ...(row.toolFailure ?? { action: "other" as const, cause: "unclassified" as const, outcome: "unknown" as const, retryable: false }) }];
    });
    const readKeys = errors.flatMap(row => row.name === "workspace_read" && row.actionKey
      && row.toolFailure?.action === "read" && row.toolFailure.outcome === "failed" ? [row.actionKey] : []);
    if (!readKeys.length || readKeys.length !== errors.length) return { failures, displayId: undefined, retryActionKey: undefined };

    // The path alone identifies a scoped read. Writes and comparisons can have other operands.
    // A successful read closes that incident; other tools do not change its display identity.
    const keys = [...new Set(readKeys)].sort();
    const lastSuccess = new Map<string, number>();
    for (const row of rows) {
      if (row.actionKey && row.outcome === "completed") lastSuccess.set(row.actionKey, row.call);
    }
    const incidents = keys.map(key => [key, lastSuccess.get(key) ?? 0]);
    const displayId = createHash("sha256").update(JSON.stringify([audit.runId, incidents])).digest("hex");
    return { failures, displayId, retryActionKey: keys.length === 1 ? keys[0] : undefined };
  }

  matchesReadAction(runId: string, tool: Tool | undefined, input: unknown, expected: string) {
    return tool?.name === "workspace_read" && this.fileActionKey(runId, tool, input) === expected;
  }

  private fileActionKey(runId: string, tool: Tool | undefined, input: unknown): string | undefined {
    if (!tool || !isWorkspaceScopedFileTool(tool)) return undefined;
    try {
      if (!plain(input) || Object.hasOwn(input, "grantId")) return undefined;
      const path = Object.getOwnPropertyDescriptor(input, "path")?.value;
      const root = Object.getOwnPropertyDescriptor(input, "root");
      if (!text(path, 512) || root && (!("value" in root) || root.value !== "home" && root.value !== "legacy")) return undefined;
      // Only correlate requests for the same scoped file. The process key never leaves the Host.
      const digest = createHmac("sha256", actionSecret).update(JSON.stringify([runId, tool.name, root?.value ?? "home", normalize(path)])).digest("hex");
      return actionEpoch + ":" + digest;
    } catch { return undefined; }
  }

  start(kind: "model" | "tool", call: number, name: string, tool?: Tool, input?: unknown): number {
    const before = this.state.read(), index = before.operations.length;
    if (index >= 320) throw new Error("Workspace execution audit limit reached");
    const actionKey = kind === "tool" ? this.fileActionKey(before.runId, tool, input) : undefined;
    this.state.update(before.revision, value => ({ ...value, operations: [...value.operations, {
      kind, call, name, startedAt: Date.now(), endedAt: null, durationMs: null, outcome: "running", error: null,
      status: null, retryCount: 0, retries: [], ...(actionKey ? { actionKey } : {}),
    }] }));
    return index;
  }
  retry(index: number, event: ProviderRetryEvent): void {
    this.update(index, row => ({ ...row, retryCount: row.retryCount + 1, retries: [...row.retries.slice(-7), {
      attempt: event.attempt, nextAttempt: event.nextAttempt, kind: event.kind, delayMs: event.delayMs,
      elapsedMs: event.elapsedMs, status: event.status ?? null,
    }] }));
  }
  finish(index: number, durationMs: number, outcome: Exclude<Outcome, "running">, error: WorkspaceExecutionError, status: number | null = null, toolFailure?: WorkspaceToolFailure): void {
    this.update(index, row => ({ ...row, endedAt: Math.max(row.startedAt, Date.now()), durationMs: Math.max(0, Math.round(durationMs)),
      outcome, error, status, ...(toolFailure ? { toolFailure } : {}) }));
  }
  private update(index: number, change: (row: WorkspaceExecutionObservation) => WorkspaceExecutionObservation): void {
    const before = this.state.read(), row = before.operations[index];
    if (!row || row.outcome !== "running") throw new Error("Workspace execution audit operation already ended");
    this.state.update(before.revision, value => ({ ...value, operations: value.operations.map((item, i) => i === index ? change(item) : item) }));
  }
}
