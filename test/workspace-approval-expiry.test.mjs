import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKSPACE_APPROVAL_DEADLINE_MS, WorkspaceApprovalReceipts } from "../dist/workspace/approval-receipts.js";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { createWorkspaceSyntheticProvider, SYNTHETIC_CONNECTION } from "../dist/workspace/synthetic-provider.js";
import { workspaceStateHome } from "../dist/workspace/resource-context.js";
import { waitForHostApproval } from "./fixtures/host-approval.mjs";

async function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "hara-approval-expiry-")));
  const events = new EventEmitter(), hosts = [];
  const open = () => {
    const host = new LocalWorkspaceHost(root, { mode: "workspace", credentialVault: new MemoryCredentialVault(),
      providerFactory: createWorkspaceSyntheticProvider, onChange: event => events.emit("change", event) });
    hosts.push(host);
    return host;
  };
  const host = open(), workspace = host.createWorkspace("Approval fixture", host.list().revision);
  const { workspaceId, selectedAgentId: agentId } = workspace;
  const agents = host.context(workspaceId).resources.agents, agent = agents.get(agentId);
  agents.setPermissionTier(agentId, "controlled", agent.configRevision, agent.agentEpoch);
  t.after(async () => {
    for (const instance of hosts.reverse()) await instance.close();
    rmSync(root, { recursive: true, force: true });
  });
  await host.configureConnection(workspaceId, { ...SYNTHETIC_CONNECTION }, 0);
  const select = instance => instance.select("client", workspaceId, instance.list().revision);
  select(host);
  const read = (instance = host) => instance.snapshot(workspaceId, agentId, "client");
  const respond = (instance, id, approved) => instance.answerApproval("client", workspaceId, id, approved);
  const ask = () => waitForHostApproval({ events, read: () => read().approvals[0], signal: t.signal,
    start: () => host.start("client", workspaceId, agentId, "建立同事 Deadline", randomUUID(), false, undefined, undefined,
      { source: "ui", channel: "rpc", clientId: "client" }),
    wait: id => host.wait(id) });
  return { host, workspaceId, agentId, read, respond, ask, restart: () => {
    const instance = open();
    select(instance);
    return instance;
  } };
}

for (const { name, offset, refresh, approved } of [
  { name: "allows an explicit answer one second before the deadline", offset: -1000, approved: true },
  { name: "refuses a late allow at the exact deadline without waiting for the timer", offset: 0 },
  { name: "expires on a wake snapshot before an approval response or timer", offset: 1000, refresh: true },
]) test(name, async t => {
  const f = await fixture(t);
  const before = Date.now();
  const { job, card } = await f.ask();
  assert(Date.parse(card.requestedAt) >= before && Date.parse(card.requestedAt) <= Date.now());
  assert.equal(Date.parse(card.expiresAt) - Date.parse(card.requestedAt), WORKSPACE_APPROVAL_DEADLINE_MS);
  const pending = f.read().conversation.pendingInteractions.find(row => row.requestId === card.id);
  assert.deepEqual([pending.requestedAt, pending.expiresAt], [card.requestedAt, card.expiresAt]);
  const now = Date.parse(card.expiresAt) + offset;
  t.mock.method(Date, "now", () => now);
  if (refresh) assert.deepEqual(f.read().approvals, []);
  if (approved) f.respond(f.host, card.id, true);
  else assert.throws(() => f.respond(f.host, card.id, true), /approval expired/);
  await f.host.wait(job.runId);
  const view = f.read(), row = view.conversation.closedInteractions.find(item => item.requestId === card.id);
  assert.equal(view.agents.length, approved ? 2 : 1);
  assert.deepEqual(row, { requestId: card.id, runId: job.runId, kind: "permission",
    requestedAt: card.requestedAt, expiresAt: card.expiresAt, outcome: approved ? "allowed" : "expired",
    endedAt: approved ? new Date(now).toISOString() : card.expiresAt });
  assert.equal(view.approvals.length, 0);
  assert.throws(() => f.respond(f.host, card.id, true), /approval/);
});

test("reopening an unreplied approval ages the original persisted deadline and never revives its authority", async t => {
  const f = await fixture(t);
  const context = f.host.context(f.workspaceId), sessionId = f.read().conversation.sessionId;
  const requested = Date.now(), deadline = requested + WORKSPACE_APPROVAL_DEADLINE_MS;
  const original = { requestId: randomUUID(), runId: randomUUID(), requestedAt: new Date(requested).toISOString(), expiresAt: new Date(deadline).toISOString() };
  new WorkspaceApprovalReceipts(context.storage, sessionId).begin(original);
  const file = context.storage.run(() => join(workspaceStateHome(), ".hara", `workspace-approvals-v1-${sessionId}.json`));
  assert.deepEqual(JSON.parse(readFileSync(file)).receipts, [{ ...original, endedAt: null, outcome: "pending" }]);
  await f.host.close();

  let now = deadline - 1000;
  t.mock.method(Date, "now", () => now);
  const reopened = f.restart();
  assert.deepEqual(f.read(reopened).approvals, []);
  assert.equal(f.read(reopened).conversation.closedInteractions, undefined);
  assert.throws(() => f.respond(reopened, original.requestId, true), /approval/);
  now = deadline + 1000;
  const closed = f.read(reopened).conversation.closedInteractions;
  assert.deepEqual(closed, [{ ...original, endedAt: original.expiresAt, outcome: "expired", kind: "permission" }]);
  assert.deepEqual(JSON.parse(readFileSync(file)).receipts, [{ ...original, endedAt: original.expiresAt, outcome: "expired" }]);
  assert.throws(() => f.respond(reopened, original.requestId, true), /approval/);
  assert.equal(f.read(reopened).agents.length, 1);
});
