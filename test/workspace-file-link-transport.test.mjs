import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { registerHooks } from "node:module";
import { promisify } from "node:util";
import { scriptedWorkspaceProvider } from "./fixtures/scripted-workspace-provider.mjs";
import { WebSocket } from "ws";
import { VERSION as piSdkVersion } from "@earendil-works/pi-coding-agent";
import { HOST_PI_SDK_VERSION } from "../dist/agent-runtime/pi-session.js";
// Test-only injection into this isolated module graph. The shipped server has no override.
const g2FixtureEnabled=process.env.HARA_TEST_FILE_PREVIEW_G2_ENABLED==="1";
const g2Parent=process.env.HARA_TEST_FILE_PREVIEW_G2_PARENT==="1";
const contractURL=new URL("../dist/workspace/file-preview-contract.js",import.meta.url).href;
const hook=g2FixtureEnabled?registerHooks({load(url,context,nextLoad){
  const loaded=nextLoad(url,context);
  if(url!==contractURL)return loaded;
  const source=Buffer.from(loaded.source).toString("utf8");
  const needle="export const ADVERTISED_PREVIEW_FORMATS = Object.freeze([]);";
  assert.equal(source.split(needle).length,2);
  return {...loaded,source:source.replace(needle,'export const ADVERTISED_PREVIEW_FORMATS = Object.freeze(["md","csv"]);')};
}}):undefined;
const {startLocalWorkspaceServe}=await import("../dist/serve/local-workspace.js");
const {LocalWorkspaceHost}=await import("../dist/workspace/local-host.js");
hook?.deregister();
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
  assert.equal(
    piSdkVersion,
    HOST_PI_SDK_VERSION,
    `Pi SDK dependency version mismatch (依賴版本不符): installed @earendil-works/pi-coding-agent=${piSdkVersion}, required=${HOST_PI_SDK_VERSION}`,
  );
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

async function fixture(t, mountedParent, options={}) {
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
  if(options.aliases){
    const projects=join(account,".claude","projects");fs.mkdirSync(projects,{recursive:true,mode:0o700});
    for(let i=0;i<options.aliases;i++){const target=join(account,"alias-target-"+i);fs.mkdirSync(target,{mode:0o700});fs.symlinkSync(target,join(projects,"alias-"+i));}
  }
  const csv=join(notes,"table.csv");if(options.csv)fs.writeFileSync(csv,"col,value\nfoo,1\n",{mode:0o600});
  const replyText = `See \`${leaf}:2\` and \`${missing}:2\` or \`${outside}:2\`.`+(options.csv?` See \`${csv}:1\`.`:"");
  const sockets = new Set();
  let frame, handle, modelCalls = 0, workGrantId;
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await handle?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0 }, {
    root, version: "fixture", mode: "workspace", hostHome: account, discoveryHome: account, credentialVault: new MemoryCredentialVault(),
    fileLinksNativePipe: { write(bytes) { frame = JSON.parse(bytes.toString("ascii")); return true; }, close() {} },
    providerFactory(saved, binding) {
      const provider={ id: saved.provider, model: binding.model, async turn() {
        modelCalls++;
        if(options.work && modelCalls===1)return {text:"",stop:"tool_use",toolUses:[{name:"workspace_read",input:{grantId:workGrantId,path:"notes/readme.md"},id:randomUUID()}],usage:{input:2,output:2}};
        return { text: replyText, stop: "end", toolUses: [], usage: { input: 2, output: 2 } };
      } };
      return options.work?scriptedWorkspaceProvider(provider):provider;
    },
  });
  const { credential, instanceId } = frame;
  const nativeAuth = { Authorization: `HaraFileLink ${credential}`, "X-Hara-File-Link-Instance": instanceId };
  const native = async (action, body, overrides = {}, prefix="workspace-file-links", signal=AbortSignal.timeout(5_000)) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/${prefix}/native-v1/${action}`, {
      method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...nativeAuth, ...overrides },
      signal,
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
  const connectNative = async (preview=false) => {
    const bindingId = await bind(), socket = await makeClient();
    const hello=preview?await native("hello",{bindingId,protocol:"workspace.file-preview.native.v1",supportedFormats:["pdf","md","csv"]},{},"workspace-file-preview"):undefined;
    const init = await socket.rpc("initialize", { token, clientCapabilities: [capability,...(options.work?["workspace.chat-work.v1"]:[]),
      ...(preview?["workspace.file-preview.v1"]:[])], fileLinkBindingId: bindingId,...(preview?{filePreviewFormats:["md","csv"]}:{}) });
    assert.ok(init.capabilities.includes(capability));
    assert.ok(!JSON.stringify(init).includes(credential));
    return { ...socket, bindingId, init, hello };
  };
  const { rpc, close, bindingId, init, hello } = await connectNative(options.preview===true);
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
  const firstGrant = await grant(1);workGrantId=firstGrant.grants[0].id;
  const accepted=await rpc("workspace.session.send", { ...selection, requestId: randomUUID(), message: "Report the fixed fixture paths.", ...(options.work?{source:"ui"}:{}) });
  let snapshot, index;
  for (let remaining = 100; remaining > 0; remaining--) {
    snapshot = (await read(agent.agentId)).conversation;
    index = snapshot.history.findIndex(row => row.role === "assistant" && row.text === replyText);
    if (!["running", "draining"].includes(snapshot.state)) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const stageError = snapshot.runtimeStages?.at(-1)?.errorKind ?? null;
  const terminalSummary = `state=${snapshot.state}, taskState=${snapshot.taskState ?? "null"}, errorKind=${stageError}, blockReason=${snapshot.blockReason ?? "null"}, modelCalls=${modelCalls}`;
  assert.ok(index >= 0, `fixture produced a saved assistant reply (${terminalSummary})`);
  assert.ok(!["running", "draining"].includes(snapshot.state), `fixture settled the saved reply (${terminalSummary})`);
  assert.equal(modelCalls, options.work?2:1);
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
  return { rpc, close, token, connectNative, makeClient, native, selection, select, refRequest, refs, op, ok, prepare, register, issue, init, hello, handle,
    snapshot, workScope:options.work?{...selection,sessionId:snapshot.sessionId,runId:accepted.runId,attemptId:snapshot.runtimeStages.find(row=>row.runId===accepted.runId && row.state!=="running").attemptId,historyIndex:index}:undefined,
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

test("G2 compatibility golden: unavailable hello leaves P2 register/open and checked Work read unchanged",{...onMac,skip:process.platform!=="darwin"||g2FixtureEnabled},async t=>{
  const f=await fixture(t,undefined,{work:true});
  const old=await f.rpc(referencesMethod,f.refRequest),oldWork=await f.rpc("workspace.chat-work.read",f.workScope);
  assert.deepEqual(Object.keys(old),["references"]);assert.ok(oldWork?.tools.some(tool=>tool.ref));
  const modern=await f.connectNative(true);await f.select(modern.rpc);await modern.rpc("workspace.agent.select",f.selection);
  if(g2Parent)assert.deepEqual(modern.hello,absent);
  else assert.deepEqual(modern.hello,{status:200,body:{protocol:"workspace.file-preview.native.v1",formats:[],revision:0}});
  assert.ok(modern.init.capabilities.includes(capability));
  assert.ok(!modern.init.capabilities.includes("workspace.file-preview.v1"));assert.ok(!Object.hasOwn(modern.init,"filePreviewFormats"));
  const next=await modern.rpc(referencesMethod,f.refRequest),nextWork=await modern.rpc("workspace.chat-work.read",f.workScope);
  assert.deepEqual(Object.keys(next),["references"]);
  // Random per-client P2 UUIDs differ; strip only those nonces. Everything else is byte-equal.
  const normalized=record=>JSON.stringify({references:record.references.map(r=>({...r,referenceId:"<opaque>"}))});
  assert.equal(normalized(next),normalized(old));
  assert.equal(JSON.stringify(nextWork),JSON.stringify(oldWork));
  const ref=next.references[0].referenceId;
  const call=(action,id,observed)=>f.native(action,{bindingId:modern.bindingId,id,...(observed?{observed}:{})});
  const planned=(await call("prepare",ref)).body;const observed=await nativeObservation("inspect",planned);
  const registered=await call("register",ref,observed.observed);assert.equal(registered.status,200);
  const issued=await call("issue",registered.body.linkId);assert.equal(issued.status,200);
  const opened=await call("open",issued.body.ticketId);assert.equal(opened.status,200);
  const data=await nativeObservation("read",opened.body,observed);
  assert.equal((await call("confirm",issued.body.ticketId,data.observed)).status,200);
  assert.ok(data.bytes.length>0);
  // Deterministic protocol golden for independent comparison with the parent;
  // attempt/grant IDs are the only normalized work-card fields.
  const workGolden={...oldWork,attemptId:"<attempt>",tools:oldWork.tools.map(tool=>({...tool,...(tool.ref?{ref:{...tool.ref,root:"<grant>"}}:{})}))};
  console.log("G2_COMPAT_GOLDEN "+JSON.stringify({references:JSON.parse(normalized(old)),work:workGolden}));
});

test("G2 real private transport: single-use phases, revocation revision, metadata latency and native-only payload",{...onMac,skip:process.platform!=="darwin"||!g2FixtureEnabled,timeout:90000},async t=>{
  const f=await fixture(t,undefined,{preview:true,work:true,aliases:12,csv:true});
  assert.deepEqual(f.hello,{status:200,body:{protocol:"workspace.file-preview.native.v1",formats:["md","csv"],revision:0}});
  assert.deepEqual(f.init.filePreviewFormats,["md","csv"]);
  assert.ok(f.init.capabilities.includes("workspace.file-preview.v1"));
  const request=(action,body,signal)=>f.native(action,{bindingId:f.bindingId,...body},{},"workspace-file-preview",signal);
  const ok=async(action,body,signal)=>{const result=await request(action,body,signal);assert.equal(result.status,200,action);return result.body;};
  const saved=await f.rpc(referencesMethod,f.refRequest);
  assert.ok(saved.previewCandidates.some(c=>c.format==="md"));
  assert.deepEqual((await f.rpc(referencesMethod,f.refRequest)).previewCandidates,saved.previewCandidates);
  const csvCandidate=saved.previewCandidates.find(c=>c.format==="csv");assert.ok(csvCandidate);
  const csvPlan=await ok("prepare",{referenceId:csvCandidate.referenceId});
  const csvObserved=await nativeObservation("inspect",csvPlan);
  const csvWitness={observed:csvObserved.observed,exactNativeNames:true};
  const csvRef=await ok("register",{referenceId:csvCandidate.referenceId,...csvWitness});
  assert.equal(csvRef.name,"table.csv");const csvIssued=await ok("issue",{referenceId:csvRef.referenceId});
  assert.deepEqual(await request("open",{...csvIssued,ticketId:csvIssued.ticketId.replace("_csv_","_md_"),...csvWitness}),absent);
  await ok("open",{...csvIssued,...csvWitness});
  await nativeObservation("read",{...csvPlan,expected:csvObserved.observed},csvObserved);
  await ok("return",{...csvIssued,...csvWitness});await ok("check",{previewId:csvIssued.previewId,...csvWitness});
  await ok("close",{previewId:csvIssued.previewId});assert.deepEqual(await request("check",{previewId:csvIssued.previewId,...csvWitness}),absent);
  const {referenceId}=saved.previewCandidates[0];
  assert.match(referenceId,/^prf1_md_[a-f0-9]{32}$/);
  assert.deepEqual(await request("issue",{referenceId}),absent); // provisional cannot be issued
  const target=await ok("prepare",{referenceId});
  assert.deepEqual([target.rootLabel,...target.components,target.format],["approved","notes","readme.md","md"]);
  assert.deepEqual(await request("prepare",{referenceId}),absent);
  const observation=await nativeObservation("inspect",target);assert.equal(observation.bytes.length,0);
  const witness={observed:observation.observed,exactNativeNames:true};
  const ref=await ok("register",{referenceId,...witness});
  assert.deepEqual(ref,{referenceId,format:"md",name:"readme.md",bytes:Buffer.byteLength(fileBody)});
  assert.deepEqual(await request("register",{referenceId,...witness}),absent);
  const legacy=await f.connectNative();await f.select(legacy.rpc);await legacy.rpc("workspace.agent.select",f.selection);
  const legacyRefs=await legacy.rpc(referencesMethod,f.refRequest);assert.deepEqual(Object.keys(legacyRefs),["references"]);
  assert.deepEqual(await f.native("issue",{bindingId:legacy.bindingId,referenceId},{},"workspace-file-preview"),absent);
  const other=await f.connectNative(true);await f.select(other.rpc);await other.rpc("workspace.agent.select",f.selection);
  assert.ok(other.init.capabilities.includes("workspace.file-preview.v1"));
  assert.deepEqual(await f.native("issue",{bindingId:other.bindingId,referenceId},{},"workspace-file-preview"),absent);
  const work=await f.rpc("workspace.chat-work.read",f.workScope);
  assert.ok(work.tools.some(tool=>tool.previewCandidate?.format==="md"));
  const workOld=await legacy.rpc("workspace.chat-work.read",f.workScope);
  assert.equal(JSON.stringify(workOld),JSON.stringify({...work,tools:work.tools.map(({previewCandidate,...tool})=>tool)}));
  const workCandidate=work.tools.find(tool=>tool.previewCandidate).previewCandidate;
  const workPlan=await ok("prepare",{referenceId:workCandidate.referenceId});
  assert.equal(workPlan.format,"md");
  const workWitness=await nativeObservation("inspect",workPlan);
  const workRef=await ok("register",{referenceId:workCandidate.referenceId,observed:workWitness.observed,exactNativeNames:true});
  assert.equal(workRef.name,"readme.md");
  await ok("discard",{referenceId:workRef.referenceId});
  assert.deepEqual(await request("register",{referenceId:workRef.referenceId,...witness}),absent);
  // Native-only event request during an active confirmation; no waiter was started by hello.
  const waiting=request("events",{after:0});
  await new Promise(r=>setTimeout(r,50));
  assert.deepEqual(await request("events",{after:0}),absent);
  const {previewId,ticketId}=await ok("issue",{referenceId});
  assert.deepEqual(await request("issue",{referenceId}),absent);
  assert.deepEqual(await request("return",{previewId,ticketId,...witness}),absent);
  const opened=await ok("open",{previewId,ticketId,...witness});assert.deepEqual(opened,{state:"opened",previewId,revision:0});
  const actual=await nativeObservation("read",{...target,expected:observation.observed},observation);
  assert.equal(actual.bytes.toString(),fileBody);
  assert.deepEqual(await ok("return",{previewId,ticketId,observed:actual.observed,exactNativeNames:true}),{state:"display",previewId,revision:0});
  const metrics=[],roundTrips=[],authorityCounts=[];
  const authority=LocalWorkspaceHost.prototype.previewAuthority;
  let authorityCalls=0;
  LocalWorkspaceHost.prototype.previewAuthority=function(...args){authorityCalls++;return authority.apply(this,args);};
  const original=LocalWorkspaceHost.prototype.nativeFilePreview;
  LocalWorkspaceHost.prototype.nativeFilePreview=function(owner,action,...args){
    const start=performance.now(), before=authorityCalls;try{return original.call(this,owner,action,...args);}
    finally{if(action==="check"){ metrics.push(performance.now()-start);authorityCounts.push(authorityCalls-before); }}
  };
  try{
    for(let i=0;i<24;i++){
      const start=performance.now();const checked=await ok("check",{previewId,...witness});
      roundTrips.push(performance.now()-start);assert.deepEqual(checked,{state:"current",previewId,revision:0});
    }
  }finally{LocalWorkspaceHost.prototype.nativeFilePreview=original;LocalWorkspaceHost.prototype.previewAuthority=authority;}
  assert.deepEqual(authorityCounts,Array(24).fill(1),"each check reconstructs authority exactly once");
  const max=Math.max(...metrics);console.log("G2_CHECK_LATENCY "+JSON.stringify({count:metrics.length,hostMs:metrics.map(n=>+n.toFixed(3)),roundTripMs:roundTrips.map(n=>+n.toFixed(3)),syntheticAliases:12,maxHostMs:+max.toFixed(3)}));
  assert.equal(metrics.length,24);assert.ok(max<1000,"Core metadata authority check must fit spare 1s budget for a synthetic private APFS fixture");
  const event=await waiting;assert.deepEqual(event,{status:200,body:{kind:"heartbeat",revision:0}});
  const clearing=request("events",{after:0});await new Promise(r=>setTimeout(r,30));
  await f.revoke(f.firstGrant);
  assert.deepEqual(await clearing,{status:200,body:{kind:"invalidated",revision:1}});
  assert.deepEqual(await request("check",{previewId,...witness}),absent);
  assert.deepEqual(await request("close",{previewId}),absent);
  assert.deepEqual(await request("events",{after:0}),absent);
  assert.deepEqual(await f.rpc(referencesMethod,f.refRequest),{references:await f.refs()});
  // Failed re-authentication retires the old binding and wakes its waiter even with no lease.
  const retiring=request("events",{after:1});await new Promise(r=>setTimeout(r,30));
  await assert.rejects(f.rpc("initialize",{token:"0".repeat(64)}));
  const retired=await retiring;assert.equal(retired.status,200);assert.equal(retired.body.kind,"invalidated");
  assert.deepEqual(await request("events",{after:retired.body.revision}),absent);
});

test("G2 C1/C2 cursor is binding-local, abort frees waiter and retirement wakes immediately",{skip:!g2FixtureEnabled},async()=>{
  const {WorkspaceFilePreviewTransport}=await import("../dist/workspace/file-preview-transport.js");
  const {WorkspaceFileLinkTransport}=await import("../dist/workspace/file-link-transport.js");
  const {newPreviewId}=await import("../dist/workspace/file-preview-contract.js");
  let invalidated;
  const host={setFilePreviewInvalidationListener(fn){invalidated=fn;},nativeFilePreview(_owner,_op,id){return {state:"current",previewId:id};}};
  const links=new WorkspaceFileLinkTransport(host), instanceId=randomUUID();
  const transport=new WorkspaceFilePreviewTransport(host,links,()=>instanceId,()=>true);
  const signal=new AbortController().signal;
  async function bind(clientId){
    const {bindingId}=links.native("bind",{});
    await transport.native("hello",{bindingId,protocol:"workspace.file-preview.native.v1",supportedFormats:["md"]},signal);
    assert.equal(links.attach(bindingId,clientId),true);
    assert.deepEqual(transport.attach(bindingId,clientId,1,["workspace.file-preview.v1"],["md"]),["md"]);
    return {bindingId,owner:{clientId,nativeBindingId:bindingId,instanceId,credentialEpoch:1}};
  }
  const a=await bind("one"),b=await bind("two"),previewId=newPreviewId("prv","md");
  const event=(bindingId,after,signalArg=signal)=>transport.native("events",{bindingId,after},signalArg);
  const checked={bindingId:a.bindingId,previewId,observed:{},exactNativeNames:true};
  const ack=await transport.native("check",checked,signal);assert.equal(ack.revision,0);
  assert.equal(transport.responseCurrent("check",checked,ack),true);
  const aborted=new AbortController(),w=event(a.bindingId,0,aborted.signal);
  await assert.rejects(event(a.bindingId,0));aborted.abort();await assert.rejects(w);
  const first=event(a.bindingId,0),second=event(b.bindingId,0);
  invalidated([a.owner]);assert.deepEqual(await first,{kind:"invalidated",revision:1});
  assert.equal(transport.responseCurrent("check",checked,ack),false);
  assert.equal((await transport.native("check",checked,signal)).revision,1);
  await assert.rejects(event(a.bindingId,0));
  assert.deepEqual(await second,{kind:"heartbeat",revision:0});
  const retired=event(a.bindingId,1),started=performance.now();
  transport.disconnect("one");assert.deepEqual(await retired,{kind:"invalidated",revision:2});assert.ok(performance.now()-started<300);
  await assert.rejects(event(a.bindingId,2));
  const closing=event(b.bindingId,0);transport.close();assert.deepEqual(await closing,{kind:"invalidated",revision:1});
});
