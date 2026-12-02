import { exact, plain, positive, UUID, WorkspaceJsonState } from "./local-state.js";
import { sameWorkspaceResourceBinding, type WorkspaceResourceBinding, type WorkspaceResourceStorage } from "./resource-context.js";

export const WORKSPACE_APPROVAL_DEADLINE_MS = 24 * 60 * 60 * 1000;
const MAX_RECEIPTS = 64;
const OUTCOMES = ["allowed", "declined", "expired", "aborted"] as const;
export type WorkspaceApprovalOutcome = typeof OUTCOMES[number];
type Request = { requestId: string; runId: string; requestedAt: string; expiresAt: string };
export type WorkspaceClosedApproval = Request & { kind: "permission"; outcome: WorkspaceApprovalOutcome; endedAt: string };
type Receipt = Request & ({ outcome: "pending"; endedAt: null } | { outcome: WorkspaceApprovalOutcome; endedAt: string });
interface State { revision: number; resourceBinding: WorkspaceResourceBinding; sessionId: string; receipts: Receipt[] }

const requestFields = ["requestId", "runId", "requestedAt", "expiresAt", "outcome", "endedAt"];
const isoTime = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;

/** A record of the review, scoped to one conversation. It contains no draft or execution authority. */
export class WorkspaceApprovalReceipts {
  private readonly state: WorkspaceJsonState<State>;
  constructor(storage: WorkspaceResourceStorage, sessionId: string) {
    this.state = new WorkspaceJsonState(storage, `workspace-approvals-v1-${sessionId}.json`, raw => {
      if (!plain(raw) || !exact(raw, ["revision", "resourceBinding", "sessionId", "receipts"])
        || !positive(raw.revision) || raw.sessionId !== sessionId
        || !sameWorkspaceResourceBinding(raw.resourceBinding as WorkspaceResourceBinding, this.state.binding())
        || !Array.isArray(raw.receipts) || raw.receipts.length > MAX_RECEIPTS) throw new Error("Invalid Workspace approval receipts");
      const ids = new Set<string>();
      for (const row of raw.receipts) {
        if (!plain(row) || !exact(row, requestFields) || typeof row.requestId !== "string" || !UUID.test(row.requestId)
          || ids.has(row.requestId) || typeof row.runId !== "string" || !UUID.test(row.runId)
          || !isoTime(row.requestedAt) || !isoTime(row.expiresAt) || Date.parse(row.expiresAt) <= Date.parse(row.requestedAt)
          || Date.parse(row.expiresAt) - Date.parse(row.requestedAt) > WORKSPACE_APPROVAL_DEADLINE_MS
          || (row.outcome === "pending" ? row.endedAt !== null : !OUTCOMES.includes(row.outcome as WorkspaceApprovalOutcome)
            || !isoTime(row.endedAt) || row.endedAt < row.requestedAt
            || (row.outcome === "expired" ? row.endedAt !== row.expiresAt : row.endedAt >= row.expiresAt))) throw new Error("Invalid Workspace approval receipt");
        ids.add(row.requestId);
      }
      return structuredClone(raw) as unknown as State;
    }, () => ({ revision: 0, resourceBinding: this.state.binding(), sessionId, receipts: [] }));
  }

  begin(request: Request): void {
    const state = this.expire(Date.now());
    if (state.receipts.some(row => row.requestId === request.requestId)) throw new Error("Workspace approval ID already used");
    const pending = state.receipts.filter(row => row.outcome === "pending");
    const slots = MAX_RECEIPTS - pending.length - 1;
    if (slots < 0) throw new Error("Too many pending Workspace approval receipts");
    const terminal = slots ? state.receipts.filter(row => row.outcome !== "pending").slice(-slots) : [];
    this.state.update(state.revision, value => ({ ...value, receipts: [...terminal, ...pending, { ...request, outcome: "pending", endedAt: null }] }));
  }

  settle(requestId: string, outcome: WorkspaceApprovalOutcome, now = Date.now()): WorkspaceApprovalOutcome {
    const state = this.state.read(), receipt = state.receipts.find(row => row.requestId === requestId);
    if (!receipt) throw new Error("Workspace approval receipt is unavailable");
    if (receipt.outcome !== "pending") return receipt.outcome;
    const terminal = now >= Date.parse(receipt.expiresAt) ? "expired" : outcome;
    if (terminal === "expired" && now < Date.parse(receipt.expiresAt)) throw new Error("Workspace approval deadline has not passed");
    this.state.update(state.revision, value => ({ ...value, receipts: value.receipts.map(row => row.requestId === requestId
      ? { ...row, outcome: terminal, endedAt: terminal === "expired" ? row.expiresAt : new Date(Math.max(now, Date.parse(row.requestedAt))).toISOString() } : row) }));
    return terminal;
  }

  private expire(now: number): State {
    const state = this.state.read();
    const due = (row: Receipt) => row.outcome === "pending" && now >= Date.parse(row.expiresAt);
    if (!state.receipts.some(due)) return state;
    return this.state.update(state.revision, value => ({ ...value, receipts: value.receipts.map(row => due(row)
      ? { ...row, outcome: "expired", endedAt: row.expiresAt } : row) }));
  }

  closed(now = Date.now()): WorkspaceClosedApproval[] {
    return this.expire(now).receipts.flatMap(row => row.outcome === "pending" ? [] : [{ ...row, kind: "permission" as const }]);
  }
}
