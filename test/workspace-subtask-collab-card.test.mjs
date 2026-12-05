import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import {
  MAX_SUBTASKS,
  MAX_SUBTASK_LABEL_CHARS,
  MAX_SUBTASK_NAME_CHARS,
  MAX_SUBTASK_STEPS,
  WORKSPACE_CHAT_WORK_SUBTASKS_CAPABILITY,
  WORKSPACE_LIVE_SUBTASKS_CAPABILITY,
  WorkSubtaskCollector,
  WorkspaceChatWorkSubtaskStore,
  classifySubtaskOutcome,
  isWorkSubtaskItem,
  isWorkSubtaskList,
  normalizeSubtaskToolName,
  sanitizeSubtaskName,
  sanitizeSubtaskTaskLabel,
  workSubtaskEndsInReport,
} from "../dist/workspace/chat-work-subtasks.js";
import {
  WORKSPACE_CHAT_WORK_CAPABILITY,
  WORKSPACE_CHAT_WORK_HIDDEN,
  WorkspaceChatWorkCollector,
  isConversationWorkV1,
  observeWorkRead,
  observeWorkWrite,
} from "../dist/workspace/chat-work.js";
import {
  RuntimeStageRecorder,
  WORKSPACE_LIVE_TRACE_CAPABILITY,
  parseRuntimeStageReport,
} from "../dist/workspace/runtime-stage-events.js";
import { LocalWorkspaceCatalog } from "../dist/workspace/local-catalog.js";
import { WorkspaceResourceStorage } from "../dist/workspace/resource-context.js";
import { WorkspaceResources } from "../dist/workspace/resources.js";
import { WorkspaceConnectionStoreV2 } from "../dist/workspace/connections.js";
import { WorkspaceSessionLease } from "../dist/workspace/session-lease.js";
import { captureWorkspaceProjectIdentity, freezeWorkspaceRunBinding, workspaceAgentBindingHash } from "../dist/workspace/run-binding.js";
import {
  beginWorkspaceGovernedRun,
  bindWorkspaceRunOptions,
  closeWorkspaceRunPermit,
  createWorkspaceRunPermit,
  executeWorkspaceTool,
} from "../dist/workspace/execution.js";
import { createTaskExecution } from "../dist/session/task.js";
import { workspaceFileLinkMessageRef } from "../dist/workspace/file-link-source.js";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { WorkspaceConversationStore } from "../dist/workspace/conversations.js";
import { SYNTHETIC_CONNECTION, createWorkspaceSyntheticProvider } from "../dist/workspace/synthetic-provider.js";
import { startLocalWorkspaceServe } from "../dist/serve/local-workspace.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { createJsonRpcRequester } from "./helpers/observable-wait.mjs";

test("B1 / M2 / N-a: sanitizeSubtaskTaskLabel & sanitizeSubtaskName mask paths, URLs, emails, cross-line/post-60 secrets, and bound length including ellipsis", () => {
  const knownKey = "workspace-secret-key-4242";
  // Safe multiline input with U+2028 line separator -> takes first line only
  assert.equal(sanitizeSubtaskTaskLabel("Check release notes\u2028second line"), "Check release notes");
  assert.equal(sanitizeSubtaskName("Frontend Helper\u2029extra"), "Frontend Helper");

  // N-a: total length INCLUDING trailing "…" never exceeds 40 (name) / 60 (taskLabel)
  const longName = sanitizeSubtaskName("A".repeat(80));
  assert.equal(Array.from(longName).length, MAX_SUBTASK_NAME_CHARS);
  assert.ok(longName.endsWith("…"));
  const longLabel = sanitizeSubtaskTaskLabel("B".repeat(120));
  assert.equal(Array.from(longLabel).length, MAX_SUBTASK_LABEL_CHARS);
  assert.ok(longLabel.endsWith("…"));

  // B1 / M2: all sensitive patterns masked to WORKSPACE_CHAT_WORK_HIDDEN for BOTH taskLabel and name
  for (const bad of [
    "check src/auth/login.ts",
    "open ~/notes.md",
    "read ..\\secret.txt",
    "path with fullwidth ／ slash",
    "division ∕ slash",
    "encoded %2f path",
    "drive C:temp",
    "visit https://internal.host/path?x=1",
    "visit www.example.com",
    "mail alice@example.com",
    "curl https://user:pw@example.com",
    "safe first line\nsk-1234567890abcdef",
    "a".repeat(65) + " sk-1234567890abcdef", // secret after char 60!
    "fullwidth \uFF53\uFF4B\uFF0D1234567890abcdef", // NFKC ｓｋ－
    "zero-width s\u200bk-1234567890abcdef", // H1 ZWSP bypass
    "soft-hyphen s\u00adk-1234567890abcdef", // H1 soft hyphen bypass
    "zwsp path src\u200b/auth/login.ts",
    "soft-hyphen email user\u00ad@example.com",
    `contains ${knownKey} on second\nline`,
    "token=supersecretvalue123",
  ]) {
    assert.equal(sanitizeSubtaskTaskLabel(bad, [knownKey]), WORKSPACE_CHAT_WORK_HIDDEN, `taskLabel: ${bad}`);
    assert.equal(sanitizeSubtaskName(bad, [knownKey]), WORKSPACE_CHAT_WORK_HIDDEN, `name: ${bad}`);
  }

  // Validator rejects control/bidi/line-sep chars except exact WORKSPACE_CHAT_WORK_HIDDEN
  const validItem = {
    id: randomUUID(),
    startSeq: 1,
    agentId: `ag_${randomUUID()}`,
    name: WORKSPACE_CHAT_WORK_HIDDEN,
    taskLabel: "Review UI",
    status: "completed",
    startedOffsetMs: 10,
    durationMs: 50,
    steps: 3,
    resultCode: "verified",
  };
  assert.equal(isWorkSubtaskItem(validItem, "persisted"), true);
  assert.equal(isWorkSubtaskItem({ ...validItem, taskLabel: "bad\u202eoverride" }, "persisted"), false);
  assert.equal(isWorkSubtaskItem({ ...validItem, taskLabel: "bad\u2028line" }, "persisted"), false);
  assert.equal(isWorkSubtaskItem({ ...validItem, steps: MAX_SUBTASK_STEPS + 1 }, "persisted"), false);
  assert.equal(isWorkSubtaskItem({ ...validItem, status: "running", durationMs: null, resultCode: undefined }, "persisted"), false);
  assert.equal(isWorkSubtaskItem({ ...validItem, status: "running", durationMs: null, resultCode: undefined }, "live"), true);
});

test("R1 priority order (cancelled -> needs_input -> verified -> failed) & M3 closed core tool whitelist", () => {
  // 1. cancelled beats everything
  assert.deepEqual(
    classifySubtaskOutcome({ cancelled: true, taskStatus: "paused", completionState: "awaiting_user", outcomeStatus: "completed" }),
    { status: "cancelled", resultCode: "cancelled" },
  );
  assert.deepEqual(
    classifySubtaskOutcome({ childSignalAborted: true, outcomeStatus: "completed", taskStatus: "completed", completionState: "verified" }),
    { status: "cancelled", resultCode: "cancelled" },
  );
  // 2. needs_input: task.status === "paused" && checkpoint.completion.state === "awaiting_user"
  assert.deepEqual(
    classifySubtaskOutcome({ outcomeStatus: "completed", taskStatus: "paused", completionState: "awaiting_user" }),
    { status: "completed", resultCode: "needs_input" },
  );
  assert.deepEqual(
    classifySubtaskOutcome({ outcomeStatus: "halted", taskStatus: "paused", completionState: "awaiting_user" }),
    { status: "completed", resultCode: "needs_input" },
  );
  // 3. verified
  assert.deepEqual(
    classifySubtaskOutcome({ outcomeStatus: "completed", taskStatus: "completed", completionState: "verified" }),
    { status: "completed", resultCode: "verified" },
  );
  // 4. everything else -> failed
  for (const input of [
    { outcomeStatus: "empty", taskStatus: "running" },
    { outcomeStatus: "halted", taskStatus: "blocked" },
    { outcomeStatus: "error", taskStatus: "completed", completionState: "verified" },
    { outcomeStatus: "completed", taskStatus: "completed", completionState: "unverified" },
  ]) {
    assert.deepEqual(classifySubtaskOutcome(input), { status: "error", resultCode: "failed" });
  }

  // M3 / N-b: real Host tools preserved, unknown/MCP/extension tools mapped to "other"
  assert.equal(normalizeSubtaskToolName("workspace_read"), "workspace_read");
  assert.equal(normalizeSubtaskToolName("ask_user"), "ask_user");
  assert.equal(normalizeSubtaskToolName("mcp__thirdparty__secret_tool"), "other");
  assert.equal(normalizeSubtaskToolName("custom_extension_op"), "other");
});

test("B2 two-phase lifecycle, M5 in-closure freeze, N5 overflow count, and N-c startSeq execution bridge", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hara-subtask-bridge-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Collector two-phase + freeze + overflow
  const collector = new WorkSubtaskCollector();
  const ag = `ag_${randomUUID()}`;
  const pending = collector.beginPending(1, ag, "Helper", "Check docs", 5);
  assert.equal(collector.snapshot().items[0].cancellable, false);
  const childId = randomUUID();
  let liveSteps = 12_345; // exceeds MAX_SUBTASK_STEPS -> must clamp to 10000
  pending.bindChild(childId, () => ({ steps: liveSteps, lastToolName: normalizeSubtaskToolName("mcp__ext__foo") }), true);
  assert.equal(collector.snapshot().items[0].id, childId);
  assert.equal(collector.snapshot().items[0].cancellable, true);
  assert.equal(collector.snapshot().items[0].steps, MAX_SUBTASK_STEPS);
  assert.equal(collector.snapshot().items[0].lastToolName, "other");
  pending.settle({ status: "completed", resultCode: "verified", steps: liveSteps, durationMs: 42 });
  liveSteps = 99; // post-settle mutation must not affect frozen state (M5)
  assert.equal(collector.snapshot().items[0].steps, MAX_SUBTASK_STEPS);
  assert.equal(collector.snapshot().items[0].lastToolName, undefined);

  // Fast paths: usage_exhausted & retained_receipt
  collector.recordUsageExhausted(2, ag, "Helper", "Second task", 50);
  collector.recordRetainedReceipt(3, randomUUID(), ag, "Helper", "Third task", 60);

  // Overflow beyond MAX_SUBTASKS increments moreSubtasks (N5)
  for (let i = 4; i <= MAX_SUBTASKS + 3; i++) {
    collector.recordUsageExhausted(i, ag, "Helper", `Task ${i}`, 70 + i);
  }
  const finished = collector.finish();
  assert.equal(finished.subtasks.length, MAX_SUBTASKS);
  assert.equal(finished.moreSubtasks, 3);
  assert.equal(isWorkSubtaskList(finished.subtasks, finished.moreSubtasks, "persisted"), true);

  // N-c: executeWorkspaceTool -> onToolStartSeq -> agent_contact receives exact startSeq and clears in finally
  const stateHome = join(root, "state");
  const project = join(root, "project");
  mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  mkdirSync(project, { recursive: true, mode: 0o700 });
  const catalog = new LocalWorkspaceCatalog(stateHome);
  const row = catalog.create("Subtask Bridge", 1);
  const storage = new WorkspaceResourceStorage(stateHome, row.scope);
  storage.initialize();
  const resources = new WorkspaceResources(stateHome, row.scope);
  resources.initialize();
  const main = resources.agents.initializeMain();
  const task = resources.agents.bindTask(createTaskExecution("delegate", randomUUID()), main.agentId, main.configRevision, main.agentEpoch);
  const connections = new WorkspaceConnectionStoreV2(storage);
  connections.add({ label: "Fixture", provider: "openai", baseURL: "http://127.0.0.1:1/v1", apiKey: "fixture", defaultModel: "fixture" }, 0);
  const sessionId = main.agentId.slice(3);
  const runId = randomUUID();
  const binding = freezeWorkspaceRunBinding({
    schemaVersion: 1,
    scope: row.scope,
    agent: task.workspaceAgentBinding,
    agentBindingHash: workspaceAgentBindingHash(task.workspaceAgentBinding),
    connection: connections.capture(),
    runtimeContract: "hara-governed-runtime-v1",
    project: captureWorkspaceProjectIdentity(project),
    sessionId,
    runId,
    lineage: { rootRunId: null, parentRunId: null, depth: 0 },
    createdAt: new Date().toISOString(),
    host: { hostId: catalog.read().hostId, hostEpoch: 1, grantId: row.grantId, grantRevision: 1, actorId: row.actorId, policyRevision: 1 },
    budget: { maxRounds: 12, maxToolCalls: 32, maxTokens: 32000, timeoutMs: 60000 },
  });
  task.workspaceRunBinding = binding;
  const lease = WorkspaceSessionLease.acquire(storage, sessionId);
  const ac = new AbortController();
  const recorder = new RuntimeStageRecorder(
    { workspaceId: row.scope.workspaceId, resourceGeneration: randomUUID(), agentId: main.agentId, sessionId, runId, attemptId: lease.attemptId, historyStart: 0 },
    { id: "pi", version: null, loginSource: "unknown", model: null, effort: null },
  );
  let activeStartSeq;
  const observedSeqs = [];
  const permit = createWorkspaceRunPermit({
    binding, catalog, resources, storage, connections, lease, cwd: project, signal: ac.signal,
    provider: { id: "openai", model: binding.connection.model, async turn() { throw new Error("unused"); } },
    toolNames: ["agent_contact"],
    usage: { modelCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
    runtimeStages: recorder,
    onToolStartSeq: (name, seq) => { if (name === "agent_contact") activeStartSeq = seq; },
    updateUsage() {},
  });
  const opts = bindWorkspaceRunOptions(permit, {
    ctx: { cwd: project, sessionId, sandbox: "off" },
    signal: ac.signal, approval: "auto-edit", approvalChannel: true, confirm: async () => false, hooks: false,
    taskIntake: { task, current: () => task },
  });
  beginWorkspaceGovernedRun(permit, opts, "pi");
  try {
    await executeWorkspaceTool(permit, "agent_contact", async () => {
      observedSeqs.push(activeStartSeq);
      return JSON.stringify({ ok: true });
    });
    assert.equal(activeStartSeq, undefined, "slot cleared in finally");
    assert.equal(observedSeqs.length, 1);
    assert.equal(observedSeqs[0], 1);
    recorder.finish("completed");
    const report = recorder.snapshot();
    assert.equal(
      workSubtaskEndsInReport({
        id: randomUUID(), startSeq: observedSeqs[0], agentId: ag, name: "Helper", taskLabel: "Check",
        status: "completed", startedOffsetMs: 0, durationMs: 1, steps: 0, resultCode: "verified",
      }, report),
      true,
    );
  } finally {
    closeWorkspaceRunPermit(permit);
    lease.release();
  }
});

test("M4 ALS isolation, M6 independent sidecar persistence, M9 canary isolation, and M1 RPC capability gating", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hara-subtask-iso-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const stateHome = join(root, "state");
  const projectDir = join(root, "project");
  mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  mkdirSync(projectDir, { recursive: true, mode: 0o700 });

  // M4: child workspace_read/write inside agent_contact span cannot leak into parent WorkspaceChatWorkCollector
  const parentChatWork = new WorkspaceChatWorkCollector(captureWorkspaceProjectIdentity(projectDir));
  const span = parentChatWork.span("agent_contact");
  await span.run(async () => {
    observeWorkRead(() => ({
      ref: { root: randomUUID(), rel: "child-secret.txt" },
      grantRevision: 1, leafDevice: "1", leafInode: "2", modifiedNs: "3", changedNs: "4",
    }));
    observeWorkWrite(join(projectDir, "child-out.txt"), null);
  });
  span.end(2);
  const parentCaptured = parentChatWork.finish();
  assert.equal(parentCaptured.tools.length, 0);
  assert.equal(parentCaptured.changeSet, undefined);

  // M6 & M9: independent sidecar persists subtasks without touching conversation-work-<session>.json or leaking canary
  const catalog = new LocalWorkspaceCatalog(stateHome);
  const row = catalog.create("Subtask Sidecar", 1);
  const storage = new WorkspaceResourceStorage(stateHome, row.scope);
  storage.initialize();
  const agentId = `ag_${randomUUID()}`;
  const sessionId = agentId.slice(3);
  const runId = randomUUID();
  const attemptId = randomUUID();
  const canary = "CANARY_SUBTASK_LABEL_9911";

  const recorder = new RuntimeStageRecorder(
    { workspaceId: row.scope.workspaceId, resourceGeneration: randomUUID(), agentId, sessionId, runId, attemptId, historyStart: 0 },
    { id: "pi", version: null, loginSource: "unknown", model: null, effort: null },
  );
  const { startSeq, end } = recorder.beginToolCall({ call: 1, toolName: "agent_contact", source: "host" });
  const subCollector = new WorkSubtaskCollector();
  subCollector.recordRetainedReceipt(startSeq, randomUUID(), `ag_${randomUUID()}`, "Design Helper", canary, 10);
  end("completed");
  recorder.finish("completed");

  const stageReport = parseRuntimeStageReport(recorder.snapshot());
  const history = [
    { role: "user", content: "Ask helper to review." },
    { role: "assistant", text: "Delegated and verified.", toolUses: [] },
  ];
  const reply = workspaceFileLinkMessageRef(history, 1);
  const finished = subCollector.finish();
  const sidecar = new WorkspaceChatWorkSubtaskStore(storage, agentId, sessionId);
  sidecar.save({ attemptId, runId, agentEpoch: 1, reply, subtasks: finished.subtasks }, history);

  // Verify M6: sidecar file exists while main conversation-work-<session>.json was never touched
  const saved = sidecar.read(attemptId, history);
  assert.equal(saved?.subtasks.length, 1);
  assert.equal(saved.subtasks[0].taskLabel, canary);
  assert.equal(isConversationWorkV1({ version: 1, attemptId, tools: [], subtasks: saved.subtasks }), true);
  assert.equal(existsSync(join(stateHome, "workspaces", row.scope.workspaceId, `conversation-work-${sessionId}.json`)), false);

  // Verify M9: canary NEVER appears in stageReport export or NeutralMsg history
  assert.equal(JSON.stringify(stageReport).includes(canary), false);
  assert.equal(JSON.stringify(history).includes(canary), false);

  // M1: Workspace RPC capability gating (legacy client vs capable client)
  let handle, legacySocket, modernSocket;
  t.after(async () => {
    legacySocket?.terminate();
    modernSocket?.terminate();
    await handle?.close();
  });
  const workspaceRoot = join(root, "ws-serve");
  mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });
  handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0 }, {
    root: workspaceRoot, mode: "workspace", version: "fixture",
    credentialVault: new MemoryCredentialVault(),
  });

  legacySocket = new WebSocket(`ws://127.0.0.1:${handle.port}`);
  await once(legacySocket, "open", { signal: AbortSignal.timeout(5000) });
  const legacyRpc = createJsonRpcRequester(legacySocket, { idleMs: 5000, maxMs: 10000 });
  const legacyInit = await legacyRpc("initialize", {
    token: handle.token,
    clientCapabilities: [WORKSPACE_LIVE_TRACE_CAPABILITY, WORKSPACE_CHAT_WORK_CAPABILITY],
  });
  assert.equal(legacyInit.capabilities.includes(WORKSPACE_LIVE_SUBTASKS_CAPABILITY), false);
  assert.equal(legacyInit.capabilities.includes(WORKSPACE_CHAT_WORK_SUBTASKS_CAPABILITY), false);

  modernSocket = new WebSocket(`ws://127.0.0.1:${handle.port}`);
  await once(modernSocket, "open", { signal: AbortSignal.timeout(5000) });
  const modernRpc = createJsonRpcRequester(modernSocket, { idleMs: 5000, maxMs: 10000 });
  const modernInit = await modernRpc("initialize", {
    token: handle.token,
    clientCapabilities: [
      WORKSPACE_LIVE_TRACE_CAPABILITY,
      WORKSPACE_LIVE_SUBTASKS_CAPABILITY,
      WORKSPACE_CHAT_WORK_CAPABILITY,
      WORKSPACE_CHAT_WORK_SUBTASKS_CAPABILITY,
    ],
  });
  assert.equal(modernInit.capabilities.includes(WORKSPACE_LIVE_SUBTASKS_CAPABILITY), true);
  assert.equal(modernInit.capabilities.includes(WORKSPACE_CHAT_WORK_SUBTASKS_CAPABILITY), true);
});

test("H2 / H3 / H4' end-to-end Host delegation: live-trace subtasks (cancellable:false + legacy live stripping), canary isolation, modern vs legacy card stripping, and clear() removes sidecar", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hara-subtask-e2e-")));
  const liveFrames = [];
  const capturedConsole = [];
  const origConsole = {
    log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug,
  };
  const capture = (...args) => {
    capturedConsole.push(args.map(a => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  console.error = capture;
  console.debug = capture;

  const host = new LocalWorkspaceHost(root, {
    mode: "workspace",
    credentialVault: new MemoryCredentialVault(),
    providerFactory: (conn, binding, ctx) => createWorkspaceSyntheticProvider(conn, binding, ctx),
    onLiveTrace: (cid, trace) => {
      liveFrames.push({ cid, trace });
      return true;
    },
  });
  t.after(async () => {
    Object.assign(console, origConsole);
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });

  const canaryName = "Canary Helper 7731";
  const modern = "client-modern";
  const legacy = "client-legacy";
  const ws = host.createWorkspace("Subtask E2E", host.list().revision);
  const workspaceId = ws.workspaceId;
  const resourceGeneration = ws.resourceGeneration;
  const ctx = host.context(workspaceId);
  const agents = ctx.resources.agents;
  const main = agents.list().agents.find(a => a.kind === "main");
  const mainId = main.agentId;
  agents.setPermissionTier(mainId, "controlled", main.configRevision, main.agentEpoch);
  const colleague = agents.create({ username: "helper", profile: { displayName: canaryName }, runtimeId: "pi" }, agents.list().revision);
  agents.setPermissionTier(colleague.agentId, "controlled", colleague.configRevision, colleague.agentEpoch);
  await host.configureConnection(workspaceId, SYNTHETIC_CONNECTION, 0);

  // Configure modern client (with live-trace + chat-work subtask capabilities)
  // and legacy client (with live-trace + chat-work, WITHOUT subtask capabilities)
  host.select(modern, workspaceId, host.list().revision, true);
  host.selectAgent(modern, workspaceId, mainId);
  host.setLiveTraceCapability(modern, true);
  host.setLiveSubtasksCapability(modern, true);
  host.setChatWorkCapability(modern, true, false, false, true);

  host.select(legacy, workspaceId, host.list().revision, true);
  host.selectAgent(legacy, workspaceId, mainId);
  host.setLiveTraceCapability(legacy, true);
  host.setChatWorkCapability(legacy, true, false, false, false);

  // Run 1: modern client initiates delegation
  const accepted = await host.start(
    modern, workspaceId, mainId,
    "请委派同事整理这份方案摘要",
    randomUUID(), false, undefined, undefined,
    { source: "ui", channel: "rpc", clientId: modern },
  );
  await host.wait(accepted.runId);

  const convStore = new WorkspaceConversationStore(ctx.storage, mainId);
  const conv = convStore.read();
  const scope = {
    workspaceId, resourceGeneration, agentId: mainId, sessionId: conv.sessionId,
    runId: accepted.runId, attemptId: conv.attempt.attemptId, historyIndex: conv.history.length - 1,
  };

  // H3: live-trace subtask frames for modern client contain the real canary and never advertise cancellable:true
  const modernLiveWithSubtasks = liveFrames.filter(f => f.cid === modern && f.trace.subtasks?.length);
  assert.ok(modernLiveWithSubtasks.length > 0, "modern client receives live-trace frames with subtasks");
  assert.equal(
    modernLiveWithSubtasks.some(f => f.trace.subtasks.some(item => item.name === canaryName)),
    true,
    "canary colleague display name must appear in live-trace subtasks",
  );
  for (const frame of modernLiveWithSubtasks) {
    for (const item of frame.trace.subtasks) {
      assert.notEqual(item.cancellable, true, "Slice 1 must not advertise cancellable:true");
    }
  }

  // H4: Modern client receives subtasks card containing the unsanitized-passable canary;
  // legacy client reading the SAME attempt receives null (subtask-only turn stripped).
  const modernCard = host.conversationWork(modern, scope, false);
  assert.ok(modernCard?.subtasks?.length >= 1, "modern client receives subtasks card");
  assert.equal(modernCard.subtasks[0].agentId, colleague.agentId);
  assert.equal(modernCard.subtasks[0].name, canaryName);
  assert.equal(modernCard.subtasks[0].status, "completed");
  assert.equal(modernCard.subtasks[0].resultCode, "verified");
  assert.equal(modernCard.subtasks[0].cancellable, undefined);

  const legacyCard = host.conversationWork(legacy, scope, false);
  assert.equal(legacyCard, null, "legacy client must receive null for subtask-only turn");

  // H4' canary isolation: canary is confirmed visible on the card above, and must NOT leak into
  // runtimeStages export, diagnostic archive, messageTimings, or captured console output.
  const snap = host.snapshot(workspaceId, mainId);
  const stagesJson = JSON.stringify(snap.conversation.runtimeStages);
  const exportedDiag = host.exportRuntimeDiagnostic(workspaceId, mainId, conv.sessionId, accepted.runId, conv.attempt.attemptId);
  const archivedDiag = await host.conversationDiagnostic(modern, {
    workspaceId, resourceGeneration, agentId: mainId, sessionId: conv.sessionId,
    channelId: null, runId: accepted.runId, attemptId: conv.attempt.attemptId,
  });
  const timingsJson = JSON.stringify(snap.conversation.messageTimings);
  const consoleJoined = capturedConsole.join("\n");

  assert.ok(exportedDiag?.path && existsSync(exportedDiag.path), "runtime diagnostic export file must exist");
  const exportedDiagContent = readFileSync(exportedDiag.path, "utf8");
  assert.equal(stagesJson.includes(canaryName), false, "canary must not leak into runtimeStages snapshot");
  assert.equal(exportedDiagContent.includes(canaryName), false, "canary must not leak into runtime diagnostic export file");
  assert.equal(JSON.stringify(archivedDiag ?? "").includes(canaryName), false, "canary must not leak into conversation diagnostic archive");
  assert.equal(timingsJson.includes(canaryName), false, "canary must not leak into messageTimings");
  assert.equal(consoleJoined.includes(canaryName), false, "canary must not leak into console output");

  // Run 2 (H4'): client with workspace.live-trace.v1 + workspace.chat-work.subtasks.v1
  // (so subtasks collector runs) but WITHOUT workspace.live-trace.subtasks.v1 initiates delegation;
  // every live-trace frame it receives must omit both subtasks and moreSubtasks.
  const archiveOnly = "client-archive-only";
  host.select(archiveOnly, workspaceId, host.list().revision, true);
  host.selectAgent(archiveOnly, workspaceId, mainId);
  host.setLiveTraceCapability(archiveOnly, true);
  host.setChatWorkCapability(archiveOnly, true, false, false, true);

  const archiveOnlyAccepted = await host.start(
    archiveOnly, workspaceId, mainId,
    "请再次委派同事核对结论",
    randomUUID(), false, undefined, undefined,
    { source: "ui", channel: "rpc", clientId: archiveOnly },
  );
  await host.wait(archiveOnlyAccepted.runId);

  const archiveOnlyLiveFrames = liveFrames.filter(f => f.cid === archiveOnly);
  assert.ok(archiveOnlyLiveFrames.length > 0, "archive-only client receives live-trace frames during its delegation");
  for (const frame of archiveOnlyLiveFrames) {
    assert.equal("subtasks" in frame.trace, false, "live-trace frame without workspace.live-trace.subtasks.v1 must not include subtasks key");
    assert.equal("moreSubtasks" in frame.trace, false, "live-trace frame without workspace.live-trace.subtasks.v1 must not include moreSubtasks key");
  }
  const conv2 = convStore.read();
  const scope2 = {
    workspaceId, resourceGeneration, agentId: mainId, sessionId: conv2.sessionId,
    runId: archiveOnlyAccepted.runId, attemptId: conv2.attempt.attemptId, historyIndex: conv2.history.length - 1,
  };
  const archiveOnlyCard = host.conversationWork(archiveOnly, scope2, false);
  assert.ok(archiveOnlyCard?.subtasks?.length >= 1, "archive-only client still receives archived subtasks card");
  assert.equal(host.conversationWork(legacy, scope2, false), null, "legacy client still receives null for Run 2");

  // H2: clearing conversation removes the subtask sidecar so re-reading returns null
  convStore.save(conv2.revision, { ...conv2, history: [] });
  assert.equal(host.conversationWork(modern, scope, false), null);
  const sidecarAfterClear = new WorkspaceChatWorkSubtaskStore(ctx.storage, mainId, conv2.sessionId).read(scope.attemptId, conv2.history);
  assert.equal(sidecarAfterClear, undefined, "sidecar removed on conversation clear");
});
