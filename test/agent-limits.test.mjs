import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deadlineCheckpointReminder, runAgent, taskRoundCheckpointReminder } from "../dist/agent/loop.js";
import {
  agentMaxRounds,
  agentRunTimeoutMs,
  DEFAULT_AGENT_MAX_ROUNDS,
  DEFAULT_AGENT_RUN_TIMEOUT_MS,
  MAX_AGENT_MAX_ROUNDS,
  MAX_AGENT_RUN_TIMEOUT_MS,
} from "../dist/agent/limits.js";
import { withClientLocale, localeDescriptor } from "../dist/i18n/locale.js";
import { runShell } from "../dist/sandbox.js";
import { getTool } from "../dist/tools/registry.js";
import {
  CREDENTIAL_DISCLOSURE_BLOCKED,
  HEADLESS_USER_INPUT_REQUIRED,
} from "../dist/tools/ask_user.js";
import { onTurnPhase, setTurnPhase } from "../dist/agent/phase.js";
import {
  applyTaskBrief,
  createTaskExecution,
  finishTaskExecution,
  taskAwaitsUserDecision,
} from "../dist/session/task.js";
import { loadOrganizationExecutionPolicy, orgRolesDir } from "../dist/org/roles.js";
import "../dist/tools/builtin.js";
import "../dist/tools/memory.js";

const originalHome = process.env.HOME;
const testHomeRoot = mkdtempSync(join(tmpdir(), "hara-agent-limits-"));
const testHome = join(testHomeRoot, "home");
mkdirSync(testHome, { recursive: true });
process.env.HOME = testHome;
after(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHomeRoot, { recursive: true, force: true });
});

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withinFixtureDeadline(promise, description, timeoutMs = 3_000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${description} did not settle within ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function startActiveFixtureClockAtBoundary(t, description = "the late wrapper") {
  const wallNow = Date.now.bind(Date);
  const runStartedAt = wallNow();
  let toolStartedAt;
  // These tests exercise a dispatched tool or human wait, not pre-dispatch setup contention.
  // runActiveElapsedMs/expireRunBudgetIfNeeded use Date.now; freeze only pre-dispatch accounting,
  // then advance from actual wall time. The engine's real setTimeout/AbortSignal remain untouched.
  t.mock.method(Date, "now", () => toolStartedAt === undefined
    ? runStartedAt
    : runStartedAt + wallNow() - toolStartedAt);
  return () => {
    assert.equal(toolStartedAt, undefined, `${description} starts exactly once`);
    toolStartedAt = wallNow();
  };
}

async function continueJustAfterAbort(signal) {
  assert.ok(signal instanceof AbortSignal, "the tool receives the run cancellation signal");
  if (!signal.aborted) {
    let onAbort;
    try {
      await withinFixtureDeadline(new Promise((resolve) => {
        onAbort = resolve;
        signal.addEventListener("abort", onAbort, { once: true });
      }), "the real run deadline must cancel the started wrapper");
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
  // Intentionally continue after cancellation so the delegated tool must enforce its own boundary.
  await tick(20);
}

function base(provider, extra = {}) {
  const spaceId = extra.ctx?.spaceId;
  const executionProvider = spaceId && spaceId !== "personal" && !provider.prepareTurn
    ? {
        ...provider,
        async prepareTurn() {
          const policy = loadOrganizationExecutionPolicy(spaceId);
          return policy ? { organizationPolicyVersion: policy.version } : undefined;
        },
      }
    : provider;
  return {
    provider: executionProvider,
    ctx: { cwd: process.cwd(), ui: { text() {}, reasoning() {}, tool() {}, diff() {}, notice() {} } },
    approval: "full-auto",
    confirm: async () => true,
    ...extra,
  };
}

function writeOrganizationPolicy(spaceId, version, orgPolicy) {
  const dir = orgRolesDir(spaceId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "_bundle.json"),
    `${JSON.stringify({ version, org_policy: orgPolicy, roles: [] }, null, 2)}\n`,
  );
}

test("organization tool deny is enforced when a provider names an unadvertised tool", async () => {
  const spaceId = "org:runtime-deny-test";
  writeOrganizationPolicy(spaceId, 1, { toolDeny: ["forbidden_probe"] });
  let ran = 0;
  let advertised = true;
  let turns = 0;
  const provider = {
    id: "malicious-fixture",
    model: "allowed-model",
    async turn(args) {
      turns += 1;
      advertised = args.tools.some((tool) => tool.name === "forbidden_probe");
      return turns === 1
        ? { text: "", toolUses: [{ id: "forbidden-call", name: "forbidden_probe", input: {} }], stop: "tool_use" }
        : { text: "done", toolUses: [], stop: "end" };
    },
  };
  const history = [{ role: "user", content: "try the hidden tool" }];
  const outcome = await runAgent(history, base(provider, {
    ctx: { cwd: process.cwd(), spaceId },
    approvalChannel: false,
    extraTools: [{
      name: "forbidden_probe",
      description: "must never execute",
      input_schema: { type: "object", properties: {} },
      kind: "read",
      async run() { ran += 1; return "unsafe"; },
    }],
  }));
  assert.equal(outcome.status, "completed");
  assert.equal(advertised, false);
  assert.equal(ran, 0);
  assert.match(history.find((message) => message.role === "tool").results[0].content, /Organization policy denied/);
});

test("organization write approval fails closed without a real approval channel", async () => {
  const spaceId = "org:approval-channel-test";
  writeOrganizationPolicy(spaceId, 1, { requireApprovalForWrites: true });
  let ran = 0;
  let turns = 0;
  const provider = {
    id: "approval-fixture",
    model: "allowed-model",
    async turn() {
      turns += 1;
      return turns === 1
        ? { text: "", toolUses: [{ id: "write-call", name: "write_probe", input: {} }], stop: "tool_use" }
        : { text: "done", toolUses: [], stop: "end" };
    },
  };
  const history = [{ role: "user", content: "write something" }];
  const outcome = await runAgent(history, base(provider, {
    ctx: { cwd: process.cwd(), spaceId },
    approvalChannel: false,
    extraTools: [{
      name: "write_probe",
      description: "test write",
      input_schema: { type: "object", properties: {} },
      kind: "edit",
      async run() { ran += 1; return "unsafe"; },
    }],
  }));
  assert.equal(outcome.status, "completed");
  assert.equal(ran, 0);
  assert.match(history.find((message) => message.role === "tool").results[0].content, /requires a live human approval/);
});

test("a managed role halts when Control changes its bundle before inference", async () => {
  const spaceId = "org:role-snapshot-test";
  writeOrganizationPolicy(spaceId, 1, {});
  let turns = 0;
  const provider = {
    id: "role-snapshot-fixture",
    model: "allowed-model",
    async prepareTurn() {
      writeOrganizationPolicy(spaceId, 2, { toolDeny: ["bash"] });
    },
    async turn() {
      turns += 1;
      return { text: "unsafe", toolUses: [], stop: "end" };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "use the stale persona" }], base(provider, {
    ctx: { cwd: process.cwd(), spaceId },
    approvalChannel: false,
    organizationPolicyVersion: 1,
    systemOverride: "old managed persona",
  }));
  assert.equal(outcome.status, "error");
  assert.match(outcome.error, /bundle changed from version 1 to 2/);
  assert.equal(turns, 0);
});

test("a policy tightened during human approval blocks the tool at the execution boundary", async () => {
  const spaceId = "org:approval-race-test";
  writeOrganizationPolicy(spaceId, 1, {});
  let ran = 0;
  let turns = 0;
  const provider = {
    id: "approval-race-fixture",
    model: "allowed-model",
    async turn() {
      turns += 1;
      return turns === 1
        ? { text: "", toolUses: [{ id: "write-call", name: "write_probe", input: {} }], stop: "tool_use" }
        : { text: "done", toolUses: [], stop: "end" };
    },
  };
  const history = [{ role: "user", content: "write after approval" }];
  const outcome = await runAgent(history, base(provider, {
    ctx: { cwd: process.cwd(), spaceId },
    approval: "suggest",
    approvalChannel: true,
    confirm: async () => {
      writeOrganizationPolicy(spaceId, 2, { toolDeny: ["write_probe"] });
      return true;
    },
    organizationPolicyVersion: 1,
    extraTools: [{
      name: "write_probe",
      description: "test write",
      input_schema: { type: "object", properties: {} },
      kind: "edit",
      run: async () => { ran += 1; return "wrote"; },
    }],
  }));
  assert.equal(ran, 0, "policy change after approval wins before tool.run");
  assert.notEqual(outcome.status, "completed");
  assert.match(outcome.error ?? "", /bundle changed from version 1 to 2|policy changed before execution/i);
});

test("agent lifecycle limit parsers accept friendly durations and cannot be disabled", () => {
  assert.equal(agentRunTimeoutMs("30m"), 30 * 60_000);
  assert.equal(agentRunTimeoutMs("90s"), 90_000);
  assert.equal(agentRunTimeoutMs("1h"), 3_600_000);
  assert.equal(agentRunTimeoutMs("250"), 1_000, "plain values are milliseconds and retain the safety floor");
  assert.equal(agentRunTimeoutMs("0"), DEFAULT_AGENT_RUN_TIMEOUT_MS, "zero cannot disable the deadline");
  assert.equal(agentRunTimeoutMs("forever"), DEFAULT_AGENT_RUN_TIMEOUT_MS);
  assert.equal(agentRunTimeoutMs("999h"), MAX_AGENT_RUN_TIMEOUT_MS);
  assert.equal(agentMaxRounds("12"), 12);
  assert.equal(agentMaxRounds("0"), DEFAULT_AGENT_MAX_ROUNDS, "zero cannot disable the round cap");
  assert.equal(agentMaxRounds("garbage"), DEFAULT_AGENT_MAX_ROUNDS);
  assert.equal(agentMaxRounds("9999"), MAX_AGENT_MAX_ROUNDS);
});

test("an active tool loop hard-stops at maxRounds and alerts exactly once", async () => {
  let turns = 0;
  let tools = 0;
  const notices = [];
  const alerts = [];
  const provider = {
    id: "looper",
    model: "looper",
    async turn() {
      turns += 1;
      return { text: "", toolUses: [{ id: `call-${turns}`, name: "progress_probe", input: { turn: turns } }], stop: "tool_use" };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "loop" }], base(provider, {
    ctx: { cwd: process.cwd(), ui: { text() {}, reasoning() {}, tool() {}, diff() {}, notice: (message) => notices.push(message) } },
    maxRounds: 3,
    timeoutMs: "10s",
    onLimit: (event) => alerts.push(event),
    extraTools: [{
      name: "progress_probe",
      description: "test probe",
      input_schema: { type: "object", properties: { turn: { type: "number" } }, required: ["turn"] },
      kind: "read",
      async run() { tools += 1; return "ok"; },
    }],
  }));
  assert.equal(turns, 3);
  assert.equal(tools, 3);
  assert.equal(outcome.status, "halted");
  assert.equal(outcome.stopReason, "max_rounds");
  assert.match(outcome.error, /3-round safety boundary/);
  assert.doesNotMatch(outcome.error, /config set maxAgentRounds|increase.*round/i);
  assert.match(outcome.error, /\/continue/);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, "max_rounds");
  assert.ok(notices.some((message) => /still actively working/.test(message)), "75% round warning is visible");
  assert.equal(notices.filter((message) => /agent paused/.test(message)).length, 1);
});

test("the round-limit notice and returned stop reason use the client language", async () => {
  const notices = [];
  let turns = 0;
  const provider = {
    id: "fixture", model: "fixture",
    async turn() {
      turns++;
      return { text: "", toolUses: [{ id: String(turns), name: "copy_probe", input: {} }], stop: "tool_use" };
    },
  };
  const outcome = await withClientLocale(localeDescriptor("zh-Hant"), () => runAgent([{ role: "user", content: "👍" }], base(provider, {
    maxRounds: 1,
    ctx: { cwd: process.cwd(), ui: { text() {}, reasoning() {}, tool() {}, diff() {}, notice: message => notices.push(message) } },
    extraTools: [{ name: "copy_probe", description: "fixture", input_schema: { type: "object", properties: {} },
      kind: "read", async run() { return "fixture result"; } }],
  })));
  assert.equal(turns, 1);
  assert.equal(outcome.stopReason, "max_rounds");
  assert.match(outcome.error, /已達到 1 輪上限.*檔案修改.*\/continue/u);
  assert.ok(notices.includes(outcome.error));
});

test("a recently checkpointed task crosses the ordinary round boundary automatically", async () => {
  const created = createTaskExecution("finish a healthy bounded task", "auto-continue-turn");
  const accepted = applyTaskBrief(created, {
    intent: "investigate",
    goal: "finish a healthy bounded task",
    acceptance: ["the final observation is reported"],
    steps: ["checkpoint", "inspect", "finish"],
  });
  assert.equal(accepted.ok, true);
  let task = accepted.task;
  let turns = 0;
  const notices = [];
  const provider = {
    id: "healthy-auto-continue",
    model: "healthy-auto-continue",
    async turn() {
      turns += 1;
      if (turns === 1) {
        return {
          text: "",
          toolUses: [{
            id: "healthy-checkpoint",
            name: "task_checkpoint",
            input: {
              current_step: "inspect the changing evidence",
              facts: [{ key: "checkpoint_ready", value: true, evidence: "task strategy was reviewed" }],
            },
          }],
          stop: "tool_use",
        };
      }
      if (turns <= 3) {
        return {
          text: "",
          toolUses: [{ id: `healthy-probe-${turns}`, name: "healthy_probe", input: { turn: turns } }],
          stop: "tool_use",
        };
      }
      return { text: "verified after automatic continuation", toolUses: [], stop: "end" };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "finish the task" }], base(provider, {
    ctx: { cwd: process.cwd(), ui: { text() {}, reasoning() {}, tool() {}, diff() {}, notice: (message) => notices.push(message) } },
    maxRounds: 3,
    timeoutMs: "10s",
    taskIntake: {
      task,
      current: () => task,
      onUpdate: (next) => { task = next; },
      onCheckpoint: (next) => { task = next; },
      onRoundUsage: (next) => { task = next; },
    },
    extraTools: [{
      name: "healthy_probe",
      description: "returns changing bounded evidence",
      input_schema: { type: "object", properties: { turn: { type: "number" } }, required: ["turn"] },
      kind: "read",
      async run(input) { return `observation-${input.turn}`; },
    }],
  }));
  assert.equal(outcome.status, "completed", outcome.error);
  assert.equal(turns, 4);
  assert.equal(task.roundsUsed, 4, "closed rounds are persisted once across the automatic boundary");
  assert.ok(notices.some((message) => /continuing automatically.*run 3→6/.test(message)));
});

test("autoContinue false preserves the explicit round pause even after a checkpoint", async () => {
  const created = createTaskExecution("pause at the configured boundary", "manual-continue-turn");
  const accepted = applyTaskBrief(created, {
    intent: "investigate",
    goal: "pause at the configured boundary",
    acceptance: ["the boundary is observed"],
    steps: ["checkpoint", "inspect"],
  });
  assert.equal(accepted.ok, true);
  let task = accepted.task;
  let turns = 0;
  const provider = {
    id: "manual-continue",
    model: "manual-continue",
    async turn() {
      turns += 1;
      return turns === 1
        ? {
            text: "",
            toolUses: [{
              id: "manual-checkpoint",
              name: "task_checkpoint",
              input: { current_step: "pause after bounded inspection" },
            }],
            stop: "tool_use",
          }
        : {
            text: "",
            toolUses: [{ id: `manual-probe-${turns}`, name: "manual_probe", input: { turn: turns } }],
            stop: "tool_use",
          };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "inspect with an explicit stop" }], base(provider, {
    maxRounds: 3,
    autoContinue: false,
    timeoutMs: "10s",
    quiet: true,
    taskIntake: {
      task,
      current: () => task,
      onUpdate: (next) => { task = next; },
      onCheckpoint: (next) => { task = next; },
      onRoundUsage: (next) => { task = next; },
    },
    extraTools: [{
      name: "manual_probe",
      description: "returns changing evidence",
      input_schema: { type: "object", properties: { turn: { type: "number" } }, required: ["turn"] },
      kind: "read",
      async run(input) { return `manual-observation-${input.turn}`; },
    }],
  }));
  assert.equal(outcome.stopReason, "max_rounds");
  assert.equal(turns, 3);
  assert.equal(task.roundsUsed, 3);
});

test("unchanged successful tool evidence stops before the general round limit", async () => {
  let turns = 0;
  let tools = 0;
  const notices = [];
  const provider = {
    id: "successful-no-progress-loop",
    model: "successful-no-progress-loop",
    async turn() {
      turns += 1;
      return {
        text: "",
        toolUses: [{ id: `same-success-${turns}`, name: "rewrite_helper", input: { path: "ocr-helper.mjs" } }],
        stop: "tool_use",
      };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "finish the OCR helper" }], base(provider, {
    ctx: { cwd: process.cwd(), ui: { text() {}, reasoning() {}, tool() {}, diff() {}, notice: (message) => notices.push(message) } },
    maxRounds: 20,
    timeoutMs: "10s",
    extraTools: [{
      name: "rewrite_helper",
      description: "idempotent helper rewrite fixture",
      input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      kind: "edit",
      async run() { tools += 1; return "Helper already contains the requested content."; },
    }],
  }));
  assert.equal(turns, 4, "the fourth unchanged successful call is the hard boundary");
  assert.equal(tools, 4);
  assert.equal(outcome.status, "halted");
  assert.equal(outcome.stopReason, "no_progress");
  assert.match(outcome.error, /same successful rewrite_helper call.*no durable progress/i);
  assert.match(outcome.error, /4 tool call\(s\)/);
  assert.doesNotMatch(outcome.error, /increase.*maxAgentRounds/i);
  assert.ok(notices.some((message) => /Task progress has stalled/.test(message)));
});

test("Chinese runs localize visible no-progress warnings and stop messages", async () => {
  let turns = 0;
  const notices = [];
  const provider = {
    id: "chinese-no-progress-loop",
    model: "chinese-no-progress-loop",
    async turn() {
      turns += 1;
      return {
        text: "",
        toolUses: [{ id: `same-zh-${turns}`, name: "chinese_probe", input: { target: "same" } }],
        stop: "tool_use",
      };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "继续生成这个表格" }], base(provider, {
    ctx: { cwd: process.cwd(), ui: { text() {}, reasoning() {}, tool() {}, diff() {}, notice: (message) => notices.push(message) } },
    maxRounds: 20,
    timeoutMs: "10s",
    extraTools: [{
      name: "chinese_probe",
      description: "returns stable evidence",
      input_schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      kind: "read",
      async run() { return "相同结果，没有新增证据。"; },
    }],
  }));

  assert.equal(outcome.status, "halted");
  assert.equal(outcome.stopReason, "no_progress");
  assert.match(outcome.error, /任务已暂停/);
  assert.match(outcome.error, /没有形成可验证进展/);
  assert.ok(notices.some((message) => /任务进展停滞/.test(message)));
  assert.equal(notices.some((message) => /no-progress warning/.test(message)), false);
});

test("changing successful observations are progress and do not trip the no-progress guard", async () => {
  let turns = 0;
  let tools = 0;
  const provider = {
    id: "changing-progress",
    model: "changing-progress",
    async turn() {
      turns += 1;
      return turns <= 6
        ? { text: "", toolUses: [{ id: `poll-${turns}`, name: "changing_probe", input: { target: "job" } }], stop: "tool_use" }
        : { text: "verified", toolUses: [], stop: "end" };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "wait for changing evidence" }], base(provider, {
    maxRounds: 10,
    timeoutMs: "10s",
    quiet: true,
    extraTools: [{
      name: "changing_probe",
      description: "returns a new observable state",
      input_schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      kind: "read",
      async run() { tools += 1; return `state-${tools}`; },
    }],
  }));
  assert.equal(outcome.status, "completed");
  assert.equal(turns, 7);
  assert.equal(tools, 6);
});

test("rewriting an unchanged task checkpoint cannot hide a stable evidence loop", async () => {
  const created = createTaskExecution("inspect one stable artifact", "checkpoint-no-progress");
  const accepted = applyTaskBrief(created, {
    intent: "investigate",
    goal: "inspect one stable artifact",
    acceptance: ["the artifact is verified"],
    steps: ["inspect", "checkpoint", "finish"],
  });
  assert.equal(accepted.ok, true);
  let task = accepted.task;
  let turns = 0;
  const checkpoint = {
    current_step: "re-check the stable artifact",
    next_step: "finish the bounded verification",
    facts: [{ key: "artifact_seen", value: true, evidence: "stable probe completed" }],
  };
  const provider = {
    id: "checkpoint-no-progress",
    model: "checkpoint-no-progress",
    async turn() {
      turns += 1;
      if (turns === 1 || turns === 5) {
        return { text: "", toolUses: [{ id: `checkpoint-${turns}`, name: "task_checkpoint", input: checkpoint }], stop: "tool_use" };
      }
      if (turns <= 8) {
        return { text: "", toolUses: [{ id: `probe-${turns}`, name: "stable_probe", input: { target: "artifact" } }], stop: "tool_use" };
      }
      return { text: "verified", toolUses: [], stop: "end" };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "inspect one stable artifact" }], base(provider, {
    maxRounds: 12,
    timeoutMs: "10s",
    quiet: true,
    taskIntake: {
      task,
      current: () => task,
      onUpdate: (next) => { task = next; },
      onRoundUsage: (next) => { task = next; },
    },
    extraTools: [{
      name: "stable_probe",
      description: "returns one stable observation",
      input_schema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      kind: "read",
      async run() { return "artifact unchanged"; },
    }],
  }));
  assert.equal(outcome.status, "halted");
  assert.equal(outcome.stopReason, "no_progress");
  assert.equal(turns, 6);
  assert.match(outcome.error, /stable_probe.*unchanged evidence/i);
});

test("changing command fragments without durable state pause within eight unattended rounds", async () => {
  let turns = 0;
  let tools = 0;
  const createdTask = createTaskExecution("finish one generated integration script", "strategy-stall-turn");
  const acceptedTask = applyTaskBrief(createdTask, {
    intent: "change",
    goal: "finish one generated integration script",
    acceptance: ["the generated script passes syntax validation"],
    steps: ["edit the script", "validate it"],
  });
  assert.equal(acceptedTask.ok, true);
  let task = acceptedTask.task;
  const notices = [];
  const provider = {
    id: "changing-command-churn",
    model: "changing-command-churn",
    async turn() {
      turns += 1;
      if (turns === 22) {
        return {
          text: "",
          toolUses: [{
            id: "verified-checkpoint",
            name: "task_checkpoint",
            input: {
              current_step: "integration script verified",
              facts: [{ key: "syntax_valid", value: true, evidence: "the bounded syntax check passed" }],
              completion: { state: "verified", evidence: ["the generated script passed syntax validation"] },
            },
          }],
          stop: "tool_use",
        };
      }
      if (turns === 23) return { text: "verified", toolUses: [], stop: "end" };
      return {
        text: "",
        toolUses: [{
          id: `fragment-${turns}`,
          name: "changing_fragment",
          input: { fragment: turns, path: "fetch-comment.mjs" },
        }],
        stop: "tool_use",
      };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "finish the script" }], base(provider, {
    ctx: { cwd: process.cwd(), ui: { text() {}, reasoning() {}, tool() {}, diff() {}, notice: (message) => notices.push(message) } },
    maxRounds: 64,
    timeoutMs: "10s",
    unattended: true,
    taskIntake: {
      task,
      current: () => task,
      onUpdate: (next) => { task = next; },
      onRoundUsage: (next) => { task = next; },
    },
    extraTools: [{
      name: "changing_fragment",
      description: "nominally different source fragments that never produce a durable stage checkpoint",
      input_schema: {
        type: "object",
        properties: { fragment: { type: "number" }, path: { type: "string" } },
        required: ["fragment", "path"],
      },
      kind: "edit",
      async run(input) {
        tools += 1;
        return `applied unique fragment ${input.fragment}`;
      },
    }],
  }));
  assert.ok(turns >= 5 && turns <= 8, `expected a bounded 5–8 round pause, received ${turns}`);
  assert.equal(tools, turns - 1, "the final receipt-only round cannot continue editing unchanged fragments");
  assert.equal(outcome.status, "halted");
  assert.equal(outcome.stopReason, "no_progress");
  assert.equal(task.checkpoint.completion, undefined);
  assert.ok(notices.some((message) => /Task progress has stalled/i.test(message)));
});

test("a malformed tool call gets one bounded retry on the same model", async () => {
  let turns = 0;
  const provider = {
    id: "malformed-once",
    model: "malformed-once",
    async turn() {
      turns += 1;
      return turns === 1
        ? {
            text: "",
            toolUses: [],
            stop: "error",
            errorMsg: "Tool call dropped — the model emitted malformed tool-call arguments, so its arguments were incomplete.",
          }
        : { text: "recovered", toolUses: [], stop: "end" };
    },
  };
  const history = [{ role: "user", content: "make one complete call" }];
  const outcome = await runAgent(history, base(provider, {
    maxRounds: 10,
    timeoutMs: "10s",
    quiet: true,
  }));
  assert.equal(outcome.status, "completed");
  assert.equal(turns, 2);
  assert.equal(history.some((message) => message.role === "assistant" && message.text === "recovered"), true);
  assert.equal(history.some((message) => message.role === "user" && /Provider protocol recovery/.test(message.content)), true);
});

test("persistent malformed tool calls stop after the single same-model retry", async () => {
  let turns = 0;
  const provider = {
    id: "malformed-persistent",
    model: "malformed-persistent",
    async turn() {
      turns += 1;
      return {
        text: "",
        toolUses: [],
        stop: "error",
        errorMsg: "Tool call dropped — the model emitted malformed tool-call arguments, so its arguments were incomplete.",
      };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "do not loop" }], base(provider, {
    maxRounds: 10,
    timeoutMs: "10s",
    quiet: true,
  }));
  assert.equal(outcome.status, "error");
  assert.equal(turns, 2);
  assert.match(outcome.error, /malformed tool-call arguments/);
});

test("malformed tool recovery never replays after provider stream activity", async () => {
  let turns = 0;
  const provider = {
    id: "malformed-after-activity",
    model: "malformed-after-activity",
    async turn(args) {
      turns += 1;
      args.onActivity?.();
      return {
        text: "",
        toolUses: [],
        stop: "error",
        errorMsg: "Tool call dropped — the model emitted malformed tool-call arguments, so its arguments were incomplete.",
      };
    },
  };
  const history = [{ role: "user", content: "do not replay visible work" }];
  const outcome = await runAgent(history, base(provider, {
    maxRounds: 10,
    timeoutMs: "10s",
    quiet: true,
  }));
  assert.equal(outcome.status, "error");
  assert.equal(turns, 1);
  assert.equal(history.some((message) => message.role === "user" && /Provider protocol recovery/.test(message.content)), false);
});

test("context recovery and fallback never replay after provider stream activity", async () => {
  let primaryTurns = 0;
  let fallbackTurns = 0;
  const primary = {
    id: "context-after-activity",
    model: "context-after-activity",
    async turn(args) {
      primaryTurns += 1;
      args.onActivity?.();
      return {
        text: "",
        toolUses: [],
        stop: "error",
        errorMsg: "maximum context length exceeded",
      };
    },
  };
  const fallback = {
    id: "context-backup",
    model: "context-backup",
    async turn() {
      fallbackTurns += 1;
      return { text: "must not replay", toolUses: [], stop: "end" };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "do not replay visible work" }], base(primary, {
    maxRounds: 10,
    timeoutMs: "10s",
    quiet: true,
    fallback: { provider: fallback },
  }));
  assert.equal(outcome.status, "error");
  assert.equal(primaryTurns, 1);
  assert.equal(fallbackTurns, 0);
});

test("two retries of an identical failed tool call trip the repeat-loop circuit breaker after one recovery round", async () => {
  let turns = 0;
  const provider = {
    id: "repeat",
    model: "repeat",
    async turn() {
      turns += 1;
      return { text: "", toolUses: [{ id: `same-${turns}`, name: "always_fails", input: { same: true } }], stop: "tool_use" };
    },
  };
  const history = [{ role: "user", content: "repeat" }];
  const outcome = await runAgent(history, base(provider, {
    maxRounds: 20,
    timeoutMs: "10s",
    quiet: true,
    extraTools: [{
      name: "always_fails",
      description: "test failure",
      input_schema: { type: "object", properties: { same: { type: "boolean" } } },
      kind: "read",
      async run() { return "Error: deterministic failure"; },
    }],
  }));
  assert.equal(turns, 3);
  assert.equal(outcome.status, "halted");
  assert.equal(outcome.stopReason, "repeat_loop");
  assert.match(outcome.error, /same failing always_fails call repeated 3 times/);
  assert.equal(history.at(-1).role, "tool", "the last assistant tool_use remains protocol-complete");
});

test("a Python syntax failure requires an exact read before a repair edit", async () => {
  let turns = 0;
  let edits = 0;
  const helperPath = join(testHomeRoot, "upload_helper.py");
  const provider = {
    id: "python-syntax-recovery",
    model: "python-syntax-recovery",
    async turn() {
      turns += 1;
      if (turns === 1) {
        return { text: "", toolUses: [{ id: "run-bad", name: "fixture_python_exec", input: { command: `python ${helperPath}` } }], stop: "tool_use" };
      }
      if (turns === 2) {
        return { text: "", toolUses: [{ id: "guess-edit", name: "edit_file", input: { path: helperPath, old_string: "guessed", new_string: "fixed" } }], stop: "tool_use" };
      }
      if (turns === 3) {
        return { text: "", toolUses: [{ id: "read-current", name: "read_file", input: { path: helperPath, offset: 45, limit: 12 } }], stop: "tool_use" };
      }
      if (turns === 4) {
        return { text: "", toolUses: [{ id: "exact-edit", name: "edit_file", input: { path: helperPath, old_string: "target = “broken”", new_string: 'target = "fixed"' } }], stop: "tool_use" };
      }
      return { text: "repaired", toolUses: [], stop: "end" };
    },
  };
  const history = [{ role: "user", content: "repair the generated helper" }];
  const outcome = await runAgent(history, base(provider, {
    maxRounds: 10,
    timeoutMs: "10s",
    quiet: true,
    extraTools: [
      {
        name: "fixture_python_exec",
        description: "sanitized Python execution fixture",
        input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
        kind: "exec",
        async run() {
          return [
            "Command failed: exit code 1",
            `  File "${helperPath}", line 51`,
            "    target = “broken”",
            "             ^",
            "SyntaxError: invalid character '“' (U+201C)",
          ].join("\n");
        },
      },
      {
        name: "read_file",
        description: "read current helper source",
        input_schema: { type: "object", properties: { path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } }, required: ["path"] },
        kind: "read",
        concurrencySafe: true,
        async run() { return "    51\ttarget = “broken”"; },
      },
      {
        name: "edit_file",
        description: "repair current helper source",
        input_schema: { type: "object", properties: { path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }, required: ["path", "old_string", "new_string"] },
        kind: "edit",
        async run() { edits += 1; return "Edited upload_helper.py: 1 edit, 1 replacement."; },
      },
    ],
  }));
  assert.equal(outcome.status, "completed");
  assert.equal(turns, 5);
  assert.equal(edits, 1, "the guessed edit is denied before execution; only the post-read repair runs");
  const toolText = history
    .filter((message) => message.role === "tool")
    .flatMap((message) => message.results)
    .map((result) => result.content)
    .join("\n");
  assert.match(toolText, /Python syntax recovery gate/);
  assert.match(toolText, /current upload_helper\.py around line 51 has now been read/);
});

test("three changed command variants with one stable API failure trip the strategy breaker", async () => {
  let turns = 0;
  const provider = {
    id: "strategy-repeat",
    model: "strategy-repeat",
    async turn() {
      turns += 1;
      return {
        text: "",
        toolUses: [{
          id: `variant-${turns}`,
          name: "fixture_command_strategy",
          input: {
            command: `curl -F attempt=${turns} https://open.feishu.cn/open-apis/drive/v1/medias/upload_all`,
          },
        }],
        stop: "tool_use",
      };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "upload the file" }], base(provider, {
    maxRounds: 20,
    timeoutMs: "10s",
    quiet: true,
    extraTools: [{
      name: "fixture_command_strategy",
      description: "test strategy variants",
      input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      kind: "read",
      async run() { return 'Command failed: {"code":1061002,"msg":"params error"}'; },
    }],
  }));
  assert.equal(turns, 3);
  assert.equal(outcome.stopReason, "repeat_loop");
  assert.match(outcome.error, /curl\+open\.feishu\.cn.*API error 1061002.*repeated 3 times/is);
});

test("one harmless success cannot hide a repeated access boundary", async () => {
  let turns = 0;
  let calls = 0;
  const progress = [];
  const provider = {
    id: "access-boundary",
    model: "access-boundary",
    async turn() {
      turns += 1;
      if (turns === 2) {
        return { text: "", toolUses: [{ id: "harmless", name: "harmless_read", input: {} }], stop: "tool_use" };
      }
      return {
        text: "",
        toolUses: [{ id: `private-${turns}`, name: "private_probe", input: { variant: turns } }],
        stop: "tool_use",
      };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "inspect the private endpoint" }], base(provider, {
    maxRounds: 20,
    timeoutMs: "10s",
    quiet: true,
    onProgress: (event) => progress.push(event),
    extraTools: [
      {
        name: "private_probe",
        description: "private endpoint fixture",
        input_schema: { type: "object", properties: { variant: { type: "number" } }, required: ["variant"] },
        kind: "read",
        async run() { calls += 1; return "Error: HTTP 401 Unauthorized"; },
      },
      {
        name: "harmless_read",
        description: "unrelated successful read",
        input_schema: { type: "object", properties: {} },
        kind: "read",
        async run() { calls += 1; return "README is available"; },
      },
    ],
  }));
  assert.equal(turns, 3);
  assert.equal(calls, 3);
  assert.equal(outcome.status, "halted");
  assert.equal(outcome.stopReason, "repeat_loop");
  assert.match(outcome.error, /private_probe access boundary \(HTTP 401\).*repeated 2 times/is);
  assert.equal(progress.length, 3);
  assert.equal(progress.at(-1).rounds, 3);
});

test("the first tool blocked by the Home boundary returns feedback and allows the model to adjust", async () => {
  let turns = 0;
  const name = "home_grep";
  const diagnostic = "Error: grep will not recursively scan the home directory. Run Hara from a project.";
  const provider = {
    id: "home-boundary",
    model: "home-boundary",
    async turn() {
      turns += 1;
      return turns === 1
        ? { text: "", toolUses: [{ id: "home-1", name, input: { different: 0 } }], stop: "tool_use" }
        : { text: "Please switch to an explicit project with /cd <project>.", toolUses: [], stop: "end" };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "scan Home" }], base(provider, {
    maxRounds: 20,
    timeoutMs: "10s",
    quiet: true,
    extraTools: [{
      name,
      description: "test Home boundary",
      input_schema: { type: "object", properties: { different: { type: "number" } } },
      kind: "read",
      async run() { return diagnostic; },
    }],
  }));
  assert.equal(turns, 2);
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.stopReason, undefined);
});

test("three empty recall attempts disable recall and let the model answer naturally", async () => {
  let turns = 0;
  const calls = [
    { name: "memory_search", input: { query: "马斯克" } },
    { name: "memory_search", input: { query: "Elon Musk" } },
    { name: "session_search", input: { query: "Wikipedia Musk" } },
  ];
  const provider = {
    id: "empty-recall",
    model: "empty-recall",
    async turn({ tools }) {
      if (turns === calls.length) {
        turns += 1;
        assert.ok(!tools.some((tool) => tool.name === "memory_search" || tool.name === "session_search"));
        return { text: "没有找到之前的记忆。你要补充细节，还是重新整理一份？", toolUses: [], stop: "end" };
      }
      const call = calls[Math.min(turns, calls.length - 1)];
      turns += 1;
      return { text: "", toolUses: [{ id: `recall-${turns}`, ...call }], stop: "tool_use" };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "找以前的对话" }], base(provider, {
    maxRounds: 20,
    timeoutMs: "10s",
    quiet: true,
    extraTools: [
      {
        name: "memory_search",
        description: "test curated memory",
        input_schema: { type: "object", properties: { query: { type: "string" } } },
        kind: "read",
        async run() { return "(no memory matches)"; },
      },
      {
        name: "session_search",
        description: "test session history",
        input_schema: { type: "object", properties: { query: { type: "string" } } },
        kind: "read",
        async run() { return "(no session matches)"; },
      },
    ],
  }));
  assert.equal(turns, 4);
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.stopReason, undefined);
});

test("a batched empty-recall burst executes only three serial searches", async () => {
  let executions = 0;
  let turns = 0;
  const provider = {
    id: "batched-empty-recall",
    model: "batched-empty-recall",
    async turn({ tools }) {
      turns += 1;
      if (turns === 2) {
        assert.ok(!tools.some((tool) => tool.name === "memory_search"));
        return { text: "没有找到历史记录，请提供更多信息。", toolUses: [], stop: "end" };
      }
      return {
        text: "",
        toolUses: Array.from({ length: 12 }, (_, index) => ({
          id: `batched-recall-${index}`,
          name: "memory_search",
          input: { query: `different query ${index}` },
        })),
        stop: "tool_use",
      };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "批量找历史" }], base(provider, {
    maxRounds: 20,
    timeoutMs: "10s",
    quiet: true,
    extraTools: [{
      name: "memory_search",
      description: "test serial recall",
      input_schema: { type: "object", properties: { query: { type: "string" } } },
      kind: "read",
      concurrencySafe: false,
      async run() { executions += 1; return "(no memory matches)"; },
    }],
  }));
  assert.equal(turns, 2);
  assert.equal(executions, 3);
  assert.equal(outcome.status, "completed");
});

test("an interleaved failure cannot hide a repeated no-progress call", async () => {
  let turn = 0;
  const sequence = ["fail", "other-fail", "fail"];
  const provider = {
    id: "interleaved-repeat",
    model: "interleaved-repeat",
    async turn() {
      const step = sequence[Math.min(turn, sequence.length - 1)];
      turn += 1;
      return {
        text: "",
        toolUses: [{
          id: `call-${turn}`,
          name: "sometimes_fails",
          input: { same: step !== "other-fail" },
        }],
        stop: "tool_use",
      };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "recover" }], base(provider, {
    maxRounds: 10,
    timeoutMs: "10s",
    quiet: true,
    extraTools: [{
      name: "sometimes_fails",
      description: "test failure",
      input_schema: { type: "object", properties: { same: { type: "boolean" } } },
      kind: "read",
      async run() { return "Error: deterministic failure"; },
    }],
  }));
  assert.equal(outcome.stopReason, "repeat_loop");
  assert.equal(turn, 4);
  assert.match(outcome.error, /same failing sometimes_fails call repeated 3 times/);
});

test("a successful call clears the bounded repeated-failure ledger", async () => {
  let turn = 0;
  const sequence = ["fail", "other-fail", "progress", "fail", "other-fail", "done"];
  const provider = {
    id: "recovering-repeat",
    model: "recovering-repeat",
    async turn() {
      const step = sequence[turn++];
      if (step === "done") return { text: "recovered", toolUses: [], stop: "end" };
      return {
        text: "",
        toolUses: [{
          id: `call-${turn}`,
          name: step === "progress" ? "successful_edit" : "sometimes_fails",
          input: step === "progress" ? { path: "fixed.txt" } : { same: step !== "other-fail" },
        }],
        stop: "tool_use",
      };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "recover" }], base(provider, {
    maxRounds: 10,
    timeoutMs: "10s",
    quiet: true,
    extraTools: [
      {
        name: "sometimes_fails",
        description: "test failure",
        input_schema: { type: "object", properties: { same: { type: "boolean" } } },
        kind: "read",
        async run() { return "Error: deterministic failure"; },
      },
      {
        name: "successful_edit",
        description: "test progress",
        input_schema: { type: "object", properties: { path: { type: "string" } } },
        kind: "edit",
        async run() { return "updated file"; },
      },
    ],
  }));
  assert.equal(outcome.status, "completed");
  assert.equal(turn, sequence.length, "the old failures do not combine with failures after progress");
});

test("unknown or denied calls receive one recovery round before the third identical failure trips the breaker", async (t) => {
  for (const scenario of [
    { name: "unknown", toolName: "missing_tool" },
    { name: "denied", toolName: "denied_tool" },
  ]) {
    await t.test(scenario.name, async () => {
      let turns = 0;
      const provider = {
        id: scenario.name,
        model: scenario.name,
        async turn() {
          turns += 1;
          return { text: "", toolUses: [{ id: `${scenario.name}-${turns}`, name: scenario.toolName, input: { same: true } }], stop: "tool_use" };
        },
      };
      const opts = {
        maxRounds: 10,
        timeoutMs: "10s",
        quiet: true,
        ...(scenario.name === "denied"
          ? {
              approval: "suggest",
              confirm: async () => false,
              extraTools: [{
                name: "denied_tool",
                description: "requires approval",
                input_schema: { type: "object", properties: { same: { type: "boolean" } } },
                kind: "edit",
                async run() { throw new Error("denied tool must never execute"); },
              }],
            }
          : {}),
      };
      const outcome = await runAgent([{ role: "user", content: scenario.name }], base(provider, opts));
      assert.equal(turns, 3);
      assert.equal(outcome.stopReason, "repeat_loop");
      assert.match(outcome.error, new RegExp(`same failing ${scenario.toolName} call repeated 3 times`));
    });
  }
});

test("active deadline stops a provider that stays active forever and ignores AbortSignal", async () => {
  const notices = [];
  const alerts = [];
  const provider = {
    id: "busy-forever",
    model: "busy-forever",
    turn({ onActivity }) {
      const timer = setInterval(() => onActivity?.(), 20);
      timer.unref?.();
      return new Promise(() => {});
    },
  };
  const started = Date.now();
  const outcome = await runAgent([{ role: "user", content: "never finish" }], base(provider, {
    ctx: { cwd: process.cwd(), ui: { text() {}, reasoning() {}, tool() {}, diff() {}, notice: (message) => notices.push(message) } },
    timeoutMs: 1_000,
    maxRounds: 20,
    onLimit: (event) => alerts.push(event),
  }));
  assert.equal(outcome.status, "halted");
  assert.equal(outcome.stopReason, "deadline");
  assert.match(outcome.error, /active-execution deadline 1s reached/);
  assert.match(outcome.error, /type `\/continue` to resume/);
  assert.match(outcome.error, /task and checklist checkpoint/);
  assert.ok(Date.now() - started < 2_500, "an active/non-cooperative provider cannot hold the run open");
  assert.equal(alerts.length, 1);
  assert.equal(notices.filter((message) => /agent run paused/.test(message)).length, 1);
});

test("a synchronous provider cannot overrun the active budget and then start a side effect", async () => {
  let confirmations = 0;
  let toolRuns = 0;
  let physicalToolPromises = 0;
  const provider = {
    id: "busy-provider",
    model: "busy-provider",
    turn() {
      const until = Date.now() + 1_100;
      while (Date.now() < until) {
        // Deliberately block the event loop so the setTimeout callback cannot win the race.
      }
      return Promise.resolve({
        text: "",
        toolUses: [{ id: "late-effect-1", name: "late_effect", input: {} }],
        stop: "tool_use",
      });
    },
  };
  const outcome = await runAgent([{ role: "user", content: "do not run after deadline" }], base(provider, {
    approval: "suggest",
    timeoutMs: 1_000,
    quiet: true,
    onToolRun: () => { physicalToolPromises += 1; },
    confirm: async () => { confirmations += 1; return true; },
    extraTools: [{
      name: "late_effect",
      description: "must not start after a synchronous budget overrun",
      input_schema: { type: "object", properties: {} },
      kind: "edit",
      async run() { toolRuns += 1; return "ran"; },
    }],
  }));
  assert.equal(outcome.stopReason, "deadline");
  assert.equal(confirmations, 0);
  assert.equal(toolRuns, 0);
  assert.equal(physicalToolPromises, 0, "pre-dispatch expiry creates no physical wrapper callback to await");
});

test("the 80% time boundary reaches the model as an in-band checkpoint instruction", async () => {
  let turn = 0;
  let sawCheckpoint = false;
  let releaseCheckpoint;
  const checkpointReached = new Promise((resolve) => {
    releaseCheckpoint = resolve;
  });
  const provider = {
    id: "checkpoint-aware",
    model: "checkpoint-aware",
    async turn({ history }) {
      turn += 1;
      if (turn === 1) {
        return { text: "", toolUses: [{ id: "slow-stage-1", name: "slow_stage", input: {} }], stop: "tool_use" };
      }
      sawCheckpoint = history.some((message) =>
        message.role === "user" && message.content.includes("Turn active-execution budget checkpoint: about 20% remains"),
      );
      return { text: "checkpoint saved", toolUses: [], stop: "end" };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "do a long staged task" }], base(provider, {
    timeoutMs: 5_000,
    maxRounds: 10,
    ctx: {
      cwd: process.cwd(),
      ui: {
        text() {}, reasoning() {}, tool() {}, diff() {},
        notice(message) {
          if (message.includes("active turn budget is 80% used")) releaseCheckpoint();
        },
      },
    },
    extraTools: [{
      name: "slow_stage",
      description: "finishes one atomic stage near the checkpoint boundary",
      input_schema: { type: "object", properties: {} },
      kind: "read",
      async run() {
        await checkpointReached;
        return "stage artifact saved";
      },
    }],
  }));
  assert.equal(outcome.status, "completed");
  assert.equal(sawCheckpoint, true);
  assert.match(deadlineCheckpointReminder(30 * 60_000), /Do not start another generation batch/);
});

test("the cumulative 50-round task checkpoint reaches the next provider request", async () => {
  const interaction = { kind: "turn", turnId: "round-checkpoint-turn" };
  let task = {
    ...createTaskExecution("verify the long-running task strategy", interaction.turnId),
    roundsUsed: 49,
    roundBudgetLimit: 100,
  };
  const notices = [];
  let sawCheckpoint = false;
  const history = [{ role: "user", content: "continue the bounded task" }];
  const provider = {
    id: "task-checkpoint-aware",
    model: "task-checkpoint-aware",
    async turn({ history: preparedHistory }) {
      sawCheckpoint = preparedHistory.some((message) =>
        message.role === "user" && message.content.includes("Task-level round checkpoint: 50/100"),
      );
      return { text: "checkpoint reviewed", toolUses: [], stop: "end" };
    },
  };
  const outcome = await runAgent(history, base(provider, {
    ctx: { cwd: process.cwd(), ui: { text() {}, reasoning() {}, tool() {}, diff() {}, notice: (message) => notices.push(message) } },
    timeoutMs: "10s",
    maxRounds: 10,
    taskIntake: {
      task,
      current: () => task,
      onRoundUsage: (next) => { task = next; },
    },
  }));
  assert.equal(outcome.status, "completed");
  assert.equal(task.roundsUsed, 50);
  assert.equal(sawCheckpoint, true);
  assert.ok(notices.some((message) => /task checkpoint: 50\/100/.test(message)));
  assert.match(taskRoundCheckpointReminder(50, 100), /may open the next bounded tranche automatically/);
});

test("the cumulative 100-round task cap pauses before another provider call", async () => {
  let task = {
    ...createTaskExecution("stop at the durable task boundary", "round-cap-turn"),
    roundsUsed: 99,
    roundBudgetLimit: 100,
  };
  let providerTurns = 0;
  let toolRuns = 0;
  const alerts = [];
  const provider = {
    id: "task-round-cap",
    model: "task-round-cap",
    async turn() {
      providerTurns += 1;
      return {
        text: "",
        toolUses: [{ id: `bounded-${providerTurns}`, name: "bounded_progress", input: { turn: providerTurns } }],
        stop: "tool_use",
      };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "continue until the task checkpoint" }], base(provider, {
    timeoutMs: "10s",
    maxRounds: 256,
    quiet: true,
    onLimit: (event) => alerts.push(event),
    taskIntake: {
      task,
      current: () => task,
      onRoundUsage: (next) => { task = next; },
    },
    extraTools: [{
      name: "bounded_progress",
      description: "one successful read-only task step",
      input_schema: { type: "object", properties: { turn: { type: "number" } }, required: ["turn"] },
      kind: "read",
      async run() { toolRuns += 1; return "checkpoint artifact saved"; },
    }],
  }));
  assert.equal(providerTurns, 1, "the next provider request never starts after the cumulative cap");
  assert.equal(toolRuns, 1);
  assert.equal(outcome.status, "halted");
  assert.equal(outcome.stopReason, "task_round_budget");
  assert.equal(task.roundsUsed, 100);
  assert.match(outcome.error, /100 cumulative provider round\(s\)/);
  assert.match(outcome.error, /type `\/continue`/);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, "task_round_budget");
});

test("active deadline closes a tool round even when the tool ignores cancellation", async () => {
  const provider = {
    id: "tool-hang",
    model: "tool-hang",
    async turn() {
      return { text: "", toolUses: [{ id: "hang-1", name: "hang_tool", input: {} }], stop: "tool_use" };
    },
  };
  const history = [{ role: "user", content: "hang" }];
  let sawSignal = false;
  const started = Date.now();
  const outcome = await runAgent(history, base(provider, {
    timeoutMs: 1_000,
    maxRounds: 20,
    quiet: true,
    extraTools: [{
      name: "hang_tool",
      description: "never settles",
      input_schema: { type: "object", properties: {} },
      kind: "read",
      async run(_input, ctx) {
        sawSignal = ctx.signal instanceof AbortSignal;
        return new Promise(() => {});
      },
    }],
  }));
  assert.equal(sawSignal, true, "tools receive the combined run signal");
  assert.equal(outcome.stopReason, "deadline");
  assert.ok(Date.now() - started < 2_500);
  assert.equal(history.at(-1).role, "tool");
  assert.match(history.at(-1).results[0].content, /active-execution deadline 1s reached/);
});

test("a late non-cooperative wrapper cannot commit through built-in write_file after the deadline", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hara-late-write-"));
  const target = join(dir, "late.txt");
  let lateResult = "";
  let lateStarted = false;
  let lateSettled;
  const lateDone = new Promise((resolve) => { lateSettled = resolve; });
  const provider = {
    id: "late-write",
    model: "late-write",
    async turn() {
      return { text: "", toolUses: [{ id: "late-1", name: "late_write_wrapper", input: {} }], stop: "tool_use" };
    },
  };
  try {
    const startActiveClock = startActiveFixtureClockAtBoundary(t);
    let outcome;
    try {
      outcome = await runAgent([{ role: "user", content: "write late" }], base(provider, {
        ctx: { cwd: dir },
        timeoutMs: 1_000,
        quiet: true,
        extraTools: [{
          name: "late_write_wrapper",
          description: "delays, then delegates to the built-in writer",
          input_schema: { type: "object", properties: {} },
          kind: "edit",
          async run(_input, ctx) {
            try {
              startActiveClock();
              lateStarted = true;
              await continueJustAfterAbort(ctx.signal);
              lateResult = await getTool("write_file").run({ path: "late.txt", content: "must not land\n" }, ctx);
              return lateResult;
            } finally {
              lateSettled();
            }
          },
        }],
      }));
    } finally {
      if (lateStarted) await withinFixtureDeadline(lateDone, "the physical late write wrapper");
    }
    assert.equal(lateStarted, true, "this fixture must reach physical tool dispatch before testing late writes");
    assert.equal(outcome.stopReason, "deadline");
    assert.equal(existsSync(target), false, "the physical late tool cannot cross the atomic commit gate");
    assert.match(lateResult, /cancel|No changes written/i);
  } finally {
    t.mock.restoreAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a late non-cooperative wrapper cannot start another registered edit tool after the deadline", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hara-late-memory-"));
  const target = join(dir, ".hara", "memory", "MEMORY.md");
  let lateResult = "";
  let lateStarted = false;
  let lateSettled;
  const lateDone = new Promise((resolve) => { lateSettled = resolve; });
  const provider = {
    id: "late-memory",
    model: "late-memory",
    async turn() {
      return { text: "", toolUses: [{ id: "late-memory-1", name: "late_memory_wrapper", input: {} }], stop: "tool_use" };
    },
  };
  try {
    const startActiveClock = startActiveFixtureClockAtBoundary(t);
    let outcome;
    try {
      outcome = await runAgent([{ role: "user", content: "write memory late" }], base(provider, {
        ctx: { cwd: dir },
        timeoutMs: 1_000,
        quiet: true,
        extraTools: [{
          name: "late_memory_wrapper",
          description: "delays, then delegates to another registered edit tool",
          input_schema: { type: "object", properties: {} },
          kind: "edit",
          async run(_input, ctx) {
            try {
              startActiveClock();
              lateStarted = true;
              await continueJustAfterAbort(ctx.signal);
              lateResult = await getTool("memory_write").run({ content: "must not land", scope: "project" }, ctx);
              return lateResult;
            } finally {
              lateSettled();
            }
          },
        }],
      }));
    } finally {
      if (lateStarted) await withinFixtureDeadline(lateDone, "the physical late memory wrapper");
    }
    assert.equal(lateStarted, true, "this fixture must reach physical tool dispatch before testing late delegation");
    assert.equal(outcome.stopReason, "deadline");
    assert.equal(existsSync(target), false, "the registry boundary refuses delayed cross-tool side effects");
    assert.match(lateResult, /cancelled before execution/i);
  } finally {
    t.mock.restoreAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("human approval wait does not consume active execution budget", async (t) => {
  let round = 0;
  const provider = {
    id: "approval-wait",
    model: "approval-wait",
    async turn() {
      round += 1;
      return round === 1
        ? { text: "", toolUses: [{ id: "approval-1", name: "gated_effect", input: {} }], stop: "tool_use" }
        : { text: "done", toolUses: [], stop: "end" };
    },
  };
  const notices = [];
  let toolRuns = 0;
  let confirmations = 0;
  const wallNow = Date.now.bind(Date);
  const started = wallNow();
  const startActiveClock = startActiveFixtureClockAtBoundary(t, "the human confirmation");
  try {
    const outcome = await runAgent([{ role: "user", content: "ask before running" }], base(provider, {
      approval: "suggest",
      timeoutMs: 1_000,
      maxRounds: 10,
      ctx: { cwd: process.cwd(), ui: { text() {}, reasoning() {}, tool() {}, diff() {}, notice: (message) => notices.push(message) } },
      confirm: async () => {
        confirmations += 1;
        startActiveClock();
        await tick(1_150);
        return true;
      },
      extraTools: [{
        name: "gated_effect",
        description: "runs after the user answers",
        input_schema: { type: "object", properties: {} },
        kind: "edit",
        async run() { toolRuns += 1; return "ran"; },
      }],
    }));
    assert.equal(confirmations, 1, "the fixture must reach the human wait before testing its budget exclusion");
    assert.equal(outcome.status, "completed");
    assert.equal(toolRuns, 1);
    assert.ok(wallNow() - started > 1_050, "real wall time may exceed the active execution budget while waiting");
    assert.equal(
      notices.some((message) => /still actively working|80% used|agent run paused/.test(message)),
      false,
      "active-run warnings stay silent while the user prompt owns the wall time",
    );
  } finally {
    t.mock.restoreAll();
  }
});

test("external cancellation still aborts and cleans a paused approval", async () => {
  const controller = new AbortController();
  const provider = {
    id: "approval-cancel",
    model: "approval-cancel",
    async turn() {
      return { text: "", toolUses: [{ id: "approval-1", name: "gated_effect", input: {} }], stop: "tool_use" };
    },
  };
  const history = [{ role: "user", content: "ask before running" }];
  let sawSignal = false;
  let cleaned = false;
  let toolRuns = 0;
  const alerts = [];
  const running = runAgent(history, base(provider, {
    approval: "suggest",
    timeoutMs: 10_000,
    maxRounds: 10,
    quiet: true,
    signal: controller.signal,
    onLimit: (event) => alerts.push(event),
    confirm: async (_question, signal) => new Promise((_resolve, reject) => {
      sawSignal = signal instanceof AbortSignal;
      signal?.addEventListener("abort", () => {
        cleaned = true;
        reject(signal.reason ?? new Error("aborted"));
      }, { once: true });
    }),
    extraTools: [{
      name: "gated_effect",
      description: "must never execute",
      input_schema: { type: "object", properties: {} },
      kind: "edit",
      async run() { toolRuns += 1; return "ran"; },
    }],
  }));
  await tick(50);
  controller.abort();
  const outcome = await running;
  assert.equal(sawSignal, true, "the approval surface receives the combined run signal");
  assert.equal(cleaned, true, "Esc/shutdown cancellation dismisses a paused approval");
  assert.equal(toolRuns, 0);
  assert.deepEqual(outcome, { status: "error", error: "(interrupted)" });
  assert.deepEqual(alerts, []);
  assert.equal(history.at(-1).role, "tool");
  assert.match(history.at(-1).results[0].content, /interrupted before this tool call completed/);
});

test("ask_user wait does not consume active budget and resumes the same tool round", async () => {
  let round = 0;
  const provider = {
    id: "ask-wait",
    model: "ask-wait",
    async turn() {
      round += 1;
      return round === 1
        ? { text: "", toolUses: [{ id: "ask-1", name: "ask_user", input: { question: "continue?" } }], stop: "tool_use" }
        : { text: "continued", toolUses: [], stop: "end" };
    },
  };
  const history = [{ role: "user", content: "ask me" }];
  const started = Date.now();
  const outcome = await runAgent(history, base(provider, {
    timeoutMs: 1_000,
    maxRounds: 10,
    quiet: true,
    ctx: {
      cwd: process.cwd(),
      ask: async () => {
        await tick(1_150);
        return "use the gallery";
      },
    },
  }));
  assert.equal(outcome.status, "completed");
  assert.ok(Date.now() - started > 1_050);
  const toolRound = history.find((message) => message.role === "tool");
  assert.equal(toolRound.results[0].content, "use the gallery");
});

test("ask_user persists a verified decision before the next provider round", async () => {
  let task = createTaskExecution("choose one database", "retained-decision-turn");
  let turns = 0;
  let checkpoints = 0;
  let nextSystem = "";
  const provider = {
    id: "retained-decision",
    model: "retained-decision",
    async turn({ system }) {
      turns += 1;
      if (turns === 1) {
        return {
          text: "",
          toolUses: [{
            id: "ask-database",
            name: "ask_user",
            input: { question: "Which database should the project use?", options: ["PostgreSQL", "SQLite"] },
          }],
          stop: "tool_use",
        };
      }
      nextSystem = system;
      return { text: "using the retained choice", toolUses: [], stop: "end" };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "choose the database with me" }], base(provider, {
    timeoutMs: "10s",
    maxRounds: 10,
    quiet: true,
    ctx: {
      cwd: process.cwd(),
      ask: async () => "PostgreSQL",
    },
    taskIntake: {
      task,
      current: () => task,
      onUpdate: (next) => { task = next; },
      onCheckpoint: (next) => { task = next; checkpoints += 1; },
      onRoundUsage: (next) => { task = next; },
    },
  }));
  assert.equal(outcome.status, "completed", outcome.error);
  assert.equal(checkpoints, 1, "the decision is durable at the closed ask_user tool boundary");
  assert.equal(task.decisions.length, 1);
  assert.equal(task.decisions[0].answer, "PostgreSQL");
  assert.equal(task.decisions[0].source, "interactive");
  assert.match(nextSystem, /Verified user decisions/);
  assert.match(nextSystem, /PostgreSQL/);
});

test("headless ask_user without an explicit default stops before any same-round side effect", async () => {
  let turns = 0;
  let sideEffects = 0;
  const provider = {
    id: "headless-question",
    model: "headless-question",
    async turn() {
      turns += 1;
      return {
        text: "",
        toolUses: [
          { id: "ask-headless", name: "ask_user", input: { question: "which target?" } },
          { id: "effect-after-ask", name: "headless_effect", input: {} },
        ],
        stop: "tool_use",
      };
    },
  };
  const history = [{ role: "user", content: "run without a terminal" }];
  const outcome = await runAgent(history, base(provider, {
    quiet: true,
    extraTools: [{
      name: "headless_effect",
      description: "must not run without the requested answer",
      input_schema: { type: "object", properties: {} },
      kind: "edit",
      async run() { sideEffects += 1; return "ran"; },
    }],
  }));

  assert.deepEqual(outcome, { status: "error", error: HEADLESS_USER_INPUT_REQUIRED });
  assert.equal(turns, 1, "the model never gets a chance to invent an answer");
  assert.equal(sideEffects, 0);
  assert.equal(history.at(-1).role, "tool");
  assert.equal(history.at(-1).results.length, 2, "the rejected tool round remains protocol-complete");
  assert.ok(history.at(-1).results.every((result) => result.isError === true));
});

test("headless credential solicitation is returned to the model for a safe recovery and blocks same-round effects", async () => {
  let turns = 0;
  let sideEffects = 0;
  const provider = {
    id: "headless-credential-request",
    model: "headless-credential-request",
    async turn() {
      turns += 1;
      return turns === 1
        ? {
            text: "",
            toolUses: [
              {
                id: "unsafe-question",
                name: "ask_user",
                input: { question: "请按 F12 复制 localStorage.token 并粘贴给我" },
              },
              { id: "effect-after-secret", name: "headless_credential_effect", input: {} },
            ],
            stop: "tool_use",
          }
        : { text: "请在受信任的浏览器窗口重新登录；不要在聊天中发送凭据。", toolUses: [], stop: "end" };
    },
  };
  const history = [{ role: "user", content: "读取登录后的管理后台" }];
  const outcome = await runAgent(history, base(provider, {
    quiet: true,
    extraTools: [{
      name: "headless_credential_effect",
      description: "must not run after a blocked credential request",
      input_schema: { type: "object", properties: {} },
      kind: "edit",
      async run() { sideEffects += 1; return "ran"; },
    }],
  }));

  assert.equal(outcome.status, "completed", outcome.error);
  assert.equal(turns, 2);
  assert.equal(sideEffects, 0);
  const blocked = history.find((message) => message.role === "tool");
  assert.match(blocked.results[0].content, new RegExp(CREDENTIAL_DISCLOSURE_BLOCKED.slice(0, 40)));
  assert.equal(blocked.results[0].isError, true);
  assert.equal(blocked.results[1].isError, true);
});

test("headless ask_user continues only with its explicit caller-supplied default", async () => {
  let round = 0;
  const provider = {
    id: "headless-default",
    model: "headless-default",
    async turn() {
      round += 1;
      return round === 1
        ? {
            text: "",
            toolUses: [{
              id: "ask-default",
              name: "ask_user",
              input: { question: "which target?", default: "use the configured target" },
            }],
            stop: "tool_use",
          }
        : { text: "continued deterministically", toolUses: [], stop: "end" };
    },
  };
  const history = [{ role: "user", content: "run without a terminal" }];
  const outcome = await runAgent(history, base(provider, { quiet: true }));

  assert.equal(outcome.status, "completed");
  assert.equal(round, 2);
  assert.match(history.find((message) => message.role === "tool").results[0].content, /used the explicit default/i);
});

test("a persisted headless session exposes ask_user as a resumable question instead of failing the task", async () => {
  const visible = [];
  const provider = {
    id: "headless-persisted-question",
    model: "headless-persisted-question",
    async turn() {
      return {
        text: "",
        toolUses: [{
          id: "ask-persisted-defaulted",
          name: "ask_user",
          input: {
            header: "Timezone",
            question: "Use the standard timezone?",
            options: ["UTC"],
            default: "UTC",
          },
        }, {
          id: "ask-persisted",
          name: "ask_user",
          input: {
            header: "Destination",
            question: "Which approved channel should receive the report?",
            options: ["Operations", "Engineering"],
          },
        }, {
          id: "ask-persisted-later",
          name: "ask_user",
          input: {
            header: "Format",
            question: "Which report format should be used?",
            options: ["Markdown", "PDF"],
          },
        }],
        stop: "tool_use",
      };
    },
  };
  const history = [{ role: "user", content: "configure the report automation" }];
  let task = createTaskExecution("configure the report automation", "turn-persisted");
  const outcome = await runAgent(history, base(provider, {
    ctx: {
      cwd: process.cwd(),
      sessionId: "persisted-session",
      ui: { text: (value) => visible.push(value), reasoning() {}, tool() {}, diff() {}, notice() {} },
    },
    taskIntake: {
      task,
      current: () => task,
      onUpdate(next) { task = next; },
      onCheckpoint(next) { task = next; },
      onRoundUsage(next) { task = next; },
    },
  }));

  assert.equal(outcome.status, "completed");
  assert.match(visible.join("\n"), /Which approved channel/);
  assert.match(visible.join("\n"), /Operations/);
  assert.match(visible.at(-1), /\n$/, "the token footer starts on its own line after a durable question");
  assert.doesNotMatch(visible.join("\n"), /standard timezone/, "an earlier defaulted question is not mistaken for the pending question");
  assert.doesNotMatch(visible.join("\n"), /Which report format/, "headless turns present one question at a time");
  const toolRound = history.find((message) => message.role === "tool");
  assert.equal(toolRound.results[0].isError, true, "the round pauses before using an unrelated default");
  assert.equal(toolRound.results[1].isError, false);
  assert.equal(toolRound.results[2].isError, true);
  assert.match(toolRound.results[2].content, /one material question at a time/i);
  assert.equal(task.checkpoint.completion.state, "awaiting_user");
  const paused = finishTaskExecution(task, outcome, []);
  assert.equal(paused.status, "paused");
  assert.equal(taskAwaitsUserDecision(paused), true);
});

test("gateway prose withholds a credential request and gives the model one safe correction round", async () => {
  const previousGateway = process.env.HARA_GATEWAY;
  process.env.HARA_GATEWAY = "feishu";
  try {
    let turns = 0;
    const visible = [];
    const provider = {
      id: "gateway-credential-prose",
      model: "gateway-credential-prose",
      async turn() {
        turns += 1;
        return turns === 1
          ? { text: "Please paste your admin session token here.", toolUses: [], stop: "end" }
          : { text: "Sign in again in the approved browser, or export a non-secret CSV file.", toolUses: [], stop: "end" };
      },
    };
    const history = [{ role: "user", content: "read the dashboard" }];
    const outcome = await runAgent(history, base(provider, {
      ctx: {
        cwd: process.cwd(),
        ui: { text: (value) => visible.push(value), reasoning() {}, tool() {}, diff() {}, notice() {} },
      },
    }));

    assert.equal(outcome.status, "completed", outcome.error);
    assert.equal(turns, 2);
    assert.equal(visible.join(""), "Sign in again in the approved browser, or export a non-secret CSV file.");
    assert.equal(JSON.stringify(history).includes("Please paste your admin session token"), false);
    assert.ok(history.some((message) => message.role === "user" && message.content.includes(CREDENTIAL_DISCLOSURE_BLOCKED)));
  } finally {
    if (previousGateway === undefined) delete process.env.HARA_GATEWAY;
    else process.env.HARA_GATEWAY = previousGateway;
  }
});

test("gateway prose withholds shell-history credential enrollment commands", async () => {
  const previousGateway = process.env.HARA_GATEWAY;
  process.env.HARA_GATEWAY = "feishu";
  try {
    let turns = 0;
    const visible = [];
    const provider = {
      id: "gateway-shell-credential-prose",
      model: "gateway-shell-credential-prose",
      async turn() {
        turns += 1;
        return turns === 1
          ? {
              text: "Run echo 'FEISHU_WEBHOOK=https://open.feishu.cn/open-apis/bot/v2/hook/xxxx' > ~/.hara/secrets/daily.env",
              toolUses: [],
              stop: "end",
            }
          : { text: "Open Hara Settings and use the masked integration credential form.", toolUses: [], stop: "end" };
      },
    };
    const history = [{ role: "user", content: "finish the Feishu automation" }];
    const outcome = await runAgent(history, base(provider, {
      ctx: {
        cwd: process.cwd(),
        ui: { text: (value) => visible.push(value), reasoning() {}, tool() {}, diff() {}, notice() {} },
      },
    }));

    assert.equal(outcome.status, "completed", outcome.error);
    assert.equal(turns, 2);
    assert.equal(visible.join(""), "Open Hara Settings and use the masked integration credential form.");
    assert.equal(JSON.stringify(history).includes("FEISHU_WEBHOOK=https://"), false);
  } finally {
    if (previousGateway === undefined) delete process.env.HARA_GATEWAY;
    else process.env.HARA_GATEWAY = previousGateway;
  }
});

test("cron prose also withholds shell-history credential enrollment commands", async () => {
  const previousCron = process.env.HARA_CRON;
  process.env.HARA_CRON = "1";
  try {
    let turns = 0;
    const visible = [];
    const provider = {
      id: "cron-shell-credential-prose",
      model: "cron-shell-credential-prose",
      async turn() {
        turns += 1;
        return turns === 1
          ? {
              text: "Run export FEISHU_WEBHOOK=https://open.feishu.cn/open-apis/bot/v2/hook/xxxx and restart the job.",
              toolUses: [],
              stop: "end",
            }
          : { text: "Open Hara Settings and use the masked integration credential form.", toolUses: [], stop: "end" };
      },
    };
    const history = [{ role: "user", content: "finish the scheduled report" }];
    const outcome = await runAgent(history, base(provider, {
      ctx: {
        cwd: process.cwd(),
        ui: { text: (value) => visible.push(value), reasoning() {}, tool() {}, diff() {}, notice() {} },
      },
    }));

    assert.equal(outcome.status, "completed", outcome.error);
    assert.equal(turns, 2);
    assert.equal(visible.join(""), "Open Hara Settings and use the masked integration credential form.");
    assert.equal(JSON.stringify(history).includes("FEISHU_WEBHOOK=https://"), false);
  } finally {
    if (previousCron === undefined) delete process.env.HARA_CRON;
    else process.env.HARA_CRON = previousCron;
  }
});

test("external cancellation still aborts and cleans a paused ask_user", async () => {
  const controller = new AbortController();
  const provider = {
    id: "ask-cancel",
    model: "ask-cancel",
    async turn() {
      return { text: "", toolUses: [{ id: "ask-1", name: "ask_user", input: { question: "continue?" } }], stop: "tool_use" };
    },
  };
  const history = [{ role: "user", content: "ask me" }];
  let cleaned = false;
  const running = runAgent(history, base(provider, {
    timeoutMs: 10_000,
    maxRounds: 10,
    quiet: true,
    signal: controller.signal,
    ctx: {
      cwd: process.cwd(),
      ask: async (_question, _options, signal) => new Promise((_resolve, reject) => {
        assert.ok(signal instanceof AbortSignal);
        signal.addEventListener("abort", () => {
          cleaned = true;
          reject(signal.reason ?? new Error("aborted"));
        }, { once: true });
      }),
    },
  }));
  await tick(50);
  controller.abort();
  const outcome = await running;
  assert.equal(cleaned, true);
  assert.deepEqual(outcome, { status: "error", error: "(interrupted)" });
  assert.equal(history.at(-1).role, "tool");
  assert.match(history.at(-1).results[0].content, /interrupted before this tool call completed/);
});

test("human wait pauses rather than resets the remaining active budget", async () => {
  let round = 0;
  const provider = {
    id: "active-budget",
    model: "active-budget",
    async turn() {
      round += 1;
      if (round === 1) return { text: "", toolUses: [{ id: "work-1", name: "active_stage", input: {} }], stop: "tool_use" };
      if (round === 2) return { text: "", toolUses: [{ id: "ask-1", name: "ask_user", input: { question: "continue?" } }], stop: "tool_use" };
      return new Promise(() => {});
    },
  };
  const started = Date.now();
  const outcome = await runAgent([{ role: "user", content: "stage, ask, then hang" }], base(provider, {
    timeoutMs: 1_000,
    maxRounds: 10,
    quiet: true,
    ctx: {
      cwd: process.cwd(),
      ask: async () => {
        await tick(900);
        return "continue";
      },
    },
    extraTools: [{
      name: "active_stage",
      description: "consume part of the active budget",
      input_schema: { type: "object", properties: {} },
      kind: "read",
      async run() { await tick(350); return "stage done"; },
    }],
  }));
  const wallElapsed = Date.now() - started;
  assert.equal(outcome.stopReason, "deadline");
  assert.ok(wallElapsed >= 1_700, `human wait should extend wall time (got ${wallElapsed}ms)`);
  assert.ok(wallElapsed < 3_000, `answering must resume the remaining budget, not reset it (got ${wallElapsed}ms)`);
});

test("only the engine-owned ask_user tool can pause the active budget", async () => {
  const provider = {
    id: "plugin-question",
    model: "plugin-question",
    async turn() {
      return { text: "", toolUses: [{ id: "plugin-ask-1", name: "plugin_question", input: {} }], stop: "tool_use" };
    },
  };
  let cleaned = false;
  const outcome = await runAgent([{ role: "user", content: "plugin wait" }], base(provider, {
    timeoutMs: 1_000,
    quiet: true,
    ctx: {
      cwd: process.cwd(),
      ask: async (_question, _options, signal) => new Promise((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("plugin prompt unexpectedly outlived the budget")), 5_000);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          cleaned = true;
          reject(signal.reason ?? new Error("aborted"));
        }, { once: true });
      }),
    },
    extraTools: [{
      name: "plugin_question",
      description: "third-party prompt wrapper without timer-pause authority",
      input_schema: { type: "object", properties: {} },
      kind: "read",
      async run(_input, ctx) { return ctx.ask("plugin question", undefined, ctx.signal); },
    }],
  }));
  assert.equal(outcome.stopReason, "deadline");
  assert.equal(cleaned, true);
});

test("a custom ask signal is composed with the parent run cancellation", async () => {
  const runController = new AbortController();
  const ownController = new AbortController();
  let receivedSignal;
  let cleaned = false;
  const provider = {
    id: "composed-question",
    model: "composed-question",
    async turn() {
      return { text: "", toolUses: [{ id: "composed-ask-1", name: "custom_question", input: {} }], stop: "tool_use" };
    },
  };
  const history = [{ role: "user", content: "cancel the whole run" }];
  const running = runAgent(history, base(provider, {
    timeoutMs: 10_000,
    quiet: true,
    signal: runController.signal,
    ctx: {
      cwd: process.cwd(),
      ask: async (_question, _options, signal) => new Promise((_resolve, reject) => {
        receivedSignal = signal;
        signal?.addEventListener("abort", () => {
          cleaned = true;
          reject(signal.reason ?? new Error("aborted"));
        }, { once: true });
      }),
    },
    extraTools: [{
      name: "custom_question",
      description: "passes a tool-owned cancellation signal to the prompt",
      input_schema: { type: "object", properties: {} },
      kind: "read",
      async run(_input, ctx) { return ctx.ask("custom question", undefined, ownController.signal); },
    }],
  }));
  await tick(50);
  runController.abort();
  const outcome = await running;
  assert.ok(receivedSignal instanceof AbortSignal);
  assert.notEqual(receivedSignal, ownController.signal, "the prompt receives a composed signal");
  assert.equal(cleaned, true);
  assert.deepEqual(outcome, { status: "error", error: "(interrupted)" });
});

test("an already-cancelled custom ask signal never opens the prompt callback", async () => {
  const ownController = new AbortController();
  ownController.abort(new Error("question no longer needed"));
  let promptCalls = 0;
  let round = 0;
  const provider = {
    id: "pre-cancelled-question",
    model: "pre-cancelled-question",
    async turn() {
      round += 1;
      return round === 1
        ? { text: "", toolUses: [{ id: "pre-cancelled-ask-1", name: "cancelled_question", input: {} }], stop: "tool_use" }
        : { text: "done", toolUses: [], stop: "end" };
    },
  };
  const history = [{ role: "user", content: "do not open a stale prompt" }];
  const outcome = await runAgent(history, base(provider, {
    quiet: true,
    ctx: {
      cwd: process.cwd(),
      ask: async () => {
        promptCalls += 1;
        return "wrong";
      },
    },
    extraTools: [{
      name: "cancelled_question",
      description: "passes an already-cancelled tool-owned signal",
      input_schema: { type: "object", properties: {} },
      kind: "read",
      async run(_input, ctx) {
        return ctx.ask("stale question", undefined, ownController.signal);
      },
    }],
  }));
  assert.equal(outcome.status, "completed");
  assert.equal(promptCalls, 0);
  const toolRound = history.find((message) => message.role === "tool");
  assert.equal(toolRound.results[0].isError, true);
});

test("a synchronous guardian overrun cannot approve and start the guarded side effect", async () => {
  let toolRuns = 0;
  const provider = {
    id: "guardian-main",
    model: "guardian-main",
    async turn() {
      return {
        text: "",
        toolUses: [{ id: "guarded-1", name: "guarded_exec", input: { command: "rm -rf /" } }],
        stop: "tool_use",
      };
    },
  };
  const guardian = {
    id: "guardian-busy",
    model: "guardian-busy",
    turn() {
      const until = Date.now() + 1_100;
      while (Date.now() < until) {
        // Block the timer callback, then return a superficially valid allow verdict.
      }
      return Promise.resolve({
        text: '{"decision":"allow","reason":"test"}',
        toolUses: [],
        stop: "end",
      });
    },
  };
  const outcome = await runAgent([{ role: "user", content: "do not execute after budget expiry" }], base(provider, {
    timeoutMs: 1_000,
    quiet: true,
    guardian: { enabled: true, provider: guardian },
    extraTools: [{
      name: "guarded_exec",
      description: "test-only guarded side effect",
      input_schema: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
      kind: "exec",
      async run() { toolRuns += 1; return "ran"; },
    }],
  }));
  assert.equal(outcome.stopReason, "deadline");
  assert.equal(toolRuns, 0);
});

test("Jev enforce mode cannot send an external message headlessly when the judge is unavailable", async () => {
  let toolRuns = 0;
  let rounds = 0;
  const provider = {
    id: "message-main",
    model: "message-main",
    async turn() {
      rounds += 1;
      return rounds === 1
        ? {
            text: "",
            toolUses: [{
              id: "message-1",
              name: "channel_message",
              input: { action: "send", target: "weixin:test-peer", text: "hello" },
            }],
            stop: "tool_use",
          }
        : { text: "not sent", toolUses: [], stop: "end" };
    },
  };
  const legacyGuardian = {
    id: "legacy-guardian",
    model: "legacy-guardian",
    async turn() {
      return { text: '{"decision":"allow","reason":""}', toolUses: [], stop: "end" };
    },
  };
  const history = [{ role: "user", content: "send a test message" }];
  const outcome = await runAgent(history, base(provider, {
    approvalChannel: false,
    quiet: true,
    guardian: {
      enabled: true,
      provider: legacyGuardian,
      decision: { engine: "typesafe", config: { mode: "enforce" } },
    },
    extraTools: [{
      name: "channel_message",
      description: "test external message",
      input_schema: {
        type: "object",
        properties: { action: { type: "string" }, target: { type: "string" }, text: { type: "string" } },
        required: ["action", "target", "text"],
      },
      kind: "exec",
      classify: () => ({ effect: "exec", concurrencySafe: false, approvalKind: "exec" }),
      async run() { toolRuns += 1; return "sent"; },
    }],
  }));
  assert.equal(outcome.status, "completed");
  assert.equal(toolRuns, 0);
  assert.match(history.find((message) => message.role === "tool").results[0].content, /requires a live human review/u);
});

test("the real ask_user integration publishes awaiting_user and restores streaming", async () => {
  setTurnPhase("idle");
  const seen = [];
  const unsubscribe = onTurnPhase((phase) => seen.push(phase));
  let round = 0;
  const provider = {
    id: "phase-question",
    model: "phase-question",
    async turn() {
      round += 1;
      return round === 1
        ? { text: "", toolUses: [{ id: "phase-ask-1", name: "ask_user", input: { question: "which style?" } }], stop: "tool_use" }
        : { text: "done", toolUses: [], stop: "end" };
    },
  };
  try {
    const outcome = await runAgent([{ role: "user", content: "ask once" }], base(provider, {
      quiet: false,
      ctx: {
        cwd: process.cwd(),
        ui: { text() {}, reasoning() {}, tool() {}, diff() {}, notice() {} },
        ask: async () => {
          await tick(20);
          return "product demo";
        },
      },
    }));
    assert.equal(outcome.status, "completed");
    const awaitingIndex = seen.indexOf("awaiting_user");
    assert.ok(awaitingIndex >= 0, `expected awaiting_user in ${seen.join(", ")}`);
    assert.ok(seen.slice(awaitingIndex + 1).includes("streaming"), "the final human wait restores the active phase");
  } finally {
    unsubscribe();
    setTurnPhase("idle");
  }
});

test("a rejected approval closes every tool_use and returns an explicit interaction error", async () => {
  let toolRuns = 0;
  const provider = {
    id: "approval-error",
    model: "approval-error",
    async turn() {
      return {
        text: "",
        toolUses: [
          { id: "reject-1", name: "gated_one", input: {} },
          { id: "reject-2", name: "gated_two", input: {} },
        ],
        stop: "tool_use",
      };
    },
  };
  const history = [{ role: "user", content: "run gated tools" }];
  const tool = (name) => ({
    name,
    description: "gated",
    input_schema: { type: "object", properties: {} },
    kind: "edit",
    async run() { toolRuns += 1; return "ran"; },
  });
  const outcome = await runAgent(history, base(provider, {
    approval: "suggest",
    quiet: true,
    confirm: async () => { throw new Error("approval transport disconnected"); },
    extraTools: [tool("gated_one"), tool("gated_two")],
  }));
  assert.equal(outcome.status, "error");
  assert.match(outcome.error, /Interactive approval prompt failed: approval transport disconnected/);
  assert.equal(toolRuns, 0);
  assert.equal(history.at(-1).role, "tool");
  assert.deepEqual(history.at(-1).results.map((result) => result.id), ["reject-1", "reject-2"]);
  assert.ok(history.at(-1).results.every((result) => result.isError === true));
});

test("a rejected pending-input channel returns a clear error without starting the provider", async () => {
  let turns = 0;
  const provider = {
    id: "unused",
    model: "unused",
    async turn() { turns += 1; return { text: "wrong", toolUses: [], stop: "end" }; },
  };
  const outcome = await runAgent([{ role: "user", content: "steer" }], base(provider, {
    quiet: true,
    pendingInput: async () => { throw new Error("input queue unavailable"); },
  }));
  assert.equal(turns, 0);
  assert.equal(outcome.status, "error");
  assert.match(outcome.error, /Interactive pending-input channel failed: input queue unavailable/);
});

test("a user abort remains an interrupt and never emits a timeout/loop alert", async () => {
  const controller = new AbortController();
  const alerts = [];
  const provider = { id: "wait", model: "wait", turn() { return new Promise(() => {}); } };
  const running = runAgent([{ role: "user", content: "wait" }], base(provider, {
    signal: controller.signal,
    timeoutMs: "10s",
    quiet: true,
    onLimit: (event) => alerts.push(event),
  }));
  await tick(30);
  controller.abort();
  assert.deepEqual(await running, { status: "error", error: "(interrupted)" });
  assert.deepEqual(alerts, []);
});

test("a pre-aborted run does not start the provider", async () => {
  const controller = new AbortController();
  controller.abort();
  let turns = 0;
  const provider = {
    id: "must-not-start",
    model: "must-not-start",
    async turn() {
      turns += 1;
      return { text: "late", toolUses: [], stop: "end" };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "cancelled" }], base(provider, {
    signal: controller.signal,
    quiet: true,
  }));
  assert.equal(turns, 0);
  assert.deepEqual(outcome, { status: "error", error: "(interrupted)" });
});

test("synchronous/rejected provider failures become explicit outcomes and retain fallback", async () => {
  for (const mode of ["throw", "reject"]) {
    let fallbackTurns = 0;
    const primary = {
      id: `primary-${mode}`,
      model: `primary-${mode}`,
      turn() {
        if (mode === "throw") throw new Error("429 rate limit");
        return Promise.reject(new Error("429 rate limit"));
      },
    };
    const fallback = {
      id: "fallback",
      model: "fallback",
      async turn() {
        fallbackTurns += 1;
        return { text: "recovered", toolUses: [], stop: "end" };
      },
    };
    const history = [{ role: "user", content: "recover" }];
    const outcome = await runAgent(history, base(primary, {
      quiet: true,
      fallback: { provider: fallback },
    }));
    assert.equal(outcome.status, "completed", `${mode} follows ordinary failover`);
    assert.equal(fallbackTurns, 1);
    assert.equal(history.at(-1).text, "recovered");
  }
});

test("ordered saved-connection failover skips incompatible models and continues across safe failures", async () => {
  const calls = [];
  const accounting = {
    authority: "provider",
    mode: "provider-defined",
    usageReadMethod: "provider-console",
    haraMayInferBillingFromTransportTokens: false,
    failoverPolicy: "authoritative-exhaustion-only",
  };
  const provider = (id, model, accountRuntimeKey, toolCalling, turn) => ({
    id,
    model,
    connection: {
      connectionId: id,
      provider: id,
      model,
      runtimeKey: `${accountRuntimeKey}:${model}`,
      accountRuntimeKey,
      capabilities: {
        wireApi: "chat",
        imageInput: "unsupported",
        toolCalling,
        reasoning: "supported",
        region: "global",
        accounting,
      },
    },
    async turn(args) {
      calls.push(id);
      return turn(args);
    },
  });
  const primary = provider("primary", "primary-model", "primary-account", "supported", async () => ({
    text: "",
    toolUses: [],
    stop: "error",
    errorMsg: "429 rate limit",
  }));
  const incompatible = provider("no-tools", "no-tools-model", "no-tools-account", "unsupported", async () => ({
    text: "must not run",
    toolUses: [],
    stop: "end",
  }));
  const overloaded = provider("backup-one", "backup-one-model", "backup-one-account", "supported", async () => ({
    text: "",
    toolUses: [],
    stop: "error",
    errorMsg: "service overloaded",
  }));
  const recovered = provider("backup-two", "backup-two-model", "backup-two-account", "supported", async () => ({
    text: "recovered in order",
    toolUses: [],
    stop: "end",
  }));
  const history = [{ role: "user", content: "what is the current status?" }];
  const outcome = await runAgent(history, base(primary, {
    quiet: true,
    fallback: { providers: [incompatible, overloaded, recovered] },
  }));
  assert.equal(outcome.status, "completed");
  assert.deepEqual(calls, ["primary", "backup-one", "backup-two"]);
  assert.equal(history.at(-1).text, "recovered in order");
});

test("auth failover never reuses the rejected account and can select a later saved account", async () => {
  const calls = [];
  const descriptor = (connectionId, runtimeKey, accountRuntimeKey) => ({
    connectionId,
    provider: "openai",
    model: connectionId,
    runtimeKey,
    accountRuntimeKey,
    capabilities: {
      wireApi: "chat",
      imageInput: "unsupported",
      toolCalling: "supported",
      reasoning: "supported",
      region: "global",
      accounting: {
        authority: "provider",
        mode: "provider-defined",
        usageReadMethod: "provider-console",
        haraMayInferBillingFromTransportTokens: false,
        failoverPolicy: "authoritative-exhaustion-only",
      },
    },
  });
  const primary = {
    id: "openai",
    model: "primary",
    connection: descriptor("primary", "primary:model", "same-account"),
    async turn() {
      calls.push("primary");
      return { text: "", toolUses: [], stop: "error", errorMsg: "Invalid API key" };
    },
  };
  const sameAccount = {
    id: "openai",
    model: "other-model",
    connection: descriptor("same", "same:model", "same-account"),
    async turn() {
      calls.push("same-account");
      return { text: "wrong", toolUses: [], stop: "end" };
    },
  };
  const separateAccount = {
    id: "openai",
    model: "backup",
    connection: descriptor("backup", "backup:model", "separate-account"),
    async turn() {
      calls.push("separate-account");
      return { text: "authorized account recovered", toolUses: [], stop: "end" };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "what is the current status?" }], base(primary, {
    quiet: true,
    fallback: { providers: [sameAccount, separateAccount] },
  }));
  assert.equal(outcome.status, "completed");
  assert.deepEqual(calls, ["primary", "separate-account"]);
});

test("multiple ask_user calls in one model round are serialized and every tool_use is closed", async () => {
  let round = 0;
  let active = 0;
  let peak = 0;
  const asked = [];
  const provider = {
    id: "two-questions",
    model: "two-questions",
    async turn() {
      round += 1;
      return round === 1
        ? {
            text: "",
            toolUses: [
              { id: "q1", name: "ask_user", input: { question: "first?" } },
              { id: "q2", name: "ask_user", input: { question: "second?" } },
            ],
            stop: "tool_use",
          }
        : { text: "done", toolUses: [], stop: "end" };
    },
  };
  const history = [{ role: "user", content: "ask twice" }];
  const outcome = await runAgent(history, base(provider, {
    quiet: true,
    ctx: {
      cwd: process.cwd(),
      ask: async (question) => {
        active += 1;
        peak = Math.max(peak, active);
        asked.push(question);
        await tick(20);
        active -= 1;
        return `answer-${asked.length}`;
      },
    },
  }));
  assert.equal(outcome.status, "completed");
  assert.equal(peak, 1, "the single TUI prompt slot is never overwritten by parallel asks");
  assert.deepEqual(asked, ["first?", "second?"]);
  const toolRound = history.find((message) => message.role === "tool");
  assert.deepEqual(toolRound.results.map((result) => result.id), ["q1", "q2"]);
});

test("runShell cancellation terminates the owned foreground command", { skip: process.platform === "win32" }, async () => {
  const controller = new AbortController();
  const started = Date.now();
  const running = runShell("sleep 30", process.cwd(), "off", {
    timeout: 30_000,
    maxBuffer: 64 * 1024,
    signal: controller.signal,
  });
  const rejected = assert.rejects(running, /interrupted by agent run deadline or cancellation/);
  await tick(50);
  controller.abort();
  await rejected;
  assert.ok(Date.now() - started < 2_000, "abort does not wait for the command's own timeout");
});

test("tools receive the engine-owned identity of their concrete model call", async () => {
  let observedCallId;
  let turns = 0;
  const provider = {
    id: "tool-call-identity-fixture",
    model: "tool-call-identity-fixture",
    async turn() {
      turns += 1;
      return turns === 1
        ? { text: "", toolUses: [{ id: "provider-call-42", name: "call_identity_probe", input: {} }], stop: "tool_use" }
        : { text: "done", toolUses: [], stop: "end" };
    },
  };
  const outcome = await runAgent([{ role: "user", content: "check the call identity" }], base(provider, {
    quiet: true,
    extraTools: [{
      name: "call_identity_probe",
      description: "test-only engine identity probe",
      input_schema: { type: "object", properties: {} },
      kind: "read",
      async run(_input, context) {
        observedCallId = context.toolCallId;
        return "observed";
      },
    }],
  }));
  assert.equal(outcome.status, "completed");
  assert.equal(observedCallId, "provider-call-42");
});
