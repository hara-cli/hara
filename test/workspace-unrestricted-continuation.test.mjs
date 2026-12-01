import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { WorkspaceConversationStore } from "../dist/workspace/conversations.js";
import { hostFixture } from "./helpers/workspace-user-interaction.mjs";

const done = { text: "Fixture summary ready.", toolUses: [], stop: "end" };
const user = { source: "ui", channel: "rpc", clientId: "client" };

for (const message of ["請繼續", "繼續吧", "Please continue with chapter two", "請繼續，寫第二章"]) {
  test(`completed conversation starts a new task for ${message}`, async t => {
    const { host, storage, workspace, turns } = hostFixture(t, () => done);
    const { workspaceId, selectedAgentId } = workspace;
    const store = new WorkspaceConversationStore(storage, selectedAgentId);
    const send = text => host.start("client", workspaceId, selectedAgentId, text, randomUUID(), false, undefined, undefined, user);
    const first = await send("What is a test fixture?");
    await host.wait(first.runId);
    const settled = store.read();
    assert(settled.task && settled.attempt.endedAt);
    assert.equal(settled.recoveryRestriction, undefined);
    // Seed the completed-history precondition independently of the scripted provider's closeout.
    store.save(settled.revision, { ...settled, task: { ...settled.task, status: "completed" },
      attempt: { ...settled.attempt, state: "completed" } });
    assert.equal(store.read().task.status, "completed");
    const before = turns.length;

    const next = await send(message);
    await host.wait(next.runId);
    assert.notEqual(next.runId, first.runId);
    assert.equal(store.read().task.objective, message);
    assert(turns.length > before);
  });
}

for (const task of ["請繼續 整理報告", "Please continue preparing the report"]) {
  test(`an unrestricted schedule runs both occurrences for ${task}`, async t => {
    const { host, storage, workspace, turns } = hostFixture(t, () => done);
    const { workspaceId, selectedAgentId } = workspace;
    const context = host.context(workspaceId);
    const store = new WorkspaceConversationStore(storage, selectedAgentId);
    const id = "unrestricted-continuation", everyMs = 15 * 60_000;
    context.features.saveSchedule({ id, name: "Synthetic report", task, agentId: selectedAgentId,
      schedule: { kind: "every", everyMs, display: "every 15m" }, enabled: true }, context.features.list().revision);
    const now = Date.now();
    for (let occurrence = 1; occurrence <= 2; occurrence++) {
      const before = turns.length;
      await host.tickSchedules(now + occurrence * (everyMs + 1000));
      const runs = context.scheduler.list().runs.filter(run => run.scheduleId === id);
      assert.equal(runs.length, occurrence);
      const latest = runs.at(-1);
      // This fixture answers in prose. The task has no completion receipt, but the run is known.
      assert.deepEqual([latest.state, latest.reason], ["blocked", "task_not_completed"]);
      assert(latest.runId);
      assert.equal(store.read().recoveryRestriction, undefined);
      assert(turns.length > before);
      assert.equal(store.read().task.objective, task);
    }
    const [first, second] = context.scheduler.list().runs;
    assert.notEqual(first.runId, second.runId);
  });
}
