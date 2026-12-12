import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WorkspaceFolderAccess } from "../dist/workspace/folder-access.js";
import { WorkspaceFolderChangedError } from "../dist/workspace/folder-grants.js";
import { cap, done, fixture, liveCap, mac, until } from "./helpers/workspace-folder-access.mjs";

test("a changed folder reuses the original request's trust policy when preparing a replacement card", async () => {
  const candidate = "/synthetic/project";
  const checks = [];
  const access = new WorkspaceFolderAccess({
    agentId: "fixture",
    signal: new AbortController().signal,
    assertController() {},
    changed() {},
    store: {
      prepare(path, { allowEngineMemory }) {
        assert.equal(path, candidate);
        checks.push(allowEngineMemory);
        return { path };
      },
      confirm() { throw new WorkspaceFolderChangedError(); },
    },
  });
  try {
    const pending = access.ask(candidate);
    const initial = access.card();
    assert.equal(initial.source.kind, "unverified_context");
    assert.deepEqual(access.respond(initial.id, "allow_kept"), { state: "review" });
    const replacement = access.card();
    assert.notEqual(replacement.id, initial.id);
    assert.equal(replacement.source.kind, "unverified_context");
    assert.deepEqual(checks, [false, false]);
    access.close();
    assert.equal((await pending).state, "closed");
  } finally {
    access.close();
  }
});

test("only the originating view can approve; a new folder requires fresh review and task grants disappear", mac, async t => {
  const a = await fixture(t);
  const card = await until(a.card);
  assert.deepEqual(card.source, { kind: "user_message", messageId: a.messageId });
  assert.equal(card.path, a.first);
  assert.deepEqual(card.choices, ["allow_task", "allow_kept", "change_folder", "decline"]);
  assert.equal(a.observed.length, 1);
  const waiting = await until(() => a.rpc.traces.find(frame => frame.waitingFor === "folder_access"));
  assert.equal(waiting.report.runId, a.run.runId);
  assert.equal(waiting.phase, "waiting");
  assert.equal(waiting.steps, 1);
  assert.equal(JSON.stringify(waiting).includes(a.first), false);
  assert.equal((await a.get(a.rpc, a.agent.agentId)).conversation.liveTrace?.report.runId, a.run.runId);
  await assert.rejects(a.rpc("workspace.session.send", { ...a.view, requestId: randomUUID(), message: "可以" }), /still running/);
  await assert.rejects(a.respond(card.id, "allow_task", { path: a.second }), /unsupported/);
  const foreign = await a.connect();
  await foreign("initialize", { token: a.handle.token, clientCapabilities: [cap, liveCap] });
  await a.select(foreign, a.agent.agentId);
  const foreignSnapshot = (await a.get(foreign, a.agent.agentId)).conversation;
  assert.equal(foreignSnapshot.folderAccessRequest, undefined);
  assert.equal(foreignSnapshot.liveTrace, undefined);
  await assert.rejects(a.respond(card.id, "allow_kept", {}, foreign), /another view/);
  assert.deepEqual((await a.list()).grants, []);
  const credentialFolder = join(a.home, "fixture-only");
  const alias = join(a.home, "selected-alias");
  mkdirSync(credentialFolder, { mode: 0o700 });
  symlinkSync(credentialFolder, alias, "dir");
  for (const path of [credentialFolder, alias]) {
    await assert.rejects(a.respond(card.id, "change_folder", { path }), {
      message: "Workspace folder selection may expose credentials",
    });
    assert.deepEqual(await a.card(), card);
  }
  assert(a.rpc.traces.every(frame => !JSON.stringify(frame).includes(credentialFolder)));
  assert.deepEqual(await a.respond(card.id, "change_folder", { path: a.second }), { state: "review" });
  const replacement = await until(a.card);
  assert.notEqual(replacement.id, card.id);
  assert.equal(replacement.source.kind, "folder_picker");
  assert.equal(replacement.path, a.second);
  assert.deepEqual((await a.list()).grants, []);
  await assert.rejects(a.respond(card.id, "allow_task"), /changed/);
  assert.deepEqual(await a.respond(replacement.id, "allow_task"), { state: "granted" });
  await a.settle();
  const terminal = await until(() => a.rpc.traces.find(frame => frame.phase === "settled"));
  assert.equal(terminal.report.runId, a.run.runId);
  assert.equal(terminal.steps, 2);
  assert.equal(JSON.stringify(terminal).includes("Private synthetic second file"), false);
  assert.deepEqual(foreign.traces, []);
  assert(a.observed.some(row => JSON.stringify(row.history).includes("Private synthetic second file")));
  assert(a.observed.every(row => !JSON.stringify(row.history).includes("Private synthetic first file")));
  assert(a.observed.every(({ tools, history }) => !JSON.stringify({ tools, history }).includes(a.second)));
  const choice = a.observed[1].history.findLast(row => row.role === "tool").results
    .find(row => row.name === "workspace_folder_request");
  assert.equal(JSON.parse(choice.content).label, "second");
  assert.deepEqual((await a.list()).grants, []);
  await assert.rejects(a.respond(replacement.id, "allow_kept"), /another view|changed/);
});

test("a pending send keeps live trace bound to the view before credential resolution", mac, async t => {
  const firstTurn = Promise.withResolvers();
  let a;
  let running;
  try {
    a = await fixture(t, {
      firstTurnGate: firstTurn.promise,
      async beforeAdmission({ rpc, view, mainId }) {
        await rpc("workspace.agent.select", { ...view, agentId: mainId });
        await rpc("workspace.agent.select", view);
      },
    });
    await until(() => a.observed.length > 0);
    running = (await a.get(a.rpc, a.agent.agentId)).conversation;
  } finally {
    firstTurn.resolve();
  }
  await a.settle();
  const settled = (await a.get(a.rpc, a.agent.agentId)).conversation;
  assert.equal(running.state, "running");
  assert.equal(settled.runId, a.run.runId);
  assert.deepEqual({
    snapshot: running.liveTrace?.report.runId,
    notifications: a.rpc.traces.filter(trace => trace.report.runId === a.run.runId).map(trace => trace.phase),
  }, { snapshot: undefined, notifications: [] });
  assert(settled.history.some(row => row.role === "assistant" && row.text === done.text));
});

test("a replaced folder issues a new review and a checked remembered grant survives the attempt", mac, async t => {
  const a = await fixture(t);
  const card = await until(a.card);
  renameSync(a.first, join(a.home, "old"));
  mkdirSync(a.first, { mode: 0o700 });
  writeFileSync(join(a.first, "notes.txt"), "Verified synthetic replacement");
  assert.deepEqual(await a.respond(card.id, "allow_kept"), { state: "review" });
  assert.deepEqual((await a.list()).grants, []);
  const updated = await until(a.card);
  assert.notEqual(updated.id, card.id);
  await assert.rejects(a.respond(card.id, "allow_kept"), /changed/);
  await a.respond(updated.id, "allow_kept");
  await a.settle();
  assert(a.observed.some(row => JSON.stringify(row.history).includes("Verified synthetic replacement")));
  const [grant] = (await a.list()).grants;
  assert.equal(grant.source, "request");
  assert.equal(grant.lifetime, "kept");
  assert.equal(grant.access, "read");
});

test("a one-task folder grant cannot hand credential-bearing contents to the provider", mac, async t => {
  const a = await fixture(t);
  const card = await until(a.card);
  writeFileSync(join(a.first, "notes.txt"), "protected fixture-only value");
  await a.respond(card.id, "allow_task");
  await a.settle();
  const frame = a.observed.at(-1).history.findLast(row => row.role === "tool");
  assert.match(frame.results[0].content, /read refused because the file may contain credentials/);
  assert(a.observed.every(({ history }) => !JSON.stringify(history).includes("protected fixture-only value")));
  assert.deepEqual((await a.list()).grants, []);
});
