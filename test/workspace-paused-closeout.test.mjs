import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { WorkspacePausedCloseoutStore } from "../dist/workspace/paused-closeout.js";
import { workspacePausedCloseout } from "../dist/agent/task-closeout.js";
import { gate, hostFixture } from "./helpers/workspace-user-interaction.mjs";

test("Workspace pause details contain closed reasons and only bounded, redacted evidence", () => {
  const task = { checkpoint: { artifacts: ["fixture-report.md", "Bearer fixture_secret_never_display_123456789"], nextStep: "Check the report" } };
  const todos = [{ status: "done", text: "Opened the fixture report" }, { status: "pending", text: "Verify the last section" }];
  const details = workspacePausedCloseout(task, todos, { status: "halted", stopReason: "no_progress", progress: {
    trigger: "unattended_token_budget",
  } });
  assert.equal(details.reason, "unattended_token_budget");
  assert.deepEqual(details.done, ["Opened the fixture report"]);
  assert.equal(details.artifacts[0], "fixture-report.md");
  assert(!JSON.stringify(details).includes("fixture_secret_never_display"));
  assert.deepEqual(details.remaining, ["Verify the last section"]);
  assert.equal(workspacePausedCloseout(task, todos, { status: "error", error: "private provider error" }), undefined);
  assert.equal(workspacePausedCloseout(task, todos, { status: "halted" }), undefined);
});

test("paused actions are tied to exact attempt and do not offer unsafe repeat or a refused continuation", t => {
  const { storage } = gate(t), runId = randomUUID(), attemptId = randomUUID();
  const state = new WorkspacePausedCloseoutStore(storage, randomUUID());
  const empty = { runId, attemptId, done: [], artifacts: [], remaining: [] };
  for (const [reason, primary, secondary] of [
    ["deadline", "continue", ["review"]],
    ["max_rounds", "continue", ["review"]],
    ["task_round_budget", "continue", ["review"]],
    ["completion_verification", "continue", ["review"]],
    ["repeat_loop", "review", []],
    ["no_progress", null, ["continue", "review"]],
    ["strategy_stall", null, ["continue", "review"]],
    ["unattended_token_budget", null, ["continue", "review"]],
    ["native_prose_only", "reply", ["continue"]],
    ["native_context_limit", "new_chat", []],
    ["native_resume_timeout", "retry_load", ["new_chat"]],
  ]) {
    state.record({ ...empty, reason });
    assert.deepEqual(state.view(runId, attemptId, true), { ...empty, reason, primaryAction: primary, secondaryActions: secondary });
    assert(![state.view(runId, attemptId, false).primaryAction, ...state.view(runId, attemptId, false).secondaryActions]
      .some(action => action === "continue" || action === "retry_load"));
    assert.equal(state.view(runId, randomUUID(), true), undefined);
    assert.equal(state.view(randomUUID(), attemptId, true), undefined);
  }
});

test("the negotiated Workspace persists the paused card and omits the old assistant command prompt", async t => {
  const f = hostFixture(t, n => n === 1 ? { text: "", stop: "error", toolUses: [],
    errorMetadata: { code: "native_continuation_unavailable" } } : { text: "Continuation is explicit.", stop: "end", toolUses: [] });
  const { workspaceId, selectedAgentId: agentId } = f.workspace, origin = { source: "ui", channel: "rpc", clientId: "client" };
  f.host.setPausedCloseoutCapability("client", true);
  const begin = (host, resume) => host.start("client", workspaceId, agentId, resume ? "/continue" : "Prepare a fixture report",
    randomUUID(), resume, undefined, undefined, origin);
  const read = host => host.snapshot(workspaceId, agentId, "client").conversation;
  const started = await begin(f.host, false);
  await f.host.wait(started.runId);
  const before = read(f.host);
  assert.equal(before.pausedCloseout.runId, started.runId);
  assert.equal(before.pausedCloseout.reason, "native_prose_only");
  assert.equal(before.pausedCloseout.primaryAction, "reply");
  assert.deepEqual(before.pausedCloseout.secondaryActions, ["continue"]);
  assert.equal(before.history.length, 1);
  assert.equal(f.turns.length, 1);
  await f.host.close();

  const reopened = new LocalWorkspaceHost(f.root, f.options);
  try {
    reopened.select("client", workspaceId, reopened.list().revision);
    reopened.setPausedCloseoutCapability("client", true);
    assert.deepEqual(read(reopened).pausedCloseout, before.pausedCloseout);
    assert.equal((await begin(reopened, true)).runId, started.runId);
    await reopened.wait(started.runId);
    assert.equal(read(reopened).pausedCloseout, undefined);
    assert.equal(f.turns.length, 2);
  } finally { await reopened.close(); }
});

test("without negotiation the legacy text handoff still names its existing CLI continuation", async t => {
  const f = hostFixture(t, () => ({ text: "", stop: "error", toolUses: [], errorMetadata: { code: "native_continuation_unavailable" } }));
  const { workspaceId, selectedAgentId: agentId } = f.workspace;
  const run = await f.host.start("client", workspaceId, agentId, "Prepare a fixture report", randomUUID());
  await f.host.wait(run.runId);
  const view = f.host.snapshot(workspaceId, agentId, "client").conversation;
  assert.equal(view.pausedCloseout, undefined);
  assert.match(view.history.at(-1).text, /\/continue/);
});
