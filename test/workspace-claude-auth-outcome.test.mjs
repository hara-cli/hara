import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { LocalWorkspaceCatalog } from "../dist/workspace/local-catalog.js";
import { WorkspaceClaudeOutcomeStore } from "../dist/workspace/claude-outcome-store.js";
import { WorkspaceResourceStorage } from "../dist/workspace/resource-context.js";
import { WorkspaceRuntimeInstaller } from "../dist/workspace/runtime-install.js";
import { claudeCliMcpFixture, until } from "./helpers/claude-cli-mcp.mjs";

const CAPABILITY = "workspace.runtime.claude-outcome.v1";
const LIVE_TRACE = "workspace.live-trace.v1";
const SUPPLEMENT = "workspace.session.claude-supplement.v1";
const darwin = process.platform === "darwin" ? undefined : "requires macOS Seatbelt";
const settled = view => ["completed", "blocked", "cancelled"].includes(view.conversation.state);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fakeClaude() {
  const fs = await import("node:fs"), { join, dirname, basename } = await import("node:path");
  const { spawn, execFileSync } = await import("node:child_process");
  const { createHash } = await import("node:crypto");
  const args = process.argv.slice(2), command = process.argv[1];
  if (args.includes("--version")) { console.log("2.1.336 (Claude Code)"); return; }
  if (args.includes("--help")) { console.log("--effort <level> (low, medium, high)"); return; }
  const { mode, networkProbe } = JSON.parse(fs.readFileSync(command + ".mode.json", "utf8"));
  const started = Date.now(), auth = args[0] !== "-p", cwd = process.cwd();
  const home = process.env.HOME, project = join(cwd, "probe-project-write"), keychain = join(home, "Library/Keychains/probe-write");
  const authFile = join(home, ".claude/.credentials.json"), tmp = process.env.CLAUDE_CODE_TMPDIR;
  const probeName = basename(dirname(home)) + ".probe";
  const notes = { keys: Object.keys(process.env).sort(), home, cwd, argsSafe: null, started, tmp, pid: process.pid,
    tokenPresent: Boolean(process.env.HARA_WORKSPACE_MCP_TOKEN), pluginsPresent: Boolean(process.env.CLAUDE_CODE_PLUGIN_DIRS),
    proxy: process.env.HTTPS_PROXY ?? null };
  const separate = new Set(["TEMP", "TMP", "TMPDIR", "SQLITE_TMPDIR", "CLAUDE_CODE_TMPDIR", "HARA_WORKSPACE_MCP_TOKEN"]);
  notes.sharedEnvSha = createHash("sha256").update(JSON.stringify(notes.keys.filter(key => !separate.has(key))
    .map(key => [key, process.env[key]]))).digest("hex");
  if (auth) {
    notes.argsSafe = args.length === 7 && args.join("\0") === [
      "--setting-sources", "", "--settings", '{"disableAllHooks":true,"sandbox":{"enabled":false}}', "auth", "status", "--json",
    ].join("\0");
    const denied = file => {
      try { fs.writeFileSync(file, "fixture"); return false; } catch (error) { return ["EPERM", "EACCES"].includes(error.code); }
    };
    notes.deniesProject = denied(project); notes.deniesCredentials = denied(authFile); notes.deniesKeychains = denied(keychain);
    notes.readsCredentials = fs.readFileSync(authFile, "utf8") === "synthetic fixture";
    if (networkProbe) {
      try { await fetch(networkProbe); notes.deniesNetwork = false; }
      catch { notes.deniesNetwork = true; }
    }
    fs.writeFileSync(join(tmp, probeName), JSON.stringify(notes));
    if (mode === "timeout" || mode === "cancel") {
      const child = spawn(process.execPath, ["-e", 'const fs = require("node:fs");const child = require("node:child_process").spawn("/bin/sleep", ["25"], { stdio: "ignore" });fs.writeFileSync(process.argv[1], JSON.stringify([process.pid, child.pid]));setTimeout(() => {}, 25000);',
        join(tmp, probeName + ".descendants")], { stdio: "ignore" });
      child.unref();
      await new Promise(resolve => setTimeout(resolve, 25000));
    }
    if (mode.startsWith("drift") || mode === "cancel")
      while (!fs.existsSync(command + ".release")) await new Promise(resolve => setTimeout(resolve, 20));
    console.error("CLAUDE_P0_STATUS_STDERR_SENTINEL");
    const loggedIn = mode !== "login";
    console.log(JSON.stringify({ loggedIn, email: "CLAUDE_P0_ACCOUNT_SENTINEL", configDirectory: "CLAUDE_P0_DIRECTORY_SENTINEL" }));
    process.exitCode = loggedIn ? 0 : 1;
    return;
  }
  const { pids = [] } = fs.existsSync(command + ".proof") ? JSON.parse(fs.readFileSync(command + ".proof", "utf8")) : {};
  notes.descendantsStillLive = pids.some(pid => {
    try { return !execFileSync("/bin/ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" }).trim().startsWith("Z"); } catch { return false; }
  });
  const metadata = join(home, ".claude/debug/hara-fixture.json");
  const input = await (await import("node:stream/consumers")).text(process.stdin);
  const frame = JSON.parse(input);
  if (fs.existsSync(join(home, ".claude/debug"))) {
    notes.launchCount = fs.existsSync(metadata) ? JSON.parse(fs.readFileSync(metadata, "utf8")).launchCount + 1 : 1;
    if (mode === "stdin-once") {
      notes.stdinAtEof = process.stdin.readableEnded && input.indexOf("\n") === input.length - 1;
      notes.argvPrint = args[0] === "-p" && args[args.indexOf("--input-format") + 1] === "stream-json"
        && args.every(arg => !arg.includes("ONE_FRAME_MESSAGE") &&
          !["--permission-prompt-tool", "--replay-user-messages", "--resume", "--continue"].includes(arg));
      notes.frame = frame;
    }
    fs.writeFileSync(metadata, JSON.stringify(notes));
    fs.writeFileSync(join(home, ".claude/debug/last-model-input"), frame.message.content);
  }
  const emit = fields => console.log(JSON.stringify({ ...fields, session_id: "fixture-primary" }));
  emit({ type: "system", subtype: "init" });
  if (mode === "live-trace" || mode === "stdin-once") {
    const path = join(cwd, "指南.md");
    emit({ type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [
      { type: "tool_use", id: "toolu_live_read", name: "Read", input: { file_path: path } },
      { type: "thinking", thinking: "CLAUDE_TRACE_THINKING_SENTINEL" },
    ] } });
    while (!fs.existsSync(command + ".release")) await new Promise(resolve => setTimeout(resolve, 20));
    emit({ type: "user", parent_tool_use_id: null, message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "toolu_live_read", content: "CLAUDE_TRACE_RESULT_SENTINEL" },
    ] } });
  }
  if (mode === "login" || mode === "quota") {
    const code = mode === "quota" ? 429 : undefined;
    if (mode === "quota") emit({ type: "rate_limit_event", rate_limit_info: {
      status: "rejected", rateLimitType: "five_hour", resetsAt: Math.floor(Date.now() / 1000) + 3600,
    } });
    emit({ type: "assistant", parent_tool_use_id: null, error: mode === "login" ? "authentication_failed" : "rate_limit",
      api_error_status: code, message: { content: [{ type: "thinking", thinking: "CLAUDE_P0_THINKING_SENTINEL" }] } });
    emit({ type: "result", subtype: "success", is_error: true, api_error_status: code, result: "401 quota exhausted CLAUDE_P0_NATIVE_ERROR_SENTINEL" });
    console.error("CLAUDE_P0_MODEL_STDERR_SENTINEL");
    process.exitCode = mode === "quota" ? 0 : 1; // zero cannot turn a failed terminal into success
    return;
  }
  emit({ type: "result", subtype: "success", is_error: false, result: "Fixture reply" });
}

async function fixture(t, mode, capabilities = [CAPABILITY]) {
  const f = await claudeCliMcpFixture(t, mode, "claude", { script: fakeClaude, version: "2.1.336", capabilities });
  fs.mkdirSync(join(f.account, "Library/Keychains"), { recursive: true });
  fs.writeFileSync(join(f.account, ".claude/.credentials.json"), "synthetic fixture");
  return f;
}
function readProbe(f, suffix = "") {
  for (const dir of fs.readdirSync(tmpdir()).filter(name => name.startsWith("hara-native-"))) {
    try { return JSON.parse(fs.readFileSync(join(tmpdir(), dir, basename(f.root) + ".probe" + suffix), "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}
function files(f, prefix) {
  return fs.readdirSync(join(f.root, "workspace"), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.startsWith(prefix)).map(entry => join(entry.parentPath, entry.name));
}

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

for (const drift of ["login", "reconfirmation", "executable", "proxy", "reauthentication"]) test("Claude query rejects " + drift + " drift before the model process", { skip: darwin }, async t => {
  const f = await fixture(t, "drift-" + drift);
  await f.send("Hello.");
  await until(() => readProbe(f), Boolean);
  if (drift === "login" || drift === "reconfirmation") await f.request("workspace.runtime.registerLocal", { ...f.scope, runtimeId: "claude",
    fingerprint: f.runtime.fingerprint, loginSource: drift === "login" ? "isolated" : "host", approved: true });
  if (drift === "executable") fs.appendFileSync(f.command, "// fixture executable changed\n");
  if (drift === "proxy") {
    const prior = await f.request("workspace.runtime.proxy.get", f.scope);
    await f.request("workspace.runtime.proxy.set", { ...f.scope, expectedRevision: prior.revision, proxyUrl: "http://127.0.0.1:1" });
  }
  if (drift === "reauthentication") await f.reauthenticate([CAPABILITY]);
  fs.writeFileSync(f.command + ".release", "");
  const view = await until(f.read, settled);
  assert.equal(view.conversation.state, "blocked");
  assert.equal(view.conversation.runtimeProviderOutcome, undefined);
  assert.equal(f.meta(), null);
});

test("registering another engine preserves Claude launch admission and the saved outcome", { skip: darwin }, async t => {
  const f = await fixture(t, "drift-other-engine");
  fs.writeFileSync(join(f.account, ".local/bin/codex"), "#!/bin/sh\nprintf '%s\\n' 'codex 0.173.0'\n", { mode: 0o755 });
  const runtimes = await f.request("workspace.runtime.detect", f.scope);
  const peer = runtimes.options.find(row => row.runtimeId === "codex");
  assert(peer.fingerprint);
  const confirm = (runtimeId, fingerprint) => f.request("workspace.runtime.registerLocal", {
    ...f.scope, runtimeId, fingerprint, loginSource: "host", approved: true,
  });
  await f.send("Hello.");
  await until(() => readProbe(f), Boolean);
  await confirm("codex", peer.fingerprint);
  f.mode("quota");
  fs.writeFileSync(f.command + ".release", "");
  const view = await until(f.read, settled);
  assert.equal(f.meta()?.launchCount, 1, "Claude should still launch after the Codex registration changed");
  const outcome = view.conversation.runtimeProviderOutcome;
  assert.equal(outcome.reason, "usage_window_exhausted");
  await confirm("codex", peer.fingerprint);
  assert.deepEqual((await f.read()).conversation.runtimeProviderOutcome, outcome);
  await confirm("claude", f.runtime.fingerprint);
  assert.equal((await f.read()).conversation.runtimeProviderOutcome, undefined);
});

test("Claude quota is not a Workspace provider outcome or automatic wait", { skip: darwin }, async t => {
  const f = await fixture(t, "quota");
  await f.send("Hello.");
  const view = await until(f.read, settled);
  assert.equal(view.conversation.state, "blocked");
  const { kind, reason, resetAtMs, retryable, httpStatus } = view.conversation.runtimeProviderOutcome;
  assert.deepEqual({ kind, reason, retryable, httpStatus }, { kind: "rate_limited", reason: "usage_window_exhausted", retryable: true, httpStatus: 429 });
  assert(resetAtMs > Date.now());
  assert.equal(view.conversation.rateLimit, undefined);
  assert.equal(view.conversation.connectionRecovery, undefined);
  assert.equal(view.conversation.providerOutcome, undefined);
  await sleep(120);
  assert.equal(f.meta().launchCount, 1);
});

test("Claude outcome reopen verifies attempt and authority and workspace revoke clears its file", { skip: darwin }, async t => {
  const f = await fixture(t, "quota");
  await f.send("Hello.");
  const { conversation } = await until(f.read, settled);
  const catalogPath = files(f, "catalog-v2.json").find(path => path.includes("/workspace-local-dev/"));
  const reopened = new LocalWorkspaceCatalog(dirname(dirname(dirname(catalogPath))));
  const row = reopened.resolve(f.scope.workspaceId), catalog = reopened.read();
  const storage = new WorkspaceResourceStorage(reopened.home, row.scope);
  storage.initialize();
  const raw = JSON.parse(fs.readFileSync(files(f, "conversation-").find(path => path.endsWith(conversation.sessionId + ".json")), "utf8"));
  const receiptPath = files(f, "claude-outcome-")[0];
  const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  const store = new WorkspaceClaudeOutcomeStore(storage, f.main.agentId), binding = raw.task.workspaceRunBinding;
  const runtimeInstaller = new WorkspaceRuntimeInstaller(storage);
  t.after(() => runtimeInstaller.close());
  const exact = { agentEpoch: binding.agent.agentEpoch, configRevision: binding.agent.configRevision, host: binding.host,
    ...runtimeInstaller.boundLoginIdentity("claude") };
  assert.deepEqual(store.read(binding, receipt.evidence.attemptId, exact), conversation.runtimeProviderOutcome);
  assert.equal(store.read(binding, receipt.evidence.attemptId, { ...exact, registrationHash: "0".repeat(64) }), undefined);
  assert.equal(store.read(binding, randomUUID(), exact), undefined);
  assert.equal(store.read(binding, receipt.evidence.attemptId, { ...exact, agentEpoch: exact.agentEpoch + 1 }), undefined);
  assert.equal(store.read(binding, receipt.evidence.attemptId, { ...exact, host: { ...exact.host, grantRevision: exact.host.grantRevision + 1 } }), undefined);
  assert.equal(store.read(binding, receipt.evidence.attemptId, exact, conversation.runtimeProviderOutcome.resetAtMs).resetAtMs, undefined);
  delete receipt.evidence.registrationHash;
  receipt.evidence.registrationRevision = exact.legacyRegistrationRevision;
  fs.writeFileSync(receiptPath, JSON.stringify(receipt) + "\n");
  assert.deepEqual(store.read(binding, receipt.evidence.attemptId, exact), conversation.runtimeProviderOutcome);
  assert.equal(store.read(binding, receipt.evidence.attemptId, { ...exact, legacyRegistrationRevision: exact.legacyRegistrationRevision + 1 }), undefined);
  reopened.revoke(f.scope.workspaceId, catalog.revision);
  assert.equal(files(f, "claude-outcome-").length, 0);
  await assert.rejects(f.read);
});
