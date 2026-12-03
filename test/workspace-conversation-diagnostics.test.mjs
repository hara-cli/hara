import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withPrivateStateLockSync } from "../dist/security/private-state.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { CONVERSATION_DIAGNOSTICS_MAX_BYTES, CONVERSATION_DIAGNOSTICS_TTL_MS, WorkspaceConversationDiagnostics } from "../dist/workspace/conversation-diagnostics.js";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { MessageTimingRecorder } from "../dist/workspace/message-timing.js";
import { RuntimeStageRecorder } from "../dist/workspace/runtime-stage-events.js";

const now = Date.parse("2026-12-02T00:00:00Z");
const posix = { skip: process.platform === "win32" ? "Owner-only Windows ACL validation is not available for this archive" : false };
const directory = home => join(home, ".hara", "logs", "conversations-v1");
const name = id => `attempt-${id}.json`;
const reportIdentity = () => ({
  workspaceId: "ws_" + randomUUID(), resourceGeneration: randomUUID(), agentId: "ag_" + randomUUID(),
  sessionId: randomUUID(), runId: randomUUID(), attemptId: randomUUID(), historyStart: 0,
});
function recorder(startedAt = now) {
  const identity = reportIdentity();
  const stages = new RuntimeStageRecorder(identity, { id: "pi", version: "1.2.3", loginSource: "isolated",
    model: "fixture_private_model", effort: "low" },
  { provenance: { startedAt: new Date(startedAt).toISOString(), coreInstanceId: randomUUID() } });
  return { identity, stages };
}
const temporaryHome = () => fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-conversation-diagnostics-")));
function fixture(t) {
  const home = temporaryHome(), store = new WorkspaceConversationDiagnostics(home), dir = directory(home);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = id => join(dir, name(id));
  const save = (fixture, writeTime = now) => {
    assert.equal(store.save(fixture.stages.snapshot(), { now: writeTime }), true);
    return file(fixture.identity.attemptId);
  };
  return { home, store, dir, file, save };
}
const readRecord = path => JSON.parse(fs.readFileSync(path, "utf8")).record;

test("archive stores a bounded stage and timing projection for an exact attempt", posix, t => {
  const f = fixture(t), { identity, stages } = recorder(), channelId = randomUUID();
  const timing = new MessageTimingRecorder({ now: () => 1000 });
  timing.mark("T2", 1004);
  stages.beginEvent("tool_call", { call: 1, toolName: "workspace_read", targetLabel: "fixture_private_file.txt" })();
  stages.beginEvent("tool_call", { call: 2, toolName: "fixture_private_extension", targetLabel: "fixture_tool_result.txt" })("error", "runtime_failed");
  stages.mark("first_output");
  for (let i = 0; i < 110; i++) stages.beginEvent("tool_call", { call: i + 3, toolName: "ls" })();
  assert.equal(f.store.save(stages.snapshot(), { timing: timing.snapshot(identity), channelId, now }), true);
  const path = f.file(identity.attemptId);
  assert.equal(readRecord(path).stages.state, "running");
  const oldInode = fs.statSync(path).ino;
  stages.finish("error", "runtime_failed");
  const terminal = stages.snapshot(), options = { timing: timing.snapshot(identity), channelId, now };
  assert.equal(f.store.save(terminal, options), true);
  const disk = fs.readFileSync(path, "utf8"), data = JSON.parse(disk).record;
  assert.equal(data.channelId, channelId);
  assert.equal(data.timing.points.T2, 4);
  assert.equal(data.stages.runId, identity.runId);
  assert.equal(data.stages.state, "error");
  assert.equal(data.stages.errorKind, "runtime_failed");
  assert.equal(data.stages.events.length, 128);
  assert.equal(data.stages.events.at(-1).kind, "complete");
  assert(data.stages.droppedEvents > 0);
  assert(data.stages.events.some(event => event.toolName === "workspace_read"));
  assert.doesNotMatch(disk, /targetLabel|fixture_private_|fixture_tool_result/);
  assert(Buffer.byteLength(disk) <= 32 * 1024);
  assert.equal(fs.statSync(path).mode & 0o777, 0o600);
  assert.equal(fs.statSync(f.dir).mode & 0o777, 0o700);
  assert.notEqual(fs.statSync(path).ino, oldInode);
  assert.deepEqual(fs.readdirSync(f.dir), [name(identity.attemptId)]);
  assert.equal(f.store.save({ ...terminal, errorKind: "runtime_failed", contextTokens: 23 }, options), false);
  assert.equal(f.store.save(terminal, options), true);
  assert.equal(fs.readFileSync(path, "utf8"), disk);
  assert.throws(() => f.store.save(terminal, { ...options, timing: timing.snapshot(reportIdentity()) }), /timing/);
});

test("safe POSIX IDs preserve the legacy ownership seal including fractional birth time", posix, t => {
  const f = fixture(t), run = recorder();
  const path = f.save(run);
  const header = JSON.parse(fs.readFileSync(path, "utf8")).owner;
  const stampEnd = header.lastIndexOf("|");
  const directory = fs.lstatSync(f.dir), info = fs.lstatSync(path);
  const key = fs.readFileSync(join(f.home, ".hara", "conversation-diagnostics-v1.key"), "utf8");
  const legacy = createHmac("sha256", Buffer.from(key, "hex")).update(JSON.stringify([
    "conversations-v1", directory.dev, directory.ino, info.dev, info.ino, info.birthtimeMs, header.slice(0, stampEnd),
  ])).digest("hex");
  assert.equal(header.slice(stampEnd + 1), legacy);
  assert.equal(f.store.read({ ...run.identity, channelId: null }, { now }).record.stages.state, "running");
});

test("archive writes, replaces and prunes wide IDs while refusing an adjacent rounded alias", posix, t => {
  const f = fixture(t), run = recorder(), path = f.file(run.identity.attemptId);
  const scope = { ...run.identity, channelId: null };
  const base = 1n << 55n;
  let substitute = false;
  function widen(stat, alias = false) {
    if (stat === undefined) return;
    const id = base + BigInt(stat.ino) * 16n + (alias ? 1n : 0n);
    stat.ino = typeof stat.ino === "bigint" ? id : Number(id);
    return stat;
  }
  const lstat = fs.lstatSync, stat = fs.statSync, fstat = fs.fstatSync;
  t.mock.method(fs, "lstatSync", (file, options) => widen(lstat(file, options), substitute && file === path));
  t.mock.method(fs, "statSync", (file, options) => widen(stat(file, options), substitute && file === path));
  t.mock.method(fs, "fstatSync", (fd, options) => widen(fstat(fd, options)));
  syncBuiltinESMExports();
  try {
    // Even when constructed before opening the archive, its bound Home must use the same exact IDs.
    const archive = new WorkspaceConversationDiagnostics(f.home);
    assert.equal(archive.save(run.stages.snapshot(), { now }), true);
    const original = fs.lstatSync(path, { bigint: true }).ino;
    assert(original > BigInt(Number.MAX_SAFE_INTEGER));
    assert.equal(Number(original), Number(original + 1n));
    assert.equal(archive.read(scope, { now }).record.stages.state, "running");
    run.stages.finish("completed");
    assert.equal(archive.save(run.stages.snapshot(), { now }), true);
    assert.notEqual(fs.lstatSync(path, { bigint: true }).ino, original);
    assert.equal(archive.read(scope, { now }).record.stages.state, "completed");
    const bytes = fs.readFileSync(path);
    substitute = true;
    assert.throws(() => archive.read(scope, { now }), /identity changed/);
    archive.prune(now + CONVERSATION_DIAGNOSTICS_TTL_MS);
    assert.deepEqual(fs.readFileSync(path), bytes);
    substitute = false;
    archive.prune(now + CONVERSATION_DIAGNOSTICS_TTL_MS);
    assert.equal(fs.existsSync(path), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("restart prunes exactly at fourteen days using start time and leaves unrelated files alone", posix, t => {
  const f = fixture(t);
  const duration = 14 * 24 * 60 * 60 * 1000;
  assert.equal(CONVERSATION_DIAGNOSTICS_TTL_MS, duration);
  const expired = recorder(now - duration), fresh = recorder(now - duration + 1);
  expired.stages.finish("completed"); fresh.stages.finish("completed");
  const stalePath = f.save(expired, now - 1), freshPath = f.save(fresh, now - 1);
  const unrelated = join(f.dir, "notes.txt");
  fs.writeFileSync(unrelated, "unrelated synthetic fixture", { mode: 0o600 });
  new WorkspaceConversationDiagnostics(f.home).prune(now);
  assert(!fs.existsSync(stalePath));
  assert(fs.existsSync(freshPath));
  assert.equal(fs.readFileSync(unrelated, "utf8"), "unrelated synthetic fixture");
  assert.equal(f.store.save(expired.stages.snapshot(), { now }), false);
  assert(!fs.existsSync(stalePath), "a late update cannot regenerate an expired attempt");
});

test("pressure evicts the oldest settled record and charges for the replacement staging inode", posix, t => {
  const f = fixture(t), oldest = recorder(now - 10), recent = recorder(now - 4), active = recorder(now - 20);
  oldest.stages.finish("completed"); recent.stages.finish("completed");
  const oldestPath = f.save(oldest), recentPath = f.save(recent), activePath = f.save(active);
  const initialBytes = [oldestPath, recentPath, activePath].reduce((sum, path) => sum + fs.statSync(path).size, 0);
  assert.equal(CONVERSATION_DIAGNOSTICS_MAX_BYTES, 50_000_000);
  const archive = new WorkspaceConversationDiagnostics(f.home, 1024 + initialBytes);
  const next = recorder(now - 1); next.stages.finish("completed");
  assert.equal(archive.save(next.stages.snapshot(), { now }), true);
  assert(!fs.existsSync(oldestPath));
  assert(fs.existsSync(recentPath) && fs.existsSync(activePath));
  const nextPath = f.file(next.identity.attemptId);
  assert(fs.existsSync(nextPath));
  assert([activePath, recentPath, nextPath].reduce((sum, path) => sum + fs.statSync(path).size, 0) <= initialBytes);

  const saved = fs.readFileSync(activePath, "utf8"), activeOnly = fixture(t);
  const onlyPath = activeOnly.save(active);
  const limited = new WorkspaceConversationDiagnostics(activeOnly.home, 1024 + Buffer.byteLength(saved) + 400);
  active.stages.finish("cancelled");
  assert.equal(limited.save(active.stages.snapshot(), { now }), false);
  assert.equal(readRecord(onlyPath).stages.state, "running");
});

test("rotation never deletes a copied record, alien contents, symlinks or multiply-linked inodes", posix, t => {
  const f = fixture(t);
  function settled() { const result = recorder(now - 100); result.stages.finish("completed"); return f.save(result); }
  const copyPath = settled(), changedPath = settled(), linkedPath = settled(), linkTarget = settled();
  const original = join(f.home, "original.json"), alias = join(f.home, "hardlink.json"), symlinkPath = join(f.dir, name(randomUUID()));
  fs.renameSync(copyPath, original);
  fs.copyFileSync(original, copyPath);
  fs.linkSync(linkedPath, alias);
  fs.symlinkSync(linkTarget, symlinkPath);
  fs.appendFileSync(changedPath, "fixture_contaminated_credential");
  const expired = now + CONVERSATION_DIAGNOSTICS_TTL_MS;
  new WorkspaceConversationDiagnostics(f.home).prune(expired);
  assert.equal(fs.readFileSync(copyPath, "utf8"), fs.readFileSync(original, "utf8"));
  assert(fs.readFileSync(changedPath, "utf8").endsWith("fixture_contaminated_credential"));
  assert.equal(fs.statSync(linkedPath).ino, fs.statSync(alias).ino);
  assert.equal(fs.readlinkSync(symlinkPath), linkTarget);
  assert(!fs.existsSync(linkTarget), "an expired owned file is removed even when a foreign symlink names it");
});

test("startup recovers a verified claim and exact two-name staging inode, then holds an unattributed temporary file", posix, t => {
  const f = fixture(t), run = recorder(), target = f.save(run);
  const claim = join(f.dir, `.hara-claim-99999-${randomUUID()}.tmp`);
  const staging = join(f.dir, `.hara-private-99999-${randomUUID()}.tmp`);
  const before = fs.statSync(target), bytes = fs.readFileSync(target, "utf8");
  fs.renameSync(target, claim);
  const lock = join(f.dir, "rotation.lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: 2_147_483_647, token: randomUUID() }), { mode: 0o600 });
  new WorkspaceConversationDiagnostics(f.home).prune(now);
  assert(!fs.existsSync(lock));
  assert.equal(fs.statSync(target).ino, before.ino);
  assert.equal(fs.readFileSync(target, "utf8"), bytes);
  assert(!fs.existsSync(claim));
  fs.linkSync(target, staging);
  new WorkspaceConversationDiagnostics(f.home).prune(now);
  assert.equal(fs.statSync(target).nlink, 1);
  assert(!fs.existsSync(staging));
  fs.writeFileSync(staging, "unknown partial staged bytes", { mode: 0o600 });
  assert.equal(f.store.save(recorder().stages.snapshot(), { now }), false);
  assert.equal(fs.readFileSync(staging, "utf8"), "unknown partial staged bytes");
  assert.equal(fs.readFileSync(target, "utf8"), bytes);
});

test("another writer's root lock and revoked scope leave prior bytes intact", posix, t => {
  const f = fixture(t), run = recorder(), target = f.save(run);
  const before = fs.readFileSync(target, "utf8");
  run.stages.finish("completed");
  withPrivateStateLockSync(f.home, ["logs", "conversations-v1"], "rotation", () => {
    assert.throws(() => f.store.save(run.stages.snapshot(), { now }), /busy/);
  });
  let reads = 0;
  assert.throws(() => f.store.save(run.stages.snapshot(), { now, assertScope() {
    if (++reads === 6) throw new Error("synthetic scope revoked");
  } }), /scope revoked/);
  assert.equal(fs.readFileSync(target, "utf8"), before);
  assert.equal(f.store.save(run.stages.snapshot(), { now }), true);
  assert.equal(readRecord(target).stages.state, "completed");
});

test("the Workspace Host saves accepted and settled attempts without chat text or Key", posix, async t => {
  const root = temporaryHome(), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const host = new LocalWorkspaceHost(root, {
    mode: "workspace", credentialVault: new MemoryCredentialVault(),
    providerFactory(saved, binding) {
      return { id: saved.provider, model: binding.model, async turn() {
        entered.resolve();
        await release.promise;
        return { text: "fixture_reply_canary", stop: "end", toolUses: [], usage: { input: 2, output: 2 } };
      } };
    },
  });
  t.after(async () => {
    release.resolve();
    try { await host.close(); } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  const workspace = host.createWorkspace("Fixture", host.list().revision);
  const { workspaceId, selectedAgentId } = workspace;
  const context = host.context(workspaceId), agent = context.resources.agents.get(selectedAgentId);
  context.resources.agents.setPermissionTier(selectedAgentId, "controlled", agent.configRevision, agent.agentEpoch);
  await host.configureConnection(workspaceId, { label: "fixture_connection_canary", provider: "openai",
    baseURL: "http://127.0.0.1:1/v1", apiKey: "fixture_key_canary", defaultModel: "fixture_model_canary", defaultReasoning: null }, 0);
  host.select("client", workspaceId, host.list().revision);
  const run = await host.start("client", workspaceId, selectedAgentId, 'Reply "fixture_reply_canary".', randomUUID());
  await Promise.race([entered.promise, host.wait(run.runId).then(() => assert.fail("The synthetic provider must run"))]);
  const dir = directory(host.home);
  const target = join(dir, fs.readdirSync(dir).find(file => /^attempt-.*\.json$/.test(file)));
  assert.equal(readRecord(target).stages.state, "running");
  assert.equal(readRecord(target).stages.runId, run.runId);
  release.resolve();
  await host.wait(run.runId);
  const settled = readRecord(target);
  assert.equal(settled.stages.state, "completed");
  assert(Date.parse(settled.endedAt) >= Date.parse(settled.stages.provenance.startedAt));
  assert.doesNotMatch(fs.readFileSync(target, "utf8"), /fixture_(?:prompt|reply|key|connection|model)_canary|127\.0\.0\.1/);
});
