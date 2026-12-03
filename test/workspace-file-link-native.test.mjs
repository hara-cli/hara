import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const onMac = { skip: process.platform !== "darwin", timeout: 45_000 };
const statusPath = "/workspace-file-links/native-v1/status";
const cwd = fileURLToPath(new URL("..", import.meta.url));
const loaders = process.execArgv.flatMap((flag, index) => flag === "--require" ? [flag, process.execArgv[index + 1]] : []);
const bootstrap = (expectInheritedFifo) => `
  import { fstatSync } from "node:fs";
  import { registerHooks } from "node:module";
  function statFd3() { try { return fstatSync(3, { bigint: true }); } catch { return undefined; } }
  const inherited = statFd3();
  if (${expectInheritedFifo}) {
    if (!inherited?.isFIFO()) throw new Error("The fixture must inherit its FIFO writer");
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (specifier === "../serve/local-workspace.js") {
        const current = statFd3();
        if (current?.isFIFO() && current.ino === inherited.ino && current.dev === inherited.dev)
          throw new Error("The original writer must be retired before loading the Workspace Host");
      }
      return nextResolve(specifier, context);
    } });
  }
  process.argv.splice(1, 0, "hara");
  await import("./dist/cli.js");
`;

function fixture(t) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "hara-native-file-links-")));
  const callerHome = join(directory, "caller-home");
  const root = join(directory, "workspace");
  for (const folder of [callerHome, root]) mkdirSync(folder, { mode: 0o700 });
  const stops = [];
  t.after(async () => {
    for (const stop of stops.reverse()) await stop();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, callerHome, root, stops };
}

async function launch(value, { optIn = true, descriptor } = {}) {
  const useFifo = optIn && descriptor === undefined;
  const args = [...loaders, "--input-type=module", "--eval", bootstrap(useFifo), "workspace", "serve", "--root", value.root, "--port", "0"];
  if (optIn) args.push("--file-links-native-fd", "3");
  let readEnd, writeEnd;
  if (useFifo) {
    // libuv's "pipe" can be a socketpair. A private FIFO gives the child the same descriptor type as Rust's pipe(2).
    const fifo = join(mkdtempSync(join(value.directory, "pipe-")), "offer");
    execFileSync("/usr/bin/mkfifo", ["-m", "600", fifo]);
    [readEnd, writeEnd] = await Promise.all([open(fifo, "r"), open(fifo, "w")]);
    descriptor = writeEnd.fd;
  }
  const child = spawn(process.execPath, args, { cwd, stdio: ["ignore", "pipe", "pipe", descriptor ?? "ignore"], env: {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: value.callerHome, USERPROFILE: value.callerHome,
    HARA_WORKSPACE_HOST_HOME: value.callerHome, HARA_WORKSPACE_DISCOVERY_HOME: value.callerHome,
    TMPDIR: value.directory, TMP: value.directory, TEMP: value.directory,
  } });
  const finished = once(child, "close");
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, "close", { signal: AbortSignal.timeout(5_000) });
      child.kill("SIGTERM");
      try { await stopped; } catch { child.kill("SIGKILL"); }
    }
    return finished;
  }
  value.stops.push(stop);

  const output = { stdout: "", stderr: "" };
  for (const channel of ["stdout", "stderr"]) child[channel].on("data", bytes => { output[channel] = (output[channel] + bytes).slice(-8_192); });
  const lines = createInterface({ input: child.stdout });
  const firstLine = once(lines, "line", { signal: AbortSignal.timeout(20_000) });
  let frame = "";
  const pipe = readEnd?.createReadStream() ?? child.stdio[3];
  if (pipe) pipe.on("data", bytes => { frame = (frame + bytes).slice(-2_048); });
  const pipeClosed = readEnd ? once(pipe, "end", { signal: AbortSignal.timeout(20_000) }) : undefined;
  const startup = Promise.all([firstLine, pipeClosed]);
  let readyLine;
  try {
    await writeEnd?.close();
    [[readyLine]] = await Promise.race([startup, finished.then(() => { throw new Error("Workspace CLI exited before bootstrap"); })]);
  } finally { lines.close(); }
  const ready = JSON.parse(readyLine);
  assert.equal(ready.type, "workspace-ready");
  const discoveryText = readFileSync(join(value.root, "home", ".hara", "workspace-runtime", "serve-v2.json"), "utf8");
  const discovery = JSON.parse(discoveryText);
  assert.equal(discovery.pid, child.pid);
  assert.equal(discovery.port, ready.port);
  return { discovery, discoveryText, output, get frame() { return frame; }, pid: child.pid, stop };
}

function status(port, headers) {
  return new Promise((resolve, reject) => {
    get({ hostname: "127.0.0.1", port, path: statusPath, headers, signal: AbortSignal.timeout(5_000) }, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", value => { body += value; });
      response.on("end", () => resolve({ code: response.statusCode, body, cache: response.headers["cache-control"] }));
      response.on("error", reject);
    }).on("error", reject);
  });
}

async function initialize(port, token) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  const signal = AbortSignal.timeout(5_000);
  socket.on("error", () => {});
  try {
    await once(socket, "open", { signal });
    const reply = once(socket, "message", { signal });
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { token, clientCapabilities: ["workspace.file-links.v1"] } }));
    const [raw] = await reply;
    return JSON.parse(raw.toString());
  } finally { socket.terminate(); }
}

function offer(started) {
  assert.ok(/^\{[^\n]+\}\n$/u.test(started.frame), "exactly one native offer on the inherited descriptor");
  const { credential, ...binding } = JSON.parse(started.frame);
  assert.ok(/^wfl1\.[a-f0-9]{64}$/u.test(credential), "separate native credential format");
  const headers = { Authorization: `HaraFileLink ${credential}`, "X-Hara-File-Link-Instance": binding.instanceId };
  return { credential, binding, headers };
}

test("a real Workspace spawn exchanges its native credential over fd 3 and isolates both transports", onMac, async t => {
  const value = fixture(t);
  const started = await launch(value);
  const { discovery, discoveryText, output, pid, stop } = started;
  const { credential, binding, headers } = offer(started);
  const info = lstatSync(value.root, { bigint: true });
  assert.deepEqual(binding, { protocol: "workspace.file-links.native.v1", instanceId: discovery.instanceId,
    pid, port: discovery.port, rootDevice: String(info.dev), rootInode: String(info.ino) });
  const response = await status(discovery.port, headers);
  assert.equal(response.code, 200);
  assert.equal(response.cache, "no-store");
  assert.ok(!response.body.includes(credential), "status excludes the native credential");
  assert.deepEqual(JSON.parse(response.body), binding);
  for (const invalid of [
    { ...headers, Authorization: `Bearer ${discovery.token}` },
    { ...headers, Authorization: `HaraFileLink ${discovery.token}` },
    { ...headers, "X-Hara-File-Link-Instance": "another-instance" },
    { ...headers, Origin: "http://127.0.0.1:1437" },
    { ...headers, Host: `localhost:${discovery.port}` },
    ["Host", `127.0.0.1:${discovery.port}`, "Authorization", headers.Authorization, "Authorization", headers.Authorization,
      "X-Hara-File-Link-Instance", binding.instanceId],
  ]) assert.equal((await status(discovery.port, invalid)).code, 404);
  const refused = await initialize(discovery.port, credential);
  assert.equal(refused.error?.code, -32001);
  assert.ok(!JSON.stringify(refused).includes(credential), "rejection excludes the native credential");
  const initialized = await initialize(discovery.port, discovery.token);
  assert.ok(initialized.result?.capabilities.includes("workspace.v1"));
  assert.ok(!initialized.result.capabilities.includes("workspace.file-links.v1"));
  assert.ok(!JSON.stringify(initialized).includes(credential), "regular initialize excludes the native credential");
  assert.deepEqual(await stop(), [0, null]);
  for (const text of [discoveryText, output.stdout, output.stderr]) {
    assert.ok(!text.includes(credential), "regular discovery and process output exclude the native credential");
  }
});

test("a new Workspace instance refuses its predecessor's native credential", onMac, async t => {
  const value = fixture(t);
  const before = await launch(value);
  const old = offer(before);
  assert.deepEqual(await before.stop(), [0, null]);
  const after = await launch(value);
  const current = offer(after);
  assert.ok(old.credential !== current.credential, "credential changes on restart");
  assert.notEqual(old.binding.instanceId, current.binding.instanceId);
  assert.equal((await status(current.binding.port, { ...current.headers, Authorization: old.headers.Authorization })).code, 404);
  assert.equal((await status(current.binding.port, current.headers)).code, 200);
});

test("ordinary launches and non-pipe descriptors do not offer a native credential", onMac, async t => {
  const value = fixture(t);
  const unarmed = await launch(value, { optIn: false, descriptor: "pipe" });
  assert.equal((await status(unarmed.discovery.port, {})).code, 404);
  assert.deepEqual(await unarmed.stop(), [0, null]);
  assert.equal(unarmed.frame, "");

  const sink = join(value.directory, "regular-descriptor");
  const fd = openSync(sink, "wx", 0o600);
  let refused;
  try { refused = await launch(value, { descriptor: fd }); } finally { closeSync(fd); }
  const fake = { Authorization: `HaraFileLink wfl1.${"a".repeat(64)}`, "X-Hara-File-Link-Instance": refused.discovery.instanceId };
  assert.equal((await status(refused.discovery.port, fake)).code, 404);
  assert.equal(lstatSync(sink).size, 0);
  assert.deepEqual(await refused.stop(), [0, null]);

  const socketpair = await launch(value, { descriptor: "pipe" });
  assert.deepEqual(await socketpair.stop(), [0, null]);
  assert.equal(socketpair.frame, "");
});

test("an opt-in without an inherited writer leaves the runtime's fd 3 intact through SIGTERM", onMac, async t => {
  const started = await launch(fixture(t), { descriptor: "ignore" });
  assert.deepEqual(await started.stop(), [0, null], started.output.stderr);
  assert.equal(started.frame, "");
});
