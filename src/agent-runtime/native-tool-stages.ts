import type { RuntimeStageRecorder } from "../workspace/runtime-stage-events.js";
import { runtimeToolTargetLabel } from "../workspace/runtime-tool-label.js";
import type { WorkspaceChatWorkCollector } from "../workspace/chat-work.js";

type EndTool = ReturnType<RuntimeStageRecorder["beginEvent"]>;
const MAX_OBSERVED_TOOLS = 256;
const wireId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,256}$/.test(value);
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const openCodeNames = new Map([
  ["read", "read_file"], ["write", "write_file"], ["edit", "edit_file"], ["list", "ls"],
  ["glob", "workspace_search"], ["grep", "workspace_search"], ["bash", "bash"],
]);
const copilotNames = new Map([
  ["view", "read_file"], ["read_file", "read_file"], ["create", "write_file"], ["write_file", "write_file"],
  ["edit", "edit_file"], ["grep", "workspace_search"], ["glob", "workspace_search"], ["bash", "bash"], ["powershell", "shell"],
]);
const cursorNames = new Map([
  ["readToolCall", "read_file"], ["writeToolCall", "write_file"], ["editToolCall", "edit_file"],
  ["listToolCall", "ls"], ["grepToolCall", "workspace_search"], ["shellToolCall", "shell"],
]);
const grokNames = new Map([
  ["read_file", "read_file"], ["write_file", "write_file"], ["edit_file", "edit_file"], ["list_dir", "ls"],
  ["grep", "workspace_search"], ["shell", "shell"], ["bash", "bash"],
]);
const agyNames = new Map([
  ["File", "read_file"], ["read_file", "read_file"], ["view_file", "read_file"],
  ["write_file", "write_file"], ["write_to_file", "write_file"], ["edit_file", "edit_file"], ["replace_file_content", "edit_file"],
  ["list_dir", "ls"], ["find_by_name", "workspace_search"], ["grep_search", "workspace_search"], ["grep", "workspace_search"],
  ["run_command", "shell"], ["shell", "shell"], ["bash", "bash"],
  ["search_web", "web_search"], ["web_search", "web_search"], ["google_web_search", "web_search"],
]);
const geminiNames = new Map([
  ["read_file", "read_file"], ["write_file", "write_file"], ["replace", "edit_file"],
  ["list_directory", "ls"], ["glob", "workspace_search"], ["grep_search", "workspace_search"],
  ["run_shell_command", "shell"], ["google_web_search", "web_search"],
]);

function extractStructuredSources(value: unknown): { url?: unknown; title?: unknown }[] {
  const rec = record(value);
  if (!rec) return [];
  const out: { url?: unknown; title?: unknown }[] = [];
  const pushList = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list.slice(0, 32)) {
      const row = record(item);
      if (!row) continue;
      if (typeof row.url === "string") out.push({ url: row.url, title: row.title });
      else if (typeof row.uri === "string") out.push({ url: row.uri, title: row.title });
      const web = record(row.web);
      if (web && typeof web.uri === "string") out.push({ url: web.uri, title: web.title });
    }
  };
  pushList(rec.sources);
  pushList(rec.results);
  const grounding = record(rec.groundingMetadata);
  if (grounding) pushList(grounding.groundingChunks);
  return out;
}
const haraTool = (name: string) => /^(?:mcp__)?hara(?:_|[./:])/i.test(name);
const targetLabel = (name: string | undefined, path: unknown) =>
  name && typeof path === "string" && !path.includes("\uFFFD") ? runtimeToolTargetLabel(name, { path }) : undefined;

/** Display metadata only. The adapter's tool policy and completion checks remain authoritative. */
export function createNativeToolStages(recorder: RuntimeStageRecorder | undefined, runtime: string, chatWork?: WorkspaceChatWorkCollector) {
  if (!recorder || !["opencode", "copilot", "cursor", "grok", "agy", "gemini"].includes(runtime)) return;
  let sessionId: string | undefined;
  const calls = new Map<string, { end: EndTool | null; variant?: string; webSearchSeq?: number }>();
  const pendingGrok = new Map<string, { name: string; label?: string }>();
  const start = (id: unknown, name: string | undefined, path: unknown, variant?: string, webQuery?: unknown) => {
    if (!wireId(id) || calls.has(id) || calls.size >= MAX_OBSERVED_TOOLS) return;
    if (name === "web_search") {
      const span = recorder.beginNativeWebSearch();
      if (!span) return;
      if (webQuery !== undefined) chatWork?.recordWebSearchStart(span.startSeq, webQuery, "native");
      calls.set(id, { end: span.end, variant, webSearchSeq: span.startSeq });
      return;
    }
    const label = targetLabel(name, path);
    const end = recorder.beginEvent("tool_call", { source: "native_event",
      ...(name ? { toolName: name } : {}), ...(label ? { targetLabel: label } : {}) });
    calls.set(id, { end, variant });
  };
  const settle = (id: unknown, success: boolean | null, variant?: string, structuredSources?: { url?: unknown; title?: unknown }[]) => {
    if (!wireId(id)) return;
    const call = calls.get(id);
    if (!call?.end || variant !== call.variant) return;
    if (call.webSearchSeq && structuredSources?.length) {
      chatWork?.recordWebSearchSources(call.webSearchSeq, structuredSources);
    }
    const end = call.end;
    call.end = null;
    end(success === null ? null : success ? "completed" : "error", success === false ? "runtime_failed" : null);
  };
  return {
    frame(value: Record<string, unknown>) {
      if (runtime === "gemini") {
        if (value.type === "tool_use") {
          const rawName = typeof value.tool_name === "string" ? value.tool_name : typeof value.name === "string" ? value.name : undefined;
          const name = rawName ? geminiNames.get(rawName) : undefined;
          if (!name) return;
          const params = record(value.parameters);
          const path = params?.file_path ?? params?.path ?? params?.absolute_path;
          start(value.tool_id, name, path, undefined, name === "web_search" ? params?.query : undefined);
        } else if (value.type === "tool_result") {
          const sources = extractStructuredSources(value.output ?? value.result ?? value);
          settle(value.tool_id, value.status === "error" ? false : true, undefined, sources);
        }
        return;
      }
      if (runtime === "agy") {
        // The ACP adapter delivers only notifications for its active, verified session.
        const id = value.toolCallId, status = value.status;
        if (!wireId(id)) return;
        if (value.sessionUpdate === "tool_call") {
          const rawTitle = typeof value.title === "string" ? value.title.split(/[ (]/, 1)[0] : undefined;
          const rawName = typeof value.name === "string" ? value.name : rawTitle;
          const name = rawName ? agyNames.get(rawName) : undefined;
          if (!name || calls.has(id) || calls.size >= MAX_OBSERVED_TOOLS) return;
          const input = record(value.rawInput);
          const path = Array.isArray(value.locations) && value.locations.length === 1
            ? record(value.locations[0])?.path
            : input?.path ?? input?.filePath ?? input?.AbsolutePath ?? input?.TargetFile;
          const webQuery = name === "web_search" ? (input?.query ?? input?.Query) : undefined;
          start(id, name, path, undefined, webQuery);
        } else if (value.sessionUpdate !== "tool_call_update") return;
        if (status === "completed" || status === "failed") {
          const sources = extractStructuredSources(value.rawOutput ?? value.output ?? value);
          settle(id, status === "completed", undefined, sources);
        }
        return;
      }
      if (runtime === "grok") {
        // The ACP adapter delivers only notifications for its active, verified session.
        const id = value.toolCallId, status = value.status;
        if (!wireId(id)) return;
        if (value.sessionUpdate === "tool_call") {
          const native = record(record(value._meta)?.["x.ai/tool"]);
          const rawName = native?.name ?? value.name;
          if (typeof rawName !== "string" || native?.namespace != null && native.namespace !== "grok_build") return;
          const name = grokNames.get(rawName);
          if (!name || calls.has(id) || pendingGrok.has(id) || calls.size + pendingGrok.size >= MAX_OBSERVED_TOOLS) return;
          const path = Array.isArray(value.locations) && value.locations.length === 1 ? record(value.locations[0])?.path : undefined;
          if (status === "pending" || status == null) {
            pendingGrok.set(id, { name, label: targetLabel(name, path) });
            return;
          }
          if (status !== "in_progress" && status !== "completed" && status !== "failed") return;
          start(id, name, path);
        } else if (value.sessionUpdate === "tool_call_update") {
          if (status !== "in_progress" && status !== "completed" && status !== "failed") return;
          const pending = pendingGrok.get(id);
          if (pending) {
            pendingGrok.delete(id);
            start(id, pending.name, pending.label);
          }
        } else return;
        if (status === "completed" || status === "failed") settle(id, status === "completed");
        return;
      }
      if (runtime === "cursor") {
        if (value.checkpoint === true || value.agentId !== undefined || value.agent_id != null) return;
        if (value.type === "system" && value.subtype === "init" && wireId(value.session_id)) sessionId ??= value.session_id;
        if (value.type !== "tool_call" || !sessionId || value.session_id !== sessionId) return;
        const tool = record(value.tool_call);
        const variants = Object.keys(tool ?? {});
        const variant = variants.length === 1 ? variants[0] : undefined;
        const name = variant && cursorNames.get(variant);
        const payload = variant && record(tool?.[variant]);
        if (!variant || !name || !payload) return;
        if (value.subtype === "started" && value.is_error !== true) start(value.call_id, name, record(payload.args)?.path, variant);
        if (value.subtype === "completed") {
          const result = record(payload.result);
          const failed = !!result && ["error", "failure", "rejected"].some(key => Object.hasOwn(result, key));
          const succeeded = !!result && Object.hasOwn(result, "success");
          if (value.is_error === true) settle(value.call_id, false, variant);
          else settle(value.call_id, failed === succeeded ? null : succeeded, variant);
        }
        return;
      }
      if (runtime === "copilot") {
        // Copilot's non-interactive session can include checkpoint replays and child-agent events.
        if (value.checkpoint === true || value.agentId !== undefined) return;
        const data = record(value.data);
        if (!data || data.parentToolCallId != null) return;
        if (value.type === "tool.execution_start" && wireId(data.toolName) && !haraTool(data.toolName)
          && data.mcpServerName == null && data.mcpToolName == null) {
          start(data.toolCallId, copilotNames.get(data.toolName), record(data.arguments)?.path);
        }
        if (value.type === "tool.execution_complete" && typeof data.success === "boolean") settle(data.toolCallId, data.success);
        return;
      }
      const part = record(value.part);
      if (value.type === "step_start" && part?.type === "step-start"
        && wireId(value.sessionID) && value.sessionID === part.sessionID) sessionId ??= value.sessionID;
      if (value.type !== "tool_use" || part?.type !== "tool" || !sessionId
        || value.sessionID !== sessionId || part.sessionID !== sessionId
        || !wireId(part.tool) || haraTool(part.tool)) return;
      const state = record(part.state);
      if (state?.status !== "completed" && state?.status !== "error") return;
      // OpenCode's JSON CLI emits the tool part at settlement. The span measures observation,
      // without inferring that the invocation was visible earlier or using engine timestamps.
      start(part.id, openCodeNames.get(part.tool), record(state.input)?.filePath);
      settle(part.id, state.status === "completed");
    },
    close() { for (const call of calls.values()) call.end?.(null); calls.clear(); pendingGrok.clear(); },
  };
}
