import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WebSocket } from "ws";
import { startLocalWorkspaceServe } from "../dist/serve/local-workspace.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";

const capability = "workspace.file-links.v1";
const referencesMethod = "workspace.file-links.references";
const onMac = { skip: process.platform !== "darwin", timeout: 40_000 };
const bodyCanary = "synthetic line only the native reader can see";
const fileBody = `Header\n${bodyCanary}\nFooter\n`;
const absent = { status: 404, body: null };
const empty = { references: [] };
const externalParent = process.env.HARA_TEST_EXTERNAL_APFS_FIXTURE_PARENT;
const runNative = promisify(execFile);
let compileDir, probe;

before(() => {
  if (process.platform !== "darwin") return;
  compileDir = fs.mkdtempSync(join(tmpdir(), "hara-file-link-fd-fixture-"));
  probe = join(compileDir, "probe");
  execFileSync("/usr/bin/xcrun", ["clang", "-Wall", "-Wextra", "-Werror", "-g0",
    fileURLToPath(new URL("fixtures/workspace-file-link-fd.c", import.meta.url)), "-o", probe], { timeout: 15_000 });
});
after(() => { if (compileDir) fs.rmSync(compileDir, { recursive: true, force: true }); });

async function nativeObservation(mode, target, preflight) {
  if (mode === "read") assert.deepEqual(preflight?.observed, target.expected);
  const { stdout } = await runNative(probe, [mode, preflight?.header ?? "-", target.root, ...target.components], {
    encoding: "buffer", timeout: 5_000, maxBuffer: 1024 * 1024 + 8192,
  });
  const headerEnd = stdout.indexOf("\n\n");
  assert.ok(headerEnd > 0);
  const [actualPath, volumeId, rootDevice, rootInode, leafDevice, leafInode, size, modifiedNs, changedNs, ...chain] =
    stdout.subarray(0, headerEnd).toString("utf8").split("\n");
  const directoryChainSha256 = createHash("sha256").update(chain.join("\n") + "\n").digest("hex");
  return { observed: { actualPath, volumeId, rootDevice, rootInode, leafDevice, leafInode, size: Number(size), modifiedNs, changedNs,
    directoryChainSha256 }, header: stdout.subarray(0, headerEnd + 1).toString("utf8"), bytes: stdout.subarray(headerEnd + 2) };
}

async function socketFor(handle, sockets) {
  const socket = new WebSocket(`ws://127.0.0.1:${handle.port}`);
  sockets.add(socket);
  socket.on("error", () => {});
  await once(socket, "open", { signal: AbortSignal.timeout(5_000) });
  const pending = new Map();
  let serial = 0;
  socket.on("message", raw => {
    const row = JSON.parse(raw.toString());
    pending.get(row.id)?.(row);
  });
  return {
    async close() {
      if (socket.readyState === WebSocket.CLOSED) return;
      const closed = once(socket, "close", { signal: AbortSignal.timeout(5_000) });
      socket.close();
      await closed;
    },
    rpc(method, params = {}) {
      const id = ++serial;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Fixture RPC timed out: ${method}`)); }, 5_000);
        pending.set(id, row => {
          clearTimeout(timer);
          pending.delete(id);
          if (row.error) reject(new Error(row.error.message)); else resolve(row.result);
        });
        socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
    },
  };
}

async function fixture(t, mountedParent) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-file-link-integration-")));
  const root = join(directory, "core"), account = join(directory, "account");
  let grantParent = account;
  if (mountedParent) {
    const parent = fs.realpathSync.native(mountedParent);
    assert.match(parent, /^\/Volumes\/[^/]+\/.+/u);
    grantParent = fs.realpathSync.native(fs.mkdtempSync(join(parent, "hara-p2-mounted-test-")));
    t.after(() => fs.rmSync(grantParent, { recursive: true, force: true }));
  }
  const folder = join(grantParent, "approved"), notes = join(folder, "notes");
  for (const path of [root, account, folder, notes]) fs.mkdirSync(path, { mode: 0o700 });
  const leaf = join(notes, "readme.md"), missing = join(notes, "absent.md"), outside = join(account, "private.md");
  fs.writeFileSync(leaf, fileBody, { mode: 0o600 });
  fs.writeFileSync(outside, "synthetic ungranted file", { mode: 0o600 });
  const replyText = `See \`${leaf}:2\` and \`${missing}:2\` or \`${outside}:2\`.`;
  const sockets = new Set();
  let frame, handle, modelCalls = 0;
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await handle?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0 }, {
    root, version: "fixture", mode: "workspace", hostHome: account, discoveryHome: account, credentialVault: new MemoryCredentialVault(),
    fileLinksNativePipe: { write(bytes) { frame = JSON.parse(bytes.toString("ascii")); return true; }, close() {} },
    providerFactory(saved, binding) {
      return { id: saved.provider, model: binding.model, async turn() {
        modelCalls++;
        return { text: replyText, stop: "end", toolUses: [], usage: { input: 2, output: 2 } };
      } };
    },
  });
  const { credential, instanceId } = frame;
  const nativeAuth = { Authorization: `HaraFileLink ${credential}`, "X-Hara-File-Link-Instance": instanceId };
  const native = async (action, body, overrides = {}) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/workspace-file-links/native-v1/${action}`, {
      method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...nativeAuth, ...overrides },
      signal: AbortSignal.timeout(5_000),
    });
    const text = await response.text();
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.ok(!text.includes(credential) && !text.includes(bodyCanary), "native HTTP returns no credential or file content");
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const nativeOK = async (action, body) => {
    const result = await native(action, body);
    assert.equal(result.status, 200, action);
    return result.body;
  };
  const bind = async () => (await nativeOK("bind", {})).bindingId;
  const makeClient = async () => socketFor(handle, sockets);
  const token = handle.token;
  const connectNative = async () => {
    const bindingId = await bind(), socket = await makeClient();
    const init = await socket.rpc("initialize", { token, clientCapabilities: [capability], fileLinkBindingId: bindingId });
    assert.ok(init.capabilities.includes(capability));
    assert.ok(!JSON.stringify(init).includes(credential));
    return { ...socket, bindingId, init };
  };
  const { rpc, close, bindingId, init } = await connectNative();
  const created = await rpc("workspace.create", { label: "Fixture", expectedRevision: init.workspace.revision });
  const workspace = { workspaceId: created.workspaceId, expectedGeneration: created.resourceGeneration };
  const select = async request => request("workspace.select", { workspaceId: workspace.workspaceId, expectedRevision: (await request("workspace.list")).revision });
  await select(rpc);
  await rpc("workspace.agents.createBatch", { ...workspace, runId: randomUUID(), expectedCatalogRevision: created.agentRevision,
    rows: [{ draftKey: "reader", username: "reader", profile: { displayName: "Reader" }, instructions: "Synthetic",
      runtimeId: "pi", permissionTier: "controlled" }] });
  const read = agentId => rpc("workspace.snapshot", { workspaceId: workspace.workspaceId, agentId });
  const agent = (await read(null)).agents.find(agent => agent.kind === "colleague");
  const selection = { ...workspace, agentId: agent.agentId };
  const grantScope = { ...selection, agentEpoch: agent.agentEpoch };
  await rpc("workspace.connection.add", { ...workspace, expectedRevision: 0,
    input: { label: "Synthetic", provider: "openai", baseURL: "http://127.0.0.1:1/v1", apiKey: "fixture_key", defaultModel: "fixture_model" } });
  await rpc("workspace.agent.select", selection);
  const grant = expectedRevision => rpc("workspace.folder-grants.register", { ...grantScope, expectedRevision, confirmed: true, path: folder });
  const revoke = value => rpc("workspace.folder-grants.remove", { ...grantScope, expectedRevision: value.revision, confirmed: true, grantId: value.grants[0].id });
  const firstGrant = await grant(1);
  await rpc("workspace.session.send", { ...selection, requestId: randomUUID(), message: "Report the fixed fixture paths." });
  let snapshot, index;
  for (let remaining = 100; remaining > 0; remaining--) {
    snapshot = (await read(agent.agentId)).conversation;
    index = snapshot.history.findIndex(row => row.role === "assistant" && row.text === replyText);
    if (index >= 0 && !["running", "draining"].includes(snapshot.state)) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(index >= 0, "fixture produced a saved assistant reply");
  assert.ok(!["running", "draining"].includes(snapshot.state), "fixture settled the saved reply");
  assert.equal(modelCalls, 1);
  const source = snapshot.history[index].fileLinkSource;
  assert.deepEqual(source, { historyIndex: index, digest: createHash("sha256").update(JSON.stringify(replyText)).digest("hex") });
  const refRequest = { ...selection, sessionId: snapshot.sessionId, source };
  const refs = async () => (await rpc(referencesMethod, refRequest)).references;
  const op = (name, id, extra = {}) => native(name, { bindingId, id, ...extra });
  const ok = (name, id, extra = {}) => nativeOK(name, { bindingId, id, ...extra });
  const prepare = async () => {
    const [{ referenceId }] = await refs();
    const target = await ok("prepare", referenceId);
    const { observed, header, bytes } = await nativeObservation("inspect", target);
    assert.equal(bytes.length, 0, "metadata lookup did not return file bytes");
    return { referenceId, target, observed, header };
  };
  const register = async prepared => (await ok("register", prepared.referenceId, { observed: prepared.observed })).linkId;
  const issue = async linkId => (await ok("issue", linkId)).ticketId;
  return { rpc, close, token, connectNative, makeClient, native, selection, select, refRequest, refs, op, ok, prepare, register, issue,
    grant, revoke, firstGrant, directory, folder, leaf, missing, replyText, bindingId, get modelCalls() { return modelCalls; } };
}

test("native metadata and confirmed read use a real APFS file, with only opaque references on WebSocket", onMac, async t => {
  const f = await fixture(t);
  const references = await f.refs();
  assert.deepEqual(await f.refs(), references);
  assert.equal(references.length, 3);
  assert.deepEqual(Object.keys(references[0]).sort(), ["end", "referenceId", "start"]);
  assert.ok(!JSON.stringify(references).includes(f.directory));
  assert.equal(f.replyText.slice(references[0].start, references[0].end), `${f.leaf}:2`);
  const ready = await f.prepare();
  assert.deepEqual([ready.target.root, ready.target.rootLabel, ...ready.target.components, ready.target.line], [f.folder, "approved", "notes", "readme.md", 2]);
  assert.equal(ready.observed.volumeId, ready.target.volumeId);
  assert.equal(ready.observed.rootInode, ready.target.rootInode);

  const link = await f.register(ready);
  assert.deepEqual(await f.op("register", ready.referenceId, { observed: ready.observed }), absent);
  const ticket = await f.issue(link);
  assert.deepEqual(await f.op("issue", link), absent);
  assert.deepEqual(await f.op("confirm", ticket, { observed: ready.observed }), absent);
  const opened = await f.ok("open", ticket);
  assert.deepEqual(opened.expected, ready.observed);
  assert.deepEqual(await f.op("open", ticket), absent);
  const actual = await nativeObservation("read", opened, ready);
  assert.equal(actual.observed.actualPath, f.leaf);
  await f.ok("confirm", ticket, { observed: actual.observed });
  assert.equal(new TextDecoder("utf-8", { fatal: true }).decode(actual.bytes).split("\n")[opened.line - 1], bodyCanary);
  assert.deepEqual(await f.op("confirm", ticket, { observed: actual.observed }), absent);
  assert.equal(f.modelCalls, 1);

  const missing = await f.ok("prepare", references[1].referenceId);
  await assert.rejects(nativeObservation("inspect", missing), { code: 65 });
  await f.ok("discard", references[1].referenceId);
  assert.deepEqual(await f.op("issue", references[1].referenceId), absent);
  assert.deepEqual(await f.op("prepare", references[2].referenceId), absent);
});

test("the native authorities are scoped to the bound WebSocket and accept no caller-selected views or paths", onMac, async t => {
  const f = await fixture(t);
  const [{ referenceId }] = await f.refs();
  const other = await f.connectNative();
  await f.select(other.rpc);
  await other.rpc("workspace.agent.select", f.selection);
  assert.deepEqual(await f.native("prepare", { bindingId: other.bindingId, id: referenceId }), absent);
  assert.deepEqual(await f.op("prepare", referenceId, { viewEpoch: 2 }), absent);
  assert.deepEqual(await f.op("prepare", referenceId, { path: f.leaf }), absent);
  assert.deepEqual(await f.native("prepare", { bindingId: f.bindingId, id: referenceId }, { Authorization: `Bearer ${f.token}` }), absent);
  assert.deepEqual(await f.native("prepare", { bindingId: f.bindingId, id: referenceId }, { Origin: "tauri://localhost" }), absent);
  await assert.rejects(f.rpc("workspace.file-links.register", { bindingId: f.bindingId, id: referenceId }), /Workspace/);
  const legacy = await f.makeClient();
  const hello = await legacy.rpc("initialize", { token: f.token, clientCapabilities: [capability], fileLinkBindingId: f.bindingId });
  assert.ok(!hello.capabilities.includes(capability));
  await f.select(legacy.rpc);
  await legacy.rpc("workspace.agent.select", f.selection);
  assert.deepEqual(await legacy.rpc(referencesMethod, f.refRequest), empty);
  const legacyView = await legacy.rpc("workspace.snapshot", { workspaceId: f.selection.workspaceId, agentId: f.selection.agentId });
  assert.ok(legacyView.conversation.history.every(row => !Object.hasOwn(row, "fileLinkSource")));
  for (const patch of [{ sessionId: randomUUID() }, { expectedGeneration: randomUUID() }, { path: f.leaf },
    { source: { ...f.refRequest.source, digest: "0".repeat(64) } }, { source: { ...f.refRequest.source, historyIndex: 0 } }])
    assert.deepEqual(await f.rpc(referencesMethod, { ...f.refRequest, ...patch }), empty);
  const ready = await f.prepare();
  await f.rpc("workspace.agent.select", f.selection);
  assert.deepEqual(await f.op("register", ready.referenceId, { observed: ready.observed }), absent);
  const link = await f.register(await f.prepare());
  await f.close();
  assert.deepEqual(await f.op("issue", link), absent);
});

test("removing a grant at every handoff retires its capabilities even after granting the same folder again", onMac, async t => {
  const f = await fixture(t);
  let grant = f.firstGrant;
  let realReads = 0;
  for (const step of ["register", "issue", "open", "confirm"]) {
    const ready = await f.prepare();
    const { referenceId, observed } = ready;
    let id = referenceId;
    const input = step === "register" || step === "confirm" ? { observed } : {};
    if (step !== "register") id = await f.register({ referenceId, observed });
    if (step === "open" || step === "confirm") id = await f.issue(id);
    if (step === "confirm") {
      const target = await f.ok("open", id);
      const actual = await nativeObservation("read", target, ready);
      realReads++;
      assert.deepEqual(actual.observed, observed);
      input.observed = actual.observed;
    }
    const removed = await f.revoke(grant);
    assert.deepEqual(await f.op(step, id, input), absent, step);
    grant = await f.grant(removed.revision);
    assert.deepEqual(await f.op(step, id, input), absent, step);
  }
  assert.equal(realReads, 1);
  const ready = await f.prepare();
  const ticket = await f.issue(await f.register(ready));
  await f.ok("discard", ticket);
  assert.deepEqual(await f.op("open", ticket), absent);
  assert.equal(f.modelCalls, 1);
});

test("a replacement inode or a link cannot be approved using the old native observation", onMac, async t => {
  const f = await fixture(t);
  const ready = await f.prepare();
  const ticket = await f.issue(await f.register(ready));
  const opened = await f.ok("open", ticket);
  const parked = join(f.folder, "parked.md");
  fs.renameSync(f.leaf, parked);
  fs.writeFileSync(f.leaf, fileBody, { mode: 0o600 });
  await assert.rejects(nativeObservation("read", opened, ready), { code: 65 });
  const replacement = await nativeObservation("inspect", opened);
  assert.notEqual(replacement.observed.leafInode, opened.expected.leafInode);
  assert.deepEqual(await f.op("confirm", ticket, { observed: replacement.observed }), absent);
  assert.deepEqual(await f.op("confirm", ticket, { observed: ready.observed }), absent);

  fs.unlinkSync(f.leaf);
  fs.symlinkSync(parked, f.leaf);
  await assert.rejects(nativeObservation("read", opened, ready), { code: 65 });
  await assert.rejects(nativeObservation("inspect", opened), { code: 65 });
  fs.unlinkSync(f.leaf);
  fs.linkSync(parked, f.leaf);
  await assert.rejects(nativeObservation("inspect", opened), { code: 65 });
});

test("an authorized file on a different local APFS volume must retain that volume and its live grant", {
  ...onMac, skip: onMac.skip || !externalParent,
}, async t => {
  const f = await fixture(t, externalParent);
  const ready = await f.prepare();
  assert.notEqual(ready.observed.rootDevice, String(fs.lstatSync(f.directory, { bigint: true }).dev));
  assert.equal(ready.observed.volumeId, ready.target.volumeId);
  const ticket = await f.issue(await f.register(ready));
  const opened = await f.ok("open", ticket);
  const { observed } = await nativeObservation("read", opened, ready);
  await f.revoke(f.firstGrant);
  assert.deepEqual(await f.op("confirm", ticket, { observed }), absent);
});
