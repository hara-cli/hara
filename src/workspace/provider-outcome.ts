import { classifyError } from "../agent/failover.js";
import { runtimeFailureKind } from "../agent-runtime/failure-envelope.js";
import type { ProviderErrorMetadata } from "../providers/types.js";
import { isWorkspaceAgentId } from "./agent-binding.js";
import { exact, plain, positive, UUID, WorkspaceJsonState } from "./local-state.js";
import { sameWorkspaceResourceBinding, type WorkspaceResourceBinding, type WorkspaceResourceStorage } from "./resource-context.js";

export const WORKSPACE_PROVIDER_OUTCOME_CAPABILITY = "workspace.provider-outcome.v1";
const kinds = ["subscription", "billing", "auth", "rate_limited", "timeout", "network", "invalid_request", "server", "unknown"] as const;
type Kind = typeof kinds[number];
export interface WorkspaceProviderOutcome { kind: Kind; httpStatus: number | null; retryable: boolean; retryAfterMs?: number }

const accountId = String.raw`(?:(?:account[ \t]*)?id[ \t]*[:：=]?[ \t]*)?#?[a-z0-9][a-z0-9_-]{0,47}`;
const parenthesizedAccountId = String.raw`(?:\([ \t]*${accountId}[ \t]*\)|（[ \t]*${accountId}[ \t]*）)`;
const englishAccount = String.raw`(?:account(?:[ \t]*${parenthesizedAccountId}[ \t]*|(?:[ \t]*[:：][ \t]*|[ \t]+)${accountId}[ \t]+|[ \t]+))?`;
const chineseAccount = String.raw`(?:[帳账賬][號号戶户](?:[ \t]*${parenthesizedAccountId}|[ \t]*[:：]?[ \t]*${accountId})?[ \t]*)?`;
const subscriptionMessages = [
  new RegExp(String.raw`^(?:(?:your|the)\s+)?${englishAccount}(?:(?:does not have (?:an? )?|(?:has )?no )(?:active|valid) (?:coding\s*plan\s+)?subscription|(?:coding\s*plan\s+)?subscription (?:has expired|expired|is (?:inactive|invalid|expired)))(?=$|[.,:; (])`, "iu"),
  new RegExp(String.raw`^(?:(?:您|你)的?\s*)?${chineseAccount}(?:沒有|没有|無|无)有效的?\s*(?:coding\s*plan\s*)?[訂订][閱阅](?=$|[，。；：,.(（])`, "iu"),
  /^(?:(?:您|你)的?\s*)?(?:coding\s*plan\s*)?[訂订][閱阅](?:已)?(?:過期|过期|無效|无效|失效)(?=$|[，。；：,.(（])/iu,
];
const billingMessages = [
  /^(?:(?:your|the) )?(?:account is in arrears|account balance is insufficient|insufficient account balance|billing (?:is )?(?:inactive|disabled)|billing hard limit reached)(?=$|[.,:; (])/iu,
  new RegExp(String.raw`^(?:(?:您|你)的?\s*)?${chineseAccount}(?:已?欠[費费]|[餘余][額额]不足)(?=$|[，。；：,.(（])`, "iu"),
];
const subscriptionCodes = new Set(["INVALID_SUBSCRIPTION", "SUBSCRIPTION_EXPIRED", "SUBSCRIPTION_INACTIVE"]);
const billingCodes = new Set(["BILLING_DISABLED", "BILLING_HARD_LIMIT_REACHED", "INSUFFICIENT_QUOTA"]);
const timeoutCodes = new Set(["ETIMEDOUT", "ESOCKETTIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
const networkCodes = new Set(["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "ENOTFOUND", "EPIPE", "UND_ERR_SOCKET"]);
const retryableServerStatus = new Set([500, 502, 503, 529]);
const retryAfterStatus = new Set([429, 503, 529]);

export function workspaceProviderBillingKind(message: string, status?: number, code = ""): "subscription" | "billing" | undefined {
  if (status !== 400 || runtimeFailureKind(message) !== undefined) return;
  const detail = message.slice(0, 2_000).replace(/^(?:400\s+)+/u, "").trim();
  if (subscriptionCodes.has(code) || /^(?:InvalidSubscription|SubscriptionExpired|SubscriptionInactive)\s*:/iu.test(detail)
    || detail === "workspace_provider_subscription" || subscriptionMessages.some(pattern => pattern.test(detail))) return "subscription";
  if (billingCodes.has(code) || detail === "workspace_provider_billing" || billingMessages.some(pattern => pattern.test(detail))) return "billing";
}

function isHttpError(value: unknown): value is number { return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599; }
function isRetryAfter(value: unknown): value is number { return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 86_400_000; }
function retryable(kind: Kind, status: number | null) {
  return kind === "rate_limited" || kind === "timeout" || kind === "network" || kind === "server" && status !== null && retryableServerStatus.has(status);
}

/** Call only for an actual Host-owned provider dispatch. Neither raw status prose nor a Native CLI error is evidence. */
export function workspaceProviderOutcome(message: string, metadata?: ProviderErrorMetadata): WorkspaceProviderOutcome {
  const httpStatus = isHttpError(metadata?.status) ? metadata.status : null;
  const code = metadata?.code ?? "";
  let kind: Kind;
  if (httpStatus === null) kind = timeoutCodes.has(code) ? "timeout" : networkCodes.has(code) ? "network" : "unknown";
  else if (httpStatus === 400) kind = workspaceProviderBillingKind(message, httpStatus, code) ?? "invalid_request";
  else if (httpStatus === 401 || httpStatus === 403) kind = "auth";
  else if (httpStatus === 402) kind = "billing";
  else if (httpStatus === 429) kind = classifyError(message, httpStatus, code) === "quota_exhausted" ? "billing" : "rate_limited";
  else if (httpStatus === 408 || httpStatus === 504) kind = "timeout";
  else kind = httpStatus < 500 ? "invalid_request" : "server";

  const canRetry = retryable(kind, httpStatus);
  return { kind, httpStatus, retryable: canRetry, ...(canRetry && httpStatus !== null && retryAfterStatus.has(httpStatus)
    && isRetryAfter(metadata?.retryAfterMs) ? { retryAfterMs: metadata.retryAfterMs } : {}) };
}

export function workspaceProviderCheckpointDetail(outcome: WorkspaceProviderOutcome): string {
  const detail = outcome.kind === "billing" && outcome.httpStatus === 429 ? "account balance is exhausted" : `workspace_provider_${outcome.kind}`;
  return `${outcome.httpStatus === null ? "" : `${outcome.httpStatus} `}${detail}`;
}

function validOutcome(value: unknown): value is WorkspaceProviderOutcome {
  if (!plain(value) || !exact(value, ["kind", "httpStatus", "retryable", ...(Object.hasOwn(value, "retryAfterMs") ? ["retryAfterMs"] : [])])
    || !kinds.some(kind => kind === value.kind) || (value.httpStatus !== null && !isHttpError(value.httpStatus))) return false;
  return value.retryable === retryable(value.kind as Kind, value.httpStatus)
    && (!Object.hasOwn(value, "retryAfterMs") || value.retryable && value.httpStatus !== null
      && retryAfterStatus.has(value.httpStatus) && isRetryAfter(value.retryAfterMs));
}

interface Failure { runId: string; attemptId: string; modelCall: number; outcome: WorkspaceProviderOutcome }
interface State { revision: number; resourceBinding: WorkspaceResourceBinding; agentId: string; sessionId: string; failure: Failure | null }

/** One final provider result per private conversation. Keep legacy execution-audit and conversation formats readable on rollback. */
export class WorkspaceProviderOutcomeStore {
  private readonly state: WorkspaceJsonState<State>;
  constructor(storage: WorkspaceResourceStorage, agentId: string, sessionId: string) {
    if (!isWorkspaceAgentId(agentId) || !UUID.test(sessionId)) throw new Error("Invalid Workspace provider outcome owner");
    this.state = new WorkspaceJsonState(storage, `provider-outcome-${sessionId}.json`, value => {
      if (!plain(value) || !exact(value, ["revision", "resourceBinding", "agentId", "sessionId", "failure"])
        || !positive(value.revision) || value.agentId !== agentId || value.sessionId !== sessionId
        || !sameWorkspaceResourceBinding(value.resourceBinding as WorkspaceResourceBinding, this.state.binding())
        || !plain(value.failure) || !exact(value.failure, ["runId", "attemptId", "modelCall", "outcome"])
        || typeof value.failure.runId !== "string" || !UUID.test(value.failure.runId)
        || typeof value.failure.attemptId !== "string" || !UUID.test(value.failure.attemptId)
        || !positive(value.failure.modelCall) || !validOutcome(value.failure.outcome)) throw new Error("Invalid Workspace provider outcome evidence");
      return value as unknown as State;
    }, () => ({ revision: 0, resourceBinding: this.state.binding(), agentId, sessionId, failure: null }));
  }

  record(failure: Failure): void {
    const before = this.state.read();
    this.state.update(before.revision, value => ({ ...value, failure }));
  }

  read(runId: string, attemptId: string, modelCall: number, httpStatus: number | null) {
    const { failure } = this.state.read();
    if (failure?.runId === runId && failure.attemptId === attemptId && failure.modelCall === modelCall
      && failure.outcome.httpStatus === httpStatus) return failure.outcome;
  }
}
