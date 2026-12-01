import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { WorkspaceConversationStore } from "../dist/workspace/conversations.js";
import { WorkspaceUserInteraction } from "../dist/workspace/user-interaction.js";

import { hostFixture, tools, lookup } from "./helpers/workspace-user-interaction.mjs";

test("Jeff's Vera memory request reaches the provider after two unavailable context lookups", async t => {
  const message = "就是nanhara有一個vera或者是負責seo，aso,你那個項目找一下codex和cloude的相關記憶";
  const a = hostFixture(t, (n, args) => {
    if (n === 1) return tools(["workspace_memory_search", { query: "codex" }], ["workspace_memory_search", { query: "cloude" }]);
    if (n === 2) return tools(lookup("unknown SEO reference"), lookup("unknown ASO reference"));
    assert.equal(n, 3);
    const latest = args.history.findLast(row => row.role === "tool");
    assert.deepEqual(latest.results.map(row => JSON.parse(row.content).status), ["unavailable", "unavailable"]);
    return { text: "I could not verify the requested memories from the sources I can read.", toolUses: [], stop: "end" };
  });
  const accepted = await a.host.start("client", a.workspace.workspaceId, a.workspace.selectedAgentId, message, randomUUID());
  await a.host.wait(accepted.runId);
  const view = a.host.snapshot(a.workspace.workspaceId).conversation;
  assert.equal(a.turns.length, 3);
  assert.equal(view.pendingQuestion, null);
  assert.equal(view.runUsage.toolCalls, 4);
});

test("a saved legacy miss is hidden and an explicit continuation keeps the run without inventing an answer", async t => {
  const a = hostFixture(t, n => n === 1 ? tools(["ask_user", { question: "What was the target?" }])
    : { text: "I can continue with what I found.", toolUses: [], stop: "end" });
  const agent = a.workspace.selectedAgentId, ws = a.workspace.workspaceId;
  const accepted = await a.host.start("client", ws, agent, "Find the missing context", randomUUID());
  await a.host.wait(accepted.runId);
  const store = new WorkspaceConversationStore(a.storage, agent), before = store.read();
  const oldInteraction = new WorkspaceUserInteraction(a.storage, before.task.workspaceRunBinding, before.task.id, "en");
  const previous = oldInteraction.question();
  oldInteraction.answer(previous.id);
  const legacy = oldInteraction.request("lookup_missing", previous.question);
  assert.equal(before.task.checkpoint.blockReason, legacy.question);
  await a.host.close();
  const reopened = new LocalWorkspaceHost(a.root, a.options);
  try {
    const retained = reopened.snapshot(ws).conversation;
    assert.equal(retained.pendingQuestion, null);
    assert.deepEqual(retained.pendingInteractions, []);
    assert.equal(oldInteraction.retainedQuestion().id, legacy.id);
    assert.equal(a.turns.length, 1);
    const save = WorkspaceConversationStore.prototype.save;
    WorkspaceConversationStore.prototype.save = function(revision, value, ...args) {
      if (this.agentId === agent && value.attempt?.state === "running") throw new Error("synthetic conversation save failure");
      return save.call(this, revision, value, ...args);
    };
    try {
      await assert.rejects(reopened.start("client", ws, agent, "/continue", randomUUID(), true), /synthetic conversation save failure/);
    } finally {
      WorkspaceConversationStore.prototype.save = save;
    }
    assert.equal(oldInteraction.retainedQuestion().id, legacy.id);
    assert.equal(store.read().task.checkpoint.blockReason, legacy.question);
    assert.equal(reopened.snapshot(ws).conversation.pendingQuestion, null);
    assert.equal(a.turns.length, 1);
    const reply = await reopened.start("client", ws, agent, "/continue", randomUUID(), true);
    await reopened.wait(reply.runId);
    const after = reopened.snapshot(ws).conversation;
    assert.equal(reply.runId, accepted.runId); assert.equal(after.taskId, before.task.id);
    assert.equal(after.pendingQuestion, null); assert.equal(a.turns.length, 2);
    assert.notEqual(store.read().task.checkpoint?.blockReason, legacy.question);
    assert(!(store.read().task.decisions ?? []).some(decision => decision.callId === legacy.id));
    assert.deepEqual(oldInteraction.decision(legacy.id), { requestId: legacy.id, dismissed: true, reason: "superseded" });
  } finally { await reopened.close(); }
});

test("three parallel lookups finish while their sibling write remains separately gated", async t => {
  const a = hostFixture(t, n => n === 1
    ? tools(lookup("unknown-one"), lookup("unknown-two"), lookup("unknown-three"), ["workspace_write", { path: "must-not-exist.txt", content: "synthetic" }])
    : { text: "No matches.", toolUses: [], stop: "end" });
  const run = await a.host.start("client", a.workspace.workspaceId, a.workspace.selectedAgentId, "Find missing context", randomUUID()); await a.host.wait(run.runId);
  const result = a.host.snapshot(a.workspace.workspaceId).conversation;
  assert.equal(a.turns.length, 2); assert.equal(result.runUsage.toolCalls, 3); assert.equal(result.pendingQuestion, null);
  assert.equal(fs.existsSync(join(a.root, "project", a.workspace.workspaceId, "must-not-exist.txt")), false);
});

test("ordinary no-memory greeting runs without a false question", async t => {
  const a = hostFixture(t, () => ({ text: "Hello", toolUses: [], stop: "end" }));
  const run = await a.host.start("client", a.workspace.workspaceId, a.workspace.selectedAgentId, "Hello", randomUUID()); await a.host.wait(run.runId);
  assert.equal(a.turns.length, 1); assert.equal(a.host.snapshot(a.workspace.workspaceId).conversation.pendingQuestion, null);
});

test("startup supplies an unresolved colleague as data and lets the provider choose what to do", async t => {
  const a = hostFixture(t, (n, args) => {
    assert.equal(n, 1);
    assert.match(JSON.stringify([args.system, args.history]), /referenceLookup.*UnknownColleague.*unavailable/);
    return { text: "I cannot verify that colleague.", toolUses: [], stop: "end" };
  });
  const run = await a.host.start("client", a.workspace.workspaceId, a.workspace.selectedAgentId, "Where is UnknownColleague", randomUUID()); await a.host.wait(run.runId);
  const view = a.host.snapshot(a.workspace.workspaceId).conversation;
  assert.equal(a.turns.length, 1); assert.equal(view.pendingQuestion, null);
});


test("absent file reads reach the provider as observed exists=false", async t => {
  const a = hostFixture(t, (n, args) => {
    if (n === 1) return tools(["workspace_read", { path: "absent-one.txt" }], ["workspace_read", { path: "absent-two.txt" }], ["workspace_read", { path: "absent-three.txt" }]);
    assert.deepEqual(args.history.findLast(row => row.role === "tool").results.map(row => JSON.parse(row.content).exists), [false, false, false]);
    return { text: "Those files were absent.", toolUses: [], stop: "end" };
  });
  const run = await a.host.start("client", a.workspace.workspaceId, a.workspace.selectedAgentId, "Locate the requested file", randomUUID()); await a.host.wait(run.runId);
  const view = a.host.snapshot(a.workspace.workspaceId).conversation;
  assert.equal(view.pendingQuestion, null); assert.equal(view.runUsage.toolCalls, 3); assert.equal(a.turns.length, 2);
});

test("two attempted external reads report the permission limit instead of opening a generic card", async t => {
  const a = hostFixture(t, (n, args) => {
    if (n === 1) return tools(["workspace_read", { path: "/synthetic/unauthorized/first.txt" }],
      ["workspace_read", { path: "../unauthorized/second.txt" }]);
    const results = args.history.findLast(row => row.role === "tool").results;
    assert.equal(results.length, 2);
    assert(results.every(row => row.isError && row.content.includes("need authorization for that folder")));
    return { text: "我沒有該資料夾的讀取權限，需要先取得授權。", toolUses: [], stop: "end" };
  });
  const run = await a.host.start("client", a.workspace.workspaceId, a.workspace.selectedAgentId, "查一下這個專案", randomUUID());
  await a.host.wait(run.runId);
  assert.equal(a.turns.length, 2);
  assert.equal(a.host.snapshot(a.workspace.workspaceId).conversation.pendingQuestion, null);
});

test("folder permission denial does not reset or appear among actual tool_problem failures", async t => {
  const a = hostFixture(t, n => n === 1 ? tools(
    ["workspace_write", { path: "/synthetic/disallowed-one.txt", content: "x" }],
    ["workspace_read", { path: "/synthetic/unauthorized/first.txt" }],
    ["workspace_write", { path: "../disallowed-two.txt", content: "x" }],
  ) : { text: "No further work", toolUses: [], stop: "end" });
  const run = await a.host.start("client", a.workspace.workspaceId, a.workspace.selectedAgentId, "Write the synthetic report", randomUUID());
  await a.host.wait(run.runId);
  const { pendingQuestion } = a.host.snapshot(a.workspace.workspaceId).conversation;
  assert.equal(a.turns.length, 1);
  assert.equal(pendingQuestion?.reason, "tool_problem");
  assert.deepEqual(pendingQuestion.failures.map(row => row.tool), ["workspace_write", "workspace_write"]);
  assert.deepEqual(pendingQuestion.failures.map(row => row.call), [1, 3]);
});
