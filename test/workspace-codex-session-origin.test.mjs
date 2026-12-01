import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { localeDescriptor } from "../dist/i18n/locale.js";
import { cliMcpFixture, until } from "./helpers/workspace-cli-mcp.mjs";

test("a saved Codex origin mismatch is actionable before spawn and preserves history until explicit reset", async t => {
  const f = await cliMcpFixture(t, "list");
  const first = await f.send("List fixture colleagues?");
  const prior = await until(f.read, view => view.conversation.state === "completed");
  const nativeSteps = () => f.native().filter(row => ["thread/start", "thread/resume", "turn/start"].includes(row.method));
  const priorCalls = nativeSteps();
  await f.restart();
  const relative = fs.readdirSync(f.root, { recursive: true }).find(name => /(?:^|\/)codex-thread-[a-f0-9]+\.json$/.test(name));
  assert(relative);
  const path = join(f.root, relative), saved = JSON.parse(fs.readFileSync(path, "utf8"));
  assert(saved.threadId);
  saved.origin = saved.origin === "a".repeat(64) ? "b".repeat(64) : "a".repeat(64);
  fs.writeFileSync(path, JSON.stringify(saved), { mode: 0o600 });
  const originalThread = fs.readFileSync(path);

  const refused = await f.send("List fixture colleagues again?");
  assert.notEqual(refused.runId, first.runId);
  const blocked = await until(f.read, view => Boolean(view.conversation.nativeSessionFailure));
  const stage = blocked.conversation.runtimeStages.find(row => row.runId === refused.runId);
  assert.deepEqual(blocked.conversation.nativeSessionFailure, {
    kind: "runtime_session_origin_mismatch", runId: refused.runId, attemptId: stage.attemptId, action: "new_native_session",
  });
  assert.equal(stage.errorKind, "runtime_failed", "existing stage receipts remain readable");
  assert.deepEqual(stage.events.map(event => event.kind), ["complete"]);
  assert.deepEqual(nativeSteps(), priorCalls);
  assert.deepEqual(fs.readFileSync(path), originalThread);
  assert.deepEqual(blocked.conversation.usage, prior.conversation.usage);
  assert.deepEqual(blocked.conversation.history.slice(0, prior.conversation.history.length), prior.conversation.history);

  for (const [locale, copy] of [["en", /different environment.*resend your message/u], ["zh-Hans", /当前环境不符.*再发送消息/u], ["zh-Hant", /目前環境不符.*再傳送訊息/u]]) {
    const view = await f.request("workspace.snapshot", { workspaceId: f.scope.workspaceId, agentId: f.main.agentId, clientLocale: localeDescriptor(locale) });
    assert.match(view.conversation.blockReason, copy);
    assert(!JSON.stringify(view.conversation.nativeSessionFailure).includes(saved.threadId));
  }
  await f.restart();
  const reloaded = await f.read();
  assert.deepEqual(reloaded.conversation.nativeSessionFailure, blocked.conversation.nativeSessionFailure);
  const reset = { ...f.scope, agentId: f.main.agentId, expectedRevision: reloaded.conversation.revision,
    expectedNativeRevision: reloaded.conversation.nativeSession.revision, requestId: randomUUID() };
  await assert.rejects(f.request("workspace.session.new", { ...reset, approved: false }), /approval|revision/iu);
  await f.request("workspace.session.new", { ...reset, approved: true });
  const fresh = await f.read();
  assert.equal(fresh.conversation.nativeSessionFailure, undefined);
  assert.deepEqual(fresh.conversation.history, blocked.conversation.history);
  assert.deepEqual(nativeSteps(), priorCalls);
  const next = await f.send("List fixture colleagues after reset?");
  const recovered = await until(f.read, view => view.conversation.runId === next.runId && view.conversation.state === "completed");
  assert.equal(recovered.conversation.nativeSessionFailure, undefined);
  assert.deepEqual(nativeSteps().slice(priorCalls.length).map(row => row.method), ["thread/start", "turn/start"]);
});
