import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { WorkspaceRequestJournal } from "../dist/workspace/request-journal.js";
import { parseChatScheduleTime } from "../dist/workspace/chat-schedule.js";
import { hostFixture, tools } from "./helpers/workspace-user-interaction.mjs";
import { fixture as colleagueRpcFixture } from "./helpers/workspace-colleague-rpc.mjs";
import { answer, assertReadOnlyTurn, decide, done, failures, readConversation, start } from "./helpers/workspace-question-decisions.mjs";

test("card choices and continuation retain read-only recovery until a substantive answer", async t => {
  const suggested = "Use the existing summary";
  const a = hostFixture(t, n => {
    if (n === 1) return failures();
    if (n === 2) return tools(["ask_user", { question: "Which existing material should I consult?", options: [suggested, "Use the log"] }]);
    if (n <= 6) return tools(["ask_user", { question: "What should I do after checking the available material?" }]);
    return done;
  });
  const { runId, conversation } = await start(a);
  await decide(a, conversation.pendingQuestion.id, { kind: "tool_problem", action: "check_outcome" });
  await a.host.wait(runId);
  const current = () => a.host.snapshot(a.workspace.workspaceId).conversation.pendingQuestion;
  assert(current().options.includes(suggested));
  await answer(a, current().id, suggested);
  assertReadOnlyTurn(a.turns[2]);
  assert.equal(readConversation(a).recoveryRestriction.kind, "unknown_outcome");
  for (const continuation of ["請繼續", "接着做", "continue please"]) {
    await answer(a, current().id, continuation);
    assertReadOnlyTurn(a.turns.at(-1));
    assert.deepEqual(readConversation(a).recoveryRestriction, { runId, kind: "unknown_outcome" });
  }
  await answer(a, current().id, "Continue, use the second report to prepare a separate summary.");
  assert.equal(readConversation(a).recoveryRestriction, undefined);
  assert(a.turns.at(-1).tools.some(tool => tool.name === "workspace_write"));
});

test("delegation and Host schedules preserve a colleague's retained read-only conversation", async t => {
  let colleagueId;
  const a = hostFixture(t, n => {
    if (n === 1) return failures();
    if (n === 2) return { text: "", toolUses: [], stop: "error", errorMsg: "ECONNRESET" };
    if (n === 3) return tools(["agent_contact", { agentId: colleagueId, task: "Please continue with the synthetic notes" }]);
    return done;
  });
  const { workspaceId, selectedAgentId } = a.workspace;
  const context = a.host.context(workspaceId), agents = context.resources.agents;
  const colleague = agents.create({ username: "recovery", profile: { displayName: "Recovery fixture", title: "Fixture analyst" },
    runtimeId: "pi", permissionTier: "controlled" }, agents.list().revision);
  colleagueId = colleague.agentId;
  const child = { ...a, workspace: { ...a.workspace, selectedAgentId: colleagueId } };
  a.host.selectAgent("client", workspaceId, colleagueId);
  const initial = await start(child);
  await decide(child, initial.conversation.pendingQuestion.id, { kind: "tool_problem", action: "check_outcome" });
  await a.host.wait(initial.runId);
  const retained = readConversation(child);
  assert.equal(retained.recoveryRestriction?.runId, initial.runId);

  a.host.selectAgent("client", workspaceId, selectedAgentId);
  const parent = await start(a);
  const result = parent.conversation.history.flatMap(row => row.role === "tool" ? row.results : [])
    .find(row => row.name === "agent_contact");
  assert(result?.isError);
  assert.match(result.content, /Workspace read-only recovery/u);
  assert.deepEqual(readConversation(child), retained);

  const count = a.turns.length, now = Date.now();
  const scheduleId = "recovery-fixture";
  context.features.saveSchedule({ id: scheduleId, name: "Synthetic check", task: "請繼續 整理報告",
    agentId: colleagueId, schedule: parseChatScheduleTime({ delay_seconds: 10 }, now, "UTC").schedule, enabled: true }, context.features.list().revision);
  await a.host.tickSchedules(now + 20_000);
  const receipt = context.scheduler.list().runs.find(row => row.scheduleId === scheduleId);
  assert.deepEqual([receipt.state, receipt.reason, receipt.runId], ["blocked", "read_only_recovery", null]);
  assert.equal(a.turns.length, count);
  assert.deepEqual(readConversation(child), retained);
});

test("stopping retains history and leaves no resumable attempt or provider call", async t => {
  const a = hostFixture(t, failures);
  const { runId, conversation } = await start(a);
  assert(conversation.pendingQuestion, JSON.stringify(conversation.history));
  assert.equal((await decide(a, conversation.pendingQuestion.id, { kind: "tool_problem", action: "stop" })).runId, runId);
  const { workspace: ws } = a;
  const after = a.host.snapshot(ws.workspaceId).conversation;
  assert.equal(after.state, "cancelled");
  assert.equal(after.pendingQuestion, null);
  assert.equal(after.recoveryQuestion, null);
  assert.equal(after.resumeAdmission.allowed, false);
  assert(after.history.some(row => row.role === "user" && row.content === "Write the synthetic report"));
  await assert.rejects(a.host.start("client", ws.workspaceId, ws.selectedAgentId, "/continue", randomUUID(), true), /task was stopped/);
  assert.equal(a.turns.length, 1);
});

test("an explicit assumption is retained with the question and gives no write authority", async t => {
  const a = hostFixture(t, n => {
    if (n === 1) return tools(["workspace_memory_search", { query: "Private synthetic query" }]);
    if (n === 2) return tools(["ask_user", { question: "Which source should be used?", options: ["March roster", "April roster"],
      checked: [{ query: "forged", source: "forged", result: "resolved" }] }]);
    return done;
  });
  const { runId, conversation } = await start(a);
  assert.equal(conversation.pendingQuestion.canContinueWithAssumption, true);
  assert.equal(conversation.pendingQuestion.missing, "Which source should be used?");
  assert.match(conversation.pendingQuestion.why, /decision from you/);
  assert.deepEqual(conversation.pendingQuestion.optionDetails, [{ label: "March roster" }, { label: "April roster" }]);
  const checked = [{ source: "workspace_memory_search", query: null, result: "missing" }];
  assert.deepEqual(conversation.pendingQuestion.checked, checked);
  assert.deepEqual(conversation.pendingInteractions[0].metadata.checked, checked);
  const continued = await decide(a, conversation.pendingQuestion.id, { kind: "continue_with_assumption", assumption: "The March roster is provisional." });
  await a.host.wait(continued.runId);
  assert.equal(continued.runId, runId);
  assert(a.turns[2].history.some(row => row.role === "user" && row.content.includes("The March roster is provisional.")));
  assert(!a.turns[2].tools.some(tool => tool.name === "workspace_write"));
  assert.equal(a.host.snapshot(a.workspace.workspaceId).conversation.pendingQuestion, null);
});

test("the decision RPC requires the current resource generation, selected view and typed input", async t => {
  const a = await colleagueRpcFixture(t);
  const agentId = a.a.agentId;
  const selected = await a.select(agentId);
  const agent = selected.agents.find(row => row.agentId === agentId);
  await a.rpc("workspace.agents.setPermissionTier", { ...a.scope, agentId, permissionTier: "controlled",
    agentEpoch: agent.agentEpoch, configRevision: agent.configRevision });
  a.setAction({ name: "ask_user", input: { question: "Which source should be used?" } });
  const first = await a.send("Summarize the report");
  const q = (await a.settle()).conversation.pendingQuestion;
  assert(q);
  const decide = overrides => a.rpc("workspace.session.decide", { ...a.scope, agentId,
    questionId: q.id, requestId: randomUUID(),
    decision: { kind: "continue_with_assumption", assumption: "Use the available summary." }, ...overrides });
  await assert.rejects(decide({ expectedGeneration: randomUUID() }), /generation|binding|refresh|resource/i);
  await assert.rejects(decide({ decision: { kind: "continue_with_assumption", assumption: "Use it", approved: true } }), /decision/i);
  await a.select(a.b.agentId);
  await assert.rejects(decide({}), /another view/);
  await a.select(agentId);
  a.setAction(null);
  assert.equal((await decide({})).runId, first.runId);
  const saved = (await a.settle()).conversation;
  assert.equal(saved.pendingQuestion, null);
  assert.deepEqual(saved.recoveryRestriction, { runId: first.runId, kind: "assumption" });
  const release = { ...a.scope, agentId, runId: first.runId,
    expectedRevision: saved.revision, requestId: randomUUID(), approved: true };
  await assert.rejects(a.rpc("workspace.session.releaseReadOnly", { ...release, approved: false }), /read-only release/i);
  await assert.rejects(a.rpc("workspace.session.releaseReadOnly", { ...release, expectedGeneration: randomUUID() }), /generation|binding|refresh|resource/i);
  await a.select(a.b.agentId);
  await assert.rejects(a.rpc("workspace.session.releaseReadOnly", release), /current private Workspace view/i);
  await a.select(agentId);
  assert.deepEqual(await a.rpc("workspace.session.releaseReadOnly", release),
    { state: "released", requestId: release.requestId, runId: first.runId, duplicate: false });
  const after = (await a.read(agentId)).conversation;
  assert.equal(after.recoveryRestriction, undefined);
  assert.deepEqual(after.history, saved.history);
  assert.deepEqual(after.runUsage, saved.runUsage);
});

test("releasing a stopped task's read-only restriction commits an idempotent receipt without answering or replaying", async t => {
  const a = hostFixture(t, n => n === 1 ? failures() : done);
  const { runId, conversation } = await start(a);
  await decide(a, conversation.pendingQuestion.id, { kind: "tool_problem", action: "stop" });
  const ws = a.workspace.workspaceId, agentId = a.workspace.selectedAgentId;
  const before = readConversation(a), host = a.host;
  const origin = { source: "ui", channel: "rpc", clientId: "client" };
  const params = { runId, expectedRevision: before.revision, requestId: randomUUID() };
  const release = input => host.releaseReadOnlyRecovery(ws, agentId, input, origin, () => {});
  assert.deepEqual(before.recoveryRestriction, { runId, kind: "unknown_outcome" });
  assert.throws(() => release({ ...params, runId: randomUUID() }), /changed/);
  assert.throws(() => release({ ...params, expectedRevision: before.revision - 1 }), /changed/);
  const settle = WorkspaceRequestJournal.prototype.settle;
  WorkspaceRequestJournal.prototype.settle = () => { throw new Error("synthetic receipt transport loss"); };
  try { assert.throws(() => release(params), /synthetic receipt transport loss/); }
  finally { WorkspaceRequestJournal.prototype.settle = settle; }
  const after = readConversation(a);
  assert.equal(after.recoveryRestriction, undefined);
  for (const key of ["history", "attempt", "task", "usage", "runUsage"]) assert.deepEqual(after[key], before[key]);
  assert.equal(a.turns.length, 1);
  await host.close();
  const reopened = new LocalWorkspaceHost(a.root, a.options);
  try {
    reopened.select("client", ws, reopened.list().revision);
    const receipt = reopened.requestReceipt(ws, agentId, params.requestId);
    assert.equal(receipt.state, "accepted");
    assert.equal(receipt.reason, "read_only_released");
    assert.deepEqual(reopened.releaseReadOnlyRecovery(ws, agentId, params, origin, () => {}),
      { state: "released", requestId: params.requestId, runId, duplicate: true });
    assert.throws(() => reopened.releaseReadOnlyRecovery(ws, agentId, { ...params, expectedRevision: after.revision }, origin, () => {}), /another request/);
    assert.throws(() => reopened.releaseReadOnlyRecovery(ws, agentId, { ...params, expectedRevision: after.revision, requestId: randomUUID() }, origin, () => {}), /changed/);
    assert.equal(reopened.snapshot(ws).conversation.resumeAdmission.allowed, false);
    assert.equal(a.turns.length, 1);
  } finally { await reopened.close(); }
});
