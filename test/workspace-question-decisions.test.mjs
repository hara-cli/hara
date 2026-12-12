import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { decorateWorkspaceScopedTool } from "../dist/workspace/scoped-tool-binding.js";
import { parseWorkspaceQuestionDecision, requestsRecoveryContinuation, workspaceToolRecoveryChoices } from "../dist/workspace/question-decisions.js";
import { hostFixture, tools } from "./helpers/workspace-user-interaction.mjs";
import { assertReadOnlyTurn, decide, done, failures, readConversation, start } from "./helpers/workspace-question-decisions.mjs";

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
