import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { RuntimeStageRecorder } from "../dist/workspace/runtime-stage-events.js";
import { createRuntimeStageProcessObserver, runtimeStageErrorKind } from "../dist/agent-runtime/stage-observer.js";
import { runExternalCommandCapture } from "../dist/external-sessions/process.js";
function fixture(runtime = "codex") {
  let clock = 100;
  const recorder = new RuntimeStageRecorder({workspaceId:"ws_"+randomUUID(),resourceGeneration:randomUUID(),agentId:"ag_"+randomUUID(),
    sessionId:randomUUID(),runId:randomUUID(),attemptId:randomUUID(),historyStart:0},
    {id:runtime,version:"1.2.3",loginSource:"isolated",model:"fixture-model",effort:"medium"},{now:()=>clock});
  const controller=new AbortController();
  return {recorder,controller,advance:ms=>{clock+=ms;},observer:createRuntimeStageProcessObserver(recorder,runtime,controller.signal)};
}
const frame = (fixture, value) => fixture.observer.onStdout(JSON.stringify(value) + "\n");
const toolEvents = fixture => fixture.recorder.live(null).report.events.filter(event => event.kind === "tool_call");

test("OpenCode surfaces settled native tool parts in the active stream with only safe basename metadata", () => {
 const f = fixture("opencode");
 f.observer.onSpawn();
 const step = { type: "step_start", sessionID: "ses_private", part: { type: "step-start", sessionID: "ses_private" } };
 const tool = (id, status, path, name = "read", sessionID = "ses_private") => ({ type: "tool_use", sessionID,
   part: { id, sessionID, type: "tool", tool: name, state: { status, input: { filePath: path }, output: "RAW_OUTPUT", error: "RAW_ERROR", title: "RAW_TITLE" } } });
 frame(f, tool("part_early", "completed", "ignored.md"));
 frame(f, step);
 frame(f, tool("part_other", "completed", "foreign.md", "read", "ses_foreign"));
 frame(f, tool("part_pending", "running", "/private/root/pending.md"));
 frame(f, tool("part_hara", "completed", "tool.md", "hara_workspace_read"));
 assert.equal(f.recorder.live(null).delivery, "buffered");
 const done = JSON.stringify(tool("part_read", "completed", "/private/root/README.md")) + "\n";
 f.observer.onStdout(done.slice(0, 25)); assert.equal(toolEvents(f).length, 0);
 f.observer.onStdout(done.slice(25));
 f.observer.onStdout(done);
 frame(f, tool("part_failed", "error", "/private/root/.hara/private.md"));
 const live = f.recorder.live(null);
 assert.equal(live.delivery, "live");
 assert.equal(live.steps, 2);
 assert.deepEqual(live.active, []);
 assert.deepEqual(toolEvents(f).map(event => [event.phase, event.toolName, event.targetLabel, event.outcome, event.errorKind]), [
  ["start", "read_file", "README.md", null, null], ["end", "read_file", "README.md", "completed", null],
  ["start", "read_file", undefined, null, null], ["end", "read_file", undefined, "error", "runtime_failed"],
 ]);
 assert.doesNotMatch(JSON.stringify(live), /RAW_|private\/root|ses_private|part_read/);
 f.observer.finish(true);
 assert.equal(toolEvents(f).length, 4);
});

test("Copilot correlates native start and completion, hiding replay, subagent, MCP and raw output", () => {
 const f = fixture("copilot");
 f.observer.onSpawn();
 const begin = (toolCallId, args = {}, extra = {}) => ({ type: "tool.execution_start",
   data: { toolCallId, toolName: "view", arguments: args, ...extra } });
 const end = (toolCallId, success) => ({ type: "tool.execution_complete", data: { toolCallId, success, result: "RAW_RESULT" } });
 frame(f, end("orphan", true));
 frame(f, { ...begin("replay"), checkpoint: true });
 frame(f, { ...begin("child"), agentId: "other-agent" });
 frame(f, begin("nested", {}, { parentToolCallId: "parent" }));
 frame(f, begin("mcp", { path: "/private/MCP_SHADOW.md" }, { mcpServerName: "hara" }));
 assert.equal(f.recorder.live(null).delivery, "buffered");
 frame(f, begin("private-id", { path: "somewhere/README.md", command: "RAW_COMMAND" }));
 frame(f, begin("private-id", { path: "changed.md" }));
 assert.deepEqual(f.recorder.live(null).active.map(row => row.targetLabel), ["README.md"]);
 f.advance(32);
 frame(f, end("private-id", "true"));
 assert.equal(f.recorder.live(null).active.length, 1);
 frame(f, end("private-id", false)); frame(f, end("private-id", true));
 assert.equal(toolEvents(f).at(-1).outcome, "error");
 assert.equal(toolEvents(f).at(-1).durationMs, 32);
 frame(f, begin("no-result", { path: "a/.env" }));
 f.observer.finish(true);
 assert.equal(f.recorder.live(null).delivery, "live");
 assert.deepEqual(f.recorder.live(null).active, []);
 assert.equal(f.recorder.live(null).steps, 2);
 assert.equal(toolEvents(f).length, 3, "missing completion never creates an end event");
 assert.doesNotMatch(JSON.stringify(toolEvents(f)), /RAW_|private-id|changed\.md|MCP_SHADOW|\.env/);
});

test("Cursor shows paired session tool frames and leaves a missing or ambiguous result unconfirmed", () => {
 const f = fixture("cursor");
 f.observer.onSpawn();
 const event = (call_id, subtype, variant, payload, session_id = "session_private") =>
   ({ type: "tool_call", subtype, call_id, session_id, tool_call: { [variant]: payload } });
 frame(f, event("early", "started", "readToolCall", { args: { path: "early.md" } }));
 frame(f, { type: "system", subtype: "init", session_id: "session_private" });
 frame(f, event("foreign", "started", "readToolCall", { args: { path: "other.md" } }, "other-session"));
 frame(f, event("mcp", "started", "function", { name: "hara:workspace_read" }));
 frame(f, event("call-a", "started", "readToolCall", { args: { path: "src/指南.md" } }));
 frame(f, event("call-b", "started", "writeToolCall", { args: { path: "src/github_pat_0123456789.md", fileText: "PRIVATE_FILE_TEXT" } }));
 assert.deepEqual(f.recorder.live(null).active.map(row => row.targetLabel), ["指南.md", undefined]);
 frame(f, event("call-a", "completed", "writeToolCall", { result: { success: {} } }));
 assert.equal(f.recorder.live(null).active.length, 2);
 frame(f, event("call-a", "completed", "readToolCall", { result: { success: { content: "PRIVATE_RESULT" } } }));
 frame(f, event("call-b", "completed", "writeToolCall", { result: { success: {}, error: "ambiguous" } }));
 frame(f, event("call-c", "started", "editToolCall", { args: { path: "private/.env" } }));
 frame(f, event("call-c", "completed", "editToolCall", { result: { rejected: { reason: "PRIVATE_ERROR" } } }));
 frame(f, event("call-d", "started", "shellToolCall", { args: { command: "PRIVATE_COMMAND" } }));
 f.observer.finish(true);
 assert.deepEqual(f.recorder.live(null).active, []);
 assert.equal(f.recorder.live(null).steps, 4);
 assert.deepEqual(toolEvents(f).filter(row => row.phase === "end").map(row => row.outcome), ["completed", "error"]);
 assert.doesNotMatch(JSON.stringify(toolEvents(f)), /PRIVATE_|github_pat_|session_private|call-[a-d]|\.env/);
});

test("Grok shows only verified ACP native tool transitions and safe single-location labels", () => {
 const f = fixture("grok");
 f.observer.onSpawn();
 const accept = value => f.observer.onVerifiedGrokUpdate(value);
 const call = (toolCallId, status, fields = {}) => ({ sessionUpdate: "tool_call", name: "read_file", status, toolCallId, ...fields });
 const update = (toolCallId, status) => ({ sessionUpdate: "tool_call_update", status, toolCallId, rawOutput: "PRIVATE_OUTPUT" });
 frame(f, { method: "session/update", params: { update: call("unverified-frame", "in_progress") } });
 accept(call("mcp-shadow", "in_progress", { _meta: { "x.ai/tool": { name: "read_file", namespace: "mcp" } } }));
 accept(call("name-in-title", "in_progress", { name: undefined, title: "read_file" }));
 accept(call("pending", "pending", { locations: [{ path: "/absolute/project/guide.md" }], title: "PRIVATE_TITLE" }));
 accept(update("orphan", "completed")); assert.equal(f.recorder.live(null).delivery, "buffered");
 accept(update("pending", "in_progress"));
 assert.deepEqual(f.recorder.live(null).active.map(row => row.targetLabel), ["guide.md"]);
 f.advance(18);
 accept(update("pending", "completed")); accept(update("pending", "failed"));
 accept(call("ending-only", "failed", { locations: [{ path: "src/.ssh/id_rsa" }], rawInput: { path: "PRIVATE_ARG.md" } }));
 accept(call("open", "in_progress", { locations: [{ path: "src/a" }, { path: "src/b" }] }));
 f.controller.abort(); accept(update("open", "completed")); f.observer.finish(false);
 assert.deepEqual(f.recorder.live(null).active, []);
 assert.equal(f.recorder.live(null).steps, 3);
 assert.deepEqual(toolEvents(f).filter(row => row.phase === "end").map(row => [row.outcome, row.durationMs]), [["completed", 18], ["error", 0]]);
 assert.doesNotMatch(JSON.stringify(toolEvents(f)), /PRIVATE_|absolute\/project|id_rsa|mcp-shadow|ending-only/);
});
test("native lifecycle and completed messages never masquerade as a first token, including split JSON",()=>{
 const f=fixture();f.advance(5);f.observer.onSpawn();
 f.observer.onStdout('{"type":"thread.st');f.advance(8);f.observer.onStdout('arted","thread_id":"native-private-id","token":"PRIVATE_SECRET"}\n');
 assert.equal(f.recorder.snapshot().events.some(e=>e.kind==="first_token"||e.kind==="first_output"),false);
 f.advance(20);f.observer.onStdout(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"PRIVATE_REPLY"},agentId:"forged"})+"\n");
 f.observer.finish(true);f.recorder.finish("completed");const r=f.recorder.snapshot();
 assert.equal(r.events.find(e=>e.kind==="cold_start"&&e.phase==="end").durationMs,13);
 assert.equal(r.events.filter(e=>e.kind==="first_output").length,1);assert.equal(r.events.some(e=>e.kind==="first_token"),false);
 for(const hidden of ["PRIVATE_SECRET","PRIVATE_REPLY","native-private-id","forged"])assert.equal(JSON.stringify(r).includes(hidden),false);
});
test("bounded noise and cancellation cannot fabricate output or revive terminal telemetry",()=>{
 const f=fixture();f.observer.onStdout("x".repeat(70_000)+"\n");f.observer.onStdout('{"type":"tool.output","text":"PRIVATE_TOOL"}\n');
 f.advance(10);f.controller.abort();f.observer.onStdout('{"type":"response.output_text.delta","delta":"PRIVATE_REPLY"}\n');
 f.observer.finish(false,"timeout");f.recorder.finish("cancelled");const before=JSON.stringify(f.recorder.snapshot());
 f.observer.onSpawn();f.observer.onStdout('{"type":"item.completed","item":{"type":"agent_message","text":"late"}}\n');
 assert.equal(JSON.stringify(f.recorder.snapshot()),before);assert.equal(f.recorder.snapshot().events.some(e=>e.kind==="first_token"||e.kind==="first_output"),false);
 assert.equal(f.recorder.snapshot().events.at(-1).outcome,"cancelled");
});
test("buffered Claude output is explicitly a host-delivery observation and errors retain only a closed category",()=>{
 const f=fixture("claude");f.observer.onSpawn();f.advance(15);f.observer.finish(true,undefined,true);f.recorder.finish("completed");
 const mark=f.recorder.snapshot().events.find(e=>e.kind==="first_output");assert.equal(mark.source,"host");
 assert.equal(f.recorder.snapshot().events.some(e=>e.kind==="first_token"),false);
 assert.equal(runtimeStageErrorKind('hara_runtime_failure_v1={"kind":"runtime_proxy","prompt":"PRIVATE"}'),"runtime_proxy");
 assert.equal(runtimeStageErrorKind("PRIVATE_PROVIDER_REPLY"),"runtime_failed");
 assert.equal(runtimeStageErrorKind("native_resume_timeout"),"timeout");
 assert.equal(runtimeStageErrorKind("model said native_resume_timeout"),"runtime_failed");
});
test("OS spawn observer is optional and its failure cannot change command success",async()=>{
 let calls=0;const result=await runExternalCommandCapture({command:process.execPath},["-e","process.stdout.write('fixture')"],
  {onSpawn(){calls++;throw new Error("synthetic observer failure");},timeoutMs:5000});
 assert.equal(result.ok,true);assert.equal(calls,1);
});


test("typed diagnostic categories survive governor hints and quoted braces without accepting duplicate/nested envelopes", () => {
  assert.equal(runtimeStageErrorKind('[openai error] hara_runtime_failure_v1={"kind":"timeout","errorFirstLine":"restore } failed"} \u2014 network timeout; check connectivity'), "timeout");
  assert.equal(runtimeStageErrorKind('hara_runtime_failure_v1={"kind":"timeout","kind":"runtime_auth_required"}'), "runtime_failed");
  assert.equal(runtimeStageErrorKind('hara_runtime_failure_v1={"private":{"kind":"timeout"}}'), "runtime_failed");
});
