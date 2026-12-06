import { observeCodexAttempts } from "./helpers/codex-attempt-probe.mjs";
import { governedToolResult, compactRosterIds } from "./helpers/governed-tool-result.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { cliMcpFixture, until } from "./helpers/workspace-cli-mcp.mjs";
import { DEFAULT_TIER, FULL_TIER_SKIP, SEATBELT } from "./helpers/platform-tier.mjs";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { WorkspaceSecureConnections } from "../dist/workspace/secure-connections.js";
import { WorkspaceConversationStore } from "../dist/workspace/conversations.js";

const done = view => ["completed", "blocked", "paused", "cancelled"].includes(view.conversation.state);
test("session.send reaches registered Codex MCP and lists only this Workspace with governed receipts", async t => {
  const revoked = observeCodexAttempts(t);
  const f = await cliMcpFixture(t); await f.send("List the colleagues of this Workspace.");
  const view = await until(f.read, done), meta = f.meta();
  assert.equal(view.conversation.state, "completed");
  assert(meta.tools.includes("agent_list") && meta.tools.includes("agent_create") && meta.tools.includes("task_checkpoint"));
  assert(["schedule_create", "schedule_list", "schedule_cancel"].every(name => meta.tools.includes(name)), "chat schedule tools are available through the governed MCP endpoint");
  assert.equal(meta.tools.includes("bash"), false); assert.equal(meta.tools.includes("read_file"), false);
  assert.equal(meta.tokenPresent, true); assert.equal(meta.tokenInArgv, false);
  assert.equal(meta.readOnly, false); assert.equal(meta.onRequest, false); assert.equal(meta.nativeSandboxDisabled,true); assert.equal(meta.nativeApprovalDisabled,true); assert.equal(meta.haraOnlyTrust, true);
  const thread=f.native().find(row=>row.method==="thread/start");assert.equal(thread.params.sandbox,SEATBELT?"danger-full-access":"read-only");assert.equal(thread.params.approvalPolicy,"never");assert.equal(view.conversation.permissionTier,DEFAULT_TIER);
  const result = governedToolResult(meta.listed.text);
  assert.deepEqual(compactRosterIds(result), [f.main.agentId]);
  assert.equal(typeof result.receipt.toolCallId, "string");
  const calls = view.conversation.history.flatMap(row => row.role === "tool" ? row.results : []);
  assert(calls.some(row => row.name === "agent_list" && row.id === result.receipt.toolCallId));
  assert(view.conversation.usage.modelCalls > 0 && view.conversation.usage.toolCalls > 0);
  await revoked(meta, { resident: true });
});

test("registered CLI crash revokes the per-attempt capability and records no fabricated success", async t => {
  const revoked = observeCodexAttempts(t);
  const f = await cliMcpFixture(t, "crash"); await f.send("Hello.");
  const view = await until(f.read, done), meta = f.meta();
  assert.equal(view.conversation.state, "blocked"); assert.equal(view.agents.length, 1);
  await revoked(meta);
});
test("a native CLI cannot leak the per-turn bearer through its final text", async t => {
  const revoked = observeCodexAttempts(t);
  const f = await cliMcpFixture(t, "leak"); await f.send("Hello.");
  const view = await until(f.read, done);
  assert.equal(view.conversation.state, "blocked");
  assert.equal(view.conversation.taskState, "paused");
  assert.equal(view.conversation.history.filter(row => row.role === "assistant").at(-1).text, "***");
  assert.equal(f.meta().tokenInArgv, false);
  await revoked(f.meta());
});

test("registered Codex attaches only its native transport in an empty Workspace", async t => {
  const revoked = observeCodexAttempts(t);
  let host;
  const originalStart = LocalWorkspaceHost.prototype.start;
  t.mock.method(LocalWorkspaceHost.prototype, "start", function (...args) {
    host = this; return originalStart.apply(this, args);
  });
  const calls = { capture: 0, resolve: 0, providerForBinding: 0, markCredentialInvalid: 0 };
  for (const name of Object.keys(calls)) t.mock.method(WorkspaceSecureConnections.prototype, name, () => {
    calls[name]++; assert.fail("Codex must not use the Workspace HTTP route");
  });
  const f = await cliMcpFixture(t, "list", { zeroConnection: true });
  assert.ok(f.init.capabilities.includes("workspace.native-zero-connection.v1"));
  assert.equal((await f.read()).connections.defaultConnectionId, null);
  await f.send("List the colleagues of this Workspace.");
  const view = await until(f.read, done), meta = f.meta();
  assert.equal(view.conversation.state, "completed");
  assert.deepEqual(compactRosterIds(governedToolResult(meta.listed.text)), [f.main.agentId]);
  const binding = new WorkspaceConversationStore(host.context(f.scope.workspaceId).storage, f.main.agentId).read().task.workspaceRunBinding;
  assert.equal(binding.connection, null);
  assert.equal(binding.agent.runtimeId, "codex");
  assert.deepEqual(calls, { capture: 0, resolve: 0, providerForBinding: 0, markCredentialInvalid: 0 });
  assert.deepEqual(f.zeroConnectionCalls, { get: 0, set: 0, remove: 0, provider: 0 });
  await revoked(meta, { resident: true });
});
