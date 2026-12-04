import { randomUUID } from "node:crypto";
import type { NormalizedNativeRuntimeEvent } from "./execution-policy.js";
import { exact, plain, UUID } from "../workspace/local-state.js";
import { classifyClaudeProviderFailure, claudeHttpStatus, type ClaudeProviderFailure } from "./claude-outcome.js";

export const CLAUDE_STRUCTURED_OUTPUT_LIMIT = 2 * 1024 * 1024;

export function claudeRestrictedSettingsArgs(): string[] {
  return ["--setting-sources", "", "--settings", JSON.stringify({ disableAllHooks: true, sandbox: { enabled: false } })];
}

/** The Host sends one client-composed user frame. The prompt and its history stay literal. */
export function claudeFirstMessage(prompt: string): { id: string; frame: string } {
  const id = randomUUID();
  return { id, frame: JSON.stringify({ type: "user", uuid: id, parent_tool_use_id: null, client_composed: true,
    message: { role: "user", content: prompt } }) + "\n" };
}

/** JSON.parse silently takes the last duplicate key. Protocol evidence never uses that ambiguity. */
export function parseClaudeObject(source: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(source);
    if (!plain(value)) return null;
    const objects: (Set<string> | null)[] = [];
    const keyEnd = /\s*:/y;
    for (const token of source.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/gu)) {
      const symbol = token[0];
      if (symbol === "{") objects.push(new Set());
      else if (symbol === "[") objects.push(null);
      else if (symbol === "}" || symbol === "]") objects.pop();
      else if (objects.at(-1)) {
        keyEnd.lastIndex = token.index + symbol.length;
        if (!keyEnd.test(source)) continue;
        const key: string = JSON.parse(symbol), keys = objects.at(-1)!;
        if (keys.has(key)) return null;
        keys.add(key);
      }
    }
    return value;
  } catch { return null; }
}

/** Per-child settings only: host login remains in the original HOME and securityd ACL. */
export function claudeRuntimeEnvironment(input: NodeJS.ProcessEnv, privateTempRoot?: string): NodeJS.ProcessEnv {
  const env = { ...input };
  // An ambient plugin-dir override must not bypass the settings-source boundary.
  delete env.CLAUDE_CODE_PLUGIN_DIRS;
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
  env.CLAUDE_CODE_DISABLE_AGENT_VIEW = "1";
  env.CLAUDE_CODE_DISABLE_CRON = "1";
  if (privateTempRoot) env.CLAUDE_CODE_TMPDIR = privateTempRoot;
  return env;
}

type ClaudeOutput = { ok: true; text: string } | { ok: false; text: ""; failure?: ClaudeProviderFailure };
/** Native protocol observations are never proof of writes; Host snapshot verification owns that. */
export function parseClaudeCliOutput(output: string,
  observe?: (event: NormalizedNativeRuntimeEvent) => void,
  options: { hostLoginUndetected?: boolean; resetUnitsVerified?: boolean; firstMessageId?: string; now?: number } = {}): ClaudeOutput {
  const failed = (): ClaudeOutput => ({ ok: false, text: "" });
  if (Buffer.byteLength(output) > CLAUDE_STRUCTURED_OUTPUT_LIMIT) return failed();
  let terminal: Record<string, unknown> | undefined, session: string | undefined, initialized = false, frames = 0, commandCompleted = false;
  let assistantError: unknown, assistantStatus: number | null = null, rateLimit: unknown, conflictingError = false;
  const calls = new Map<string, NormalizedNativeRuntimeEvent>();
  for (const line of output.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    if (++frames > 4096 || Buffer.byteLength(line) > 1024 * 1024) return failed();
    const frame = parseClaudeObject(line);
    if (!frame || typeof frame.type !== "string") return failed();
    if (terminal) {
      // Stream input can emit one content-free completion event after the result. It must name
      // the Host's sole input and the same root session. Any further turn invalidates the result.
      if (commandCompleted || !session || terminal.session_id !== session || frame.session_id !== session
        || !options.firstMessageId || frame.command_uuid !== options.firstMessageId
        || frame.type !== "command_lifecycle" || frame.state !== "completed"
        || !exact(frame, ["type", "state", "session_id", "command_uuid", "uuid", "written_at"])
        || typeof frame.uuid !== "string" || !UUID.test(frame.uuid)
        || typeof frame.written_at !== "string" || frame.written_at.length > 32 || !Number.isFinite(Date.parse(frame.written_at))) return failed();
      commandCompleted = true;
      continue;
    }
    if (frame.parent_tool_use_id != null || frame.agent_id != null) continue;
    if (frame.type === "system" && frame.subtype === "init") {
      if (initialized) return failed();
      initialized = true;
      if (typeof frame.session_id === "string" && /^[a-zA-Z0-9_-]{1,128}$/u.test(frame.session_id)) session = frame.session_id;
      continue;
    }
    if (session && frame.session_id !== undefined && frame.session_id !== session) continue;
    const sameSession = session !== undefined && frame.session_id === session;
    if (frame.type === "result") {
      terminal = frame;
    } else if (frame.type === "error" && (!session || sameSession)) return failed();
    else if (frame.type === "rate_limit_event" && sameSession) rateLimit = frame.rate_limit_info;
    else if (frame.type === "assistant") {
      if (sameSession) {
        const status = claudeHttpStatus(frame.api_error_status);
        if (frame.aborted === true || (frame.api_error_status != null && status === null)) conflictingError = true;
        else if (frame.error == null) { conflictingError = false; rateLimit = undefined; }
        else if (assistantError != null && (assistantError !== frame.error || assistantStatus !== status)) conflictingError = true;
        assistantError = frame.error;
        assistantStatus = status;
      }
      if (frame.error != null || !plain(frame.message) || !Array.isArray(frame.message.content)) continue;
      for (const block of frame.message.content) {
        if (!plain(block) || block.type !== "tool_use" || typeof block.id !== "string" || block.id.length > 200 || typeof block.name !== "string"
          || !plain(block.input) || calls.size >= 1024 || calls.has(block.id)) continue;
        let event: NormalizedNativeRuntimeEvent | undefined;
        if (block.name === "Bash" && typeof block.input.command === "string") event = {
          type: "command", status: "started", id: block.id, command: block.input.command.slice(0, 65536) };
        if (["Read", "Write", "Edit", "MultiEdit", "Delete"].includes(block.name) && typeof block.input.file_path === "string") event = {
          type: "file", status: "started", id: block.id, path: block.input.file_path.slice(0, 4096),
          operation: block.name === "Read" ? "read" : block.name === "Delete" ? "delete" : "write" };
        if (event) { calls.set(block.id, event); observe?.(event); }
      }
    } else if (frame.type === "user" && plain(frame.message) && Array.isArray(frame.message.content)) {
      for (const block of frame.message.content) {
        if (!plain(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
        const event = calls.get(block.tool_use_id);
        if (event) { observe?.({ ...event, status: block.is_error ? "failed" : "completed" }); calls.delete(block.tool_use_id); }
      }
    }
  }
  if (!terminal) return failed();
  if (terminal.subtype === "success" && terminal.is_error === false && typeof terminal.result === "string") return { ok: true, text: terminal.result };
  if (terminal.is_error !== true || !session || terminal.session_id !== session || conflictingError
    || (terminal.subtype !== "success" && terminal.subtype !== "error_during_execution")) return failed();
  if (!options.resetUnitsVerified && plain(rateLimit)) rateLimit = { ...rateLimit, resetsAt: undefined };
  const terminalStatus = claudeHttpStatus(terminal.api_error_status);
  if (terminal.api_error_status != null && terminalStatus === null) return failed();
  const failure = classifyClaudeProviderFailure({ assistantError, assistantStatus, terminalStatus,
    rateLimit, hostLoginUndetected: options.hostLoginUndetected === true, now: options.now ?? Date.now() });
  return failure ? { ok: false, text: "", failure } : failed();
}
