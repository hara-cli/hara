import fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { claudeCliMcpFixture } from "./claude-cli-mcp.mjs";

export const CAPABILITY = "workspace.runtime.claude-outcome.v1";
export const LIVE_TRACE = "workspace.live-trace.v1";
export const SUPPLEMENT = "workspace.session.claude-supplement.v1";
export const darwin = process.platform === "darwin" ? undefined : "requires macOS Seatbelt";
export const settled = view => ["completed", "blocked", "cancelled"].includes(view.conversation.state);
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function fakeClaude() {
  const fs = await import("node:fs"), { join, dirname, basename } = await import("node:path");
  const { spawn, execFileSync } = await import("node:child_process");
  const { createHash } = await import("node:crypto");
  const args = process.argv.slice(2), command = process.argv[1];
  if (args.includes("--version")) { console.log("2.1.336 (Claude Code)"); return; }
  if (args.includes("--help")) { console.log("--effort <level> (low, medium, high)"); return; }
  const { mode, networkProbe } = JSON.parse(fs.readFileSync(command + ".mode.json", "utf8"));
  const started = Date.now(), auth = args[0] !== "-p", cwd = process.cwd();
  const home = process.env.HOME, project = join(cwd, "probe-project-write"), keychain = join(home, "Library/Keychains/probe-write");
  const authFile = join(home, ".claude/.credentials.json"), tmp = process.env.CLAUDE_CODE_TMPDIR;
  const probeName = basename(dirname(home)) + ".probe";
  const notes = { keys: Object.keys(process.env).sort(), home, cwd, argsSafe: null, started, tmp, pid: process.pid,
    tokenPresent: Boolean(process.env.HARA_WORKSPACE_MCP_TOKEN), pluginsPresent: Boolean(process.env.CLAUDE_CODE_PLUGIN_DIRS),
    proxy: process.env.HTTPS_PROXY ?? null };
  const separate = new Set(["TEMP", "TMP", "TMPDIR", "SQLITE_TMPDIR", "CLAUDE_CODE_TMPDIR", "HARA_WORKSPACE_MCP_TOKEN"]);
  notes.sharedEnvSha = createHash("sha256").update(JSON.stringify(notes.keys.filter(key => !separate.has(key))
    .map(key => [key, process.env[key]]))).digest("hex");
  if (auth) {
    notes.argsSafe = args.length === 7 && args.join("\0") === [
      "--setting-sources", "", "--settings", '{"disableAllHooks":true,"sandbox":{"enabled":false}}', "auth", "status", "--json",
    ].join("\0");
    const denied = file => {
      try { fs.writeFileSync(file, "fixture"); return false; } catch (error) { return ["EPERM", "EACCES"].includes(error.code); }
    };
    notes.deniesProject = denied(project); notes.deniesCredentials = denied(authFile); notes.deniesKeychains = denied(keychain);
    notes.readsCredentials = fs.readFileSync(authFile, "utf8") === "synthetic fixture";
    if (networkProbe) {
      try { await fetch(networkProbe); notes.deniesNetwork = false; }
      catch { notes.deniesNetwork = true; }
    }
    fs.writeFileSync(join(tmp, probeName), JSON.stringify(notes));
    if (mode === "timeout" || mode === "cancel") {
      const child = spawn(process.execPath, ["-e", 'const fs = require("node:fs");const child = require("node:child_process").spawn("/bin/sleep", ["25"], { stdio: "ignore" });fs.writeFileSync(process.argv[1], JSON.stringify([process.pid, child.pid]));setTimeout(() => {}, 25000);',
        join(tmp, probeName + ".descendants")], { stdio: "ignore" });
      child.unref();
      await new Promise(resolve => setTimeout(resolve, 25000));
    }
    if (mode.startsWith("drift") || mode === "cancel")
      while (!fs.existsSync(command + ".release")) await new Promise(resolve => setTimeout(resolve, 20));
    console.error("CLAUDE_P0_STATUS_STDERR_SENTINEL");
    const loggedIn = mode !== "login";
    console.log(JSON.stringify({ loggedIn, email: "CLAUDE_P0_ACCOUNT_SENTINEL", configDirectory: "CLAUDE_P0_DIRECTORY_SENTINEL" }));
    process.exitCode = loggedIn ? 0 : 1;
    return;
  }
  const { pids = [] } = fs.existsSync(command + ".proof") ? JSON.parse(fs.readFileSync(command + ".proof", "utf8")) : {};
  notes.descendantsStillLive = pids.some(pid => {
    try { return !execFileSync("/bin/ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" }).trim().startsWith("Z"); } catch { return false; }
  });
  const metadata = join(home, ".claude/debug/hara-fixture.json");
  const input = await (await import("node:stream/consumers")).text(process.stdin);
  const frame = JSON.parse(input);
  if (fs.existsSync(join(home, ".claude/debug"))) {
    notes.launchCount = fs.existsSync(metadata) ? JSON.parse(fs.readFileSync(metadata, "utf8")).launchCount + 1 : 1;
    if (mode === "stdin-once") {
      notes.stdinAtEof = process.stdin.readableEnded && input.indexOf("\n") === input.length - 1;
      notes.argvPrint = args[0] === "-p" && args[args.indexOf("--input-format") + 1] === "stream-json"
        && args.every(arg => !arg.includes("ONE_FRAME_MESSAGE") &&
          !["--permission-prompt-tool", "--replay-user-messages", "--resume", "--continue"].includes(arg));
      notes.frame = frame;
    }
    fs.writeFileSync(metadata, JSON.stringify(notes));
    fs.writeFileSync(join(home, ".claude/debug/last-model-input"), frame.message.content);
  }
  const emit = fields => console.log(JSON.stringify({ ...fields, session_id: "fixture-primary" }));
  emit({ type: "system", subtype: "init" });
  if (mode === "live-trace" || mode === "stdin-once") {
    const path = join(cwd, "指南.md");
    emit({ type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [
      { type: "tool_use", id: "toolu_live_read", name: "Read", input: { file_path: path } },
      { type: "thinking", thinking: "CLAUDE_TRACE_THINKING_SENTINEL" },
    ] } });
    while (!fs.existsSync(command + ".release")) await new Promise(resolve => setTimeout(resolve, 20));
    emit({ type: "user", parent_tool_use_id: null, message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "toolu_live_read", content: "CLAUDE_TRACE_RESULT_SENTINEL" },
    ] } });
  }
  if (mode === "login" || mode === "quota") {
    const code = mode === "quota" ? 429 : undefined;
    if (mode === "quota") emit({ type: "rate_limit_event", rate_limit_info: {
      status: "rejected", rateLimitType: "five_hour", resetsAt: Math.floor(Date.now() / 1000) + 3600,
    } });
    emit({ type: "assistant", parent_tool_use_id: null, error: mode === "login" ? "authentication_failed" : "rate_limit",
      api_error_status: code, message: { content: [{ type: "thinking", thinking: "CLAUDE_P0_THINKING_SENTINEL" }] } });
    emit({ type: "result", subtype: "success", is_error: true, api_error_status: code, result: "401 quota exhausted CLAUDE_P0_NATIVE_ERROR_SENTINEL" });
    console.error("CLAUDE_P0_MODEL_STDERR_SENTINEL");
    process.exitCode = mode === "quota" ? 0 : 1; // zero cannot turn a failed terminal into success
    return;
  }
  emit({ type: "result", subtype: "success", is_error: false, result: "Fixture reply" });
}

export async function fixture(t, mode, capabilities = [CAPABILITY]) {
  const f = await claudeCliMcpFixture(t, mode, "claude", { script: fakeClaude, version: "2.1.336", capabilities });
  fs.mkdirSync(join(f.account, "Library/Keychains"), { recursive: true });
  fs.writeFileSync(join(f.account, ".claude/.credentials.json"), "synthetic fixture");
  return f;
}

export function readProbe(f, suffix = "") {
  for (const dir of fs.readdirSync(tmpdir()).filter(name => name.startsWith("hara-native-"))) {
    try { return JSON.parse(fs.readFileSync(join(tmpdir(), dir, basename(f.root) + ".probe" + suffix), "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

export function files(f, prefix) {
  return fs.readdirSync(join(f.root, "workspace"), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.startsWith(prefix)).map(entry => join(entry.parentPath, entry.name));
}
