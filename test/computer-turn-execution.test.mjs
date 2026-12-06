import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, SignJWT } from "jose";
import { WebSocketServer } from "ws";

import { ComputerConnector } from "../dist/computer/connector.js";
import { ComputerConnectionStore } from "../dist/computer/connection.js";
import { prepareComputerWorkspaceHost } from "../dist/computer/workspace-host.js";
import { COMPUTER_HEARTBEAT_MS, DEFAULT_COMPUTER_AUDIENCE } from "../dist/computer/protocol.js";

const sha256 = value => createHash("sha256").update(value, "utf8").digest("hex");

async function makeSigner(kid = "key-1") {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = await exportJWK(publicKey);
  return {
    kid,
    privateKey,
    jwks: { keys: [{ kty: "EC", crv: "P-256", alg: "ES256", use: "sig", kid, x: jwk.x, y: jwk.y }] },
  };
}

async function issueComputerCredential(accountSigner, publicKeySpki, deviceId, realmId, accountOrigin) {
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({
    account_id: "acc_test_1",
    credential_version: 1,
    device_id: deviceId,
    device_key_sha256: sha256(publicKeySpki),
    device_kind: "computer",
    device_platform: "macos",
    device_public_key_spki: publicKeySpki,
    hara_region: "CN",
    realm_id: realmId,
    token_use: "computer",
  })
    .setProtectedHeader({ alg: "ES256", kid: accountSigner.kid, typ: "JWT" })
    .setIssuer(accountOrigin)
    .setAudience(DEFAULT_COMPUTER_AUDIENCE)
    .setSubject("acc_test_1")
    .setJti(randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 600)
    .sign(accountSigner.privateKey);
  return { token, expiresAt: (now + 600) * 1000 };
}

async function makeConnectionRecord(accountSigner, collabOrigin, accountOrigin = "http://127.0.0.1:7200") {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicKeySpki = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const privateKeyPkcs8 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
  const deviceId = randomUUID();
  const realmId = randomUUID();
  const issuer = "https://account.example.test";
  const { token, expiresAt } = await issueComputerCredential(accountSigner, publicKeySpki, deviceId, realmId, issuer);
  return {
    schemaVersion: 1,
    region: "CN",
    accountOrigin,
    collabOrigin,
    issuer,
    audience: DEFAULT_COMPUTER_AUDIENCE,
    verificationKey: accountSigner.jwks.keys[0],
    deviceId,
    realmId,
    label: "Test Mac",
    platform: "macos",
    publicKeySpki,
    publicKeyThumbprint: sha256(publicKeySpki),
    privateKeyPkcs8,
    deviceCredential: token,
    expiresAt,
  };
}

async function signTurnDispatch(dispatchSigner, collabOrigin, computerId, frame) {
  const now = Math.floor(Date.now() / 1000);
  const sorted = [...new Set(frame.audienceFloor.principalIds)].sort();
  const signedToken = await new SignJWT({
    hara_region: "CN",
    realm_id: frame.realmId,
    channel_id: frame.channelId,
    channel_kind: frame.channelKind,
    computer_id: computerId,
    actor_principal_id: frame.actorPrincipalId,
    permission_tier: frame.permissionTier,
    audience_principals_sha256: sha256(sorted.join("\n")),
  })
    .setProtectedHeader({ alg: "ES256", typ: "hara-audience-floor+jwt", kid: dispatchSigner.kid })
    .setIssuer(collabOrigin)
    .setAudience("hara-computer-turn")
    .setSubject(frame.agentId)
    .setJti(frame.turnRunId)
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(dispatchSigner.privateKey);
  return {
    ...frame,
    audienceFloor: { ...frame.audienceFloor, signedToken },
  };
}

async function signApprovalResolved(dispatchSigner, collabOrigin, computerId, realmId, approval) {
  const now = Math.floor(Date.now() / 1000);
  const signature = await new SignJWT({
    hara_region: "CN",
    realm_id: realmId,
    computer_id: computerId,
    turn_run_id: approval.turnRunId,
    approval_id: approval.approvalId,
    decision: approval.decision,
    decided_at: approval.decidedAt,
  })
    .setProtectedHeader({ alg: "ES256", typ: "hara-approval-decision+jwt", kid: dispatchSigner.kid })
    .setIssuer(collabOrigin)
    .setAudience("hara-computer-approval")
    .setSubject(approval.decidedByPrincipalId)
    .setJti(approval.approvalId)
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(dispatchSigner.privateKey);
  return {
    protocolVersion: 1,
    type: "approval.resolved",
    ...approval,
    signature,
  };
}

function makeBaseDispatch(realmId, overrides = {}) {
  return {
    protocolVersion: 1,
    type: "turn.dispatch",
    turnRunId: randomUUID(),
    realmId,
    channelId: randomUUID(),
    channelKind: "DM",
    triggerMessageId: randomUUID(),
    agentId: randomUUID(),
    runtimeId: "pi",
    model: "synthetic-pi",
    permissionTier: "CONTROLLED",
    actorPrincipalId: "human:acc_test_1",
    audienceFloor: {
      realmId,
      principalIds: ["human:acc_test_1"],
      signedToken: "unsigned",
    },
    prompt: "hello",
    recentMessages: [],
    ...overrides,
  };
}

async function startMockCollab(t, dispatchSigner) {
  const computerId = randomUUID();
  const server = createServer((req, res) => {
    if (req.url === "/.well-known/hara-collab-jwks.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(dispatchSigner.jwks));
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server, path: "/v1/computers/ws" });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  t.after(() => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  });
  return { server, wss, origin, computerId };
}

function attachHandshake(wss, computerId, onOnline) {
  wss.on("connection", ws => {
    const challengeNonce = Buffer.alloc(32, 7).toString("base64url");
    ws.send(JSON.stringify({
      protocolVersion: 1,
      type: "computer.challenge",
      challengeNonce,
      serverTimeMs: Date.now(),
    }));
    let online = false;
    ws.on("message", raw => {
      const msg = JSON.parse(raw.toString("utf8"));
      if (!online && msg.type === "computer.hello") {
        online = true;
        ws.send(JSON.stringify({
          protocolVersion: 1,
          type: "computer.welcome",
          computerId,
          heartbeatIntervalMs: COMPUTER_HEARTBEAT_MS,
          pendingTurns: [],
        }));
        onOnline(ws);
        return;
      }
      if (online) ws.emit("app-frame", msg);
    });
  });
}

test("C1-B2 guardrails: turnExecutor requires local ceiling + identity check; unconfigured remains COMPUTER_EXECUTION_NOT_CONFIGURED", async t => {
  const accountSigner = await makeSigner("acc-1");
  const dispatchSigner = await makeSigner("disp-1");
  const { wss, origin, computerId } = await startMockCollab(t, dispatchSigner);
  const record = await makeConnectionRecord(accountSigner, origin);

  assert.throws(() => new ComputerConnector({
    connection: record,
    allowInsecureLoopback: true,
    detectRuntimes: async () => [],
    turnExecutor: { execute: async () => assert.fail("must not construct without ceiling") },
  }), /COMPUTER_ARGUMENTS_INVALID/);

  const abort = new AbortController();
  const received = [];
  attachHandshake(wss, computerId, async ws => {
    ws.on("app-frame", frame => {
      received.push(frame);
      if (frame.type === "turn.failed") abort.abort();
    });
    const signed = await signTurnDispatch(dispatchSigner, origin, computerId, makeBaseDispatch(record.realmId));
    ws.send(JSON.stringify(signed));
  });

  const connector = new ComputerConnector({
    connection: record,
    allowInsecureLoopback: true,
    detectRuntimes: async () => [],
    environment: {},
  });
  const res = await connector.run(abort.signal);
  assert.deepEqual(res, { state: "stopped" });
  assert.equal(received.length, 1);
  assert.equal(received[0].type, "turn.failed");
  assert.equal(received[0].errorCode, "COMPUTER_EXECUTION_NOT_CONFIGURED");
});

test("C1-B2 controlled execution: tier cap, signature check, monotonic redacted progress, active heartbeat, and turnRunId idempotency", async t => {
  const accountSigner = await makeSigner("acc-2");
  const dispatchSigner = await makeSigner("disp-2");
  const { wss, origin, computerId } = await startMockCollab(t, dispatchSigner);
  const record = await makeConnectionRecord(accountSigner, origin);

  let executions = 0;
  const frames = [];
  const abort = new AbortController();

  const fullDispatch = await signTurnDispatch(
    dispatchSigner, origin, computerId,
    makeBaseDispatch(record.realmId, { permissionTier: "FULL_PROTECTED" }),
  );
  const badSigDispatch = makeBaseDispatch(record.realmId, {
    audienceFloor: { realmId: record.realmId, principalIds: ["human:acc_test_1"], signedToken: "forged.jwt.token" },
  });
  const goodDispatch = await signTurnDispatch(
    dispatchSigner, origin, computerId,
    makeBaseDispatch(record.realmId, { permissionTier: "CONTROLLED" }),
  );

  let completedCount = 0;
  attachHandshake(wss, computerId, ws => {
    ws.on("app-frame", frame => {
      frames.push(frame);
      if (frame.type === "turn.completed" && frame.turnRunId === goodDispatch.turnRunId) {
        completedCount += 1;
        if (completedCount === 1) {
          // Replay exact same turnRunId -> must be idempotent, zero second execution!
          ws.send(JSON.stringify(goodDispatch));
        } else if (completedCount === 2) {
          abort.abort();
        }
      }
    });
    ws.send(JSON.stringify(fullDispatch));
    ws.send(JSON.stringify(badSigDispatch));
    ws.send(JSON.stringify(goodDispatch));
  });

  const connector = new ComputerConnector({
    connection: record,
    allowInsecureLoopback: true,
    detectRuntimes: async () => [],
    requestedMaxTier: "controlled",
    assertCurrent: () => undefined,
    heartbeatMs: 25,
    progressThrottleMs: 0,
    environment: { MY_SECRET_TOKEN: "super-secret-env-token-9999" },
    turnExecutor: {
      async execute(ctx) {
        executions += 1;
        assert.equal(ctx.effectiveTier, "controlled");
        ctx.reportProgress({ stage: "starting", summary: "Booting with LTAI5tSecretAliyunKey1234" });
        ctx.reportProgress({ stage: "tool", toolKind: "read", summary: "Reading ~/.hara/vault.json\nsecret" });
        // Wait briefly so at least one heartbeat fires while turn is active.
        await new Promise(r => setTimeout(r, 60));
        return {
          ok: true,
          replyBody: "Done with super-secret-env-token-9999",
          receipt: {
            engine: "pi",
            model: "synthetic-pi",
            durationMs: 60,
            modelCalls: 1,
            toolCalls: 1,
            verifiedTools: ["workspace_read"],
            outcome: "completed",
          },
        };
      },
    },
  });

  const res = await connector.run(abort.signal);
  assert.deepEqual(res, { state: "stopped" });
  assert.equal(executions, 1, "only the single valid controlled dispatch should execute once");

  const fullFail = frames.find(f => f.type === "turn.failed" && f.turnRunId === fullDispatch.turnRunId);
  assert.equal(fullFail?.errorCode, "COMPUTER_TIER_EXCEEDS_LOCAL_CAP");

  const badFail = frames.find(f => f.type === "turn.failed" && f.turnRunId === badSigDispatch.turnRunId);
  assert.equal(badFail?.errorCode, "COMPUTER_DISPATCH_SIGNATURE_INVALID");

  const progress = frames.filter(f => f.type === "turn.progress" && f.turnRunId === goodDispatch.turnRunId);
  assert.equal(progress.length, 2);
  assert.deepEqual(progress.map(p => p.seq), [1, 2]);
  assert.equal(progress[0].summary.includes("LTAI5tSecretAliyunKey1234"), false);
  assert.equal(progress[1].summary.includes("~/.hara"), false);
  assert.equal(progress[1].summary, "[redacted local path]");

  const activeHeartbeats = frames.filter(
    f => f.type === "computer.heartbeat" && f.activeTurnRunIds.includes(goodDispatch.turnRunId),
  );
  assert.ok(activeHeartbeats.length >= 1, "heartbeat must honestly include activeTurnRunIds");

  const completions = frames.filter(f => f.type === "turn.completed" && f.turnRunId === goodDispatch.turnRunId);
  assert.equal(completions.length, 2);
  assert.equal(completions[0].replyBody.includes("super-secret-env-token-9999"), false);
  assert.deepEqual(completions[1], completions[0]);
});

test("C1-B2 turn.cancel triggers AbortController drain and ignores unknown turnRunId", async t => {
  const accountSigner = await makeSigner("acc-3");
  const dispatchSigner = await makeSigner("disp-3");
  const { wss, origin, computerId } = await startMockCollab(t, dispatchSigner);
  const record = await makeConnectionRecord(accountSigner, origin);

  const goodDispatch = await signTurnDispatch(dispatchSigner, origin, computerId, makeBaseDispatch(record.realmId));
  const abort = new AbortController();
  const frames = [];
  let abortedObserved = false;

  attachHandshake(wss, computerId, ws => {
    ws.on("app-frame", frame => {
      frames.push(frame);
      if (frame.type === "turn.progress" && frame.seq === 1) {
        // Unknown cancel must not abort the active turn.
        ws.send(JSON.stringify({
          protocolVersion: 1,
          type: "turn.cancel",
          turnRunId: randomUUID(),
          requestedByPrincipalId: "human:acc_test_1",
        }));
        setTimeout(() => {
          ws.send(JSON.stringify({
            protocolVersion: 1,
            type: "turn.cancel",
            turnRunId: goodDispatch.turnRunId,
            requestedByPrincipalId: "human:acc_test_1",
          }));
        }, 25);
      } else if (frame.type === "turn.failed" && frame.turnRunId === goodDispatch.turnRunId) {
        abort.abort();
      }
    });
    ws.send(JSON.stringify(goodDispatch));
  });

  const connector = new ComputerConnector({
    connection: record,
    allowInsecureLoopback: true,
    detectRuntimes: async () => [],
    requestedMaxTier: "controlled",
    assertCurrent: () => undefined,
    environment: {},
    turnExecutor: {
      async execute(ctx) {
        ctx.reportProgress({ stage: "starting", summary: "Long running turn" });
        await new Promise(resolve => {
          ctx.signal.addEventListener("abort", () => {
            abortedObserved = true;
            setTimeout(resolve, 15);
          }, { once: true });
        });
        return { ok: false, errorCode: "COMPUTER_TURN_CANCELLED", safeMessage: "Turn cancelled.", cancelled: true };
      },
    },
  });

  await connector.run(abort.signal);
  assert.equal(abortedObserved, true);
  const failed = frames.find(f => f.type === "turn.failed" && f.turnRunId === goodDispatch.turnRunId);
  assert.equal(failed?.cancelled, true);
  assert.equal(failed?.errorCode, "COMPUTER_TURN_CANCELLED");
});

test("C1-B2 approval barrier: signed APPROVE, signed DECLINE, replay/bad-sig rejection, timeout and 4403 disconnect fail-closed", async t => {
  const accountSigner = await makeSigner("acc-4");
  const dispatchSigner = await makeSigner("disp-4");
  const wrongSigner = await makeSigner("disp-4");

  // Sub-case 1: APPROVE + bad sig ignored + unbound/replay ignored
  {
    const { wss, origin, computerId } = await startMockCollab(t, dispatchSigner);
    const record = await makeConnectionRecord(accountSigner, origin);
    const dispatch = await signTurnDispatch(dispatchSigner, origin, computerId, makeBaseDispatch(record.realmId));
    const abort = new AbortController();
    const decisions = [];
    const frames = [];

    attachHandshake(wss, computerId, ws => {
      ws.on("app-frame", async frame => {
        frames.push(frame);
        if (frame.type === "turn.approval_request") {
          // 1) Unbound approvalId -> ignored
          ws.send(JSON.stringify(await signApprovalResolved(dispatchSigner, origin, computerId, record.realmId, {
            approvalId: randomUUID(),
            turnRunId: frame.turnRunId,
            decision: "APPROVE",
            decidedByPrincipalId: "human:acc_test_1",
            decidedAt: new Date().toISOString(),
          })));
          // 2) Wrong signer -> ignored
          ws.send(JSON.stringify(await signApprovalResolved(wrongSigner, origin, computerId, record.realmId, {
            approvalId: frame.approvalId,
            turnRunId: frame.turnRunId,
            decision: "APPROVE",
            decidedByPrincipalId: "human:acc_test_1",
            decidedAt: new Date().toISOString(),
          })));
          // 3) Valid signed APPROVE -> settles
          const validApproval = await signApprovalResolved(dispatchSigner, origin, computerId, record.realmId, {
            approvalId: frame.approvalId,
            turnRunId: frame.turnRunId,
            decision: "APPROVE",
            decidedByPrincipalId: "human:acc_test_1",
            decidedAt: new Date().toISOString(),
          });
          ws.send(JSON.stringify(validApproval));
          // 4) Replay same approval -> ignored by replay fence / removed pending
          ws.send(JSON.stringify(validApproval));
        } else if (frame.type === "turn.completed") {
          abort.abort();
        }
      });
      ws.send(JSON.stringify(dispatch));
    });

    const connector = new ComputerConnector({
      connection: record,
      allowInsecureLoopback: true,
      detectRuntimes: async () => [],
      requestedMaxTier: "controlled",
      assertCurrent: () => undefined,
      environment: {},
      turnExecutor: {
        async execute(ctx) {
          const decision = await ctx.requestApproval({
            kind: "TOOL_EXECUTION",
            title: "Approve check",
            safeSummary: "Check with LTAI5tSecretAliyunKey1234",
            requiredApproverPolicy: "COMPUTER_OWNER",
            ttlMs: 5_000,
          });
          decisions.push(decision);
          return {
            ok: true,
            replyBody: "Approved and completed",
            receipt: { engine: "pi", model: "synthetic-pi", durationMs: 5, modelCalls: 1, toolCalls: 1, verifiedTools: [], outcome: "completed" },
          };
        },
      },
    });
    await connector.run(abort.signal);
    assert.deepEqual(decisions, ["APPROVE"]);
    const reqFrame = frames.find(f => f.type === "turn.approval_request");
    assert.equal(reqFrame?.safeSummary.includes("LTAI5tSecretAliyunKey1234"), false);
  }

  // Sub-case 2: Signed DECLINE
  {
    const { wss, origin, computerId } = await startMockCollab(t, dispatchSigner);
    const record = await makeConnectionRecord(accountSigner, origin);
    const dispatch = await signTurnDispatch(dispatchSigner, origin, computerId, makeBaseDispatch(record.realmId));
    const abort = new AbortController();
    const decisions = [];

    attachHandshake(wss, computerId, ws => {
      ws.on("app-frame", async frame => {
        if (frame.type === "turn.approval_request") {
          ws.send(JSON.stringify(await signApprovalResolved(dispatchSigner, origin, computerId, record.realmId, {
            approvalId: frame.approvalId,
            turnRunId: frame.turnRunId,
            decision: "DECLINE",
            decidedByPrincipalId: "human:acc_test_1",
            decidedAt: new Date().toISOString(),
          })));
        } else if (frame.type === "turn.failed") {
          abort.abort();
        }
      });
      ws.send(JSON.stringify(dispatch));
    });

    const connector = new ComputerConnector({
      connection: record,
      allowInsecureLoopback: true,
      detectRuntimes: async () => [],
      requestedMaxTier: "controlled",
      assertCurrent: () => undefined,
      environment: {},
      turnExecutor: {
        async execute(ctx) {
          const decision = await ctx.requestApproval({
            kind: "TOOL_EXECUTION",
            title: "Approve check",
            safeSummary: "Check local command",
            requiredApproverPolicy: "COMPUTER_OWNER",
            ttlMs: 5_000,
          });
          decisions.push(decision);
          return { ok: false, errorCode: "COMPUTER_APPROVAL_DECLINED", safeMessage: "Approval declined." };
        },
      },
    });
    await connector.run(abort.signal);
    assert.deepEqual(decisions, ["DECLINE"]);
  }

  // Sub-case 3: Timeout fail-closed -> DECLINE
  {
    const { wss, origin, computerId } = await startMockCollab(t, dispatchSigner);
    const record = await makeConnectionRecord(accountSigner, origin);
    const dispatch = await signTurnDispatch(dispatchSigner, origin, computerId, makeBaseDispatch(record.realmId));
    const abort = new AbortController();
    const decisions = [];

    attachHandshake(wss, computerId, ws => {
      ws.on("app-frame", frame => {
        if (frame.type === "turn.failed") abort.abort();
      });
      ws.send(JSON.stringify(dispatch));
    });

    const connector = new ComputerConnector({
      connection: record,
      allowInsecureLoopback: true,
      detectRuntimes: async () => [],
      requestedMaxTier: "controlled",
      assertCurrent: () => undefined,
      environment: {},
      turnExecutor: {
        async execute(ctx) {
          const decision = await ctx.requestApproval({
            kind: "TOOL_EXECUTION",
            title: "Short timeout",
            safeSummary: "Wait for timeout",
            requiredApproverPolicy: "COMPUTER_OWNER",
            ttlMs: 80,
          });
          decisions.push(decision);
          return { ok: false, errorCode: "COMPUTER_APPROVAL_EXPIRED", safeMessage: "Approval timed out." };
        },
      },
    });
    await connector.run(abort.signal);
    assert.deepEqual(decisions, ["DECLINE"]);
  }

  // Sub-case 4: 4403 revoked disconnect fail-closed -> DECLINE
  {
    const { wss, origin, computerId } = await startMockCollab(t, dispatchSigner);
    const record = await makeConnectionRecord(accountSigner, origin);
    const dispatch = await signTurnDispatch(dispatchSigner, origin, computerId, makeBaseDispatch(record.realmId));
    const decisions = [];

    attachHandshake(wss, computerId, ws => {
      ws.on("app-frame", frame => {
        if (frame.type === "turn.approval_request") {
          ws.close(4403, "revoked");
        }
      });
      ws.send(JSON.stringify(dispatch));
    });

    const connector = new ComputerConnector({
      connection: record,
      allowInsecureLoopback: true,
      detectRuntimes: async () => [],
      requestedMaxTier: "controlled",
      assertCurrent: () => undefined,
      environment: {},
      turnExecutor: {
        async execute(ctx) {
          const decision = await ctx.requestApproval({
            kind: "TOOL_EXECUTION",
            title: "Disconnect check",
            safeSummary: "Wait for disconnect",
            requiredApproverPolicy: "COMPUTER_OWNER",
            ttlMs: 5_000,
          });
          decisions.push(decision);
          return { ok: false, errorCode: "COMPUTER_TURN_CANCELLED", safeMessage: "Disconnected.", cancelled: true };
        },
      },
    });
    const res = await connector.run(new AbortController().signal);
    assert.deepEqual(res, { state: "reconnect_required", reason: "device_revoked" });
    assert.deepEqual(decisions, ["DECLINE"]);
  }
});

test("C1-B2 real LocalWorkspaceHost integration: isolated workspace executes controlled synthetic turn without mutating sentinel", { skip: process.platform === "win32", timeout: 20_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hara-c1-b2-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const haraHome = join(root, "hara-home");
  const projectDir = join(root, "project");
  await mkdir(haraHome, { recursive: true, mode: 0o700 });
  await mkdir(projectDir, { recursive: true, mode: 0o700 });
  await chmod(haraHome, 0o700);
  await chmod(projectDir, 0o700);
  const sentinelPath = join(projectDir, "sentinel.txt");
  await writeFile(sentinelPath, "sentinel-immutable-v1\n", "utf8");

  const accountSigner = await makeSigner("acc-host");
  const dispatchSigner = await makeSigner("disp-host");
  const { wss, origin, computerId } = await startMockCollab(t, dispatchSigner);
  const record = await makeConnectionRecord(accountSigner, origin);

  const store = new ComputerConnectionStore(haraHome);
  store.save(record, null);
  const saved = store.snapshot();
  assert.ok(saved);
  const selection = store.selectWorkspace(projectDir);
  const lease = store.acquireRunLease(selection, "controlled");
  let workspace;
  try {
    workspace = await prepareComputerWorkspaceHost(store, selection, lease, {
      allowRemoteExecution: true,
      maxTier: "controlled",
      configureSynthetic: true,
    });
    assert.ok(workspace.turnExecutor, "allowRemoteExecution=true must expose turnExecutor");

    const dispatch = await signTurnDispatch(
      dispatchSigner, origin, computerId,
      makeBaseDispatch(record.realmId, { runtimeId: "pi", permissionTier: "CONTROLLED", prompt: "hello" }),
    );
    const frames = [];
    const abort = new AbortController();

    attachHandshake(wss, computerId, ws => {
      ws.on("app-frame", frame => {
        frames.push(frame);
        if (frame.type === "turn.completed" || frame.type === "turn.failed") {
          abort.abort();
        }
      });
      ws.send(JSON.stringify(dispatch));
    });

    const connector = new ComputerConnector({
      connection: saved.record,
      allowInsecureLoopback: true,
      detectRuntimes: async () => [],
      requestedMaxTier: "controlled",
      turnExecutor: workspace.turnExecutor,
      assertCurrent: () => { store.assertCurrent(saved.text); lease.assertCurrent(); workspace.assertCurrent(); },
      environment: {},
    });

    const res = await connector.run(abort.signal);
    assert.deepEqual(res, { state: "stopped" });

    const completed = frames.find(f => f.type === "turn.completed" && f.turnRunId === dispatch.turnRunId);
    assert.ok(completed, "expected real LocalWorkspaceHost turn.completed, got: " + JSON.stringify(frames));
    assert.match(completed.replyBody, /Hara/i);
    assert.equal(completed.receipt.engine, "pi");
    assert.equal(completed.receipt.outcome, "completed");
    assert.ok(completed.receipt.modelCalls >= 1);
    assert.equal(completed.replyBody.includes(haraHome), false);

    // Sentinel file in user project directory must remain completely untouched.
    assert.equal(await readFile(sentinelPath, "utf8"), "sentinel-immutable-v1\n");
  } finally {
    await workspace?.close();
    lease();
  }
});
