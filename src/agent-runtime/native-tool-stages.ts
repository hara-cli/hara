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
const haraTool = (name: string) => /^(?:mcp__)?hara(?:_|[./:])/i.test(name);

/** Display metadata only. The adapter's tool policy and completion checks remain authoritative. */
export function createNativeToolStages(recorder: RuntimeStageRecorder | undefined, runtime: string) {
  if (!recorder || runtime !== "opencode" && runtime !== "copilot") return;
  let sessionId: string | undefined;
  const calls = new Map<string, EndTool | null>();
  const start = (id: unknown, name: string | undefined, path: unknown) => {
    if (!wireId(id) || calls.has(id) || calls.size >= MAX_OBSERVED_TOOLS) return;
    const label = name && typeof path === "string" && !path.includes("\uFFFD") ? runtimeToolTargetLabel(name, { path }) : undefined;
    const end = recorder.beginEvent("tool_call", { source: "native_event",
      ...(name ? { toolName: name } : {}), ...(label ? { targetLabel: label } : {}) });
    calls.set(id, end);
  };
  const settle = (id: unknown, success: boolean) => {
    if (!wireId(id)) return;
    const end = calls.get(id);
    if (!end) return;
    calls.set(id, null);
    end(success ? "completed" : "error", success ? null : "runtime_failed");
  };
  return {
    frame(value: Record<string, unknown>) {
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
    close() { for (const end of calls.values()) end?.(null); calls.clear(); },
  };
}
