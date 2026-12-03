import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { projectKimiLivePlan } from "../dist/workspace/live-plan.js";
import { jsonCliFixture } from "./helpers/json-cli-fixture.mjs";
import { until } from "./helpers/workspace-cli-mcp.mjs";

const entry = (content, status = "pending", priority = "medium") => ({ content, status, priority });

test("a latest plan is closed, redacted and bounded without retaining ACP metadata", () => {
  assert.equal(projectKimiLivePlan([entry("bad", "future")], []), undefined);
  assert.equal(projectKimiLivePlan([entry("bad", "pending", "future")], []), undefined);
  assert.deepEqual(projectKimiLivePlan([], []), { entries: [], truncated: false });
  const key = "opaque live credential";
  const plan = projectKimiLivePlan([
    { ...entry("看 [資料](fixture) " + key, "in_progress"), _meta: { secret: "unused" } },
    entry("AUTHORIZATION: Bearer hidden value"),
    ...Array.from({ length: 31 }, () => entry("😀".repeat(2_001))),
  ], [key]);
  assert.equal(plan.entries.length, 32);
  assert.deepEqual(plan.entries[0], { text: "看 [資料](fixture) ***", status: "in_progress" });
  assert.equal(plan.entries[1].text, "***");
  assert.equal(plan.entries.reduce((total, row) => total + Array.from(row.text).length, 0), 2_000);
  assert.equal(plan.truncated, true);
  const clipped = projectKimiLivePlan([entry(" ".repeat(8_171) + "Ready. github_pat_" + "a".repeat(40))], []);
  assert.deepEqual(clipped, { entries: [{ text: "Ready.", status: "pending" }], truncated: true });
});

test("real Kimi ACP plan update replaces the checklist only in the initiating live view", { skip: process.platform !== "darwin" }, async t => {
  const frames = [], owner = "fixture";
  const f = await jsonCliFixture(t, "kimi", { mode: "public-plan",
    onLiveTrace: (clientId, frame) => { frames.push({ clientId, frame }); return true; } });
  f.host.setLiveTraceCapability(owner, true);
  f.host.setLivePlanCapability(owner, true);
  f.host.select("peer", f.workspaceId, f.host.list().revision);
  f.host.setLiveTraceCapability("peer", true);
  f.host.setLivePlanCapability("peer", true);
  const message = "List the colleagues of this Workspace.";
  const started = await f.host.start(owner, f.workspaceId, f.main, message, randomUUID(), false, undefined, undefined,
    { source: "ui", channel: "rpc", clientId: owner });
  const plan = () => f.read().conversation.liveTrace?.plan;
  const release = part => writeFileSync(join(f.project, ".plan-release-" + part), "");
  const first = await until(async () => plan(), value => value?.entries[0]?.status === "in_progress");
  assert.deepEqual(first.entries, [{ text: "KIMI_PLAN_FIXTURE first ***", status: "in_progress" }, { text: "next", status: "pending" }]);
  assert.equal(f.host.snapshot(f.workspaceId, f.main, "peer").conversation.liveTrace, undefined);
  await until(async () => frames, values => values.some(row => row.frame.plan?.entries[0]?.text === first.entries[0].text));
  release(1);
  await until(async () => plan(), value => value?.entries[0]?.status === "completed");
  assert.deepEqual(plan().entries, [{ text: "KIMI_PLAN_FIXTURE revised", status: "completed" }, { text: "next", status: "in_progress" }]);
  release(2);
  await until(async () => plan(), value => value?.entries.length === 0);
  await until(async () => frames, values => values.some(row => row.frame.plan?.entries.length === 0));
  const beforeSwitch = frames.length;
  f.host.selectAgent(owner, f.workspaceId, f.main);
  release(3);
  await f.host.wait(started.runId);
  const settled = f.read().conversation;
  assert.equal(settled.state, "completed", settled.blockReason ?? "unexpected Kimi terminal state");
  assert.equal(settled.liveTrace, undefined);
  assert.equal(JSON.stringify(settled).includes("KIMI_PLAN_FIXTURE"), false);
  assert.ok(frames.every(row => row.clientId === owner && row.frame.report.runId === started.runId && !Object.hasOwn(row.frame.report, "plan")));
  assert.doesNotMatch(JSON.stringify(frames), /UNPUBLISHED_KIMI_|[a-f0-9]{64}/u);
  assert.equal(frames.length, beforeSwitch);

  writeFileSync(join(f.project, ".fixture-mode"), "list");
  const next = await f.send("List the colleagues of this Workspace.");
  await f.host.wait(next.runId);
  assert.equal(f.meta().priorPlanInPrompt, false);
});
