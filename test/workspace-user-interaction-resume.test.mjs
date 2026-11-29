import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { WorkspaceResources } from "../dist/workspace/resources.js";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { WorkspaceConversationStore } from "../dist/workspace/conversations.js";

import { hostFixture, tools } from "./helpers/workspace-user-interaction.mjs";

test("real personal mode sends matched personal-global and Workspace memory while greetings omit unrelated notes", async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-personal-context-host-"))), home = join(root, "owner"), source = join(root, "application");
  fs.mkdirSync(join(home, ".hara", "memory"), { recursive: true, mode: 0o700 }); fs.mkdirSync(source, { mode: 0o700 });
  fs.writeFileSync(join(home, ".hara", "memory", "MEMORY.md"), "PersonalAnchor: prefer concise weekly reports.\n", { mode: 0o600 });
  const observed = [];
  const host = new LocalWorkspaceHost(source, { mode: "workspace", hostHome: home, credentialVault: new MemoryCredentialVault(), providerFactory(_c, binding) { return {
    id: "openai", model: binding.model, async turn(args) { observed.push(args); return { text: "Hello", toolUses: [], stop: "end" }; } }; } });
  t.after(async () => { await host.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const w = host.createWorkspace("Synthetic", host.list().revision);
  const resources = new WorkspaceResources(host.home, host.catalog.resolve(w.workspaceId).scope); resources.initialize();
  const agent = resources.agents.get(w.selectedAgentId);
  resources.agents.setPermissionTier(agent.agentId, "controlled", agent.configRevision, agent.agentEpoch);
  await resources.memory.append("project", "memory", "ScopedAnchor: retain this Workspace's reporting period.", join(source, "project", w.workspaceId));
  await host.configureConnection(w.workspaceId, { label: "Synthetic", provider: "openai", baseURL: "https://example.invalid/v1", defaultModel: "synthetic", apiKey: "fixture-only-key" }, 0);
  for (const objective of ["Hello", "What is known about PersonalAnchor and ScopedAnchor?"]) {
    const run = await host.start("client", w.workspaceId, w.selectedAgentId, objective, randomUUID()); await host.wait(run.runId);
  }
  assert.equal(observed.length, 2);
  assert.equal(observed[0].system.includes("PersonalAnchor"), false);
  assert.equal(observed[0].system.includes("ScopedAnchor"), false);
  assert(observed[1].system.includes("PersonalAnchor: prefer concise weekly reports."));
  assert(observed[1].system.includes("ScopedAnchor: retain this Workspace's reporting period."));
  for (const request of observed) assert.equal(request.system.includes(join(home, ".hara", "memory")), false);
});

test("an explicit question resumes after the saved write instead of repeating it", async t => {
  const sequence = [
    ["task_intake", { intent: "change", goal: "Update plan.txt, confirm the target and verify it", constraints: ["Synthetic local fixture only"], acceptance: ["plan.txt has the observed final content"], steps: ["Read", "Save", "Confirm", "Verify"] }],
    ["workspace_read", { path: "plan.txt" }],
    ["workspace_write", { path: "plan.txt", content: "after\n" }],
    ["task_checkpoint", { current_step: "Confirm the target before final verification", next_step: "Verify the saved plan.txt; do not write it again", artifacts: ["plan.txt"] }],
    ["ask_user", { question: "Which target should the final check use?", options: ["Beta"], default: "do not infer this" }],
    ["workspace_verify", { path: "plan.txt", expectedContent: "after\n" }],
  ];
  const a = hostFixture(t, (n, args) => {
    if (sequence[n - 1]) return tools(sequence[n - 1]);
    const result = args.history.flatMap(message => message.role === "tool" ? message.results : []).findLast(row => row.name === "workspace_verify" && !row.isError);
    return tools(["task_checkpoint", { completion: { state: "verified", checks: [{ acceptance_index: 0, evidence: "The current read-only verification succeeded", tool_call_ids: [result.id] }], final_answer: "Verified" } }]);
  });
  const file = join(a.root, "project", a.workspace.workspaceId, "plan.txt"); fs.writeFileSync(file, "before\n");
  const run = await a.host.start("client", a.workspace.workspaceId, a.workspace.selectedAgentId, "Update plan.txt, confirm the target and verify it", randomUUID()); await a.host.wait(run.runId);
  const before = a.host.snapshot(a.workspace.workspaceId).conversation, saved = fs.statSync(file);
  assert(before.pendingQuestion); assert.equal(before.pendingQuestion.reason, "explicit"); assert.equal(fs.readFileSync(file, "utf8"), "after\n");
  const resumed = await a.host.start("client", a.workspace.workspaceId, a.workspace.selectedAgentId, "Beta", randomUUID(), true, undefined, undefined, undefined, undefined, before.pendingQuestion.id);
  await a.host.wait(resumed.runId);
  const after = a.host.snapshot(a.workspace.workspaceId).conversation;
  assert.equal(after.taskId, before.taskId); assert.equal(after.runId, before.runId); assert.equal(after.taskState, "completed");
  assert.equal(after.pendingQuestion, null); assert.equal(fs.statSync(file).ino, saved.ino); assert.equal(fs.statSync(file).mtimeMs, saved.mtimeMs);
  const store = new WorkspaceConversationStore(a.storage, a.workspace.selectedAgentId).read();
  assert.equal(store.history.flatMap(message => message.role === "assistant" ? message.toolUses : []).filter(call => call.name === "workspace_write").length, 1);
  assert(after.runUsage.modelCalls > before.runUsage.modelCalls); assert(a.turns[5].system.includes("do not write it again"), "resume must carry the actual saved next step");
});


test("answering a model-selected reference question continues the same run", async t => {
  const a = hostFixture(t, n => n === 1 ? tools(["ask_user", { question: "Which person did you mean?" }])
    : { text: "Resolved using the user's answer", toolUses: [], stop: "end" });
  const run = await a.host.start("client", a.workspace.workspaceId, a.workspace.selectedAgentId, "Where is UnknownColleague", randomUUID()); await a.host.wait(run.runId);
  const before = a.host.snapshot(a.workspace.workspaceId).conversation; assert.equal(a.turns.length, 1);
  const reply = await a.host.start("client", a.workspace.workspaceId, a.workspace.selectedAgentId, "I mean Beta in the current roster.", randomUUID(), true, undefined, undefined, undefined, undefined, before.pendingQuestion.id);
  await a.host.wait(reply.runId);
  const after = a.host.snapshot(a.workspace.workspaceId).conversation;
  assert.equal(a.turns.length, 2); assert.equal(after.taskId, before.taskId); assert.equal(after.runId, before.runId); assert.equal(after.pendingQuestion, null);
});

test("continuing a kept-paused task reopens the original question before any model work", async t => {
  const a = hostFixture(t, () => tools(["ask_user", { question: "Which target?" }]));
  const run = await a.host.start("client", a.workspace.workspaceId, a.workspace.selectedAgentId, "Clarify target", randomUUID()); await a.host.wait(run.runId);
  const q = a.host.snapshot(a.workspace.workspaceId).conversation.pendingQuestion;
  a.host.pauseUserQuestion("client", a.workspace.workspaceId, a.workspace.selectedAgentId, q.id);
  const next = await a.host.start("client", a.workspace.workspaceId, a.workspace.selectedAgentId, "继续", randomUUID(), true); await a.host.wait(next.runId);
  assert.equal(a.turns.length, 1); assert.equal(a.host.snapshot(a.workspace.workspaceId).conversation.pendingQuestion.id, q.id);
});

test("Vera recovery discards a paused failed-read question durably; /continue reaches Pi on the same run", async t => {
  const a = hostFixture(t, n => n === 1 ? tools(
    ["workspace_read", { path: ".env" }],
    ["workspace_read", { path: ".env.local" }],
  ) : { text: "I can continue from the saved progress", toolUses: [], stop: "end" });
  const ws = a.workspace, agent = ws.selectedAgentId;
  const first = await a.host.start("client", ws.workspaceId, agent, "請協助閱讀這個專案的資料", randomUUID());
  await a.host.wait(first.runId);
  const before = a.host.snapshot(ws.workspaceId).conversation;
  assert.equal(before.pendingQuestion.reason, "tool_problem");
  assert.match(before.pendingQuestion.question, /目前步驟連續遇到問題/);
  assert.deepEqual(before.pendingQuestion.failures.map(row => [row.tool, row.call]), [["workspace_read", 1], ["workspace_read", 2]]);
  assert.equal("step" in before.pendingQuestion, false);
  assert.equal(before.pendingQuestion.failures.some(row => row.target), false);
  assert.deepEqual(before.pendingQuestion.failures.map(({ action, cause, outcome, retryable, attempts }) =>
    [action, cause, outcome, retryable, attempts]), [["read", "permission", "failed", false, 1], ["read", "permission", "failed", false, 1]]);
  assert(before.pendingQuestion.failures.every(row => Number.isSafeInteger(row.lastAt) && !("actionKey" in row)));
  a.host.pauseUserQuestion("client", ws.workspaceId, agent, before.pendingQuestion.id);
  const paused = a.host.snapshot(ws.workspaceId).conversation;
  assert.equal(paused.pendingQuestion, null);
  assert.equal(paused.recoveryQuestion.canContinue, true);
  assert.equal(paused.recoveryQuestion.messageKey, "core.question.tool_problem");
  assert.deepEqual(paused.recoveryQuestion.failures, before.pendingQuestion.failures);
  await a.host.close();
  const reopened = new LocalWorkspaceHost(a.root, a.options);
  try {
    const requestId = randomUUID();
    const resume = () => reopened.start("client", ws.workspaceId, agent, "/continue", requestId, true);
    const result = await resume(); await reopened.wait(result.runId);
    assert.equal(result.runId, first.runId);
    assert.equal(a.turns.length, 2);
    const after = reopened.snapshot(ws.workspaceId).conversation;
    assert.equal(after.taskId, before.taskId);
    assert.equal(after.pendingQuestion, null);
    assert.equal(after.recoveryQuestion, null);
    assert.equal((await resume()).duplicate, true);
    assert.equal(a.turns.length, 2);
  } finally { await reopened.close(); }
});

test("focus is retained after potentially mutating failures until the user supplies actual recovery input", async t => {
  const a = hostFixture(t, n => n === 1 ? tools(
    ["workspace_write", { path: "/synthetic/disallowed-one.txt", content: "x" }],
    ["workspace_write", { path: "../disallowed-two.txt", content: "x" }],
  ) : { text: "I will work with the files already available", toolUses: [], stop: "end" });
  const ws = a.workspace, agent = ws.selectedAgentId;
  const first = await a.host.start("client", ws.workspaceId, agent, "Write the synthetic report", randomUUID()); await a.host.wait(first.runId);
  const q = a.host.snapshot(ws.workspaceId).conversation.pendingQuestion;
  assert.equal(q.reason, "tool_problem");
  assert(q.failures.every(row => row.action === "edit" && row.cause === "unknown_outcome" && row.outcome === "unknown" && row.retryable === false));
  a.host.pauseUserQuestion("client", ws.workspaceId, agent, q.id);
  assert.equal(a.host.snapshot(ws.workspaceId).conversation.recoveryQuestion.canContinue, false);
  const bare = await a.host.start("client", ws.workspaceId, agent, "/continue", randomUUID(), true); await a.host.wait(bare.runId);
  assert.equal(a.turns.length, 1);
  assert.equal(a.host.snapshot(ws.workspaceId).conversation.pendingQuestion.id, q.id);
  a.host.pauseUserQuestion("client", ws.workspaceId, agent, q.id);
  const answered = await a.host.start("client", ws.workspaceId, agent, "Use the existing read-only source and skip these writes.", randomUUID(), true);
  await a.host.wait(answered.runId);
  assert.equal(answered.runId, first.runId);
  assert(a.turns.length >= 2);
  assert.match(JSON.stringify(a.turns[1].history), /skip these writes/);
  assert.equal(a.host.snapshot(ws.workspaceId).conversation.runUsage.toolCalls, 2, "answering does not replay the uncertain writes");
});

test("explicit fresh send treats continuation wording as content and preserves the previous task", async t => {
  const a = hostFixture(t, n => n === 1 ? tools(["ask_user", { question: "Which target?" }])
    : { text: "A fresh task", toolUses: [], stop: "end" });
  const ws = a.workspace, agent = ws.selectedAgentId;
  const first = await a.host.start("client", ws.workspaceId, agent, "Clarify target", randomUUID()); await a.host.wait(first.runId);
  const previous = a.host.snapshot(ws.workspaceId).conversation;
  assert(previous.pendingQuestion);
  const fresh = await a.host.start("client", ws.workspaceId, agent, "继续", randomUUID(), false,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, true);
  await a.host.wait(fresh.runId);
  assert.notEqual(fresh.runId, first.runId);
  assert.equal(a.turns.length, 2);
  assert.equal(a.host.snapshot(ws.workspaceId).conversation.pendingQuestion, null);
  assert(new WorkspaceConversationStore(a.storage, agent).read().pastTasks.some(entry => entry.task.id === previous.taskId));
});
