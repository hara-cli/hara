import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { parseChatScheduleTime } from "../dist/workspace/chat-schedule.js";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";

const connection = { label: "Fixture connection", provider: "openai", baseURL: "http://127.0.0.1:1/v1",
  apiKey: "fixture-only-key", defaultModel: "fixture-model", defaultReasoning: null };
const activeTask = 'Reply "Active fixture."';
const chatTask = 'Reply "Anchored fixture."';
const settingsTask = 'Reply "Settings fixture."';

async function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "hara-connection-edit-")));
  const vault = new MemoryCredentialVault(), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const turns = [], vaultCalls = [];
  let failRead = Infinity;
  const host = new LocalWorkspaceHost(root, {
    mode: "workspace",
    credentialVault: {
      get(ref) {
        vaultCalls.push("get");
        if (--failRead === 0) return undefined;
        return vault.get(ref);
      },
      set(ref, key) { vaultCalls.push("set"); vault.set(ref, key); },
      remove(ref) { vaultCalls.push("remove"); vault.remove(ref); },
    },
    providerFactory(saved, binding, { objective }) {
      return { id: saved.provider, model: binding.model, async turn(args) {
        turns.push({ objective, model: binding.model });
        if (objective === activeTask) {
          entered.resolve(args.signal);
          await release.promise;
        }
        return { text: objective.slice('Reply "'.length, -1), toolUses: [], stop: "end" };
      } };
    },
  });
  t.after(async () => {
    release.resolve();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  const workspace = host.createWorkspace("Fixture", host.list().revision), workspaceId = workspace.workspaceId, agentId = workspace.selectedAgentId;
  const context = host.context(workspaceId), agent = context.resources.agents.get(agentId);
  context.resources.agents.setPermissionTier(agentId, "controlled", agent.configRevision, agent.agentEpoch);
  await host.configureConnection(workspaceId, connection, 0);
  host.select("client", workspaceId, host.list().revision);
  const getAgent = () => context.resources.agents.get(agentId);
  const conversation = () => host.snapshot(workspaceId, agentId).conversation;
  const start = (objective, requestId) => host.start("client", workspaceId, agentId, objective, requestId);
  const edit = (patch, expected = context.connections.list().revision) => host.editConnection(workspaceId,
    context.connections.capture().connectionId, { ...connection, apiKey: "", ...patch }, expected);
  const schedule = (messageId, sessionId = conversation().sessionId) => {
    const owner = getAgent();
    return context.features.createChatSchedule({
      title: "Review fixture", task: chatTask, agentId,
      time: parseChatScheduleTime({ delay_seconds: 60 }, Date.now(), "UTC"),
      anchor: { workspaceId, conversationId: sessionId, messageId, agentId, runtimeId: owner.runtime.id,
        configRevision: owner.configRevision, agentEpoch: owner.agentEpoch, connection: context.connections.capture() },
    });
  };
  const runs = () => host.workspaceFeatures(workspaceId).scheduler.runs;
  const tick = (offset = 70_000) => host.tickSchedules(Date.now() + offset);
  return { host, workspaceId, agentId, context, start, edit, schedule, runs, tick, turns, vaultCalls, conversation,
    entered, release, failCredentialRead: nth => { failRead = nth; } };
}

test("editing a label and defaults preserves the active turn, credential and chat schedule binding", async t => {
  const f = await fixture(t), messageId = randomUUID();
  const started = await f.start(activeTask, messageId);
  const activeSignal = await f.entered.promise;
  const scheduleId = f.schedule(messageId);
  const fixed = f.context.connections.capture(), revision = f.context.connections.list().revision;
  const vaultCalls = f.vaultCalls.slice();

  await f.edit({ label: "Renamed", defaultModel: "next-model", defaultReasoning: "low" });
  const updated = f.context.connections.list(), saved = updated.connections[0];
  assert.equal(updated.revision, revision + 1);
  assert.equal(saved.label, "Renamed");
  assert.deepEqual([saved.credentialGeneration, saved.revision], [fixed.credentialGeneration, fixed.connectionRevision]);
  assert.deepEqual(f.context.connections.capture(), { ...fixed, model: "next-model", reasoning: "low" });
  assert.deepEqual(f.vaultCalls, vaultCalls);
  await assert.rejects(() => f.edit({ label: "Stale" }, revision), /refresh|settings changed/i);
  assert.equal(activeSignal.aborted, false);
  f.release.resolve();
  await f.host.wait(started.runId);
  assert.equal(f.conversation().state, "completed");

  await f.tick();
  const receipt = f.runs().find(row => row.scheduleId === scheduleId);
  assert.deepEqual([receipt.state, receipt.reason], ["completed", null]);
  assert.deepEqual(f.turns, [
    { objective: activeTask, model: fixed.model },
    { objective: chatTask, model: fixed.model },
  ]);
});

for (const [kind, patch] of [
  ["key", { apiKey: "rotated-fixture-key" }],
  ["endpoint", { baseURL: "http://127.0.0.1:2/v1" }],
  ["provider", { provider: "anthropic" }],
]) test(`changing the ${kind} invalidates the active turn and reports the chat schedule's stale connection`, async t => {
  const f = await fixture(t), messageId = randomUUID();
  const started = await f.start(activeTask, messageId);
  const activeSignal = await f.entered.promise;
  const chatId = f.schedule(messageId), previous = f.context.connections.capture();
  const settingsId = randomUUID();
  f.host.saveSchedule(f.workspaceId, { id: settingsId, name: "Settings schedule", task: settingsTask,
    agentId: f.agentId, schedule: parseChatScheduleTime({ delay_seconds: 60 }, Date.now(), "UTC").schedule, enabled: true },
  f.host.workspaceFeatures(f.workspaceId).revision, true);

  await f.edit(patch);
  assert.notEqual(f.context.connections.capture().credentialGeneration, previous.credentialGeneration);
  assert.equal(activeSignal.aborted, true);
  f.release.resolve();
  await f.host.wait(started.runId);
  await f.tick();
  const chat = f.runs().filter(row => row.scheduleId === chatId), settings = f.runs().find(row => row.scheduleId === settingsId);
  assert.equal(chat.length, 1);
  assert.deepEqual([chat[0].state, chat[0].reason, chat[0].runId], ["blocked", "chat_connection_changed", null]);
  assert.deepEqual([settings.state, settings.reason], ["completed", null]);
  assert.deepEqual(f.turns.map(row => row.objective), [activeTask, settingsTask]);
});

for (const nth of [1, 2, 3]) test(`chat schedules identify a missing credential at connection check ${nth}`, async t => {
  const f = await fixture(t), messageId = randomUUID();
  const started = await f.start('Reply "Anchor created."', messageId);
  await f.host.wait(started.runId);
  const turnCount = f.turns.length;
  const missingConversation = f.schedule(messageId, randomUUID()), missingCredential = f.schedule(messageId);
  f.failCredentialRead(nth);
  await f.tick();
  const runs = f.runs();
  assert.equal(runs.find(row => row.scheduleId === missingConversation).reason, "chat_conversation_missing");
  const receipt = runs.find(row => row.scheduleId === missingCredential);
  assert.deepEqual([receipt.state, receipt.reason, receipt.runId], ["blocked", "chat_connection_unavailable", null]);
  assert.equal(f.turns.length, turnCount);
});
