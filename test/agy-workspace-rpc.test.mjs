import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { startLocalWorkspaceServe } from "../dist/serve/local-workspace.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { WorkspaceRuntimeInstaller } from "../dist/workspace/runtime-install.js";
import { SYNTHETIC_CONNECTION } from "../dist/workspace/synthetic-provider.js";
import { until } from "./helpers/workspace-cli-mcp.mjs";
import { createJsonRpcRequester } from "./helpers/observable-wait.mjs";

function syntheticAgy(account) {
  const { appendFileSync, readFileSync } = require("node:fs");
  const { join } = require("node:path");
  const { createInterface } = require("node:readline");
  if (process.argv[2] === "--version") {
    console.log("1.5.23");
    return;
  }
  if (process.argv[2] !== "acp" || process.env.HOME !== account) process.exit(9);

  const runtimeHome = join(account, ".gemini/antigravity-cli");
  const audit = value => appendFileSync(join(runtimeHome, "log/rpc-fixture"), value + "\n");
  if (readFileSync(join(runtimeHome, "own-fixture.txt"), "utf8") !== "own fixture") process.exit(10);
  try {
    readFileSync(join(account, ".gemini/sibling-fixture.txt"), "utf8");
    process.exit(11);
  } catch (error) {
    if (!["EACCES", "EPERM"].includes(error.code)) throw error;
  }
  audit("acp-started-with-scoped-reads");

  const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  createInterface({ input: process.stdin }).on("line", line => {
    const frame = JSON.parse(line);
    switch (frame.method) {
      case "initialize":
        send({ id: frame.id, result: { protocolVersion: 1, agentInfo: { name: "Synthetic Antigravity", version: "1.5.23" } } });
        break;
      case "session/new":
        if (frame.params.mcpServers.length !== 0) process.exit(12);
        send({ id: frame.id, result: { sessionId: "synthetic-agy-session" } });
        break;
      case "session/prompt": {
        const { sessionId, prompt } = frame.params;
        if (JSON.stringify(prompt).includes("fixture permission request")) {
          const toolCall = { toolCallId: "fixture-read", title: "File", rawInput: { path: "fixture.txt" } };
          send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", ...toolCall } } });
          audit("controlled-permission-requested");
          send({ id: 101, method: "session/request_permission", params: { sessionId, toolCall,
            options: [{ optionId: "allow_once", kind: "allow_once" }] } });
          break;
        }
        send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Synthetic Antigravity completed." } } } });
        send({ id: frame.id, result: { stopReason: "end_turn" } });
        break;
      }
      default:
        if (frame.id === 101 && frame.result?.outcome?.outcome === "selected") audit("permission-was-granted");
    }
  });
}

test("Workspace RPC routes Antigravity through the bound macOS driver and keeps both prelaunch and controlled denials",
  { skip: process.platform !== "darwin", timeout: 45_000 }, async t => {
    const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "workspace-agy-rpc-")));
    let handle, socket;
    t.after(async () => {
      socket?.terminate();
      try { await handle?.close(); }
      finally { fs.rmSync(root, { recursive: true, force: true }); }
    });
    const account = join(root, "account");
    const runtimeHome = join(account, ".gemini/antigravity-cli");
    const workspaceRoot = join(root, "workspace");
    const command = join(account, ".local/bin/agy");
    for (const folder of [workspaceRoot, dirname(command), join(runtimeHome, "log")]) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.writeFileSync(join(runtimeHome, "own-fixture.txt"), "own fixture");
    fs.writeFileSync(join(account, ".gemini/sibling-fixture.txt"), "sibling fixture");
    fs.writeFileSync(command, "#!" + process.execPath + "\n(" + syntheticAgy.toString() + ")(" + JSON.stringify(account) + ");\n", { mode: 0o700 });
    const originalDirectories = WorkspaceRuntimeInstaller.prototype.executionPolicyDirectories;
    const attestedHomes = [];
    t.mock.method(WorkspaceRuntimeInstaller.prototype, "executionPolicyDirectories", function (runtimeId, prepared) {
      const directories = originalDirectories.call(this, runtimeId, prepared);
      if (runtimeId === "agy") attestedHomes.push({ accountHome: directories.accountHome, runtimeHome: directories.runtimeHome });
      return directories;
    });
    handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0 }, {
      root: workspaceRoot, mode: "workspace", version: "fixture",
      hostHome: account, discoveryHome: account, legacySourceHome: account, credentialVault: new MemoryCredentialVault(),
      runtimeInstallerOptions: { accountHome: () => account, discovery: {
        home: account, path: dirname(command) + ":/usr/bin:/bin", systemBins: [],
        run: async (candidate, args) => candidate === command && args[0] === "--version" ? "1.5.23" : null,
      } },
    });
    socket = new WebSocket("ws://127.0.0.1:" + handle.port);
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    const rpc = createJsonRpcRequester(socket, { idleMs: 10_000, maxMs: 20_000 });
    const capability = "workspace.runtime-admission-reasons.v1";
    const initialized = await rpc("initialize", { token: handle.token, clientCapabilities: [capability] });
    assert.ok(initialized.capabilities.includes(capability));

    const workspace = await rpc("workspace.create", { label: "Antigravity RPC fixture", expectedRevision: initialized.workspace.revision });
    const scope = { workspaceId: workspace.workspaceId, expectedGeneration: workspace.resourceGeneration };
    const catalog = await rpc("workspace.list", {});
    await rpc("workspace.select", { workspaceId: scope.workspaceId, expectedRevision: catalog.revision });
    await rpc("workspace.connection.add", { ...scope, input: SYNTHETIC_CONNECTION, expectedRevision: 0 });
    const detected = await rpc("workspace.runtime.detect", scope);
    const agy = detected.options.find(row => row.runtimeId === "agy");
    assert.ok(agy?.fingerprint);
    await rpc("workspace.runtime.registerLocal", { ...scope, runtimeId: "agy", fingerprint: agy.fingerprint, approved: true, loginSource: "host" });
    const snapshot = await rpc("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: null });
    const created = await rpc("workspace.agents.createBatch", { ...scope, runId: randomUUID(), expectedCatalogRevision: snapshot.agentRevision,
      rows: [{ draftKey: "antigravity", username: "antigravity", profile: { displayName: "Antigravity fixture" },
        instructions: "Synthetic test only", runtimeId: "agy", permissionTier: "controlled" }] });
    assert.equal(created.results[0].status, "created");
    const list = await rpc("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: null });
    const colleague = list.agents.find(row => row.kind === "colleague" && row.runtime.id === "agy");
    assert.ok(colleague);
    const agentId = colleague.agentId;
    await rpc("workspace.agent.select", { ...scope, agentId });
    const run = async message => {
      const { runId } = await rpc("workspace.session.send", { ...scope, agentId, requestId: randomUUID(), source: "ui", message, startFresh: true });
      return until(() => rpc("workspace.snapshot", { workspaceId: scope.workspaceId, agentId }),
        view => view.conversation.runId === runId && ["completed", "blocked", "error"].includes(view.conversation.state));
    };
    const auditFile = join(runtimeHome, "log/rpc-fixture");
    const audit = () => fs.existsSync(auditFile) ? fs.readFileSync(auditFile, "utf8").trim().split("\n") : [];
    const diagnostic = view => JSON.parse(/hara_runtime_failure_v1=(\{.+\})$/.exec(view.conversation.blockReason)?.[1] ?? "{}");

    for (const symbol of ["@", "＠"]) {
      const denied = await run("Inspect the synthetic " + symbol + " marker.");
      const failure = diagnostic(denied);
      assert.equal(failure.runtime, "agy");
      assert.equal(failure.kind, "runtime_permission_denied");
      assert.equal(failure.admissionReason, "prompt_reference_refused");
      assert.deepEqual(audit(), [], "a refused reference never launches ACP");
    }
    assert.deepEqual(attestedHomes, []);
    const completed = await run("Ordinary synthetic message.");
    assert.equal(completed.conversation.state, "completed", completed.conversation.blockReason);
    assert.ok(completed.conversation.history.some(row => row.role === "assistant" && String(row.text ?? row.content).includes("Synthetic Antigravity completed.")));
    assert.deepEqual(audit(), ["acp-started-with-scoped-reads"]);
    assert.deepEqual(attestedHomes, [{ accountHome: account, runtimeHome }]);

    const permission = await run("Send a fixture permission request.");
    assert.notEqual(permission.conversation.state, "completed");
    assert.equal(diagnostic(permission).kind, "runtime_permission_denied");
    assert.equal(diagnostic(permission).admissionReason, "agy_controlled_permission_cancelled");
    assert.deepEqual(audit(), ["acp-started-with-scoped-reads", "acp-started-with-scoped-reads", "controlled-permission-requested"]);
    const main = list.agents.find(row => row.kind === "main");
    await rpc("workspace.agents.setRuntime", { ...scope, agentId: main.agentId, runtimeId: "agy", configRevision: main.configRevision, agentEpoch: main.agentEpoch });
    await rpc("workspace.agent.select", { ...scope, agentId: main.agentId });
    const features = await rpc("workspace.features.list", scope);
    await rpc("workspace.schedule.save", { ...scope, expectedRevision: features.revision, approved: true,
      input: { id: randomUUID(), name: "PRIVATE_SCHEDULE_NAME", task: "PRIVATE_SCHEDULE_TASK", agentId: main.agentId,
        enabled: false, schedule: { kind: "once", runAt: Date.now()+3600000, display: "fixture" } } });
    const before = await rpc("workspace.features.list", scope), auditBefore = audit();
    const {runId: statusRun} = await rpc("workspace.session.send", { ...scope, agentId: main.agentId, requestId: randomUUID(),
      source: "ui", message: "檢查一下hara的定時任務，有沒有正常的工作", startFresh: true });
    const status = await until(() => rpc("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: main.agentId }),
      view => view.conversation.runId === statusRun && ["completed", "blocked", "error"].includes(view.conversation.state));
    assert.equal(status.conversation.state, "completed", status.conversation.blockReason);
    const answer = status.conversation.history.at(-1).text ?? status.conversation.history.at(-1).content;
    assert.match(String(answer), /已保存排程狀態|已保存定时任务状态/);
    assert.doesNotMatch(String(answer), /PRIVATE_SCHEDULE_(?:NAME|TASK)/);
    assert.deepEqual(audit(), auditBefore, "read-only Host status never starts ACP");
    const after = await rpc("workspace.features.list", scope);
    assert.deepEqual(after.schedules, before.schedules);

  });
