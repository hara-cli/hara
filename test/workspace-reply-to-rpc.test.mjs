import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { startLocalWorkspaceServe } from "../dist/serve/local-workspace.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { WORKSPACE_REPLY_TO_CAPABILITY } from "../dist/workspace/reply-to.js";

const unavailable = { state: "unavailable", reason: "unavailable" };
const earlier = "Earlier visible answer for the reference fixture.";
function streamResponse(provider, text) {
  if (provider === "openai") return [
    `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "local",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "local",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}`, "data: [DONE]",
  ].join("\n\n") + "\n\n";
  const frames = [
    { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", content: [], model: "claude-local", stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: "message_stop" },
  ];
  return frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join("");
}
async function client(handle) {
  const socket = new WebSocket(`ws://127.0.0.1:${handle.port}`), pending = new Map(); let sequence = 0;
  socket.on("error", () => {});
  socket.on("message", raw => {
    const response = JSON.parse(raw.toString()), call = pending.get(response.id);
    if (!call) return;
    pending.delete(response.id); clearTimeout(call.timer);
    response.error ? call.reject(new Error(response.error.message)) : call.resolve(response.result);
  });
  await once(socket, "open");
  return { request(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(new Error("fixture RPC deadline")); }, 30_000);
      pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }, async close() { if (socket.readyState !== WebSocket.CLOSED) { const done = once(socket, "close"); socket.close(); await done; } } };
}
async function until(check) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 25)); }
  throw new Error("fixture did not settle");
}

for (const provider of ["openai", "anthropic"]) test(`negotiated Workspace RPC sends one bounded reference over the real ${provider} adapter to a loopback fixture`, async t => {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-reply-rpc-"))), root = join(home, "host");
  fs.mkdirSync(root, { mode: 0o700 });
  const requests = [];
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") { response.writeHead(404).end(); return; }
    let body = "";
    for await (const chunk of request) { body += chunk; if (body.length > 2_000_000) { response.writeHead(413).end(); return; } }
    try { requests.push({ path: request.url, body: JSON.parse(body) }); }
    catch { response.writeHead(400).end(); return; }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(streamResponse(provider, requests.length === 1 ? earlier : "Hello, a separate answer."));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  let handle, desk, old;
  try {
    handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0, cwd: root }, {
      root, hostHome: root, discoveryHome: home, legacySourceHome: root, mode: "workspace", version: "fixture", credentialVault: new MemoryCredentialVault(),
    });
    desk = await client(handle); old = await client(handle);
    const init = await desk.request("initialize", { token: handle.token, clientCapabilities: [WORKSPACE_REPLY_TO_CAPABILITY] });
    assert.ok(init.capabilities.includes(WORKSPACE_REPLY_TO_CAPABILITY));
    const oldInit = await old.request("initialize", { token: handle.token });
    assert.equal(oldInit.capabilities.includes(WORKSPACE_REPLY_TO_CAPABILITY), false);
    const view = await desk.request("workspace.create", { label: "Reply RPC fixture", expectedRevision: init.workspace.revision });
    const basic = { workspaceId: view.workspaceId, expectedGeneration: view.resourceGeneration, agentId: view.selectedAgentId };
    const select = async c => {
      await c.request("workspace.select", { workspaceId: basic.workspaceId, expectedRevision: (await c.request("workspace.list")).revision });
      await c.request("workspace.agent.select", basic);
    };
    await select(desk); await select(old);
    const agent = view.agents.find(row => row.agentId === basic.agentId);
    if (agent.permissionTier !== "controlled") await desk.request("workspace.agents.setPermissionTier", { ...basic, configRevision: agent.configRevision, agentEpoch: agent.agentEpoch, permissionTier: "controlled" });
    await desk.request("workspace.connection.add", { workspaceId: basic.workspaceId, expectedGeneration: basic.expectedGeneration, expectedRevision: 0,
      input: { label: "Loopback", provider, apiKey: "fixture-only-opaque-key", defaultModel: provider === "openai" ? "fixture-local" : "claude-local",
        baseURL: `http://127.0.0.1:${server.address().port}${provider === "openai" ? "/v1" : ""}` } });
    const snapshot = async (c = desk) => (await c.request("workspace.snapshot", { workspaceId: basic.workspaceId, agentId: basic.agentId })).conversation;
    const scope = conversation => ({ ...basic, sessionId: conversation.sessionId, expectedConversationRevision: conversation.revision });
    const initial = await snapshot();
    assert.equal(initial.replyIndex.state, "unavailable");
    assert.equal((await desk.request("workspace.session.replyIndex.prepare", scope(initial))).state, "ready");
    assert.equal((await snapshot()).canSendReply, true);
    assert.equal((await snapshot(old)).replyIndex, undefined);
    const send = params => desk.request("workspace.session.send", { ...basic, source: "ui", requestId: randomUUID(), ...params });
    const first = await send({ message: "Hello" });
    const settled = async runId => until(async () => { const value = await snapshot(); return value.runId === runId && !["running", "draining"].includes(value.state) ? value : null; });
    const firstView = await settled(first.runId);
    const source = firstView.history.find(row => row.role === "assistant" && row.text === earlier);
    assert.ok(source?.canReply, JSON.stringify(firstView));
    assert.equal(requests.length, 1);
    const target = { sessionId: firstView.sessionId, epoch: firstView.replyIndex.epoch, messageId: source.messageId };
    const previewInput = { ...scope(firstView), epoch: target.epoch, messageId: target.messageId };
    const preview = await desk.request("workspace.session.replyPreview", previewInput);
    assert.equal(preview.state, "available"); assert.equal(preview.preview, earlier);
    for (const wrong of [{ messageId: randomUUID() }, { epoch: randomUUID() }, { sessionId: randomUUID() },
      { expectedGeneration: randomUUID() }, { workspaceId: "ws_" + randomUUID() }, { agentId: "ag_" + randomUUID() },
      { expectedConversationRevision: firstView.revision + 1 }, { extra: "not admitted" }]) {
      const started = performance.now();
      assert.deepEqual(await desk.request("workspace.session.replyPreview", { ...previewInput, ...wrong }), unavailable);
      assert.ok(performance.now() - started >= 20); // shared negative-response floor, not a constant-time OS guarantee
    }
    assert.deepEqual(await old.request("workspace.session.replyPreview", previewInput), unavailable);
    const input = { message: "你好", replyTo: target, expectedConversationRevision: firstView.revision, requestId: randomUUID() };
    await assert.rejects(send({ ...input, replyTo: { ...target, preview: "forged" } }));
    await assert.rejects(send({ ...input, message: "/continue" }));
    await assert.rejects(old.request("workspace.session.send", { ...basic, source: "ui", ...input }));
    assert.equal(requests.length, 1);
    const second = await send(input), secondView = await settled(second.runId);
    assert.equal(requests.length, 2, JSON.stringify(secondView));
    const wire = JSON.stringify(requests[1].body);
    assert.match(wire, /The user selected this earlier message/);
    assert.equal(wire.match(/<hara-reply-to>/g).length, 1);
    assert.match(wire, /Earlier visible answer for the reference fixture/);
    assert.equal(secondView.history.findLast(row => row.role === "user").content, "你好");
    assert.equal(secondView.history.findLast(row => row.role === "user").replyTo.preview, earlier);
    assert.equal((await snapshot(old)).history.some(row => row.replyTo !== undefined || row.messageId !== undefined), false);
    assert.deepEqual(await send(input), { runId: second.runId, duplicate: true });
    assert.equal(requests.length, 2);
    const exported = await desk.request("workspace.session.replyExportProjection", { ...scope(secondView), epoch: target.epoch, historyStart: 0 });
    assert.equal(exported.state, "available"); assert.equal(exported.entries[0].replyTo.targetOrdinal, 2);
    assert.doesNotMatch(JSON.stringify(exported), /Earlier visible answer|preview/);
    // A reset is a real model-context boundary, not a new claim about original history deletion.
    await desk.request("workspace.session.new", { ...basic, expectedRevision: secondView.revision, expectedNativeRevision: secondView.nativeSession.revision,
      requestId: randomUUID(), approved: true });
    const reset = await snapshot();
    assert.deepEqual(await desk.request("workspace.session.replyPreview", { ...scope(reset), epoch: target.epoch, messageId: target.messageId }), unavailable);
    assert.equal(reset.history.length, secondView.history.length);
    await assert.rejects(send({ message: "Hello", replyTo: target, expectedConversationRevision: reset.revision }));
    assert.equal(requests.length, 2);
  } finally {
    await desk?.close(); await old?.close(); await handle?.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  }
});
