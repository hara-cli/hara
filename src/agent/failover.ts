// App-level failover — what to do when a provider turn ENDS in an error after the central replay-safe
// transport retry policy has finished. When the attempt is still replay-safe, runAgent first retries context
// overflow once with a tighter bounded snapshot; this module then decides whether a remaining error may
// advance to another authorized connection.

import { coreText, type CoreMessageKey } from "../i18n/messages.js";
import type { Locale } from "../i18n/locale.js";
import { isRuntimeFailureKind, runtimeFailureKind, type RuntimeFailureKind } from "../agent-runtime/failure-envelope.js";

/** Existing content-free observation vocabulary; keep session/runtime-item DTOs unchanged. */
export type ProviderErrorKind =
  | "runtime_proxy"
  | "context_overflow"
  | "quota_exhausted"
  | "region_unavailable"
  | "rate_limit"
  | "overloaded"
  | "auth"
  | "timeout"
  | "transient"
  | "circuit_open"
  | "interrupted"
  | "unknown";

// Local Runtime categories never enter provider retry/failover sets. Native timeout has a
// separate internal tag so it cannot inherit the HTTP/network timeout replay policy.
export type ErrKind = ProviderErrorKind | Exclude<RuntimeFailureKind, "timeout"> | "runtime_timeout";

/** A legacy event can observe a generic error without granting its internal recovery policy.
 * Detailed native kinds remain in the unchanged Runtime diagnostic/stage DTOs. */
export function providerObservationErrorKind(kind: ErrKind): ProviderErrorKind {
  if (kind === "runtime_timeout") return "unknown";
  if (isRuntimeFailureKind(kind)) return kind === "runtime_proxy" || kind === "timeout" ? kind : "unknown";
  return kind;
}

function requestWindowQuota(message: string): boolean {
  return /\b(?:requests?|tokens?).{0,50}\b(?:per|minute|hour|day|second|quota|limit)\b|\b(?:rpm|tpm|rpd|tpd)\b|(?:每.{0,8}(?:秒|分钟|分鐘|小时|小時|天)|请求速率|請求速率)/.test(message);
}

function explicitQuotaExhaustion(message: string): boolean {
  const balance = /(?:insufficient|exhausted|depleted|not enough).{0,20}(?:credits?|balance|funds)|(?:credits?|balance|funds).{0,30}(?:exhausted|depleted|insufficient|used up|run out)|(?:积分|積分|余额|餘額|余額).{0,12}(?:不足|耗尽|耗盡|用尽|用盡)/.test(message);
  if (balance) return true;
  // Request/token quotas are rate windows, not evidence of an exhausted account balance.
  if (requestWindowQuota(message)) return false;
  return /insufficient\s+(?:account\s+)?(?:quota|allowance)|(?:quota|allowance).{0,20}(?:exhausted|depleted|used up|run out)|(?:exhausted|depleted).{0,20}(?:quota|allowance)|(?:额度|額度|配额|配額).{0,12}(?:不足|耗尽|耗盡|用尽|用盡)/.test(message);
}

/** Prefer Hara Runtime diagnostics over provider status/prose. Legacy provider message patterns
 * include the Chinese strings DashScope/GLM/Qwen return, since hara targets those endpoints. */
export function classifyError(msg: string, status?: number, code?: string): ErrKind {
  const nativeKind = runtimeFailureKind(msg);
  if (nativeKind !== undefined) return nativeKind === "timeout" ? "runtime_timeout" : nativeKind;
  const m = (msg || "").toLowerCase();
  const normalizedCode = (code || "").toUpperCase();
  if (/\bruntime_proxy_(?:invalid|unreachable|failed)\b/u.test(m)) return "runtime_proxy";
  if (m === "interrupted") return "interrupted";
  if (normalizedCode === "HARA_CIRCUIT_OPEN" || /connection circuit open/.test(m)) return "circuit_open";
  if (status === 429 || (status === undefined && requestWindowQuota(m))) {
    return normalizedCode === "INSUFFICIENT_QUOTA" || explicitQuotaExhaustion(m.replace(/\s+/g, " "))
      ? "quota_exhausted"
      : "rate_limit";
  }
  if (
    status === 402
    || /(?:insufficient|exhausted|exceeded).{0,20}(?:quota|credit|balance|allowance)/.test(m)
    || /(?:quota|credit|balance|allowance).{0,20}(?:exhausted|exceeded|insufficient)/.test(m)
    || /(?:额度|积分|余额).{0,12}(?:不足|耗尽|用尽|超限)/.test(m)
  ) return "quota_exhausted";
  if (
    /(?:model|service|endpoint).{0,30}(?:not available|unsupported).{0,20}(?:region|location)/.test(m)
    || /(?:region|location).{0,30}(?:not available|unsupported|not supported)/.test(m)
    || /(?:区域|地域|地区).{0,12}(?:不可用|不支持|未开放)/.test(m)
  ) return "region_unavailable";
  if (status === 401 || status === 403 || /unauthor|invalid api key|invalid.*key|forbidden|permission denied|无效|鉴权/.test(m)) return "auth";
  if (status === 429 || /rate.?limit|too many requests|\b429\b|请求过于频繁|限流/.test(m)) return "rate_limit";
  if (status === 529 || status === 503 || /overload|capacity|service unavailable|temporarily unavailable|\b503\b|\b529\b|繁忙|过载/.test(m)) return "overloaded";
  if (/context length|context window|maximum context|maximum.*token|too long|reduce the length|超过最大长度|上下文长度|输入过长/.test(m)) return "context_overflow";
  if (status === 408 || /timeout|timed out|etimedout|econnreset|socket hang up|network/.test(m)) return "timeout";
  if (typeof status === "number" && status >= 500) return "transient";
  return "unknown";
}

// Error kinds where retrying on a DIFFERENT model can plausibly help (it may not be overloaded / may differ).
const FALLBACKABLE = new Set<ErrKind>([
  "overloaded",
  "rate_limit",
  "timeout",
  "transient",
  "context_overflow",
  "quota_exhausted",
  "region_unavailable",
  "circuit_open",
  "unknown",
]);

export interface FailoverState {
  hasFallback: boolean;
  triedFallback: boolean;
  /** False after any provider stream activity, visible output, or tool call. */
  replaySafe?: boolean;
  /** Capability/health policy for the exact fallback connection. */
  compatible?: boolean;
  /** Account-scoped failures may move only to another underlying provider account. */
  differentAccount?: boolean;
  /** @deprecated Compatibility alias for direct embedders compiled against 0.170. */
  differentConnection?: boolean;
}

/** Decide the recovery for an errored turn: advance to another authorized route or fail. Authentication and
 * exhausted allowance are account-scoped, so another label/model on the same key cannot recover them. A user
 * interruption never switches. Context overflow may use a known larger-context model after bounded compaction. */
export function failoverAction(kind: ErrKind, s: FailoverState): "fallback" | "fail" {
  if (kind === "runtime_proxy" || kind === "interrupted" || s.replaySafe === false || s.compatible === false) return "fail";
  const differentAccount = s.differentAccount ?? s.differentConnection;
  if ((kind === "auth" || kind === "quota_exhausted") && differentAccount !== true) return "fail";
  if (kind === "auth" && s.hasFallback && !s.triedFallback) return "fallback";
  if (s.hasFallback && !s.triedFallback && FALLBACKABLE.has(kind)) return "fallback";
  return "fail";
}

const PROVIDER_FAILURE_COPY: Partial<Record<ErrKind | "model_unavailable", CoreMessageKey>> = {
  auth: "core.provider.auth",
  rate_limit: "core.provider.rate_limit",
  overloaded: "core.provider.overloaded",
  quota_exhausted: "core.provider.quota_exhausted",
  region_unavailable: "core.provider.region_unavailable",
  model_unavailable: "core.provider.model_unavailable",
  timeout: "core.provider.timeout",
  context_overflow: "core.provider.context_overflow",
  circuit_open: "core.provider.circuit_open",
  runtime_proxy: "core.provider.runtime_proxy",
};

export function providerFailureCopy(kind: ErrKind | "model_unavailable", locale?: Locale): string {
  return coreText(PROVIDER_FAILURE_COPY[kind] ?? "core.provider.failed", locale);
}

/** A short actionable hint appended to the surfaced error message. */
export function errorHint(kind: ErrKind, message?: string): string {
  if (runtimeFailureKind(message) !== undefined) return "";
  switch (kind) {
    case "runtime_proxy":
      return " — check the Workspace runtime proxy and retry explicitly; no direct connection or provider fallback was selected";
    case "auth":
      return " — the configured credential was rejected or expired; update ~/.hara/config.json, the active profile, or its environment variable, then retry. Do not paste the key into chat";
    case "rate_limit":
      return " — rate-limited; wait a moment, or authorize another saved model connection for automatic fallback";
    case "quota_exhausted":
      return " — the provider reported this account allowance or balance is exhausted; select another authorized connection or wait for its reset";
    case "region_unavailable":
      return " — this model or service is unavailable in the connection's region; select an authorized compatible connection";
    case "circuit_open":
      return " — this exact connection is temporarily isolated after repeated failures; retry after its health probe or choose another connection";
    case "overloaded":
      return " — provider overloaded; authorize another saved model connection for automatic fallback";
    case "context_overflow":
      return " — context still too long after bounded retry; use `/compact` or `/new`";
    case "timeout":
      return " — network timeout; check connectivity";
    default:
      return "";
  }
}
