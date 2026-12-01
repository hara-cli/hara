import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { WorkspaceConversationStore } from "../dist/workspace/conversations.js";
import { WorkspaceRequestJournal } from "../dist/workspace/request-journal.js";
import { parseChatScheduleTime } from "../dist/workspace/chat-schedule.js";
import { decorateWorkspaceScopedTool } from "../dist/workspace/scoped-tool-binding.js";
import { parseWorkspaceQuestionDecision, requestsRecoveryContinuation, workspaceQuestionDecisionMessage, workspaceToolRecoveryChoices } from "../dist/workspace/question-decisions.js";
import { hostFixture, tools } from "./helpers/workspace-user-interaction.mjs";
import { fixture as colleagueRpcFixture } from "./helpers/workspace-colleague-rpc.mjs";

const failures = () => tools(["workspace_write", { path: "/denied-one", content: "test" }],
  ["workspace_write", { path: "../denied-two", content: "test" }]);
const done = { text: "Here is the evidence I could verify.", toolUses: [], stop: "end" };

function decide(fixture, questionId, raw, requestId = randomUUID(), clientId = "client") {
  const { workspace, host } = fixture;
  const decision = parseWorkspaceQuestionDecision(raw);
  return host.start(clientId, workspace.workspaceId, workspace.selectedAgentId, workspaceQuestionDecisionMessage(decision), requestId, true,
    undefined, undefined, { source: "ui", channel: "rpc", clientId },
    undefined, questionId, undefined, undefined, undefined, undefined, false, decision);
}

async function start(fixture) {
  const { workspace, host } = fixture;
  const run = await host.start("client", workspace.workspaceId, workspace.selectedAgentId, "Write the synthetic report", randomUUID());
  await host.wait(run.runId);
  return { runId: run.runId, conversation: host.snapshot(workspace.workspaceId, workspace.selectedAgentId).conversation };
}

test("recovery recognizes polite continuation in both idle messages and card answers", () => {
  for (const text of ["請繼續", "繼續吧！", "接著做", "繼續原任務", "请继续", "继续 吧", "接着做",
    "please continue", "Continue, please.", "keep going", "go on please", "Resume the previous task", "/continue"]) {
    assert.equal(requestsRecoveryContinuation(text), true, text);
    assert.equal(requestsRecoveryContinuation(text, "standalone"), true, text);
  }
  for (const text of ["繼續，請使用第二份報告", "继续，改用第二份报告", "Continue, use the second draft.",
    "Please continue by consulting the summary.", "keep going with the alternate report"]) {
    assert.equal(requestsRecoveryContinuation(text, "standalone"), false, text);
  }
  assert.equal(requestsRecoveryContinuation("/continue deploy", "standalone"), true);
});

test("recovery only recommends a known retryable read before the third attempt", () => {
  const transient = { retryable: true, attempts: 2, outcome: "failed" };
  const verify = { retryable: false, attempts: null, outcome: "unknown" };
  const choices = rows => workspaceToolRecoveryChoices(rows).map(row => row.action);
  assert.deepEqual(choices([transient]), ["retry", "change_approach", "skip_step", "stop"]);
  assert.deepEqual(choices([transient, transient]), ["change_approach", "retry_all", "skip_step", "stop"]);
  assert.deepEqual(choices([transient, verify]), ["check_outcome", "skip_step", "stop"]);
  assert.deepEqual(choices([{ ...transient, attempts: 3 }]), ["change_approach", "skip_step", "stop"]);
  assert.deepEqual(choices([{ ...transient, attempts: null }]), ["change_approach", "skip_step", "stop"]);
  assert.equal(workspaceToolRecoveryChoices([]), undefined);
  assert.deepEqual(workspaceToolRecoveryChoices([transient]).filter(row => row.recommended).map(row => row.action), ["retry"]);
  assert.throws(() => parseWorkspaceQuestionDecision({ kind: "tool_problem", action: "constructor" }));
  assert.throws(() => parseWorkspaceQuestionDecision({ kind: "tool_problem", action: "check_outcome", path: "target" }));
});

test("retrying the same scoped read refreshes its blocked card with a fresh answer id", async t => {
  const read = path => ["workspace_read", { path }];
  const a = hostFixture(t, n => n === 1 ? tools(read("first/report.txt"), read("./first/report.txt"))
    : n === 2 ? tools(read("first/report.txt")) : done);
  const jobTools = a.host.jobTools;
  let reads = 0;
  a.host.jobTools = function (...args) {
    return jobTools.apply(this, args).map(tool => tool.name !== "workspace_read" ? tool : decorateWorkspaceScopedTool(tool, {
      ...tool, async run() {
        reads++;
        throw Object.assign(new Error("synthetic read timeout"), { code: "ETIMEDOUT" });
      },
    }));
  };
  const { runId, conversation } = await start(a);
  const first = conversation.pendingQuestion;
  assert.equal(first.reason, "tool_problem");
  assert.match(first.displayId, /^[a-f0-9]{64}$/);
  assert.equal(first.failures[0].attempts, 2);
  assert.deepEqual(first.choices[0], { action: "retry", recommended: true });
  assert.equal(conversation.pendingInteractions.find(row => row.requestId === first.id)?.metadata.displayId, first.displayId);

  const retry = await decide(a, first.id, { kind: "tool_problem", action: "retry" });
  assert.equal(retry.runId, runId);
  await a.host.wait(runId);
  const current = a.host.snapshot(a.workspace.workspaceId, a.workspace.selectedAgentId).conversation;
  const second = current.pendingQuestion;
  assert.equal(a.turns.length, 2);
  assert.equal(reads, 3);
  assert.equal(second.reason, "tool_problem");
  assert.notEqual(second.id, first.id);
  assert.equal(second.displayId, first.displayId);
  assert.equal(second.failures[0].attempts, 3);
  assert.deepEqual(second.choices[0], { action: "change_approach", recommended: true });
  assert.equal(second.choices.some(choice => choice.action === "retry"), false);
  assert.equal(current.pendingInteractions.find(row => row.requestId === second.id)?.metadata.displayId, first.displayId);
  assert.doesNotMatch(JSON.stringify({ question: second, interactions: current.pendingInteractions }), /first\/report.txt|actionKey|synthetic read timeout/);
  await assert.rejects(decide(a, first.id, { kind: "tool_problem", action: "skip_step" }), /use the current question card/);
  await assert.rejects(decide(a, second.id, { kind: "tool_problem", action: "retry" }), /recovery is unavailable/);
});

test("checking an unknown outcome keeps the same run and cannot dispatch a write", async t => {
  const a = hostFixture(t, n => n === 1 ? failures() : n === 2
    ? tools(["workspace_write", { path: "must-not-exist", content: "test" }]) : done);
  const { runId, conversation } = await start(a);
  const q = conversation.pendingQuestion;
  assert.equal(q?.reason, "tool_problem", JSON.stringify(conversation.history));
  assert.equal(q.failures.length, 2);
  assert(q.failures.every(row => row.technicalCode === "thrown"));
  assert.equal(q.step, undefined);
  assert.deepEqual(q.choices.map(row => row.action), ["check_outcome", "skip_step", "stop"]);
  assert.deepEqual(conversation.pendingInteractions[0].metadata.choices, q.choices);
  await assert.rejects(decide(a, q.id, { kind: "tool_problem", action: "retry" }), /unavailable/);
  await assert.rejects(decide(a, q.id, { kind: "continue_with_assumption", assumption: "Unknown" }), /direct answer/);
  await assert.rejects(decide(a, q.id, { kind: "tool_problem", action: "check_outcome" }, randomUUID(), "unselected"), /another view/);
  assert.equal(a.turns.length, 1);
  const requestId = randomUUID(), decision = { kind: "tool_problem", action: "check_outcome" };
  const verified = await decide(a, q.id, decision, requestId);
  await a.host.wait(verified.runId);
  assert.equal(verified.runId, runId);
  assert(!a.turns[1].tools.some(tool => tool.name === "workspace_write"));
  assert.equal(existsSync(join(a.root, "project", a.workspace.workspaceId, "must-not-exist")), false);
  assert.equal((await decide(a, q.id, decision, requestId)).duplicate, true);
  await assert.rejects(decide(a, q.id, decision), /changed|no answer/);
});

function assertReadOnlyTurn(turn) {
  const names = turn.tools.map(tool => tool.name);
  assert(names.includes("workspace_read"));
  for (const name of ["workspace_write", "schedule_create", "agent_rename", "workspace_folder_request"]) {
    assert(!names.includes(name), `${name} must stay outside recovery`);
  }
}

function readConversation(a) {
  return new WorkspaceConversationStore(a.storage, a.workspace.selectedAgentId).read();
}

async function answer(a, questionId, message) {
  const { host, workspace } = a, clientId = "client";
  const receipt = await host.start(clientId, workspace.workspaceId, workspace.selectedAgentId, message, randomUUID(), true,
    undefined, undefined, { source: "ui", channel: "rpc", clientId }, undefined, questionId);
  await host.wait(receipt.runId);
}

test("A: failed read-only checks retain the unknown outcome across a later card and skip", async t => {
  const a = hostFixture(t, n => n === 1 ? failures() : n === 2
    ? tools(["workspace_read", { path: ".env" }], ["workspace_read", { path: ".env.local" }]) : done);
  const { runId, conversation } = await start(a);
  const first = conversation.pendingQuestion;
  assert.deepEqual(readConversation(a).recoveryRestriction, { runId, kind: "unknown_outcome" });
  await decide(a, first.id, { kind: "tool_problem", action: "check_outcome" });
  await a.host.wait(runId);

  const { pendingQuestion: second } = a.host.snapshot(a.workspace.workspaceId).conversation;
  assert.notEqual(first.id, second.id);
  assert.equal(second.failures.length, 2);
  assert(second.failures.every(failure => failure.action === "read" && failure.outcome === "failed"));
  assert.deepEqual(second.choices.map(choice => choice.action), ["check_outcome", "skip_step", "stop"]);
  await assert.rejects(decide(a, second.id, { kind: "tool_problem", action: "change_approach" }), /unavailable/);
  assert.equal(a.turns.length, 2);
  assert.equal((await decide(a, second.id, { kind: "tool_problem", action: "skip_step" })).runId, runId);
  await a.host.wait(runId);
  assertReadOnlyTurn(a.turns[1]);
  assertReadOnlyTurn(a.turns[2]);
  assert.deepEqual(readConversation(a).recoveryRestriction, { runId, kind: "unknown_outcome" });
});

for (const kind of ["unknown_outcome", "assumption"]) test(`B: ${kind} recovery stays read-only after disconnect, Host restart and retries`, async t => {
  const disconnected = { text: "", toolUses: [], stop: "error", errorMsg: "ECONNRESET" };
  const a = hostFixture(t, n => n === 1 ? kind === "unknown_outcome" ? failures()
    : tools(["ask_user", { question: "Which source should be used?" }]) : n <= 5 ? disconnected : done);
  const { runId, conversation } = await start(a);
  const decision = kind === "unknown_outcome" ? { kind: "tool_problem", action: "check_outcome" }
    : { kind: "continue_with_assumption", assumption: "Use the summary as provisional evidence." };
  await decide(a, conversation.pendingQuestion.id, decision);
  await a.host.wait(runId);
  assert.equal(a.host.snapshot(a.workspace.workspaceId).conversation.pendingQuestion, null);
  assert.deepEqual(readConversation(a).recoveryRestriction, { runId, kind });

  await a.host.close();
  const reopened = new LocalWorkspaceHost(a.root, a.options);
  const { workspaceId, selectedAgentId } = a.workspace, clientId = "client";
  try {
    reopened.select(clientId, workspaceId, reopened.list().revision);
    const automatic = { source: "automatic_retry", channel: "rpc", clientId };
    await assert.rejects(reopened.start(clientId, workspaceId, selectedAgentId, "Replay the original request", randomUUID(),
      false, undefined, undefined, automatic), /must resume/);
    const conversationalResume = kind === "unknown_outcome" ? "繼續吧" : "keep going";
    const resumeRequestId = randomUUID();
    const send = (message, requestId) => reopened.start(clientId, workspaceId, selectedAgentId, message, requestId,
      false, undefined, undefined, { source: "ui", channel: "rpc", clientId });
    for (const [message, requestId] of [["/continue", randomUUID()], [conversationalResume, resumeRequestId]]) {
      assert.equal((await send(message, requestId)).runId, runId);
      await reopened.wait(runId);
    }
    const retry = await reopened.start(clientId, workspaceId, selectedAgentId, "Retry from the saved task", randomUUID(),
      true, undefined, undefined, automatic);
    assert.equal(retry.runId, runId);
    await reopened.wait(runId);
    assert.equal(a.turns.length, 5);
    a.turns.slice(1).forEach(assertReadOnlyTurn);
    assert.deepEqual(readConversation(a).recoveryRestriction, { runId, kind });

    const fresh = await reopened.start(clientId, workspaceId, selectedAgentId, "Continue, draft a different synthetic report", randomUUID(),
      false, undefined, undefined, { source: "ui", channel: "rpc", clientId },
      undefined, undefined, undefined, undefined, undefined, undefined, true);
    await reopened.wait(fresh.runId);
    assert.notEqual(fresh.runId, runId);
    assert(a.turns[5].tools.some(tool => tool.name === "workspace_write"));
    assert.equal(readConversation(a).recoveryRestriction, undefined);
    assert.deepEqual(await send(conversationalResume, resumeRequestId), { runId, duplicate: true });
    assert.equal(a.turns.length, 6);
  } finally { await reopened.close(); }
});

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
