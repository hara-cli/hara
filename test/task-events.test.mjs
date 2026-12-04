import { test } from "node:test";
import assert from "node:assert/strict";
import { applyTaskCheckpoint, createTaskExecution, finishTaskExecution } from "../dist/session/task.js";
import { taskLifecycleEvent, TASK_LIFECYCLE_EVENT_VERSION } from "../dist/serve/task-events.js";
import { runtimeFailureMessage } from "../dist/agent-runtime/failure-diagnostics.js";

function progressFixture(overrides = {}) {
  return {
    state: "warning",
    toolCalls: 11,
    unattendedRounds: 5,
    evidenceStaleRounds: 2,
    noProgressRounds: 5,
    checkpointStaleRounds: 5,
    checkpointAdvanced: false,
    similarity: 0.91,
    repeatedTool: "bash",
    repeatedCount: 2,
    tokens: { input: 120000, output: 40000, total: 160000 },
    todo: { done: 1, total: 4, unchangedRounds: 5, advanced: false },
    rounds: 5,
    maxRounds: 64,
    cumulativeTaskRounds: 17,
    taskRoundLimit: 100,
    ...overrides,
  };
}

test("task lifecycle event separates durable running status from a temporary approval wait", () => {
  const task = createTaskExecution("ship the verified fix", "turn-1", "2026-07-19T12:00:00.000Z");
  const event = taskLifecycleEvent(
    "session-1",
    task,
    [
      { text: "Inspect", status: "done" },
      { text: "Publish", activeForm: "Publishing release", status: "in_progress", owner: "release" },
    ],
    {
      state: "waiting",
      phase: "approval",
      detail: " Waiting   for release approval ",
      approval: { id: "approval-1", question: "Allow publish?" },
    },
    { streamId: "serve-1", sequence: 7 },
    "2026-07-19T12:01:00.000Z",
  );

  assert.equal(event.version, TASK_LIFECYCLE_EVENT_VERSION);
  assert.equal(event.streamId, "serve-1");
  assert.equal(event.sequence, 7);
  assert.equal(event.state, "waiting");
  assert.equal(event.taskStatus, "running");
  assert.equal(event.phase, "approval");
  assert.deepEqual(event.checkpoint, {
    done: 1,
    total: 2,
    current: "Publishing release",
    owner: "release",
  });
  assert.deepEqual(event.approval, { id: "approval-1", question: "Allow publish?" });
  assert.equal(event.detail, "Waiting for release approval");
});

test("task lifecycle event defaults its runtime state to the durable task status", () => {
  const task = {
    ...createTaskExecution("answer the question", "turn-2", "2026-07-19T12:00:00.000Z"),
    status: "completed",
    lastOutcome: "completed",
    endedAt: "2026-07-19T12:01:00.000Z",
  };
  const event = taskLifecycleEvent(
    "session-2",
    task,
    [],
    { phase: "finished" },
    { streamId: "serve-1", sequence: 8 },
    "2026-07-19T12:01:00.000Z",
  );
  assert.equal(event.state, "completed");
  assert.equal(event.taskStatus, "completed");
  assert.equal(event.lastOutcome, "completed");
  assert.deepEqual(event.checkpoint, { done: 0, total: 0 });
});

test("task lifecycle event carries credential-free engine progress without parsing terminal prose", () => {
  const task = createTaskExecution("finish bounded work", "turn-progress", "2026-09-08T01:00:00.000Z");
  const progress = progressFixture();
  const event = taskLifecycleEvent(
    "session-progress",
    task,
    [],
    { state: "running", phase: "tool", progress },
    { streamId: "serve-progress", sequence: 1 },
    "2026-09-08T01:01:00.000Z",
  );
  assert.deepEqual(event.progress, progress);
  progress.todo.done = 99;
  assert.equal(event.progress.todo.done, 1, "the event owns a defensive progress snapshot");
});

test("restored lifecycle snapshots fall back to the task's persisted progress receipt", () => {
  const progress = progressFixture({ state: "stopped", trigger: "repeated_tool_call", repeatedCount: 4 });
  const task = {
    ...createTaskExecution("resume with a different strategy", "turn-restored-progress", "2026-09-08T01:00:00.000Z"),
    status: "paused",
    lastOutcome: "halted",
    progress,
  };
  const event = taskLifecycleEvent(
    "session-restored-progress",
    task,
    [],
    { phase: "restored" },
    { streamId: "serve-progress", sequence: 2 },
    "2026-09-08T01:02:00.000Z",
  );
  assert.deepEqual(event.progress, progress);
  progress.tokens.total = 999999;
  assert.equal(event.progress.tokens.total, 160000, "restored projections also own a defensive snapshot");
});

test("task lifecycle event projects the same persisted blocker, facts, capabilities, and artifacts used on resume", () => {
  const task = createTaskExecution("publish verified output", "turn-state", "2026-08-05T00:00:00.000Z");
  const applied = applyTaskCheckpoint(task, {
    current_step: "publish manifest",
    blocked_step: "publish manifest",
    block_reason: "approval is pending",
    next_step: "approve and retry once",
    artifacts: ["dist/manifest.json"],
    facts: [{ key: "assets_verified", value: 16, evidence: "all digests matched" }],
    capabilities: [{ name: "upload", state: "blocked", detail: "waiting for approval" }],
  }, "2026-08-05T00:01:00.000Z");
  assert.equal(applied.ok, true);
  const event = taskLifecycleEvent(
    "session-state",
    applied.task,
    [],
    { state: "waiting", phase: "approval" },
    { streamId: "serve-1", sequence: 81 },
    "2026-08-05T00:02:00.000Z",
  );
  assert.deepEqual(event.checkpoint, {
    done: 0,
    total: 0,
    current: "publish manifest",
    blockedStep: "publish manifest",
    blockReason: "approval is pending",
    nextStep: "approve and retry once",
    artifacts: ["dist/manifest.json"],
    facts: { assets_verified: 16 },
    capabilities: { upload: { state: "blocked", detail: "waiting for approval" } },
  });
});

test("task lifecycle events omit negotiated Runtime admission reasons from saved blockers", () => {
  for (const [runtime, kind, admissionReason] of [
    ["gemini", "runtime_permission_denied", "prompt_reference_refused"],
    ["claude", "runtime_failed", "instruction_import_unverified"],
  ]) {
    const diagnostic = { runtime, kind, version: null, loginSource: "unknown", homeMatchesAccount: null, elapsedMs: 0 };
    const blockReason = "[openai error] " + runtimeFailureMessage({ ...diagnostic, admissionReason });
    const task = finishTaskExecution(createTaskExecution("Inspect the fixture", "turn-runtime-blocked"), {
      status: "error", error: blockReason,
    });
    const event = taskLifecycleEvent("session-runtime-blocked", task, [], { phase: "finished" }, { streamId: "serve-1", sequence: 1 });
    assert.equal(event.checkpoint.blockReason, "[openai error] " + runtimeFailureMessage(diagnostic));
    assert.equal(task.checkpoint.blockReason, blockReason);
  }
});

test("task lifecycle event exposes an awaiting-user completion receipt without claiming completion", () => {
  const task = createTaskExecution("publish after approval", "turn-await", "2026-08-14T00:00:00.000Z");
  const applied = applyTaskCheckpoint(task, {
    completion: {
      state: "awaiting_user",
      evidence: ["the signed candidate passed local verification"],
      dependency: {
        kind: "material_choice",
        detail: "release-owner approval",
        evidence: ["publishing changes the public release channel and no approval choice was supplied"],
        options: ["Release now", "Keep as a draft"],
        manual_action: {
          command: "hara release approve -w production",
          verify_command: "hara release status -w production",
          resume_phrase: "I approved the production release",
          hints: [{ term: "-w", detail: "Targets the named workspace." }],
        },
      },
    },
  }, "2026-08-14T00:01:00.000Z");
  assert.equal(applied.ok, true);
  const event = taskLifecycleEvent(
    "session-await",
    { ...applied.task, status: "paused" },
    [],
    { phase: "finished" },
    { streamId: "serve-1", sequence: 82 },
    "2026-08-14T00:02:00.000Z",
  );
  assert.equal(event.state, "paused");
  assert.deepEqual(event.checkpoint.completion, {
    state: "awaiting_user",
    evidence: ["the signed candidate passed local verification"],
    waitingFor: "release-owner approval",
    dependency: {
      kind: "material_choice",
      detail: "release-owner approval",
      evidence: ["publishing changes the public release channel and no approval choice was supplied"],
      options: ["Release now", "Keep as a draft"],
      manualAction: {
        command: "hara release approve -w production",
        verifyCommand: "hara release status -w production",
        resumePhrase: "I approved the production release",
        hints: [{ term: "-w", detail: "Targets the named workspace." }],
      },
    },
  });
});

test("a late runtime phase cannot resurrect a terminal task as running", () => {
  const task = {
    ...createTaskExecution("finished work", "turn-3", "2026-07-19T12:00:00.000Z"),
    status: "blocked",
    lastOutcome: "error",
    endedAt: "2026-07-19T12:01:00.000Z",
  };
  const event = taskLifecycleEvent(
    "session-3",
    task,
    [],
    { state: "running", phase: "thinking" },
    { streamId: "serve-1", sequence: 9 },
    "2026-07-19T12:02:00.000Z",
  );
  assert.equal(event.state, "blocked");
  assert.equal(event.taskStatus, "blocked");
});

test("task lifecycle cursors fail closed when ordering metadata is invalid", () => {
  const task = createTaskExecution("ordered work", "turn-4", "2026-07-19T12:00:00.000Z");
  assert.throws(
    () => taskLifecycleEvent(
      "session-4",
      task,
      [],
      { phase: "starting" },
      { streamId: " ", sequence: 1 },
    ),
    /streamId/,
  );
  assert.throws(
    () => taskLifecycleEvent(
      "session-4",
      task,
      [],
      { phase: "starting" },
      { streamId: "serve-1", sequence: 0 },
    ),
    /sequence/,
  );
});
