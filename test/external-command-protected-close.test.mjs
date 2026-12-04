import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { runExternalCommandCapture } from "../dist/external-sessions/process.js";
test("protected cancellation waits for physical close before policy cleanup", async () => {
  const controller = new AbortController(), child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
  let resolved = false;
  const pending = runExternalCommandCapture({ command: process.execPath, spawnProcess: () => child }, [], {
    signal: controller.signal, waitForClose: true, timeoutMs: 1000
  }).then(value => { resolved = true; return value; });
  controller.abort(); await new Promise(resolve => setImmediate(resolve)); assert.equal(resolved, false);
  child.emit("close", null, "SIGKILL");
  const result = await pending; assert.equal(result.ok, false); assert.equal(result.errorCode, "interrupted");
});
test("protected spawn errors retain the boundary until close", async () => {
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  let resolved = false;
  const pending = runExternalCommandCapture({ command: process.execPath, spawnProcess: () => child }, [], {
    waitForClose: true, timeoutMs: 1000
  }).then(value => { resolved = true; return value; });
  child.emit("error", Object.assign(new Error("fixture spawn failed"), { code: "ENOENT" }));
  await new Promise(resolve => setImmediate(resolve)); assert.equal(resolved, false);
  child.emit("close", -2); assert.equal((await pending).errorCode, "command_not_found");
});

test("late abort inside spawn cannot release protection before close listeners exist", async () => {
  const controller = new AbortController(), child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
  let finished = false;
  const pending = runExternalCommandCapture({ command: process.execPath, spawnProcess() { controller.abort(); return child; } }, [], {
    signal: controller.signal, waitForClose: true
  }).then(result => { finished = true; return result; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(finished, false);
  child.emit("close", null, "SIGKILL"); assert.equal((await pending).errorCode, "interrupted");
});

test("one-shot input waits for ownership and writes the full payload through EOF", async () => {
  const input = "文\\\n".repeat(60_000);
  const result = await runExternalCommandCapture({ command: process.execPath,
    onProcess(child) { return new Promise(resolve => child.stdout.once("data", resolve)); },
  }, ["-e", `const { text } = require("node:stream/consumers");
    process.stdout.write("ready\\n");
    text(process.stdin).then(value => { process.stdout.write(value); });
  `], { stdinOnce: input, waitForClose: true, timeoutMs: 5000 });
  assert.equal(result.ok, true);
  assert.equal(result.stdout, "ready\n" + input);
});

test("closed child stdin fails the attempt without exposing partial output or breaking the next launch", async () => {
  const result = await runExternalCommandCapture({ command: process.execPath,
    onProcess(child) { return new Promise(resolve => child.stdout.once("data", resolve)); },
  }, ["-e", `require("node:fs").closeSync(0); process.stdout.write("partial"); setTimeout(() => {}, 5000);`],
  { stdinOnce: "fixture private input", waitForClose: true, retainStdoutOnFailure: true, timeoutMs: 3000 });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "stdin_failed");
  assert.equal(result.stdout, "");
  const next = await runExternalCommandCapture({ command: process.execPath }, ["-e", "process.stdout.write('still running')"]);
  assert.equal(next.stdout, "still running");
});

test("aborting before process ownership sends no one-shot input", async () => {
  const controller = new AbortController(), child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
  let release;
  const pending = runExternalCommandCapture({ command: process.execPath, spawnProcess: () => child,
    onProcess() { return new Promise(resolve => { release = resolve; }); },
  }, [], { stdinOnce: "private input", signal: controller.signal, waitForClose: true });
  controller.abort();
  release();
  child.emit("close", null, "SIGKILL");
  assert.equal((await pending).errorCode, "interrupted");
  assert.equal(child.stdin.readableLength, 0);
});


test("governed native lifetime follows engine cancellation rather than the old whole-task timer", async () => {
  const controller = new AbortController();
  const completed = await runExternalCommandCapture({ command: process.execPath }, ["-e", "setTimeout(() => process.stdout.write('fixture complete'), 400)"], {
    signal: controller.signal, governedDeadline: true, waitForClose: true, timeoutMs: 250,
  });
  assert.equal(completed.ok, true); assert.match(completed.stdout, /fixture complete/);
  const stop = new AbortController();
  const pending = runExternalCommandCapture({ command: process.execPath }, ["-e", "setTimeout(() => {}, 5000)"], {
    signal: stop.signal, governedDeadline: true, waitForClose: true, timeoutMs: 250,
  });
  setTimeout(() => stop.abort(), 350);
  assert.equal((await pending).errorCode, "interrupted");
});
