import type { WorkspaceProviderOutcome } from "../workspace/provider-outcome.js";
import { exact, plain } from "../workspace/local-state.js";
import type { RuntimeFailureKind } from "./failure-envelope.js";

const reasons = {
  host_login_required: ["auth", false, "runtime_auth_required"],
  credentials_rejected: ["auth", false, "runtime_auth_rejected"],
  account_action_required: ["auth", false, "runtime_auth_rejected"],
  billing_blocked: ["billing", false, "runtime_quota"],
  usage_credits_required: ["billing", false, "runtime_quota"],
  usage_window_exhausted: ["rate_limited", true, "runtime_rate_limit"],
  rate_limit: ["rate_limited", true, "runtime_rate_limit"],
  model_unavailable: ["invalid_request", false, "invalid_model"],
  invalid_request: ["invalid_request", false, "runtime_failed"],
  api_timeout: ["timeout", true, "timeout"],
  overloaded: ["server", true, "runtime_failed"],
  server_error: ["server", true, "runtime_failed"],
} as const satisfies Record<string, readonly [WorkspaceProviderOutcome["kind"], boolean, RuntimeFailureKind]>;
type Reason = keyof typeof reasons;
export interface ClaudeProviderFailure {
  kind: WorkspaceProviderOutcome["kind"]; reason: Reason; httpStatus: number | null; retryable: boolean; resetAtMs?: number;
}
export const CLAUDE_RESET_MAX_MS = 7 * 24 * 60 * 60 * 1000;

export function claudeRuntimeFailureKind(reason: Reason): RuntimeFailureKind { return reasons[reason][2]; }

export function isClaudeProviderFailure(value: unknown): value is ClaudeProviderFailure {
  if (!plain(value) || !exact(value, ["kind", "reason", "httpStatus", "retryable", ...(Object.hasOwn(value, "resetAtMs") ? ["resetAtMs"] : [])])
    || typeof value.reason !== "string" || !Object.hasOwn(reasons, value.reason)) return false;
  const [kind, retryable] = reasons[value.reason as Reason];
  return value.kind === kind && value.retryable === retryable
    && (value.httpStatus === null || claudeHttpStatus(value.httpStatus) !== null)
    && (value.reason !== "host_login_required" || value.httpStatus === null)
    && (!Object.hasOwn(value, "resetAtMs") || kind === "rate_limited" && typeof value.resetAtMs === "number"
      && Number.isSafeInteger(value.resetAtMs) && value.resetAtMs > 0);
}

export function claudeHttpStatus(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599 ? value : null;
}

const assistantReasons = new Map<unknown, Reason>([
  ["authentication_failed", "credentials_rejected"], ["oauth_org_not_allowed", "account_action_required"], ["account_on_hold", "account_action_required"],
  ["billing_error", "billing_blocked"], ["rate_limit", "rate_limit"], ["model_not_found", "model_unavailable"],
  ["invalid_request", "invalid_request"], ["server_error", "server_error"],
]);

function statusReason(httpStatus: number | null): Reason | undefined {
  switch (httpStatus) {
    case 401: return "credentials_rejected";
    case 402: return "billing_blocked";
    case 403: return "account_action_required";
    case 408: case 504: return "api_timeout";
    case 429: return "rate_limit";
    case 529: return "overloaded";
    default: return httpStatus === null ? undefined : httpStatus >= 500 ? "server_error" : "invalid_request";
  }
}

/** Called only for a matching, failed terminal frame. Input fields are selected by the wire parser. */
export function classifyClaudeProviderFailure(input: {
  assistantError: unknown; assistantStatus: number | null; terminalStatus: number | null;
  rateLimit: unknown; hostLoginUndetected: boolean; now: number;
}): ClaudeProviderFailure | undefined {
  const { assistantStatus, terminalStatus, rateLimit } = input;
  if (assistantStatus !== null && terminalStatus !== null && assistantStatus !== terminalStatus) return undefined;
  const typed = assistantReasons.get(input.assistantError), status = statusReason(terminalStatus);
  if (typed && status && reasons[typed][0] !== reasons[status][0]
    && !(typed === "server_error" && status === "api_timeout")) return undefined;
  let reason = typed ?? status, resetAtMs: number | undefined;
  if (status === "account_action_required" || status === "overloaded" || status === "api_timeout") reason = status;
  if (input.hostLoginUndetected && reason === "credentials_rejected" && assistantStatus === null && terminalStatus === null)
    reason = "host_login_required";
  if (reason === "rate_limit" && plain(rateLimit) && rateLimit.status === "rejected") {
    if (rateLimit.errorCode === "credits_required") reason = "usage_credits_required";
    else if (rateLimit.errorCode === undefined && (rateLimit.rateLimitType === "five_hour" || rateLimit.rateLimitType === "seven_day")) {
      reason = "usage_window_exhausted";
      // Confirmed with the v2.1.336 native CLI: resetsAt is the server's Unix seconds.
      const seconds = rateLimit.resetsAt;
      if (typeof seconds === "number" && Number.isSafeInteger(seconds)) {
        const absolute = seconds * 1000;
        if (Number.isSafeInteger(absolute) && absolute > input.now && absolute - input.now <= CLAUDE_RESET_MAX_MS)
          resetAtMs = absolute;
      }
    }
  }
  if (!reason) return undefined;
  const [kind, retryable] = reasons[reason];
  return { kind, reason, httpStatus: terminalStatus, retryable, ...(resetAtMs === undefined ? {} : { resetAtMs }) };
}
