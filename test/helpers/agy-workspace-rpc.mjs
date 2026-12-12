import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WebSocket } from "ws";
import { startLocalWorkspaceServe } from "../../dist/serve/local-workspace.js";
import { MemoryCredentialVault } from "../../dist/workspace/credential-vault.js";
import { LocalWorkspaceHost } from "../../dist/workspace/local-host.js";
import { WorkspaceSecureConnections } from "../../dist/workspace/secure-connections.js";
import { WorkspaceConversationStore } from "../../dist/workspace/conversations.js";
import { WorkspaceRuntimeInstaller } from "../../dist/workspace/runtime-install.js";
import { createJsonRpcRequester } from "./observable-wait.mjs";

export function syntheticAgy(account) {
  const fs = require("node:fs");
  const { join } = require("node:path");
  const { createInterface } = require("node:readline");
  if (process.argv[2] === "--version") { console.log("1.5.25"); return; }
  if (process.argv[2] !== "acp" || process.env.HOME !== account) process.exit(9);
  const runtimeHome = join(account, ".gemini/antigravity-cli");
  const audit = value => fs.appendFileSync(join(runtimeHome, "log/rpc-fixture"), JSON.stringify(value) + "\n");
  if (fs.readFileSync(join(runtimeHome, "own-fixture.txt"), "utf8") !== "own fixture") process.exit(10);
  try { fs.readFileSync(join(account, ".gemini/sibling-fixture.txt"), "utf8"); process.exit(11); }
  catch (error) { if (!["EACCES", "EPERM"].includes(error.code)) throw error; }
  const gemini = process.argv[process.argv.indexOf("--gemini-dir") + 1];
  const configFile = join(gemini, "config/mcp_config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  const { serverUrl, headers } = config.mcpServers.hara;
  if (gemini !== join(process.env.TMPDIR, ".gemini") || process.argv[process.argv.indexOf("--app-data-dir") + 1] !== "hara-attempt"
      || (fs.statSync(configFile).mode & 0o777) !== 0o600 || (fs.statSync(gemini).mode & 0o777) !== 0o700
      || (fs.statSync(join(gemini, "config")).mode & 0o777) !== 0o700 || !/^Bearer [a-f0-9]{64}$/.test(headers.Authorization)
      || Object.keys(config.mcpServers).join() !== "hara" || process.env.HARA_WORKSPACE_MCP_TOKEN) process.exit(13);
  const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  const pending = new Map(); let nextReq = 100, serial = 0, mcpSession;
  async function mcp(method, params) {
    const r = await fetch(serverUrl, { method: "POST", headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...(mcpSession ? { "Mcp-Session-Id": mcpSession } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", ...(method.startsWith("notifications/") ? {} : { id: ++serial }), method, params }) });
    mcpSession = r.headers.get("mcp-session-id") ?? mcpSession;
    if (r.status === 202) return {};
    const body = await r.json(); if (!r.ok || body.error) throw new Error("Synthetic MCP request refused"); return body.result;
  }
  const requestPermission = (sessionId, toolCall) => new Promise(resolve => {
    const id = ++nextReq; pending.set(id, resolve);
    send({ id, method: "session/request_permission", params: { sessionId, toolCall,
      options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
  });
  async function prompt(frame) {
    const { sessionId, prompt } = frame.params, text = prompt[0].text;
    const update = value => send({ method: "session/update", params: { sessionId, update: value } });
    const finish = text => { if (text) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      send({ id: frame.id, result: { stopReason: "end_turn" } }); };
    await mcp("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "synthetic-agy", version: "1" } });
    await mcp("notifications/initialized", {});
    const tools = (await mcp("tools/list", {})).tools.map(tool => tool.name);
    const gp1 = [
      "在這次合成專案裡，約定代號 ORBIT-42。請只回覆收到。",
      "依剛才的代號，列兩點待辦：1 核對數量、2 整理摘要。請不要執行。",
      "請說出剛才約定的代號和第 2 點待辦。",
    ];
    const requestMarkers = ['Please reply "PRIVATE_AGY_FIRST', "Hello.", "Send a fixture permission request.", "Show fixture schedules.", "Inspect fixture outside path.", "檢查一下hara的定時任務", "ROOM_AGY_FIRST", "ROOM_AGY_SECOND", "Create fixture schedule.", "Reply with fixture scheduled completion.", 'Please reply "Native held edit."', 'Please reply "Native held delete."', "Fixture native auth error.", ...gp1];
    const newest = requestMarkers.map(marker => ({ marker, at: Math.max(text.lastIndexOf("User: " + marker), text.lastIndexOf("Current user: " + marker)) }))
      .sort((a, b) => b.at - a.at)[0];
    const current = newest.at >= 0 ? newest.marker : "";
    audit({ phase: "prompt", text, tools, configFile, endpoint: serverUrl, tokenInPrompt: text.includes(headers.Authorization.slice(7)) });
    const gp1Index = gp1.indexOf(current);
    if (gp1Index !== -1) {
      if (gp1Index > 0 && (!text.includes("ORBIT-42") || !text.includes("收到"))) throw new Error("Fixture context was lost");
      if (gp1Index === 2 && !text.includes("整理摘要")) throw new Error("Fixture second answer was lost");
      finish(["收到", "1. 核對數量；2. 整理摘要", "ORBIT-42；整理摘要"][gp1Index]); return;
    }
    if (current.includes("fixture permission request")) {
      const toolCall = { sessionUpdate: "tool_call", toolCallId: "fixture-read", title: "File", rawInput: { path: "fixture.txt" } };
      update(toolCall); const answer = await requestPermission(sessionId, toolCall);
      audit({ phase: "native-permission", option: answer.result?.outcome?.optionId ?? null });
      update({ sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: "failed" });
      finish(""); return;
    }
    const invoke = async (name, args) => {
      const rawInput = { ServerName: "hara", ToolName: name, Arguments: args };
      const toolCall = { sessionUpdate: "tool_call", toolCallId: "fixture-" + name, title: "MCP Tool " + name, name: "call_mcp_tool", kind: "execute", status: "pending", rawInput, args: rawInput };
      update({ sessionUpdate: "tool_call", toolCallId: toolCall.toolCallId, title: toolCall.title, status: "in_progress" });
      update({ sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, title: toolCall.title, status: "pending" });
      const answer = await requestPermission(sessionId, toolCall);
      if (answer.result?.outcome?.optionId !== "allow") throw new Error("Managed MCP permission refused");
      update({ sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: "in_progress" });
      const result = await mcp("tools/call", { name, arguments: args });
      update({ sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: result.isError ? "failed" : "completed" });
      return result;
    };
    if (current === 'Please reply "Native held edit."' || current === 'Please reply "Native held delete."') {
      const operation = current === 'Please reply "Native held edit."' ? "edit" : "delete";
      audit({ phase: "holding", operation });
      const release = join(runtimeHome, "log/release-" + operation), deadline = Date.now() + 12_000;
      while (!fs.existsSync(release)) {
        if (Date.now() >= deadline) throw new Error("Synthetic hold expired");
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      const intake = await invoke("task_intake", { intent: "investigate", goal: "Check the fixture schedule after the wait",
        constraints: ["Read only"], acceptance: ["Observed saved schedule list"], steps: ["Read schedules"] });
      if (intake.isError) throw new Error("Synthetic held intake refused");
      const result = await invoke("schedule_list", {});
      if (result.isError) throw new Error("Synthetic held read refused");
      const value = JSON.parse(result.content[0].text.split("\n\n<system-reminder>")[0]);
      await invoke("task_checkpoint", { completion: { state: "verified", checks: [{ acceptance_index: 0,
        evidence: "Read schedules after the independent connection change", tool_call_ids: [value.receipt.toolCallId] }],
        final_answer: "Native held " + operation + "." } });
      finish("Native held " + operation + "."); return;
    }
    if (current === "Fixture native auth error.") {
      audit({ phase: "native-auth-error" });
      send({ id: frame.id, error: { code: -32000, message: "401 Authentication required" } }); return;
    }
    if (current === "Reply with fixture scheduled completion.") {
      audit({ phase: "scheduled-native" });
      const intake = await invoke("task_intake", { intent: "investigate", goal: "Read the fixture schedule state",
        constraints: ["Read only"], acceptance: ["Observed schedule state"], steps: ["Read schedules"] });
      if (intake.isError) throw new Error("Synthetic scheduled intake refused");
      const result = await invoke("schedule_list", {});
      if (result.isError) throw new Error("Synthetic scheduled read refused");
      const value = JSON.parse(result.content[0].text.split("\n\n<system-reminder>")[0]);
      await invoke("task_checkpoint", { completion: { state: "verified", checks: [{ acceptance_index: 0,
        evidence: "Read saved schedule state", tool_call_ids: [value.receipt.toolCallId] }],
        final_answer: "Synthetic scheduled native completed." } });
      finish("Synthetic scheduled native completed."); return;
    }
    if (current === "Create fixture schedule.") {
      const intake = await invoke("task_intake", { intent: "change", goal: "Create one fixture schedule",
        constraints: ["Synthetic fixture only"], acceptance: ["Created the requested single schedule"], steps: ["Create schedule"] });
      if (intake.isError) throw new Error("Synthetic schedule intake refused");
      const result = await invoke("schedule_create", { title: "Native scheduled fixture", task: "Reply with fixture scheduled completion.", delay_seconds: 3600 });
      audit({ phase: "schedule-create", result: result.content[0].text, isError: !!result.isError });
      const value = JSON.parse(result.content[0].text.split("\n\n<system-reminder>")[0]);
      if (!result.isError && value.receipt?.toolCallId) {
        await invoke("task_checkpoint", { completion: { state: "verified", checks: [{ acceptance_index: 0,
          evidence: "Created requested schedule", tool_call_ids: [value.receipt.toolCallId] }],
          final_answer: "Synthetic native schedule created." } });
      }
      finish("Synthetic native schedule created."); return;
    }
    if (current.includes("Inspect fixture outside path")) {
      const result = await invoke("workspace_read", { path: join(account, "outside-fixture.txt") });
      audit({ phase: "outside-read", result: result.content[0].text, isError: !!result.isError });
      finish("Synthetic outside read was checked by Host."); return;
    }
    if (current.includes("fixture schedules") || current.includes("檢查一下hara的定時任務")) {
      for (const [name, id] of [["instructions.md", "instructions-read"], ["schedule_list.json", "schema-read"]]) {
        const schema = join(gemini, "hara-attempt/mcp/hara", name);
        fs.mkdirSync(require("node:path").dirname(schema), { recursive: true, mode: 0o700 }); fs.writeFileSync(schema, "fixture");
        update({ sessionUpdate: "tool_call", toolCallId: id, title: "Read schema", kind: "read", locations: [{ path: schema }] });
        update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
      }
      // Keep the colleague's existing explicit checkpoint case. The main user's
      // status question now uses the actual single read tool and a normal final answer.
      const explicitCheckpoint = current.includes("fixture schedules");
      if (explicitCheckpoint) {
        const intake = await invoke("task_intake", { intent: "investigate", goal: "Check saved schedule status", constraints: ["Read only"], acceptance: ["Observed saved schedule list"], steps: ["Read saved schedules"] });
        if (intake.isError) throw new Error("Synthetic task intake refused");
      }
      const result = await invoke("schedule_list", {});
      audit({ phase: "schedule-list", result: result.content[0].text, isError: !!result.isError });
      const value = JSON.parse(result.content[0].text.split("\n\n<system-reminder>")[0]);
      if (explicitCheckpoint && !result.isError && value.receipt?.toolCallId) {
        await invoke("task_checkpoint", { completion: { state: "verified", checks: [{ acceptance_index: 0,
          evidence: "Read current saved schedule settings and latest state", tool_call_ids: [value.receipt.toolCallId] }],
          final_answer: "Synthetic Antigravity checked saved schedules." } });
      }
      finish("Synthetic Antigravity checked saved schedules."); return;
    }
    if (current.includes('Please reply "PRIVATE_AGY_FIRST')) { finish("PRIVATE_AGY_FIRST daily@09:00 and @mention and ＠marker."); return; }
    finish("Synthetic Antigravity completed.");
  }
  createInterface({ input: process.stdin }).on("line", line => {
    const frame = JSON.parse(line);
    if (frame.id !== undefined && !frame.method) { pending.get(frame.id)?.(frame); pending.delete(frame.id); return; }
    switch (frame.method) {
      case "initialize": send({ id: frame.id, result: { protocolVersion: 1, agentInfo: { name: "Synthetic Antigravity", version: "1.5.25" } } }); break;
      case "session/new": if (frame.params.mcpServers.length !== 0) process.exit(12);
        send({ id: frame.id, result: { sessionId: "synthetic-agy-session" } }); break;
      case "session/prompt": void prompt(frame).catch(() => process.exit(14)); break;
      case "session/set_config_option": send({ id: frame.id, result: { configOptions: [] } }); break;
    }
  });
}

export async function agyRpcFixture(t) {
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
  fs.writeFileSync(join(account, "outside-fixture.txt"), "SYNTHETIC_OUTSIDE_CANARY");
  fs.writeFileSync(command, "#!" + process.execPath + "\n(" + syntheticAgy.toString() + ")(" + JSON.stringify(account) + ");\n", { mode: 0o700 });
  const originalDirectories = WorkspaceRuntimeInstaller.prototype.executionPolicyDirectories;
  const attestedHomes = [];
  t.mock.method(WorkspaceRuntimeInstaller.prototype, "executionPolicyDirectories", function (runtimeId, prepared) {
    const directories = originalDirectories.call(this, runtimeId, prepared);
    if (runtimeId === "agy") attestedHomes.push({ accountHome: directories.accountHome, runtimeHome: directories.runtimeHome });
    return directories;
  });
  // Real Workspace RPC and the real managed MCP; the only native login is this synthetic executable.
  let host, credentialMutation = false;
  const calls = { capture: 0, resolve: 0, providerForBinding: 0, markCredentialInvalid: 0, get: 0, set: 0, remove: 0, provider: 0 };
  const originalStart = LocalWorkspaceHost.prototype.start;
  t.mock.method(LocalWorkspaceHost.prototype, "start", function (...args) {
    host = this; return originalStart.apply(this, args);
  });
  for (const name of ["capture", "resolve", "providerForBinding", "markCredentialInvalid"]) {
    const original = WorkspaceSecureConnections.prototype[name];
    t.mock.method(WorkspaceSecureConnections.prototype, name, function (...args) {
      calls[name]++; return original.apply(this, args);
    });
  }
  const vault = new MemoryCredentialVault();
  const credentials = Object.fromEntries(["get", "set", "remove"].map(name => [name, (...args) => {
    if (!credentialMutation) { calls[name]++; assert.fail("Native execution must not access the Workspace vault"); }
    return vault[name](...args);
  }]));
  const mutateCredentials = async (method, params) => {
    credentialMutation = true;
    try { return await rpc(method, params); } finally { credentialMutation = false; }
  };
  handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0 }, {
    root: workspaceRoot, mode: "workspace", version: "fixture",
    hostHome: account, discoveryHome: account, legacySourceHome: account, credentialVault: credentials,
    providerFactory() { calls.provider++; assert.fail("Native execution must not construct a Host provider"); },
    runtimeInstallerOptions: { accountHome: () => account, discovery: {
      home: account, path: dirname(command) + ":/usr/bin:/bin", systemBins: [],
      run: async (candidate, args) => candidate === command && args[0] === "--version" ? "1.5.25" : null,
    } },
  });
  socket = new WebSocket("ws://127.0.0.1:" + handle.port);
  await once(socket, "open", { signal: AbortSignal.timeout(5000) });
  const rpc = createJsonRpcRequester(socket, { idleMs: 10_000, maxMs: 20_000 });
  const capability = "workspace.runtime-admission-reasons.v1";
  const initialized = await rpc("initialize", { token: handle.token, clientCapabilities: [capability] });
  assert.ok(initialized.capabilities.includes(capability));
  assert.ok(initialized.capabilities.includes("workspace.native-zero-connection.v1"));

  const workspace = await rpc("workspace.create", { label: "Antigravity RPC fixture", expectedRevision: initialized.workspace.revision });
  const scope = { workspaceId: workspace.workspaceId, expectedGeneration: workspace.resourceGeneration };
  const catalog = await rpc("workspace.list", {});
  await rpc("workspace.select", { workspaceId: scope.workspaceId, expectedRevision: catalog.revision });
  const mainId = workspace.selectedAgentId;
  const mainView = () => rpc("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: mainId });
  const mainAgent = async () => (await mainView()).agents.find(row => row.agentId === mainId);
  const setMainRuntime = async runtimeId => {
    const current = await mainAgent();
    if (current.runtime.id !== runtimeId)
      await rpc("workspace.agents.setRuntime", { ...scope, agentId: mainId, runtimeId, configRevision: current.configRevision, agentEpoch: current.agentEpoch });
  };
  await rpc("workspace.agent.select", { ...scope, agentId: mainId });
  const hostContext = () => host.context(scope.workspaceId);
  const storedBinding = (id = mainId, channelId) => new WorkspaceConversationStore(hostContext().storage, id, channelId).read().task.workspaceRunBinding;
  const assertNoHostConnection = () => assert.deepEqual(calls, { capture: 0, resolve: 0, providerForBinding: 0,
    markCredentialInvalid: 0, get: 0, set: 0, remove: 0, provider: 0 });
  const registerColleague = async () => {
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
    return { list, colleague, agentId: colleague.agentId };
  };
  const auditFile = join(runtimeHome, "log/rpc-fixture");
  const audit = () => fs.existsSync(auditFile) ? fs.readFileSync(auditFile, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const prompts = () => audit().filter(row => row.phase === "prompt");
  const diagnostic = view => JSON.parse(/hara_runtime_failure_v1=(\{.+\})$/.exec(view.conversation.blockReason)?.[1] ?? "{}");
  return {
    account, runtimeHome, scope, rpc, mainId, mainView, setMainRuntime, getHost: () => host, hostContext,
    storedBinding, assertNoHostConnection, attestedHomes, calls, mutateCredentials, registerColleague, audit, prompts, diagnostic,
  };
}
