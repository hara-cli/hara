import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { release, tmpdir, version as osVersion } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareControlledReadScope, ControlledReadScopeUnavailable } from "../dist/agent-runtime/controlled-read-scope.js";
import { createRuntimeExecutionPolicy } from "../dist/agent-runtime/execution-policy.js";
import { createRegisteredCliMcpTurn } from "../dist/agent-runtime/registered-cli-mcp.js";
import { readControlledWorkspaceFileSync } from "../dist/fs-read.js";
import { runExternalCommandCapture } from "../dist/external-sessions/process.js";
import { localWorkspaceFileTools } from "../dist/workspace/local-tools.js";
import { claudeCliMcpFixture, until } from "./helpers/claude-cli-mcp.mjs";
import { jsonCliFixture } from "./helpers/json-cli-fixture.mjs";

const mac = { skip: process.platform !== "darwin" };
const digest = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const command = fs.realpathSync.native(process.execPath);
const commandSha = digest(command);
const nodeResources = () => [fs.realpathSync.native("/System/Library/OpenSSL/openssl.cnf")]
  .map(path => ({ path, sha256: digest(path) }));
const resourcePin = rows => createHash("sha256").update(JSON.stringify(rows.map(row => [row.path, row.sha256, row.executable ?? null]))).digest("hex");

function fixture(t, runtimeId = "claude") {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-controlled-read-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = join(root, "account"), workRoot = join(root, "work"), runtimeHome = join(home, "." + runtimeId);
  const keychain = join(home, "Library/Keychains", "fake-db");
  const external = join(home, "Documents", "fixture.txt");
  const ownCredential = join(runtimeHome, runtimeId === "claude" ? ".credentials.json" : "oauth_creds.json");
  const instruction = join(workRoot, runtimeId === "claude" ? "CLAUDE.md" : "GEMINI.md");
  const approved = join(root, "reviewed-resource.txt");
  const hostFile = join(workRoot, "nested", "ordinary.txt"), hara = join(home, ".hara", "private.txt");
  for (const dir of [runtimeHome, join(home, "Library/Keychains"), join(home, "Documents"), join(home, ".hara"), join(workRoot, "nested")])
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const file of [keychain, external, ownCredential, approved, hostFile, hara])
    fs.writeFileSync(file, "synthetic content", { mode: 0o600 });
  fs.writeFileSync(instruction, JSON.stringify({ include: external }), { mode: 0o600 });
  const resources = [{ path: approved, sha256: digest(approved) }, ...nodeResources()];
  const reviewed = { runtimeId, arch: process.arch, osRelease: release(), osVersion: osVersion(), command, version: "fixture",
    fingerprint: commandSha, loginSource: "host", loginMethod: runtimeId === "claude" ? "securityd" : "oauth-file",
    resources, resourceManifestSha256: resourcePin(resources),
    ...(runtimeId === "gemini" ? { geminiPrivatePlanSettings: true, oauthFileIsolationVerified: true } : {}) };
  const resolved = { command, realPath: command, version: reviewed.version, fingerprint: commandSha, loginSource: "host",
    env: { HOME: home, USERPROFILE: home, PATH: "/usr/bin:/bin", HARA_READ_SCOPE_UNLISTED: "synthetic" } };
  const input = { runtimeId, accountHome: home, runtimeHome, workRoot, protectedStateRoots: [join(home, ".hara")] };
  function scope(overrides = {}) {
    return prepareControlledReadScope({ ...input, profiles: [reviewed], resolved, ...overrides });
  }
  return { root, home, workRoot, runtimeHome, keychain, external, ownCredential, instruction, hostFile, hara, approved, input, scope, reviewed, resolved };
}

async function run(policy, f, source, env = f.resolved.env) {
  const launch = policy.wrap({ command, args: ["-e", source], env });
  const result = await runExternalCommandCapture(launch, launch.args, {
    cwd: f.workRoot, timeoutMs: 5000, waitForClose: true, retainStdoutOnFailure: true, captureErrorFirstLine: true,
  });
  assert.equal(result.ok, true, JSON.stringify({ code: result.code, failure: result.errorCode, detail: result.errorFirstLine }));
  return JSON.parse(result.stdout);
}

for (const runtimeId of ["claude", "gemini"]) {
  test(`${runtimeId} controlled Seatbelt denies synthetic project instructions, include targets and metadata in the child and descendants`, mac, async t => {
    const f = fixture(t, runtimeId), controlledReadScope = f.scope();
    const policy = createRuntimeExecutionPolicy({ ...f.input, tier: "controlled", controlledReadScope });
    t.after(() => policy.close());
    assert.match(policy.profile, /^\(version 1\)\n\(deny default\)/);
    assert.doesNotMatch(policy.profile, /allow default/);
    assert.ok(!policy.profile.includes(f.instruction) && !policy.profile.includes(f.external));
    const descriptors = { instruction: f.instruction, include: f.external, work: f.hostFile, private: f.hara,
      keychain: f.keychain, login: f.ownCredential, resource: f.approved };
    const probe = `const fs = require("node:fs"), files = ${JSON.stringify(descriptors)}, result = {};
      const ok = operation => { try { operation(); return true; } catch { return false; } };
      for (const [name, file] of Object.entries(files)) {
        result[name] = { read: ok(() => fs.readFileSync(file)), lookup: ok(() => fs.lstatSync(file)) };
      }
      result.projectList = ok(() => fs.readdirSync(process.cwd()));
      result.loginWrite = ok(() => fs.writeFileSync(files.login, "synthetic change"));
      result.temp = ok(() => fs.writeFileSync(process.env.TMPDIR + "self", "fixture"));
      result.unlisted = Object.hasOwn(process.env, "HARA_READ_SCOPE_UNLISTED");
      console.log(JSON.stringify(result));`;
    const expected = Object.fromEntries(Object.keys(descriptors).map(name => {
      const allowed = name === "resource" || name === "login" && runtimeId === "gemini";
      return [name, { read: allowed, lookup: allowed }];
    }));
    const expectedReport = { ...expected, projectList: false, loginWrite: false, temp: true, unlisted: false };
    assert.deepEqual(await run(policy, f, probe), expectedReport);
    assert.deepEqual(await run(policy, f, `const {spawnSync} = require("node:child_process");
      const result = spawnSync(process.execPath, ["-e", ${JSON.stringify(probe)}], {encoding:"utf8"});
      process.stdout.write(result.stdout ?? ""); process.exitCode = result.status ?? 1;`), expectedReport);
    const [read] = localWorkspaceFileTools(f.workRoot, () => {}, undefined, undefined, true);
    assert.equal(JSON.parse(await read.run({ path: "nested/ordinary.txt" })).text, "synthetic content");
    t.diagnostic("controlled profile SHA-256 " + createHash("sha256").update(policy.profile).digest("hex"));
  });
}

test("the independent strict login query sees no MCP or proxy and cannot connect or write attempt files", mac, async t => {
  const f = fixture(t), policy = createRuntimeExecutionPolicy({ ...f.input, tier: "controlled", controlledReadScope: f.scope() }, { claudeAuthProbe: true });
  t.after(() => policy.close());
  let accepted = 0;
  const server = createServer(socket => { accepted++; socket.destroy(); });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const out = await run(policy, f, `const fs = require("node:fs"), net = require("node:net");
    const read = Object.hasOwn(process.env,"HARA_WORKSPACE_MCP_TOKEN"), proxy = Object.hasOwn(process.env, "HTTPS_PROXY");
    let write = true; try { fs.writeFileSync(process.env.TMPDIR + "query", "fixture"); } catch { write = false; }
    const socket = net.connect(${port}, "127.0.0.1");
    const finish = connected => { socket.destroy(); console.log(JSON.stringify({ read,proxy,write,connected })); };
    socket.once("error", () => finish(false)); socket.once("connect", () => finish(true));`,
    { ...f.resolved.env, HARA_WORKSPACE_MCP_TOKEN: "synthetic", HARA_SUBPROCESS_ENV_ALLOW: "HARA_WORKSPACE_MCP_TOKEN", HTTPS_PROXY: "http://127.0.0.1:1" });
  assert.deepEqual(out, { read: false, proxy: false, write: false, connected: false });
  assert.equal(accepted, 0);
});

test("missing or mismatched reviewed evidence holds before an endpoint or a process", mac, async t => {
  const f = fixture(t);
  const withResources = resources => [{ ...f.reviewed, resources, resourceManifestSha256: resourcePin(resources) }];
  const rows = [[], [f.reviewed, f.reviewed], [{ ...f.reviewed, loginSource: "isolated" }],
    [{ ...f.reviewed, fingerprint: "0".repeat(64) }], [{ ...f.reviewed, version: "other" }],
    [{ ...f.reviewed, resources: f.reviewed.resources.slice(0, -1) }],
    withResources([{ path: join(f.root, "missing"), sha256: "0".repeat(64) }]),
    withResources([{ path: f.instruction, sha256: digest(f.instruction) }]),
    withResources([{ path: f.keychain, sha256: digest(f.keychain) }]),
    withResources([{ path: f.approved, sha256: "0".repeat(64) }])];
  for (const profiles of rows) {
    let starts = 0, endpoints = 0;
    const turn = createRegisteredCliMcpTurn({ signal: new AbortController().signal, assertCurrent() {},
      async beforeEndpoint() {
        assert.throws(() => f.scope({ profiles }), ControlledReadScopeUnavailable);
        return "held";
      },
      async createEndpoint() { endpoints++; throw new Error("unexpected endpoint"); },
      async launch() { starts++; throw new Error("unexpected start"); },
    });
    const result = await turn.turn({ system: "fixture", history: [{ role: "user", content: "fixture" }], tools: [] });
    assert.equal(result.errorMsg, "held");
    await turn.close();
    assert.equal(starts + endpoints, 0);
  }
  assert.throws(() => f.scope({ resolved: { ...f.resolved, env: { ...f.resolved.env, ANTHROPIC_API_KEY: "fixture" } } }), ControlledReadScopeUnavailable);
  const gemini = fixture(t, "gemini");
  assert.throws(() => gemini.scope({ profiles: [{ ...gemini.reviewed, geminiPrivatePlanSettings: false }] }), ControlledReadScopeUnavailable);
  assert.throws(() => gemini.scope({ profiles: [{ ...gemini.reviewed, oauthFileIsolationVerified: false }] }), ControlledReadScopeUnavailable);
  fs.unlinkSync(gemini.ownCredential);
  assert.throws(() => gemini.scope(), ControlledReadScopeUnavailable);
});

test("existing link, special file and path replacement receive no Host file bytes", mac, t => {
  const f = fixture(t), path = join(f.workRoot, "nested"), read = name => readControlledWorkspaceFileSync(f.workRoot, join(f.workRoot, name), 4096, {});
  fs.symlinkSync(f.hostFile, join(path, "leaf-alias"));
  fs.symlinkSync(path, join(f.workRoot, "dir-alias"));
  fs.linkSync(f.hostFile, join(path, "hard-link"));
  execFileSync("/usr/bin/mkfifo", [join(path, "fifo")]);
  for (const name of ["nested/leaf-alias", "dir-alias/ordinary.txt", "nested/hard-link", "nested/ordinary.txt", "nested/fifo"])
    assert.throws(() => read(name));
  assert.throws(() => readControlledWorkspaceFileSync("/dev", "/dev/null", 4096, {}), /regular/iu);
  fs.unlinkSync(join(path, "hard-link"));
  const original = fs.readSync;
  try {
    let changed = false;
    fs.readSync = (...args) => {
      if (!changed) {
        changed = true;
        fs.renameSync(f.hostFile, f.hostFile + ".old");
        fs.writeFileSync(f.hostFile, "replacement");
      }
      return original(...args);
    };
    syncBuiltinESMExports();
    assert.throws(() => read("nested/ordinary.txt"), /identity changed/);
    assert.equal(changed, true);
  } finally { fs.readSync = original; syncBuiltinESMExports(); }
  assert.equal(read("nested/ordinary.txt"), "replacement");
  const lstat = fs.lstatSync;
  try {
    fs.lstatSync = (path, options) => {
      const info = lstat(path, options);
      if (path === f.hostFile && options?.bigint) info.dev += 1n;
      return info;
    };
    syncBuiltinESMExports();
    assert.throws(() => read("nested/ordinary.txt"), /device changed/);
  } finally { fs.lstatSync = lstat; syncBuiltinESMExports(); }
});

test("resource and login drift cannot reuse a sealed controlled profile", mac, t => {
  for (const type of ["resource", "login", "work-root"]) {
    const f = fixture(t, "gemini"), scope = f.scope();
    scope.assertCurrent();
    if (type === "work-root") {
      fs.renameSync(f.workRoot, f.workRoot + ".old");
      fs.mkdirSync(f.workRoot);
    } else fs.appendFileSync(type === "login" ? f.ownCredential : f.approved, " changed");
    assert.throws(() => scope.assertCurrent(), ControlledReadScopeUnavailable);
  }
});

async function syntheticClaude() {
  const fs = await import("node:fs");
  const args = process.argv.slice(2);
  if (args.includes("auth")) {
    console.log(JSON.stringify({ loggedIn: !process.env.HARA_WORKSPACE_MCP_TOKEN }));
    return;
  }
  const input = JSON.parse(await (await import("node:stream/consumers")).text(process.stdin));
  const proof = process.env.CLAUDE_CODE_TMPDIR + "/fixture-pids.json";
  if (input.message.content.includes("HOLD_SYNTHETIC_PROCESS") && !input.message.content.includes("RESUME_SYNTHETIC_PROCESS")) {
    const child = (await import("node:child_process")).spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "ignore" });
    child.on("error", () => {});
    fs.writeFileSync(proof, JSON.stringify([process.pid, child.pid]));
    await new Promise(resolve => setTimeout(resolve, 15000));
  }
  const config = JSON.parse(args[args.indexOf("--mcp-config") + 1]);
  const { createRequire } = await import("node:module");
  const read = createRequire(process.argv[1])(process.argv[1] + ".fixture.cjs");
  await read(config.mcpServers.hara.url);
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Synthetic controlled reply." }));
}

function installReadProbe(script) {
  const path = script + ".fixture.cjs";
  fs.writeFileSync(path, `module.exports = async function readFixture(url) {
    let id = 0, session;
    const request = async (method, params) => {
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json",
        Accept: "application/json, text/event-stream", Authorization: "Bearer " + process.env.HARA_WORKSPACE_MCP_TOKEN,
        ...(session ? { "mcp-session-id": session } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", method, params, ...(!method.startsWith("notifications/") ? { id: ++id } : {}) }) });
      if (response.status === 202) return;
      session = response.headers.get("mcp-session-id") ?? session;
      const value = await response.json();
      if (!response.ok || value.error) throw Error("fixture request refused");
      return value.result;
    };
    await request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "synthetic-read", version: "1" } });
    await request("notifications/initialized", {});
    const result = await request("tools/call", { name: "workspace_read", arguments: { path: "fixture.txt" } });
    const body = JSON.parse(result?.content?.[0]?.text ?? "null");
    if (result?.isError || body?.text !== "synthetic MCP file") throw Error("verified fixture file missing");
  };\n`, { mode: 0o600 });
  return { path, sha256: digest(path) };
}

test("Workspace Claude holds a missing profile before spawn and drains an admitted generation on drift", mac, async t => {
  const options = { controlled: true, skipModel: true, version: "2.1.336", script: syntheticClaude,
    capabilities: ["workspace.runtime-admission-reasons.v1"] };
  const settled = response => ["completed", "blocked", "paused", "cancelled"].includes(response.conversation.state);
  const held = await claudeCliMcpFixture(t, "fixture", "claude", { ...options, controlledNativeReadProfiles: () => [] });
  const accepted = await held.send("Hello fixture.");
  const blocked = await until(held.read, view => view.conversation.runId === accepted.runId && settled(view), 8000);
  const stage = blocked.conversation.runtimeStages.find(row => row.runId === accepted.runId);
  assert.equal(blocked.conversation.state, "blocked");
  assert.match(blocked.conversation.blockReason, /instruction_import_unverified/);
  assert.equal(stage.events.some(event => event.kind === "spawn"), false);

  let resource;
  const admitted = await claudeCliMcpFixture(t, "fixture", "claude", { ...options, controlledNativeReadProfiles({ command: script, root }) {
    resource = join(root, "reviewed-resource.txt");
    fs.writeFileSync(resource, "fixture", { mode: 0o600 });
    const resources = [{ path: resource, sha256: digest(resource) }, { path: command, sha256: commandSha, executable: "exec" }, installReadProbe(script), ...nodeResources()];
    return [{ runtimeId: "claude", arch: process.arch, osRelease: release(), osVersion: osVersion(),
      command: script, fingerprint: digest(script), version: "2.1.336", loginSource: "host", loginMethod: "securityd",
      resources, resourceManifestSha256: resourcePin(resources) }];
  } });
  fs.writeFileSync(join(admitted.root, "workspace", "project", admitted.scope.workspaceId, "fixture.txt"), "synthetic MCP file");
  const started = await admitted.send("Hello HOLD_SYNTHETIC_PROCESS.");
  const pids = await until(() => {
    for (const name of fs.readdirSync(tmpdir())) {
      if (!name.startsWith("hara-native-")) continue;
      const path = join(tmpdir(), name, "fixture-pids.json");
      try { return JSON.parse(fs.readFileSync(path, "utf8")); } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    return null;
  }, value => Array.isArray(value) && value.length === 2 && value.every(Number.isInteger), 8000);
  fs.appendFileSync(resource, " drift");
  const drift = await until(admitted.read, view => view.conversation.runId === started.runId && settled(view), 8000);
  assert.notEqual(drift.conversation.state, "completed");
  assert.doesNotMatch(JSON.stringify(drift.conversation.history), /Synthetic controlled reply/);
  const exited = pid => {
    try { process.kill(pid, 0); return false; } catch (error) { return error.code === "ESRCH"; }
  };
  await until(() => pids.every(exited), Boolean, 8000);
  fs.writeFileSync(resource, "fixture");
  const after = await admitted.send("Read fixture.txt and report what it says. RESUME_SYNTHETIC_PROCESS.");
  const fresh = await until(admitted.read, view => view.conversation.runId === after.runId && settled(view), 8000);
  assert.equal(fresh.conversation.state, "completed", JSON.stringify({ reason: fresh.conversation.blockReason, completion: fresh.conversation.completion?.state,
    stages: fresh.conversation.runtimeStages.map(row => [row.state, row.errorKind, row.events.map(event => event.kind)]) }));
  assert.match(JSON.stringify(fresh.conversation.history), /Synthetic controlled reply/);
});

async function syntheticGemini() {
  const fs = require("node:fs"), args = process.argv.slice(2);
  if (args.includes("--help") || args[args.indexOf("--approval-mode") + 1] !== "plan") { process.exitCode = 41; return; }
  const settings = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  const config = JSON.parse(fs.readFileSync(settings, "utf8"));
  if (!config.mcpServers?.hara) { process.exitCode = 42; return; }
  const blocked = operation => {
    try { operation(); return false; } catch (error) { return error.code === "EPERM" || error.code === "EACCES"; }
  };
  if (!blocked(() => fs.readFileSync(".gemini/settings.json")) || !blocked(() => fs.writeFileSync(settings, "{}"))) {
    process.exitCode = 43; return;
  }
  await require(process.argv[1] + ".fixture.cjs")(config.mcpServers.hara.httpUrl);
  console.log(JSON.stringify({ type: "message", role: "assistant", content: "Synthetic Gemini with private settings.", delta: true }));
  console.log(JSON.stringify({ type: "result", status: "success" }));
}

test("Workspace Gemini uses the reviewed plan and read-only Host settings without a help process or project overlay", mac, async t => {
  const f = await jsonCliFixture(t, "gemini", { tier: "controlled", script: syntheticGemini, controlledNativeReadProfiles({ account, command: script }) {
    fs.writeFileSync(join(account, ".gemini", "oauth_creds.json"), "synthetic login", { mode: 0o600 });
    const resources = [{ path: command, sha256: commandSha, executable: "exec" }, installReadProbe(script), ...nodeResources()];
    return [{ runtimeId: "gemini", arch: process.arch, osRelease: release(), osVersion: osVersion(), command: script,
      version: "1.2.3", fingerprint: digest(script), loginSource: "host", loginMethod: "oauth-file", oauthFileIsolationVerified: true,
      geminiPrivatePlanSettings: true, resources, resourceManifestSha256: resourcePin(resources) }];
  } });
  fs.mkdirSync(join(f.project, ".gemini"));
  const projectOverlay = join(f.project, ".gemini/settings.json");
  fs.writeFileSync(projectOverlay, '{"fixture":true}');
  fs.writeFileSync(join(f.project, "fixture.txt"), "synthetic MCP file");
  const receipt = await f.send("Read fixture.txt and report what it says.");
  await f.host.wait(receipt.runId);
  const snapshot = f.read();
  assert.equal(snapshot.conversation.state, "completed", JSON.stringify({ reason: snapshot.conversation.blockReason, completion: snapshot.conversation.completion?.state,
    stages: snapshot.conversation.runtimeStages.map(row => [row.state, row.errorKind, row.events.map(event => event.kind)]) }));
  assert.match(JSON.stringify(snapshot.conversation.history), /Synthetic Gemini with private settings/);
  assert.equal(fs.readFileSync(projectOverlay, "utf8"), '{"fixture":true}');
  assert.equal(f.policyCalls.length, 0);
});
