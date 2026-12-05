import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { redactKnownSecrets } from "../security/secrets.js";
import { lexicalSensitiveFileReason } from "../security/sensitive-files.js";
import { isSecretEnvironmentName } from "../security/subprocess-env.js";
import { plain } from "../workspace/local-state.js";
import type { RuntimeStageRecorder } from "../workspace/runtime-stage-events.js";
import type { WorkspaceChatWorkCollector } from "../workspace/chat-work.js";
import { runtimeToolTargetLabel } from "../workspace/runtime-tool-label.js";
import { parseClaudeObject } from "./claude-cli.js";

const TOOL_NAMES = new Map([["Read", "read_file"], ["Write", "write_file"], ["Edit", "edit_file"], ["Bash", "bash"], ["WebSearch", "web_search"]]);
const MAX_TOOLS = 256;
const MAX_LINE_BYTES = 64 * 1024;
const nativeId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/u.test(value);
type EndStage = ReturnType<RuntimeStageRecorder["beginEvent"]>;

export interface ClaudeLiveTraceOptions {
  projectRoot: string;
  env: NodeJS.ProcessEnv;
  assertCurrent(): void;
  chatWork?: WorkspaceChatWorkCollector;
}

function fileLabel(root: string, tool: string, path: string, secrets: readonly (string | undefined)[]): string | undefined {
  if (path.length > 4096 || /[\u0000-\u001f\u007f-\u009f\uFFFD\\]/u.test(path) || path.split("/").includes("..")) return;
  const absolute = resolve(root, path), rel = relative(root, absolute);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return;
  const normalized = absolute.normalize("NFC");
  if (lexicalSensitiveFileReason(normalized) || redactKnownSecrets(normalized, secrets).redactions.length) return;
  const label = runtimeToolTargetLabel(tool, { path: rel });
  if (!label) return;
  try {
    const info = lstatSync(absolute);
    if (info.isFile() && info.nlink === 1 && realpathSync.native(absolute) === absolute) return label;
  } catch { /* The path is optional display metadata. */ }
}

/** Observer for the measured Claude 2.1.336 print protocol. The terminal parser remains independent. */
export function createClaudeLiveTraceObserver(recorder: RuntimeStageRecorder, signal: AbortSignal, options: ClaudeLiveTraceOptions) {
  let session: string | undefined, line = "", lineBytes = 0, closed = false;
  const calls = new Map<string, { end: EndStage; webSearchSeq?: number } | null>();
  const secrets = Object.entries(options.env).filter(([key]) => isSecretEnvironmentName(key)).map(([, value]) => value);
  const ready = recorder.beginEvent("cold_start", { source: "native_event" });
  const close = () => {
    if (closed) return;
    closed = true; line = ""; lineBytes = 0;
    try { ready(null); } catch { /* Display only. */ }
    for (const entry of calls.values()) try { entry?.end(null); } catch { /* Display only. */ }
    calls.clear();
  };
  const frame = (text: string) => {
    if (!text.trim()) return;
    const value = parseClaudeObject(text);
    if (!value || typeof value.type !== "string" || value.type === "control_request") { close(); return; }
    if (value.parent_tool_use_id != null || value.agent_id != null || value.isReplay === true || value.isSynthetic === true) return;
    if (value.type === "system" && value.subtype === "init") {
      if (session || !nativeId(value.session_id)) { close(); return; }
      options.assertCurrent(); session = value.session_id; ready("completed"); return;
    }
    if (!session || value.session_id !== session) return;
    if (value.type === "result") { close(); return; }
    if (value.type !== "assistant" && value.type !== "user" || !plain(value.message) || value.message.role !== value.type
      || !Array.isArray(value.message.content) || value.error != null || value.aborted === true) return;
    options.assertCurrent();
    for (const block of value.message.content) {
      if (!plain(block)) continue;
      if (value.type === "assistant") {
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) recorder.mark("first_output", "native_event");
        if (block.type !== "tool_use" || !nativeId(block.id) || calls.has(block.id) || calls.size >= MAX_TOOLS
          || typeof block.name !== "string" || !plain(block.input)) continue;
        const name = TOOL_NAMES.get(block.name);
        if (!name) continue;
        if (name === "web_search") {
          if (typeof block.input.query !== "string") continue;
          const end = recorder.beginEvent("tool_call", { source: "native_event", toolName: "web_search" });
          const webSearchSeq = recorder.lastEventSeq();
          if (webSearchSeq) options.chatWork?.recordWebSearchStart(webSearchSeq, block.input.query);
          calls.set(block.id, { end, webSearchSeq });
          continue;
        }
        const target = name === "bash" ? undefined : block.input.file_path;
        if (name === "bash" ? typeof block.input.command !== "string" : typeof target !== "string") continue;
        const label = typeof target === "string" ? fileLabel(options.projectRoot, name, target, secrets) : undefined;
        calls.set(block.id, { end: recorder.beginEvent("tool_call", { source: "native_event", toolName: name, ...(label ? { targetLabel: label } : {}) }) });
      } else if (block.type === "tool_result" && nativeId(block.tool_use_id)) {
        const entry = calls.get(block.tool_use_id);
        // In the measured version a successful Read omits is_error. The result still carries content.
        if (!entry || typeof block.content !== "string" && !Array.isArray(block.content)
          || Object.hasOwn(block, "is_error") && typeof block.is_error !== "boolean") continue;
        if (entry.webSearchSeq && Array.isArray(block.content)) {
          const sources: { url?: unknown; title?: unknown }[] = [];
          for (const item of block.content.slice(0, 32)) {
            if (plain(item) && typeof item.url === "string") sources.push({ url: item.url, title: item.title });
          }
          if (sources.length) options.chatWork?.recordWebSearchSources(entry.webSearchSeq, sources);
        }
        calls.set(block.tool_use_id, null);
        entry.end(block.is_error === true ? "error" : "completed", block.is_error === true ? "runtime_failed" : null);
      }
    }
  };
  return {
    onStdout(chunk: string) {
      if (signal.aborted) close();
      try {
        for (let start = 0; !closed && start < chunk.length;) {
          const newline = chunk.indexOf("\n", start), end = newline === -1 ? chunk.length : newline;
          const piece = chunk.slice(start, end);
          lineBytes += Buffer.byteLength(piece);
          if (lineBytes > MAX_LINE_BYTES) { close(); return; }
          line += piece;
          if (newline === -1) return;
          frame(line); line = ""; lineBytes = 0; start = newline + 1;
        }
      } catch { close(); } // A failed view check or observer must never affect capture.
    },
    close,
  };
}
