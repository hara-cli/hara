import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { startLocalWorkspaceServe } from "../dist/serve/local-workspace.js";
import { channelSessionId } from "../dist/workspace/channel-session.js";
import { CONVERSATION_DIAGNOSTICS_TTL_MS, WorkspaceConversationDiagnostics } from "../dist/workspace/conversation-diagnostics.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { RuntimeStageRecorder } from "../dist/workspace/runtime-stage-events.js";

const posix = { skip: process.platform === "win32" };
const capability = "workspace.conversation-diagnostics.v1";
const readMethod = "workspace.conversation-diagnostics.read";
const exportMethod = "workspace.runtime.diagnostics.export";
const unavailable = { state: "unavailable" };

async function connect(handle) {
  const socket = new WebSocket(`ws://127.0.0.1:${handle.port}`);
  const requests = new Map();
  let serial = 0;
  socket.on("error", () => {});
  socket.on("message", raw => {
    const value = JSON.parse(raw.toString());
    requests.get(value.id)?.(value);
  });
  await once(socket, "open", { signal: AbortSignal.timeout(5_000) });
  return {
    close: () => socket.terminate(),
    async request(method, params = {}) {
      const id = ++serial;
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { requests.delete(id); reject(new Error("Workspace RPC timed out")); }, 5_000);
        requests.set(id, value => {
          requests.delete(id);
          clearTimeout(timer);
          if (value.error) reject(new Error(value.error.message));
          else resolve(value.result);
        });
        socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
    },
  };
}

async function fixture(t, { useWorkspace = true, providerFactory } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-conversation-read-")));
  const handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0 }, {
    root, version: "fixture", ...(useWorkspace ? { mode: "workspace" } : {}), hostHome: root, discoveryHome: root,
    credentialVault: new MemoryCredentialVault(), providerFactory,
  });
  const client = await connect(handle);
  t.after(async () => { client.close(); await handle.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const initialize = (negotiate = true) => client.request("initialize", { token: handle.token, clientCapabilities: negotiate ? [capability] : [] });
  const init = await initialize();
  assert.equal(init.capabilities.includes(capability), useWorkspace);
  const created = await client.request("workspace.create", { label: "Fixture", expectedRevision: init.workspace.revision });
  const { workspaceId, resourceGeneration, selectedAgentId: agentId, conversation: { sessionId } } = created;
  const scope = { workspaceId, expectedGeneration: resourceGeneration, agentId, sessionId, runId: randomUUID(), attemptId: randomUUID() };
  const select = async () => client.request("workspace.select", { workspaceId, expectedRevision: (await client.request("workspace.list")).revision });
  const home = join(root, "home"), directory = join(home, ".hara", "logs", "conversations-v1");
  const archive = new WorkspaceConversationDiagnostics(home);
  const seed = (target = scope, { startedAt = Date.now(), running = false } = {}) => {
    const { expectedGeneration: generation, channelId, ...identity } = target;
    const recorder = new RuntimeStageRecorder({ ...identity, resourceGeneration: generation, historyStart: 0 },
      { id: "pi", version: "1.2.3", loginSource: "isolated", model: "fixture_model_canary", effort: "low" },
      { provenance: { startedAt: new Date(startedAt).toISOString(), coreInstanceId: randomUUID() } });
    recorder.beginEvent("tool_call", { call: 1, toolName: "workspace_read", targetLabel: "fixture_filename_canary" })();
    if (!running) recorder.finish("completed");
    assert.equal(archive.save(recorder.snapshot(), { channelId, now: startedAt }), true);
    return join(directory, `attempt-${target.attemptId}.json`);
  };
  return { handle, client, initialize, select, created, scope, seed, directory, home };
}

test("negotiated RPC reads only the exact selected attempt and exports the same verified bytes", posix, async t => {
  const { client, scope, seed, select, directory, home, initialize } = await fixture(t);
  const rpc = client.request.bind(client);
  assert.deepEqual(await rpc(readMethod, scope), unavailable);
  assert.equal(fs.existsSync(directory), false);
  assert.equal(fs.existsSync(join(home, ".hara", "conversation-diagnostics-v1.key")), false);
  const path = seed();
  const bytes = fs.readFileSync(path), before = fs.statSync(path);
  assert.deepEqual(await rpc(readMethod, scope), unavailable);
  await select();
  const reply = await rpc(readMethod, scope);
  assert.deepEqual(reply, { state: "available", record: JSON.parse(bytes).record });
  assert.doesNotMatch(JSON.stringify(reply), /fixture_(?:model|filename)_canary|\/private\/|"owner":/);
  for (const changed of [{ expectedGeneration: randomUUID() }, { sessionId: randomUUID() }, { runId: randomUUID() },
    { attemptId: randomUUID() }, { channelId: randomUUID() }, { path: "/fixture/unsafe.json" }, { data: "fixture_secret" }])
    assert.deepEqual(await rpc(readMethod, { ...scope, ...changed }), unavailable);
  const exportReceipt = { fileName: `attempt-${scope.attemptId}.json`, path, bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex") };
  assert.deepEqual(await rpc(exportMethod, scope), exportReceipt);
  assert.deepEqual(await rpc(exportMethod, scope), exportReceipt);
  await assert.rejects(rpc(exportMethod, { ...scope, destinationPath: "/fixture/unsafe.json" }), /Conversation diagnostic unavailable/);
  assert.deepEqual(fs.readdirSync(directory), [exportReceipt.fileName]);
  const after = fs.statSync(path);
  assert.deepEqual([after.ino, after.mtimeMs, fs.readFileSync(path)], [before.ino, before.mtimeMs, bytes]);

  await initialize(false);
  assert.deepEqual(await rpc(readMethod, scope), unavailable);
  assert.deepEqual(await rpc(exportMethod, scope), exportReceipt);
  await assert.rejects(rpc(exportMethod, { ...scope, runId: randomUUID() }), /Conversation diagnostic unavailable/);
  await initialize();
  assert.deepEqual(await rpc(readMethod, scope), reply);
});

test("expired, copied, linked, corrupt and permission-mismatched records stay unavailable and untouched", posix, async t => {
  const { client, scope, seed, select, directory } = await fixture(t);
  const rpc = client.request.bind(client);
  await select();
  const expired = seed(scope, { startedAt: Date.now() - CONVERSATION_DIAGNOSTICS_TTL_MS });
  assert.deepEqual(await rpc(readMethod, scope), unavailable);
  assert.equal(fs.existsSync(expired), true);
  const current = { ...scope, attemptId: randomUUID() }, path = seed(current), bytes = fs.readFileSync(path);
  const parked = path + ".fixture";
  fs.renameSync(path, parked);
  fs.copyFileSync(parked, path);
  assert.deepEqual(await rpc(readMethod, current), unavailable);
  fs.unlinkSync(path);
  fs.symlinkSync(parked, path);
  assert.deepEqual(await rpc(readMethod, current), unavailable);
  assert.equal(fs.lstatSync(path).isSymbolicLink(), true);
  fs.unlinkSync(path);
  fs.linkSync(parked, path);
  assert.deepEqual(await rpc(readMethod, current), unavailable);
  assert.equal(fs.statSync(path).nlink, 2);
  fs.unlinkSync(path);
  fs.renameSync(parked, path);
  assert.equal((await rpc(readMethod, current)).state, "available");

  fs.chmodSync(directory, 0o755);
  assert.deepEqual(await rpc(readMethod, current), unavailable);
  assert.equal(fs.statSync(directory).mode & 0o777, 0o755);
  fs.chmodSync(directory, 0o700);
  const poisoned = bytes.toString().replace('"model":null', '"model":"fixture_corrupt_canary"');
  fs.writeFileSync(path, poisoned);
  assert.deepEqual(await rpc(readMethod, current), unavailable);
  await assert.rejects(rpc(exportMethod, current), /Conversation diagnostic unavailable/);
  assert.equal(fs.readFileSync(path, "utf8"), poisoned);
});

test("channel diagnostics require the selected room and its current member", posix, async t => {
  const { client, scope, seed, select, created } = await fixture(t);
  const rpc = client.request.bind(client);
  await select();
  const workspace = { workspaceId: scope.workspaceId, expectedGeneration: scope.expectedGeneration };
  await rpc("workspace.agents.createBatch", { ...workspace, runId: randomUUID(), expectedCatalogRevision: created.agentRevision,
    rows: ["first", "second"].map(username => ({ draftKey: username, username, profile: { displayName: username },
      instructions: "Synthetic", runtimeId: "pi", permissionTier: "controlled" })) });
  const roster = await rpc("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: null });
  const memberIds = roster.agents.filter(agent => agent.kind === "colleague").map(agent => agent.agentId);
  assert.equal(memberIds.length, 2);
  const [agentId, other] = memberIds, channelId = randomUUID();
  const channel = { ...workspace, channelId, name: "Synthetic room", memberIds };
  await rpc("workspace.channels.create", { ...channel, expectedRevision: 0 });
  const target = { ...scope, agentId, channelId, sessionId: channelSessionId(channelId, agentId) };
  seed(target, { running: true });
  assert.deepEqual(await rpc(readMethod, target), unavailable);
  await rpc("workspace.channels.select", { ...workspace, channelId });
  const result = await rpc(readMethod, target);
  assert.equal(result.state, "available");
  assert.equal(result.record.stages.state, "incomplete");
  assert.equal(result.record.channelId, channelId);
  const { channelId: _room, ...privateScope } = target;
  assert.deepEqual(await rpc(readMethod, privateScope), unavailable);
  await rpc("workspace.channels.update", { ...channel, memberIds: [other], expectedRevision: 1 });
  assert.deepEqual(await rpc(readMethod, target), unavailable);
});

test("Dev Host does not negotiate the persistent reader", posix, async t => {
  const { client, scope, select, directory } = await fixture(t, { useWorkspace: false });
  await select();
  assert.deepEqual(await client.request(readMethod, scope), unavailable);
  assert.equal(fs.existsSync(directory), false);
});

test("a real running attempt and its settled record are read without extra model calls", posix, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let calls = 0;
  const { client, created, scope, select } = await fixture(t, { providerFactory(saved, binding) {
    return { id: saved.provider, model: binding.model, async turn() {
      calls++;
      entered.resolve();
      await release.promise;
      return { text: "fixture_reply_canary", stop: "end", toolUses: [], usage: { input: 2, output: 2 } };
    } };
  } });
  const rpc = client.request.bind(client);
  const workspace = { workspaceId: scope.workspaceId, expectedGeneration: scope.expectedGeneration };
  const agent = created.agents.find(value => value.agentId === scope.agentId);
  try {
    await select();
    await rpc("workspace.agents.setPermissionTier", { ...workspace, agentId: scope.agentId,
      permissionTier: "controlled", configRevision: agent.configRevision, agentEpoch: agent.agentEpoch });
    await rpc("workspace.connection.add", { ...workspace, expectedRevision: 0,
      input: { label: "Synthetic", provider: "openai", baseURL: "http://127.0.0.1:1/v1", apiKey: "fixture_key_canary", defaultModel: "fixture_model_canary" } });
    const started = await rpc("workspace.session.send", { ...workspace, agentId: scope.agentId, requestId: randomUUID(), message: 'Reply "fixture_reply_canary".' });
    const deadline = AbortSignal.timeout(5_000);
    await Promise.race([entered.promise, once(deadline, "abort").then(() => assert.fail("Synthetic provider did not enter"))]);
    const snapshot = async () => (await rpc("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: scope.agentId })).conversation;
    const stage = (await snapshot()).runtimeStages.find(value => value.runId === started.runId);
    const identity = { ...scope, runId: started.runId, attemptId: stage.attemptId };
    const live = await rpc(readMethod, identity);
    assert.equal(live.record.stages.state, "running");
    assert.equal(calls, 1);
    release.resolve();
    let settled;
    for (let index = 0; index < 80; index++) {
      settled = await rpc(readMethod, identity);
      if (settled.record?.stages.state === "completed") break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(settled.record.stages.state, "completed");
    assert.equal(calls, 1);
    assert.doesNotMatch(JSON.stringify([live, settled]), /fixture_(?:reply|key|model)_canary/);
  } finally { release.resolve(); }
});
