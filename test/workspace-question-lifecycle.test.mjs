import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { hostFixture, tools } from "./helpers/workspace-user-interaction.mjs";

const origin = { source: "ui", channel: "rpc", clientId: "client" };
const done = { text: "Using Markdown.", toolUses: [], stop: "end" };
const ask = delivery => tools(["ask_user", { question: "Which format?", options: ["PDF", "Markdown"], ...(delivery ? { delivery } : {}) }]);
const reopened = f => {
  const host = new LocalWorkspaceHost(f.root, f.options);
  host.select("client", f.workspace.workspaceId, host.list().revision);
  return host;
};
const start = (host, { workspaceId, selectedAgentId }, text, { resume = false, questionId, fresh = false } = {}) =>
  host.start("client", workspaceId, selectedAgentId, text, randomUUID(), resume, undefined, undefined,
    origin, undefined, questionId, undefined, undefined, undefined, undefined, fresh);

test("an ordinary question is the same unanswered request after 26 hours and a Host restart", async t => {
  const f = hostFixture(t, turn => turn === 1 ? ask() : done), { workspaceId } = f.workspace;
  const run = await start(f.host, f.workspace, "Prepare a fixture report");
  await f.host.wait(run.runId);
  const original = f.host.snapshot(workspaceId).conversation.pendingQuestion;
  assert(original && original.reason === "explicit");
  assert.equal(f.turns.length, 1);
  await f.host.close();
  const later = Date.now() + 26 * 60 * 60 * 1000;
  t.mock.method(Date, "now", () => later);
  const host = reopened(f);
  try {
    const snapshot = host.snapshot(workspaceId).conversation;
    assert.equal(snapshot.state, "awaiting_user");
    assert.equal(snapshot.pendingQuestion.id, original.id);
    assert.equal(snapshot.pendingInteractions[0].expiresAt, undefined);
    assert.equal(snapshot.closedInteractions, undefined);
    await assert.rejects(() => start(host, f.workspace, "Markdown"), /specific answer/);
    await assert.rejects(() => start(host, f.workspace, "Markdown", { resume: true, questionId: randomUUID() }), /specific answer|question changed/);
    assert.equal(f.turns.length, 1, "opening a new Host and typing a plain message do not answer the card");
    const reply = await start(host, f.workspace, "Markdown", { resume: true, questionId: original.id });
    assert.equal(reply.runId, run.runId);
    await host.wait(reply.runId);
    assert.equal(f.turns.length, 2);
    assert.equal(host.snapshot(workspaceId).conversation.pendingQuestion, null);
  } finally { await host.close(); }
});

test("async questions survive an interrupted attempt and a saved answer waits for an explicit continuation", async t => {
  const f = hostFixture(t, turn => turn === 1 ? ask("async") : done);
  const { workspaceId, selectedAgentId: agentId } = f.workspace;
  const makeProvider = f.options.providerFactory, entered = Promise.withResolvers();
  let interrupted = false;
  f.options.providerFactory = (connection, binding) => {
    const provider = makeProvider(connection, binding);
    return { ...provider, async turn(args) {
      if (f.turns.length === 1 && !interrupted) {
        interrupted = true;
        entered.resolve();
        if (!args.signal.aborted) await once(args.signal, "abort");
        return { text: "", toolUses: [], stop: "error", errorMsg: "interrupted" };
      }
      return provider.turn(args);
    } };
  };
  const run = await start(f.host, f.workspace, "Prepare a fixture report");
  await entered.promise;
  const pending = f.host.snapshot(workspaceId).conversation.pendingInteractions[0];
  assert.equal(pending.delivery, "async");
  await f.host.close();
  const later = Date.now() + 26 * 60 * 60 * 1000;
  t.mock.method(Date, "now", () => later);
  const host = reopened(f);
  try {
    const snapshot = host.snapshot(workspaceId).conversation;
    assert.equal(snapshot.pendingInteractions[0].requestId, pending.requestId);
    assert.throws(() => host.answerAsyncQuestion("another-view", workspaceId, agentId, pending.requestId, "PDF"), /another view/);
    assert.deepEqual(host.answerAsyncQuestion("client", workspaceId, agentId, pending.requestId, "Markdown please"), { accepted: true });
    assert.throws(() => host.answerAsyncQuestion("client", workspaceId, agentId, pending.requestId, "PDF"), /answered/);
    assert.equal(f.turns.length, 1);
    const reply = await start(host, f.workspace, "/continue", { resume: true });
    assert.equal(reply.runId, run.runId);
    await host.wait(reply.runId);
    assert.equal(f.turns.length, 2);
    assert(f.turns[1].history.some(row => row.role === "user" && row.content.includes("Markdown please")));
    assert.deepEqual(host.snapshot(workspaceId).conversation.pendingInteractions, []);
  } finally { await host.close(); }
});

for (const stop of [true, false]) test(`an unanswered question leaves a closed row when ${stop ? "the waiting task is stopped" : "a new task replaces it"}`, async t => {
  const f = hostFixture(t, turn => turn === 1 ? ask() : done), { workspaceId, selectedAgentId: agentId } = f.workspace;
  const run = await start(f.host, f.workspace, "Prepare a fixture report");
  await f.host.wait(run.runId);
  const pending = f.host.snapshot(workspaceId).conversation.pendingQuestion;
  if (stop) {
    f.host.cancel(workspaceId, agentId, run.runId, "client");
    assert.equal(f.turns.length, 1);
    assert.equal(f.host.snapshot(workspaceId).conversation.resumeAdmission.allowed, false);
  } else {
    const successor = await start(f.host, f.workspace, 'Reply "Using Markdown."', { fresh: true });
    await f.host.wait(successor.runId);
  }
  await f.host.close();
  const host = reopened(f);
  try {
    const snapshot = host.snapshot(workspaceId).conversation;
    assert.equal(snapshot.pendingQuestion, null);
    assert.deepEqual(snapshot.pendingInteractions, []);
    assert.deepEqual(snapshot.closedInteractions, [{ requestId: pending.id, kind: "ask_user_question", runId: run.runId,
      taskId: pending.taskId, outcome: stop ? "aborted" : "run_ended" }]);
    await assert.rejects(() => start(host, f.workspace, "Markdown", { resume: true, questionId: pending.id }), /stopped|question changed/);
    assert.equal(f.turns.length, stop ? 1 : 2);
  } finally { await host.close(); }
});
