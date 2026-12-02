import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { WorkspaceExecutionAudit } from "../dist/workspace/execution-audit.js";
import { waitForWorkspaceRateLimit, workspaceRateLimitResetTime, WORKSPACE_RATE_LIMIT_WAIT_MS } from "../dist/workspace/rate-limit-wait.js";
import { hostFixture } from "./helpers/workspace-user-interaction.mjs";

const rateLimit = retryAfterMs => ({ text: "", toolUses: [], stop: "error", errorMsg: "Rate limited", usage: { input: 0, output: 0 },
  errorMetadata: { status: 429, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) } });
const origin = { source: "ui", channel: "rpc", clientId: "client" };
const begin = (f, resume = false, host = f.host) => host.start("client", f.workspace.workspaceId, f.workspace.selectedAgentId,
  resume ? "/continue" : "Prepare a fixture report", randomUUID(), resume, undefined, undefined, origin);
const read = (f, host = f.host) => host.snapshot(f.workspace.workspaceId, f.workspace.selectedAgentId, "client").conversation;
async function state(f, expected) {
  for (let i = 0; i < 150; i++) {
    const view = read(f);
    if (view.rateLimit?.state === expected) return view;
    await delay(15);
  }
  assert.fail(`Missing rate-limit state ${expected}`);
}

test("trusted relative and absolute recovery observations use the later valid instant", () => {
  const now = 1_800_000_000_000;
  const iso = offset => new Date(now + offset).toISOString();
  assert.equal(workspaceRateLimitResetTime(now, 6000, iso(7000)), now + 7000);
  assert.equal(workspaceRateLimitResetTime(now, 6000, iso(5000)), now + 6000);
  assert.equal(workspaceRateLimitResetTime(now, undefined, iso(-1)), null);
  assert.equal(workspaceRateLimitResetTime(now, 0, "not a time"), null);
});

test("the wait releases only an observed live deadline, including after a large sleep or clock change", async () => {
  const signal = new AbortController().signal;
  async function simulate(jump = 0, steadyJump = 0) {
    let wall = 0, steady = 0;
    return waitForWorkspaceRateLimit(2000, signal, () => true, {
      wall: () => wall, steady: () => steady, async sleep(ms) {
        const drift = wall === 1000;
        wall += ms + (drift ? jump : 0);
        steady += ms + (drift ? steadyJump : 0);
      },
    });
  }
  assert.equal(await simulate(), true);
  assert.equal(await simulate(5000), false);
  assert.equal(await simulate(5000, 5000), false);
  assert.equal(await simulate(0, 5000), false);
});

async function runAtRateLimitWake(t, overdueMs) {
  const startedAt = Date.now(), retryAfterMs = 10;
  let elapsed = 0;
  t.mock.method(Date, "now", () => startedAt + elapsed);
  t.mock.method(performance, "now", () => elapsed);

  const f = hostFixture(t, turn => rateLimit(turn === 1 ? retryAfterMs : 60_000));
  f.host.setLiveTraceCapability("client", true);
  let waiting, callsWhileWaiting;
  f.options.onChange = () => {
    if (waiting) return;
    const view = read(f);
    if (view.rateLimit?.state !== "waiting") return;
    waiting = view;
    callsWhileWaiting = f.turns.length;
    // Move both clocks after the Host's synchronous notification and first timer registration.
    queueMicrotask(() => { elapsed = retryAfterMs + overdueMs; });
  };

  const run = await begin(f);
  await f.host.wait(run.runId);
  assert(waiting, "The Host must publish the live wait before the simulated wake");
  assert.equal(waiting.rateLimit.runId, run.runId);
  assert.equal(waiting.rateLimit.waitedOnce, true);
  assert.equal(Date.parse(waiting.rateLimit.resetAt), startedAt + retryAfterMs);
  assert.equal(callsWhileWaiting, 1);
  return { waiting, settled: read(f), calls: f.turns.length };
}

test("live rate limit waits once for the same run and shows blocked on its next 429", async t => {
  const { waiting, settled, calls } = await runAtRateLimitWake(t, 0);
  assert.equal(waiting.liveTrace.waitingFor, "rate_limit");
  assert(waiting.liveTrace.active.every(row => !row.quiet));
  assert(waiting.liveTrace.report.events.some(row => row.kind === "retry" && row.resetAt === waiting.rateLimit.resetAt && row.waitedOnce));
  const blocked = settled.rateLimit;
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.waitedOnce, true);
  assert(Date.parse(blocked.resetAt) > Date.parse(waiting.rateLimit.resetAt));
  assert.equal(blocked.runId, waiting.rateLimit.runId);
  assert.equal(calls, 2);
  assert.equal(settled.usage.modelCalls, 2);
});

test("a live wake just outside the retry window is missed without a second model call", async t => {
  const { waiting, settled, calls } = await runAtRateLimitWake(t, 251);
  assert.deepEqual(settled.rateLimit, { ...waiting.rateLimit, state: "missed" });
  assert.equal(calls, 1);
  assert.equal(settled.usage.modelCalls, 1);
});

for (const [description, after, activity] of [
  ["unknown", undefined, false], ["over an hour", WORKSPACE_RATE_LIMIT_WAIT_MS + 1, false], ["partially streamed", 60_000, true],
]) {
  test(`a ${description} 429 uses the blocked card without an automatic call`, async t => {
    const f = hostFixture(t, (_turn, args) => { if (activity) args.onActivity(); return rateLimit(after); });
    const run = await begin(f);
    await f.host.wait(run.runId);
    const card = read(f).rateLimit;
    assert.equal(card.state, "blocked");
    assert.equal(card.waitedOnce, false);
    assert.equal(card.resetAt === null, after === undefined);
    assert.equal(f.turns.length, 1);
  });
}

test("one-hour limit is inclusive; only the attached user can pause and then explicitly resume after reset", async t => {
  const f = hostFixture(t, (turn) => rateLimit(turn === 1 ? WORKSPACE_RATE_LIMIT_WAIT_MS : 10));
  const { workspaceId, selectedAgentId } = f.workspace;
  const run = await begin(f), { rateLimit: waiting } = await state(f, "waiting");
  assert.throws(() => f.host.pauseRateLimit("other-client", workspaceId, selectedAgentId, run.runId), /view/);
  assert.deepEqual(f.host.pauseRateLimit("client", workspaceId, selectedAgentId, run.runId), { state: "paused" });
  await f.host.wait(run.runId);
  assert.equal(read(f).rateLimit.state, "paused");
  assert.equal(f.turns.length, 1);
  await assert.rejects(() => begin(f, true), /rate limit to reset/);
  t.mock.method(Date, "now", () => Date.parse(waiting.resetAt) + 50);
  const resumed = await begin(f, true);
  assert.equal(resumed.runId, run.runId);
  await f.host.wait(run.runId);
  assert.equal(read(f).rateLimit.state, "blocked");
  assert.equal(read(f).rateLimit.waitedOnce, true);
  assert.equal(f.turns.length, 2);
});

test("the reopened Host presents a missed wait without catching up on any model work", async t => {
  const f = hostFixture(t, () => rateLimit(60_000)), { workspaceId } = f.workspace;
  await begin(f);
  const { rateLimit: waiting } = await state(f, "waiting");
  await f.host.close();
  assert.equal(f.turns.length, 1);
  t.mock.method(Date, "now", () => Date.parse(waiting.resetAt) + 10000);
  const host = new LocalWorkspaceHost(f.root, f.options);
  try {
    host.select("client", workspaceId, host.list().revision);
    assert.deepEqual(read(f, host).rateLimit, { ...waiting, state: "missed" });
    assert.equal(read(f, host).resumeAdmission.allowed, true);
    assert.equal(f.turns.length, 1);
  } finally { await host.close(); }
});

test("unconfirmed tool evidence goes to the tool-problem gate instead of scheduling a replay", async t => {
  const f = hostFixture(t, () => {
    const { runId } = read(f);
    const audit = new WorkspaceExecutionAudit(f.storage, runId, f.workspace.selectedAgentId);
    const id = audit.start("tool", 1, "workspace_write");
    audit.finish(id, 1, "error", "tool_error", null, { action: "edit", cause: "unknown_outcome", outcome: "unknown", retryable: false });
    return rateLimit(1000);
  });
  const run = await begin(f);
  await f.host.wait(run.runId);
  const view = read(f);
  assert.equal(view.pendingQuestion.reason, "tool_problem");
  assert.equal(view.pendingQuestion.failures[0].outcome, "unknown");
  assert.equal(view.rateLimit, undefined);
  assert.equal(f.turns.length, 1);
});
