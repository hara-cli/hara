/** Closed, content-free Runtime evidence categories. These do not authorize provider recovery. */
export const RUNTIME_FAILURE_KINDS = [
  "not_installed", "version_incompatible", "runtime_auth_required", "runtime_auth_rejected",
  "runtime_network", "runtime_proxy", "invalid_model", "runtime_quota", "runtime_rate_limit",
  "runtime_permission_denied", "runtime_crashed", "project_not_trusted", "timeout", "spawn_failed", "runtime_failed",
] as const;
export type RuntimeFailureKind = typeof RUNTIME_FAILURE_KINDS[number];
const KINDS: ReadonlySet<string> = new Set(RUNTIME_FAILURE_KINDS);
const FAILURE_MARKER = "hara_runtime_failure_v1=";
export const WORKSPACE_RUNTIME_ADMISSION_REASONS_CAPABILITY = "workspace.runtime-admission-reasons.v1";
export const AGY_TOOL_REFUSAL_REASONS = ["agy_controlled_permission_cancelled", "agy_permission_cancelled", "agy_resource_out_of_scope", "agy_native_tool_forbidden", "agy_native_scheduler_forbidden"] as const;
export type AgyToolRefusalReason = typeof AGY_TOOL_REFUSAL_REASONS[number];
export function isAgyToolRefusalReason(value: unknown): value is AgyToolRefusalReason {
  return AGY_TOOL_REFUSAL_REASONS.some(reason => reason === value);
}
export type RuntimeAdmissionReason = "prompt_reference_refused" | "instruction_import_unverified" | "copilot_paused" | AgyToolRefusalReason;

export function validRuntimeAdmissionReason(runtime: unknown, kind: unknown, value: unknown): value is RuntimeAdmissionReason {
  if (isAgyToolRefusalReason(value)) return kind === "runtime_permission_denied" && runtime === "agy";
  if (value === "instruction_import_unverified") return kind === "runtime_failed" && (runtime === "claude" || runtime === "gemini");
  return kind === "runtime_permission_denied" && (value === "copilot_paused" && runtime === "copilot"
    || value === "prompt_reference_refused" && (runtime === "gemini" || runtime === "cursor" || runtime === "agy"));
}

export function isRuntimeFailureKind(value: unknown): value is RuntimeFailureKind {
  return typeof value === "string" && KINDS.has(value);
}

function readEnvelope(message: string) {
  const marker = message.indexOf(FAILURE_MARKER);
  if (marker < 0 || message.length >= 4096 || message.indexOf(FAILURE_MARKER, marker + FAILURE_MARKER.length) >= 0) return;
  const startOfBody = marker + FAILURE_MARKER.length;
  const source = message.slice(startOfBody);
  if (source[0] !== "{") return;
  let quoted = false, escaped = false, start = 0;
  const keys = new Set<string>();
  for (let i = 1; i < source.length; i++) {
    const c = source[i];
    if (c === "\n" || c === "\r") break;
    if (quoted) {
      if (escaped) { escaped = false; continue; }
      if (c === "\\") { escaped = true; continue; }
      if (c === '"') {
        quoted = false;
        if (/^\s*:/.test(source.slice(i + 1))) {
          try {
            const key: string = JSON.parse(source.slice(start, i + 1));
            if (keys.has(key)) return;
            keys.add(key);
          } catch { return; }
        }
      }
    } else if (c === '"') { quoted = true; start = i; }
    else if (c === "{" || c === "[") break;
    else if (c === "}") {
      try {
        const data = JSON.parse(source.slice(0, i + 1)) as Record<string, unknown>;
        return { data, startOfBody, endOfBody: startOfBody + i + 1 };
      } catch { /* A malformed Runtime diagnostic cannot become a provider failure. */ }
      break;
    }
  }
}

/** Undefined means no Runtime marker. A present but invalid envelope remains a Runtime failure;
 * never send its diagnostic fields, numeric timings or trailing prose to provider regexes. */
export function runtimeFailureKind(message: string | undefined): RuntimeFailureKind | undefined {
  if (!message?.includes(FAILURE_MARKER)) return undefined;
  const kind = readEnvelope(message)?.data.kind;
  return isRuntimeFailureKind(kind) ? kind : "runtime_failed";
}

/** Inspect only a canonical Host envelope; never infer reasons from error prose. */
export function runtimeFailureAdmissionReason(message: string | undefined): RuntimeAdmissionReason | undefined {
  if (!message) return undefined;
  const envelope = readEnvelope(message);
  if (!envelope || envelope.endOfBody !== message.length) return undefined;
  const prefix = message.slice(0, envelope.startOfBody - FAILURE_MARKER.length);
  if (prefix && !/^\[[a-z][a-z0-9_-]{0,63} error\] $/u.test(prefix)) return undefined;
  return validRuntimeAdmissionReason(envelope.data.runtime, envelope.data.kind, envelope.data.admissionReason)
    ? envelope.data.admissionReason : undefined;
}

/** Legacy clients use an exact field allowlist. Only a negotiated, current Runtime view may
 * read the added reason, and only in the Host's canonical diagnostic shape. */
export function projectRuntimeFailureMessage(message: string, admissionReasonRuntime?: string): string {
  const envelope = readEnvelope(message);
  if (!envelope || !Object.hasOwn(envelope.data, "admissionReason")) return message;
  const { admissionReason, ...legacy } = envelope.data;
  const prefix = message.slice(0, envelope.startOfBody - FAILURE_MARKER.length);
  if (admissionReasonRuntime === legacy.runtime && (!prefix || /^\[[a-z][a-z0-9_-]{0,63} error\] $/u.test(prefix))
    && envelope.endOfBody === message.length && validRuntimeAdmissionReason(legacy.runtime, legacy.kind, admissionReason)) return message;
  return message.slice(0, envelope.startOfBody) + JSON.stringify(legacy) + message.slice(envelope.endOfBody);
}
