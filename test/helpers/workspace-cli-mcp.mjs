import fs from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { startLocalWorkspaceServe } from "../../dist/serve/local-workspace.js";
import { MemoryCredentialVault } from "../../dist/workspace/credential-vault.js";
import { SYNTHETIC_CONNECTION } from "../../dist/workspace/synthetic-provider.js";

import { fakeCodexMain } from "./fake-codex-app-server.mjs";
import { createJsonRpcRequester } from "./observable-wait.mjs";

export function writeFakeCodex(command, settings = { mode: "list" }) {
  fs.mkdirSync(dirname(command), { recursive: true });
  const body = "(" + fakeCodexMain.toString() + ")();\n";
  if (settings.launcher) {
    const native = command + ".fixture-native.mjs";
    fs.writeFileSync(native, "process.argv[1]=" + JSON.stringify(command) + ";\n" + body);
    fs.writeFileSync(command, "#!" + process.execPath + "\nconst fs=require('node:fs'),{spawn}=require('node:child_process');fs.writeFileSync(" + JSON.stringify(command + ".launcher.pid") + ",String(process.pid));const native=spawn(process.execPath,[" + JSON.stringify(native) + ",...process.argv.slice(2)],{stdio:'inherit'});native.once('exit',code=>process.exit(code??1));\n", { mode: 0o755 });
  } else fs.writeFileSync(command, "#!" + process.execPath + "\n" + body, { mode: 0o755 });
  fs.writeFileSync(command + ".mode.json", JSON.stringify(settings));
}

export async function cliMcpFixture(t, mode = "list", settings = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hara-cli-mcp-")));
  const account = join(root, "account"), command = join(account, ".codex/tmp/bin/codex");
  fs.mkdirSync(dirname(command), { recursive: true });
  writeFakeCodex(command, { mode, ...settings });
  fs.writeFileSync(command + ".mode.json", JSON.stringify({ mode, ...settings }));
  const workspaceRoot = settings.productionLayout ? join(account, ".hara", "workspaces-v1") : join(root, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });
  const zeroConnectionCalls = { get: 0, set: 0, remove: 0, provider: 0 };
  const zeroConnectionVault = Object.fromEntries(["get", "set", "remove"].map(name => [name, () => {
    zeroConnectionCalls[name]++; throw new Error("Zero-connection native fixture accessed Workspace credentials");
  }]));
  const serveOptions = { root: workspaceRoot, mode: "workspace",
    version: "fixture", credentialVault: settings.zeroConnection ? zeroConnectionVault : new MemoryCredentialVault(),
    ...(settings.zeroConnection ? { providerFactory() {
      zeroConnectionCalls.provider++; throw new Error("Zero-connection native fixture constructed a Host provider");
    } } : {}),
    runtimeInstallerOptions: { accountHome: () => account, discovery: { home: account, path: dirname(command) + ":/usr/bin:/bin", systemBins: [],
      run: async (_command, args) => args[0] === "-lic" ? null : "codex 1.2.3" } } };
  let handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0 }, serveOptions);
  let socket = new WebSocket("ws://127.0.0.1:" + handle.port); await once(socket, "open");
  const previews = [], traces = [];
  const attachSocket = (ws, liveTraces = traces) => {
    ws.on("message", raw => {
      const value = JSON.parse(String(raw));
      if (value.method === "workspace.assistant.preview") previews.push(value.params);
      if (value.method === "workspace.live-trace") liveTraces.push(value.params);
    });
    return createJsonRpcRequester(ws, { idleMs: 10000, maxMs: 45000, errorText: method => "bounded fixture RPC wait: " + method });
  };
  let requester = attachSocket(socket);
  const request = (method, params = {}) => requester(method, params);
  t.after(async () => { socket.terminate(); await handle.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const clientCapabilities = [
    ...(settings.clientCapabilities ?? []),
    ...(settings.previewOptIn ? ["workspace.assistant-preview.v1"] : []),
    ...(settings.reasoningOptIn ? ["workspace.live-trace.v1", "workspace.live-trace.reasoning-summary.v1",
      "workspace.conversation-diagnostics.v1"] : []),
  ];
  const init = await request("initialize", { token: handle.token, clientCapabilities,
    ...(settings.reasoningOptIn ? { liveTraceReasoningSummary: true } : {}) });
  const workspace = await request("workspace.create", { label: "MCP fixture", expectedRevision: init.workspace.revision });
  const scope = { workspaceId: workspace.workspaceId, expectedGeneration: workspace.resourceGeneration };
  if (!settings.zeroConnection) await request("workspace.connection.add", { ...scope, input: { ...SYNTHETIC_CONNECTION }, expectedRevision: 0 });
  const catalog = await request("workspace.list"); await request("workspace.select", { workspaceId: scope.workspaceId, expectedRevision: catalog.revision });
  let snapshot = await request("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: null });
  const main = snapshot.agents.find(row => row.kind === "main");
  const detected = await request("workspace.runtime.detect", scope), codex = detected.options.find(row => row.runtimeId === "codex");
  await request("workspace.runtime.registerLocal", { ...scope, runtimeId: "codex", fingerprint: codex.fingerprint, approved: true, loginSource: "host" });
  await request("workspace.runtime.selectModel", { ...scope, runtimeId: "codex", modelId: "fixture-model", expectedRevision: 0 });
  await request("workspace.agents.setRuntime", { ...scope, agentId: main.agentId, runtimeId: "codex", configRevision: main.configRevision, agentEpoch: main.agentEpoch });
  const read = () => request("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: main.agentId });
  const meta = () => fs.existsSync(command + ".meta.json") ? JSON.parse(fs.readFileSync(command + ".meta.json")) : null;
  return { root, account, workspaceRoot, previews, traces, init, zeroConnectionCalls, project: join(workspaceRoot, "project", scope.workspaceId), command, scope, main, request, read, meta,
    native: () => fs.readFileSync(command + ".rpc.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line)),
    async observer(capabilities) {
      const observer = new WebSocket("ws://127.0.0.1:" + handle.port);
      t.after(() => observer.terminate());
      await once(observer, "open", { signal: AbortSignal.timeout(5_000) });
      const traces = [], request = attachSocket(observer, traces);
      await request("initialize", { token: handle.token, clientCapabilities: capabilities, liveTraceReasoningSummary: true });
      return { traces, request };
    },
    async restart() {
      socket.terminate(); await handle.close();
      handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0 }, serveOptions);
      socket = new WebSocket("ws://127.0.0.1:" + handle.port); await once(socket, "open");
      requester = attachSocket(socket);
      await request("initialize", { token: handle.token });
      const current = await request("workspace.list"); await request("workspace.select", { workspaceId: scope.workspaceId, expectedRevision: current.revision });
    },
    send: message => request("workspace.session.send", { ...scope, agentId: main.agentId, message, requestId: randomUUID(), source: "ui" }),
    mode(value) { fs.writeFileSync(command + ".mode.json", JSON.stringify(typeof value === "string" ? { mode: value } : value)); } };
}
/** Without progressOf: the original fixed window. With progressOf(value): the window counts from the last
 * change of that signature (no extra request), bounded by 100 s, so a run that keeps progressing under host
 * load is not cut off while a stalled one still fails after timeoutMs (see observable-wait.mjs). */
export async function until(operation, accept, timeoutMs = 20000, progressOf) {
  const start = Date.now(); let lastChange = start, last;
  for (;;) {
    const value = await operation(); if (accept(value)) return value;
    const now = Date.now();
    if (progressOf) {
      const signature = progressOf(value); if (signature !== last) { last = signature; lastChange = now; }
      if (now - lastChange >= timeoutMs || now - start >= 100000) break;
    } else if (now - start >= timeoutMs) break;
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  throw new Error("bounded MCP fixture condition was not observed");
}


/** An explicit test message must wait for the observed admission deadline, never bypass cooldown.
 * Faster Host preparation must not turn CPU/disk delay into the fixture's hidden timing dependency. */
export async function waitForNativeRetryWindow(view) {
  const match = /hara_runtime_failure_v1=(\{[^\n]+\})/.exec(view.conversation.blockReason ?? "");
  if (!match) throw new Error("Expected the controlled native failure receipt before recovery");
  const info = JSON.parse(match[1]);
  if (!Number.isSafeInteger(info.retryAtMs) || info.retryAtMs < 0)
    throw new Error("Invalid native retry deadline");
  const delayMs = Math.max(0, info.retryAtMs - Date.now());
  if (delayMs > 35000) throw new Error("Native retry deadline exceeds the bounded fixture window");
  if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs + 2));
  return info;
}
