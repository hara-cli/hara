import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { startLocalWorkspaceServe } from "../dist/serve/local-workspace.js";
import { isConversationWorkV1, observeWorkQuery, observeWorkWrite, WORKSPACE_CHAT_WORK_CAPABILITY, WORKSPACE_CHAT_WORK_COMMANDS_CAPABILITY, WORKSPACE_CHAT_WORK_HIDDEN,
  WorkspaceChatWorkCollector } from "../dist/workspace/chat-work.js";
import { WorkspaceConversationStore } from "../dist/workspace/conversations.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { workspaceStateHome } from "../dist/workspace/resource-context.js";
import { captureWorkspaceProjectIdentity } from "../dist/workspace/run-binding.js";
import { readVerifiedRegularFileSnapshotSync } from "../dist/fs-read.js";
import { scriptedWorkspaceProvider } from "./fixtures/scripted-workspace-provider.mjs";

const secret = "fixture-opaque-connection-secret";
const assistant = (text = "The requested work is complete.") => ({ text, toolUses: [], stop: "end" });
const tool = (name, input) => ({ text: "", toolUses: [{ name, input, id: randomUUID() }], stop: "tool_use" });
const client = "desk", origin = { source: "ui", channel: "rpc", clientId: client };
const temporary = () => fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-chat-work-")));

async function fixture(t, script, { colleague = false } = {}) {
  const home = temporary(), root = join(home, "host"), providerRequests = [], traces = [];
  fs.mkdirSync(root, { mode: 0o700 });
  const vault = new MemoryCredentialVault();
  const options = { mode: "workspace", hostHome: root, discoveryHome: home, legacySourceHome: root, credentialVault: vault,
    onLiveTrace(_client, frame) { traces.push(JSON.stringify(frame)); return true; },
    providerFactory(saved, binding) {
      let turn = 0;
      return scriptedWorkspaceProvider({ id: saved.provider, model: binding.model, async turn(args) {
        providerRequests.push(JSON.stringify([args.system, args.history]));
        const step = script[turn++];
        return typeof step === "function" ? step(args) : step ?? assistant();
      } });
    } };
  let host = new LocalWorkspaceHost(root, options);
  t.after(async () => { await host.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const initial = host.createWorkspace("Work card fixture", host.list().revision);
  const { workspaceId, resourceGeneration } = initial;
  let agentId = initial.selectedAgentId;
  const context = () => host.context(workspaceId);
  const agents = context().resources.agents;
  if (colleague) agentId = agents.create({ username: "worker", profile: { displayName: "Worker" }, runtimeId: "pi" }, agents.list().revision).agentId;
  const agent = agents.get(agentId);
  agents.setPermissionTier(agentId, "controlled", agent.configRevision, agent.agentEpoch);
  const project = colleague ? context().homes.ensure(agentId).project.root : context().project;
  await host.configureConnection(workspaceId, { label: "Fixture", provider: "openai", baseURL: "http://127.0.0.1:9/v1", apiKey: secret, defaultModel: "fixture" }, 0);
  const select = () => {
    host.select(client, workspaceId, host.list().revision, true);
    host.selectAgent(client, workspaceId, agentId);
    host.setChatWorkCapability(client, true);
    host.setLiveTraceCapability(client, true);
  };
  select();
  const state = () => new WorkspaceConversationStore(context().storage, agentId);
  const send = async (message = "Please update the note and report what changed.") => {
    const accepted = await host.start(client, workspaceId, agentId, message, randomUUID(), false, undefined, undefined, origin);
    await host.wait(accepted.runId);
    const value = state().read();
    return { workspaceId, resourceGeneration, agentId, sessionId: value.sessionId, runId: accepted.runId,
      attemptId: value.attempt.attemptId, historyIndex: value.history.length - 1 };
  };
  return { home, root, project, agentId, agentEpoch: agent.agentEpoch, workspaceId, providerRequests, traces, state, send,
    get host() { return host; },
    archive: () => context().storage.run(() => join(workspaceStateHome(), ".hara", `conversation-work-${state().sessionId}.json`)),
    read: (scope, links = false) => host.conversationWork(client, scope, links),
    restart: async () => { await host.close(); host = new LocalWorkspaceHost(root, options); select(); } };
}

test("real Host saves only the private card, never leaks its before text, and can reopen or clear the reply", async t => {
  const sentinel = "PREWRITE_CARD_ONLY_99f1";
  const f = await fixture(t, [tool("workspace_write", { path: "notes.txt", content: "new line\n" }),
    tool("workspace_memory_search", { query: "release path" }), assistant("I updated notes. I also claim I modified /etc/x.")]);
  fs.writeFileSync(join(f.project, "notes.txt"), `old line ${sentinel}\n`);
  const scope = await f.send();
  const card = f.read(scope);
  assert.ok(card, JSON.stringify(f.host.snapshot(f.workspaceId, f.agentId).conversation.runtimeStages));
  assert.ok(isConversationWorkV1(card));
  assert.equal(card.tools[0].query, "release path");
  assert.equal(card.changeSet.outside, undefined);
  assert.equal(card.commands, undefined);
  assert.deepEqual(card.changeSet.files.map(({ rel, adds, dels, kind }) => [rel, adds, dels, kind]), [["notes.txt", 1, 1, "modify"]]);
  assert.equal(card.changeSet.copyable, true);
  assert.match(JSON.stringify(card), new RegExp(sentinel));
  if (process.platform !== "win32") assert.equal(fs.statSync(f.archive()).mode & 0o777, 0o600);
  assert.doesNotMatch(JSON.stringify(f.state().read().history), new RegExp(sentinel));
  assert.doesNotMatch(JSON.stringify(f.providerRequests), new RegExp(sentinel));
  assert.doesNotMatch(JSON.stringify(f.traces), new RegExp(sentinel));
  assert.doesNotMatch(JSON.stringify(f.host.snapshot(f.workspaceId, f.agentId)), new RegExp(sentinel));
  const { historyIndex, ...identity } = scope;
  if (f.host.supportsConversationDiagnostics()) {
    const archived = await f.host.conversationDiagnostic(client, { ...identity, channelId: null });
    assert.ok(archived);
    assert.doesNotMatch(JSON.stringify(archived.record), new RegExp(sentinel));
    assert.doesNotMatch(fs.readFileSync(archived.receipt.path, "utf8"), new RegExp(sentinel));
  }
  assert.equal(f.read({ ...scope, historyIndex: historyIndex - 1 }), null);
  assert.equal(f.read({ ...scope, resourceGeneration: randomUUID() }), null);
  assert.equal(f.read({ ...scope, runId: randomUUID() }), null);
  await f.restart();
  assert.deepEqual(f.read(scope), card);
  await f.send("Please check the updated note again.");
  assert.doesNotMatch(JSON.stringify(f.providerRequests), new RegExp(sentinel));
  const saved = f.state().read();
  f.state().saveIfChanged(saved.revision, { ...saved, history: [] });
  assert.equal(f.read(scope), null);
  assert.equal(fs.existsSync(f.archive()), false);
});

test("a real write containing a PEM or known credential keeps the entire file out of the hunk", async t => {
  const f = await fixture(t, [tool("workspace_write", { path: "notes.txt", content: "new line\n" }), assistant()]);
  const old = `old line\n-----BEGIN PRIVATE KEY-----\nSYNTHETIC_PUBLIC_FIXTURE_TEXT\n-----END PRIVATE KEY-----\n${secret}\n`;
  fs.writeFileSync(join(f.project, "notes.txt"), old);
  const scope = await f.send();
  const card = f.read(scope);
  assert.equal(card.changeSet.files[0].omitted, "secret");
  assert.equal(card.changeSet.files[0].hunks, undefined);
  assert.equal(card.changeSet.copyable, false);
  assert.doesNotMatch(fs.readFileSync(f.archive(), "utf8"), /PRIVATE KEY|PUBLIC_FIXTURE_TEXT|fixture-opaque/);
});

test("a concurrent write changing the first verified after state removes the ChangeSet", async t => {
  const location = "notes.txt";
  const f = await fixture(t, [tool("workspace_write", { path: location, content: "first verified state\n" }),
    () => { fs.writeFileSync(join(f.project, location), "external state\n"); return tool("workspace_write", { path: location, content: "second verified state\n" }); },
    tool("workspace_memory_search", { query: "notes" }), assistant()]);
  const scope = await f.send();
  assert.equal(f.read(scope).changeSet, undefined);
  assert.doesNotMatch(fs.readFileSync(f.archive(), "utf8"), /first verified state|second verified state|external state/);
});

test("the Core marker is minted only after real masking, and path-like queries are omitted", async () => {
  const capture = new WorkspaceChatWorkCollector({ root: "/unused", dev: 0, ino: 0 }, secret);
  const inputs = ["\u2063HIDDEN\u2063", "\u2063HID", "\u202e\u2063HIDDEN\u2063\u202c", secret,
    "\x1b]8;;https://example.invalid/private\x1b\\shown\x1b]8;;\x1b\\", "/etc/private", "%2fetc%2fprivate", "한".repeat(100)];
  for (const [index, input] of inputs.entries()) {
    const span = capture.span("workspace_memory_search");
    await span.run(async () => observeWorkQuery(input));
    span.end(index + 1);
  }
  assert.deepEqual(capture.finish().tools, [{ endSeq: 1, query: "HIDDEN" }, { endSeq: 2, query: "HID" },
    { endSeq: 3, query: "HIDDEN" }, { endSeq: 4, query: WORKSPACE_CHAT_WORK_HIDDEN }, { endSeq: 5, query: "shown" },
    { endSeq: 8, query: "한".repeat(80) }]);
});

test("ChangeSet counts only eligible files, bounds hunks, and withholds identifiable external paths", async t => {
  const project = temporary();
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const capture = new WorkspaceChatWorkCollector(captureWorkspaceProjectIdentity(project), secret);
  const span = capture.span("workspace_write");
  const write = (rel, text) => {
    const path = join(project, rel);
    fs.writeFileSync(path, text);
    observeWorkWrite(path, null, readVerifiedRegularFileSnapshotSync(path, 128 * 1024, { protectSensitive: false }));
  };
  await span.run(async () => {
    write("large.txt", "extra line\n".repeat(401));
    write("escaped.txt", 'const reference = "\\u002fetc/fixture";\n');
    write(".env", "synthetic credential path");
    for (let i = 0; i < 50; i++) write(`part-${i}.txt`, "one line\n");
  });
  const { changeSet } = capture.finish();
  assert.equal(changeSet.files.length, 50);
  assert.equal(changeSet.moreFiles, 2);
  assert.equal(changeSet.files[0].adds, 401);
  assert.equal(changeSet.files[0].hunks, undefined);
  assert.equal(changeSet.files[0].omitted, "large");
  assert.equal(changeSet.files[1].omitted, "outside");
  assert.equal(changeSet.outside, undefined, "a string in a file does not assert a Host write outside the root");
  assert.equal(changeSet.copyable, false);
  assert.doesNotMatch(JSON.stringify(changeSet), /\.env|fixture|extra line/);
});

test("real kept grants bind ref to the selected view, exact root, and read inode across P2 confirmation", { skip: process.platform !== "darwin" }, async t => {
  let id;
  const f = await fixture(t, [() => tool("workspace_read", { grantId: id, path: "note.md" }), assistant()], { colleague: true });
  const folder = join(f.home, "approved"), another = join(f.home, "same-name");
  for (const directory of [folder, another]) {
    fs.mkdirSync(directory, { mode: 0o700 });
    fs.writeFileSync(join(directory, "note.md"), "Synthetic safe file");
  }
  const register = (path, expectedRevision) => f.host.folderGrants(client, f.workspaceId, f.agentId, f.agentEpoch, { kind: "register", path, expectedRevision });
  const first = register(folder, 1);
  id = first.grants[0].id;
  const second = register(another, first.revision);
  const scope = await f.send("Read the approved fixture note.");
  const { endSeq, ref } = f.read(scope, true).tools[0];
  assert.deepEqual(ref, { root: id, rel: "note.md" });
  assert.equal(f.read(scope, false), null);
  assert.equal(f.host.chatWorkReference("different-client", scope.attemptId, endSeq), null);
  assert.equal(f.read(scope, true).tools[0].ref.root, id);
  const reference = f.host.chatWorkReference(client, scope.attemptId, endSeq);
  const prepared = f.host.prepareNativeFileLink(client, reference);
  const path = join(folder, "note.md"), info = fs.lstatSync(path, { bigint: true });
  const observed = { actualPath: path, volumeId: prepared.volumeId, rootDevice: prepared.rootDevice, rootInode: prepared.rootInode, leafDevice: String(info.dev),
    leafInode: String(info.ino), size: Number(info.size), modifiedNs: String(info.mtimeNs), changedNs: String(info.ctimeNs), directoryChainSha256: "1".repeat(64) };
  assert.equal(prepared.root, folder);
  const link = f.host.registerNativeFileLink(client, reference, observed);
  const ticket = f.host.issueNativeFileLink(client, link);
  assert.deepEqual(f.host.openNativeFileLink(client, ticket).expected, observed);
  f.host.confirmNativeFileLink(client, ticket, observed);
  assert.throws(() => f.host.openNativeFileLink(client, ticket), /unavailable/);
  const other = f.host.snapshot(f.workspaceId).agents.find(row => row.agentId !== f.agentId).agentId;
  f.host.selectAgent(client, f.workspaceId, other);
  assert.equal(f.read(scope, true), null);
  assert.equal(f.host.chatWorkReference(client, scope.attemptId, endSeq), null);
  f.host.selectAgent(client, f.workspaceId, f.agentId);
  assert.equal(f.host.chatWorkReference(client, scope.attemptId, endSeq), null, "old view epoch must not be reused");
  assert.ok(f.read(scope, true));
  const room = randomUUID();
  const roster = f.host.context(f.workspaceId).resources.agents;
  const peer = roster.create({ username: "peer", profile: { displayName: "Peer" }, runtimeId: "pi" }, roster.list().revision);
  f.host.createChannel(client, f.workspaceId, room, "Fixture room", [f.agentId, peer.agentId], 0);
  f.host.selectChannel(client, f.workspaceId, room);
  assert.equal(f.read(scope, true), null);
  assert.equal(f.host.chatWorkReference(client, scope.attemptId, endSeq), null);
  f.host.selectAgent(client, f.workspaceId, f.agentId);
  assert.ok(f.read(scope, true));
  const workReference = f.host.chatWorkReference(client, scope.attemptId, endSeq);
  fs.renameSync(path, path + ".parked");
  fs.writeFileSync(path, "Replacement sharing only the name");
  assert.throws(() => f.host.prepareNativeFileLink(client, workReference), /unavailable/);
  assert.equal(f.read(scope, true), null);
  fs.unlinkSync(path);
  fs.renameSync(path + ".parked", path);
  const revoked = f.host.folderGrants(client, f.workspaceId, f.agentId, f.agentEpoch, { kind: "remove", grantId: id, expectedRevision: second.revision });
  const restored = register(folder, revoked.revision).grants.find(row => row.path === folder);
  assert.notEqual(restored.id, id);
  assert.equal(f.read(scope, true), null);
  assert.equal(f.host.chatWorkReference(client, scope.attemptId, endSeq), null);
  assert.doesNotMatch(fs.readFileSync(f.archive(), "utf8"), new RegExp(id));
});

for (const interruptCleanup of [false, true]) {
  test(`kept grant revocation ${interruptCleanup ? "hides stale copies and the next save prunes them" : "erases saved content before returning"}`,
    { skip: process.platform !== "darwin" }, async t => {
      const sentinel = "REVOKED_CARD_HUNK_64e1";
      const steps = [], f = await fixture(t, steps, { colleague: true });
      const folder = join(f.home, "approved");
      fs.mkdirSync(folder, { mode: 0o700 });
      fs.writeFileSync(join(folder, "source.txt"), "This fixture stands in for approved source material.");
      fs.writeFileSync(join(f.project, "notes.txt"), `working copy ${sentinel}\n`);
      const changeGrant = change => f.host.folderGrants(client, f.workspaceId, f.agentId, f.agentEpoch, change);
      const first = changeGrant({ kind: "register", path: folder, expectedRevision: 1 });
      const id = first.grants[0].id;
      steps.push(tool("workspace_read", { grantId: id, path: "source.txt" }),
        tool("workspace_write", { path: "notes.txt", content: "revised note\n" }),
        tool("workspace_memory_search", { query: "revision" }), assistant());
      const scope = await f.send();
      assert.match(JSON.stringify(f.read(scope, true)?.changeSet), new RegExp(sentinel));
      assert.match(fs.readFileSync(f.archive(), "utf8"), new RegExp(sentinel));
      const prune = WorkspaceConversationStore.prototype.pruneRevokedChatWork;
      if (interruptCleanup) WorkspaceConversationStore.prototype.pruneRevokedChatWork = () => { throw new Error("Synthetic archive CAS failure"); };
      try {
        const removed = changeGrant({ kind: "remove", grantId: id, expectedRevision: first.revision });
        assert.equal(removed.grants.length, 0);
        assert.equal(f.read(scope, true)?.changeSet, undefined);
        assert.ok(f.read(scope, true)?.tools.some(row => row.query === "revision"));
        assert.ok(!f.read(scope, true)?.tools.some(row => row.ref));
        assert.equal(fs.readFileSync(f.archive(), "utf8").includes(sentinel), interruptCleanup);
        const regranted = changeGrant({ kind: "register", path: folder, expectedRevision: removed.revision });
        assert.notEqual(regranted.grants[0].id, id);
        assert.equal(f.read(scope, true)?.changeSet, undefined);
      } finally { WorkspaceConversationStore.prototype.pruneRevokedChatWork = prune; }
      if (interruptCleanup) {
        steps.splice(0, steps.length, tool("workspace_memory_search", { query: "after revocation" }), assistant());
        const later = await f.send("Please check the remembered note.");
        assert.ok(f.read(later)?.tools.some(row => row.query === "after revocation"));
      }
      assert.doesNotMatch(fs.readFileSync(f.archive(), "utf8"), new RegExp(`${sentinel}|${id}`));
      await f.restart();
      assert.equal(f.read(scope, true)?.changeSet, undefined);
    });
}

test("a run suspended after its write cannot publish its hunk after a kept grant is revoked", { skip: process.platform !== "darwin" }, async t => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const f = await fixture(t, [tool("workspace_write", { path: "notes.txt", content: "after edit\n" }), async () => {
    entered.resolve();
    await resume.promise;
    return assistant();
  }], { colleague: true });
  const folder = join(f.home, "approved");
  fs.mkdirSync(folder, { mode: 0o700 });
  fs.writeFileSync(join(f.project, "notes.txt"), "INFLIGHT_CARD_HUNK_3578\n");
  const changeGrant = change => f.host.folderGrants(client, f.workspaceId, f.agentId, f.agentEpoch, change);
  const first = changeGrant({ kind: "register", path: folder, expectedRevision: 1 });
  const pending = f.send();
  try {
    await Promise.race([entered.promise, pending.then(() => { throw new Error("Fixture must pause after the write"); })]);
    changeGrant({ kind: "remove", grantId: first.grants[0].id, expectedRevision: first.revision });
  } finally { resume.resolve(); }
  const scope = await pending;
  assert.equal(f.read(scope), null);
  assert.equal(fs.existsSync(f.archive()), false);
  assert.equal(fs.readFileSync(join(f.project, "notes.txt"), "utf8"), "after edit\n");
});

test("a one-run folder read never persists work-card copies beyond the task grant", { skip: process.platform !== "darwin" }, async t => {
  let folder;
  const f = await fixture(t, [() => tool("workspace_folder_request", { path: folder }), args => {
    const result = args.history.findLast(row => row.role === "tool").results.find(row => row.name === "workspace_folder_request");
    const decision = JSON.parse(result.content);
    assert.equal(decision.state, "granted");
    return tool("workspace_read", { grantId: decision.grantId, path: "source.txt" });
  }, tool("workspace_write", { path: "notes.txt", content: "new note\n" }), assistant()], { colleague: true });
  folder = join(f.home, "approved");
  fs.mkdirSync(folder, { mode: 0o700 });
  fs.writeFileSync(join(folder, "source.txt"), "Safe task-only source");
  fs.writeFileSync(join(f.project, "notes.txt"), "TASK_GRANT_CARD_HUNK_f583\n");
  f.host.setFolderAccessCapability(client, true);
  const pending = f.send(`Read the folder "${folder}" and update notes.txt.`);
  let requested;
  const deadline = Date.now() + 15_000;
  while (!requested && Date.now() < deadline) {
    requested = f.host.snapshot(f.workspaceId, f.agentId, client).conversation.folderAccessRequest;
    if (!requested) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(requested);
  f.host.respondFolderAccess(client, f.workspaceId, f.agentId, f.state().read().attempt.runId, requested.id, "allow_task");
  const scope = await pending;
  assert.equal(fs.readFileSync(join(f.project, "notes.txt"), "utf8"), "new note\n");
  assert.equal(f.read(scope), null);
  assert.equal(fs.existsSync(f.archive()), false);
});

test("closed DTO parses only bounded commands with exact terminal fields and boolean show", () => {
  const draft = { version: 1, attemptId: randomUUID(), tools: [],
    commands: [{ startSeq: 4, cmd: "npm test", dir: ".", end: "exit", exit: 0, show: true, copyable: true }] };
  assert.ok(isConversationWorkV1(draft));
  for (const part of [{ version: 2 }, { tools: [{ endSeq: 2, ref: { root: randomUUID(), rel: "../notes" } }] }, { data: "unreviewed" }])
    assert.equal(isConversationWorkV1({ ...draft, ...part }), false);
  for (const command of [{ show: false }, { cmd: "好".repeat(201) }, { end: "killed" }, { dir: "/tmp" }, { exit: 0x80000000 },
    { cmd: WORKSPACE_CHAT_WORK_HIDDEN }, { cmd: "ls…" }, { tail: ["normal output"] }, { tail: [], omitted: 0 }, { omitted: 0 }])
    assert.equal(isConversationWorkV1({ ...draft, commands: [{ ...draft.commands[0], ...command }] }), false);
});

for (const local of [false, true]) {
  test(`${local ? "Workspace" : "Lab"} handshake keeps chat work local and opt-in, and rejects channel or path input`, async t => {
    const root = temporary();
    const handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0 }, { root, version: "fixture",
      ...(local ? { mode: "workspace", hostHome: root, credentialVault: new MemoryCredentialVault() } : {}) });
    const socket = new WebSocket(`ws://127.0.0.1:${handle.port}`);
    t.after(async () => { socket.terminate(); await handle.close(); fs.rmSync(root, { recursive: true, force: true }); });
    await once(socket, "open");
    let id = 0;
    const rpc = async (method, params) => {
      const next = ++id;
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: next, method, params }));
      for (;;) {
        const [raw] = await once(socket, "message", { signal: AbortSignal.timeout(5000) });
        const row = JSON.parse(raw);
        if (row.id === next) return row;
      }
    };
    const initial = await rpc("initialize", { token: handle.token });
    assert.ok(!initial.result.capabilities.includes(WORKSPACE_CHAT_WORK_CAPABILITY));
    const init = await rpc("initialize", { token: handle.token, clientCapabilities: [WORKSPACE_CHAT_WORK_CAPABILITY] });
    assert.equal(init.result.capabilities.includes(WORKSPACE_CHAT_WORK_CAPABILITY), local);
    assert.ok(!init.result.capabilities.includes(WORKSPACE_CHAT_WORK_COMMANDS_CAPABILITY));
    const commandsOnly = await rpc("initialize", { token: handle.token, clientCapabilities: [WORKSPACE_CHAT_WORK_COMMANDS_CAPABILITY] });
    assert.ok(!commandsOnly.result.capabilities.includes(WORKSPACE_CHAT_WORK_COMMANDS_CAPABILITY));
    const both = await rpc("initialize", { token: handle.token, clientCapabilities: [WORKSPACE_CHAT_WORK_CAPABILITY, WORKSPACE_CHAT_WORK_COMMANDS_CAPABILITY] });
    assert.equal(both.result.capabilities.includes(WORKSPACE_CHAT_WORK_COMMANDS_CAPABILITY), local);
    assert.equal((await rpc("workspace.chat-work.read", { historyIndex: 0, channelId: randomUUID() })).result, null);
    assert.equal((await rpc("workspace.chat-work.reference", { attemptId: randomUUID(), kind: "tool", index: 1, path: "/etc/x" })).result, null);
  });
}
