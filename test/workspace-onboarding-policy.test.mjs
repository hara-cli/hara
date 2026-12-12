import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { WebSocket } from "ws";
import { withPrivateStateLockSync } from "../dist/security/private-state.js";
import { AgentRuntimeRegistry } from "../dist/agent-runtime/registry.js";
import { startLocalWorkspaceServe } from "../dist/serve/local-workspace.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { directory, fixture, progress, row } from "./helpers/workspace-onboarding.mjs";

test("RPC: authenticated capability-gated preferences, progress and batch keep generation, fields and selection fences", async t => {
  let role = "OWNER";
  const root = directory(t), handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0, cwd: root }, { root, version: "fixture", credentialVault: new MemoryCredentialVault(), defaultRuntimeRole: () => role,
    providerFactory() { throw new Error("onboarding RPC must not dispatch a model"); } });
  const socket = new WebSocket("ws://127.0.0.1:" + handle.port), pending = new Map(); let serial = 0;
  socket.on("message", raw => { const value = JSON.parse(raw), waiter = pending.get(value.id); if (waiter) { pending.delete(value.id); clearTimeout(waiter.timer); value.error ? waiter.reject(new Error(value.error.message)) : waiter.resolve(value.result); } });
  const rpc = (method, params) => new Promise((resolve, reject) => { const id = ++serial, timer = setTimeout(() => reject(new Error("RPC fixture deadline")), 10000); pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })); });
  try {
    await once(socket, "open"); await assert.rejects(rpc("workspace.preferences.get", {}), /unauthorized/);
    const init = await rpc("initialize", { token: handle.token }); assert.ok(init.capabilities.includes("workspace.onboarding.v1")); assert.ok(init.capabilities.includes("workspace.agents.create-batch.v1"));
    assert.ok(init.capabilities.includes("workspace.default-runtime.v1"));
    assert.equal(init.capabilities.includes("workspace.preferences.default-runtime.v1"), false);
    const workspace = await rpc("workspace.create", { label: "RPC", expectedRevision: init.workspace.revision });
    await rpc("workspace.select", { workspaceId: workspace.workspaceId, expectedRevision: (await rpc("workspace.list", {})).revision });
    const binding = { workspaceId: workspace.workspaceId, expectedGeneration: workspace.resourceGeneration };
    assert.equal(Object.hasOwn(await rpc("workspace.preferences.get", {}), "defaultRuntimeId"), false);
    let pref = await rpc("workspace.defaultRuntime.get", binding);
    pref = await rpc("workspace.defaultRuntime.set", { ...binding, defaultRuntimeId: "pi", expectedRevision: pref.revision }); assert.equal(pref.defaultRuntimeId, "pi");
    assert.equal(pref.workspaceId, binding.workspaceId);
    await assert.rejects(rpc("workspace.preferences.defaultRuntime.get", binding), /unsupported|unknown/i);
    await assert.rejects(rpc("workspace.preferences.defaultRuntime.set", { ...binding, defaultRuntimeId: "codex", expectedRevision: pref.revision }), /unsupported|unknown/i);
    role = "MEMBER";
    assert.equal((await rpc("workspace.defaultRuntime.get", binding)).readOnly, true);
    await assert.rejects(rpc("workspace.defaultRuntime.set", { ...binding, defaultRuntimeId: "claude", expectedRevision: pref.revision }), /read-only/);
    await assert.rejects(rpc("workspace.defaultRuntime.set", { ...binding, defaultRuntimeId: "claude", expectedRevision: pref.revision, role: "OWNER" }), /unsupported/);
    role = "ADMIN";
    pref = await rpc("workspace.defaultRuntime.set", { ...binding, defaultRuntimeId: "pi", expectedRevision: pref.revision });
    assert.equal(pref.readOnly, false);
    role = "OWNER";
    await assert.rejects(rpc("workspace.preferences.set", { defaultRuntimeId: "codex", expectedRevision: 1 }), /unsupported/);
    await assert.rejects(rpc("workspace.defaultRuntime.get", {}), /explicit/);
    await assert.rejects(rpc("workspace.defaultRuntime.set", { ...binding, expectedGeneration: randomUUID(), defaultRuntimeId: "codex", expectedRevision: pref.revision }), /generation|changed/i);
    await assert.rejects(rpc("workspace.defaultRuntime.set", { ...binding, defaultRuntimeId: "codex", expectedRevision: pref.revision, actor: "human" }), /unsupported/);
    const second = await rpc("workspace.create", { label: "RPC other", expectedRevision: (await rpc("workspace.list", {})).revision });
    const secondBinding = { workspaceId: second.workspaceId, expectedGeneration: second.resourceGeneration };
    const otherPref = await rpc("workspace.defaultRuntime.get", secondBinding); assert.equal(otherPref.defaultRuntimeId, null);
    await assert.rejects(rpc("workspace.defaultRuntime.set", { ...secondBinding, defaultRuntimeId: "claude", expectedRevision: otherPref.revision }), /view changed/);
    assert.equal((await rpc("workspace.defaultRuntime.get", binding)).defaultRuntimeId, "pi");
    const current = await rpc("workspace.onboarding.get", binding);
    const updated = await rpc("workspace.onboarding.set", { ...binding, ...progress(current), step: 2, expectedRevision: current.revision }); assert.equal(updated.step, 2);
    await assert.rejects(rpc("workspace.onboarding.get", { ...binding, expectedGeneration: randomUUID() }), /generation|changed/i);
    await assert.rejects(rpc("workspace.onboarding.set", { ...binding, ...progress(updated), expectedRevision: updated.revision, actor: "human" }), /unsupported/);
    const runId = randomUUID(), input = { ...binding, runId, rows: [row("rpc")], expectedCatalogRevision: workspace.agentRevision };
    assert.equal((await rpc("workspace.agents.createBatch", input)).results[0].status, "created");
    assert.equal((await rpc("workspace.agents.createBatch", input)).results[0].status, "exists");
    await assert.rejects(rpc("workspace.agents.createBatch", { ...input, approved: true }), /unsupported/);
  } finally { socket.close(); await once(socket, "close"); await handle.close(); }
});

test("G2: a detected but unconfirmed engine returns runtime_unconfirmed without a fallback or Agent", t => {
  const f = fixture(t), options = AgentRuntimeRegistry.prototype.options;
  t.mock.method(AgentRuntimeRegistry.prototype, "options", function() { return options.call(this).map(option => option.id === "codex" ? { ...option, available: false, confirmation: "first_use" } : option); });
  const revision = f.agents.list().revision;
  const receipt = f.agents.createBatch({ runId: randomUUID(), rows: [row("pending", "pending", { runtimeId: "codex" })] }, revision);
  assert.equal(receipt.results[0].reason, "runtime_unconfirmed"); assert.equal(receipt.revision, revision); assert.equal(f.agents.list().agents.length, 1);
});

test("G4: newer/corrupt progress is read-only and a symlink cannot redirect its writes", t => {
  const f = fixture(t), file = f.path("workspace-onboarding-v1.json"), initial = f.host.getOnboarding(f.id);
  const future = { ...progress(initial), schemaVersion: 2, revision: initial.revision, futureField: true };
  fs.writeFileSync(file, JSON.stringify(future)); const before = fs.readFileSync(file);
  const read = f.host.getOnboarding(f.id); assert.equal(read.readOnly, true);
  assert.throws(() => f.host.setOnboarding("client", f.id, progress(initial), initial.revision), /read-only/); assert.deepEqual(fs.readFileSync(file), before);
  const outside = join(f.root, "retained-private.txt"); fs.writeFileSync(outside, "preserved"); fs.unlinkSync(file); fs.symlinkSync(outside, file);
  assert.throws(() => f.host.setOnboarding("client", f.id, progress(initial), initial.revision)); assert.equal(fs.readFileSync(outside, "utf8"), "preserved");
});

test("G1: trusted member policy cannot initialize a missing preference or read its legacy seed", t => {
  let role = "MEMBER";
  const seen = [], f = fixture(t, { defaultRuntimeRole: workspaceId => { seen.push(workspaceId); return role; } });
  const file = f.path("workspace-default-runtime-v1.json"), backup = f.path("workspace-default-runtime-v1-backup.json");
  const legacy = t.mock.method(f.host.preferences, "legacyDefaultRuntimeId", () => "claude");
  const first = f.host.getDefaultRuntime(f.id);
  assert.equal(first.readOnly, true); assert.equal(first.revision, 0); assert.equal(first.defaultRuntimeId, null);
  assert.equal(legacy.mock.callCount(), 0); assert.equal(fs.existsSync(file), false); assert.equal(fs.existsSync(backup), false);
  assert.throws(() => f.host.setDefaultRuntime("client", f.id, "pi", first.revision), /read-only/);
  assert.equal(fs.existsSync(file), false);
  role = "OWNER";
  const seeded = f.host.getDefaultRuntime(f.id); assert.equal(seeded.defaultRuntimeId, "claude"); assert.equal(seeded.revision, 1); assert.equal(seeded.readOnly, false);
  assert.equal(legacy.mock.callCount(), 1);
  role = "ADMIN";
  const saved = f.host.setDefaultRuntime("client", f.id, "codex", seeded.revision); assert.equal(saved.defaultRuntimeId, "codex");
  const before = fs.readFileSync(file);
  role = "MEMBER";
  assert.equal(f.host.getDefaultRuntime(f.id).defaultRuntimeId, "codex"); assert.equal(f.host.getDefaultRuntime(f.id).readOnly, true);
  assert.throws(() => f.host.setDefaultRuntime("client", f.id, null, saved.revision), /read-only/);
  assert.deepEqual(fs.readFileSync(file), before); assert.equal(legacy.mock.callCount(), 1); assert.ok(seen.length > 0 && seen.every(id => id === f.id));
});

test("G1: absent, unknown and failed trusted role results fail closed without a scoped document", t => {
  let current = null;
  const f = fixture(t, { defaultRuntimeRole: () => { if (current instanceof Error) throw current; return current; } });
  for (const role of [null, undefined, "owner", "UNKNOWN", new Error("private policy failure")]) {
    current = role;
    const result = f.host.getDefaultRuntime(f.id); assert.equal(result.readOnly, true); assert.equal(result.revision, 0);
    assert.throws(() => f.host.setDefaultRuntime("client", f.id, "pi", 1), /read-only/);
    assert.equal(fs.existsSync(f.path("workspace-default-runtime-v1.json")), false);
  }
});

test("G1: role revocation during backup publication cannot publish a new primary", t => {
  let role = "OWNER";
  const f = fixture(t, { defaultRuntimeRole: () => role });
  const initial = f.host.getDefaultRuntime(f.id), file = f.path("workspace-default-runtime-v1.json"), backup = f.path("workspace-default-runtime-v1-backup.json");
  const before = fs.readFileSync(file), original = fs.linkSync; let revoked = false;
  fs.linkSync = function(from, to) { const result = original.apply(this, arguments); if (to === backup) { role = "MEMBER"; revoked = true; } return result; };
  syncBuiltinESMExports();
  try { assert.throws(() => f.host.setDefaultRuntime("client", f.id, "codex", initial.revision), /read-only/); }
  finally { fs.linkSync = original; syncBuiltinESMExports(); }
  assert.equal(revoked, true); assert.deepEqual(fs.readFileSync(file), before);
  const read = f.host.getDefaultRuntime(f.id); assert.equal(read.readOnly, true); assert.equal(read.defaultRuntimeId, initial.defaultRuntimeId);
});

test("G1: trusted metadata policy is evaluated for the exact Workspace, not the last selected one", t => {
  const roles = new Map(), f = fixture(t, { defaultRuntimeRole: id => roles.get(id) ?? null });
  roles.set(f.id, "OWNER");
  const first = f.host.getDefaultRuntime(f.id);
  f.host.setDefaultRuntime("client", f.id, "codex", first.revision);
  const other = f.host.createWorkspace("Read only", f.host.list().revision);
  const member = f.host.getDefaultRuntime(other.workspaceId);
  assert.equal(member.readOnly, true); assert.equal(member.revision, 0);
  f.host.select("client", other.workspaceId, f.host.list().revision);
  assert.throws(() => f.host.setDefaultRuntime("client", other.workspaceId, "pi", 1), /read-only/);
  assert.equal(f.host.getDefaultRuntime(f.id).defaultRuntimeId, "codex");
  roles.set(other.workspaceId, "ADMIN");
  const admin = f.host.getDefaultRuntime(other.workspaceId);
  const saved = f.host.setDefaultRuntime("client", other.workspaceId, "claude", admin.revision);
  assert.equal(saved.readOnly, false); assert.equal(saved.defaultRuntimeId, "claude");
  assert.equal(f.host.getDefaultRuntime(f.id).defaultRuntimeId, "codex");
});

test("G4 review N1: a different run must start at step one without a skipped third party", t => {
  const f = fixture(t), first = f.host.getOnboarding(f.id), file = f.path("workspace-onboarding-v1.json"), before = fs.readFileSync(file);
  for (const change of [{ step: 2 }, { thirdPartySkipped: true }]) {
    assert.throws(() => f.host.setOnboarding("client", f.id, { ...progress(first), runId: randomUUID(), ...change }, first.revision), /step one/);
    assert.deepEqual(fs.readFileSync(file), before); assert.equal(f.host.getOnboarding(f.id).revision, first.revision);
  }
});

test("G4 review N1: completion cannot be cleared within the same run", t => {
  const f = fixture(t), first = f.host.getOnboarding(f.id);
  const complete = f.host.setOnboarding("client", f.id, { ...progress(first), step: 3, completedAt: new Date().toISOString() }, first.revision);
  const file = f.path("workspace-onboarding-v1.json"), before = fs.readFileSync(file);
  assert.throws(() => f.host.setOnboarding("client", f.id, { ...progress(complete), completedAt: null }, complete.revision), /explicit new run/);
  assert.deepEqual(fs.readFileSync(file), before); assert.deepEqual(f.host.getOnboarding(f.id), complete);
});

test("G4 review N1: a selected colleague cannot write onboarding/defaults or create a batch", t => {
  const f = fixture(t), first = f.host.getOnboarding(f.id), pref = f.host.getDefaultRuntime(f.id);
  const { draftKey, ...input } = row("selected");
  const colleague = f.agents.create(input, f.agents.list().revision);
  const files = [f.path("workspace-onboarding-v1.json"), f.path("workspace-default-runtime-v1.json"), f.path("workspace-agents.json")];
  const retained = files.map(file => fs.readFileSync(file));
  f.host.selectAgent("client", f.id, colleague.agentId);
  assert.throws(() => f.host.setOnboarding("client", f.id, { ...progress(first), step: 2 }, first.revision), /view changed/);
  assert.throws(() => f.host.setDefaultRuntime("client", f.id, "codex", pref.revision), /view changed/);
  assert.throws(() => f.host.createAgentBatch("client", f.id, { runId: randomUUID(), rows: [row("refused")] }, f.agents.list().revision), /view changed/);
  files.forEach((file, index) => assert.deepEqual(fs.readFileSync(file), retained[index]));
});

test("G2 review N2: actual pending G1 migration cannot silently publish any row of a mixed batch", t => {
  const f = fixture(t); f.host.getPreferences();
  const primary = join(f.host.home, ".hara", "ui-preferences-v1.json"), backup = join(f.host.home, ".hara", "ui-preferences-v1-backup.json");
  const catalog = f.path("workspace-agents.json"), before = fs.readFileSync(catalog), revision = f.agents.list().revision;
  const implicit = row("implicit"); delete implicit.runtimeId;
  const input = { runId: randomUUID(), rows: [row("explicit"), implicit] };
  withPrivateStateLockSync(f.host.home, [], "ui-preferences-v1", () => {
    const held = [primary, backup].filter(file => fs.existsSync(file)).map(file => [file, file + ".review-held"]);
    for (const [file, hold] of held) fs.renameSync(file, hold);
    try {
      assert.throws(() => f.host.createAgentBatch("client", f.id, input, revision), /default.*unavailable/i);
      assert.deepEqual(fs.readFileSync(catalog), before);
      assert.equal(fs.existsSync(f.path("workspace-default-runtime-v1.json")), false);
      assert.equal(fs.existsSync(f.path("workspace-default-runtime-v1-backup.json")), false);
    } finally { for (const [file, hold] of held) fs.renameSync(hold, file); }
  });
  const retried = f.host.createAgentBatch("client", f.id, input, revision);
  assert.deepEqual(retried.results.map(result => result.status), ["created", "created"]);
  assert.equal(retried.revision, revision + 1); assert.equal(f.agents.list().agents.length, 3);
});

test("G2 review N2: committed implicit keys survive unreadable G1 and explicit rows never consult it", t => {
  const f = fixture(t), implicit = row("original"); delete implicit.runtimeId;
  const input = { runId: randomUUID(), rows: [implicit] };
  const saved = f.host.createAgentBatch("client", f.id, input, f.agents.list().revision);
  for (const name of ["workspace-default-runtime-v1.json", "workspace-default-runtime-v1-backup.json"]) fs.writeFileSync(f.path(name), "{damaged");
  const original = f.host.getDefaultRuntime.bind(f.host), read = t.mock.method(f.host, "getDefaultRuntime", original);
  assert.throws(() => original(f.id));
  const retried = f.host.createAgentBatch("client", f.id, input, saved.revision - 1);
  assert.equal(retried.results[0].status, "exists"); assert.equal(retried.results[0].agent.agentId, saved.results[0].agent.agentId);
  assert.equal(retried.revision, saved.revision);
  const reads = read.mock.callCount();
  const explicit = f.host.createAgentBatch("client", f.id, { runId: randomUUID(), rows: [row("explicit-ok")] }, saved.revision);
  assert.equal(explicit.results[0].status, "created"); assert.equal(read.mock.callCount(), reads);
});

test("G2 review N3: no available colleague engine returns runtime_unavailable without publication", t => {
  const f = fixture(t); f.host.getDefaultRuntime(f.id);
  const options = AgentRuntimeRegistry.prototype.options;
  t.mock.method(AgentRuntimeRegistry.prototype, "options", function() { return options.call(this).map(option => ({ ...option, available: false })); });
  const implicit = row("missing"); delete implicit.runtimeId;
  const file = f.path("workspace-agents.json"), before = fs.readFileSync(file), revision = f.agents.list().revision;
  const result = f.host.createAgentBatch("client", f.id, { runId: randomUUID(), rows: [implicit] }, revision);
  assert.equal(result.results[0].status, "failed"); assert.equal(result.results[0].reason, "runtime_unavailable");
  assert.equal(result.revision, revision); assert.deepEqual(fs.readFileSync(file), before);
});
