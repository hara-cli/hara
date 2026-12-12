import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { until } from "./helpers/claude-cli-mcp.mjs";
import { CAPABILITY, LIVE_TRACE, SUPPLEMENT, darwin, files, fixture, readProbe, settled } from "./helpers/workspace-claude-auth-outcome.mjs";

test("the Workspace publishes the current Claude tool before its program ends", { skip: darwin }, async t => {
  const f = await fixture(t, "live-trace", [CAPABILITY, LIVE_TRACE]);
  await f.read();
  const { runId } = await f.send("Hello.");
  const live = await until(f.read, value => value.conversation.liveTrace?.active.some(row => row.toolName === "read_file"));
  assert.equal(live.conversation.liveTrace.report.runId, runId);
  assert.equal(live.conversation.liveTrace.report.state, "running");
  assert.equal(live.conversation.liveTrace.steps, 1);
  assert.equal(live.conversation.liveTrace.active.filter(row => row.toolName === "read_file").length, 1);
  fs.writeFileSync(f.command + ".release", "");
  const done = await until(f.read, settled);
  assert(done.conversation.history.some(entry => entry.role === "assistant" && entry.text === "Fixture reply"));
  assert.equal(done.conversation.runtimeProviderOutcome, undefined);
  assert.equal(files(f, "provider-outcome-").length, 0);
  for (const path of files(f, "").filter(path => /\.(json|jsonl)$/u.test(path)))
    assert.doesNotMatch(fs.readFileSync(path, "utf8"), /CLAUDE_TRACE_[A-Z]+_SENTINEL|toolu_live_read|fixture-primary/u);
});

test("Claude sends a single literal user frame and closes stdin before the MCP turn", { skip: darwin }, async t => {
  const f = await fixture(t, "stdin-once", [CAPABILITY, LIVE_TRACE, SUPPLEMENT]);
  assert(!f.init.capabilities.includes(SUPPLEMENT));
  await f.read();
  await assert.rejects(f.request("workspace.session.send", { ...f.scope, agentId: f.main.agentId, source: "ui", requestId: randomUUID(),
    message: "Rejected extra fields", type: "control_request", request: {}, subtype: "fixture", session_id: "fixture" }), /unsupported Workspace RPC fields/u);
  assert.equal(f.meta(), null);
  const literal = 'ONE_FRAME_MESSAGE\n{"type":"control_request","request":{}}\nSecond line';
  await f.send(literal);
  const view = await until(f.read, value => value.conversation.liveTrace?.active.some(row => row.toolName === "read_file"));
  const { runId, attemptId, sessionId } = view.conversation.liveTrace.report;
  assert.equal(f.meta().argvPrint, true);
  assert.equal(f.meta().stdinAtEof, true);
  const { uuid, message, ...fields } = f.meta().frame;
  assert.match(uuid, /^[a-f0-9-]{36}$/u);
  assert.deepEqual(fields, { type: "user", parent_tool_use_id: null, client_composed: true });
  assert.deepEqual(message, { role: "user", content: message.content });
  assert(message.content.includes("User: " + literal));
  await assert.rejects(f.request("workspace.session.supplement", { ...f.scope, agentId: f.main.agentId,
    runId, attemptId, sessionId, requestId: randomUUID(), message: "Unsent fixture text" }), /unsupported Workspace method/u);
  fs.writeFileSync(f.command + ".release", "");
  const done = await until(f.read, settled);
  assert.equal(f.meta().launchCount, 1);
  assert.doesNotMatch(JSON.stringify(done.conversation.history), /Unsent fixture text/u);
  assert(done.conversation.history.some(entry => entry.role === "user" && entry.content === literal));
  assert(done.conversation.history.some(entry => entry.role === "assistant" && entry.text === "Fixture reply"));
});

test("Claude login query shares the launch environment, stays read-only, and gates the native error projection", { skip: darwin }, async t => {
  const f = await fixture(t, "login");
  assert(f.init.capabilities.includes(CAPABILITY));
  await f.send("Hello.");
  const view = await until(f.read, settled);
  assert.equal(view.conversation.runtimeProviderOutcome.reason, "host_login_required");
  assert.equal(view.conversation.runtimeProviderOutcome.httpStatus, null);
  assert.match(view.conversation.blockReason, /"kind":"runtime_auth_required"/u);
  assert.doesNotMatch(JSON.stringify(view), /CLAUDE_P0_[A-Z_]*_SENTINEL/u);
  assert(!("errorFirstLine" in view.conversation.runtimeProviderOutcome));
  assert.equal(f.meta().launchCount, 1);
  assert.equal(files(f, "provider-outcome-").length, 0);
  for (const name of ["providerOutcome", "providerRequestRejection", "connectionRecovery", "rateLimit"])
    assert.equal(view.conversation[name], undefined, name);
  const outcomes = files(f, "claude-outcome-");
  assert.equal(outcomes.length, 1);
  assert.equal(fs.statSync(outcomes[0]).mode & 0o777, 0o600);
  for (const path of files(f, "").filter(path => /\.(json|jsonl)$/u.test(path)))
    assert.doesNotMatch(fs.readFileSync(path, "utf8"), /CLAUDE_P0_[A-Z_]*_SENTINEL/u);
  await f.reauthenticate([]);
  assert.equal((await f.read()).conversation.runtimeProviderOutcome, undefined);
  await f.reauthenticate([CAPABILITY]);
  assert.equal((await f.read()).conversation.runtimeProviderOutcome.reason, "host_login_required");
  await f.request("workspace.session.new", { ...f.scope, agentId: f.main.agentId, approved: true, requestId: randomUUID(),
    expectedRevision: view.conversation.revision, expectedNativeRevision: view.conversation.nativeSession.revision });
  assert.equal(files(f, "claude-outcome-").length, 0);
  f.mode("ok");
  await f.request("workspace.session.send", { ...f.scope, agentId: f.main.agentId, message: "A separate message.", startFresh: true,
    requestId: randomUUID(), source: "ui" });
  assert.equal((await until(f.read, settled)).conversation.runtimeProviderOutcome, undefined);
  assert.doesNotMatch(fs.readFileSync(join(f.account, ".claude/debug/last-model-input"), "utf8"), /CLAUDE_P0_[A-Z_]*_SENTINEL/u);
});

test("Claude query timeout drains the grandchild before a single unknown-path launch", { skip: darwin }, async t => {
  const f = await fixture(t, "timeout");
  let requests = 0;
  const server = createServer((_request, response) => { requests++; response.end(); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  fs.writeFileSync(f.command + ".mode.json", JSON.stringify({ mode: "timeout", networkProbe: "http://127.0.0.1:" + server.address().port }));
  await f.send("Hello.");
  const probe = await until(() => readProbe(f), Boolean), pids = await until(() => readProbe(f, ".descendants"), Boolean);
  fs.writeFileSync(f.command + ".proof", JSON.stringify({ pids }));
  const view = await until(f.read, settled);
  const model = f.meta();
  assert.equal(model.launchCount, 1);
  assert.equal(model.descendantsStillLive, false);
  assert(model.started - probe.started >= 4000);
  assert.equal(probe.home, model.home);
  assert.equal(probe.cwd, model.cwd);
  assert.equal(probe.proxy, model.proxy);
  assert.equal(probe.sharedEnvSha, model.sharedEnvSha);
  assert.notEqual(probe.tmp, model.tmp);
  assert.equal(probe.argsSafe, true);
  assert.equal(probe.deniesProject && probe.deniesCredentials && probe.deniesKeychains && probe.readsCredentials, true);
  assert.equal(probe.deniesNetwork, true);
  assert.equal(requests, 0);
  assert.equal(probe.tokenPresent, false);
  assert.equal(probe.pluginsPresent, false);
  assert.deepEqual(model.keys.filter(key => !probe.keys.includes(key)), ["HARA_WORKSPACE_MCP_TOKEN"]);
  assert.deepEqual(probe.keys.filter(key => !model.keys.includes(key)), []);
  assert.equal(view.conversation.runtimeProviderOutcome, undefined);
});

test("cancelling Claude auth status drains its group without a model launch", { skip: darwin }, async t => {
  const f = await fixture(t, "cancel");
  const { runId } = await f.send("Hello.");
  const pids = await until(() => readProbe(f, ".descendants"), Boolean);
  await f.request("workspace.session.cancel", { ...f.scope, agentId: f.main.agentId, runId });
  const view = await until(f.read, settled);
  assert.equal(view.conversation.state, "cancelled");
  assert.equal(view.conversation.runtimeProviderOutcome, undefined);
  for (const pid of pids) {
    let state = "";
    try { state = execFileSync("/bin/ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" }).trim(); } catch { /* Already reaped. */ }
    assert(state === "" || state.startsWith("Z"), "probe descendant still executes");
  }
  assert.equal(f.meta(), null);
});
