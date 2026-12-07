import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { CollabDispatchVerifier, ComputerApprovalReplayFence } from "../dist/computer/dispatch-auth.js";

const header = { protocolVersion: 1 };
const defaultOrigin = "http://127.0.0.1:7300";
const jwksPath = "/.well-known/hara-collab-jwks.json";
const hash = text => createHash("sha256").update(text, "utf8").digest("hex");
const signal = () => new AbortController().signal;
const refusal = /COMPUTER_DISPATCH_SIGNATURE_INVALID/;

async function signer(kid = "dispatch-fixture") {
  const pair = await generateKeyPair("ES256", { extractable: true });
  return { ...pair, jwk: { ...await exportJWK(pair.publicKey), kid, alg: "ES256", use: "sig" } };
}
function binding(origin = defaultOrigin) {
  return { collabOrigin: origin, region: "CN", realmId: randomUUID(), computerId: randomUUID(), allowInsecureLoopback: true };
}
function turn(b) {
  return { ...header, type: "turn.dispatch", turnRunId: randomUUID(), realmId: b.realmId, channelId: randomUUID(),
    channelKind: "DM", triggerMessageId: randomUUID(), agentId: randomUUID(), runtimeId: "agy", model: "default",
    permissionTier: "CONTROLLED", actorPrincipalId: "human:fixture-a",
    audienceFloor: { realmId: b.realmId, principalIds: ["human:fixture-b", "human:fixture-a"], signedToken: "" },
    prompt: "synthetic only; never execute", recentMessages: [],
  };
}
function turnClaims(b, frame) {
  return {
    sub: frame.agentId, jti: frame.turnRunId, hara_region: b.region, realm_id: b.realmId,
    channel_id: frame.channelId, channel_kind: frame.channelKind, computer_id: b.computerId,
    actor_principal_id: frame.actorPrincipalId, permission_tier: frame.permissionTier,
    audience_principals_sha256: hash(frame.audienceFloor.principalIds.slice().sort().join("\n")),
    ...(frame.attachedPaths?.length ? { attached_paths_sha256: hash(frame.attachedPaths.join("\n")) } : {}),
  };
}
function approval(b) {
  return { ...header, type: "approval.resolved", approvalId: randomUUID(), turnRunId: randomUUID(),
    decision: "APPROVE", decidedByPrincipalId: "human:fixture-owner", decidedAt: new Date().toISOString(), signature: "" };
}
function approvalClaims(b, frame) {
  return { sub: frame.decidedByPrincipalId, jti: frame.approvalId, hara_region: b.region,
    realm_id: b.realmId, computer_id: b.computerId, turn_run_id: frame.turnRunId,
    approval_id: frame.approvalId, decision: frame.decision, decided_at: frame.decidedAt };
}
async function token(key, b, claims, opts = {}) {
  const now = Math.floor(Date.now() / 1000), at = opts.iat ?? now;
  const { sub, jti, ...rest } = claims;
  return new SignJWT(rest).setProtectedHeader({ alg: "ES256",
    typ: opts.typ ?? "hara-audience-floor+jwt", kid: opts.kid ?? key.jwk.kid, ...opts.header })
    .setIssuer(opts.iss ?? b.collabOrigin).setAudience(opts.aud ?? "hara-computer-turn")
    .setSubject(sub).setJti(jti).setIssuedAt(at).setExpirationTime(opts.exp ?? at + 300).sign(key.privateKey);
}
async function signedTurn(key, b, frame = turn(b), opts = {}, override = {}) {
  return { ...frame, audienceFloor: { ...frame.audienceFloor,
    signedToken: await token(key, b, { ...turnClaims(b, frame), ...override }, opts) } };
}
async function signedApproval(key, b, frame = approval(b), opts = {}, override = {}) {
  return { ...frame, signature: await token(key, b, { ...approvalClaims(b, frame), ...override },
    { typ: "hara-approval-decision+jwt", aud: "hara-computer-approval", ...opts }) };
}
function fixtureFetch(b, getKeys) {
  let calls = 0;
  return { get calls() { return calls; }, async fetch(url, init) {
    calls++;
    assert.equal(url, b.collabOrigin + jwksPath);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.equal(new Headers(init.headers).has("authorization"), false);
    assert.equal(new Headers(init.headers).has("cookie"), false);
    return new Response(JSON.stringify(getKeys()), { headers: { "content-type": "application/json" } });
  } };
}

test("Dispatch proof binds every frozen claim to the authenticated welcome and outer turn", async () => {
  const b = binding(), key = await signer(), http = fixtureFetch(b, () => ({ keys: [key.jwk] }));
  const verifier = new CollabDispatchVerifier(b, http.fetch);
  const valid = await signedTurn(key, b);
  await verifier.verifyTurn(valid, signal());
  // Canonical sorted principal digest is stable for the same unique set.
  await verifier.verifyTurn({ ...valid, audienceFloor: { ...valid.audienceFloor,
    principalIds: [...valid.audienceFloor.principalIds].reverse() } }, signal());
  assert.equal(http.calls, 1);
  const claims = turnClaims(b, valid);
  const mismatches = {
    sub: randomUUID(), jti: randomUUID(), hara_region: "GLOBAL", realm_id: randomUUID(),
    channel_id: randomUUID(), channel_kind: "PUBLIC", computer_id: randomUUID(),
    actor_principal_id: "human:other", permission_tier: "FULL_PROTECTED",
    audience_principals_sha256: "0".repeat(64),
  };
  assert.deepEqual(Object.keys(mismatches).sort(), Object.keys(claims).sort());
  for (const [name, wrong] of Object.entries(mismatches)) {
    const bad = await signedTurn(key, b, valid, {}, { [name]: wrong });
    await assert.rejects(verifier.verifyTurn(bad, signal()), refusal);
  }
  for (const outer of [
    { ...valid, realmId: randomUUID() },
    { ...valid, channelKind: "PRIVATE" },
    { ...valid, audienceFloor: { ...valid.audienceFloor, realmId: randomUUID() } },
    { ...valid, audienceFloor: { ...valid.audienceFloor, principalIds: [] } },
    { ...valid, audienceFloor: { ...valid.audienceFloor, principalIds: ["human:fixture-a", "human:fixture-a"] } },
    { ...valid, audienceFloor: { ...valid.audienceFloor, principalIds: ["human:fixture-c"] } },
  ]) await assert.rejects(verifier.verifyTurn(outer, signal()), refusal);
  // Missing and extra claims are not silently promoted into authority.
  await assert.rejects(verifier.verifyTurn(await signedTurn(key, b, valid, {}, { channel_kind: undefined }), signal()), refusal);
  await assert.rejects(verifier.verifyTurn(await signedTurn(key, b, valid, {}, { extra_claim: "unreviewed" }), signal()), refusal);
  assert.equal(http.calls, 1);
});

test("Dispatch attachment claim is symmetric, order-preserving and compatible with omitted or empty attachments", async () => {
  const b = binding(), key = await signer(), http = fixtureFetch(b, () => ({ keys: [key.jwk] }));
  const verifier = new CollabDispatchVerifier(b, http.fetch);
  const legacy = await signedTurn(key, b);
  await verifier.verifyTurn(legacy, signal());
  await verifier.verifyTurn({ ...legacy, attachedPaths: [] }, signal());
  for (const frame of [legacy, { ...legacy, attachedPaths: [] }]) {
    for (const claim of [hash(""), "0".repeat(64), null]) {
      await assert.rejects(verifier.verifyTurn(await signedTurn(key, b, frame, {}, { attached_paths_sha256: claim }), signal()), refusal);
    }
  }

  const ordered = await signedTurn(key, b, { ...turn(b), attachedPaths: ["docs/guide.md", "notes.txt"] });
  await verifier.verifyTurn(ordered, signal());
  await verifier.verifyTurn(await signedTurn(key, b, { ...turn(b), attachedPaths: ["README.md"] }), signal());
  for (const attachedPaths of [
    ["notes.txt", "docs/guide.md"],
    ["docs/guide.md"],
    ["docs/guide.md", "notes.txt", "other.md"],
    ["docs/guide.md", "other.md"],
    [],
    undefined,
  ]) await assert.rejects(verifier.verifyTurn({ ...ordered, attachedPaths }, signal()), refusal);
  for (const claim of [undefined, "0".repeat(64), hash("notes.txt\ndocs/guide.md"), null, 1]) {
    await assert.rejects(verifier.verifyTurn(await signedTurn(key, b, ordered, {}, { attached_paths_sha256: claim }), signal()), refusal);
  }
  await assert.rejects(verifier.verifyTurn({ ...legacy, attachedPaths: ["README.md"] }, signal()), refusal);
  assert.equal(http.calls, 1);
});

test("Dispatch attachment paths reject noncanonical entries, control delimiters and duplicates without reading files", async () => {
  const b = binding(), key = await signer(), http = fixtureFetch(b, () => ({ keys: [key.jwk] }));
  const verifier = new CollabDispatchVerifier(b, http.fetch);
  for (const attachedPaths of [
    ["/fixture.md"], ["../fixture.md"], ["docs/../fixture.md"], ["docs//fixture.md"],
    ["docs/./fixture.md"], ["C:/fixture.md"], ["docs\\fixture.md"],
    ["docs/fixture.md\n"], ["docs/fixture\nnotes.md"], ["docs/fixture\u0085.md"],
    [" docs/fixture.md"], ["docs/fixture.md", "docs/fixture.md"],
  ]) {
    const signed = await signedTurn(key, b, { ...turn(b), attachedPaths });
    await assert.rejects(verifier.verifyTurn(signed, signal()), refusal);
  }
  assert.equal(http.calls, 0);
});

test("Dispatch proof rejects wrong key, issuer, audience, header and non-300-second windows", async () => {
  const b = binding(), key = await signer(), other = await signer(key.jwk.kid);
  const http = fixtureFetch(b, () => ({ keys: [key.jwk] }));
  const verifier = new CollabDispatchVerifier(b, http.fetch);
  const good = await signedTurn(key, b);
  await verifier.verifyTurn(good, signal());
  const now = Math.floor(Date.now() / 1000);
  const badOptions = [
    { iss: "https://different.example.test" },
    { aud: "hara-computer-approval" },
    { aud: ["hara-computer-turn", "hara-relay"] },
    { typ: "JWT" },
    { header: { jku: "https://untrusted.example.test/jwks" } },
    { header: { jwk: key.jwk } },
    { header: { x5u: "https://untrusted.example.test/cert" } },
    { iat: now + 60 },
    { iat: now - 301 },
    { iat: now, exp: now + 301 },
    { iat: now - 1, exp: now + 1 },
  ];
  for (const options of badOptions) await assert.rejects(verifier.verifyTurn(await signedTurn(key, b, good, options), signal()), refusal);
  await assert.rejects(verifier.verifyTurn(await signedTurn(other, b, good), signal()), refusal);
  assert.equal(http.calls, 1); // no embedded URL, Account JWT key, or verification fallback
});

test("Dispatch JWKS rotation only reads the pinned endpoint; private, duplicate and oversized JWKS fail closed", async () => {
  const b = binding(), old = await signer("old-dispatch"), next = await signer("new:dispatch");
  let keys = { keys: [old.jwk] };
  const http = fixtureFetch(b, () => keys);
  const verifier = new CollabDispatchVerifier(b, http.fetch);
  await verifier.verifyTurn(await signedTurn(old, b), signal());
  keys = { keys: [next.jwk] };
  await verifier.verifyTurn(await signedTurn(next, b), signal());
  assert.equal(http.calls, 2);
  await assert.rejects(verifier.verifyTurn(await signedTurn(old, b), signal()), refusal);
  assert.equal(http.calls, 3);
  const badSets = [
    { keys: [] },
    { keys: [{ ...old.jwk, d: "synthetic-private-field" }] },
    { keys: [old.jwk, old.jwk] },
    { keys: [{ ...old.jwk, use: "enc" }] },
    { keys: [{ ...old.jwk, alg: "RS256" }] },
    { keys: [{ ...old.jwk, extra: "a".repeat(65536) }] },
  ];
  const valid = await signedTurn(old, b);
  for (const bad of badSets) {
    const source = fixtureFetch(b, () => bad);
    await assert.rejects(new CollabDispatchVerifier(b, source.fetch).verifyTurn(valid, signal()), refusal);
    assert.equal(source.calls, 1);
  }
  assert.throws(() => new CollabDispatchVerifier({ ...b, allowInsecureLoopback: false }));
  assert.throws(() => new CollabDispatchVerifier({ ...b, collabOrigin: b.collabOrigin + "?key=synthetic" }));
});

test("real loopback Dispatch JWKS refuses HTTP redirects and cancellation without a second destination", { timeout: 8000 }, async t => {
  let pinned = 0, redirected = 0;
  const server = createServer((req, res) => {
    if (req.url === jwksPath) { pinned++; res.writeHead(302, { Location: "/unexpected-jwks" }).end(); }
    else { redirected++; res.writeHead(200).end("{}"); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const b = binding("http://127.0.0.1:" + server.address().port), key = await signer();
  const verifier = new CollabDispatchVerifier(b);
  const good = await signedTurn(key, b);
  await assert.rejects(verifier.verifyTurn(good, signal()), refusal);
  assert.equal(pinned, 1); assert.equal(redirected, 0);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(verifier.verifyTurn(good, abort.signal), refusal);
  assert.equal(pinned, 1); assert.equal(redirected, 0);
});

test("Approval signatures require an existing exact local pending identity and consume only once across reconnect", async () => {
  const b = binding(), key = await signer(), http = fixtureFetch(b, () => ({ keys: [key.jwk] }));
  const fence = new ComputerApprovalReplayFence();
  const verifier = new CollabDispatchVerifier(b, http.fetch, fence);
  const frame = await signedApproval(key, b);
  const pending = { approvalId: frame.approvalId, turnRunId: frame.turnRunId };
  await assert.rejects(verifier.verifyApproval(frame, null, signal()), refusal);
  await assert.rejects(verifier.verifyApproval(frame, { ...pending, turnRunId: randomUUID() }, signal()), refusal);
  assert.equal(http.calls, 0);
  const mismatches = {
    sub: "human:other", jti: randomUUID(), hara_region: "GLOBAL", realm_id: randomUUID(),
    computer_id: randomUUID(), turn_run_id: randomUUID(), approval_id: randomUUID(),
    decision: "DECLINE", decided_at: "2026-01-01T00:00:00.000Z",
  };
  for (const [name, wrong] of Object.entries(mismatches)) {
    const bad = await signedApproval(key, b, frame, {}, { [name]: wrong });
    await assert.rejects(verifier.verifyApproval(bad, pending, signal()), refusal);
  }
  await assert.rejects(verifier.verifyApproval(await signedApproval(key, b, frame, { aud: "hara-computer-turn" }), pending, signal()), refusal);
  await verifier.verifyApproval(frame, pending, signal());
  await assert.rejects(verifier.verifyApproval(frame, pending, signal()), refusal);
  const reconnect = new CollabDispatchVerifier(b, http.fetch, fence);
  await assert.rejects(reconnect.verifyApproval(frame, pending, signal()), refusal);
  const another = await signedApproval(key, b), local = { approvalId: another.approvalId, turnRunId: another.turnRunId };
  const concurrent = await Promise.allSettled([
    verifier.verifyApproval(another, local, signal()), verifier.verifyApproval(another, local, signal()),
  ]);
  assert.equal(concurrent.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(concurrent.filter(result => result.status === "rejected").length, 1);
});
