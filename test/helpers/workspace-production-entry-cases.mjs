import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once, EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { LocalWorkspaceHost } from "../../dist/workspace/local-host.js";
import { startLocalWorkspaceServe } from "../../dist/serve/local-workspace.js";
import { createWorkspaceSyntheticProvider, SYNTHETIC_CONNECTION } from "../../dist/workspace/synthetic-provider.js";
import { MemoryCredentialVault } from "../../dist/workspace/credential-vault.js";
import { waitForHostApproval } from "../fixtures/host-approval.mjs";
import { scriptedWorkspaceProvider } from "../fixtures/scripted-workspace-provider.mjs";
const temporary = [];
function dir() { const path = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-production-entry-"))); temporary.push(path); return path; }
after(() => { for (const path of temporary) fs.rmSync(path, { recursive: true, force: true }); });

export function registerCases(selected) {
if (selected.includes(0)) test("formal six-step Host flow uses an explicit mock Provider; no DEV flags, lab markers or key-lane inheritance", async t => {
  const events = new EventEmitter();
  const root = dir(), options = { mode: "workspace", credentialVault: new MemoryCredentialVault(), providerFactory: createWorkspaceSyntheticProvider,
    onChange: event => events.emit("change", event) }, host = new LocalWorkspaceHost(root, options);
  let restored;
  try {
    assert.equal(host.list().executionMode, "workspace"); assert.equal(host.list().syntheticOnly, false);
    const workspace = host.createWorkspace("Personal", host.list().revision), id = workspace.workspaceId, main = workspace.selectedAgentId;
    assert.throws(() => host.configureSynthetic(id, 0), /explicit isolated Lab/);
    await assert.rejects(() => host.start("client", id, main, "hello", randomUUID()), /connection/); assert.equal(host.snapshot(id).conversation.usage.modelCalls, 0);
    await host.configureConnection(id, { ...SYNTHETIC_CONNECTION }, 0); host.select("client", id, host.list().revision);
    const hello = await host.start("client", id, main, "hello", randomUUID()); await host.wait(hello.runId); assert.equal(host.snapshot(id).conversation.state, "completed");assert.equal(host.snapshot(id).conversation.completion.state,"verified");
    const approvalStarted = Date.now();
    const { job: create, card } = await waitForHostApproval({ events, signal: t.signal,
      start: () => host.start("client", id, main, "建立 Pi 同事 Coder", randomUUID()),
      read: () => host.snapshot(id, main, "client").approvals[0], wait: runId => host.wait(runId) });
    t.diagnostic(`Host approval event observed after ${Date.now() - approvalStarted}ms on ${process.platform}/${process.arch}`);
    host.answerApproval("client", id, card.id, true); await host.wait(create.runId);
    const created = host.snapshot(id, main, "client"); assert.equal(created.agents.length, 2);
    assert.equal(created.approvals.length, 0); assert.equal(created.conversation.state, "completed");
    const receipts = created.conversation.history.filter(row => row.role === "tool").flatMap(row => row.results).filter(row => row.name === "agent_create");
    assert.equal(receipts.length, 1); assert.equal(receipts[0].isError, false);
    assert.equal(JSON.parse(receipts[0].content).approvalState, "consumed");
    assert.throws(() => host.answerApproval("client", id, card.id, true), /approval/);
    const task = await host.start("client", id, main, "委派 Coder 生成 hello.md 並驗證", randomUUID()); await host.wait(task.runId);
    const before = host.snapshot(id, main, "client"); assert.equal(before.conversation.completion.state, "verified");
    const colleague=before.agents.find(agent=>agent.kind==="colleague"),child=host.snapshot(id,colleague.agentId),primary=join(root,"project",id,"colleagues",colleague.agentId);
    assert.equal(child.colleagueHome.path,primary);assert.equal(child.colleagueHome.available,true);assert.equal(child.conversation.completion.state,"verified");
    assert.equal(fs.readFileSync(join(primary,"hello.md"),"utf8"),"hello workspace\n");
    assert.equal(fs.existsSync(join(root,"project",id,"hello.md")),false,"formal delegation uses the colleague primary folder");
    assert.equal(fs.existsSync(join(root, ".hara/workspace-dev-fixture.json")), false); assert.equal(JSON.parse(fs.readFileSync(join(root, ".hara/workspace-root-v1.json"))).kind, "hara-workspace");
    await host.close(); restored = new LocalWorkspaceHost(root, { mode: "workspace", providerFactory() { throw new Error("restart/read must not construct a provider"); } });
    assert.deepEqual(restored.snapshot(id, main, "client").conversation, before.conversation); assert.equal(restored.snapshot(id).agents.length, 2);
    assert.throws(() => new LocalWorkspaceHost(root), /different|isolated|identity|unmarked|marker|fixture/);
    assert.throws(() => new LocalWorkspaceHost(dir(), { mode: "workspace", realKeyFile: "/not-read" }), /cannot inherit/);
  } finally { await restored?.close(); await host.close(); }
});
if (selected.includes(1)) test("confirmed colleague creation finishes the LocalJob before a second model proposal", async t => {
  const events = new EventEmitter(), root = dir();
  const host = new LocalWorkspaceHost(root, { mode: "workspace", credentialVault: new MemoryCredentialVault(),
    onChange: event => events.emit("change", event), providerFactory(connection, binding, context) {
      const synthetic = createWorkspaceSyntheticProvider(connection, binding, context);
      return scriptedWorkspaceProvider({ ...synthetic, async turn(args) {
        const createResults = args.history.flatMap(row => row.role === "tool" ? row.results.filter(result => result.name === "agent_create") : []);
        if (createResults.length === 1 && JSON.parse(createResults[0].content).created === true) {
          return { text: "", toolUses: [{ id: randomUUID(), name: "agent_create",
            input: { username: "second", displayName: "Second", title: "Second colleague", instructions: "Help with work." } }], stop: "tool_use" };
        }
        if (createResults.length === 2) return { text: "Stopped after the turn limit.", toolUses: [], stop: "end" };
        return synthetic.turn(args);
      } });
    } });
  try {
    const workspace = host.createWorkspace("Personal", host.list().revision), id = workspace.workspaceId, main = workspace.selectedAgentId;
    await host.configureConnection(id, { ...SYNTHETIC_CONNECTION }, 0); host.select("client", id, host.list().revision);
    const { job, card } = await waitForHostApproval({ events, signal: t.signal,
      start: () => host.start("client", id, main, "建立同事 Coder", randomUUID()),
      read: () => host.snapshot(id, main, "client").approvals[0], wait: runId => host.wait(runId) });
    assert.equal(host.snapshot(id, main, "client").approvals.length, 1);
    host.answerApproval("client", id, card.id, true); await host.wait(job.runId);
    const view = host.snapshot(id, main, "client");
    const receipts = view.conversation.history.filter(row => row.role === "tool").flatMap(row => row.results).filter(row => row.name === "agent_create");
    assert.equal(view.approvals.length, 0); assert.equal(view.agents.length, 2);
    assert.equal(receipts.length, 1); assert.equal(receipts[0].isError, false);
    assert.equal(JSON.parse(receipts[0].content).approvalState, "consumed");
  } finally { await host.close(); }
});

if (selected.includes(2)) test("agent_create soft-returns declined when the human declines the confirmation card", async t => {
  const events = new EventEmitter(), root = dir();
  const host = new LocalWorkspaceHost(root, { mode: "workspace", credentialVault: new MemoryCredentialVault(),
    providerFactory: createWorkspaceSyntheticProvider, onChange: event => events.emit("change", event) });
  try {
    const workspace = host.createWorkspace("Personal", host.list().revision), id = workspace.workspaceId, main = workspace.selectedAgentId;
    await host.configureConnection(id, { ...SYNTHETIC_CONNECTION }, 0); host.select("client", id, host.list().revision);
    const { job, card } = await waitForHostApproval({ events, signal: t.signal,
      start: () => host.start("client", id, main, "建立同事 Declined", randomUUID()),
      read: () => host.snapshot(id, main, "client").approvals[0], wait: runId => host.wait(runId) });
    assert.equal(host.snapshot(id, main, "client").approvals.length, 1);
    host.answerApproval("client", id, card.id, false); await host.wait(job.runId);
    const view = host.snapshot(id, main, "client");
    const receipts = view.conversation.history.filter(row => row.role === "tool").flatMap(row => row.results).filter(row => row.name === "agent_create");
    assert.equal(view.approvals.length, 0); assert.equal(view.agents.length, 1);
    assert.equal(receipts.length, 1); assert.equal(receipts[0].isError, false);
    const declined = JSON.parse(receipts[0].content);
    assert.equal(declined.created, false); assert.equal(declined.humanConfirmed, false); assert.equal(declined.approvalState, "declined"); assert.equal(declined.displayName, "Coder");
  } finally { await host.close(); }
});

if (selected.includes(3)) test("agent_create soft-returns expired when the confirmation card times out", async t => {
  const events = new EventEmitter(), root = dir();
  const host = new LocalWorkspaceHost(root, { mode: "workspace", credentialVault: new MemoryCredentialVault(),
    approvalTimeoutMs: 400, providerFactory: createWorkspaceSyntheticProvider, onChange: event => events.emit("change", event) });
  try {
    const workspace = host.createWorkspace("Personal", host.list().revision), id = workspace.workspaceId, main = workspace.selectedAgentId;
    await host.configureConnection(id, { ...SYNTHETIC_CONNECTION }, 0); host.select("client", id, host.list().revision);
    const { job, card } = await waitForHostApproval({ events, signal: t.signal,
      start: () => host.start("client", id, main, "建立同事 Expired", randomUUID()),
      read: () => host.snapshot(id, main, "client").approvals[0], wait: runId => host.wait(runId) });
    assert.equal(host.snapshot(id, main, "client").approvals.length, 1);
    const remaining = Math.max(5, Date.parse(card.expiresAt) - Date.now() + 30);
    await new Promise(resolve => setTimeout(resolve, remaining));
    await host.wait(job.runId);
    const view = host.snapshot(id, main, "client");
    const receipts = view.conversation.history.filter(row => row.role === "tool").flatMap(row => row.results).filter(row => row.name === "agent_create");
    assert.equal(view.approvals.length, 0); assert.equal(view.agents.length, 1);
    assert.equal(receipts.length, 1); assert.equal(receipts[0].isError, false);
    const expired = JSON.parse(receipts[0].content);
    assert.equal(expired.created, false); assert.equal(expired.humanConfirmed, false); assert.equal(expired.approvalState, "expired"); assert.equal(typeof expired.displayName, "string"); assert.ok(expired.displayName.length > 0);
  } finally { await host.close(); }
});
if (selected.includes(4)) test("formal protocol advertises Workspace capabilities and rejects Lab configuration and renderer-selected sources", async () => {
  const root = dir(), handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0 }, { root, mode: "workspace", version: "test" });
  const socket = new WebSocket(`ws://127.0.0.1:${handle.port}`); await once(socket, "open"); let serial = 0;
  const request = (method, params) => new Promise((resolve, reject) => { const id = ++serial, timer = setTimeout(() => { socket.off("message", message); reject(new Error("bounded formal RPC wait")); }, 3000);
    const message = raw => { const value = JSON.parse(String(raw)); if (value.id === id) { clearTimeout(timer); socket.off("message", message); value.error ? reject(new Error(value.error.message)) : resolve(value.result); } };
    socket.on("message", message); socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })); });
  try {
    const init = await request("initialize", { token: handle.token }); assert.deepEqual(init.capabilities, ["workspace.v1", "workspace.question-decisions.v1", "workspace.read-only-release.v1", "workspace.extensions.v1", "workspace.extensions.manager.v1", "workspace.extensions.owner-review.v1", "workspace.user-interaction.v1", "workspace.interaction.v2", "workspace.interaction-lifecycle.v1", "workspace.rate-limit-wait.v1", "workspace.question-withdrawal.v1", "workspace.paused-closeout.v1", "workspace.chat-recovery.v1", "workspace.local-channels.v1", "workspace.local-channels.peer.v1","workspace.channel-pass.v1","workspace.channel-queue.v1","workspace.channel-autonomy.v1","workspace.colleague-schedules.v1","workspace.runtime-login-effort.v1","workspace.runtime-form.v1","workspace.default-runtime.v1","workspace.onboarding.v1","workspace.agents.create-batch.v1","workspace.media.v1","workspace.media.states.v1","workspace.media.import.v1","workspace.i18n.v1","workspace.agents.archive.v1","workspace.agents.appearance.v1","workspace.runtime-proxy.v1","workspace.runtime-stage-events.v1","workspace.live-trace.v1","workspace.message-timing.v1","workspace.assistant-preview.v1","workspace.native-session.v1","workspace.runtime-permissions.v1","workspace.native-zero-connection.v1","workspace.provider-outcome.v1","workspace.connection-models.v1", "workspace.connection-catalog.v1","workspace.connection-probe.v1","workspace.connection-responses.v1","workspace.connection-resume.v1","workspace.credential-storage.v1", ...(process.platform === "darwin" ? ["workspace.folder-grants.read.v1", "workspace.folder-access.read.v1"] : []),
      ...(process.platform === "win32" ? [] : ["workspace.conversation-diagnostics.v1"]), "workspace.live-trace.reasoning-summary.v1",
      "workspace.live-trace.plan.v1", "workspace.live-trace.web-search.v1"]);
    assert.equal(init.executionMode, "workspace");
    const workspace = await request("workspace.create", { label: "P", expectedRevision: init.workspace.revision }), scope = { workspaceId: workspace.workspaceId, expectedGeneration: workspace.resourceGeneration };
    await assert.rejects(request("workspace.connection.synthetic", { ...scope, expectedRevision: 0 }), /Lab/);
    await assert.rejects(request("workspace.runtime.propose", { ...scope, runtimeId: "codex", url: "http://127.0.0.1:9/tool" }), /unsupported/);
    const discovery = JSON.parse(fs.readFileSync(join(root, "home/.hara/workspace-runtime/serve-v2.json"))); assert.equal(discovery.capability, "workspace.v1"); assert.equal(discovery.executionMode, "workspace");
    assert.equal(fs.existsSync(join(root, "home/.hara/workspace-local-dev/serve-v2.json")), false);
  } finally { socket.terminate(); await handle.close(); }
});
if (selected.includes(5)) test("actual formal CLI routes before legacy startup, never imports caller Home or accepts an ark key file", async () => {
  const root = dir(), home = dir(), execute = promisify(execFile), env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home };
  const result = await execute(process.execPath, [resolve("dist/cli.js"), "workspace", "init", "--root", root], { env, cwd: dir() });
  assert.equal(JSON.parse(result.stdout).executionMode, "workspace"); assert.deepEqual(fs.readdirSync(home), []);
  assert.equal(JSON.parse(result.stdout).inheritance.state, "not_needed", "an implicit OS discovery root is not automatic import authority");
  assert.equal(JSON.parse(result.stdout).workspaces.length, 0, "no auto-import target is created without an explicit trusted source");
  await assert.rejects(execute(process.execPath, [resolve("dist/cli.js"), "workspace", "status", "--root", root, "--ark-key-file", "/not-read"], { env }));
  assert.deepEqual(fs.readdirSync(home), []);
});
if (selected.includes(6)) test("actual formal CLI Serve reports the package runtime version without importing any implicit source", async () => {
  const root = dir(), home = dir(), env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home };
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "workspace", "serve", "--root", root, "--port", "0"], { env, cwd: dir(), stdio: ["ignore", "pipe", "pipe"] });
  let socket;
  const exited = new Promise(resolve => child.once("exit", resolve));
  try {
    const ready = await new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("bounded formal CLI startup")), 10000);
      child.once("error", reject); child.once("exit", () => reject(new Error("formal CLI exited before ready")));
      child.stdout.on("data", bytes => {
        output += String(bytes);
        if (output.length > 8192) { clearTimeout(timer); reject(new Error("unexpected CLI startup output")); return; }
        for (const line of output.split("\n")) {
          try { const value = JSON.parse(line); if (value.type === "workspace-ready") { clearTimeout(timer); resolve(value); return; } } catch { /* partial line */ }
        }
      });
    });
    const receipt = JSON.parse(fs.readFileSync(join(root, "home/.hara/workspace-runtime/serve-v2.json")));
    assert.equal(receipt.pid, child.pid); assert.equal(receipt.port, ready.port);
    socket = new WebSocket(`ws://127.0.0.1:${ready.port}`); await once(socket, "open");
    const message = once(socket, "message"); socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { token: receipt.token } }));
    const response = JSON.parse(String((await message)[0])); assert.equal(response.error, undefined);
    const expected = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url))).version;
    assert.equal(response.result.version, expected);
    assert.equal(response.result.workspace.inheritance.state, "not_needed"); assert.equal(response.result.workspace.workspaces.length, 0);
    assert.deepEqual(fs.readdirSync(home), []);
  } finally {
    socket?.terminate(); child.kill("SIGTERM"); await exited;
  }
});
if (selected.includes(7)) test("formal default factory sends exactly the scoped fake credential/model to a loopback mock, never ambient keys", async () => {
  let received = [];
  const server = createServer(async (request, response) => { let raw = ""; for await (const bytes of request) raw += bytes; received.push({ auth: request.headers.authorization, body: JSON.parse(raw), url: request.url });
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "Local mock received" }, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); const root = dir(), host = new LocalWorkspaceHost(root, { mode: "workspace", credentialVault: new MemoryCredentialVault() });
  try {
    const workspace = host.createWorkspace("Mock", host.list().revision);
    await host.configureConnection(workspace.workspaceId, { label: "Mock only", provider: "openai", baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "local-fake-workspace-credential", defaultModel: "local-mock-model" }, 0);
    const run = await host.start("client", workspace.workspaceId, workspace.selectedAgentId, "hello", randomUUID()); await host.wait(run.runId);
    assert.equal(host.snapshot(workspace.workspaceId).conversation.state, "completed");assert.equal(host.snapshot(workspace.workspaceId).conversation.completion.state,"verified"); assert.equal(received.length, 1); assert.equal(received[0].auth, "Bearer local-fake-workspace-credential"); assert.equal(received[0].body.model, "local-mock-model");
    assert.equal(JSON.stringify(host.snapshot(workspace.workspaceId)).includes("local-fake-workspace-credential"), false);
  } finally { await host.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

}
