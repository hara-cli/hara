import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexWorkCommandObserver, presentWorkCommand, WORKSPACE_CHAT_WORK_HIDDEN,
  workCommandEndsInReport, workCommandRequest } from "../dist/workspace/chat-work-commands.js";
import { captureWorkspaceProjectIdentity } from "../dist/workspace/run-binding.js";
import { RuntimeStageRecorder } from "../dist/workspace/runtime-stage-events.js";

const wire = JSON.parse(fs.readFileSync(new URL("./fixtures/codex-command-run-v0.173.0.json", import.meta.url), "utf8"));
const started = pair => pair[0].params.item;
const ended = pair => pair[1].params.item;
const observe = (tracker, pair) => {
  tracker.observe("item/started", started(pair));
  tracker.observe("item/completed", ended(pair));
};

function fixture(t, request) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-command-card-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = captureWorkspaceProjectIdentity(root);
  const recorder = new RuntimeStageRecorder({ workspaceId: "ws_" + randomUUID(), resourceGeneration: randomUUID(),
    agentId: "ag_" + randomUUID(), sessionId: randomUUID(), runId: randomUUID(), attemptId: randomUUID(), historyStart: 0 },
  { id: "codex", version: "0.173.0", loginSource: "isolated", model: null, effort: null });
  const present = (cwd, command, source) => presentWorkCommand(project, cwd, command, source, workCommandRequest(request), ["opaque-fixture-value"]);
  return { root, recorder, present, tracker: new CodexWorkCommandObserver(recorder, present),
    fixturePair(index, overrides = {}) {
      return wire.frames.slice(index * 2, index * 2 + 2).map(frame => ({
        ...frame, params: { ...frame.params, item: { ...frame.params.item, cwd: root, ...overrides } },
      }));
    } };
}

test("real App Server wrapper discloses only the explicitly requested command with matching stage evidence", t => {
  const f = fixture(t, "執行 \x60ls -a\x60");
  [0, 1, 2].forEach(index => observe(f.tracker, f.fixturePair(index)));
  const cards = f.tracker.finish(true).map(row => row.card);
  f.recorder.finish("completed");
  assert.deepEqual(cards, [{ startSeq: 5, cmd: "ls -a", dir: ".", copyable: true, end: "exit", exit: 0, show: true }]);
  assert.equal(workCommandEndsInReport(cards[0], f.recorder.snapshot()), true);
  assert.equal(workCommandEndsInReport({ ...cards[0], exit: 1 }, f.recorder.snapshot()), false);
});

test("W2 preserves the last failure, fills the other two slots by actual start order, and pairs out-of-order ends", t => {
  const f = fixture(t, "Run \x60pwd\x60");
  const requests = [0, 1, 2, 3].map(i => f.fixturePair(0, { id: "req-" + i }));
  const failure = f.fixturePair(1);
  const pairs = [...requests, failure];
  for (const pair of pairs) f.tracker.observe("item/started", started(pair));
  for (const pair of pairs.reverse()) f.tracker.observe("item/completed", ended(pair));
  const cards = f.tracker.finish(true).map(row => row.card);
  f.recorder.finish("completed");
  assert.deepEqual(cards.map(row => [row.startSeq, row.cmd, row.exit]), [[1, "pwd", 0], [2, "pwd", 0], [5, "false", 1]]);
  assert.ok(cards.every(row => workCommandEndsInReport(row, f.recorder.snapshot())));
  assert.equal(f.recorder.snapshot().events.filter(event => event.kind === "tool_call" && event.phase === "end").length, 5);
});

test("a successful retry suppresses the earlier failure even when the command was requested", t => {
  const f = fixture(t, "执行 \x60pwd\x60");
  const first = f.fixturePair(0);
  ended(first).status = "failed";
  ended(first).exitCode = 2;
  observe(f.tracker, first);
  observe(f.tracker, f.fixturePair(0, { id: "retry" }));
  assert.deepEqual(f.tracker.finish(true).map(({ card }) => [card.cmd, card.exit]), [["pwd", 0]]);
});

for (const [name, add] of [
  ["later unfinished start", (f, tracker) => tracker.observe("item/started", started(f.fixturePair(0)))],
  ["orphan terminal", (f, tracker) => tracker.observe("item/completed", ended(f.fixturePair(0)))],
  ["contradictory terminal", (f, tracker) => tracker.observe("item/completed", { ...ended(f.fixturePair(1)), status: "completed", exitCode: 0 })],
  ["nonnumeric terminal", (f, tracker) => {
    const pair = f.fixturePair(0);
    tracker.observe("item/started", started(pair));
    tracker.observe("item/completed", { ...ended(pair), exitCode: -1 });
  }],
  ["malformed command", (_f, tracker) => tracker.observe("item/started", { type: "commandExecution", id: "malformed" })],
]) {
  test("W2 cannot assert final failure after " + name, t => {
    const f = fixture(t);
    observe(f.tracker, f.fixturePair(1));
    add(f, f.tracker);
    assert.deepEqual(f.tracker.finish(true), []);
  });
}

test("duplicate frames count once, denied shell requests do not count, and native exit codes stay numeric", t => {
  const f = fixture(t);
  const failure = f.fixturePair(1);
  ended(failure).exitCode = 124;
  observe(f.tracker, failure);
  observe(f.tracker, failure);
  const declined = f.fixturePair(0);
  ended(declined).status = "declined";
  ended(declined).exitCode = -1;
  observe(f.tracker, declined);
  assert.deepEqual(f.tracker.finish(true).map(({ card }) => [card.end, card.exit]), [["exit", 124]]);
  assert.equal(f.recorder.snapshot().events.filter(event => event.phase === "end").length, 1);
});

test("R2 exact user input rejects confusables, multiline, quotes, recaps, changed order or case", t => {
  for (const message of [
    "執行 ｀npm test｀", "Ｒｕｎ \x60npm test\x60", "Run \u02b5npm test\u02b5",
    "Run \x60npm test\x60\n", "Notes\nRun \x60npm test\x60", "\x60\x60\x60\nRun \x60npm test\x60\n\x60\x60\x60",
    "> Run \x60npm test\x60", "「執行 \x60npm test\x60」", "You asked me to Run \x60npm test\x60",
    "Approved", "I approve Run \x60npm test\x60",
  ]) assert.equal(workCommandRequest(message), undefined, message);
  const f = fixture(t, "Run \x60ls -l -a\x60");
  assert.equal(f.present(f.root, "ls -l -a", "unifiedExecStartup")?.requested, true);
  assert.equal(f.present(f.root, "ls -a -l", "unifiedExecStartup")?.requested, false);
  const upper = fixture(t, "Run \x60PWD\x60");
  assert.equal(upper.present(upper.root, "pwd", "unifiedExecStartup")?.requested, false);
});

test("R4 only exposes proven arguments, censors credentials and disables copy for transformations", t => {
  const f = fixture(t), child = join(f.root, "src");
  fs.mkdirSync(child);
  fs.writeFileSync(join(child, "note"), "");
  fs.writeFileSync(join(f.root, ".env"), "");
  assert.equal(f.present(child, "ls note", "unifiedExecStartup")?.dir, "src");
  assert.equal(f.present(f.root, "npm test -- src/note", "unifiedExecStartup")?.copyable, true);
  fs.symlinkSync(child, join(f.root, "alias"), process.platform === "win32" ? "junction" : "dir");
  assert.equal(f.present(join(f.root, "alias"), "pwd", "unifiedExecStartup"), undefined);
  for (const command of ["ls /etc", "ls ~", "ls ..", "ls alias/note", "ls .env", "ls src/*", "ls $VAR",
    "ls > src/note", "ls | pwd", "ls; pwd", "git arbitrary src/note", "ls %2Ftmp", "ls src/../src"]) {
    assert.equal(f.present(f.root, command, "unifiedExecStartup"), undefined, command);
  }
  for (const command of ["tool -pXXXX", "tool --password a", "tool --token=a", "TOKEN=a tool", "tool Authorization: abc",
    "tool https://user:pass@example.invalid", "tool github_pat_AAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    "tool opaque-fixture-value"]) {
    const projected = f.present(f.root, command, "unifiedExecStartup");
    assert.equal(projected?.cmd, WORKSPACE_CHAT_WORK_HIDDEN, command);
    assert.equal(projected.copyable, false);
  }
  assert.equal(f.present(f.root, WORKSPACE_CHAT_WORK_HIDDEN, "unifiedExecStartup")?.cmd, "HIDDEN");
  assert.equal(f.present(f.root, WORKSPACE_CHAT_WORK_HIDDEN, "unifiedExecStartup")?.copyable, false);
  const name = "檔".repeat(32);
  fs.writeFileSync(join(f.root, name), "");
  const truncated = f.present(f.root, "ls" + (" " + name).repeat(7), "unifiedExecStartup");
  assert.equal(Array.from(truncated.cmd).length, 200);
  assert.equal(truncated.cmd.at(-1), "…");
  assert.equal(truncated.copyable, false);
});
