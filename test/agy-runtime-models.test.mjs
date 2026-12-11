import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WebSocket } from "ws";
import { LocalWorkspaceCatalog } from "../dist/workspace/local-catalog.js";
import { WorkspaceResources } from "../dist/workspace/resources.js";
import { WorkspaceResourceStorage } from "../dist/workspace/resource-context.js";
import { WorkspaceRuntimeInstaller } from "../dist/workspace/runtime-install.js";
import { WorkspaceRuntimeModels, parseAgyModels } from "../dist/workspace/runtime-models.js";
import { WorkspaceConnectionStoreV2 } from "../dist/workspace/connections.js";
import { WorkspaceSessionLease } from "../dist/workspace/session-lease.js";
import { AgentRuntimeRegistry } from "../dist/agent-runtime/registry.js";
import { createTaskExecution } from "../dist/session/task.js";
import { captureWorkspaceProjectIdentity, freezeWorkspaceRunBinding, NATIVE_ZERO_CONNECTION_RUNTIMES, runtimeRequiresWorkspaceConnection, workspaceAgentBindingHash } from "../dist/workspace/run-binding.js";
import {
  attachWorkspaceRuntimeModel,
  bindWorkspaceRunOptions,
  beginWorkspaceGovernedRun,
  closeWorkspaceRunPermit,
  createWorkspaceRunPermit,
} from "../dist/workspace/execution.js";
import { startLocalWorkspaceServe } from "../dist/serve/local-workspace.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { prepareWorkspaceCompletionConnectionReplacement } from "../dist/workspace/completion-evidence-store.js";
import { createJsonRpcRequester } from "./helpers/observable-wait.mjs";

function makeFakeAgyBinary(accountHome, { modelsOutput = null } = {}) {
  const binPath = join(accountHome, ".local/bin/agy");
  mkdirSync(dirname(binPath), { recursive: true, mode: 0o700 });
  let modelsBranch = "";
  if (modelsOutput !== null) {
    const outPath = join(dirname(binPath), "agy-models.out");
    writeFileSync(outPath, modelsOutput, { mode: 0o600 });
    modelsBranch = `if [ "$1" = "models" ]; then
  if [ -n "$SSH_CLIENT" ] || [ -n "$SSH_CONNECTION" ] || [ -n "$SSH_TTY" ]; then echo "ssh env leaked" >&2; exit 2; fi
  if [ "$NO_COLOR" != "1" ]; then echo "NO_COLOR missing" >&2; exit 3; fi
  cat ${JSON.stringify(outPath)}
  exit 0
fi
`;
  }
  writeFileSync(
    binPath,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo '1.5.25'; exit 0; fi
${modelsBranch}exit 1
`,
    { mode: 0o700 },
  );
  return binPath;
}

test("parseAgyModels strips spinners/ANSI/info banners/control+bidi chars, prepends CLI default, and rejects invalid/duplicate/empty output", () => {
  const raw =
    "Update available: 1.5.26 (run agy update)\n" +
    "Logged in as dev@example.com\n" +
    "ID                             NAME\n" +
    "-----------------------------  --------------------\n" +
    "\r⠋ Fetching available models...\r⠙ Fetching available models...\r" +
    "gemini-4-neon-high             Gemini 4 Neon\u202e (High)\u0007\n" +
    "claude-opus-5-5-high           Claude Opus \u20665.5\u2069 (High) (current)\n" +
    "\x1b[32mgemini-pro-orchestrator-neon\x1b[0m   Orchestrator (Neon)\n";
  const parsed = parseAgyModels(raw);
  assert.deepEqual(
    parsed.map((m) => ({ id: m.id, label: m.label, recommended: m.recommended })),
    [
      { id: "default", label: "CLI default", recommended: true },
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", recommended: undefined },
      { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)", recommended: undefined },
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", recommended: undefined },
    ],
  );
  assert.throws(() => parseAgyModels("gemini-4-neon-high A\ngemini-4-neon-high B\n"), /duplicate IDs/);
  assert.throws(() => parseAgyModels("../escape Bad\n"), /invalid/);
  assert.throws(() => parseAgyModels("\r⠋ Fetching available models...\nUpdate available: 1.5.26\n"), /unavailable/);
});

test("WorkspaceRuntimeModels: agy discovers live models via `agy models` after confirmation, strips SSH env, and persists chosen model",
  { skip: process.platform !== "darwin" }, async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hara-agy-live-models-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const accountHome = join(root, "account");
    const stateHome = join(root, "state");
    mkdirSync(accountHome, { recursive: true, mode: 0o700 });
    mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    const binPath = makeFakeAgyBinary(accountHome, {
      modelsOutput:
        "\r⠋ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)\n" +
        "claude-opus-5-5-high           Claude Opus 5.5 (High)\n",
    });

    const catalog = new LocalWorkspaceCatalog(stateHome);
    const row = catalog.create("Agy Live Models", 1);
    const storage = new WorkspaceResourceStorage(stateHome, row.scope);
    storage.initialize();
    const installer = new WorkspaceRuntimeInstaller(storage, {
      accountHome: () => accountHome,
      discovery: {
        home: accountHome,
        path: `${dirname(binPath)}:/usr/bin:/bin`,
        systemBins: [],
        run: async (candidate, args) => (candidate === binPath && args[0] === "--version" ? "1.5.25" : null),
      },
    });
    const models = new WorkspaceRuntimeModels(storage, installer);
    await installer.discover();

    // Before confirmation: does not spawn agy models; stays on CLI default
    const unconfirmed = await models.formOptions("agy");
    assert.equal(unconfirmed.use, "confirm_first_use");
    assert.equal(unconfirmed.modelSource, "official");
    assert.deepEqual(unconfirmed.models.map((m) => m.id), ["default"]);

    const detected = installer.list().options.find((r) => r.runtimeId === "agy");
    installer.registerLocal("agy", detected.fingerprint, "host");

    // After confirmation: fetches live models via protectedInventory (`agy models`)
    const ready = await models.formOptions("agy");
    assert.equal(ready.use, "ready");
    assert.equal(ready.modelSource, "live");
    assert.equal(ready.defaultModelId, "default");
    assert.equal(ready.effortSupported, false);
    assert.deepEqual(ready.models.map((m) => m.id), ["default", "gemini-4-neon-high", "claude-opus-5-5-high"]);

    const listed = await models.list("agy");
    assert.equal(listed.source, "live");
    assert.deepEqual(listed.models.map((m) => m.id), ["default", "gemini-4-neon-high", "claude-opus-5-5-high"]);

    // Reject unknown model and unsupported effort
    await assert.rejects(() => models.select("agy", "nonexistent-model", 0), /Invalid runtime modelId/);
    await assert.rejects(() => models.select("agy", "gemini-4-neon-high", 0, "high"), /does not report reasoning effort/);

    // Persist live model choice and verify launchSelection returns it directly without spawning `agy models`
    await models.select("agy", "gemini-4-neon-high", 0);
    const afterSelect = await models.list("agy");
    assert.equal(afterSelect.selectedModelId, "gemini-4-neon-high");
    assert.equal(afterSelect.revision, 1);

    // Fresh WorkspaceRuntimeModels (empty cache) + poisoned list/prepareBound: proves zero spawn on launchSelection
    const freshModels = new WorkspaceRuntimeModels(storage, installer);
    let listCalled = false;
    freshModels.list = async () => { listCalled = true; throw new Error("launchSelection must not call list()"); };
    const launch = await freshModels.launchSelection("agy", "build feature");
    assert.equal(listCalled, false);
    assert.deepEqual(launch, { modelId: "gemini-4-neon-high", effort: null, effortSource: "default" });
  });

test("WorkspaceRuntimeModels: agy exposes CLI default before/after confirmation, persists default, and rejects unknown models/effort",
  { skip: process.platform !== "darwin" }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hara-agy-models-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const accountHome = join(root, "account");
  const stateHome = join(root, "state");
  mkdirSync(accountHome, { recursive: true, mode: 0o700 });
  mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  const binPath = makeFakeAgyBinary(accountHome);

  const catalog = new LocalWorkspaceCatalog(stateHome);
  const row = catalog.create("Agy Models", 1);
  const storage = new WorkspaceResourceStorage(stateHome, row.scope);
  storage.initialize();
  const installer = new WorkspaceRuntimeInstaller(storage, {
    accountHome: () => accountHome,
    discovery: {
      home: accountHome,
      path: `${dirname(binPath)}:/usr/bin:/bin`,
      systemBins: [],
      run: async (candidate, args) => (candidate === binPath && args[0] === "--version" ? "1.5.24" : null),
    },
  });
  const models = new WorkspaceRuntimeModels(storage, installer);

  await installer.discover();

  // Before first-use confirmation: formOptions returns CLI default without spawning agy
  const unconfirmed = await models.formOptions("agy");
  assert.equal(unconfirmed.runtimeId, "agy");
  assert.equal(unconfirmed.use, "confirm_first_use");
  assert.equal(unconfirmed.modelSource, "official");
  assert.equal(unconfirmed.defaultModelId, "default");
  assert.equal(unconfirmed.effortSupported, false);
  assert.equal(unconfirmed.models.length, 1);
  assert.equal(unconfirmed.models[0].id, "default");
  assert.equal(unconfirmed.models[0].label, "CLI default");
  assert.equal(unconfirmed.models[0].recommended, true);
  assert.equal(unconfirmed.selected, null);

  // Confirm host registration
  const detected = installer.list().options.find((r) => r.runtimeId === "agy");
  assert.ok(detected?.fingerprint);
  installer.registerLocal("agy", detected.fingerprint, "host");

  // Ready formOptions & list
  const ready = await models.formOptions("agy");
  assert.equal(ready.use, "ready");
  assert.equal(ready.modelSource, "official");
  assert.equal(ready.defaultModelId, "default");
  assert.equal(ready.effortSupported, false);
  assert.deepEqual(ready.models.map((m) => m.id), ["default"]);

  const listed = await models.list("agy");
  assert.equal(listed.runtimeId, "agy");
  assert.equal(listed.source, "documented");
  assert.equal(listed.sourceURL, "https://antigravity.google/docs/cli/reference");
  assert.equal(new URL(listed.sourceURL).protocol, "https:");
  assert.equal(listed.selectedModelId, null);
  assert.equal(listed.selectedEffort, null);
  assert.equal(listed.revision, 0);
  assert.equal(listed.models[0].id, "default");
  assert.equal(listed.models[0].recommended, true);

  assert.equal(await models.effortLaunchable("agy"), false);

  // Default launchSelection resolves to "default" with no effort
  const implicitLaunch = await models.launchSelection("agy", "summarize repo");
  assert.deepEqual(implicitLaunch, { modelId: "default", effort: null, effortSource: "default" });

  // Selecting unknown model or effort is rejected
  await assert.rejects(() => models.select("agy", "gemini-2.5-pro", 0), /Invalid runtime modelId/);
  await assert.rejects(() => models.select("agy", "default", 0, "high"), /does not report reasoning effort/);

  // Selecting "default" persists and bumps revision
  await models.select("agy", "default", 0);
  const afterSelect = await models.list("agy");
  assert.equal(afterSelect.selectedModelId, "default");
  assert.equal(afterSelect.revision, 1);
  const explicitLaunch = await models.launchSelection("agy", "summarize repo");
  assert.deepEqual(explicitLaunch, { modelId: "default", effort: null, effortSource: "default" });
});

test("native zero-connection eligibility is an exact, closed whitelist", () => {
  const native = ["agy", "claude", "codex", "opencode", "gemini", "kimi", "copilot", "cursor", "grok"];
  assert.deepEqual(NATIVE_ZERO_CONNECTION_RUNTIMES, native);
  assert.ok(Object.isFrozen(NATIVE_ZERO_CONNECTION_RUNTIMES));
  for (const id of native) assert.equal(runtimeRequiresWorkspaceConnection(id), false, id);
  for (const id of ["pi", "hara", "future-native", "AGY", " agy", "agy ", "", null, undefined, false, 0, ["agy"], { id: "agy" }, new String("agy")])
    assert.equal(runtimeRequiresWorkspaceConnection(id), true);
});

test("attachWorkspaceRuntimeModel refuses agy because agy runs native ACP directly without Host model transport",
  { skip: process.platform !== "darwin" }, async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hara-agy-attach-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const accountHome = join(root, "account");
    const stateHome = join(root, "state");
    const project = join(root, "project");
    mkdirSync(accountHome, { recursive: true, mode: 0o700 });
    mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    mkdirSync(project, { recursive: true, mode: 0o700 });
    const binPath = makeFakeAgyBinary(accountHome);

    const catalog = new LocalWorkspaceCatalog(stateHome);
    const row = catalog.create("Attach Agy", 1);
    const storage = new WorkspaceResourceStorage(stateHome, row.scope);
    storage.initialize();
    const installer = new WorkspaceRuntimeInstaller(storage, {
      accountHome: () => accountHome,
      discovery: {
        home: accountHome,
        path: `${dirname(binPath)}:/usr/bin:/bin`,
        systemBins: [],
        run: async (candidate, args) => (candidate === binPath && args[0] === "--version" ? "1.5.24" : null),
      },
    });
    await installer.discover();
    const detected = installer.list().options.find((r) => r.runtimeId === "agy");
    installer.registerLocal("agy", detected.fingerprint, "host");
    const resources = new WorkspaceResources(stateHome, row.scope, { runtimeInstaller: installer });
    resources.initialize();
    const main = resources.agents.initializeMain();
    const selected = resources.agents.setRuntime(main.agentId, "agy", main.configRevision, main.agentEpoch);
    const task = resources.agents.bindTask(createTaskExecution("hello", randomUUID()), main.agentId, selected.configRevision, selected.agentEpoch);
    const connections = new WorkspaceConnectionStoreV2(storage);
    connections.add({ label: "Fixture", provider: "openai", baseURL: "http://127.0.0.1:1/v1", apiKey: "fixture", defaultModel: "fixture" }, 0);
    const binding = freezeWorkspaceRunBinding({
      schemaVersion: 1,
      scope: row.scope,
      agent: task.workspaceAgentBinding,
      agentBindingHash: workspaceAgentBindingHash(task.workspaceAgentBinding),
      connection: connections.capture(),
      runtimeContract: "hara-governed-runtime-v1",
      project: captureWorkspaceProjectIdentity(project),
      sessionId: randomUUID(),
      runId: randomUUID(),
      lineage: { rootRunId: null, parentRunId: null, depth: 0 },
      createdAt: new Date().toISOString(),
      host: { hostId: catalog.read().hostId, hostEpoch: 1, grantId: row.grantId, grantRevision: 1, actorId: row.actorId, policyRevision: 1 },
      budget: { maxRounds: 12, maxToolCalls: 32, maxTokens: 32000, timeoutMs: 60000 },
    });
    task.workspaceRunBinding = binding;
    const lease = WorkspaceSessionLease.acquire(storage, binding.sessionId);
    const ac = new AbortController();
    const permit = createWorkspaceRunPermit({
      binding,
      catalog,
      resources,
      storage,
      connections,
      lease,
      cwd: project,
      signal: ac.signal,
      provider: { id: "openai", model: binding.connection.model, async turn() { throw new Error("unused"); } },
      toolNames: [],
      usage: { modelCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
    });
    const options = bindWorkspaceRunOptions(permit, {
      ctx: { cwd: project, sessionId: binding.sessionId, sandbox: "off" },
      signal: ac.signal,
      approval: "auto-edit",
      approvalChannel: true,
      confirm: async () => false,
      hooks: false,
      systemOverride: "Reply concisely",
      taskIntake: { task, current: () => task },
    });
    try {
      const execute = async () => ({ text: "ok", toolUses: [], stopReason: "end_turn" });
      assert.throws(
        () => attachWorkspaceRuntimeModel(permit, options, "agy", execute),
        /unavailable or already attached/,
      );
    } finally {
      closeWorkspaceRunPermit(permit);
      lease.release();
    }

    // Preserve the old non-null native RunBinding format, but null is a native-only
    // governed authority, never a missing/legacy/Pi/Hara connection or a provider fallback.
    assert.equal(freezeWorkspaceRunBinding(binding).connection.model, "fixture");
    const native = freezeWorkspaceRunBinding({ ...binding, connection: null });
    assert.equal(native.connection, null);
    assert.throws(() => prepareWorkspaceCompletionConnectionReplacement(storage, native, binding), /authority changed/);
    assert.throws(() => prepareWorkspaceCompletionConnectionReplacement(storage, binding, native), /authority changed/);
    for (const runtimeId of ["pi", "hara", "unknown"]) {
      const agent = { ...native.agent, runtimeId };
      assert.throws(() => freezeWorkspaceRunBinding({ ...native, agent, agentBindingHash: workspaceAgentBindingHash(agent) }),
        /Workspace RunBinding/);
    }
    assert.throws(() => freezeWorkspaceRunBinding({ ...native, runtimeContract: "hara-governed-pi-v1" }), /Workspace RunBinding/);
    const { connection: _omitted, ...missing } = native;
    assert.throws(() => freezeWorkspaceRunBinding(missing), /Workspace RunBinding/);
    task.workspaceRunBinding = native;
    const nativeLease = WorkspaceSessionLease.acquire(storage, native.sessionId);
    let routeReads = 0, calls = 0;
    const rawProvider = { id: "openai", model: "fixture", async prepareTurn() { calls++; }, async turn() { calls++; } };
    const input = { binding: native, catalog, resources, storage,
      connections: { providerForBinding() { routeReads++; throw new Error("Unexpected Host route"); } },
      lease: nativeLease, cwd: project, signal: ac.signal, toolNames: [],
      usage: { modelCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 }, updateUsage() {} };
    let nativePermit;
    try {
      assert.throws(() => createWorkspaceRunPermit({ ...input, provider: rawProvider }), /Host dependencies do not match RunBinding/);
      nativePermit = createWorkspaceRunPermit(input);
      // Even code retaining the input object cannot inject a provider after admission.
      input.provider = rawProvider;
      const nativeOptions = bindWorkspaceRunOptions(nativePermit, {
        ctx: { cwd: project, sessionId: native.sessionId, sandbox: "off" },
        signal: ac.signal, approval: "auto-edit", approvalChannel: true, confirm: async () => false,
        hooks: false, systemOverride: "Reply concisely", taskIntake: { task, current: () => task },
      });
      assert.equal(nativeOptions.provider.id, "agy"); assert.equal(nativeOptions.provider.model, "agy");
      beginWorkspaceGovernedRun(nativePermit, nativeOptions, "agy");
      await assert.rejects(nativeOptions.provider.prepareTurn([], ac.signal), /Workspace native runtime cannot call Host HTTP provider/);
      await assert.rejects(nativeOptions.provider.turn({ system: "", history: [], tools: [], signal: ac.signal, onText() {} }),
        /Workspace native runtime cannot call Host HTTP provider/);
      assert.equal(routeReads, 0); assert.equal(calls, 0);
    } finally {
      if (nativePermit) closeWorkspaceRunPermit(nativePermit);
      nativeLease.release();
    }
  });

test("Workspace RPC exposes agy formOptions, listModels, and selectModel for colleague settings",
  { skip: process.platform !== "darwin", timeout: 30_000 }, async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hara-agy-models-rpc-")));
    let handle, socket;
    t.after(async () => {
      socket?.terminate();
      try { await handle?.close(); }
      finally { rmSync(root, { recursive: true, force: true }); }
    });

    const account = join(root, "account");
    const workspaceRoot = join(root, "workspace");
    mkdirSync(account, { recursive: true, mode: 0o700 });
    mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });
    const command = makeFakeAgyBinary(account);

    handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0 }, {
      root: workspaceRoot,
      mode: "workspace",
      version: "fixture",
      hostHome: account,
      discoveryHome: account,
      legacySourceHome: account,
      credentialVault: new MemoryCredentialVault(),
      runtimeInstallerOptions: {
        accountHome: () => account,
        discovery: {
          home: account,
          path: `${dirname(command)}:/usr/bin:/bin`,
          systemBins: [],
          run: async (candidate, args) => (candidate === command && args[0] === "--version" ? "1.5.24" : null),
        },
      },
    });
    socket = new WebSocket(`ws://127.0.0.1:${handle.port}`);
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    const rpc = createJsonRpcRequester(socket, { idleMs: 10_000, maxMs: 20_000 });

    const init = await rpc("initialize", { token: handle.token });
    const workspace = await rpc("workspace.create", { label: "Agy Models RPC", expectedRevision: init.workspace.revision });
    const scope = { workspaceId: workspace.workspaceId, expectedGeneration: workspace.resourceGeneration };
    const detected = await rpc("workspace.runtime.detect", scope);
    const agy = detected.options.find((r) => r.runtimeId === "agy");
    assert.ok(agy?.fingerprint);

    const beforeConfirm = await rpc("workspace.runtime.formOptions", { ...scope, runtimeId: "agy" });
    assert.equal(beforeConfirm.defaultModelId, "default");
    assert.equal(beforeConfirm.modelSource, "official");
    assert.equal(beforeConfirm.effortSupported, false);
    assert.deepEqual(beforeConfirm.models.map((m) => m.id), ["default"]);

    await rpc("workspace.runtime.registerLocal", {
      ...scope, runtimeId: "agy", fingerprint: agy.fingerprint, approved: true, loginSource: "host",
    });

    const listed = await rpc("workspace.runtime.listModels", { ...scope, runtimeId: "agy" });
    assert.equal(listed.runtimeId, "agy");
    assert.equal(listed.source, "documented");
    assert.deepEqual(listed.models.map((m) => m.id), ["default"]);

    const selected = await rpc("workspace.runtime.selectModel", {
      ...scope, runtimeId: "agy", modelId: "default", expectedRevision: 0,
    });
    assert.deepEqual(selected, { selected: true });

    const afterConfirm = await rpc("workspace.runtime.formOptions", { ...scope, runtimeId: "agy" });
    assert.deepEqual(afterConfirm.selected, { modelId: "default", effort: null });
    assert.equal(afterConfirm.revision, 1);
  });
