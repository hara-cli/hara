import type { RuntimeStageErrorKind, RuntimeStageRecorder } from "../workspace/runtime-stage-events.js";
import type { WorkspaceChatWorkCollector } from "../workspace/chat-work.js";
import { RUNTIME_FAILURE_KINDS, runtimeFailureKind } from "./failure-envelope.js";
import { createNativeToolStages } from "./native-tool-stages.js";
import { createClaudeLiveTraceObserver, type ClaudeLiveTraceOptions } from "./claude-live-trace.js";

const KINDS: ReadonlySet<string> = new Set(RUNTIME_FAILURE_KINDS);
export function runtimeStageErrorKind(value: unknown): RuntimeStageErrorKind {
  const message = value instanceof Error ? value.message : typeof value === "string" ? value : "";
  if (KINDS.has(message)) return message as RuntimeStageErrorKind;
  // This Host control status changes recovery UX, not the underlying observed error category.
  if (message === "native_resume_timeout") return "timeout";
  const nativeKind = runtimeFailureKind(message);
  if (nativeKind !== undefined) return nativeKind;
  const code = /registered Runtime failed \(([a-z_]{1,64})\)/.exec(message)?.[1];
  if (code && KINDS.has(code)) return code as RuntimeStageErrorKind;
  if (code === "command_not_found") return "not_installed";
  return "runtime_failed";
}

const observe = <T>(fn: () => T): T | undefined => { try { return fn(); } catch { return undefined; } };
/** Observe only protocol discriminators and content presence in a bounded temporary line
 * buffer. A lifecycle frame is never a token, and content is never retained in the report. */
export function createRuntimeStageProcessObserver(recorder: RuntimeStageRecorder | undefined,
  runtime: "codex" | "claude" | "opencode" | "gemini" | "kimi" | "copilot" | "cursor" | "grok" | "agy", signal: AbortSignal,
  claudeOptions?: ClaudeLiveTraceOptions, chatWork?: WorkspaceChatWorkCollector) {
  let closed = false, spawned = false, ready = false, sawOutput = false, sawToken = false;
  let line = "", dropping = false;
  const tools = createNativeToolStages(recorder, runtime, chatWork);
  const endSpawn = observe(() => recorder?.beginEvent("spawn"));
  const endCold = runtime === "codex" ? observe(() => recorder?.beginEvent("cold_start", { source: "native_event" })) : undefined;
  const claude = runtime === "claude" && recorder && claudeOptions
    ? observe(() => createClaudeLiveTraceObserver(recorder, signal, { ...claudeOptions, ...(chatWork ? { chatWork } : {}) })) : undefined;
  const mark = (kind: "first_token" | "first_output", source: "host" | "native_event") => {
    if (closed || signal.aborted || (kind === "first_token" ? sawToken : sawOutput)) return;
    if (kind === "first_token") sawToken = true; else sawOutput = true;
    observe(() => recorder?.mark(kind, source));
  };
  const frame = (text: string) => {
    if (closed || signal.aborted || !recorder) return;
    let value: any; try { value = JSON.parse(text); } catch { return; }
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    observe(() => tools?.frame(value));
    if (runtime === "codex") {
      if (value.type === "thread.started" && typeof value.thread_id === "string" && !ready) {
        ready = true; observe(() => endCold?.("completed"));
      }
      if (value.type === "response.output_text.delta" && typeof value.delta === "string" && value.delta.length) mark("first_token", "native_event");
      if ((value.type === "item.completed" || value.type === "item.updated") && value.item?.type === "agent_message"
        && typeof value.item.text === "string" && value.item.text.length) mark("first_output", "native_event");
    }
    if (runtime === "gemini" && value.type === "message" && value.role === "assistant" && typeof value.content === "string" && value.content.length) mark("first_output", "native_event");
    if (runtime === "kimi" && value.role === "assistant" && (typeof value.content === "string" ? value.content.length : Array.isArray(value.content) && value.content.some((part: any) => part?.type === "text" && typeof part.text === "string" && part.text.length))) mark("first_output", "native_event");
    if (runtime === "copilot" && value.type === "assistant.message_delta" && typeof value.data?.deltaContent === "string" && value.data.deltaContent)
      mark("first_token", "native_event");
    if (runtime === "copilot" && value.type === "assistant.message" && typeof value.data?.content === "string" && value.data.content)
      mark("first_output", "native_event");
    if (runtime === "cursor" && value.type === "assistant" && Array.isArray(value.message?.content)
      && value.message.content.some((part: any) => part?.type === "text" && typeof part.text === "string" && part.text)) mark("first_output", "native_event");
    if (runtime === "opencode" && value.type === "text" && value.part?.type === "text" && typeof value.part.text === "string" && value.part.text.length)
      mark("first_output", "native_event");
  };
  return {
    onSpawn() { if (closed || signal.aborted || spawned) return; spawned = true; observe(() => endSpawn?.("completed")); },
    onVerifiedGrokUpdate(update: unknown) {
      if (closed || signal.aborted || runtime !== "grok" || !recorder || !update || typeof update !== "object" || Array.isArray(update)) return;
      const value = update as Record<string, unknown>;
      observe(() => tools?.frame(value));
      const content = value.content;
      if (value.sessionUpdate === "agent_message_chunk" && content && typeof content === "object"
        && "type" in content && content.type === "text" && "text" in content && typeof content.text === "string" && content.text) {
        mark("first_token", "native_event"); mark("first_output", "native_event");
      }
    },
    onVerifiedAgyUpdate(update: unknown) {
      if (closed || signal.aborted || runtime !== "agy" || !recorder || !update || typeof update !== "object" || Array.isArray(update)) return;
      const value = update as Record<string, unknown>;
      observe(() => tools?.frame(value));
      const content = value.content;
      if (value.sessionUpdate === "agent_message_chunk" && content && typeof content === "object"
        && "type" in content && content.type === "text" && "text" in content && typeof content.text === "string" && content.text) {
        mark("first_token", "native_event"); mark("first_output", "native_event");
      }
    },
    onStdout(chunk: string) {
      if (closed) return;
      if (runtime === "claude") { claude?.onStdout(chunk); return; }
      if (signal.aborted || runtime === "grok" || runtime === "agy" || !recorder) return;
      for (const part of chunk.split(/(?<=\n)/u)) {
        const ends = part.endsWith("\n");
        if (!dropping && line.length + part.length <= 65_536) line += part;
        else { line = ""; dropping = true; }
        if (ends) { if (!dropping) frame(line); line = ""; dropping = false; }
      }
    },
    finish(ok: boolean, errorCode?: string, hasBufferedOutput = false) {
      if (closed) return;
      claude?.close();
      if (!signal.aborted && !dropping && line) frame(line);
      if (runtime === "claude" && ok && hasBufferedOutput) mark("first_output", "host");
      observe(() => tools?.close());
      const outcome = signal.aborted ? "cancelled" : "error";
      if (!ok || signal.aborted) {
        const kind = outcome === "error" ? runtimeStageErrorKind(errorCode) : undefined;
        if (!spawned) observe(() => endSpawn?.(outcome, kind));
        if (!ready) observe(() => endCold?.(outcome, kind));
      }
      closed = true; line = "";
    },
  };
}
