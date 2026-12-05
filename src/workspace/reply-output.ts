import type { ToolUse, TurnResult } from "../providers/types.js";
import { sanitizeAssistantText } from "../agent/assistant-text.js";
import { exact, plain } from "./local-state.js";
import { workspaceReplyPromptText } from "./reply-to.js";
import { workspaceProviderCheckpointDetail, type WorkspaceProviderOutcome } from "./provider-outcome.js";

export const QUOTED_MODEL_OUTPUT_REFUSED = "Workspace quoted model output refused; no tool was executed";
const MAX_TOOL_BYTES = 64 * 1024, MAX_TOOL_NODES = 4096, MAX_DEPTH = 16;
// The guard covers recognizable literal copying, including fragments and common textual
// encodings. It is not a detector for arbitrary paraphrase or arbitrary encryption.
const ECHO_SCALARS = 12;
const compact = (text: string) => text.normalize("NFKC").replace(/[\p{Cf}\s\u0000-\u001f\u007f-\u009f]/gu, "").toLowerCase();
const decodedEscapes = (text: string) => text.replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

function containsQuoteToolCopy(reference: string, interim: string, calls: ToolUse[]): boolean {
  const needle = compact(workspaceReplyPromptText(reference)), scalars = [...needle];
  if (!needle) return true;
  // A short acknowledgement is often part of an unrelated path, tool name or
  // sentence. Require a complete string value for short references, rather
  // than attributing coincidental substrings or JSON field names to the quote.
  const shortReference = scalars.length < ECHO_SCALARS;
  const fragments = new Set([needle]);
  for (let offset = 0; offset + ECHO_SCALARS <= scalars.length; offset++) fragments.add(scalars.slice(offset, offset + ECHO_SCALARS).join(""));
  const echo = (value: string, isValue: boolean): boolean => {
    const normalized = compact(value);
    return normalized.includes("hara-reply-to") || (shortReference
      ? isValue && normalized === needle
      : [...fragments].some(fragment => normalized.includes(fragment)));
  };
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const encodedEcho = (value: string, isValue: boolean): boolean => {
    if (echo(value, isValue) || echo(decodedEscapes(value), isValue)) return true;
    if (/%[0-9a-f]{2}/iu.test(value)) {
      try { if (echo(decodeURIComponent(value), isValue)) return true; } catch { /* Broken URI encoding cannot establish a decoded copy. */ }
    }
    // A recognizable compressed/opaque payload cannot be certified safe in this narrow path.
    if (/\b(?:data:[^,\s]{0,128};base64,|base64:|gzip:|deflate:)/iu.test(value)) return true;
    for (const match of value.matchAll(/[A-Za-z0-9+/_-]{16,}={0,2}/gu)) {
      const token = match[0]!.replace(/-/g, "+").replace(/_/g, "/");
      if (token.length % 4 === 1) continue;
      const bytes = Buffer.from(token, "base64");
      if (bytes.toString("base64").replace(/=+$/u, "") !== token.replace(/=+$/u, "")) continue;
      if (bytes[0] === 0x1f && bytes[1] === 0x8b || bytes[0] === 0x50 && bytes[1] === 0x4b) return true;
      try { if (echo(utf8.decode(bytes), isValue)) return true; } catch { /* Ordinary IDs/paths need not decode to UTF-8. */ }
    }
    for (const match of value.matchAll(/[0-9a-f]{24,}/giu)) {
      if (match[0].length % 2) continue;
      try { if (echo(utf8.decode(Buffer.from(match[0], "hex")), isValue)) return true; } catch { /* A digest is not itself prose. */ }
    }
    return false;
  };
  let bytes = 0, nodes = 0;
  const strings: string[] = [], values: string[] = [];
  const inspectString = (value: string, isValue: boolean): boolean => {
    if (value.length > MAX_TOOL_BYTES || (bytes += Buffer.byteLength(value)) > MAX_TOOL_BYTES) return false;
    if (encodedEcho(value, isValue)) return false;
    strings.push(value); if (isValue) values.push(value);
    return true;
  };
  const visit = (value: unknown, depth = 0): boolean => {
    if (++nodes > MAX_TOOL_NODES || depth > MAX_DEPTH) return false;
    if (typeof value === "string") return inspectString(value, true);
    if (value === null || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) return true;
    if (Array.isArray(value)) return value.every(item => visit(item, depth + 1));
    if (plain(value)) return Object.entries(value).every(([key, item]) => inspectString(key, false) && visit(item, depth + 1));
    return false;
  };
  if (!inspectString(interim, true) || !Array.isArray(calls) || !calls.length || calls.length > 64) return true;
  if (!calls.every(call => plain(call) && exact(call, ["id", "name", "input"]) && typeof call.id === "string" && typeof call.name === "string"
    && plain(call.input) && visit(call))) return true;
  // For long references, retain the cross-field fragment check. Joining fields
  // cannot establish that a short reference occupied a complete value. Keep
  // the frame/opaque-payload guards on both bounded joined views in either case.
  return encodedEcho(strings.join(""), false) || encodedEcho(values.join(""), false);
}

export function quotedModelError(outcome: WorkspaceProviderOutcome, usage?: TurnResult["usage"]): TurnResult {
  return { text: "", toolUses: [], stop: "error", errorMsg: workspaceProviderCheckpointDetail(outcome),
    ...(outcome.httpStatus !== null || outcome.retryAfterMs !== undefined ? { errorMetadata: {
      ...(outcome.httpStatus !== null ? { status: outcome.httpStatus } : {}),
      ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
    } } : {}), ...(usage ? { usage } : {}) };
}

/** Before the Pi bridge, governor, history, or tool observer sees any result.
 * Visible terminal prose is a normal answer; private reasoning and unverified
 * intermediate tool copies are not. Never re-send an incomplete tool protocol. */
export function protectQuotedModelResult(result: TurnResult, reference: string, privateReasoningObserved: boolean): TurnResult {
  const refused = (): TurnResult => ({ text: "", toolUses: [], stop: "error", errorMsg: QUOTED_MODEL_OUTPUT_REFUSED,
    ...(result.usage ? { usage: result.usage } : {}) });
  try {
    const wantsTools = result.stop === "tool_use" || result.toolUses.length > 0;
    if (result.stop === "error") return refused(); // errors are normally projected with quotedModelError at the Host boundary
    if (wantsTools && (privateReasoningObserved || result.continuation !== undefined
      || containsQuoteToolCopy(reference, result.text, result.toolUses))) return refused();
    return { text: sanitizeAssistantText(result.text), toolUses: result.toolUses, stop: result.stop,
      ...(result.usage ? { usage: result.usage } : {}) };
  } catch { return refused(); }
}
