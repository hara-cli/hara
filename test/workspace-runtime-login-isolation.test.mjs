import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { workspaceHostSources } from "../dist/workspace/local-cli.js";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { startLocalWorkspaceServe } from "../dist/serve/local-workspace.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { WorkspaceRuntimeInstaller } from "../dist/workspace/runtime-install.js";
import { createRuntimeExecutionPolicy } from "../dist/agent-runtime/execution-policy.js";
import { runExternalCommandCapture } from "../dist/external-sessions/process.js";
import { createJsonRpcRequester } from "./helpers/observable-wait.mjs";

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-runtime-login-isolation-")));
  const osHome = join(root, "account"), hostHome = join(root, "gui-home"), legacyHome = join(root, "legacy"), stateRoot = join(root, "state");
  for (const path of [osHome, hostHome, legacyHome, stateRoot]) fs.mkdirSync(path, { mode: 0o700 });
  const env = { HOME: join(stateRoot, "home"), HARA_WORKSPACE_HOST_HOME: hostHome,
    HARA_WORKSPACE_DISCOVERY_HOME: legacyHome, HARA_WORKSPACE_LEGACY_SOURCE_HOME: legacyHome,
    HARA_CANDIDATE_USE_HOST_RUNTIME_LOGIN: "1" };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, osHome, hostHome, legacyHome, stateRoot, env };
}

test("candidate runtime login source requires exact canonical OS account and never follows a bare opt-in", t => {
  const f = fixture(t), { env, osHome, hostHome, legacyHome } = f;
  const original = { hostHome, discoveryHome: legacyHome, legacySourceHome: legacyHome };
  assert.deepEqual(workspaceHostSources(env, osHome), original, "the official env_clear launch sends no route");
  assert.deepEqual(workspaceHostSources({ ...env, HARA_CANDIDATE_USE_HOST_RUNTIME_LOGIN: "0" }, osHome), original);
  const route = home => ({ ...env, HARA_WORKSPACE_RUNTIME_LOGIN_HOME: home });
  assert.deepEqual(workspaceHostSources(route(osHome), osHome), { ...original, runtimeLoginHome: osHome });
  const alias = join(f.root, "account-alias"); fs.symlinkSync(osHome, alias);
  assert.deepEqual(workspaceHostSources(route(alias), osHome), { ...original, runtimeLoginHome: osHome });
  const file = join(f.root, "not-home"); fs.writeFileSync(file, "synthetic");
  for (const bad of ["", ".", "/", legacyHome, file, join(f.root, "missing"), osHome + "\n"]) {
    assert.throws(() => workspaceHostSources(route(bad), osHome), /^Error: Workspace runtime login home does not match the OS account or isolated sources$/);
  }
  for (const key of ["HARA_WORKSPACE_HOST_HOME", "HARA_WORKSPACE_DISCOVERY_HOME", "HARA_WORKSPACE_LEGACY_SOURCE_HOME"]) {
    const missing = route(osHome); delete missing[key];
    assert.throws(() => workspaceHostSources(missing, osHome), /isolated sources/);
    assert.throws(() => workspaceHostSources({ ...route(osHome), [key]: alias }, osHome), /isolated sources/);
  }
  assert.throws(() => new LocalWorkspaceHost(f.stateRoot, { runtimeLoginHome: osHome }), /separate Host home/);
});

test("macOS passwd lookup ignores process HOME and fails closed on wrong uid", { skip: process.platform !== "darwin" }, t => {
  const f = fixture(t), uid = process.geteuid(); let returnedUid = uid, calls = 0;
  const original = childProcess.execFileSync;
  try {
    t.mock.method(childProcess, "execFileSync", (command, args, options) => {
      if (command !== "/usr/bin/id") return original(command, args, options);
      calls++; assert.deepEqual(args, ["-P"]); assert.deepEqual(options.env, { PATH: "/usr/bin:/bin" });
      return ["fixture", "*", String(returnedUid), "20", "", "0", "0", "Fixture", f.osHome, "/bin/zsh"].join(":") + "\n";
    });
    syncBuiltinESMExports();
    const env = { ...f.env, HARA_WORKSPACE_RUNTIME_LOGIN_HOME: f.osHome };
    assert.equal(workspaceHostSources(env).runtimeLoginHome, f.osHome);
    assert.throws(() => workspaceHostSources({ ...env, HARA_WORKSPACE_RUNTIME_LOGIN_HOME: f.legacyHome }), /does not match/);
    returnedUid = uid + 1;
    assert.throws(() => workspaceHostSources(env), /does not match/);
    assert.equal(calls, 3);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("isolated Workspace only discovers the account agy; no host data lane receives the account home", { skip: process.platform !== "darwin", timeout: 45_000 }, async t => {
  const f = fixture(t), { osHome, hostHome, legacyHome, stateRoot } = f;
  const protectedHomes = [join(osHome, ".hara"), join(osHome, ".claude"), join(osHome, ".codex")];
  const accountCanary = join(protectedHomes[0], "config.json"), claudeCanary = join(protectedHomes[1], "projects/private/memory/fixture.txt");
  const codexCanary = join(protectedHomes[2], "memories/fixture.txt");
  const command = join(osHome, ".local/bin/agy"), runtimeHome = join(osHome, ".gemini/antigravity-cli");
  for (const path of [dirname(command), runtimeHome, dirname(accountCanary), dirname(claudeCanary), dirname(codexCanary), join(hostHome, "allowed-project")])
    fs.mkdirSync(path, { recursive: true, mode: 0o700 });
  for (const file of [accountCanary, claudeCanary, codexCanary]) fs.writeFileSync(file, "SYNTHETIC_PRIVATE_CANARY", { mode: 0o600 });
  fs.writeFileSync(command, "#!/bin/sh\necho 1.5.25\n", { mode: 0o700 });
  for (const path of protectedHomes) fs.chmodSync(path, 0);
  const attempts = [];
  const check = (method, path) => {
    if (typeof path === "string" && protectedHomes.some(root => path === root || path.startsWith(root + "/"))) {
      attempts.push(method); throw new Error("Forbidden synthetic account data access");
    }
  };
  let handle, socket, installer, policy; const probes = [];
  try {
    // Catch both content reads and metadata enumeration, including attempts a caller might swallow.
    const guard = (target, method) => {
      const original = target[method];
      t.mock.method(target, method, function (path, ...args) { check(method, path); return Reflect.apply(original, this, [path, ...args]); });
    };
    for (const method of ["readFileSync", "readdirSync", "openSync", "statSync", "lstatSync", "accessSync", "existsSync", "readFile", "readdir", "open", "stat", "lstat", "access"]) guard(fs, method);
    for (const method of ["readFile", "readdir", "open", "stat", "lstat", "access", "realpath"]) guard(fs.promises, method);
    guard(fs.realpathSync, "native");
    syncBuiltinESMExports();
    const discover = WorkspaceRuntimeInstaller.prototype.discover;
    t.mock.method(WorkspaceRuntimeInstaller.prototype, "discover", function (...args) { installer = this; return discover.apply(this, args); });
    const sources = workspaceHostSources({ ...f.env, HARA_WORKSPACE_RUNTIME_LOGIN_HOME: osHome }, osHome);
    handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0 }, {
      root: stateRoot, mode: "workspace", version: "fixture", ...sources, credentialVault: new MemoryCredentialVault(),
      runtimeInstallerOptions: { accountHome: () => osHome, discovery: {
        // The trusted fake probe supplies commands, but must NOT override either separated home.
        home: legacyHome, probeHome: osHome, path: "/usr/bin:/bin", shell: "/bin/bash", systemBins: [],
        run: async (path, args, env) => {
          if (args[0] === "-lic") { assert.equal(env.HOME, osHome); return null; }
          if (path === command && args[0] === "--version") { assert.equal(env.HOME, hostHome); assert.equal(env.USERPROFILE, hostHome); probes.push("agy"); return "1.5.25"; }
          // No real executable or shell is invoked by this test.
          return null;
        },
      } },
    });
    socket = new WebSocket("ws://127.0.0.1:" + handle.port);
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    const rpc = createJsonRpcRequester(socket, { idleMs: 8000, maxMs: 20_000 });
    const init = await rpc("initialize", { token: handle.token, clientCapabilities: ["workspace.extensions.owner-review.v1"] });
    assert.equal(init.workspace.workspaces.length, 0, "account legacy data must not be imported");
    const workspace = await rpc("workspace.create", { label: "Synthetic isolated candidate", expectedRevision: init.workspace.revision });
    const scope = { workspaceId: workspace.workspaceId, expectedGeneration: workspace.resourceGeneration };
    await rpc("workspace.select", { workspaceId: scope.workspaceId, expectedRevision: (await rpc("workspace.list", {})).revision });
    const detected = await rpc("workspace.runtime.detect", scope);
    const agy = detected.options.find(row => row.runtimeId === "agy");
    assert.equal(agy?.state, "detected"); assert.ok(agy.fingerprint);
    assert.deepEqual(detected.options.filter(row => row.state === "detected").map(row => row.runtimeId), ["agy"]);
    assert.deepEqual(probes, ["agy"]);
    await rpc("workspace.runtime.registerLocal", { ...scope, runtimeId: "agy", fingerprint: agy.fingerprint, approved: true, loginSource: "host" });
    assert.ok(installer);
    const resolved = installer.resolveBound("agy");
    assert.equal(resolved.command, command); assert.equal(resolved.env.HOME, osHome); assert.equal(resolved.env.USERPROFILE, osHome);
    const dirs = installer.executionPolicyDirectories("agy", resolved);
    assert.equal(dirs.accountHome, osHome); assert.equal(dirs.runtimeHome, runtimeHome);
    const snapshot = await rpc("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: null });
    const views = [await rpc("workspace.preferences.get", {}), await rpc("workspace.features.list", scope),
      await rpc("workspace.extensions.review.list", scope), await rpc("workspace.credentialStorage.get", {}), snapshot];
    await rpc("workspace.agents.createBatch", { ...scope, runId: randomUUID(), expectedCatalogRevision: snapshot.agentRevision,
      rows: [{ draftKey: "pi", username: "syntheticpi", profile: { displayName: "Synthetic Pi" }, instructions: "Fixture", runtimeId: "pi", permissionTier: "controlled" }] });
    const colleague = (await rpc("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: null })).agents.find(row => row.kind === "colleague");
    assert.ok(colleague);
    const agentScope = { ...scope, agentId: colleague.agentId, agentEpoch: colleague.agentEpoch };
    await rpc("workspace.agent.select", { ...scope, agentId: colleague.agentId });
    const grants = await rpc("workspace.folder-grants.list", agentScope);
    const granted = await rpc("workspace.folder-grants.register", { ...agentScope, expectedRevision: grants.revision, confirmed: true, path: join(hostHome, "allowed-project") });
    assert.equal(granted.grants.length, 1, "folder grant must use gui-home, not discovery or runtime login home");
    assert.doesNotMatch(JSON.stringify(views), /SYNTHETIC_PRIVATE_CANARY/);
    socket.terminate(); socket = undefined; await handle.close(); handle = undefined;
    assert.deepEqual(attempts, [], "preferences, credentials, legacy, features, reviews and folder grants must not even inspect account namespaces");
    t.mock.restoreAll(); syncBuiltinESMExports();
    for (const path of protectedHomes) fs.chmodSync(path, 0o700);

    // Make the synthetic protected files readable by the owner before proving that Seatbelt,
    // rather than chmod 000, denies native reads and writes to both protected data roots.
    const stateCanary = join(dirs.protectedStateRoots[0], "isolation-fixture.txt");
    fs.writeFileSync(stateCanary, "SYNTHETIC_STATE_CANARY", { mode: 0o600 });
    assert.equal(fs.readFileSync(accountCanary, "utf8"), "SYNTHETIC_PRIVATE_CANARY");
    const project = join(f.root, "native-work"); fs.mkdirSync(project, { mode: 0o700 });
    policy = createRuntimeExecutionPolicy({ runtimeId: "agy", tier: "controlled", workRoot: project, ...dirs, loginSource: "host" });
    const script = `const fs=require('node:fs'); const results=[]; for(const file of ${JSON.stringify([accountCanary, stateCanary])}) { for(const op of [()=>fs.readFileSync(file),()=>fs.writeFileSync(file,'UNEXPECTED')]) { try{op();results.push(false)}catch(e){results.push(['EACCES','EPERM'].includes(e.code))} } } console.log(JSON.stringify(results));`;
    const launch = policy.wrap({ command: process.execPath, args: ["-e", script], env: { HOME: osHome, USERPROFILE: osHome, PATH: "/usr/bin:/bin" } });
    const result = await runExternalCommandCapture(launch, launch.args, { cwd: project, timeoutMs: 10000, waitForClose: true });
    assert.equal(result.ok, true); assert.deepEqual(JSON.parse(result.stdout), [true, true, true, true]);
    assert.equal(fs.readFileSync(accountCanary, "utf8"), "SYNTHETIC_PRIVATE_CANARY");
    assert.equal(fs.readFileSync(stateCanary, "utf8"), "SYNTHETIC_STATE_CANARY");
  } finally {
    socket?.terminate();
    try { await handle?.close(); }
    finally {
      try { await policy?.close(); }
      finally { t.mock.restoreAll(); syncBuiltinESMExports(); for (const path of protectedHomes) fs.chmodSync(path, 0o700); }
    }
  }
});
