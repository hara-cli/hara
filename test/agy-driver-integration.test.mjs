import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { WorkspaceRuntimeInstaller } from "../dist/workspace/runtime-install.js";
import { AgentRuntimeRegistry } from "../dist/agent-runtime/registry.js";
import { WorkspaceResourceStorage } from "../dist/workspace/resource-context.js";

function createFakeAgyBinary(binDir) {
  mkdirSync(binDir, { recursive: true });
  const binPath = join(binDir, "agy");
  const script = `#!${process.execPath}
import readline from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("1.5.23\\n");
  process.exit(0);
}
if (args[0] === "acp") {
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  const pending = new Map();
  let nextId = 50;
  const callClient = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && msg.method === undefined) {
      const r = pending.get(msg.id);
      if (r) { pending.delete(msg.id); r(msg); }
      return;
    }
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0", id: msg.id,
        result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.23" }, authMethods: [{ id: "oauth-personal" }] },
      });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-int-1" } });
    } else if (msg.method === "session/prompt") {
      const sid = msg.params.sessionId;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "File", rawInput: { path: "hello.txt" } } } });
      await callClient("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "tc-1", title: "File", rawInput: { path: "hello.txt" } },
        options: [{ optionId: "allow_once", kind: "allow_once" }],
      });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "AGY_DRIVER_INTEGRATION_OK" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  });
}
`;
  writeFileSync(binPath, script, { mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

test("macOS agy installer/registry lifecycle: detect -> confirm_first_use -> registerLocal(host) -> strip SSH env", { skip: process.platform !== "darwin" }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hara-agy-int-")));
  const stateDir = join(root, "state");
  const accountHome = join(root, "home");
  const probeHome = join(root, "probe");
  const binDir = join(accountHome, ".local", "bin");
  for (const d of [stateDir, accountHome, probeHome, join(accountHome, ".gemini/antigravity-cli/conversations")]) {
    mkdirSync(d, { recursive: true });
  }
  const agyBin = createFakeAgyBinary(binDir);
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prevSsh = {
    SSH_CLIENT: process.env.SSH_CLIENT,
    SSH_CONNECTION: process.env.SSH_CONNECTION,
    SSH_TTY: process.env.SSH_TTY,
  };
  process.env.SSH_CLIENT = "10.0.0.1 55555 22";
  process.env.SSH_CONNECTION = "10.0.0.1 55555 10.0.0.2 22";
  process.env.SSH_TTY = "/dev/ttys009";
  t.after(() => {
    for (const [k, v] of Object.entries(prevSsh)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const storage = new WorkspaceResourceStorage(stateDir, {
    schemaVersion: 1,
    workspaceId: `ws_${randomUUID()}`,
    authority: { kind: "local", localAuthorityId: randomUUID() },
  });
  storage.initialize();
  const installer = new WorkspaceRuntimeInstaller(storage, {
    discovery: {
      home: accountHome,
      probeHome,
      path: `${binDir}:/usr/bin:/bin`,
      shell: "/bin/sh",
      run(command, args) {
        if (args[0] === "-lic") return null;
        if (command === agyBin && args.includes("--version")) return "1.5.23";
        return null;
      },
    },
  });
  t.after(() => installer.close());

  const registry = new AgentRuntimeRegistry(undefined, installer);
  await installer.discover();

  // 1. Detected but not yet confirmed: selectable with confirm_first_use, available=false
  const detectedRow = installer.list().options.find((r) => r.runtimeId === "agy");
  assert.equal(detectedRow.state, "detected");
  assert.equal(detectedRow.use, "confirm_first_use");
  assert.equal(detectedRow.generalAgentDriverAvailable, false);
  const optBefore = registry.options().find((r) => r.id === "agy");
  assert.equal(optBefore.available, false);
  assert.equal(optBefore.selectable, true);
  assert.equal(optBefore.confirmation, "first_use");

  // 2. Isolated login is refused for host-login-only agy
  assert.throws(() => installer.registerLocal("agy", detectedRow.fingerprint, "isolated"));

  // 3. Explicit host confirmation makes agy ready and strips SSH_* env vars
  installer.registerLocal("agy", detectedRow.fingerprint, "host");
  const optAfter = registry.options().find((r) => r.id === "agy");
  assert.equal(optAfter.available, true);
  assert.equal(optAfter.selectable, true);
  assert.equal(optAfter.confirmation, "none");

  const resolved = installer.resolveLocal("agy");
  assert.equal(resolved.command, agyBin);
  assert.equal(resolved.loginSource, "host");
  assert.equal(resolved.env.HOME, accountHome);
  assert.equal(resolved.env.SSH_CLIENT, undefined);
  assert.equal(resolved.env.SSH_CONNECTION, undefined);
  assert.equal(resolved.env.SSH_TTY, undefined);
});
