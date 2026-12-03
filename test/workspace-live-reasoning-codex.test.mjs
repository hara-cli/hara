import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { cliMcpFixture, until } from "./helpers/workspace-cli-mcp.mjs";

const capabilities = ["workspace.live-trace.v1", "workspace.live-trace.reasoning-summary.v1"];
const setMethod = "workspace.live-trace.reasoning-summary.set";
const canary = "公開摘要測試句";
const reply = 'Reply "registered codex reply".';
const release = (fixture, chunk) => fs.writeFileSync(fixture.command + ".summary-release-" + chunk, "");
const currentSummary = view => view.conversation.liveTrace?.reasoningSummary?.text;
const completed = view => view.conversation.state === "completed";

test("Codex public summaries are scoped to the initiating view and absent from history, export and the next turn", async t => {
  const f = await cliMcpFixture(t, "reply", { reasoningOptIn: true,
    publicReasoning: { chunks: [canary + "。github_pa", "t_AAAAAAAAAAAA", "BBBBBBBBBBBB。最後一句。 "] } });
  assert.ok(f.init.capabilities.includes(capabilities[1]));
  const peer = await f.observer(capabilities);
  await peer.request("workspace.select", { workspaceId: f.scope.workspaceId, expectedRevision: (await peer.request("workspace.list")).revision });
  const started = await f.send(reply);
  const initial = await until(f.read, view => currentSummary(view) === canary + "。");
  const { liveTrace, sessionId } = initial.conversation;
  assert.equal(liveTrace.phase, "thinking");
  assert.equal(liveTrace.report.runId, started.runId);
  assert.equal(Object.hasOwn(liveTrace.report, "reasoningSummary"), false);
  assert.equal((await peer.request("workspace.snapshot", { workspaceId: f.scope.workspaceId, agentId: f.main.agentId })).conversation.liveTrace, undefined);

  release(f, 0);
  release(f, 1);
  const redacted = await until(f.read, view => currentSummary(view)?.includes("最後一句。"));
  assert.deepEqual(redacted.conversation.liveTrace.reasoningSummary, {
    text: canary + "。github_pat_***。最後一句。", truncated: false,
  });
  const native = f.native().find(request => request.method === "turn/start");
  const marker = native.params.input[0].text.match(/"__hara_attempt": "([a-f0-9]{48})"/)?.[1];
  assert.ok(marker, "the resident MCP attempt credential is a live redaction input");
  release(f, 2);
  release(f, 3);
  const masked = await until(f.read, view => currentSummary(view)?.endsWith("最後一句。 ***"));
  assert.match(currentSummary(masked), /github_pat_\*\*\*/u);
  release(f, 4);

  const settled = await until(f.read, completed);
  const finalFrame = await until(async () => f.traces.find(frame => frame.phase === "settled"), Boolean);
  assert.equal(finalFrame.reasoningSummary.text, currentSummary(masked));
  assert.equal(settled.conversation.liveTrace, undefined);
  assert.equal(peer.traces.length, 0);
  const frames = JSON.stringify(f.traces);
  assert.doesNotMatch(frames, /UNPUBLISHED_|AAAAAAAAAAAA|BBBBBBBBBBBB/);
  assert.equal(frames.includes(marker.slice(0, 18)), false);
  assert.equal(JSON.stringify(settled).includes(canary), false);

  const identity = { ...f.scope, agentId: f.main.agentId, sessionId, runId: started.runId, attemptId: liveTrace.report.attemptId };
  const diagnostics = await f.request("workspace.conversation-diagnostics.read", identity);
  const exported = await f.request("workspace.runtime.diagnostics.export", identity);
  assert.equal(diagnostics.state, "available");
  assert.equal(JSON.stringify(diagnostics).includes(canary), false);
  assert.equal(fs.readFileSync(exported.path, "utf8").includes(canary), false);
  assert.ok(settled.conversation.history.some(row => row.role === "assistant" && row.text === "registered codex reply"));

  f.mode("reply");
  const next = await f.send(reply);
  await until(f.read, view => completed(view) && view.conversation.runId === next.runId);
  const turns = f.native().filter(request => request.method === "turn/start");
  assert.equal(turns.length, 2);
  assert.equal(JSON.stringify(turns[1]).includes(canary), false);
  await f.restart();
  assert.equal(JSON.stringify(await f.read()).includes(canary), false);
});

test("turning the preference off clears the active summary, and re-enabling resumes on the next run", async t => {
  const summary = { chunks: [canary + "。 ", "後面的句子。 "] };
  const f = await cliMcpFixture(t, "reply", { reasoningOptIn: true, publicReasoning: summary });
  const legacy = await f.observer([capabilities[0]]);
  await assert.rejects(legacy.request(setMethod, { enabled: true }), /summary unavailable/);
  await assert.rejects(f.request(setMethod, { enabled: true, text: canary }), /unsupported Workspace RPC fields/);
  await f.send(reply);
  await until(f.read, view => Boolean(currentSummary(view)));
  assert.deepEqual(await f.request(setMethod, { enabled: false }), { enabled: false });
  assert.equal(currentSummary(await f.read()), undefined);
  const off = f.traces.length;
  assert.deepEqual(await f.request(setMethod, { enabled: true }), { enabled: true });
  for (const index of [0, 1, 2, 3]) release(f, index);
  await until(f.read, completed);
  assert.ok(f.traces.slice(off).every(frame => frame.reasoningSummary === undefined));

  fs.unlinkSync(f.command + ".summary-release-0");
  const next = await f.send(reply);
  await until(f.read, view => view.conversation.liveTrace?.report.runId === next.runId && Boolean(currentSummary(view)));
  const selection = await f.request("workspace.agent.select", { ...f.scope, agentId: f.main.agentId });
  assert.equal(currentSummary(selection), undefined);
  release(f, 0);
  await until(f.read, view => completed(view) && view.conversation.runId === next.runId);
  assert.equal(currentSummary(await f.read()), undefined);
});
