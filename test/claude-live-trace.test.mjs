import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRuntimeStageProcessObserver } from "../dist/agent-runtime/stage-observer.js";
import { parseClaudeCliOutput } from "../dist/agent-runtime/claude-cli.js";
import { runExternalCommandCapture } from "../dist/external-sessions/process.js";
import { RuntimeStageRecorder } from "../dist/workspace/runtime-stage-events.js";

const session = "fixture-native-session";
const initial = { type: "system", subtype: "init", session_id: session };
const terminal = { type: "result", subtype: "success", session_id: session, is_error: false, result: "Final reply" };
const message = (type, content, extra = {}) => ({ type, session_id: session, parent_tool_use_id: null, message: { role: type, content }, ...extra });
const tool = (id, path, name = "Read") => ({ type: "tool_use", id, name, input: { file_path: path, content: "RAW_INPUT" } });
const result = (id, extra = {}) => ({ type: "tool_result", tool_use_id: id, content: "RAW_RESULT", ...extra });
const line = value => JSON.stringify(value) + "\r\n";

function fixture(t, assertCurrent = () => {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "hara-claude-trace-")));
  t.after(() => rmSync(home, { recursive: true }));
  const projectRoot = join(home, "project");
  mkdirSync(projectRoot);
  const recorder = new RuntimeStageRecorder({ workspaceId: "ws_" + randomUUID(), resourceGeneration: randomUUID(), agentId: "ag_" + randomUUID(),
    sessionId: randomUUID(), runId: randomUUID(), attemptId: randomUUID(), historyStart: 0 },
  { id: "claude", version: "2.1.336", loginSource: "isolated", model: null, effort: null });
  const controller = new AbortController();
  const observer = createRuntimeStageProcessObserver(recorder, "claude", controller.signal,
    { projectRoot, assertCurrent, env: { HARA_WORKSPACE_MCP_TOKEN: "OpaqueFixtureSecret" } });
  observer.onSpawn();
  return { home, projectRoot, recorder, controller, observer, push: value => observer.onStdout(line(value)),
    active: () => recorder.live(null).active.filter(row => row.kind === "tool_call"),
    tools: () => recorder.snapshot().events.filter(row => row.kind === "tool_call") };
}

test("Claude live trace pairs only verified root session events and reports the observed terminal once", t => {
  const f = fixture(t);
  const path = join(f.projectRoot, "指南.md");
  writeFileSync(path, "RAW_FILE");
  f.push(message("assistant", [tool("toolu_early", path)]));
  f.push(initial);
  f.push(message("assistant", [tool("toolu_wrong", path)], { session_id: "foreign" }));
  f.push(message("assistant", [tool("toolu_child", path)], { parent_tool_use_id: "child" }));
  f.push(message("assistant", [tool("toolu_replay", path)], { isReplay: true }));
  f.push(message("assistant", [tool("toolu_mcp", path, "mcp__hara__Read")]));
  f.push(message("user", [result("toolu_read")]));
  f.push(message("assistant", [tool("toolu_read", path), { type: "thinking", thinking: "RAW_THINKING" }]));
  f.push(message("assistant", [tool("toolu_read", path)]));
  assert.equal(f.recorder.live(null).phase, "tool");
  assert.deepEqual(f.active().map(row => row.targetLabel), ["指南.md"]);
  f.push(message("user", [result("toolu_read")], { session_id: undefined }));
  f.push(message("user", [result("toolu_read")], { session_id: "foreign" }));
  f.push(message("user", [result("toolu_read")], { agent_id: "child" }));
  f.push(message("user", [result("toolu_read", { is_error: "false" })]));
  assert.equal(f.active().length, 1);
  f.push(message("user", [result("toolu_read")]));
  f.push(message("user", [result("toolu_read", { is_error: true })]));
  f.push(message("assistant", [tool("toolu_edit", path, "Edit"), tool("toolu_missing", "missing.md", "Write")]));
  f.push(message("user", [result("toolu_edit", { is_error: true })]));
  f.push(message("assistant", [{ type: "text", text: "RAW_INTERMEDIATE" }]));
  f.push(terminal);
  f.push(message("assistant", [tool("toolu_late", path)]));
  assert.deepEqual(f.tools().map(event => [event.phase, event.toolName, event.targetLabel, event.outcome]), [
    ["start", "read_file", "指南.md", null], ["end", "read_file", "指南.md", "completed"],
    ["start", "edit_file", "指南.md", null], ["start", "write_file", undefined, null], ["end", "edit_file", "指南.md", "error"],
  ]);
  assert.equal(f.active().length, 0);
  assert.equal(f.recorder.snapshot().events.filter(row => row.kind === "first_output").length, 1);
  assert.doesNotMatch(JSON.stringify(f.recorder.live(null)), /RAW_|fixture-native-session|toolu_|hara-claude-trace-/u);
});

test("Claude shows bare verbs for outside, linked and credential-shaped targets", t => {
  const f = fixture(t);
  const outside = join(f.home, "OUTSIDE_SENTINEL.md");
  writeFileSync(outside, "fixture");
  symlinkSync(outside, join(f.projectRoot, "symlink.md"));
  linkSync(outside, join(f.projectRoot, "hardlink.md"));
  for (const name of [".env", "OpaqueFixtureSecret.md", "github_pat_0123456789.md"]) writeFileSync(join(f.projectRoot, name), "fixture");
  f.push(initial);
  f.push(message("assistant", [...[outside, "symlink.md", "hardlink.md", ".env", "OpaqueFixtureSecret.md", "github_pat_0123456789.md", "../OUTSIDE_SENTINEL.md"]
    .map((path, index) => tool(`toolu_${index}`, path)), { type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "RAW_COMMAND" } }]));
  assert.equal(f.active().length, 8);
  assert(f.active().every(row => row.targetLabel === undefined));
  assert.deepEqual(f.active().map(row => row.toolName), [...Array(7).fill("read_file"), "bash"]);
  assert.doesNotMatch(JSON.stringify(f.recorder.live(null)), /OUTSIDE_SENTINEL|symlink|hardlink|\.env|OpaqueFixtureSecret|github_pat_|RAW_COMMAND/u);
});

test("Claude obscured or stale observation clears pending stages without claiming a result", t => {
  for (const stop of ["control", "duplicate", "too large", "wrong view", "abort"]) {
    let valid = true;
    const f = fixture(t, () => { if (!valid) throw new Error("fixture view changed"); });
    f.push(initial);
    f.push(message("assistant", [tool("toolu_started", "first.md")]));
    assert.equal(f.active().length, 1);
    if (stop === "control") f.push({ type: "control_request", request: { subtype: "can_use_tool" } });
    if (stop === "duplicate") f.push(initial);
    if (stop === "too large") f.observer.onStdout("思".repeat(22_000));
    if (stop === "wrong view") valid = false;
    if (stop === "abort") f.controller.abort();
    f.push(message("user", [result("toolu_started")]));
    f.push(message("assistant", [tool("toolu_after", "second.md")]));
    assert.equal(f.active().length, 0, stop);
    assert.deepEqual(f.tools().map(row => row.phase), ["start"], stop);
  }
});

test("decoded stdout preserves a split UTF-8 label and keeps the authoritative terminal parser independent", async t => {
  const f = fixture(t), stale = fixture(t, () => { throw new Error("observer rejected a stale view"); });
  writeFileSync(join(f.projectRoot, "中文.md"), "fixture");
  const output = line(initial) + line(message("assistant", [tool("toolu_file", "中文.md")])) + line(terminal);
  const run = await runExternalCommandCapture({ command: process.execPath }, ["-e", `
    const bytes = Buffer.from(process.argv[1]);
    const split = bytes.indexOf(Buffer.from('中')) + 1;
    process.stdout.write(bytes.subarray(0, split));
    setTimeout(() => process.stdout.write(bytes.subarray(split)), 30);
  `, output], { onStdout(chunk) { f.observer.onStdout(chunk); stale.observer.onStdout(chunk); }, timeoutMs: 5000 });
  assert.equal(run.ok, true);
  assert.equal(run.stdout, output);
  assert.deepEqual(f.tools().map(row => row.targetLabel), ["中文.md"]);
  assert.deepEqual(stale.tools(), []);
  assert.deepEqual(parseClaudeCliOutput(run.stdout), { ok: true, text: "Final reply" });
});
