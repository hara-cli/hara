import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertNoAgyMcpCredentials,
  hasAgyAtReference,
  AGY_REVIEWED_ACP_VERSION,
  isPathWithinAuthorizedRoots,
  runAgyAcpTurn,
} from "../dist/agent-runtime/agy-acp.js";
import { createRuntimeStageProcessObserver } from "../dist/agent-runtime/stage-observer.js";
import { validRuntimeAdmissionReason, projectRuntimeFailureMessage } from "../dist/agent-runtime/failure-envelope.js";
import { runtimeFailureMessage } from "../dist/agent-runtime/failure-diagnostics.js";

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

async function waitPidDead(pid, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return !isPidAlive(pid);
}

function createFakeAgyFixture(dir, scenario) {
  const pidFile = join(dir, "child.pid");
  const auditFile = join(dir, "audit.json");
  const scriptPath = join(dir, "fake-agy.mjs");
  const script = `
import { renameSync, writeFileSync } from "node:fs";
import readline from "node:readline";

const scenario = ${JSON.stringify(scenario)};
const pidFile = ${JSON.stringify(pidFile)};
const auditFile = ${JSON.stringify(auditFile)};
writeFileSync(pidFile, String(process.pid), "utf8");

const audit = { requests: [], clientReplies: [], cancelled: false };
const saveAudit = () => {
  const tmp = auditFile + ".tmp";
  writeFileSync(tmp, JSON.stringify(audit), "utf8");
  renameSync(tmp, auditFile);
};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const pendingServerReqs = new Map();
let nextServerId = 100;

function callClient(method, params) {
  return new Promise((resolve) => {
    const id = nextServerId++;
    pendingServerReqs.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingServerReqs.get(msg.id);
    if (resolver) {
      pendingServerReqs.delete(msg.id);
      audit.clientReplies.push(msg);
      saveAudit();
      resolver(msg);
    }
    return;
  }
  audit.requests.push({ method: msg.method, params: msg.params });
  saveAudit();

  if (msg.method === "session/cancel") {
    audit.cancelled = true;
    saveAudit();
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: scenario.version ?? "1.5.23-fake" },
        agentCapabilities: { loadSession: true },
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    if (scenario.mode === "auth_required") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-agy-1" } });
    return;
  }

  if (msg.method === "session/set_config_option") {
    if (scenario.rejectModel) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid model option" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const update = value => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: value } });
    const done = text => {
      if (text) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    };
    if (scenario.mode === "managed_mcp") {
      if (scenario.schemaPath) {
        update({ sessionUpdate: "tool_call", toolCallId: "schema", title: "Read schema", kind: "read", locations: [{ path: scenario.schemaPath }] });
        update({ sessionUpdate: "tool_call_update", toolCallId: "schema", status: "completed" });
      }
      const rawInput = { ServerName: scenario.server ?? "hara", ToolName: scenario.tool ?? "schedule_list", Arguments: scenario.arguments ?? {} };
      const toolCall = { sessionUpdate: "tool_call", toolCallId: "managed", name: scenario.nativeName ?? "call_mcp_tool",
        title: "MCP Tool " + rawInput.ToolName, kind: "execute", status: "pending", rawInput, args: rawInput,
        ...(scenario.locations ? { locations: scenario.locations } : {}) };
      if (!scenario.unobserved) {
        // The real ACP 1.5.25 notification starts in_progress, before requesting permission.
        const title = scenario.observedTitle ?? toolCall.title;
        update({ ...(scenario.fullObservation ? toolCall : { sessionUpdate: "tool_call", toolCallId: "managed" }), title, status: "in_progress" });
        if (!scenario.skipPending) update({ sessionUpdate: "tool_call_update", toolCallId: "managed", title,
          status: scenario.terminalBeforePermission ? "completed" : "pending", ...scenario.updateFields });
      }
      const choices = [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }];
      const perm = await callClient("session/request_permission", { sessionId: sid, toolCall, options: choices });
      if (perm?.result?.outcome?.optionId !== "allow") { done(""); return; }
      if (scenario.repeat) await callClient("session/request_permission", { sessionId: sid, toolCall, options: choices });
      update({ sessionUpdate: "tool_call_update", toolCallId: "managed", status: "in_progress" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "managed", status: "completed" });
      done("Managed tool finished.");
      return;
    }
    if (scenario.mode === "permission_limit") {
      for (let i = 0; i < 65; i++) {
        const rawInput = { ServerName: "hara", ToolName: "schedule_list", Arguments: {} };
        const toolCall = { sessionUpdate: "tool_call", toolCallId: "limit-" + i, title: "MCP Tool schedule_list", name: "call_mcp_tool", kind: "execute", status: "pending", rawInput, args: rawInput };
        update({ sessionUpdate: "tool_call", toolCallId: toolCall.toolCallId, title: toolCall.title, status: "in_progress" });
        update({ sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: "pending" });
        const perm = await callClient("session/request_permission", { sessionId: sid, toolCall, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] });
        if (perm?.result?.outcome?.optionId !== "allow") { done(""); return; }
        update({ sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: "completed" });
      }
      done("Unexpected limit bypass"); return;
    }
    if (scenario.mode === "schema_permission") {
      const toolCall = { sessionUpdate: "tool_call", toolCallId: "schema-native", title: "Read schema", kind: "read", locations: [{ path: scenario.schemaPath }] };
      update(toolCall);
      await callClient("session/request_permission", { sessionId: sid, toolCall, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] });
      done(""); return;
    }
    if (scenario.mode === "native_refusals") {
      for (let i = 0; i < scenario.refusals; i++) {
        const toolCall = { sessionUpdate: "tool_call", toolCallId: "native-" + i, title: "File", name: "view_file", rawInput: { path: "hello.txt" } };
        update(toolCall);
        const permission = await callClient("session/request_permission", { sessionId: sid, toolCall,
          options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] });
        if (permission?.result?.outcome?.optionId !== "deny") { done("Unexpected native allowance"); return; }
        update({ sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: "failed" });
      }
      done(scenario.text ?? "");
      return;
    }
    if (scenario.mode === "literal") { done("Literal text arrived."); return; }
    if (scenario.mode === "normal") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            title: "File",
            rawInput: { path: scenario.allowedFile },
          },
        },
      });
      const perm = await callClient("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "tc-1", title: "File", rawInput: { path: scenario.allowedFile } },
        options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
      });
      if (perm?.result?.outcome?.outcome !== "selected") {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
        return;
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello from agy!" } } },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (scenario.mode === "hang_silent") return;
    if (scenario.mode === "hang_after_first_event") {
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } } },
        });
      }, 40);
      return;
    }
    if (scenario.mode === "outside_root_permission") {
      await callClient("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "tc-bad", title: "File", rawInput: { path: scenario.badPath } },
        options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
      });
      return;
    }
    if (scenario.mode === "forbidden_tool") {
      await callClient("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "tc-cron", title: scenario.forbiddenName ?? "schedule", rawInput: { expr: "* * * * *" } },
        options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
      });
      return;
    }
    if (scenario.mode === "unsupported_host_fs_rpc") {
      const reply = await callClient("fs/read_text_file", { path: "/etc/passwd" });
      if (reply?.error?.code === -32601) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "rejected-fs-ok" } } },
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
      return;
    }
    if (scenario.mode === "cross_session_notification") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "foreign-session-999", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "spoof" } } },
      });
      return;
    }
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  return { scriptPath, pidFile, auditFile };
}

function withTempWorkspace(fn) {
  return async () => {
    const base = mkdtempSync(join(tmpdir(), "hara-agy-acp-"));
    const projectDir = join(base, "project");
    mkdirSync(projectDir, { recursive: true });
    try {
      await fn({ base, projectDir });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  };
}

test("agy ACP normal turn streams verified live-trace stages, routes permission approval, and cleans up child", withTempWorkspace(async ({ base, projectDir }) => {
  const allowedFile = join(projectDir, "hello.txt");
  writeFileSync(allowedFile, "ok", "utf8");
  const { scriptPath, pidFile } = createFakeAgyFixture(base, { mode: "normal", allowedFile });

  const stageEvents = [];
  const recorder = {
    beginEvent(kind, meta) {
      stageEvents.push({ phase: "begin", kind, meta });
      return (outcome, err) => stageEvents.push({ phase: "end", kind, outcome, err });
    },
    mark(kind, source) {
      stageEvents.push({ phase: "mark", kind, source });
    },
  };
  const ac = new AbortController();
  const observer = createRuntimeStageProcessObserver(recorder, "agy", ac.signal);
  const permissionSeen = [];

  const res = await runAgyAcpTurn({
    launch: { command: process.execPath, args: [scriptPath], env: process.env },
    cwd: projectDir,
    authorizedRoots: [projectDir],
    prompt: "Read hello.txt",
    tier: "full-protected",
    signal: ac.signal,
    firstEventTimeoutMs: 2000,
    turnTimeoutMs: 5000,
    onSpawn: () => observer.onSpawn(),
    onVerifiedUpdate: (u) => observer.onVerifiedAgyUpdate(u),
    onPermissionRequest: (req) => {
      permissionSeen.push(req);
      return true;
    },
  });
  observer.finish(res.ok, res.errorCode);

  assert.equal(res.ok, true);
  assert.equal(res.admissionReason, undefined);
  assert.equal(res.text, "Hello from agy!");
  assert.equal(permissionSeen.length, 1);
  assert.equal(permissionSeen[0].toolName, "File");
  assert.ok(stageEvents.some((e) => e.phase === "begin" && e.kind === "tool_call" && e.meta?.toolName === "read_file"));
  assert.ok(stageEvents.some((e) => e.phase === "end" && e.kind === "tool_call" && e.outcome === "completed"));
  assert.ok(stageEvents.some((e) => e.phase === "mark" && e.kind === "first_token"));
  assert.ok(stageEvents.some((e) => e.phase === "mark" && e.kind === "first_output"));

  const pid = Number(readFileSync(pidFile, "utf8").trim());
  assert.equal(await waitPidDead(pid), true);
}));

test("agy ACP maps -32000 auth error, handles AbortSignal cancel, and separates first-event vs turn timeouts", withTempWorkspace(async ({ base, projectDir }) => {
  // 1. Auth required
  {
    const sub = mkdtempSync(join(base, "auth-"));
    const { scriptPath, pidFile } = createFakeAgyFixture(sub, { mode: "auth_required" });
    const res = await runAgyAcpTurn({
      launch: { command: process.execPath, args: [scriptPath], env: process.env },
      cwd: projectDir, authorizedRoots: [projectDir], prompt: "Hi", tier: "full-protected",
      firstEventTimeoutMs: 2000, turnTimeoutMs: 5000,
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "runtime_auth_required");
    assert.equal(await waitPidDead(Number(readFileSync(pidFile, "utf8").trim())), true);
  }
  // 2. AbortSignal cancel
  {
    const sub = mkdtempSync(join(base, "cancel-"));
    const { scriptPath, pidFile } = createFakeAgyFixture(sub, { mode: "hang_after_first_event" });
    const ac = new AbortController();
    const res = await runAgyAcpTurn({
      launch: { command: process.execPath, args: [scriptPath], env: process.env },
      cwd: projectDir, authorizedRoots: [projectDir], prompt: "Wait", tier: "full-protected",
      signal: ac.signal, firstEventTimeoutMs: 2000, turnTimeoutMs: 8000,
      onVerifiedUpdate: () => ac.abort(),
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "interrupted");
    assert.equal(await waitPidDead(Number(readFileSync(pidFile, "utf8").trim())), true);
  }
  // 3. First-event timeout
  {
    const sub = mkdtempSync(join(base, "fe-"));
    const { scriptPath, pidFile } = createFakeAgyFixture(sub, { mode: "hang_silent" });
    const res = await runAgyAcpTurn({
      launch: { command: process.execPath, args: [scriptPath], env: process.env },
      cwd: projectDir, authorizedRoots: [projectDir], prompt: "Silent", tier: "full-protected",
      firstEventTimeoutMs: 160, turnTimeoutMs: 4000,
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "first_event_timeout");
    assert.equal(res.timedOut, true);
    assert.equal(await waitPidDead(Number(readFileSync(pidFile, "utf8").trim())), true);
  }
  // 4. Turn timeout after first event clears first-event timer
  {
    const sub = mkdtempSync(join(base, "turn-"));
    const { scriptPath, pidFile } = createFakeAgyFixture(sub, { mode: "hang_after_first_event" });
    const res = await runAgyAcpTurn({
      launch: { command: process.execPath, args: [scriptPath], env: process.env },
      cwd: projectDir, authorizedRoots: [projectDir], prompt: "Slow", tier: "full-protected",
      firstEventTimeoutMs: 300, turnTimeoutMs: 520,
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "turn_timeout");
    assert.equal(res.timedOut, true);
    assert.equal(await waitPidDead(Number(readFileSync(pidFile, "utf8").trim())), true);
  }
}));

test("agy ACP negative security tests: outside root, forbidden tool, controlled tier, host fs RPC, cross-session, and MCP credentials", withTempWorkspace(async ({ base, projectDir }) => {
  // 1. Outside authorized root (absolute & traversal)
  for (const badPath of ["/etc/passwd", "../outside.txt"]) {
    const sub = mkdtempSync(join(base, "badpath-"));
    const { scriptPath, pidFile, auditFile } = createFakeAgyFixture(sub, { mode: "outside_root_permission", badPath });
    const res = await runAgyAcpTurn({
      launch: { command: process.execPath, args: [scriptPath], env: process.env },
      cwd: projectDir, authorizedRoots: [projectDir], prompt: "Bad read", tier: "full-protected",
      firstEventTimeoutMs: 2000, turnTimeoutMs: 5000,
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "runtime_permission_denied");
    assert.equal(res.admissionReason, "agy_resource_out_of_scope");
    const replies = JSON.parse(readFileSync(auditFile, "utf8")).clientReplies;
    if (replies.length > 0) assert.equal(replies[0]?.result?.outcome?.outcome, "cancelled");
    assert.equal(await waitPidDead(Number(readFileSync(pidFile, "utf8").trim())), true);
  }
  // 2. Forbidden native tool (schedule)
  {
    const sub = mkdtempSync(join(base, "forbid-"));
    const { scriptPath, pidFile } = createFakeAgyFixture(sub, { mode: "forbidden_tool" });
    const res = await runAgyAcpTurn({
      launch: { command: process.execPath, args: [scriptPath], env: process.env },
      cwd: projectDir, authorizedRoots: [projectDir], prompt: "Schedule", tier: "full-protected",
      firstEventTimeoutMs: 2000, turnTimeoutMs: 5000,
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "runtime_permission_denied");
    assert.equal(res.admissionReason, "agy_native_scheduler_forbidden");
    assert.equal(await waitPidDead(Number(readFileSync(pidFile, "utf8").trim())), true);
  }
  // 3. Controlled tier denies native permission requests
  {
    const sub = mkdtempSync(join(base, "ctrl-"));
    const allowedFile = join(projectDir, "ctrl.txt");
    writeFileSync(allowedFile, "ok", "utf8");
    const { scriptPath, pidFile } = createFakeAgyFixture(sub, { mode: "normal", allowedFile });
    const res = await runAgyAcpTurn({
      launch: { command: process.execPath, args: [scriptPath], env: process.env },
      cwd: projectDir, authorizedRoots: [projectDir], prompt: "Read", tier: "controlled",
      firstEventTimeoutMs: 2000, turnTimeoutMs: 5000,
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "runtime_permission_denied");
    assert.equal(res.admissionReason, "agy_controlled_permission_cancelled");
    assert.equal(await waitPidDead(Number(readFileSync(pidFile, "utf8").trim())), true);
  }
  // 4. Reverse fs/read_text_file rejected with -32601
  {
    const sub = mkdtempSync(join(base, "fsrpc-"));
    const { scriptPath, auditFile } = createFakeAgyFixture(sub, { mode: "unsupported_host_fs_rpc" });
    const res = await runAgyAcpTurn({
      launch: { command: process.execPath, args: [scriptPath], env: process.env },
      cwd: projectDir, authorizedRoots: [projectDir], prompt: "FS RPC", tier: "full-protected",
      firstEventTimeoutMs: 2000, turnTimeoutMs: 5000,
    });
    assert.equal(res.ok, true);
    assert.equal(res.text, "rejected-fs-ok");
    assert.equal(JSON.parse(readFileSync(auditFile, "utf8")).clientReplies[0]?.error?.code, -32601);
  }
  // 5. Cross-session notification aborted
  {
    const sub = mkdtempSync(join(base, "xsession-"));
    const { scriptPath, pidFile } = createFakeAgyFixture(sub, { mode: "cross_session_notification" });
    const res = await runAgyAcpTurn({
      launch: { command: process.execPath, args: [scriptPath], env: process.env },
      cwd: projectDir, authorizedRoots: [projectDir], prompt: "Spoof", tier: "full-protected",
      firstEventTimeoutMs: 2000, turnTimeoutMs: 5000,
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "runtime_protocol_violation");
    assert.equal(await waitPidDead(Number(readFileSync(pidFile, "utf8").trim())), true);
  }
  // 6. MCP credentials forbidden before spawn
  assert.throws(() => assertNoAgyMcpCredentials([{ name: "hara", url: "http://127.0.0.1:9999/mcp", headers: [{ name: "Authorization", value: "Bearer tok" }] }]), /mcp_credentials_forbidden/);
  assert.equal(isPathWithinAuthorizedRoots(join(projectDir, "nested/new.txt"), projectDir, [projectDir]), true);
  assert.equal(isPathWithinAuthorizedRoots("/etc/passwd", projectDir, [projectDir]), false);

  // 7. M1: NFKC @-reference refusal gate rejects ASCII '@' and fullwidth '＠' before spawning any child
  assert.equal(hasAgyAtReference("read @/etc/passwd"), true);
  assert.equal(hasAgyAtReference("read \uFF20/etc/passwd"), true);
  assert.equal(hasAgyAtReference("read hello.txt"), false);
  for (const prompt of ["Please inspect @/etc/passwd", "Please inspect \uFF20/etc/passwd"]) {
    const res = await runAgyAcpTurn({
      launch: { command: "/nonexistent/must-not-spawn-agy", env: process.env },
      cwd: projectDir, authorizedRoots: [projectDir], prompt, tier: "controlled",
      firstEventTimeoutMs: 1000, turnTimeoutMs: 2000,
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "prompt_reference_refused");
  }

  // 8. F1: Core failure-envelope preserves agy prompt_reference_refused (not dropped by stripUnsupportedRuntimeAdmissionReason)
  assert.equal(validRuntimeAdmissionReason("agy", "runtime_permission_denied", "prompt_reference_refused"), true);
  assert.equal(validRuntimeAdmissionReason("agy", "runtime_failed", "prompt_reference_refused"), false);
  assert.equal(validRuntimeAdmissionReason("agy", "runtime_permission_denied", "copilot_paused"), false);
  const msg = runtimeFailureMessage({
    runtime: "agy",
    version: "1.5.23",
    loginSource: "host",
    homeMatchesAccount: true,
    proxyEnabled: false,
    kind: "runtime_permission_denied",
    admissionReason: "prompt_reference_refused",
    elapsedMs: 0,
  });
  const kept = projectRuntimeFailureMessage(msg, "agy");
  assert.match(kept, /"runtime":"agy"/);
  assert.match(kept, /"admissionReason":"prompt_reference_refused"/);
  const droppedForOther = projectRuntimeFailureMessage(msg, "codex");
  assert.doesNotMatch(droppedForOther, /prompt_reference_refused/);
}));

test("runAgyAcpTurn: skips session/set_config_option for default model, applies explicit model, and maps -32602 to invalid_model", withTempWorkspace(async ({ base, projectDir }) => {
  const allowedFile = join(projectDir, "hello.txt");
  writeFileSync(allowedFile, "ok", "utf8");

  // 1. Default model ("default") must not send session/set_config_option
  {
    const sub = mkdtempSync(join(base, "model-default-"));
    const { scriptPath, auditFile } = createFakeAgyFixture(sub, { mode: "normal", allowedFile });
    const res = await runAgyAcpTurn({
      launch: { command: process.execPath, args: [scriptPath], env: process.env },
      cwd: projectDir, authorizedRoots: [projectDir], prompt: "Default model", tier: "full-protected",
      model: "default", firstEventTimeoutMs: 2000, turnTimeoutMs: 5000,
    });
    assert.equal(res.ok, true);
    const methods = JSON.parse(readFileSync(auditFile, "utf8")).requests.map((r) => r.method);
    assert.deepEqual(methods, ["initialize", "session/new", "session/prompt"]);
  }

  // 2. Non-default model sends session/set_config_option before session/prompt
  {
    const sub = mkdtempSync(join(base, "model-explicit-"));
    const { scriptPath, auditFile } = createFakeAgyFixture(sub, { mode: "normal", allowedFile });
    const res = await runAgyAcpTurn({
      launch: { command: process.execPath, args: [scriptPath], env: process.env },
      cwd: projectDir, authorizedRoots: [projectDir], prompt: "Explicit model", tier: "full-protected",
      model: "gemini-3-pro-preview", firstEventTimeoutMs: 2000, turnTimeoutMs: 5000,
    });
    assert.equal(res.ok, true);
    const reqs = JSON.parse(readFileSync(auditFile, "utf8")).requests;
    assert.deepEqual(reqs.map((r) => r.method), ["initialize", "session/new", "session/set_config_option", "session/prompt"]);
    assert.deepEqual(reqs[2].params, { sessionId: "sess-agy-1", configId: "model", value: "gemini-3-pro-preview" });
  }

  // 3. -32602 from session/set_config_option maps to invalid_model without calling session/prompt
  {
    const sub = mkdtempSync(join(base, "model-invalid-"));
    const { scriptPath, auditFile, pidFile } = createFakeAgyFixture(sub, { mode: "normal", allowedFile, rejectModel: true });
    const res = await runAgyAcpTurn({
      launch: { command: process.execPath, args: [scriptPath], env: process.env },
      cwd: projectDir, authorizedRoots: [projectDir], prompt: "Bad model", tier: "full-protected",
      model: "nonexistent-model", firstEventTimeoutMs: 2000, turnTimeoutMs: 5000,
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "invalid_model");
    const methods = JSON.parse(readFileSync(auditFile, "utf8")).requests.map((r) => r.method);
    assert.deepEqual(methods, ["initialize", "session/new", "session/set_config_option"]);
    assert.equal(await waitPidDead(Number(readFileSync(pidFile, "utf8").trim())), true);
  }
}));


test("full-protected ACP preserves existing allow-once approval without a new UI hook", withTempWorkspace(async ({base,projectDir})=>{
  const allowedFile=join(projectDir,"hello.txt");
  writeFileSync(allowedFile,"ok","utf8");
  const {scriptPath,pidFile}=createFakeAgyFixture(base,{mode:"normal",allowedFile});
  const res=await runAgyAcpTurn({launch:{command:process.execPath,args:[scriptPath],env:process.env},cwd:projectDir,authorizedRoots:[projectDir],prompt:"Read hello.txt",tier:"full-protected",firstEventTimeoutMs:2000,turnTimeoutMs:5000});
  assert.equal(res.ok,true);assert.equal(res.admissionReason,undefined);
  assert.equal(await waitPidDead(Number(readFileSync(pidFile,"utf8").trim())),true);
}));


test("full-protected explicit permission callback refusal gets the cancellation reason", withTempWorkspace(async ({base,projectDir})=>{
  const allowedFile=join(projectDir,"hello.txt");
  writeFileSync(allowedFile,"ok","utf8");
  const {scriptPath,pidFile}=createFakeAgyFixture(base,{mode:"normal",allowedFile});
  const res=await runAgyAcpTurn({launch:{command:process.execPath,args:[scriptPath],env:process.env},cwd:projectDir,authorizedRoots:[projectDir],prompt:"Read hello.txt",tier:"full-protected",firstEventTimeoutMs:2000,turnTimeoutMs:5000,onPermissionRequest:()=>false});
  assert.equal(res.ok,false);assert.equal(res.errorCode,"runtime_permission_denied");assert.equal(res.admissionReason,"agy_permission_cancelled");
  assert.equal(await waitPidDead(Number(readFileSync(pidFile,"utf8").trim())),true);
}));
test("forbidden non-schedule native tool gets only the general forbidden code", withTempWorkspace(async ({base,projectDir})=>{
  const {scriptPath,pidFile}=createFakeAgyFixture(base,{mode:"forbidden_tool",forbiddenName:"task"});
  const res=await runAgyAcpTurn({launch:{command:process.execPath,args:[scriptPath],env:process.env},cwd:projectDir,authorizedRoots:[projectDir],prompt:"Fixture refusal",tier:"full-protected",firstEventTimeoutMs:2000,turnTimeoutMs:5000,onPermissionRequest:()=>{assert.fail("forbidden tools must not reach approval");}});
  assert.equal(res.ok,false);assert.equal(res.errorCode,"runtime_permission_denied");assert.equal(res.admissionReason,"agy_native_tool_forbidden");
  assert.equal(await waitPidDead(Number(readFileSync(pidFile,"utf8").trim())),true);
}));

const managed = (base, projectDir, scenario, options = {}) => {
  const fixture = createFakeAgyFixture(base, { version: AGY_REVIEWED_ACP_VERSION, ...scenario });
  return { fixture, run: runAgyAcpTurn({
    launch: { command: process.execPath, args: [fixture.scriptPath], env: process.env },
    cwd: projectDir, authorizedRoots: [projectDir], prompt: "daily@09:00, @mention",
    tier: "controlled", expectedVersion: AGY_REVIEWED_ACP_VERSION,
    allowedMcpServerName: "hara", allowedMcpTools: new Set(["schedule_list"]),
    firstEventTimeoutMs: 2000, turnTimeoutMs: 5000, ...options,
  }) };
};
for (const tier of ["controlled", "full-protected"]) test(`reviewed ACP allows only its observed Hara MCP call in ${tier}`, withTempWorkspace(async ({base,projectDir}) => {
  let revoked = 0, aliveAtRevoke = false;
  const { fixture, run } = managed(base, projectDir, { mode: "managed_mcp" }, { tier, revokeTools() {
    revoked++; aliveAtRevoke = isPidAlive(Number(readFileSync(fixture.pidFile, "utf8")));
  } });
  assert.equal((await run).ok, true);
  const audit = JSON.parse(readFileSync(fixture.auditFile, "utf8"));
  assert.equal(audit.clientReplies[0].result.outcome.optionId, "allow");
  assert.equal(audit.requests.find(row => row.method === "session/prompt").params.prompt[0].text, "daily@09:00, @mention");
  assert.deepEqual(audit.requests.find(row => row.method === "session/new").params.mcpServers, []);
  assert.equal(revoked, 1);
  assert.equal(aliveAtRevoke, true);
  assert.equal(await waitPidDead(Number(readFileSync(fixture.pidFile, "utf8"))), true);
}));
for (const [reason, scenario] of Object.entries({
  foreign_server: { server: "other" }, wrong_case: { server: "Hara" }, unknown_tool: { tool: "unknown" },
  title_only: { nativeName: "view_file" }, wrong_observation: { observedTitle: "File" }, unobserved: { unobserved: true },
  terminal_before_permission: { terminalBeforePermission: true }, repeat: { repeat: true },
  changed_title: { fullObservation: true, updateFields: { title: "MCP Tool other" } },
  changed_name: { fullObservation: true, updateFields: { name: "view_file" } },
  changed_kind: { fullObservation: true, updateFields: { kind: "read" } },
  changed_raw: { fullObservation: true, updateFields: { rawInput: { ServerName: "other", ToolName: "schedule_list", Arguments: {} } } },
  changed_args: { fullObservation: true, updateFields: { args: { ServerName: "hara", ToolName: "schedule_list", Arguments: { path: "changed" } } } },
})) test(`managed MCP refuses ${reason}`, withTempWorkspace(async ({base,projectDir}) => {
  const {run} = managed(base, projectDir, { mode: "managed_mcp", ...scenario });
  const result = await run;
  assert.equal(result.ok, false);
  assert.equal(result.admissionReason, "agy_native_tool_forbidden");
}));
for (const fullObservation of [false, true]) test(`only verified Hara folder-request Arguments reach Host governance (${fullObservation ? "full" : "minimal"} observation)`, withTempWorkspace(async ({base,projectDir}) => {
  const {fixture,run} = managed(base, projectDir, { mode: "managed_mcp", tool: "workspace_folder_request",
    arguments: { path: "/non-workspace-fixture" }, fullObservation }, { allowedMcpTools: new Set(["workspace_folder_request"]) });
  assert.equal((await run).ok, true);
  assert.equal(JSON.parse(readFileSync(fixture.auditFile, "utf8")).clientReplies[0].result.outcome.optionId, "allow");
}));
test("the same observed in_progress MCP call may request permission before its pending update", withTempWorkspace(async ({base,projectDir}) => {
  const {run} = managed(base, projectDir, { mode: "managed_mcp", skipPending: true });
  assert.equal((await run).ok,true);
}));
for (const [label, scenario] of Object.entries({
  foreign_arguments: { server: "foreign", arguments: { path: "/non-workspace-fixture" } },
  unlisted_arguments: { tool: "not_listed", arguments: { path: "/non-workspace-fixture" } },
  spoofed_arguments: { nativeName: "view_file", arguments: { path: "/non-workspace-fixture" } },
  managed_native_location: { locations: [{ path: "/non-workspace-fixture" }] },
  late_native_location: { updateFields: { locations: [{ path: "/non-workspace-fixture" }] } },
})) test(`MCP native root fence still refuses ${label}`, withTempWorkspace(async ({base,projectDir}) => {
  const {run} = managed(base, projectDir, { mode: "managed_mcp", ...scenario });
  assert.equal((await run).admissionReason, "agy_resource_out_of_scope");
}));
for (const schemaName of ["schedule_list.json", "instructions.md"]) test(`reviewed ${schemaName} observation is exact-path only and never a native read grant`, withTempWorkspace(async ({base,projectDir}) => {
  const { realpathSync } = await import("node:fs");
  const schema = join(realpathSync(base), schemaName); writeFileSync(schema, "fixture");
  const passed = managed(base, projectDir, { mode: "managed_mcp", schemaPath: schema }, { managedSchemaPaths: new Set([schema]) });
  assert.equal((await passed.run).ok, true);
  const denied = managed(base, projectDir, { mode: "managed_mcp", schemaPath: schema + ".other" }, { managedSchemaPaths: new Set([schema]) });
  assert.equal((await denied.run).admissionReason, "agy_resource_out_of_scope");
  const native = managed(base, projectDir, { mode: "schema_permission", schemaPath: schema }, { tier: "full-protected", managedSchemaPaths: new Set([schema]) });
  assert.equal((await native.run).admissionReason, "agy_resource_out_of_scope");
}));
for (const [refusals, text] of [[1, ""], [1, "Read-only alternative."], [3, "Unexpected completion"]]) test(`controlled rejects native request ${refusals} time(s), terminal ${text ? "text" : "empty"}`, withTempWorkspace(async ({base,projectDir}) => {
  const {fixture,run} = managed(base, projectDir, { mode: "native_refusals", refusals, text });
  const res = await run;
  assert.equal(res.ok, refusals === 1 && Boolean(text));
  if (!res.ok) assert.equal(res.admissionReason, "agy_controlled_permission_cancelled");
  const replies = JSON.parse(readFileSync(fixture.auditFile, "utf8")).clientReplies;
  assert.ok(replies.length >= 1);
  assert(replies.every(row => row.result?.outcome?.optionId === "deny"));
}));
test("an unreviewed ACP handshake never receives the literal-reference prompt", withTempWorkspace(async ({base,projectDir}) => {
  const {fixture,run} = managed(base, projectDir, { mode: "literal", version: "1.5.26" });
  assert.equal((await run).ok, false);
  assert(!JSON.parse(readFileSync(fixture.auditFile, "utf8")).requests.some(row => row.method === "session/prompt"));
}));

test("the 65th managed permission fails closed without granting another call", withTempWorkspace(async ({base,projectDir}) => {
  const {fixture,run} = managed(base, projectDir, { mode: "permission_limit" });
  const result = await run;
  assert.equal(result.ok, false); assert.equal(result.admissionReason, "agy_native_tool_forbidden");
  const replies = JSON.parse(readFileSync(fixture.auditFile, "utf8")).clientReplies;
  assert.equal(replies.filter(row => row.result?.outcome?.optionId === "allow").length, 64);
}));
test("full-protected cannot authorize an unlisted MCP server through native approval", withTempWorkspace(async ({base,projectDir}) => {
  const {run} = managed(base, projectDir, { mode: "managed_mcp", server: "not-hara" }, { tier: "full-protected", onPermissionRequest: () => true });
  assert.equal((await run).admissionReason, "agy_native_tool_forbidden");
}));
