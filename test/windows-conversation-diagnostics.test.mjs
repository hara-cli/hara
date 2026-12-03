import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CONVERSATION_DIAGNOSTICS_TTL_MS, WindowsConversationDiagnostics } from "../dist/workspace/conversation-diagnostics.js";
import { RuntimeStageRecorder } from "../dist/workspace/runtime-stage-events.js";

const native = process.platform === "win32" && process.arch === "x64" && process.env.HARA_WINDOWS_DIAGNOSTICS_CANARY === "1";

test("Windows diagnostics keeps owner-only records, rejects unsafe entries and rotates under the native lease", { skip: !native }, async t => {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-conversation-acl-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const archive = new WindowsConversationDiagnostics(home);
  const logs = join(home, ".hara", "logs"), directory = join(logs, "conversations-v1");
  const now = Date.now();
  const scope = { workspaceId: "ws_" + randomUUID(), resourceGeneration: randomUUID(), agentId: "ag_" + randomUUID(),
    sessionId: randomUUID(), runId: randomUUID(), attemptId: randomUUID(), channelId: null };
  const { channelId, ...identity } = scope;
  const stages = new RuntimeStageRecorder({ ...identity, historyStart: 0 }, { id: "pi", version: null, loginSource: "isolated", model: "private_model" },
    { provenance: { startedAt: new Date(now).toISOString(), coreInstanceId: randomUUID() } });
  stages.beginEvent("tool_call", { toolName: "workspace_read", targetLabel: "private_file.txt" })();
  await archive.run(false, store => store.prune(now));
  assert(!fs.existsSync(logs), "observing an empty Home does not create archive state");
  assert.equal(await archive.run(true, store => store.save(stages.snapshot(), { channelId, now })), true);
  stages.finish("completed");
  assert.equal(await archive.run(true, store => store.save(stages.snapshot(), { channelId, now })), true);
  const saved = await archive.run(false, store => store.read(scope, { now }));
  assert.equal(saved.record.stages.state, "completed");
  const released = await archive.run(false, store => store);
  assert.throws(() => released.prune(now), /lease closed/);
  const bytes = fs.readFileSync(saved.receipt.path);
  assert.doesNotMatch(bytes.toString("utf8"), /private_model|private_file|targetLabel/);
  const acl = (...args) => {
    const result = spawnSync("icacls.exe", args, { windowsHide: true, timeout: 5_000 });
    assert.equal(result.status, 0, "isolated fixture ACL changed");
  };
  acl(saved.receipt.path, "/grant", "*S-1-1-0:(R)");
  await assert.rejects(archive.run(false, store => store.read(scope, { now })), /unavailable/);
  await assert.rejects(archive.run(false, store => store.prune(now + CONVERSATION_DIAGNOSTICS_TTL_MS)), /unavailable/);
  assert.deepEqual(fs.readFileSync(saved.receipt.path), bytes);
  acl(saved.receipt.path, "/remove:g", "*S-1-1-0");
  const alias = join(home, "fixture-hardlink");
  fs.linkSync(saved.receipt.path, alias);
  assert.equal(await archive.run(false, store => store.read(scope, { now })), undefined);
  await archive.run(false, store => store.prune(now + CONVERSATION_DIAGNOSTICS_TTL_MS));
  assert.deepEqual(fs.readFileSync(alias), bytes);
  fs.unlinkSync(alias);
  const parked = join(home, "fixture-archive");
  fs.renameSync(directory, parked);
  fs.symlinkSync(parked, directory, "junction");
  await assert.rejects(archive.run(false, store => store.read(scope, { now })), /unavailable/);
  fs.rmdirSync(directory);
  fs.renameSync(parked, directory);
  await archive.run(false, store => store.prune(now + CONVERSATION_DIAGNOSTICS_TTL_MS));
  assert(!fs.existsSync(saved.receipt.path));
});
