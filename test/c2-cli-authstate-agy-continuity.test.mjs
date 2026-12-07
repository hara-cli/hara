import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, SignJWT } from "jose";

import { ComputerConnectionStore } from "../dist/computer/connection.js";
import { probeComputerRuntimes } from "../dist/computer/connector.js";
import { readComputerStatus } from "../dist/computer/status.js";
import { DEFAULT_COMPUTER_AUDIENCE } from "../dist/computer/protocol.js";
import { AGY_REVIEWED_ACP_VERSION, AgySessionContinuityStore, runAgyAcpTurn } from "../dist/agent-runtime/agy-acp.js";

const sha256 = value => createHash("sha256").update(value, "utf8").digest("hex");

async function makeRecord(expiresDeltaSec = 600) {
  const acc = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = { ...(await exportJWK(acc.publicKey)), kid: "acc-c2", alg: "ES256", use: "sig" };
  const dev = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = dev.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const pkcs8 = dev.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
  const deviceId = randomUUID();
  const realmId = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const exp = now + expiresDeltaSec;
  const token = await new SignJWT({
    account_id: "acc_c2",
    credential_version: 1,
    device_id: deviceId,
    device_key_sha256: sha256(spki),
    device_kind: "computer",
    device_platform: "macos",
    device_public_key_spki: spki,
    hara_region: "CN",
    realm_id: realmId,
    token_use: "computer",
  })
    .setProtectedHeader({ alg: "ES256", kid: "acc-c2", typ: "JWT" })
    .setIssuer("https://account.example.test")
    .setAudience(DEFAULT_COMPUTER_AUDIENCE)
    .setSubject("acc_c2")
    .setJti(randomUUID())
    .setIssuedAt(now - 10)
    .setExpirationTime(exp)
    .sign(acc.privateKey);
  return {
    schemaVersion: 1,
    region: "CN",
    accountOrigin: "http://127.0.0.1:7200",
    collabOrigin: "http://127.0.0.1:7300",
    issuer: "https://account.example.test",
    audience: DEFAULT_COMPUTER_AUDIENCE,
    verificationKey: jwk,
    deviceId,
    realmId,
    label: "C2 Test Mac",
    platform: "macos",
    publicKeySpki: spki,
    publicKeyThumbprint: sha256(spki),
    privateKeyPkcs8: pkcs8,
    deviceCredential: token,
    expiresAt: exp * 1000,
  };
}

test("C2-1B: 4-engine honest authState matrix, status --json, and never_configured vs configured_offline vs credential_unusable", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hara-c2-status-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. probeComputerRuntimes honest authState projection (never exports secrets or paths)
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true, mode: 0o700 });
  for (const exe of ["agy", "claude"]) {
    await writeFile(join(bin, exe), "#!/bin/sh\nprintf '1.5.25\\n'\n", { mode: 0o700 });
  }
  const probed = await probeComputerRuntimes({
    home: root,
    probeHome: root,
    path: bin,
    shell: "/bin/sh",
    systemBins: [],
    run: async (_cmd, args) => (args[0] === "-lic" ? "__HARA_RUNTIME_PATH__" + bin : "1.5.25"),
    probeAuth: async runtimeId => {
      if (runtimeId === "agy") return { authState: "ready", authReason: "Host login verified" };
      if (runtimeId === "claude-code") return { authState: "not_logged_in", authReason: "Sign in required" };
      if (runtimeId === "pi") return { authState: "needs_confirmation", authReason: "Configure workspace connection" };
      return null;
    },
  });
  assert.deepEqual(
    probed.map(r => [r.runtimeId, r.authState, r.ready]),
    [
      ["agy", "ready", true],
      ["claude-code", "not_logged_in", false],
      ["pi", "needs_confirmation", false],
    ],
  );

  // 2. readComputerStatus: never_configured + missing codex shows not_installed
  const home1 = join(root, "h1");
  await mkdir(home1, { recursive: true, mode: 0o700 });
  const never = await readComputerStatus({
    store: ComputerConnectionStore.openExisting(home1),
    audience: DEFAULT_COMPUTER_AUDIENCE,
    allowInsecureLoopback: true,
    signal: new AbortController().signal,
    detectRuntimes: async () => probed,
  });
  assert.equal(never.connectionState, "never_configured");
  assert.match(never.nextStep, /hara computer connect/);
  assert.equal(never.runtimes.find(r => r.runtimeId === "codex")?.authState, "not_installed");
  assert.equal(never.runtimes.find(r => r.runtimeId === "agy")?.authState, "ready");
  assert.equal(never.runtimes.find(r => r.runtimeId === "claude-code")?.authState, "not_logged_in");
  assert.equal(never.runtimes.find(r => r.runtimeId === "pi")?.authState, "needs_confirmation");

  // 3. configured_offline
  const store1 = new ComputerConnectionStore(home1);
  const validRec = await makeRecord(600);
  store1.save(validRec, null);
  const offline = await readComputerStatus({
    store: ComputerConnectionStore.openExisting(home1),
    audience: DEFAULT_COMPUTER_AUDIENCE,
    allowInsecureLoopback: true,
    signal: new AbortController().signal,
    detectRuntimes: async () => probed,
  });
  assert.equal(offline.connectionState, "configured_offline");
  assert.match(offline.nextStep, /hara computer start/);
  const offlineJson = JSON.stringify(offline);
  assert.equal(offlineJson.includes(validRec.deviceCredential), false);
  assert.equal(offlineJson.includes(validRec.privateKeyPkcs8), false);
  assert.equal(offlineJson.includes(home1), false);

  // 4. credential_unusable (expired credential)
  const home2 = join(root, "h2");
  await mkdir(home2, { recursive: true, mode: 0o700 });
  const store2 = new ComputerConnectionStore(home2);
  store2.save(await makeRecord(-30), null);
  const unusable = await readComputerStatus({
    store: ComputerConnectionStore.openExisting(home2),
    audience: DEFAULT_COMPUTER_AUDIENCE,
    allowInsecureLoopback: true,
    signal: new AbortController().signal,
    detectRuntimes: async () => [],
  });
  assert.equal(unusable.connectionState, "credential_unusable");
  assert.match(unusable.nextStep, /hara computer connect/);

  // 5. Real CLI `hara computer status --json`
  const cliOut = execFileSync(process.execPath, ["runtime-bootstrap.cjs", "computer", "status", "--json"], {
    env: { PATH: process.env.PATH, HOME: root, HARA_HOME: join(root, "empty-cli"), HARA_ALLOW_INSECURE_LOOPBACK: "1" },
    encoding: "utf8",
  });
  const parsedCli = JSON.parse(cliOut);
  assert.equal(parsedCli.connectionState, "never_configured");
  assert.equal(parsedCli.runtimes.length, 4);
});

test("C2-1B: AgySessionContinuityStore enforces exact 7-dimension match and invalidates on any drift or failure", () => {
  const store = new AgySessionContinuityStore();
  const base = {
    workspaceId: "ws-1",
    agentId: "ag-1",
    haraSessionId: "hs-1",
    permissionTier: "controlled",
    model: "gemini-2.5-pro",
    configRevision: 1,
    binaryFingerprint: "fp-1",
  };

  assert.equal(store.resolve(base), null);
  store.recordSuccess(base, "acp-session-1");
  assert.equal(store.resolve(base), "acp-session-1");

  // Any single dimension drift must invalidate and return null
  const drifts = [
    { ...base, haraSessionId: "hs-2" },
    { ...base, permissionTier: "full-protected" },
    { ...base, model: "gemini-2.5-flash" },
    { ...base, configRevision: 2 },
    { ...base, binaryFingerprint: "fp-2" },
  ];
  for (const drifted of drifts) {
    store.recordSuccess(base, "acp-session-1");
    assert.equal(store.resolve(drifted), null);
    // Old entry was invalidated on drift
    assert.equal(store.resolve(base), null);
  }

  // Different workspace/agent is isolated
  store.recordSuccess(base, "acp-session-1");
  assert.equal(store.resolve({ ...base, workspaceId: "ws-2" }), null);
  assert.equal(store.resolve({ ...base, agentId: "ag-2" }), null);
  assert.equal(store.resolve(base), "acp-session-1");

  // Explicit invalidate on error/timeout/cancel
  store.invalidate("ws-1", "ag-1");
  assert.equal(store.resolve(base), null);
});

test("C2-1B: runAgyAcpTurn resumes via session/load with mcpServers:[] and falls back to session/new when load fails", { skip: process.platform === "win32", timeout: 15_000 }, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "hara-c2-agy-acp-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logFile = join(dir, "rpc.jsonl");
  const fakeAgy = join(dir, "fake-agy.mjs");
  await writeFile(fakeAgy, `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logPath = process.argv[2];
const rl = createInterface({ input: process.stdin });
const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
rl.on("line", line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity CLI", version: "${AGY_REVIEWED_ACP_VERSION}" }, authMethods: [] } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "acp-fresh-" + (process.env.TURN_NUM || "1") } });
  } else if (msg.method === "session/load") {
    if (msg.params?.sessionId === "acp-fresh-1") {
      send({ id: msg.id, result: { sessionId: "acp-fresh-1" } });
    } else {
      send({ id: msg.id, error: { code: -32601, message: "session not found" } });
    }
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reply for " + sid } } } });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`, "utf8");

  // Turn 1: fresh session/new
  const r1 = await runAgyAcpTurn({
    launch: { command: process.execPath, args: [fakeAgy, logFile], env: { ...process.env, TURN_NUM: "1" } },
    cwd: dir,
    authorizedRoots: [dir],
    prompt: "first turn",
    tier: "controlled",
    mcpServers: [],
    expectedVersion: AGY_REVIEWED_ACP_VERSION,
    firstEventTimeoutMs: 5_000,
    turnTimeoutMs: 10_000,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.sessionId, "acp-fresh-1");
  assert.equal(r1.sessionResumed, false);
  assert.equal(r1.text, "Reply for acp-fresh-1");

  // Turn 2: exact resumeSessionId -> session/load succeeds with mcpServers: []
  const r2 = await runAgyAcpTurn({
    launch: { command: process.execPath, args: [fakeAgy, logFile], env: { ...process.env, TURN_NUM: "2" } },
    cwd: dir,
    authorizedRoots: [dir],
    prompt: "second turn",
    tier: "controlled",
    resumeSessionId: r1.sessionId,
    mcpServers: [],
    expectedVersion: AGY_REVIEWED_ACP_VERSION,
    firstEventTimeoutMs: 5_000,
    turnTimeoutMs: 10_000,
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.sessionId, "acp-fresh-1");
  assert.equal(r2.sessionResumed, true);
  assert.equal(r2.text, "Reply for acp-fresh-1");

  // Turn 3: stale/expired resumeSessionId -> session/load fails, falls back cleanly to session/new with mcpServers: []
  const r3 = await runAgyAcpTurn({
    launch: { command: process.execPath, args: [fakeAgy, logFile], env: { ...process.env, TURN_NUM: "3" } },
    cwd: dir,
    authorizedRoots: [dir],
    prompt: "third turn",
    tier: "controlled",
    resumeSessionId: "acp-expired-999",
    mcpServers: [],
    expectedVersion: AGY_REVIEWED_ACP_VERSION,
    firstEventTimeoutMs: 5_000,
    turnTimeoutMs: 10_000,
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.sessionId, "acp-fresh-3");
  assert.equal(r3.sessionResumed, false);
  assert.equal(r3.text, "Reply for acp-fresh-3");

  // Verify EVERY session/new and session/load passed mcpServers: [] (zero credentials in ACP)
  const { readFile } = await import("node:fs/promises");
  const calls = (await readFile(logFile, "utf8")).trim().split("\n").map(l => JSON.parse(l));
  const sessionCalls = calls.filter(c => c.method === "session/new" || c.method === "session/load");
  assert.equal(sessionCalls.length, 4, "new(1) + load(2) + failed load(3) + fallback new(3)");
  for (const call of sessionCalls) {
    assert.deepEqual(call.params.mcpServers, []);
  }
});
