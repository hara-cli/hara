import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { WORKSPACE_CHAT_WORK_CAPABILITY, WORKSPACE_CHAT_WORK_COMMANDS_CAPABILITY } from "../dist/workspace/chat-work.js";
import { workCommandEndsInReport } from "../dist/workspace/chat-work-commands.js";
import { cliMcpFixture, until } from "./helpers/workspace-cli-mcp.mjs";

const capture = JSON.parse(fs.readFileSync(new URL("./fixtures/codex-command-run-v0.173.0.json", import.meta.url), "utf8"));
const sentinel = /UNPUBLISHED_COMMAND_(?:DELTA|AGGREGATE)_/u;
const completed = view => view.conversation.state === "completed";

test("Codex commands negotiate on both ends and native output stays out of all Host projections", async t => {
  const oldCaps = [WORKSPACE_CHAT_WORK_CAPABILITY], newCaps = [...oldCaps, WORKSPACE_CHAT_WORK_COMMANDS_CAPABILITY];
  const workCommandFrames = capture.frames.map(({ method, params }) => ({ method, item: { ...params.item,
    ...(method === "item/completed" ? { aggregatedOutput: "UNPUBLISHED_COMMAND_AGGREGATE_289643" } : {}) } }));
  const foreign = workCommandFrames.slice(2, 4).map(row => ({ ...row, item: { ...row.item, id: "foreign-exit" }, foreignThread: true }));
  const oldTurn = foreign.map(row => ({ ...row, item: { ...row.item, id: "past-exit" }, foreignThread: false, otherTurn: true }));
  const f = await cliMcpFixture(t, "list", { reasoningOptIn: true, clientCapabilities: newCaps,
    workCommandFrames: [...workCommandFrames, ...foreign, ...oldTurn] });
  const legacy = await f.observer(oldCaps);
  const catalog = await legacy.request("workspace.list");
  await legacy.request("workspace.select", { workspaceId: f.scope.workspaceId, expectedRevision: catalog.revision });
  await legacy.request("workspace.snapshot", { workspaceId: f.scope.workspaceId, agentId: f.main.agentId });
  assert.ok(newCaps.every(cap => f.init.capabilities.includes(cap)));
  const accepted = await f.send("Run \x60pwd\x60");
  const settled = await until(f.read, completed);
  const conversation = settled.conversation;
  const report = conversation.runtimeStages.find(row => row.runId === accepted.runId);
  assert.ok(report);
  const identity = { ...f.scope, agentId: f.main.agentId, sessionId: conversation.sessionId, runId: accepted.runId, attemptId: report.attemptId };
  const workScope = { ...identity, historyIndex: conversation.history.length - 1 };
  const card = await until(() => f.request("workspace.chat-work.read", workScope), value => !!value?.commands);
  assert.deepEqual(card.commands.map(row => [row.cmd, row.dir, row.exit, row.copyable]), [["pwd", ".", 0, true]]);
  assert.ok(card.commands.every(row => workCommandEndsInReport(row, report) && !Object.hasOwn(row, "tail") && !Object.hasOwn(row, "omitted")));
  assert.equal(report.events.filter(row => row.toolName === "bash" && row.phase === "end").length, 3);
  const oldCard = await legacy.request("workspace.chat-work.read", workScope);
  assert.deepEqual(oldCard, { version: 1, attemptId: card.attemptId, tools: card.tools });
  assert.ok(oldCard.tools.some(row => row.query === "checked for notes"));

  const archiveName = fs.readdirSync(f.workspaceRoot, { recursive: true }).find(name => name.endsWith("/conversation-work-" + conversation.sessionId + ".json"));
  assert.ok(archiveName);
  const archive = join(f.workspaceRoot, archiveName), stored = fs.readFileSync(archive, "utf8");
  assert.doesNotMatch(stored, sentinel);
  if (process.platform !== "win32") assert.equal(fs.statSync(archive).mode & 0o777, 0o600);
  assert.ok(f.traces.length > 0);
  assert.doesNotMatch(JSON.stringify([card, settled, f.traces]), sentinel);
  const diagnostics = await f.request("workspace.conversation-diagnostics.read", identity);
  const exported = await f.request("workspace.runtime.diagnostics.export", identity);
  assert.equal(diagnostics.state, "available");
  assert.doesNotMatch(JSON.stringify(diagnostics.record), sentinel);
  assert.doesNotMatch(fs.readFileSync(exported.path, "utf8"), sentinel);

  for (const addition of [{ tail: ["apparently ordinary"] }, { omitted: 0 }]) {
    const bad = JSON.parse(stored);
    Object.assign(bad.cards[0].commandWork.rows[0].card, addition);
    fs.writeFileSync(archive, JSON.stringify(bad));
    assert.equal(await f.request("workspace.chat-work.read", workScope), null);
  }
  fs.writeFileSync(archive, stored);
  assert.deepEqual(await f.request("workspace.chat-work.read", workScope), card);

  f.mode({ mode: "list", workCommandFrames: workCommandFrames.map(row => ({ ...row, item: { ...row.item, requested: true, show: true } })),
    workCommandRecap: "You asked me to Run \x60pwd\x60." });
  const next = await f.send("What are the Workspace agents?");
  const nextView = (await until(f.read, view => completed(view) && view.conversation.runId === next.runId)).conversation;
  assert.doesNotMatch(JSON.stringify(f.native().filter(row => row.method === "turn/start")), sentinel);
  const nextReport = nextView.runtimeStages.find(row => row.runId === next.runId);
  const nextCard = await until(() => f.request("workspace.chat-work.read", { ...identity, runId: next.runId,
    attemptId: nextReport.attemptId, historyIndex: nextView.history.length - 1 }), Boolean);
  assert.equal(nextCard.commands, undefined, "assistant recap and native flags cannot carry an old request forward");
});
