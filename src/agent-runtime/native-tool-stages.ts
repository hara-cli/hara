import type { RuntimeStageRecorder } from "../workspace/runtime-stage-events.js";
import { runtimeToolTargetLabel } from "../workspace/runtime-tool-label.js";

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
const haraTool = (name: string) => /^(?:mcp__)?hara(?:_|[./:])/i.test(name);

/** Display metadata only. The adapter's tool policy and completion checks remain authoritative. */
export function createNativeToolStages(recorder: RuntimeStageRecorder | undefined, runtime: string) {
  if (!recorder || runtime !== "opencode" && runtime !== "copilot" && runtime !== "cursor") return;
  let sessionId: string | undefined;
  const calls = new Map<string, { end: EndTool | null; variant?: string }>();
  const start = (id: unknown, name: string | undefined, path: unknown, variant?: string) => {
    if (!wireId(id) || calls.has(id) || calls.size >= MAX_OBSERVED_TOOLS) return;
    const label = name && typeof path === "string" && !path.includes("\uFFFD") ? runtimeToolTargetLabel(name, { path }) : undefined;
    const end = recorder.beginEvent("tool_call", { source: "native_event",
      ...(name ? { toolName: name } : {}), ...(label ? { targetLabel: label } : {}) });
    calls.set(id, { end, variant });
  };
  const settle = (id: unknown, success: boolean | null, variant?: string) => {
    if (!wireId(id)) return;
    const call = calls.get(id);
    if (!call?.end || variant !== call.variant) return;
    const end = call.end;
    call.end = null;
    end(success === null ? null : success ? "completed" : "error", success === false ? "runtime_failed" : null);
  };
  return {
    frame(value: Record<string, unknown>) {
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
    close() { for (const call of calls.values()) call.end?.(null); calls.clear(); },
  };
}
