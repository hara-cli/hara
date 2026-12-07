import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { WebSocketServer } from "ws";

import {
  listWorkspaceFiles,
  readWorkspaceFile,
  validateAttachedPaths,
  WORKSPACE_FILE_MAX_BYTES,
  WorkspaceFileError,
} from "../dist/computer/workspace-files.js";
import { ComputerConnectionStore } from "../dist/computer/connection.js";
import { ComputerConnector } from "../dist/computer/connector.js";
import { computerInboundFrame, computerOutboundFrame } from "../dist/computer/protocol.js";
import { createLocalHostTurnExecutor } from "../dist/computer/turn-executor.js";
import { formatComputerDoctorHuman, runComputerDoctor } from "../dist/computer/doctor.js";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";

function makeTempDir(prefix) {
  const raw = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(raw, 0o700);
  return realpathSync.native(raw);
}

test("C3-1B: workspace-files list/read/attachedPaths enforce boundaries, symlink, sensitive, binary, and 64KiB limits", (t) => {
  const root = makeTempDir("hara-c3-ws-");
  const outside = makeTempDir("hara-c3-out-");
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  mkdirSync(join(root, "src"));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "nested"));
  writeFileSync(join(root, "README.md"), "Hello Hara\n", "utf8");
  writeFileSync(join(root, "src", "index.ts"), "export const x = 1;\n", "utf8");
  writeFileSync(join(root, ".git", "config"), "[core]\n", "utf8");
  writeFileSync(join(root, ".env"), "SECRET=123\n", "utf8");
  writeFileSync(join(root, ".env.local"), "SECRET=456\n", "utf8");
  writeFileSync(join(root, "my-secret.txt"), "topsecret\n", "utf8");
  writeFileSync(join(root, "credentials.json"), "{}\n", "utf8");
  writeFileSync(join(root, "server.pem"), "-----BEGIN KEY-----\n", "utf8");
  writeFileSync(join(root, "tls.key"), "keydata\n", "utf8");
  writeFileSync(join(root, "bin.dat"), Buffer.from([0x61, 0x00, 0x62]));
  writeFileSync(join(root, "large.txt"), "A".repeat(WORKSPACE_FILE_MAX_BYTES + 1234), "utf8");
  writeFileSync(join(outside, "escape.txt"), "outside\n", "utf8");
  symlinkSync(join(outside, "escape.txt"), join(root, "link.txt"));
  symlinkSync(outside, join(root, "linked-dir"));

  const okAssert = () => {};

  // List root: hides .git, .env*, secret/credential/pem/key, symlinks; sorts dirs first
  const listed = listWorkspaceFiles(root, "", undefined, okAssert);
  assert.deepEqual(listed, listWorkspaceFiles(root, undefined, undefined, okAssert));
  assert.deepEqual(Object.keys(listed), ["entries"]);
  assert.deepEqual(listed.entries.map(e => e.relativePath), ["nested", "src", "bin.dat", "large.txt", "README.md"]);
  assert.equal(listed.entries[0].kind, "dir");
  assert.equal(listed.entries[2].kind, "file");
  for (const entry of listed.entries) {
    const stat = lstatSync(join(root, entry.relativePath));
    assert.deepEqual(entry, {
      relativePath: entry.relativePath,
      kind: stat.isDirectory() ? "dir" : "file",
      sizeBytes: stat.isDirectory() ? 0 : stat.size,
      modifiedAtMs: Math.trunc(stat.mtimeMs),
    });
  }
  assert.deepEqual(listWorkspaceFiles(root, "src", 1, okAssert).entries.map(e => e.relativePath), ["src/index.ts"]);

  // Read normal UTF-8 file
  const readme = readWorkspaceFile(root, "README.md", undefined, okAssert);
  assert.equal(readme.relativePath, "README.md");
  assert.equal(readme.content, "Hello Hara\n");
  assert.equal(readme.truncated, false);
  assert.deepEqual(readWorkspaceFile(root, "README.md", 4, okAssert), {
    relativePath: "README.md", content: "Hell", truncated: true, sizeBytes: 11,
  });

  // Read large file clamps to 64 KiB
  const large = readWorkspaceFile(root, "large.txt", undefined, okAssert);
  assert.equal(large.truncated, true);
  assert.equal(large.content.length, WORKSPACE_FILE_MAX_BYTES);
  assert.equal(large.sizeBytes, WORKSPACE_FILE_MAX_BYTES + 1234);

  // Reject traversal, absolute path, sensitive files, symlinks, ancestor symlinks, binary NUL
  assert.throws(() => readWorkspaceFile(root, "../escape.txt", undefined, okAssert), (e) => e instanceof WorkspaceFileError && e.code === "COMPUTER_FILE_PATH_INVALID");
  assert.throws(() => readWorkspaceFile(root, "/etc/passwd", undefined, okAssert), (e) => e instanceof WorkspaceFileError && e.code === "COMPUTER_FILE_PATH_INVALID");
  assert.throws(() => readWorkspaceFile(root, ".git/config", undefined, okAssert), (e) => e instanceof WorkspaceFileError && e.code === "COMPUTER_FILE_FORBIDDEN");
  assert.throws(() => readWorkspaceFile(root, ".env", undefined, okAssert), (e) => e instanceof WorkspaceFileError && e.code === "COMPUTER_FILE_FORBIDDEN");
  assert.throws(() => readWorkspaceFile(root, "server.pem", undefined, okAssert), (e) => e instanceof WorkspaceFileError && e.code === "COMPUTER_FILE_FORBIDDEN");
  assert.throws(() => readWorkspaceFile(root, "link.txt", undefined, okAssert), (e) => e instanceof WorkspaceFileError && e.code === "COMPUTER_FILE_FORBIDDEN");
  assert.throws(() => readWorkspaceFile(root, "linked-dir/escape.txt", undefined, okAssert), (e) => e instanceof WorkspaceFileError && e.code === "COMPUTER_FILE_FORBIDDEN");
  assert.throws(() => readWorkspaceFile(root, "bin.dat", undefined, okAssert), (e) => e instanceof WorkspaceFileError && e.code === "COMPUTER_FILE_BINARY_UNSUPPORTED");
  assert.throws(() => readWorkspaceFile(root, "missing-fixture.txt", undefined, okAssert), (e) => e instanceof WorkspaceFileError && e.code === "COMPUTER_FILE_NOT_FOUND");

  // validateAttachedPaths
  assert.deepEqual(validateAttachedPaths(root, ["README.md", "src/index.ts"], okAssert), ["README.md", "src/index.ts"]);
  assert.throws(() => validateAttachedPaths(root, ["../escape.txt"], okAssert), (e) => e instanceof WorkspaceFileError && e.code === "COMPUTER_ATTACHMENT_INVALID");
  assert.throws(() => validateAttachedPaths(root, [".env"], okAssert), (e) => e instanceof WorkspaceFileError && e.code === "COMPUTER_ATTACHMENT_INVALID");
  assert.throws(() => validateAttachedPaths(root, ["link.txt"], okAssert), (e) => e instanceof WorkspaceFileError && e.code === "COMPUTER_ATTACHMENT_INVALID");
  assert.throws(() => validateAttachedPaths(root, ["src"], okAssert), (e) => e instanceof WorkspaceFileError && e.code === "COMPUTER_ATTACHMENT_INVALID");
  assert.throws(() => validateAttachedPaths(root, new Array(9).fill("README.md"), okAssert), (e) => e instanceof WorkspaceFileError && e.code === "COMPUTER_ATTACHMENT_INVALID");
});

test("C3 §B strict files DTO accepts only relativePath, bounded limits and complete entry metadata", () => {
  const base = { protocolVersion: 1, requestId: randomUUID() };
  const realmId = randomUUID();
  const list = { ...base, type: "workspace.files.list", realmId };
  const read = { ...base, type: "workspace.files.read", realmId, relativePath: "docs/fixture.md" };
  for (const frame of [
    list, { ...list, relativePath: "" }, { ...list, relativePath: "docs", maxEntries: 1 },
    { ...list, maxEntries: 200 }, read, { ...read, maxBytes: 1 }, { ...read, maxBytes: 65536 },
  ]) assert.equal(computerInboundFrame.safeParse(frame).success, true);
  for (const frame of [
    { ...list, path: "" }, { ...list, relativePath: null }, { ...list, relativePath: "x".repeat(261) },
    ...[0, -1, 201, 1.5, "100", Number.MAX_SAFE_INTEGER + 1].map(maxEntries => ({ ...list, maxEntries })),
    { ...read, relativePath: undefined, path: "docs/fixture.md" }, { ...read, relativePath: "" },
    ...[0, 65537, 1.5, "64"].map(maxBytes => ({ ...read, maxBytes })),
    { ...read, maxEntries: 1 },
  ]) assert.equal(computerInboundFrame.safeParse(frame).success, false);

  const entry = { relativePath: "docs/fixture.md", kind: "file", sizeBytes: 17, modifiedAtMs: 123456789 };
  const listed = { ...base, type: "workspace.files.list_result", entries: [entry] };
  const result = { ...base, type: "workspace.files.read_result", relativePath: entry.relativePath,
    content: "fixture", truncated: false, sizeBytes: entry.sizeBytes };
  for (const frame of [listed, { ...listed, entries: [] }, result]) {
    assert.equal(computerOutboundFrame.safeParse(frame).success, true);
  }
  for (const frame of [
    { ...listed, path: "", truncated: false },
    { ...listed, entries: [{ ...entry, name: "fixture.md" }] },
    { ...listed, entries: [{ ...entry, relativePath: undefined, path: entry.relativePath }] },
    { ...listed, entries: [{ ...entry, modifiedAtMs: undefined }] },
    { ...listed, entries: [{ ...entry, sizeBytes: undefined }] },
    { ...listed, entries: [{ ...entry, modifiedAtMs: -1 }] },
    { ...listed, entries: [{ ...entry, modifiedAtMs: 1.5 }] },
    { ...listed, entries: Array(201).fill(entry) },
    { ...result, relativePath: undefined, path: entry.relativePath },
    { ...result, relativePath: "" },
  ]) assert.equal(computerOutboundFrame.safeParse(frame).success, false);
});

test("C3 §B list defaults to 100 entries, honours 1..200 and preserves filtering", t => {
  const root = makeTempDir("hara-c3-files-limit-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let i = 0; i < 205; i++) writeFileSync(join(root, "note-" + String(i).padStart(3, "0") + ".txt"), "fixture");
  writeFileSync(join(root, ".env"), "private fixture");
  const assertCurrent = () => {};
  const all = listWorkspaceFiles(root, "", 200, assertCurrent).entries;
  assert.equal(all.length, 200);
  assert.equal(all[0].relativePath, "note-000.txt");
  assert.equal(all.at(-1).relativePath, "note-199.txt");
  assert.deepEqual(listWorkspaceFiles(root, undefined, undefined, assertCurrent).entries, all.slice(0, 100));
  assert.deepEqual(listWorkspaceFiles(root, "", 1, assertCurrent).entries, all.slice(0, 1));
  for (const maxEntries of [0, 201, 1.5, NaN]) {
    assert.throws(() => listWorkspaceFiles(root, "", maxEntries, assertCurrent),
      error => error instanceof WorkspaceFileError && error.code === "COMPUTER_FILE_PATH_INVALID");
  }
});

test("C3-1B: ComputerConnector WSS workspace.files.* (redacted/unconfigured/negative) and turn.dispatch attachedPaths", async (t) => {
  const wsRoot = makeTempDir("hara-c3-conn-ws-");
  const hostStateRoot = makeTempDir("hara-c3-host-state-");
  t.after(() => {
    rmSync(wsRoot, { recursive: true, force: true });
    rmSync(hostStateRoot, { recursive: true, force: true });
  });

  mkdirSync(join(wsRoot, "src"));
  writeFileSync(join(wsRoot, "src", "hello.ts"), "const token = 'LTAI5tSecretKeyValue123456';\nexport const ok = true;\n", "utf8");
  writeFileSync(join(wsRoot, ".env"), "TOP_SECRET=xyz\n", "utf8");
  writeFileSync(join(wsRoot, "notes.txt"), "fixture", "utf8");

  // Prepare Collab mock JWKS + WSS
  const collabKeys = await generateKeyPair("ES256", { extractable: true });
  const collabPublicJwk = { ...(await exportJWK(collabKeys.publicKey)), kid: "collab-c3-k1", use: "sig", alg: "ES256" };
  const realmId = randomUUID();
  const computerId = randomUUID();
  const deviceId = randomUUID();
  const accountId = randomUUID();

  const devicePair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicKeySpki = devicePair.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
  const privateKeyPkcs8 = devicePair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url");
  const thumbprint = createHash("sha256").update(publicKeySpki, "utf8").digest("hex");

  const accountKeys = await generateKeyPair("ES256", { extractable: true });
  const accountPublicJwk = { ...(await exportJWK(accountKeys.publicKey)), kid: "acc-c3-k1", use: "sig", alg: "ES256" };

  const httpServer = createServer((req, res) => {
    if (req.url === "/.well-known/hara-collab-jwks.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ keys: [collabPublicJwk] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server: httpServer, path: "/v1/computers/ws" });
  await new Promise(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;
  const origin = `http://127.0.0.1:${port}`;
  t.after(async () => {
    wss.close();
    await new Promise(resolve => httpServer.close(resolve));
  });

  const nowSec = Math.floor(Date.now() / 1000);
  const deviceCredential = await new SignJWT({
    jti: randomUUID(),
    account_id: accountId,
    token_use: "computer",
    device_kind: "computer",
    device_id: deviceId,
    realm_id: realmId,
    hara_region: "CN",
    credential_version: 1,
    device_platform: "macos",
    device_key_sha256: thumbprint,
    device_public_key_spki: publicKeySpki,
  })
    .setProtectedHeader({ alg: "ES256", kid: "acc-c3-k1", typ: "JWT" })
    .setIssuer(origin)
    .setAudience("hara-computer")
    .setSubject(accountId)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + 600)
    .sign(accountKeys.privateKey);

  const connection = {
    schemaVersion: 1,
    deviceId,
    realmId,
    region: "CN",
    label: "C3 Test Mac",
    platform: "macos",
    accountOrigin: origin,
    collabOrigin: origin,
    issuer: origin,
    audience: "hara-computer",
    verificationKey: accountPublicJwk,
    publicKeySpki,
    publicKeyThumbprint: thumbprint,
    privateKeyPkcs8,
    deviceCredential,
    expiresAt: (nowSec + 600) * 1000,
  };

  async function signAudienceToken(turnRunId, channelId, agentId, attachedPaths = []) {
    const actor = "human:" + accountId;
    const principalsHash = createHash("sha256").update(actor, "utf8").digest("hex");
    return await new SignJWT({
      jti: turnRunId,
      hara_region: "CN",
      realm_id: realmId,
      channel_id: channelId,
      channel_kind: "PUBLIC",
      computer_id: computerId,
      actor_principal_id: actor,
      permission_tier: "CONTROLLED",
      audience_principals_sha256: principalsHash,
      ...(attachedPaths.length ? { attached_paths_sha256: createHash("sha256").update(attachedPaths.join("\n"), "utf8").digest("hex") } : {}),
    })
      .setProtectedHeader({ alg: "ES256", kid: "collab-c3-k1", typ: "hara-audience-floor+jwt" })
      .setIssuer(origin)
      .setAudience("hara-computer-turn")
      .setSubject(agentId)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + 300)
      .sign(collabKeys.privateKey);
  }

  // Case A: Unconfigured connector rejects workspace.files.list with COMPUTER_EXECUTION_NOT_CONFIGURED
  {
    const received = [];
    const reqId = randomUUID();
    const abort = new AbortController();
    wss.once("connection", (ws) => {
      ws.send(JSON.stringify({ protocolVersion: 1, type: "computer.challenge", challengeNonce: randomBytes(32).toString("base64url"), serverTimeMs: Date.now() }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        received.push(msg);
        if (msg.type === "computer.hello") {
          ws.send(JSON.stringify({ protocolVersion: 1, type: "computer.welcome", computerId, heartbeatIntervalMs: 25_000, pendingTurns: [] }));
          ws.send(JSON.stringify({ protocolVersion: 1, type: "workspace.files.list", requestId: reqId, realmId }));
        } else if (msg.type === "workspace.files.error") {
          abort.abort();
        }
      });
    });
    const connector = new ComputerConnector({
      connection,
      allowInsecureLoopback: true,
      detectRuntimes: async () => [],
    });
    await connector.run(abort.signal);
    const errFrame = received.find(f => f.type === "workspace.files.error");
    assert.ok(errFrame);
    assert.equal(errFrame.requestId, reqId);
    assert.equal(errFrame.errorCode, "COMPUTER_EXECUTION_NOT_CONFIGURED");
  }

  // Case B: Configured connector with isolated LocalWorkspaceHost + workspaceRoot
  {
    const host = new LocalWorkspaceHost(hostStateRoot);
    await host.initialize();
    t.after(() => host.close());

    const turnExecutor = createLocalHostTurnExecutor({
      host,
      maxTier: "controlled",
      assertCurrent: () => {},
      workspaceRoot: wsRoot,
      configureSynthetic: true,
    });

    const received = [];
    const listReqId = randomUUID();
    const readReqId = randomUUID();
    const badReadReqId = randomUUID();
    const badTurnId = randomUUID();
    const goodTurnId = randomUUID();
    const channelId = randomUUID();
    const agentId = randomUUID();
    const badToken = await signAudienceToken(badTurnId, channelId, agentId, [".env"]);
    const goodToken = await signAudienceToken(goodTurnId, channelId, agentId, ["src/hello.ts"]);
    const abort = new AbortController();

    wss.once("connection", (ws) => {
      ws.send(JSON.stringify({ protocolVersion: 1, type: "computer.challenge", challengeNonce: randomBytes(32).toString("base64url"), serverTimeMs: Date.now() }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        received.push(msg);
        if (msg.type === "computer.hello") {
          ws.send(JSON.stringify({ protocolVersion: 1, type: "computer.welcome", computerId, heartbeatIntervalMs: 25_000, pendingTurns: [] }));
          ws.send(JSON.stringify({ protocolVersion: 1, type: "workspace.files.list", requestId: listReqId, realmId, relativePath: "", maxEntries: 1 }));
          ws.send(JSON.stringify({ protocolVersion: 1, type: "workspace.files.read", requestId: readReqId, realmId, relativePath: "src/hello.ts" }));
          ws.send(JSON.stringify({ protocolVersion: 1, type: "workspace.files.read", requestId: badReadReqId, realmId, relativePath: ".env" }));
          ws.send(JSON.stringify({
            protocolVersion: 1, type: "turn.dispatch", turnRunId: badTurnId, realmId, channelId,
            channelKind: "PUBLIC", triggerMessageId: randomUUID(), agentId, runtimeId: "pi",
            model: "synthetic", permissionTier: "CONTROLLED", actorPrincipalId: "human:" + accountId,
            audienceFloor: { realmId, principalIds: ["human:" + accountId], signedToken: badToken },
            prompt: "Inspect secret", recentMessages: [], attachedPaths: [".env"],
          }));
          ws.send(JSON.stringify({
            protocolVersion: 1, type: "turn.dispatch", turnRunId: goodTurnId, realmId, channelId,
            channelKind: "PUBLIC", triggerMessageId: randomUUID(), agentId, runtimeId: "pi",
            model: "synthetic", permissionTier: "CONTROLLED", actorPrincipalId: "human:" + accountId,
            audienceFloor: { realmId, principalIds: ["human:" + accountId], signedToken: goodToken },
            prompt: "Inspect hello", recentMessages: [], attachedPaths: ["src/hello.ts"],
          }));
        } else if (
          received.some(f => f.type === "workspace.files.list_result" && f.requestId === listReqId)
          && received.some(f => f.type === "workspace.files.read_result" && f.requestId === readReqId)
          && received.some(f => f.type === "workspace.files.error" && f.requestId === badReadReqId)
          && received.some(f => f.type === "turn.failed" && f.turnRunId === badTurnId)
          && received.some(f => f.type === "turn.completed" && f.turnRunId === goodTurnId)
        ) {
          abort.abort();
        }
      });
    });

    const connector = new ComputerConnector({
      connection,
      allowInsecureLoopback: true,
      requestedMaxTier: "controlled",
      turnExecutor,
      workspaceRoot: wsRoot,
      assertCurrent: () => {},
      detectRuntimes: async () => [],
    });
    await connector.run(abort.signal);

    const listRes = received.find(f => f.type === "workspace.files.list_result" && f.requestId === listReqId);
    assert.ok(listRes);
    assert.deepEqual(Object.keys(listRes).sort(), ["entries", "protocolVersion", "requestId", "type"]);
    assert.deepEqual(listRes.entries, [{ relativePath: "src", kind: "dir", sizeBytes: 0,
      modifiedAtMs: Math.trunc(lstatSync(join(wsRoot, "src")).mtimeMs) }]);

    const readRes = received.find(f => f.type === "workspace.files.read_result" && f.requestId === readReqId);
    assert.ok(readRes);
    assert.equal(readRes.relativePath, "src/hello.ts");
    assert.deepEqual(Object.keys(readRes).sort(), ["content", "protocolVersion", "relativePath", "requestId", "sizeBytes", "truncated", "type"]);
    assert.equal(readRes.content.includes("LTAI5tSecretKeyValue123456"), false, "secret must be redacted");
    assert.equal(readRes.content.includes("***"), true);

    const badReadRes = received.find(f => f.type === "workspace.files.error" && f.requestId === badReadReqId);
    assert.ok(badReadRes);
    assert.equal(badReadRes.errorCode, "COMPUTER_FILE_FORBIDDEN");

    const badTurnRes = received.find(f => f.type === "turn.failed" && f.turnRunId === badTurnId);
    assert.ok(badTurnRes);
    assert.equal(badTurnRes.errorCode, "COMPUTER_ATTACHMENT_INVALID");

    const goodTurnRes = received.find(f => f.type === "turn.completed" && f.turnRunId === goodTurnId);
    assert.ok(goodTurnRes);
    const ws = host.list().workspaces[0];
    const snap = host.snapshot(ws.workspaceId, ws.selectedAgentId, "computer-connector");
    const userMsg = snap.conversation.history.find(e => e.role === "user");
    assert.ok(userMsg && JSON.stringify(userMsg).includes("[Attached workspace files: src/hello.ts]"));
  }
});

test("C3-1B: runComputerDoctor reports credential/4 engines/Seatbelt/workspace with zero secret or raw path leakage", async (t) => {
  const homeDir = makeTempDir("hara-c3-doc-home-");
  const wsDir = makeTempDir("hara-c3-doc-ws-");
  t.after(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  });

  // Never-configured state + Seatbelt unavailable + invalid workspace (/etc)
  const report1 = await runComputerDoctor({
    store: null,
    audience: "hara-computer",
    allowInsecureLoopback: true,
    signal: new AbortController().signal,
    workspace: "/etc",
    platform: "darwin",
    checkSeatbelt: () => false,
    detectRuntimes: async () => [
      { runtimeId: "pi", ready: false, version: "0.1.0", authMode: "api-key", models: [], authState: "not_logged_in", authReason: "Requires Workspace model connection" },
    ],
  });
  assert.equal(report1.overall, "needs_attention");
  assert.equal(report1.connectionState, "never_configured");
  assert.equal(report1.seatbelt, "unavailable");
  assert.equal(report1.workspace.status, "invalid");
  assert.equal(report1.runtimes.length, 4);
  assert.ok(report1.remediation.length >= 2);
  const human1 = formatComputerDoctorHuman(report1);
  assert.match(human1, /NEEDS ATTENTION/);

  // Configured state with valid workspace + Seatbelt available: verify zero secret / path leak
  const store = new ComputerConnectionStore(homeDir);
  const devicePair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicKeySpki = devicePair.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
  const privateKeyPkcs8 = devicePair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url");
  const thumbprint = createHash("sha256").update(publicKeySpki, "utf8").digest("hex");
  const accountKeys = await generateKeyPair("ES256", { extractable: true });
  const docPublicJwk = { ...(await exportJWK(accountKeys.publicKey)), kid: "doc-k1", use: "sig", alg: "ES256" };
  const nowSec = Math.floor(Date.now() / 1000);
  const deviceId = randomUUID();
  const realmId = randomUUID();
  const docAccountId = randomUUID();
  const deviceCredential = await new SignJWT({
    jti: randomUUID(),
    account_id: docAccountId,
    token_use: "computer",
    device_kind: "computer",
    device_id: deviceId,
    realm_id: realmId,
    hara_region: "CN",
    credential_version: 1,
    device_platform: "macos",
    device_key_sha256: thumbprint,
    device_public_key_spki: publicKeySpki,
  })
    .setProtectedHeader({ alg: "ES256", kid: "doc-k1", typ: "JWT" })
    .setIssuer("http://127.0.0.1:7200")
    .setAudience("hara-computer")
    .setSubject(docAccountId)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + 600)
    .sign(accountKeys.privateKey);

  store.save({
    schemaVersion: 1,
    deviceId,
    realmId,
    region: "CN",
    label: "Doctor Mac",
    platform: "macos",
    accountOrigin: "http://127.0.0.1:7200",
    collabOrigin: "http://127.0.0.1:7300",
    issuer: "http://127.0.0.1:7200",
    audience: "hara-computer",
    verificationKey: docPublicJwk,
    publicKeySpki,
    publicKeyThumbprint: thumbprint,
    privateKeyPkcs8,
    deviceCredential,
    expiresAt: (nowSec + 600) * 1000,
  }, null);

  const report2 = await runComputerDoctor({
    store,
    audience: "hara-computer",
    allowInsecureLoopback: true,
    signal: new AbortController().signal,
    workspace: wsDir,
    platform: "darwin",
    checkSeatbelt: () => true,
    detectRuntimes: async () => [
      { runtimeId: "pi", ready: true, version: "0.1.0", authMode: "none", models: [], authState: "ready", authReason: "Ready" },
      { runtimeId: "agy", ready: true, version: "1.2.3", authMode: "host-login", models: [], authState: "ready", authReason: "Logged in" },
    ],
  });
  assert.equal(report2.overall, "healthy");
  assert.equal(report2.connectionState, "configured_offline");
  assert.equal(report2.seatbelt, "available");
  assert.equal(report2.workspace.status, "valid");
  assert.equal(report2.remediation.length, 0);

  const serialized = JSON.stringify(report2);
  assert.equal(serialized.includes(deviceCredential), false, "doctor must never leak JWT");
  assert.equal(serialized.includes(privateKeyPkcs8), false, "doctor must never leak private key");
  assert.equal(serialized.includes(homeDir), false, "doctor must never leak HARA_HOME path");
  assert.equal(serialized.includes(wsDir), false, "doctor must never leak raw workspace path");
  assert.equal(serialized.includes(String(process.pid)), false, "doctor must never leak PID");
});
