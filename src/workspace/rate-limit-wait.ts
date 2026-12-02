import { setTimeout as delay } from "node:timers/promises";
import { exact, plain, positive, UUID, WorkspaceJsonState } from "./local-state.js";
import { sameWorkspaceResourceBinding, type WorkspaceResourceBinding, type WorkspaceResourceStorage } from "./resource-context.js";

export const WORKSPACE_RATE_LIMIT_WAIT_CAPABILITY = "workspace.rate-limit-wait.v1";
export const WORKSPACE_RATE_LIMIT_WAIT_MS = 60 * 60_000;
const CLOCK_TOLERANCE_MS = 250;
const POLL_MS = 1_000;
const phases = ["waiting", "blocked", "paused", "interrupted", "released"] as const;
type Phase = typeof phases[number];
type RateLimitReceipt = { attemptId: string; resetAt: string | null; waitedOnce: boolean; phase: Phase };
interface State { revision: number; resourceBinding: WorkspaceResourceBinding; runId: string; receipt: RateLimitReceipt | null }
export interface WorkspaceRateLimitView {
  runId: string; resetAt: string | null; waitedOnce: boolean;
  state: "waiting" | "blocked" | "paused" | "interrupted" | "missed";
}

export function workspaceRateLimitResetTime(receivedAt: number, retryAfterMs?: number, accountReset?: string | null): number | null {
  const relative = Number.isSafeInteger(retryAfterMs) && retryAfterMs! > 0 && retryAfterMs! <= 86_400_000 ? receivedAt + retryAfterMs! : 0;
  const account = typeof accountReset === "string" ? Date.parse(accountReset) : NaN;
  const absolute = Number.isFinite(account) && account > receivedAt && account - receivedAt <= 7 * 86_400_000 ? account : 0;
  const time = Math.max(relative, absolute);
  return time > receivedAt ? time : null;
}

/** Proof of spent wait budget, scoped to the run. No saved entry starts a timer or grants a model call. */
export class WorkspaceRateLimitWaitStore {
  private readonly state: WorkspaceJsonState<State>;
  constructor(storage: WorkspaceResourceStorage, readonly runId: string) {
    if (!UUID.test(runId)) throw new Error("Invalid Workspace rate-limit run");
    this.state = new WorkspaceJsonState(storage, `rate-limit-${runId}.json`, value => {
      if (!plain(value) || !exact(value, ["revision", "resourceBinding", "runId", "receipt"])
        || !positive(value.revision) || value.runId !== runId
        || !sameWorkspaceResourceBinding(value.resourceBinding as WorkspaceResourceBinding, this.state.binding())
        || !plain(value.receipt) || !exact(value.receipt, ["attemptId", "resetAt", "waitedOnce", "phase"])
        || typeof value.receipt.attemptId !== "string" || !UUID.test(value.receipt.attemptId)
        || typeof value.receipt.waitedOnce !== "boolean" || !(phases as readonly unknown[]).includes(value.receipt.phase)
        || value.receipt.resetAt !== null && (typeof value.receipt.resetAt !== "string"
          || !Number.isFinite(Date.parse(value.receipt.resetAt)) || new Date(value.receipt.resetAt).toISOString() !== value.receipt.resetAt)
        || value.receipt.phase !== "blocked" && (!value.receipt.waitedOnce || value.receipt.resetAt === null))
        throw new Error("Invalid Workspace rate-limit receipt");
      return value as unknown as State;
    }, () => ({ revision: 0, resourceBinding: this.state.binding(), runId, receipt: null }));
  }

  record(attemptId: string, resetAt: number | null, canWait: boolean): RateLimitReceipt {
    const value = this.state.read(), waiting = canWait && resetAt !== null && !value.receipt?.waitedOnce;
    const receipt: RateLimitReceipt = { attemptId, resetAt: resetAt === null ? null : new Date(resetAt).toISOString(),
      waitedOnce: waiting || value.receipt?.waitedOnce === true, phase: waiting ? "waiting" : "blocked" };
    this.state.update(value.revision, current => ({ ...current, receipt }));
    return receipt;
  }

  finish(attemptId: string, phase: "paused" | "interrupted" | "released"): boolean {
    const value = this.state.read(), receipt = value.receipt;
    if (!receipt || receipt.attemptId !== attemptId || receipt.phase !== "waiting" && !(phase === "interrupted" && receipt.phase === "released")) return false;
    this.state.update(value.revision, current => ({ ...current, receipt: { ...receipt, phase } }));
    return true;
  }

  view(attemptId: string, liveWaiting: boolean, now = Date.now()): WorkspaceRateLimitView | undefined {
    const receipt = this.state.read().receipt;
    if (!receipt || receipt.attemptId !== attemptId || receipt.phase === "released") return;
    const interrupted = receipt.phase === "interrupted" || receipt.phase === "waiting" && !liveWaiting;
    const state = interrupted ? Date.parse(receipt.resetAt!) <= now ? "missed" : "interrupted" : receipt.phase;
    return { runId: this.runId, resetAt: receipt.resetAt, waitedOnce: receipt.waitedOnce, state };
  }
}

interface WaitClock { wall(): number; steady(): number; sleep(ms: number, signal: AbortSignal): Promise<unknown> }
const systemClock: WaitClock = { wall: () => Date.now(), steady: () => performance.now(), sleep: (ms, signal) => delay(ms, undefined, { signal }) };
/** Only a continuously observed deadline can release the retry. Never replay an overdue timer after suspend. */
export async function waitForWorkspaceRateLimit(resetAt: number, signal: AbortSignal, attached: () => boolean, clock = systemClock): Promise<boolean> {
  let wall = clock.wall(), steady = clock.steady();
  if (resetAt <= wall) return false;
  try {
    while (!signal.aborted && attached()) {
      const duration = Math.min(POLL_MS, resetAt - wall);
      await clock.sleep(duration, signal);
      const next = clock.wall(), tick = clock.steady();
      if (signal.aborted || !attached() || next < wall || next - wall > duration + CLOCK_TOLERANCE_MS
        || Math.abs((next - wall) - (tick - steady)) > CLOCK_TOLERANCE_MS) return false;
      if (next >= resetAt) return true;
      wall = next;
      steady = tick;
    }
  } catch { /* Interrupted or unavailable observations never release a retry. */ }
  return false;
}

export const workspaceRateLimitRetryFresh = (resetAt: number, now = Date.now()): boolean =>
  now >= resetAt && now - resetAt <= CLOCK_TOLERANCE_MS;
