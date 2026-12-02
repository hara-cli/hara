import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { gate, hostFixture, tools } from "./helpers/workspace-user-interaction.mjs";

const origin = { source: "ui", channel: "rpc", clientId: "client" };
const evidence = () => ({ afterMessageId: randomUUID(), afterMessageAt: new Date().toISOString() });
for (const reason of ["lookup_missing", "tool_problem", "budget_warning", "runaway_guard"]) {
  test(`the ${reason} gate cannot be withdrawn even with later-message metadata`, t => {
    const { interaction } = gate(t);
    interaction.prepared();
    const question = interaction.request(reason, "Guarded fixture question");
    assert.equal(interaction.ordinaryQuestion(question.id), undefined);
    assert.throws(() => interaction.withdrawOrdinaryQuestion(question.id, evidence()), /ordinary question/);
    assert.equal(interaction.question().id, question.id);
    assert.deepEqual(interaction.closedQuestions(), []);
  });
}

test("an answered ordinary question cannot become a withdrawal", t => {
  const { interaction } = gate(t);
  interaction.prepared();
  const question = interaction.request("explicit", "Which format?");
  interaction.answer(question.id);
  assert.throws(() => interaction.withdrawOrdinaryQuestion(question.id, evidence()), /ordinary question/);
  assert.deepEqual(interaction.decision(question.id), { requestId: question.id, dismissed: false });
  assert.deepEqual(interaction.closedQuestions(), []);
});

test("a saved async question can be withdrawn and the same receipt survives another Host restart", async t => {
  const f = hostFixture(t, (count, args) => {
    if (count === 1) return tools(["ask_user", { delivery: "async", question: "Which format?" }]);
    const { questionId, afterMessageId } = JSON.parse(args.history.at(-1).content);
    return tools(["withdraw_question", { questionId, afterMessageId }]);
  });
  const { workspaceId, selectedAgentId: agentId } = f.workspace;
  const baseFactory = f.options.providerFactory, entered = Promise.withResolvers();
  let interrupted = false;
  f.options.providerFactory = (connection, binding) => {
    const provider = baseFactory(connection, binding);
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
  const sent = await f.host.start("client", workspaceId, agentId, "Prepare a fixture report", randomUUID(), false, undefined, undefined, origin);
  await entered.promise;
  const question = f.host.snapshot(workspaceId, agentId, "client").conversation.pendingInteractions[0];
  assert.equal(question.delivery, "async");
  assert.equal(question.metadata.canFollowUp, undefined);
  await f.host.close();
  const reopen = () => {
    const host = new LocalWorkspaceHost(f.root, f.options);
    host.select("client", workspaceId, host.list().revision);
    return host;
  };
  const afterMessageId = randomUUID(), host = reopen();
  try {
    assert.equal(host.snapshot(workspaceId, agentId, "client").conversation.pendingInteractions[0].metadata.canFollowUp, true);
    const sentFollowUp = await host.followUpQuestion("client", workspaceId, agentId, question.requestId, afterMessageId,
      "The fixture report is no longer needed.", origin, () => {});
    assert.equal(sentFollowUp.runId, sent.runId);
    await host.wait(sent.runId);
  } finally { await host.close(); }
  const reopened = reopen();
  try {
    const view = reopened.snapshot(workspaceId, agentId, "client").conversation;
    assert.deepEqual(view.pendingInteractions, []);
    assert.equal(view.closedInteractions.length, 1);
    assert.equal(view.closedInteractions[0].requestId, question.requestId);
    assert.equal(view.closedInteractions[0].outcome, "withdrawn");
    assert.equal(view.closedInteractions[0].afterMessageId, afterMessageId);
    assert.equal(f.turns.length, 2);
  } finally { await reopened.close(); }
});
