import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { WorkspaceConversationStore } from "../dist/workspace/conversations.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { createWorkspaceCompletionEvidence, prepareWorkspaceCompletionConnectionReplacement } from "../dist/workspace/completion-evidence-store.js";
import { workspaceStateHome } from "../dist/workspace/resource-context.js";

const failed = (status, message) => ({ text: "", toolUses: [], stop: "error", errorMsg: message, errorMetadata: { status } });
const oldRejection = "Client authentication rejected. Request id: private-old-request https://private.example/old";
const origin = { source: "ui", channel: "rpc", clientId: "desk" };
function connection(name) {
  return { label: name, provider: "openai", baseURL: `https://${name}.example.invalid/v1`, defaultModel: name, apiKey: `synthetic-${name}-secret` };
}
async function fixture({ firstTool, status = 401, objective = "Please compare the approved fixture readme." } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "hara-resume-connection-")));
  const vault = new MemoryCredentialVault(), calls = [];
  let beforeKeyRead, replacementStatus = 503;
  const options = { mode: "workspace", hostHome: root, legacySourceHome: root,
    credentialVault: { get(ref) { beforeKeyRead?.(); return vault.get(ref); }, set: vault.set.bind(vault), remove: vault.remove.bind(vault) },
    providerFactory(saved, binding) { return { id: saved.provider, model: binding.model, async turn(args) {
      calls.push({ route: saved.label, model: binding.model, key: saved.apiKey, text: JSON.stringify([args.system, args.history]) });
      if (firstTool && calls.length === 1)
        return { text: "", toolUses: [{ id: randomUUID(), ...firstTool }], stop: "tool_use", usage: { input: 1, output: 1 } };
      return saved.label === "original" ? failed(status, status === 401 ? oldRejection : "Temporary service unavailable")
        : failed(replacementStatus, "Temporary service unavailable");
    } }; },
  };
  let host = new LocalWorkspaceHost(root, options);
  const created = host.createWorkspace("Fixture", host.list().revision);
  const workspaceId = created.workspaceId, agentId = created.selectedAgentId;
  const agents = host.context(workspaceId).resources.agents, main = agents.get(agentId);
  agents.setPermissionTier(agentId, "controlled", main.configRevision, main.agentEpoch);
  const oldId = await host.configureConnection(workspaceId, connection("original"), 0);
  const alternateId = await host.configureConnection(workspaceId, connection("alternate"), 1);
  const select = () => host.select("desk", workspaceId, host.list().revision, true);
  select();
  const send = async (message, resume = false) => {
    const receipt = await host.start("desk", workspaceId, agentId, message, randomUUID(), resume, undefined, undefined, origin);
    await host.wait(receipt.runId);
    return receipt;
  };
  if (firstTool?.name === "workspace_read") writeFileSync(join(host.context(workspaceId).project, "note.txt"), "Fixture note");
  const first = await send(objective);
  const view = () => host.snapshot(workspaceId, agentId);
  const input = (id = alternateId) => {
    const current = view(), row = current.connections.connections.find(item => item.id === id);
    return { runId: first.runId, expectedConversationRevision: current.conversation.revision, connectionId: id,
      expectedRevision: current.connections.revision, expectedConnectionRevision: row.revision, expectedCredentialGeneration: row.credentialGeneration, approved: true };
  };
  const replace = (args = input(), requestId = randomUUID(), client = "desk") =>
    host.resumeWithConnection(client, workspaceId, agentId, requestId, args, { ...origin, clientId: client }, () => {});
  const state = () => new WorkspaceConversationStore(host.context(workspaceId).storage, agentId);
  return { first, oldId, alternateId, view, input, replace, state, select, send, calls,
    get host() { return host; }, workspaceId, agentId,
    setKeyRead(callback) { beforeKeyRead = callback; }, setReplacementStatus(status) { replacementStatus = status; },
    async restart() { await host.close(); host = new LocalWorkspaceHost(root, options); select(); },
    async close() { await host.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test("explicit replacement keeps the task, scope, default and budget, and rebases recovery across Host restart", async () => {
  const f = await fixture();
  try {
    const before = f.state().read(), priorBinding = before.task.workspaceRunBinding;
    assert.deepEqual(f.view().conversation.connectionRecovery, { runId: f.first.runId, connectionId: f.oldId });
    assert.deepEqual(f.view().conversation.resumeAdmission, { allowed: false, reason: "connection_auth_required" });
    await assert.rejects(() => f.send("/continue", true), /no new model call/);
    assert.equal(f.calls.length, 1);
    const params = f.input(), nonce = randomUUID();
    const resumed = await f.replace(params, nonce);
    assert.deepEqual(resumed, { runId: f.first.runId, duplicate: false });
    await f.host.wait(resumed.runId);
    const current = f.state().read(), binding = current.task.workspaceRunBinding;
    const { connection: previousRoute, ...previousIdentity } = priorBinding;
    const { connection: newRoute, ...newIdentity } = binding;
    assert.deepEqual(newIdentity, previousIdentity);
    assert.equal(previousRoute.connectionId, f.oldId);
    assert.equal(newRoute.connectionId, f.alternateId);
    assert.equal(current.task.id, before.task.id);
    assert.equal(current.task.objective, before.task.objective);
    assert.deepEqual(current.history.slice(0, before.history.length), before.history);
    assert.equal(current.runUsage.modelCalls, before.runUsage.modelCalls + 1);
    assert.equal(f.view().connections.activeConnectionId, f.oldId);
    assert.equal(f.calls.at(-1).key, "synthetic-alternate-secret");
    assert(!/private-old-request|private\.example|synthetic-original-secret/u.test(f.calls.at(-1).text));
    assert.deepEqual(await f.replace(params, nonce), { runId: resumed.runId, duplicate: true });
    assert.equal(f.calls.length, 2);
    assert.equal(f.host.requestReceipt(f.workspaceId, f.agentId, nonce).reason, "connection_switched");

    await f.restart();
    assert.equal(f.view().conversation.resumeAdmission.allowed, true, "the previous route's auth failure must not shadow the replacement");
    f.setReplacementStatus(401);
    assert.equal((await f.send("/continue", true)).runId, resumed.runId);
    assert.equal(f.calls.at(-1).key, "synthetic-alternate-secret");
    assert.deepEqual(f.view().conversation.resumeAdmission, { allowed: false, reason: "connection_auth_required" });
    assert.deepEqual(f.view().conversation.connectionRecovery, { runId: resumed.runId, connectionId: f.alternateId });
  } finally { await f.close(); }
});

test("replacement fails closed for the wrong view, stale proof, original route and unknown execution", async () => {
  const f = await fixture();
  try {
    const input = f.input();
    await assert.rejects(f.replace(input, undefined, "other"), /current private Workspace/);
    await assert.rejects(f.replace({ ...input, approved: false }), /requires approval/);
    await assert.rejects(f.replace({ ...input, expectedConversationRevision: input.expectedConversationRevision - 1 }), /conversation changed/);
    await assert.rejects(f.replace({ ...input, expectedCredentialGeneration: "gen_" + randomUUID() }), /replacement changed/);
    await assert.rejects(f.replace(f.input(f.oldId)), /updated or different/);
    f.setKeyRead(() => f.select());
    await assert.rejects(f.replace(), /replacement changed/);
    f.setKeyRead(undefined);
    assert.deepEqual(f.view().conversation.connectionRecovery, { runId: f.first.runId, connectionId: f.oldId });

    const store = f.state(), value = store.read();
    store.save(value.revision, { ...value, recoveryRestriction: { runId: f.first.runId, kind: "unknown_outcome" } });
    assert.equal(f.view().conversation.connectionRecovery, undefined);
    await assert.rejects(f.replace(), /conversation changed/);
    assert.equal(f.calls.length, 1);
    assert.equal(f.state().read().task.workspaceRunBinding.connection.connectionId, f.oldId);
  } finally { await f.close(); }
});

test("a prepared replacement without a committed conversation cannot clear the original guard", async () => {
  const f = await fixture({ firstTool: { name: "workspace_read", input: { path: "note.txt" } } });
  try {
    const binding = f.state().read().task.workspaceRunBinding;
    const context = f.host.context(f.workspaceId);
    const alternate = { ...binding, connection: context.connections.capture(f.alternateId) };
    prepareWorkspaceCompletionConnectionReplacement(context.storage, binding, alternate);
    await f.restart();
    assert.deepEqual(f.view().conversation.resumeAdmission, { allowed: false, reason: "connection_auth_required" });
    await assert.rejects(() => f.send("/continue", true), /no new model call/);
    assert.equal(f.calls.length, 2);
  } finally { await f.close(); }
});

function completionFile(f) {
  const { storage } = f.host.context(f.workspaceId);
  const digest = createHash("sha256").update(f.first.runId).digest("hex");
  return storage.run(() => join(workspaceStateHome(), ".hara", `completion-${digest}.json`));
}

for (const [name, input, status, objective] of [
  ["workspace_read", { path: "note.txt" }, 429, "Read note.txt and summarize it."],
  ["workspace_write", { path: "note.txt", content: "Fixture output" }, 401, "Write Fixture output to note.txt in this project."],
  ["todo_write", { todos: [{ content: "Track fixture", status: "in_progress" }] }, 503, "Make a todo for the fixture."],
]) test(`a switch after ${name} preserves the original completion record through a second switch and restart`, async () => {
  const f = await fixture({ firstTool: { name, input }, status, objective });
  try {
    const file = completionFile(f), originalBytes = readFileSync(file), document = JSON.parse(originalBytes);
    const original = f.state().read();
    assert(document.snapshot.observations.length > 0);
    if (name === "workspace_write") {
      assert(document.snapshot.observations.some(row => row.mutating && row.receipt && !row.ambiguous));
      assert.equal(readFileSync(join(original.task.workspaceRunBinding.project.root, "note.txt"), "utf8"), "Fixture output");
    }
    const first = await f.replace();
    await f.host.wait(first.runId);
    assert.deepEqual(readFileSync(file), originalBytes);
    assert.equal(f.state().read().attempt.state, "blocked");
    const third = await f.host.configureConnection(f.workspaceId, connection("third"), f.view().connections.revision);
    const next = await f.replace(f.input(third));
    await f.host.wait(next.runId);
    assert.deepEqual(readFileSync(file), originalBytes);
    await f.restart();
    await f.send("/continue", true);
    assert.equal(f.state().read().task.id, original.task.id);
    assert.equal(f.state().read().task.workspaceRunBinding.connection.connectionId, third);
    assert.deepEqual(f.calls.map(row => row.route), ["original", "original", "alternate", "third", "third"]);
    assert.equal(f.state().read().runUsage.toolCalls, original.runUsage.toolCalls);
    assert.deepEqual(readFileSync(file), originalBytes);
  } finally { await f.close(); }
});

test("an unconfirmed effect or damaged ledger rejects the switch before conversation publication", async () => {
  const f = await fixture({ firstTool: { name: "workspace_read", input: { path: "note.txt" } } });
  try {
    const prior = f.state().read(), { storage } = f.host.context(f.workspaceId);
    const file = completionFile(f), original = readFileSync(file);
    const ledger = createWorkspaceCompletionEvidence(storage, prior.task.workspaceRunBinding);
    ledger.claimEffect("fixture-unconfirmed-write", "a".repeat(64), 1);
    const pending = randomUUID();
    await assert.rejects(f.replace(f.input(), pending), /tool outcome must be resolved/);
    assert.deepEqual(f.state().read(), prior);
    assert.equal(f.host.requestReceipt(f.workspaceId, f.agentId, pending).state, "rejected");
    const damaged = Buffer.from(original.toString().replace(/"runBindingHash":"[a-f0-9]+"/u, `"runBindingHash":"${"0".repeat(64)}"`));
    assert.notDeepEqual(damaged, original);
    writeFileSync(file, damaged, { mode: 0o600 });
    const invalid = randomUUID();
    await assert.rejects(f.replace(f.input(), invalid), /private completion run binding/);
    assert.deepEqual(f.state().read(), prior);
    assert.equal(f.host.requestReceipt(f.workspaceId, f.agentId, invalid).state, "rejected");
    assert.deepEqual(readFileSync(file), damaged);
    assert.equal(f.calls.length, 2);
  } finally { await f.close(); }
});
