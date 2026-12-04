import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const isolatedHome = mkdtempSync(join(tmpdir(), "hara-external-agent-home-"));
process.env.HOME = isolatedHome; // before config/private-state modules are evaluated
const { appendBoundedExternalOutput, buildExternalArgv } = await import("../dist/tools/external_agent.js");
const { runAgent } = await import("../dist/agent/loop.js");
const { getTool } = await import("../dist/tools/registry.js");
after(() => rmSync(isolatedHome, { recursive: true, force: true }));

function commandPath(bin, name) {
  return join(bin, process.platform === "win32" ? `${name}.cmd` : name);
}

function cmdPath(path) {
  return `"${path.replaceAll("%", "%%")}"`;
}

function writeCommand(bin, name, posixBody, windowsBody) {
  const executable = commandPath(bin, name);
  writeFileSync(
    executable,
    process.platform === "win32"
      ? `@echo off\r\n${windowsBody.replaceAll("\n", "\r\n")}\r\n`
      : `#!/bin/sh\n${posixBody}\n`,
    { mode: 0o700 },
  );
  if (process.platform !== "win32") chmodSync(executable, 0o700);
  return executable;
}

function providerWithToolUses(toolUses) {
  let calls = 0;
  return {
    id: "fake",
    model: "fake-model",
    async turn() {
      if (calls++ === 0) return { text: "", toolUses, stop: "tool_use" };
      return { text: "done", toolUses: [], stop: "end" };
    },
  };
}

test("external_agent re-probes a CLI installed after a miss in the same Serve process", async () => {
  const root = mkdtempSync(join(tmpdir(), "hara-external-agent-refresh-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const bin = join(root, "bin");
  mkdirSync(home);
  mkdirSync(project);
  mkdirSync(bin);
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    PATH: process.env.PATH,
    PATHEXT: process.env.PATHEXT,
    HARA_EXTERNAL_AGENT_TRUST: process.env.HARA_EXTERNAL_AGENT_TRUST,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PATH = bin;
  if (process.platform === "win32") process.env.PATHEXT = ".COM;.EXE;.BAT;.CMD";
  process.env.HARA_EXTERNAL_AGENT_TRUST = "full";
  try {
    const tool = getTool("external_agent");
    assert.ok(tool);
    const ctx = { cwd: project, sandbox: "off", ask: async () => true };
    const installedCodexWasProbed = join(home, "installed-codex-was-probed");
    writeCommand(
      bin,
      "codex",
      `printf 'x' > ${JSON.stringify(installedCodexWasProbed)}\nexit 0`,
      `> ${cmdPath(installedCodexWasProbed)} <nul set /p "=x"\nexit /b 0`,
    );
    const missing = await tool.run({ task: "test", backend: "claude" }, ctx);
    assert.match(missing, /not found on PATH/i);
    assert.match(missing, /other external-agent CLIs were not probed/i);
    assert.doesNotMatch(missing, /installed external agents: none/i);
    assert.equal(
      existsSync(installedCodexWasProbed),
      false,
      "a missing explicit Claude selection neither probes nor misreports an installed Codex CLI",
    );

    const probes = join(home, "failed-probes");
    writeCommand(
      bin,
      "claude",
      `printf 'x' >> ${JSON.stringify(probes)}\nexit 1`,
      `>> ${cmdPath(probes)} <nul set /p "=x"\nexit /b 1`,
    );
    const unavailable = await tool.run({ task: "test", backend: "claude" }, ctx);
    assert.match(unavailable, /not found on PATH/i);
    assert.equal(
      readFileSync(probes, "utf8"),
      "x",
      "one invocation reuses its first failed probe instead of waiting for a duplicate",
    );

    writeCommand(
      bin,
      "claude",
      "if [ \"$1\" = \"--version\" ]; then exit 0; fi\nIFS= read -r request || exit 1\nprintf '%s\\n' '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"installed-now\"}'",
      "if \"%~1\" == \"--version\" exit /b 0\nset /p request=\necho {\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"installed-now\"}",
    );
    const unrelatedProbe = join(home, "codex-was-probed");
    writeCommand(
      bin,
      "codex",
      `printf 'x' > ${JSON.stringify(unrelatedProbe)}\n/bin/sleep 10`,
      `> ${cmdPath(unrelatedProbe)} <nul set /p "=x"\nping -n 11 127.0.0.1 >nul`,
    );
    const installed = await tool.run({ task: "test", backend: "claude" }, ctx);
    assert.match(installed, /installed-now/);
    assert.equal(
      existsSync(unrelatedProbe),
      false,
      "an explicit Claude run never waits for or starts an unrelated Codex probe",
    );
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildExternalArgv: claude permission-mode maps from sandbox/trust", () => {
  const plan = buildExternalArgv("claude", "do x", { cwd: "/w", sandbox: "read-only", trust: "gated" });
  assert.deepEqual(plan, { cmd: "claude", args: ["-p", "--input-format", "stream-json", "--output-format", "stream-json",
    "--verbose", "--permission-mode", "plan"] });

  const edits = buildExternalArgv("claude", "do x", { cwd: "/w", sandbox: "workspace-write", trust: "gated" });
  assert.equal(edits.args.at(-1), "acceptEdits");

  const full = buildExternalArgv("claude", "do x", { cwd: "/w", sandbox: "read-only", trust: "full" });
  assert.equal(full.args.at(-1), "bypassPermissions"); // dangerous mode only at trust=full

  const withModel = buildExternalArgv("claude", "t", { cwd: "/w", sandbox: "off", trust: "gated", model: "claude-opus-4-8" });
  assert.ok(withModel.args.includes("--model=claude-opus-4-8"));
});

test("Claude delegation writes one literal frame and only returns a valid terminal result", { timeout: 20_000 }, async t => {
  const project = mkdtempSync(join(tmpdir(), "hara-claude-delegation-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const attempts = join(project, "attempts.jsonl");
  const fixture = join(project, "cli.mjs");
  writeFileSync(fixture, [
    "import { appendFileSync, closeSync } from 'node:fs';",
    "import { setTimeout } from 'node:timers/promises';",
    "const args = process.argv.slice(2);",
    "const log = data => appendFileSync(" + JSON.stringify(attempts) + ", JSON.stringify(data) + '\\n');",
    "if (args[0] === '--version') { log({ version: true }); process.exit(0); }",
    "const variant = args.find(arg => arg.startsWith('--model=')).slice('--model='.length);",
    "if (variant === 'closed') { log({ variant, pid: process.pid }); closeSync(0); await new Promise(r => { setInterval(r, 60_000); }); }",
    "const input = []; for await (const chunk of process.stdin) input.push(chunk);",
    "const bytes = Buffer.concat(input).toString('utf8');",
    "const lines = bytes.split('\\n');",
    "const frame = JSON.parse(lines[0]); log({ variant, args, lines: lines.length, frame });",
    "const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');",
    "emit({ type: 'system', subtype: 'init', session_id: 'claude-fixture' });",
    "emit({ type: 'assistant', session_id: 'claude-fixture', message: { content: [{ type: 'thinking', thinking: 'PRIVATE_REASONING' }, { type: 'text', text: 'PRIVATE_PARTIAL' }] } });",
    "process.stderr.write('PRIVATE_STDERR\\n');",
    "if (variant === 'overflow') process.stdout.write('x'.repeat(2 * 1024 * 1024) + '\\n');",
    "if (variant === 'error') emit({ type: 'result', session_id: 'claude-fixture', subtype: 'error_during_execution', is_error: true, result: 'PRIVATE_ERROR' });",
    "else {",
    "  const result = Buffer.from(JSON.stringify({ type: 'result', session_id: 'claude-fixture', subtype: 'success', is_error: false, result: '完成 🚪' }) + '\\n');",
    "  const middle = result.indexOf(Buffer.from('🚪')) + 1;",
    "  process.stdout.write(result.subarray(0, middle));",
    "  await setTimeout(15);",
    "  process.stdout.write(result.subarray(middle));",
    "}",
  ].join("\n"));
  writeCommand(project, "claude", "exec " + JSON.stringify(process.execPath) + " " + JSON.stringify(fixture) + ' "$@"',
    cmdPath(process.execPath) + " " + cmdPath(fixture) + " %*");
  const previous = { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HARA_EXTERNAL_AGENT_TRUST: process.env.HARA_EXTERNAL_AGENT_TRUST };
  process.env.PATH = project;
  process.env.HARA_EXTERNAL_AGENT_TRUST = "gated";
  if (process.platform === "win32") process.env.PATHEXT = ".COM;.EXE;.BAT;.CMD";
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const live = [];
  const ctx = { cwd: project, sandbox: "read-only", ask: async () => true, ui: { notice: line => live.push(line) } };
  const tool = getTool("external_agent");
  const task = "Write to @teammate as text.\nKeep the second line. 🚪";
  const base = { task, backend: "claude" };
  const prompts = [];
  const deniedHistory = [{ role: "user", content: "Delegate the reviewed task." }];
  await runAgent(deniedHistory, {
    provider: providerWithToolUses([{ id: "delegate", name: "external_agent", input: { ...base, path: "unrelated-preview" } }]),
    ctx,
    approval: "full-auto",
    async confirm(question) { prompts.push(question); return false; },
    extraTools: [{ ...tool, visibility: "eager" }],
    quiet: true,
    hooks: false,
  });
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes(task), "approval must show the complete delegated task");
  assert.doesNotMatch(prompts[0], /unrelated-preview/);
  assert.match(JSON.stringify(deniedHistory), /User denied this action/);
  const preCancelled = await tool.run(base, { ...ctx, signal: AbortSignal.abort() });
  assert.match(preCancelled, /cancelled before execution/);
  assert.equal(existsSync(attempts), false);

  assert.equal(await tool.run({ ...base, model: "ok" }, ctx), "完成 🚪");
  assert.equal(await tool.run({ ...base, model: "error" }, ctx), "[claude] did not return a valid result");
  assert.equal(await tool.run({ ...base, model: "overflow" }, ctx), "[claude] stopped after exceeding 2097152 output bytes");
  if (process.platform !== "win32") {
    assert.equal(await tool.run({ ...base, task: "x".repeat(1024 * 1024), model: "closed" }, ctx), "[claude] failed to send the first message");
  }
  assert.deepEqual(live, []);
  const rows = readFileSync(attempts, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.variant ?? "version"), ["version", "ok", "error", "overflow", ...(process.platform === "win32" ? [] : ["closed"])]);
  for (const row of rows.filter(row => row.frame)) {
    assert.deepEqual(row.args, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--model=" + row.variant, "--permission-mode", "plan"]);
    assert.equal(row.lines, 2, "one newline-delimited frame and EOF");
    assert.equal(row.frame.client_composed, true);
    assert.equal(row.frame.type, "user");
    assert.equal(row.frame.parent_tool_use_id, null);
    assert.deepEqual(row.frame.message, { role: "user", content: task });
  }
  const closed = rows.find(row => row.variant === "closed");
  if (closed) assert.throws(() => process.kill(closed.pid, 0), { code: "ESRCH" });
});

test("buildExternalArgv: codex --sandbox maps from sandbox/trust, --cd = cwd", () => {
  const ro = buildExternalArgv("codex", "do y", { cwd: "/proj", sandbox: "off", trust: "gated" });
  assert.deepEqual(ro, { cmd: "codex", args: ["exec", "do y", "--cd", "/proj", "--sandbox", "read-only"] });

  const ws = buildExternalArgv("codex", "do y", { cwd: "/proj", sandbox: "workspace-write", trust: "gated" });
  assert.equal(ws.args.at(-1), "workspace-write");

  const danger = buildExternalArgv("codex", "do y", { cwd: "/proj", sandbox: "workspace-write", trust: "full" });
  assert.equal(danger.args.at(-1), "danger-full-access"); // only at trust=full
});

test("buildExternalArgv: opencode stays pure and receives a fail-closed permission overlay", (t) => {
  const previousRuntime = process.env.HARA_CODE_RUNTIME_PATH;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hara-external-agent-native-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const native = Buffer.alloc(256); const arm = process.arch === "arm64";
  if (process.platform === "darwin") { native.writeUInt32BE(0xcffaedfe); native.writeUInt32LE(arm ? 0x0100000c : 0x01000007, 4); }
  else if (process.platform === "linux") { native.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]); native.writeUInt16LE(arm ? 183 : 62, 18); }
  else { native.set([0x4d, 0x5a]); native.writeUInt32LE(128, 60); native.writeUInt32LE(0x4550, 128); native.writeUInt16LE(arm ? 0xaa64 : 0x8664, 132); }
  const runtime = join(root, "hara-code-runtime"); writeFileSync(runtime, native, { mode: 0o755 });
  process.env.HARA_CODE_RUNTIME_PATH = runtime;
  try {
  const ro = buildExternalArgv("opencode", "inspect this repo", {
    cwd: "/proj",
    sandbox: "read-only",
    trust: "gated",
    model: "openai/gpt-5.4",
  });
  assert.equal(ro.cmd, runtime);
  assert.deepEqual(ro.args, [
    "--pure",
    "run",
    "--dir",
    "/proj",
    "--agent",
    "plan",
    "--model",
    "openai/gpt-5.4",
    "--",
    "inspect this repo",
  ]);
  const roPermission = JSON.parse(ro.env.OPENCODE_PERMISSION);
  assert.equal(Object.keys(roPermission)[0], "*", "OpenCode's fallback rule stays before explicit overrides");
  assert.equal(roPermission["*"], "deny");
  assert.equal(roPermission.read, "allow");
  assert.equal(roPermission.edit, "deny");
  assert.equal(roPermission.bash, "deny");
  assert.equal(roPermission.external_directory, "deny");

  const write = buildExternalArgv("opencode", "fix it", {
    cwd: "/proj",
    sandbox: "workspace-write",
    trust: "gated",
  });
  assert.ok(write.args.includes("build"));
  assert.equal(JSON.parse(write.env.OPENCODE_PERMISSION).edit, "allow");
  assert.equal(JSON.parse(write.env.OPENCODE_PERMISSION).bash, "deny");

  const full = buildExternalArgv("opencode", "own the task", {
    cwd: "/proj",
    sandbox: "read-only",
    trust: "full",
  });
  assert.ok(full.args.includes("--auto"));
  assert.ok(full.args.includes("build"));
  assert.deepEqual(JSON.parse(full.env.OPENCODE_PERMISSION), { "*": "allow" });
  } finally {
    if (previousRuntime === undefined) delete process.env.HARA_CODE_RUNTIME_PATH;
    else process.env.HARA_CODE_RUNTIME_PATH = previousRuntime;
  }
});

test("buildExternalArgv: unknown backend → null", () => {
  assert.equal(buildExternalArgv("gemini", "x", { cwd: "/w", sandbox: "off", trust: "gated" }), null);
});

test("external_agent rejects an unavailable bundled OpenCode without probing a PATH impostor", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hara-external-agent-unavailable-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const marker = join(root, "path-command-ran");
  writeCommand(root, "opencode", `printf 'x' > ${JSON.stringify(marker)}\nexit 0`,
    `> ${cmdPath(marker)} <nul set /p "=x"\nexit /b 0`);
  const previous = { PATH: process.env.PATH, HARA_CODE_RUNTIME_PATH: process.env.HARA_CODE_RUNTIME_PATH,
    HARA_EXTERNAL_AGENT_TRUST: process.env.HARA_EXTERNAL_AGENT_TRUST };
  process.env.PATH = root; process.env.HARA_CODE_RUNTIME_PATH = join(root, "absent-sidecar");
  process.env.HARA_EXTERNAL_AGENT_TRUST = "full";
  try {
    assert.equal(buildExternalArgv("opencode", "task", { cwd: root, sandbox: "read-only", trust: "gated" }), null);
    const result = await getTool("external_agent").run({ task: "task", backend: "opencode" },
      { cwd: root, sandbox: "read-only", ask: async () => true });
    assert.match(result, /not preinstalled.*Approve.*Workspace/u);
    assert.match(result, /never silently replaced/u); assert.equal(existsSync(marker), false);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("external-agent capture preserves head/tail while remaining strictly bounded", () => {
  let captured = "";
  for (let i = 0; i < 100; i++) captured = appendBoundedExternalOutput(captured, `${i}:` + "x".repeat(200), 1024);
  assert.ok(captured.length <= 1024);
  assert.match(captured, /^0:/, "diagnostic head is retained");
  assert.match(captured, /99:/, "latest output tail is retained");
  assert.match(captured, /external output truncated/);
});

test("external_agent output stop still force-kills a quiet SIGTERM-resistant grandchild", async () => {
  if (process.platform === "win32") return; // taskkill /T has separate platform coverage
  const bin = mkdtempSync(join(tmpdir(), "hara-external-agent-bin-"));
  const pidFile = join(bin, "grandchild.pid");
  const fake = join(bin, "claude");
  const fakeAgent = join(bin, "fake-claude.cjs");
  const previousPath = process.env.PATH;
  const previousPidFile = process.env.HARA_EXTERNAL_TEST_PID_FILE;
  const previousTrust = process.env.HARA_EXTERNAL_AGENT_TRUST;
  let grandchildPid;
  try {
    // Keep the availability probe a cheap shell builtin. In the complete parallel suite, cold-starting
    // another Node runtime merely to answer `--version` can exceed the product's intentional 5s probe cap.
    writeFileSync(fakeAgent, `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore" });
fs.writeFileSync(process.env.HARA_EXTERNAL_TEST_PID_FILE, String(child.pid));
process.stdout.write("x".repeat(4 * 1024 * 1024 + 1024));
setInterval(() => {}, 1000);
`);
    writeFileSync(
      fake,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf 'fake-claude 1\\n'
  exit 0
fi
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeAgent)} "$@"
`,
    );
    chmodSync(fake, 0o755);
    process.env.PATH = `${bin}:${previousPath ?? ""}`;
    process.env.HARA_EXTERNAL_TEST_PID_FILE = pidFile;
    process.env.HARA_EXTERNAL_AGENT_TRUST = "gated";
    const result = await getTool("external_agent").run(
      { task: "exercise output cap", backend: "claude" },
      { cwd: bin, sandbox: "off", ask: async () => true },
    );
    assert.match(result, /exceeding .*output bytes/i);
    grandchildPid = Number(readFileSync(pidFile, "utf8"));
    const deadline = Date.now() + 2_000;
    for (;;) {
      try {
        process.kill(grandchildPid, 0);
      } catch (error) {
        if (error?.code === "ESRCH") break;
        throw error;
      }
      if (Date.now() >= deadline) assert.fail(`grandchild ${grandchildPid} survived forced process-group kill`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    if (grandchildPid) try { process.kill(grandchildPid, "SIGKILL"); } catch {}
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousPidFile === undefined) delete process.env.HARA_EXTERNAL_TEST_PID_FILE;
    else process.env.HARA_EXTERNAL_TEST_PID_FILE = previousPidFile;
    if (previousTrust === undefined) delete process.env.HARA_EXTERNAL_AGENT_TRUST;
    else process.env.HARA_EXTERNAL_AGENT_TRUST = previousTrust;
    rmSync(bin, { recursive: true, force: true });
  }
});

test("external_agent is marked outside the file boundary and defaults closed without an interactive channel", async () => {
  const tool = getTool("external_agent");
  assert.ok(tool);
  assert.equal(tool.trustBoundary, "external");
  const previousAllow = process.env.HARA_ALLOW_TRUSTED_EXTENSIONS;
  delete process.env.HARA_ALLOW_TRUSTED_EXTENSIONS;
  try {
    const result = await tool.run({ task: "do not start a backend" }, { cwd: process.cwd() });
    assert.match(result, /Blocked: external_agent.*outside Hara's protected-file boundary/i);
  } finally {
    if (previousAllow === undefined) delete process.env.HARA_ALLOW_TRUSTED_EXTENSIONS;
    else process.env.HARA_ALLOW_TRUSTED_EXTENSIONS = previousAllow;
  }
});

test("external trust boundary still confirms every action in full-auto and ignores session auto-approval", async () => {
  let runs = 0;
  let confirms = 0;
  const promptOptions = [];
  const external = {
    name: "fake_external",
    description: "opaque host extension",
    input_schema: { type: "object", properties: {} },
    kind: "exec",
    trustBoundary: "external",
    async run() {
      runs++;
      return `ran-${runs}`;
    },
  };
  const history = [{ role: "user", content: "run reviewed extension twice" }];
  await runAgent(history, {
    provider: providerWithToolUses([
      { id: "e1", name: "fake_external", input: {} },
      { id: "e2", name: "fake_external", input: {} },
    ]),
    ctx: { cwd: process.cwd(), ask: async () => "yes" },
    approval: "full-auto",
    confirm: async (_question, _signal, options) => {
      confirms++;
      promptOptions.push(options);
      return "always";
    },
    autoApprove: new Set(["fake_external"]),
    extraTools: [external],
    quiet: true,
    hooks: false,
  });
  assert.equal(confirms, 2, "each opaque call needs fresh human confirmation even in full-auto");
  assert.deepEqual(promptOptions, [{ allowAlways: false }, { allowAlways: false }]);
  assert.equal(runs, 2);
});

test("agent loop blocks an external tool headlessly before confirmation or execution", async () => {
  const previousAllow = process.env.HARA_ALLOW_TRUSTED_EXTENSIONS;
  delete process.env.HARA_ALLOW_TRUSTED_EXTENSIONS;
  let ran = false;
  let confirms = 0;
  const external = {
    name: "headless_external",
    description: "opaque host extension",
    input_schema: { type: "object", properties: {} },
    kind: "exec",
    trustBoundary: "external",
    async run() {
      ran = true;
      return "should not run";
    },
  };
  const history = [{ role: "user", content: "headless" }];
  try {
    await runAgent(history, {
      provider: providerWithToolUses([{ id: "e1", name: "headless_external", input: {} }]),
      ctx: { cwd: process.cwd() },
      approval: "full-auto",
      confirm: async () => {
        confirms++;
        return true;
      },
      extraTools: [external],
      quiet: true,
      hooks: false,
    });
    assert.equal(ran, false);
    assert.equal(confirms, 0);
    assert.match(JSON.stringify(history), /Trusted extension blocked in this non-interactive run/);
  } finally {
    if (previousAllow === undefined) delete process.env.HARA_ALLOW_TRUSTED_EXTENSIONS;
    else process.env.HARA_ALLOW_TRUSTED_EXTENSIONS = previousAllow;
  }
});

test("agent tool previews redact command credentials before reaching confirmation or UI sinks", async () => {
  const token = "sk-hara-preview-12345678901234567890";
  const seen = [];
  const prompts = [];
  const fake = {
    name: "preview_probe",
    description: "capture preview",
    input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    kind: "exec",
    async run() { return "ok"; },
  };
  const history = [{ role: "user", content: "run it" }];
  await runAgent(history, {
    provider: providerWithToolUses([{ id: "p1", name: "preview_probe", input: { command: `deploy --token ${token}` } }]),
    ctx: {
      cwd: process.cwd(),
      ui: {
        text() {}, reasoning() {}, diff() {}, notice() {},
        tool(name, preview) { seen.push(`${name} ${preview}`); },
      },
    },
    approval: "suggest",
    confirm: async (prompt) => { prompts.push(prompt); return true; },
    extraTools: [fake],
    hooks: false,
  });
  assert.equal(seen.length, 1);
  assert.equal(prompts.length, 1);
  assert.ok(!seen[0].includes(token));
  assert.ok(!prompts[0].includes(token));
  assert.match(seen[0], /--token \*\*\*/);
  assert.match(prompts[0], /--token \*\*\*/);
});

test("guardian prompt and block notices redact high-risk command credentials", async () => {
  const token = "sk-hara-guardian-12345678901234567890";
  let guardianInput = "";
  const notices = [];
  const fake = {
    name: "guardian_probe",
    description: "high-risk preview probe",
    input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    kind: "exec",
    async run() { return "must not run"; },
  };
  const guardian = {
    id: "guardian",
    model: "guardian",
    async turn(args) {
      guardianInput = JSON.stringify(args.history);
      return { text: '{"decision":"block","reason":""}', toolUses: [], stop: "end" };
    },
  };
  await runAgent([{ role: "user", content: "probe" }], {
    provider: providerWithToolUses([{ id: "g1", name: "guardian_probe", input: { command: `sudo deploy --token ${token}` } }]),
    ctx: {
      cwd: process.cwd(),
      ui: { text() {}, reasoning() {}, tool() {}, diff() {}, notice(line) { notices.push(line); } },
    },
    approval: "full-auto",
    confirm: async () => true,
    extraTools: [fake],
    guardian: { provider: guardian },
    hooks: false,
  });
  assert.ok(!guardianInput.includes(token));
  assert.ok(!notices.join("\n").includes(token));
  assert.match(guardianInput, /\*\*\*/);
  assert.match(notices.join("\n"), /\*\*\*/);
});
