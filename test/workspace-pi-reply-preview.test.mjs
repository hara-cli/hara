import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { createPiReplyPreview, withPiReplyPreview } from "../dist/agent-runtime/assistant-preview.js";
import { startLocalWorkspaceServe } from "../dist/serve/local-workspace.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { createJsonRpcRequester } from "./helpers/observable-wait.mjs";
import { until } from "./helpers/workspace-cli-mcp.mjs";

const reply = { text: "你好。", toolUses: [], stop: "end" };

test("Pi preview buffers split credentials and caps Unicode without changing the provider result", async () => {
  const frames = [], observed = [], secret = "opaque。first second";
  const preview = createPiReplyPreview({ knownSecrets: [secret], isCurrent: () => true, emit: text => frames.push(text) });
  const args = { system: "Fixture", tools: [], history: [], onText: text => observed.push(text) };
  const provider = { id: "fixture", model: "fixture", async turn(turn) {
    turn.onText("前綴。opaque。first ");
    turn.onText("second 結束。");
    turn.onText("😀".repeat(2_100));
    return reply;
  } };
  assert.equal(await withPiReplyPreview(provider, args, () => preview), reply);
  assert.equal(frames.length, 1);
  assert.equal(Array.from(frames[0]).length, 2_000);
  assert.ok(frames[0].startsWith("前綴。*** 結束。"));
  assert.deepEqual(observed, ["前綴。opaque。first ", "second 結束。", "😀".repeat(2_100)]);
});

test("Pi preview does not emit credential solicitations or a queued draft after cancellation", async () => {
  const frames = [], emit = text => frames.push(text);
  const open = () => createPiReplyPreview({ knownSecrets: [], isCurrent: () => true, emit });
  const signal = new AbortController();
  const args = { system: "Fixture", tools: [], history: [], onText() {} };
  await withPiReplyPreview({ id: "fixture", model: "fixture", async turn(turn) {
    turn.onText("Please paste ");
    turn.onText("your API key into this chat.");
    return reply;
  } }, args, open);
  await withPiReplyPreview({ id: "fixture", model: "fixture", async turn(turn) {
    turn.onText("PI_CANCELLED_DRAFT。 ");
    signal.abort();
    return reply;
  } }, { ...args, signal: signal.signal }, open);
  assert.deepEqual(frames, []);
});

test("Pi preview drops split private reasoning blocks and a truncated tag at completion", async () => {
  const frames = [];
  const preview = createPiReplyPreview({ knownSecrets: [], isCurrent: () => true, emit: text => frames.push(text) });
  const args = { system: "Fixture", tools: [], history: [], onText() {} };
  const provider = { id: "fixture", model: "fixture", async turn(turn) {
    for (const delta of ["\u200b<thi", "nk>PRIVATE_OUTER。\n<think", "ing>PRIVATE_INNER。</think",
      "ing></thi", "nk>正文。\n<thi"]) turn.onText(delta);
    return reply;
  } };
  assert.equal(await withPiReplyPreview(provider, args, () => preview), reply);
  assert.deepEqual(frames, ["正文。"]);
});

test("Pi preview withholds a credential clipped by the raw stream limit", () => {
  const frames = [];
  const preview = createPiReplyPreview({ knownSecrets: [], isCurrent: () => true, emit: text => frames.push(text) });
  preview.push(" ".repeat(8_170) + "Ready. github_pat_" + "A".repeat(40));
  preview.finish();
  assert.deepEqual(frames, ["Ready."]);
});

for (const tier of ["controlled", "full-protected"]) test(`Workspace Pi ${tier} emits a private draft during streaming and commits only the final answer`,
  { skip: tier === "full-protected" && process.platform !== "darwin" }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hara-pi-reply-preview-")));
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const secret = "fixture-opaque-provider-value", draft = "PI_TRANSIENT_REPLY。", requests = [];
  const handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0 }, {
    root, mode: "workspace", version: "fixture", discoveryHome: root, credentialVault: new MemoryCredentialVault(),
    providerFactory(connection, binding) {
      assert.equal(connection.apiKey, secret);
      return { id: connection.provider, model: binding.model, async turn(args) {
        requests.push(JSON.stringify(args.history));
        args.onReasoning?.("UNPUBLISHED_PI_REASONING");
        if (requests.length === 1) {
          args.onText(draft + " [literal](fixture)\n<th");
          args.onText("ink>PI_TAGGED_REASONING。 ");
          await first.promise;
          args.onText("</thi");
          args.onText("nk>fixture-opa");
          args.onText("que-provider-value。第二段。");
          await second.promise;
          args.onText("STALE_PI_DRAFT。");
        } else args.onText("UNNEGOTIATED_PI_DRAFT。");
        return reply;
      } };
    },
  });
  const sockets = [];
  t.after(async () => {
    first.resolve(); second.resolve();
    for (const socket of sockets) socket.terminate();
    await handle.close(); rmSync(root, { recursive: true, force: true });
  });
  async function client(preview) {
    const socket = new WebSocket("ws://127.0.0.1:" + handle.port), frames = [];
    sockets.push(socket);
    socket.on("message", data => {
      const value = JSON.parse(String(data));
      if (value.method === "workspace.assistant.preview") frames.push(value.params);
    });
    await once(socket, "open", { signal: AbortSignal.timeout(5_000) });
    const request = createJsonRpcRequester(socket, { idleMs: 10_000, maxMs: 45_000 });
    const init = await request("initialize", { token: handle.token, clientCapabilities: preview ? ["workspace.assistant-preview.v1"] : [] });
    return { request, frames, init };
  }
  const owner = await client(true), observer = await client(true);
  const workspace = await owner.request("workspace.create", { label: "Fixture", expectedRevision: owner.init.workspace.revision });
  const agentId = workspace.selectedAgentId, agent = workspace.agents.find(row => row.agentId === agentId);
  const view = { workspaceId: workspace.workspaceId, agentId };
  const scope = { workspaceId: view.workspaceId, expectedGeneration: workspace.resourceGeneration };
  const select = async client => client.request("workspace.select", { workspaceId: view.workspaceId,
    expectedRevision: (await client.request("workspace.list")).revision });
  await select(owner);
  await select(observer);
  await owner.request("workspace.agents.setPermissionTier", { ...scope, agentId, permissionTier: tier,
    configRevision: agent.configRevision, agentEpoch: agent.agentEpoch });
  await owner.request("workspace.connection.add", { ...scope, expectedRevision: 0, input: {
    label: "Synthetic", provider: "openai", baseURL: "http://127.0.0.1:1/v1", apiKey: secret, defaultModel: "fixture-model",
  } });
  const send = client => client.request("workspace.session.send", { ...scope, agentId, requestId: randomUUID(), source: "ui", message: "你好" });
  const read = async () => (await owner.request("workspace.snapshot", view)).conversation;
  const started = await send(owner);
  await until(async () => owner.frames, frames => frames.length > 0);
  const firstFrame = owner.frames[0];
  assert.equal(firstFrame.nativeTurnId, firstFrame.attemptId);
  assert.equal(firstFrame.itemId, "pi-reply");
  assert.equal(firstFrame.runId, started.runId);
  assert.equal(firstFrame.draft, true);
  assert.equal(firstFrame.evidenceVerified, false);
  assert.equal(firstFrame.text, draft + " [literal](fixture)");
  const running = await read();
  assert.equal(running.state, "running");
  assert.equal(JSON.stringify(running).includes("PI_TRANSIENT_REPLY"), false);
  first.resolve();
  await until(async () => owner.frames, frames => frames.some(frame => frame.text.endsWith("第二段。")));
  assert.equal(owner.frames.at(-1).text, draft + " [literal](fixture)\n***。第二段。");
  await owner.request("workspace.agent.select", { ...scope, agentId });
  const beforeSwitch = owner.frames.length;
  second.resolve();
  const settled = await until(read, view => view.state !== "running");
  assert.equal(settled.state, "completed", settled.blockReason ?? "unexpected Pi terminal state");
  assert.equal(owner.frames.length, beforeSwitch);
  assert.equal(observer.frames.length, 0);
  assert.ok(owner.frames.every((frame, index) => frame.seq === index + 1 && frame.attemptId === firstFrame.attemptId));
  assert.doesNotMatch(JSON.stringify(owner.frames), /fixture-opaque|UNPUBLISHED_PI_REASONING|PI_TAGGED_REASONING|STALE_PI_DRAFT/);
  assert.deepEqual(settled.history.filter(message => message.role === "assistant").map(message => message.text), [reply.text]);

  await observer.request("initialize", { token: handle.token, clientCapabilities: [] });
  await select(observer);
  const next = await send(observer);
  await until(read, value => value.runId === next.runId && value.state !== "running");
  assert.equal(requests.length, 2);
  assert.doesNotMatch(requests[1], /PI_TRANSIENT_REPLY|STALE_PI_DRAFT/);
  assert.equal(observer.frames.length, 0);
});
