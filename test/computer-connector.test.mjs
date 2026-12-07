import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, verify } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from "jose";
import { WebSocketServer } from "ws";
import {
  computerAuthorizationProofPayload, computerHttpOrigin, computerInboundFrame, computerWsProofPayload,
  computerWsUrl, p256Signature, redactOutboundPayload, sha256,
} from "../dist/computer/protocol.js";
import { ComputerConnectionStore, verifyComputerConnection } from "../dist/computer/connection.js";
import { authorizeComputer } from "../dist/computer/authorize.js";
import { ComputerConnector, computerReconnectDelay, probeComputerRuntimes } from "../dist/computer/connector.js";
import { readComputerStatus } from "../dist/computer/status.js";
import { prepareComputerWorkspaceHost } from "../dist/computer/workspace-host.js";
import { parseComputerStartOptions, computerLocalAdmissionRefusal } from "../dist/computer/local-authority.js";

const fixtureIssuer = "https://account.example.test";
const audience = "hara-computer";
const header = { protocolVersion: 1 };
const env = { FIXTURE_TOKEN: "opaque-c0-fixture-credential", CONFIG_ECHO: "opaque-env-value" };
const nativeRows = [
  { runtimeId: "agy", ready: false, version: "1.5.25", authMode: "host-login", models: [] },
  { runtimeId: "claude-code", ready: false, version: "2.1.336", authMode: "host-login", models: [] },
  { runtimeId: "codex", ready: false, version: "1.2.3", authMode: "host-login", models: [] },
  { runtimeId: "pi", ready: false, version: "1.5.0", authMode: "api-key", models: [] },
];
const hash = value => createHash("sha256").update(value, "utf8").digest("hex");
const wireProof = (action, secret, challengeId, thumbprint) =>
  Buffer.from(["hara-computer-auth-v1", action, "CN", challengeId, hash(secret), thumbprint].join("\n"));
async function signing(kid = "fixture-account-key") {
  const pair = await generateKeyPair("ES256", { extractable: true });
  return { ...pair, jwk: { ...await exportJWK(pair.publicKey), kid, alg: "ES256", use: "sig" } };
}
function deviceKeys() {
  const k = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = k.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  return { ...k, spki, thumbprint: hash(spki), pkcs8: k.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url") };
}
async function issue(signer, spki, deviceId, realmId, overrides = {}, options = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    account_id: "account_fixture", hara_region: "CN", realm_id: realmId,
    device_id: deviceId, device_kind: "computer", token_use: "computer", credential_version: 1,
    device_platform: "macos", device_public_key_spki: spki, device_key_sha256: hash(spki),
    ...overrides,
  }).setProtectedHeader({ alg: "ES256", kid: signer.jwk.kid, typ: "JWT" })
    .setIssuer(options.issuer ?? fixtureIssuer).setAudience(options.audience ?? audience).setSubject("account_fixture")
    .setIssuedAt(now).setJti(options.jti ?? randomUUID()).setExpirationTime(now + 600).sign(signer.privateKey);
}
async function connection(signer, collabOrigin, fields = {}) {
  const key = deviceKeys(), deviceId = randomUUID(), realmId = randomUUID();
  const token = await issue(signer, key.spki, deviceId, realmId);
  const expiry = JSON.parse(Buffer.from(token.split(".")[1], "base64url")).exp * 1000;
  return {
    schemaVersion: 1, region: "CN", deviceId, realmId, label: "Fixture computer", platform: "macos",
    accountOrigin: "http://127.0.0.1:7200", collabOrigin, issuer: fixtureIssuer, audience,
    verificationKey: signer.jwk, deviceCredential: token, expiresAt: expiry, publicKeySpki: key.spki,
    publicKeyThumbprint: key.thumbprint, privateKeyPkcs8: key.pkcs8, ...fields,
  };
}
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "hara-computer-fixture-"));
  await chmod(home, 0o700);
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test("strict wire schemas, action-bound signatures and loopback-only insecure transport", () => {
  const key = deviceKeys(), id = randomUUID(), secret = randomBytes(32).toString("base64url");
  const proof = computerAuthorizationProofPayload("exchange", "CN", id, secret, key.thumbprint);
  assert.deepEqual(proof, wireProof("exchange", secret, id, key.thumbprint));
  const signed = Buffer.from(p256Signature(proof, key.privateKey), "base64url");
  assert.equal(verify("sha256", proof, key.publicKey, signed), true);
  assert.equal(verify("sha256", wireProof("status", secret, id, key.thumbprint), key.publicKey, signed), false);
  const challengeNonce = randomBytes(32).toString("base64url");
  assert.equal(computerWsProofPayload(id, id, challengeNonce).toString(), ["hara-computer-ws-v1", id, id, challengeNonce].join("\n"));
  const challenge = { ...header, type: "computer.challenge", challengeNonce, serverTimeMs: Date.now() };
  assert.equal(computerInboundFrame.safeParse(challenge).success, true);
  assert.equal(computerInboundFrame.safeParse({ ...challenge, extra: "not-permitted" }).success, false);
  assert.equal(computerInboundFrame.safeParse({ ...challenge, challengeNonce: "A".repeat(42) }).success, false);
  assert.equal(computerInboundFrame.safeParse({ ...header, type: "shell.exec" }).success, false);
  assert.equal(computerWsUrl("http://127.0.0.1:7300", true).href, "ws://127.0.0.1:7300/v1/computers/ws");
  assert.equal(computerWsUrl("https://collab.example.test", false).href, "wss://collab.example.test/v1/computers/ws");
  for (const raw of ["http://127.0.0.1:7300", "http://public.example.test", "https://user:password@collab.example.test",
    "https://collab.example.test?token=synthetic", "https://collab.example.test/#secret", "https://collab.example.test/unexpected"]) {
    assert.throws(() => computerHttpOrigin(raw, false));
  }
  assert.throws(() => computerHttpOrigin("http://public.example.test", true));
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map(n => computerReconnectDelay(n, () => 0)), [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  assert.equal(computerReconnectDelay(0, () => 1), 1200);
  assert.equal(computerReconnectDelay(6, () => 1), 30000);
});

test("outbound redaction removes known and patterned credentials plus local paths", () => {
  const sentinels = [
    "opaque-c0-fixture-credential", "opaque-env-value", "Bearer abcdefghijklmnopqrstuvwxyz0123456789",
    "sk-" + "a".repeat(48), "AKIA" + "A".repeat(16), "LTAI" + "B".repeat(20),
    "-----BEGIN PRIVATE KEY-----\n" + "A".repeat(128) + "\n-----END PRIVATE KEY-----",
    "/Users/synthetic/private folder/.hara/config.json", "C:\\Users\\synthetic\\secret.txt", "~/.hara/credential.json",
    "opaque-known-credential",
  ];
  const result = JSON.stringify(redactOutboundPayload({
    summary: sentinels.map(value => "observed " + value), nested: { token: "unmarked-field-value" },
  }, env, ["opaque-known-credential"]));
  for (const secret of sentinels) assert.equal(result.includes(secret), false, "secret class still present");
  assert.equal(result.includes("unmarked-field-value"), false);
  assert.match(result, /redacted local path/);
  const original = { summary: "opaque-env-value" };
  redactOutboundPayload(original, env);
  assert.deepEqual(original, { summary: "opaque-env-value" });
});

test("private connection is one owner-only file, CAS and run lease reject drift", { skip: process.platform === "win32" }, async t => {
  const home = await fixture(t);
  const record = await connection(await signing(), "http://127.0.0.1:7300");
  const store = new ComputerConnectionStore(home);
  assert.equal(store.snapshot(), null);
  await verifyComputerConnection(record, true);
  store.save(record, null);
  const filename = join(home, "computer", "connection.json");
  assert.equal((await lstat(filename)).mode & 0o777, 0o600);
  assert.equal((await lstat(join(home, "computer"))).mode & 0o777, 0o700);
  assert.equal((await lstat(filename)).nlink, 1);
  assert.deepEqual(store.snapshot().record, record);
  assert.throws(() => store.save({ ...record, label: "changed" }, "not-the-observed-generation"), /COMPUTER_PRIVATE_STORE_UNAVAILABLE/);
  const release = store.acquireRunLease();
  assert.throws(() => store.acquireRunLease(), /COMPUTER_ALREADY_RUNNING/);
  release();
  store.acquireRunLease()();
  const bytes = await readFile(filename);
  await chmod(filename, 0o644);
  assert.throws(() => store.snapshot(), /COMPUTER_PRIVATE_STORE_UNAVAILABLE/);
  assert.equal((await lstat(filename)).mode & 0o777, 0o644);
  await chmod(filename, 0o600);
  const alias = join(home, "copy-link");
  await link(filename, alias);
  assert.throws(() => store.snapshot(), /COMPUTER_PRIVATE_STORE_UNAVAILABLE/);
  await unlink(alias);
  await unlink(filename);
  await writeFile(alias, bytes, { mode: 0o600 });
  await symlink(alias, filename);
  assert.throws(() => store.snapshot(), /COMPUTER_PRIVATE_STORE_UNAVAILABLE/);
  assert.deepEqual(await readFile(alias), bytes);
  await assert.rejects(verifyComputerConnection({ ...record, realmId: randomUUID() }, true), /COMPUTER_CREDENTIAL_INVALID/);
  await assert.rejects(verifyComputerConnection({ ...record, collabOrigin: "https://nonloopback.example.test" }, true), /COMPUTER_CREDENTIAL_INVALID/);
  await assert.rejects(verifyComputerConnection(record, false), /COMPUTER_CREDENTIAL_INVALID/);
});

test("C1 local Workspace choice rejects homes, protected roots, symlink components, private state, and a replaced directory", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await fixture(t)), home = join(root, "state"), project = join(root, "project");
  const store = new ComputerConnectionStore(home);
  await mkdir(project, { mode: 0o700 });
  await mkdir(join(project, "nested"), { mode: 0o700 });
  await mkdir(join(root, ".ssh"), { mode: 0o700 });
  await mkdir(join(root, ".hara"), { mode: 0o700 });
  await symlink(project, join(root, "alias"));
  await writeFile(join(root, "file"), "fixture");
  const invalid = ["/", "/System", "/usr", userInfo().homedir, process.env.HOME, home, join(home, "computer"), root,
    join(root, ".ssh"), join(root, ".hara"), join(root, "alias"), join(root, "alias", "nested"),
    join(root, "missing"), join(root, "file"), "./project", project + "/../project"];
  for (const path of invalid) assert.throws(() => store.selectWorkspace(path), /COMPUTER_WORKSPACE_INVALID/);
  await chmod(project, 0o777);
  assert.throws(() => store.selectWorkspace(project), /COMPUTER_WORKSPACE_INVALID/);
  await chmod(project, 0o700);
  const scope = store.selectWorkspace(project);
  assert.equal(scope.path, project);
  assert.equal(scope.ino, String((await lstat(project, { bigint: true })).ino));
  const lease = store.acquireRunLease(scope);
  assert.deepEqual(store.leaseStatus(), { lease: "present_unverified", workspace: "selected" });
  await rename(project, join(root, "previous-project"));
  await mkdir(project, { mode: 0o700 });
  assert.throws(() => lease.assertCurrent(), /COMPUTER_WORKSPACE_CHANGED/);
  assert.deepEqual(store.leaseStatus(), { lease: "present_unverified", workspace: "changed" });
  lease();
  assert.deepEqual(store.leaseStatus(), { lease: "absent", workspace: "none" });
});

test("C1 prepares a real isolated LocalWorkspaceHost and retires only its owned transient root, without reading or changing the project", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await fixture(t)), home = join(root, "state"), project = join(root, "project");
  await mkdir(project, { mode: 0o700 });
  await writeFile(join(project, "README.md"), "PRIVATE_PROJECT_SENTINEL");
  const store = new ComputerConnectionStore(home), scope = store.selectWorkspace(project), lease = store.acquireRunLease(scope);
  const prepared = await prepareComputerWorkspaceHost(store, scope, lease);
  try {
    prepared.assertCurrent();
    const entries = (await readdir(join(home, "computer"))).filter(name => name.startsWith("workspace-session-"));
    assert.equal(entries.length, 1);
    const stateRoot = join(home, "computer", entries[0]);
    assert.equal((await lstat(stateRoot)).mode & 0o777, 0o700);
    const marker = JSON.parse(await readFile(join(stateRoot, ".hara", "workspace-root-v1.json"), "utf8"));
    assert.equal(marker.kind, "hara-workspace");
    assert.deepEqual(await readdir(project), ["README.md"]);
    assert.equal(await readFile(join(project, "README.md"), "utf8"), "PRIVATE_PROJECT_SENTINEL");
    assert.equal(store.snapshot(), null);
  } finally { await prepared.close(); lease(); }
  assert.deepEqual(await readdir(join(home, "computer")), []);
  assert.deepEqual(await readdir(project), ["README.md"]);
});

test("C1 status projects only offline enrollment and four metadata rows; no credential, path, PID, or readiness claim", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await fixture(t)), home = join(root, "state"), project = join(root, "project");
  const unknown = await readComputerStatus({ store: ComputerConnectionStore.openExisting(home), audience, allowInsecureLoopback: true,
    signal: new AbortController().signal, detectRuntimes: async () => [] });
  assert.equal(unknown.credential, "missing");
  assert.equal(unknown.runtimes.length, 4);
  assert.ok(unknown.runtimes.every(row => row.state === "unverified"));
  await assert.rejects(lstat(home), { code: "ENOENT" });
  await mkdir(project, { mode: 0o700 });
  const store = new ComputerConnectionStore(home);
  const record = await connection(await signing(), "http://127.0.0.1:7300", { label: "PRIVATE_LABEL_SENTINEL" });
  store.save(record, null);
  const filename = join(home, "computer", "connection.json");
  const before = await lstat(filename, { bigint: true });
  const selected = store.selectWorkspace(project), release = store.acquireRunLease(selected);
  try {
    const output = await readComputerStatus({ store: ComputerConnectionStore.openExisting(home), audience, allowInsecureLoopback: true,
      signal: new AbortController().signal, detectRuntimes: async () => nativeRows.map(row => row.runtimeId === "agy"
        ? { ...row, version: "PRIVATE_VERSION_SENTINEL" } : row) });
    assert.equal(output.deviceId, record.deviceId);
    assert.equal(output.realmId, record.realmId);
    assert.equal(output.region, "CN");
    assert.equal(output.credential, "verified");
    assert.equal(output.online, "unverified");
    assert.equal(output.lease, "present_unverified");
    assert.equal(output.workspace, "selected");
    assert.equal(output.execution, "not_enabled");
    assert.equal(output.runtimes.length, 4);
    assert.equal(output.runtimes.find(row => row.runtimeId === "agy").version, null);
    assert.ok(output.runtimes.every(row => row.authentication === "unverified"));
    for (const value of [record.deviceCredential, record.privateKeyPkcs8, record.publicKeySpki, record.label, project, home, "PRIVATE_VERSION_SENTINEL"]) {
      assert.ok(!JSON.stringify(output).includes(value));
    }
    const after = await lstat(filename, { bigint: true });
    assert.equal(after.ino, before.ino); assert.equal(after.ctimeNs, before.ctimeNs); assert.equal(after.mtimeNs, before.mtimeNs);
  } finally { release(); }
  const output = await readComputerStatus({ store, audience, allowInsecureLoopback: false, signal: new AbortController().signal, detectRuntimes: async () => [] });
  assert.equal(output.credential, "unverified");
});

test("C1 status refuses a stale enrollment after the asynchronous metadata scan", { skip: process.platform === "win32" }, async t => {
  const home = await realpath(await fixture(t)), store = new ComputerConnectionStore(home);
  const record = await connection(await signing(), "http://127.0.0.1:7300");
  store.save(record, null);
  const previous = store.snapshot().text;
  const successor = await connection(await signing(), "http://127.0.0.1:7300");
  await assert.rejects(readComputerStatus({ store, audience, allowInsecureLoopback: true,
    signal: new AbortController().signal, detectRuntimes: async () => {
      store.save(successor, previous);
      return nativeRows;
    } }), /COMPUTER_CONNECTION_CHANGED/);
  assert.deepEqual(store.snapshot().record, successor);
});

test("C1 disconnect is offline, idempotent, and refuses an outstanding lease, altered permissions, hard links and symlinks", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await fixture(t)), home = join(root, "state");
  const store = new ComputerConnectionStore(home);
  const record = await connection(await signing(), "http://127.0.0.1:7300");
  store.save(record, null);
  const target = join(home, "computer", "connection.json"), other = join(root, "unrelated");
  const bytes = await readFile(target);
  await writeFile(other, "preserve");
  const lease = store.acquireRunLease();
  assert.throws(() => store.disconnect(), /COMPUTER_ALREADY_RUNNING/);
  assert.deepEqual(await readFile(target), bytes);
  lease();
  await chmod(target, 0o644);
  assert.throws(() => store.snapshot(), /COMPUTER_PRIVATE_STORE_UNAVAILABLE/);
  assert.throws(() => store.disconnect(), /COMPUTER_PRIVATE_STORE_UNAVAILABLE/);
  assert.equal((await lstat(target)).mode & 0o777, 0o644);
  await chmod(target, 0o600);
  const alias = join(root, "alias");
  await link(target, alias);
  assert.throws(() => store.disconnect(), /COMPUTER_PRIVATE_STORE_UNAVAILABLE/);
  assert.deepEqual(await readFile(alias), bytes);
  await unlink(alias);
  await rename(target, alias);
  await symlink(alias, target);
  assert.throws(() => store.disconnect(), /COMPUTER_PRIVATE_STORE_UNAVAILABLE/);
  assert.deepEqual(await readFile(alias), bytes);
  await unlink(target);
  await rename(alias, target);
  assert.equal(store.disconnect(), true);
  assert.equal(store.snapshot(), null);
  assert.equal(store.disconnect(), false);
  assert.equal(await readFile(other, "utf8"), "preserve");
  assert.deepEqual(store.leaseStatus(), { lease: "absent", workspace: "none" });
});

test("C1 status and disconnect do not repair or create a private store; real CLI disconnect prints a remote-revocation reminder", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await fixture(t)), home = join(root, "state");
  const childEnv = { PATH: process.env.PATH, HOME: root, HARA_HOME: home, HARA_ALLOW_INSECURE_LOOPBACK: "1" };
  const run = args => execFileSync(process.execPath, ["runtime-bootstrap.cjs", "computer", ...args], { env: childEnv, encoding: "utf8" });
  const help = run(["--help"]);
  assert.match(help, /start \[--workspace <absolute-directory>\]/);
  assert.match(help, /computer status/);
  assert.match(help, /computer disconnect/);
  assert.match(run(["disconnect"]), /No local computer enrollment/);
  await assert.rejects(lstat(home), { code: "ENOENT" });
  const store = new ComputerConnectionStore(home);
  await chmod(join(home, "computer"), 0o755);
  assert.throws(() => ComputerConnectionStore.openExisting(home), /COMPUTER_PRIVATE_STORE_UNAVAILABLE/);
  assert.equal((await lstat(join(home, "computer"))).mode & 0o777, 0o755);
  await chmod(join(home, "computer"), 0o700);
  const record = await connection(await signing(), "http://127.0.0.1:7300");
  store.save(record, null);
  let badStart;
  try { run(["start", "--workspace", root]); }
  catch (error) { badStart = error; }
  assert.equal(badStart?.status, 1);
  assert.match(badStart.stderr, /Select an existing, canonical/);
  assert.ok(!badStart.stderr.includes(root));
  assert.deepEqual(await readdir(join(home, "computer")), ["connection.json"]);
  const output = run(["disconnect"]);
  assert.match(output, /Local computer enrollment removed/);
  assert.match(output, /Revoke this computer in the web console/);
  assert.ok(!output.includes(record.deviceCredential));
  assert.ok(!output.includes(record.privateKeyPkcs8));
  assert.equal(store.snapshot(), null);
});

test("C1 enrollment lease is checked before creating an Account authorization", { skip: process.platform === "win32" }, async t => {
  const home = await realpath(await fixture(t)), store = new ComputerConnectionStore(home);
  const old = store.acquireRunLease();
  old();
  const successor = store.acquireRunLease();
  let network = 0;
  try {
    await assert.rejects(authorizeComputer({ store, accountOrigin: "http://127.0.0.1:7200",
      webOrigin: "http://127.0.0.1:5174", region: "CN", label: "Fixture", platform: "macos", audience,
      allowInsecureLoopback: true, signal: new AbortController().signal, assertLease: old.assertCurrent,
      showCode: () => assert.fail("display was reached"), openBrowser: async () => assert.fail("browser was reached"),
      fetchImplementation: async () => { network++; assert.fail("network was reached"); } }), /COMPUTER_LEASE_CHANGED/);
    assert.equal(network, 0);
    assert.equal(store.snapshot(), null);
    old(); // cannot remove the successor lease
    successor.assertCurrent();
  } finally { successor(); }
});

test("C1-B local argv ceiling is explicit, closed, and not a grant", () => {
  const path = "/private/tmp/explicit-project";
  assert.deepEqual(parseComputerStartOptions([]), {});
  assert.deepEqual(parseComputerStartOptions(["--workspace", path]), { workspace: path });
  const controlled = parseComputerStartOptions(["--workspace", path, "--allow-remote-execution"]);
  assert.deepEqual(controlled, { workspace: path, requestedMaxTier: "controlled" });
  assert.equal(Object.isFrozen(controlled), true);
  assert.deepEqual(parseComputerStartOptions(["--max-tier", "full-protected", "--allow-remote-execution", "--workspace", path]),
    { workspace: path, requestedMaxTier: "full-protected" });
  for (const invalid of [
    ["--allow-remote-execution"], ["--max-tier", "controlled"], ["--workspace", path, "--max-tier", "controlled"],
    ["--workspace", path, "--allow-remote-execution", "--max-tier", "FULL_PROTECTED"],
    ["--workspace", path, "--allow-remote-execution", "--max-tier", "unknown"],
    ["--workspace", path, "--allow-remote-execution", "--allow-remote-execution"],
    ["--workspace", path, "--workspace", path], ["--workspace", "--allow-remote-execution"],
    ["--workspace", path, "--allow-remote-execution", "--max-tier"],
    ["--workspace", path, "--allow-remote-execution=false"], ["--workspace", path, "--permissionTier", "FULL_PROTECTED"],
  ]) assert.throws(() => parseComputerStartOptions(invalid), /COMPUTER_ARGUMENTS_INVALID/);
  for (const cap of [undefined, "controlled", "full-protected"]) {
    for (const tier of ["READ_ONLY", "CONTROLLED", "FULL_PROTECTED"]) {
      const expected = cap === "controlled" && tier === "FULL_PROTECTED"
        ? "COMPUTER_TIER_EXCEEDS_LOCAL_CAP" : "COMPUTER_EXECUTION_NOT_CONFIGURED";
      assert.equal(computerLocalAdmissionRefusal(cap, tier).errorCode, expected);
    }
  }
});

test("C1-B requested ceiling is bound to the exact leased local scope, not inherited after a stop", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await fixture(t)), home = join(root, "state"), project = join(root, "project");
  await mkdir(project, { mode: 0o700 });
  const store = new ComputerConnectionStore(home);
  const selection = store.selectWorkspace(project);
  assert.throws(() => store.acquireRunLease(undefined, "controlled"), /COMPUTER_ARGUMENTS_INVALID/);
  assert.throws(() => store.acquireRunLease(selection, "FULL_PROTECTED"), /COMPUTER_ARGUMENTS_INVALID/);
  assert.equal(store.leaseStatus().lease, "absent");
  const lease = store.acquireRunLease(selection, "controlled");
  try {
    lease.assertCurrent();
    assert.deepEqual(store.leaseStatus(), { lease: "present_unverified", workspace: "selected", requestedMaxTier: "controlled" });
    const output = await readComputerStatus({ store, audience, allowInsecureLoopback: true,
      signal: new AbortController().signal, detectRuntimes: async () => nativeRows });
    assert.equal(output.requestedMaxTier, "controlled");
    assert.equal(output.execution, "not_enabled");
    assert.equal(JSON.stringify(output).includes(project), false);
  } finally { lease(); }
  const next = store.acquireRunLease(selection);
  try {
    assert.deepEqual(store.leaseStatus(), { lease: "present_unverified", workspace: "selected" });
  } finally { next(); }
});

test("C1-B real CLI rejects an incomplete remote-ceiling request before creating private state", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await fixture(t)), home = join(root, "state");
  const childEnv = { PATH: process.env.PATH, HOME: root, HARA_HOME: home, HARA_ALLOW_INSECURE_LOOPBACK: "1" };
  for (const args of [
    ["--allow-remote-execution"],
    ["--max-tier", "full-protected"],
    ["--workspace", join(root, "project"), "--max-tier", "controlled"],
  ]) {
    let error;
    try { execFileSync(process.execPath, ["runtime-bootstrap.cjs", "computer", "start", ...args], { env: childEnv, encoding: "utf8", stdio: "pipe" }); }
    catch (cause) { error = cause; }
    assert.equal(error?.status, 1);
    assert.match(error.stderr, /Invalid computer command arguments/);
    await assert.rejects(lstat(home), { code: "ENOENT" });
  }
});

test("connect uses one create/exchange, explicit browser approval, P-256 status proofs, and fixed JWKS", { timeout: 10_000, skip: process.platform === "win32" }, async t => {
  const home = await fixture(t), signer = await signing();
  const controller = new AbortController();
  const challengeId = randomUUID(), realmId = randomUUID(), deviceId = randomUUID();
  let spki, thumbprint, pollHash, createCalls = 0, pollCalls = 0, exchangeCalls = 0, jwksCalls = 0, shown, opened;
  const requestPaths = [];
  const server = createServer(async (req, res) => {
    try {
      assert.ok(!req.url.includes("?"));
      assert.equal(req.headers["cache-control"], "no-store");
      requestPaths.push(req.url);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
      let result;
      if (req.url === "/v1/computer-authorizations") {
        createCalls++;
        assert.equal(req.method, "POST");
        assert.ok(req.headers["idempotency-key"]);
        spki = body.publicKeySpki; thumbprint = hash(spki); pollHash = body.pollSecretHash;
        assert.equal(verify("sha256", wireProof("create", pollHash, "new", thumbprint),
          createPublicKey({ key: Buffer.from(spki, "base64url"), type: "spki", format: "der" }), Buffer.from(body.proofSignature, "base64url")), true);
        assert.equal(Object.hasOwn(body, "pollSecret"), false);
        result = { challengeId, userCode: "ABCD-7K2M", expiresAt: Date.now() + 300_000, verifyPath: "/connect-computer" };
      } else if (req.url === "/v1/computer-authorizations/status" || req.url === "/v1/computer-authorizations/exchange") {
        const action = req.url.split("/").at(-1);
        assert.equal(body.challengeId, challengeId);
        assert.equal(hash(body.pollSecret), pollHash);
        assert.equal(verify("sha256", wireProof(action, body.pollSecret, challengeId, thumbprint),
          createPublicKey({ key: Buffer.from(spki, "base64url"), type: "spki", format: "der" }), Buffer.from(body.proofSignature, "base64url")), true);
        if (action === "status") {
          assert.ok(shown && opened, "the browser confirmation preceded polling");
          result = { challengeId, state: ++pollCalls === 1 ? "pending" : "approved" };
        } else {
          exchangeCalls++;
          assert.ok(req.headers["idempotency-key"]);
          result = { deviceCredential: await issue(signer, spki, deviceId, realmId), deviceId, realmId,
            accountRegion: "CN", expiresInSeconds: 600, tokenType: "Bearer", collabOrigin: "http://127.0.0.1:7300" };
        }
      } else if (req.url === "/.well-known/jwks.json") {
        jwksCalls++; result = { keys: [signer.jwk] };
      } else throw new Error("unexpected request");
      res.writeHead(req.url === "/v1/computer-authorizations" ? 201 : 200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
    } catch { res.writeHead(500, { "Content-Type": "application/json" }).end("{}"); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const accountOrigin = "http://127.0.0.1:" + server.address().port;
  const store = new ComputerConnectionStore(home);
  const result = await authorizeComputer({
    accountOrigin, webOrigin: "http://127.0.0.1:5174", region: "CN", audience, label: "Fixture", platform: "macos",
    store, allowInsecureLoopback: true, signal: controller.signal, pollDelayMs: 10,
    showCode: display => { shown = display; },
    openBrowser: async url => { opened = url; },
  });
  assert.equal(shown.code, "ABCD-7K2M");
  assert.equal(shown.thumbprint, thumbprint);
  assert.equal(opened, "http://127.0.0.1:5174/connect-computer");
  assert.deepEqual([createCalls, pollCalls, exchangeCalls, jwksCalls], [1, 2, 1, 1]);
  assert.deepEqual(requestPaths, ["/v1/computer-authorizations", "/v1/computer-authorizations/status",
    "/v1/computer-authorizations/status", "/v1/computer-authorizations/exchange", "/.well-known/jwks.json"]);
  assert.equal(result.deviceId, deviceId);
  assert.equal(result.realmId, realmId);
  assert.equal(store.snapshot().record.deviceCredential, result.deviceCredential);
  assert.equal(store.snapshot().text.includes(shown.code), false);
  assert.equal(store.snapshot().text.includes(pollHash), false);
  assert.equal((await lstat(join(home, "computer", "connection.json"))).mode & 0o777, 0o600);
});

test("connect rejects an unknown write result instead of retrying or storing credentials", { skip: process.platform === "win32" }, async t => {
  const home = await fixture(t), store = new ComputerConnectionStore(home);
  let calls = 0;
  await assert.rejects(authorizeComputer({
    accountOrigin: "http://127.0.0.1:7200", webOrigin: "http://127.0.0.1:5174", region: "CN", audience,
    label: "Fixture", platform: "macos", store, allowInsecureLoopback: true, signal: new AbortController().signal,
    showCode: () => assert.fail("no confirmed create"), openBrowser: async () => assert.fail("no confirmed create"),
    fetchImplementation: async () => { calls++; throw new Error("synthetic transport failure"); },
  }), /COMPUTER_ACCOUNT_REQUEST_FAILED/);
  assert.equal(calls, 1); assert.equal(store.snapshot(), null);
});

async function mockWs(t, getJwks) {
  const server = createServer((req, res) => {
    if (getJwks && req.method === "GET" && req.url === "/.well-known/hara-collab-jwks.json") {
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.headers.cookie, undefined);
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(getJwks()));
    } else res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server, perMessageDeflate: false, maxPayload: 262144 });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate();
    await new Promise(resolve => wss.close(resolve));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { wss, origin: "http://127.0.0.1:" + server.address().port };
}
function acceptHello(ws, req, record, signer, onMessage, computerId = randomUUID()) {
  assert.equal(req.url, "/v1/computers/ws");
  assert.equal(req.headers.origin, undefined);
  assert.equal(req.headers["sec-websocket-protocol"], undefined);
  assert.equal(req.headers["sec-websocket-extensions"], undefined);
  const nonce = randomBytes(32).toString("base64url");
  ws.send(JSON.stringify({ ...header, type: "computer.challenge", challengeNonce: nonce, serverTimeMs: Date.now() }));
  let accepted = false;
  ws.on("message", async data => {
    const frame = JSON.parse(data);
    if (!accepted) {
      assert.equal(frame.type, "computer.hello");
      const payload = (await jwtVerify(frame.deviceCredential, signer.publicKey, { issuer: fixtureIssuer, audience, algorithms: ["ES256"] })).payload;
      assert.equal(payload.device_kind, "computer");
      assert.equal(payload.token_use, "computer");
      assert.equal(payload.aud, audience);
      assert.equal(payload.realm_id, record.realmId);
      assert.equal(verify("sha256", Buffer.from(["hara-computer-ws-v1", record.deviceId, record.realmId, nonce].join("\n")),
        createPublicKey({ key: Buffer.from(record.publicKeySpki, "base64url"), format: "der", type: "spki" }),
        Buffer.from(frame.proofSignature, "base64url")), true);
      accepted = true;
      ws.send(JSON.stringify({ ...header, type: "computer.welcome", computerId, heartbeatIntervalMs: 25000, pendingTurns: [] }));
      onMessage(frame);
    } else onMessage(frame);
  });
}

test("mock WSS: domain-bound hello, pinned Dispatch JWKS, safe failure, heartbeat and 4403 terminal", { timeout: 8_000 }, async t => {
  const signer = await signing(), dispatch = await signing("fixture-collab-dispatch");
  let jwksReads = 0;
  const { wss, origin } = await mockWs(t, () => { jwksReads++; return { keys: [dispatch.jwk] }; });
  const record = await connection(signer, origin, { label: "opaque-c0-fixture-credential /Users/synthetic/private-path" });
  const computerId = randomUUID(), turnId = randomUUID(), invalidId = randomUUID();
  const states = [], frames = [], waits = [];
  let connections = 0, refresh = 0, sentDispatch = false, sentInvalid = false;
  const valid = { ...header, type: "turn.dispatch", turnRunId: turnId, realmId: record.realmId,
    channelId: randomUUID(), channelKind: "DM", triggerMessageId: randomUUID(), agentId: randomUUID(),
    runtimeId: "agy", model: "default", permissionTier: "FULL_PROTECTED", actorPrincipalId: "human:fixture",
    audienceFloor: { realmId: record.realmId, principalIds: ["human:fixture"], signedToken: "" },
    prompt: "DO_NOT_EXECUTE_SYNTHETIC", recentMessages: [] };
  const now = Math.floor(Date.now() / 1000);
  const signed = async (frame, privateKey) => new SignJWT({
    hara_region: "CN", realm_id: record.realmId, channel_id: frame.channelId, channel_kind: frame.channelKind,
    computer_id: computerId, actor_principal_id: frame.actorPrincipalId, permission_tier: frame.permissionTier,
    audience_principals_sha256: hash(frame.audienceFloor.principalIds.slice().sort().join("\n")),
  }).setProtectedHeader({ alg: "ES256", typ: "hara-audience-floor+jwt", kid: dispatch.jwk.kid })
    .setIssuer(origin).setAudience("hara-computer-turn").setSubject(frame.agentId).setJti(frame.turnRunId)
    .setIssuedAt(now).setExpirationTime(now + 300).sign(privateKey);
  valid.audienceFloor.signedToken = await signed(valid, dispatch.privateKey);
  const wrong = { ...valid, turnRunId: invalidId, audienceFloor: { ...valid.audienceFloor } };
  wrong.audienceFloor.signedToken = await signed(wrong, signer.privateKey); // Account key is never a Dispatch key
  wss.on("connection", (ws, req) => {
    connections++;
    acceptHello(ws, req, record, signer, frame => {
      frames.push(frame);
      if (frame.type === "computer.heartbeat" && !sentDispatch) {
        sentDispatch = true; ws.send(JSON.stringify(valid));
      }
      if (frame.type === "turn.failed" && frame.turnRunId === turnId && !sentInvalid) {
        sentInvalid = true; ws.send(JSON.stringify(wrong));
      }
      if (frames.some(f => f.type === "turn.failed" && f.turnRunId === invalidId)
        && frames.some(f => f.type === "computer.capabilities")) ws.close(4403, "revoked");
    }, computerId);
  });
  const connector = new ComputerConnector({
    connection: record, allowInsecureLoopback: true, environment: env, onState: state => states.push(state),
    detectRuntimes: async () => (++refresh === 1 ? nativeRows : nativeRows.map(row => row.runtimeId === "agy" ? { ...row, version: "1.5.26" } : row)),
    heartbeatMs: 25, refreshMs: 15, wait: async ms => waits.push(ms),
  });
  const outcome = await connector.run(new AbortController().signal);
  assert.deepEqual(outcome, { state: "reconnect_required", reason: "device_revoked" });
  assert.equal(connections, 1); assert.deepEqual(waits, []);
  assert.equal(jwksReads, 1); // same pinned key set, not an Account key or URL from a frame
  assert.ok(states.includes("online") && states.includes("dispatch_not_admitted"));
  const hello = frames.find(frame => frame.type === "computer.hello");
  assert.equal(hello.label.includes("opaque-c0-fixture-credential"), false);
  assert.equal(hello.label.includes("/Users/"), false);
  assert.deepEqual(hello.detectedRuntimes, nativeRows);
  assert.ok(frames.some(f => f.type === "computer.heartbeat" && f.activeTurnRunIds.length === 0));
  assert.ok(frames.some(f => f.type === "computer.capabilities" && f.workspaceLabels.length === 0 && f.detectedRuntimes[0].version === "1.5.26"));
  assert.deepEqual(frames.find(f => f.type === "turn.failed" && f.turnRunId === turnId),
    { ...header, type: "turn.failed", turnRunId: turnId, errorCode: "COMPUTER_EXECUTION_NOT_CONFIGURED",
      safeMessage: "Local execution is not configured for this computer." });
  assert.deepEqual(frames.find(f => f.type === "turn.failed" && f.turnRunId === invalidId),
    { ...header, type: "turn.failed", turnRunId: invalidId, errorCode: "COMPUTER_DISPATCH_SIGNATURE_INVALID",
      safeMessage: "Computer dispatch signature was rejected." });
  assert.equal(JSON.stringify(frames).includes("DO_NOT_EXECUTE_SYNTHETIC"), false);
  assert.equal(JSON.stringify(frames).includes(valid.audienceFloor.signedToken), false);
});

test("C1 mock WSS: an explicit local Host selection is not an execution grant; valid repeated dispatch, cancel and approval cannot actuate it",
  { timeout: 12_000, skip: process.platform === "win32" }, async t => {
  const root = await realpath(await fixture(t)), home = join(root, "state"), project = join(root, "project");
  await mkdir(project, { mode: 0o700 });
  await writeFile(join(project, "README.md"), "PRIVATE_PROJECT_SENTINEL");
  const account = await signing(), dispatch = await signing("fixture-collab-dispatch-c1");
  const { wss, origin } = await mockWs(t, () => ({ keys: [dispatch.jwk] }));
  const record = await connection(account, origin), computerId = randomUUID();
  const store = new ComputerConnectionStore(home);
  store.save(record, null);
  const saved = store.snapshot(), scope = store.selectWorkspace(project), lease = store.acquireRunLease(scope);
  const host = await prepareComputerWorkspaceHost(store, scope, lease);
  const frame = { ...header, type: "turn.dispatch", turnRunId: randomUUID(), realmId: record.realmId,
    channelId: randomUUID(), channelKind: "DM", triggerMessageId: randomUUID(), agentId: randomUUID(),
    runtimeId: "agy", model: "default", permissionTier: "CONTROLLED", actorPrincipalId: "human:fixture",
    audienceFloor: { realmId: record.realmId, principalIds: ["human:fixture"], signedToken: "" },
    prompt: "UNADMITTED_REMOTE_TEXT", recentMessages: [{ messageId: randomUUID(), authorKind: "HUMAN", authorName: "Fixture", body: "UNADMITTED_HISTORY", createdAt: new Date().toISOString() }] };
  const now = Math.floor(Date.now() / 1000);
  const recentHash = hash(frame.recentMessages.map(m => [m.messageId, m.authorKind, m.authorName, m.body, m.createdAt].join("\u001f")).join("\n"));
  frame.audienceFloor.signedToken = await new SignJWT({
    hara_region: record.region, realm_id: record.realmId, channel_id: frame.channelId, channel_kind: frame.channelKind,
    computer_id: computerId, actor_principal_id: frame.actorPrincipalId, permission_tier: frame.permissionTier,
    audience_principals_sha256: hash(frame.audienceFloor.principalIds.join("\n")),
    recent_messages_sha256: recentHash,
  }).setProtectedHeader({ alg: "ES256", typ: "hara-audience-floor+jwt", kid: dispatch.jwk.kid })
    .setIssuer(origin).setAudience("hara-computer-turn").setSubject(frame.agentId).setJti(frame.turnRunId)
    .setIssuedAt(now).setExpirationTime(now + 300).sign(dispatch.privateKey);
  const approval = { ...header, type: "approval.resolved", approvalId: randomUUID(), turnRunId: frame.turnRunId,
    decision: "APPROVE", decidedByPrincipalId: frame.actorPrincipalId, decidedAt: new Date().toISOString(), signature: "" };
  approval.signature = await new SignJWT({
    hara_region: record.region, realm_id: record.realmId, computer_id: computerId,
    turn_run_id: approval.turnRunId, approval_id: approval.approvalId, decision: approval.decision, decided_at: approval.decidedAt,
  }).setProtectedHeader({ alg: "ES256", typ: "hara-approval-decision+jwt", kid: dispatch.jwk.kid })
    .setIssuer(origin).setAudience("hara-computer-approval").setSubject(approval.decidedByPrincipalId).setJti(approval.approvalId)
    .setIssuedAt(now).setExpirationTime(now + 300).sign(dispatch.privateKey);
  const outputs = [];
  let sent = false, denied = 0;
  wss.on("connection", (ws, req) => acceptHello(ws, req, record, account, outgoing => {
    outputs.push(outgoing);
    if (outgoing.type === "computer.heartbeat" && !sent) {
      sent = true;
      ws.send(JSON.stringify(frame));
    } else if (outgoing.type === "turn.failed" && outgoing.turnRunId === frame.turnRunId) {
      if (++denied === 1) {
        ws.send(JSON.stringify(approval));
        ws.send(JSON.stringify(approval));
        ws.send(JSON.stringify({ ...header, type: "turn.cancel", turnRunId: frame.turnRunId, requestedByPrincipalId: frame.actorPrincipalId }));
        ws.send(JSON.stringify(frame));
      } else ws.close(4403, "fixture complete");
    }
  }, computerId));
  try {
    const connector = new ComputerConnector({ connection: record, allowInsecureLoopback: true, environment: env,
      assertCurrent: () => { store.assertCurrent(saved.text); host.assertCurrent(); },
      detectRuntimes: async () => nativeRows, heartbeatMs: 25 });
    assert.deepEqual(await connector.run(new AbortController().signal), { state: "reconnect_required", reason: "device_revoked" });
    assert.equal(denied, 2);
    const receipts = outputs.filter(row => row.type.startsWith("turn."));
    assert.ok(receipts.every(row => row.type === "turn.failed" && row.errorCode === "COMPUTER_EXECUTION_NOT_CONFIGURED"));
    assert.ok(outputs.filter(row => row.type === "computer.heartbeat").every(row => row.activeTurnRunIds.length === 0));
    for (const sentinel of ["PRIVATE_PROJECT_SENTINEL", "UNADMITTED_REMOTE_TEXT", "UNADMITTED_HISTORY", project, approval.signature, frame.audienceFloor.signedToken]) {
      assert.ok(!JSON.stringify(outputs).includes(sentinel));
    }
    assert.deepEqual(await readdir(project), ["README.md"]);
    assert.equal(await readFile(join(project, "README.md"), "utf8"), "PRIVATE_PROJECT_SENTINEL");
  } finally { await host.close(); lease(); }
});

async function signedCeilingFixture(record, origin, computerId, dispatch, tier, signingKey = dispatch.privateKey) {
  const frame = { ...header, type: "turn.dispatch", turnRunId: randomUUID(), realmId: record.realmId,
    channelId: randomUUID(), channelKind: "DM", triggerMessageId: randomUUID(), agentId: randomUUID(),
    runtimeId: "agy", model: "default", permissionTier: tier, actorPrincipalId: "human:fixture",
    audienceFloor: { realmId: record.realmId, principalIds: ["human:fixture"], signedToken: "" },
    prompt: "PRIVATE_REMOTE_TEXT_SENTINEL", recentMessages: [{ messageId: randomUUID(), authorKind: "HUMAN", authorName: "Fixture", body: "PRIVATE_REMOTE_HISTORY_SENTINEL", createdAt: new Date().toISOString() }] };
  const now = Math.floor(Date.now() / 1000);
  const recentHash = hash(frame.recentMessages.map(m => [m.messageId, m.authorKind, m.authorName, m.body, m.createdAt].join("\u001f")).join("\n"));
  frame.audienceFloor.signedToken = await new SignJWT({
    hara_region: record.region, realm_id: record.realmId, channel_id: frame.channelId, channel_kind: frame.channelKind,
    computer_id: computerId, actor_principal_id: frame.actorPrincipalId, permission_tier: frame.permissionTier,
    audience_principals_sha256: hash(frame.audienceFloor.principalIds.join("\n")),
    recent_messages_sha256: recentHash,
  }).setProtectedHeader({ alg: "ES256", typ: "hara-audience-floor+jwt", kid: dispatch.jwk.kid })
    .setIssuer(origin).setAudience("hara-computer-turn").setSubject(frame.agentId).setJti(frame.turnRunId)
    .setIssuedAt(now).setExpirationTime(now + 300).sign(signingKey);
  return frame;
}

for (const cap of ["controlled", "full-protected"]) {
  test("C1-B signed dispatch local ceiling " + cap + " is immutable and cannot confer execution",
    { timeout: 12_000, skip: process.platform === "win32" }, async t => {
    const root = await realpath(await fixture(t)), home = join(root, "state"), project = join(root, "project");
    await mkdir(project, { mode: 0o700 });
    await writeFile(join(project, "README.md"), "PRIVATE_PROJECT_SENTINEL");
    const account = await signing(), dispatch = await signing("fixture-collab-cap-ceiling");
    const { wss, origin } = await mockWs(t, () => ({ keys: [dispatch.jwk] }));
    const record = await connection(account, origin), computerId = randomUUID();
    const store = new ComputerConnectionStore(home);
    store.save(record, null);
    const saved = store.snapshot(), scope = store.selectWorkspace(project), lease = store.acquireRunLease(scope, cap);
    const host = await prepareComputerWorkspaceHost(store, scope, lease);
    const above = await signedCeilingFixture(record, origin, computerId, dispatch, "FULL_PROTECTED");
    const inside = await signedCeilingFixture(record, origin, computerId, dispatch, "CONTROLLED");
    const bad = await signedCeilingFixture(record, origin, computerId, dispatch, "FULL_PROTECTED", account.privateKey);
    const expectedAbove = cap === "controlled" ? "COMPUTER_TIER_EXCEEDS_LOCAL_CAP" : "COMPUTER_EXECUTION_NOT_CONFIGURED";
    const requests = [bad, above, inside, inside];
    const expected = ["COMPUTER_DISPATCH_SIGNATURE_INVALID", expectedAbove, "COMPUTER_EXECUTION_NOT_CONFIGURED", "COMPUTER_EXECUTION_NOT_CONFIGURED"];
    const unboundApproval = { ...header, type: "approval.resolved", approvalId: randomUUID(), turnRunId: inside.turnRunId,
      decision: "APPROVE", decidedByPrincipalId: inside.actorPrincipalId, decidedAt: new Date().toISOString(), signature: "" };
    const now = Math.floor(Date.now() / 1000);
    unboundApproval.signature = await new SignJWT({
      hara_region: record.region, realm_id: record.realmId, computer_id: computerId,
      turn_run_id: unboundApproval.turnRunId, approval_id: unboundApproval.approvalId,
      decision: unboundApproval.decision, decided_at: unboundApproval.decidedAt,
    }).setProtectedHeader({ alg: "ES256", typ: "hara-approval-decision+jwt", kid: dispatch.jwk.kid })
      .setIssuer(origin).setAudience("hara-computer-approval").setSubject(unboundApproval.decidedByPrincipalId)
      .setJti(unboundApproval.approvalId).setIssuedAt(now).setExpirationTime(now + 300).sign(dispatch.privateKey);
    const frames = [], receipts = [];
    let sent = false;
    wss.on("connection", (ws, req) => acceptHello(ws, req, record, account, output => {
      frames.push(output);
      if (output.type === "computer.heartbeat" && !sent) {
        sent = true; ws.send(JSON.stringify(requests[0]));
      } else if (output.type === "turn.failed") {
        receipts.push(output);
        if (receipts.length === 3) {
          ws.send(JSON.stringify(unboundApproval));
          ws.send(JSON.stringify(unboundApproval));
          ws.send(JSON.stringify({ ...header, type: "turn.cancel", turnRunId: inside.turnRunId,
            requestedByPrincipalId: inside.actorPrincipalId }));
        }
        if (receipts.length === requests.length) ws.close(4403, "fixture complete");
        else ws.send(JSON.stringify(requests[receipts.length]));
      }
    }, computerId));
    try {
      assert.throws(() => new ComputerConnector({ connection: record, allowInsecureLoopback: true, requestedMaxTier: cap,
        detectRuntimes: async () => [] }), /COMPUTER_ARGUMENTS_INVALID/);
      const options = { connection: record, allowInsecureLoopback: true, environment: env,
        requestedMaxTier: cap, assertCurrent: () => { store.assertCurrent(saved.text); host.assertCurrent(); },
        detectRuntimes: async () => nativeRows, heartbeatMs: 25 };
      const connector = new ComputerConnector(options);
      // A later change to an options container is not a local reauthorization.
      options.requestedMaxTier = cap === "controlled" ? "full-protected" : "controlled";
      assert.deepEqual(await connector.run(new AbortController().signal), { state: "reconnect_required", reason: "device_revoked" });
      assert.deepEqual(receipts.map(row => row.errorCode), expected);
      assert.deepEqual(receipts.map(row => row.turnRunId), requests.map(row => row.turnRunId));
      assert.deepEqual(receipts.at(-1), receipts.at(-2));
      assert.ok(frames.filter(row => row.type === "computer.heartbeat").every(row => row.activeTurnRunIds.length === 0));
      assert.ok(frames.filter(row => row.type.startsWith("turn.")).every(row => row.type === "turn.failed"));
      for (const sentinel of [project, "PRIVATE_PROJECT_SENTINEL", "PRIVATE_REMOTE_TEXT_SENTINEL", "PRIVATE_REMOTE_HISTORY_SENTINEL",
        unboundApproval.signature, ...requests.map(row => row.audienceFloor.signedToken)]) assert.ok(!JSON.stringify(frames).includes(sentinel));
      assert.deepEqual(await readdir(project), ["README.md"]);
      assert.equal(await readFile(join(project, "README.md"), "utf8"), "PRIVATE_PROJECT_SENTINEL");
    } finally { await host.close(); lease(); }
  });
}

test("C1-B local Workspace replacement during signature verification prevents even a stale ceiling receipt",
  { timeout: 12_000, skip: process.platform === "win32" }, async t => {
  const root = await realpath(await fixture(t)), home = join(root, "state"), project = join(root, "project");
  await mkdir(project, { mode: 0o700 });
  const account = await signing(), dispatch = await signing("fixture-collab-cap-drift");
  const { wss, origin } = await mockWs(t);
  const record = await connection(account, origin), computerId = randomUUID(), store = new ComputerConnectionStore(home);
  store.save(record, null);
  const saved = store.snapshot(), scope = store.selectWorkspace(project), lease = store.acquireRunLease(scope, "controlled");
  const host = await prepareComputerWorkspaceHost(store, scope, lease);
  const turn = await signedCeilingFixture(record, origin, computerId, dispatch, "FULL_PROTECTED");
  let sent = false, jwks = 0;
  const frames = [];
  wss.on("connection", (ws, req) => acceptHello(ws, req, record, account, output => {
    frames.push(output);
    if (output.type === "computer.heartbeat" && !sent) { sent = true; ws.send(JSON.stringify(turn)); }
  }, computerId));
  try {
    const connector = new ComputerConnector({ connection: record, allowInsecureLoopback: true, environment: env,
      requestedMaxTier: "controlled", assertCurrent: () => { store.assertCurrent(saved.text); host.assertCurrent(); },
      detectRuntimes: async () => nativeRows, heartbeatMs: 25,
      dispatchFetch: async () => {
        jwks++;
        await rename(project, join(root, "previous-project"));
        await mkdir(project, { mode: 0o700 });
        return new Response(JSON.stringify({ keys: [dispatch.jwk] }), { status: 200, headers: { "Content-Type": "application/json" } });
      } });
    assert.deepEqual(await connector.run(new AbortController().signal), { state: "reconnect_required", reason: "connection_changed" });
    assert.equal(jwks, 1);
    assert.ok(!frames.some(row => row.type.startsWith("turn.")));
  } finally { await host.close(); lease(); }
});

test("mock WSS: network close backs off; 4401 prohibits reconnection", { timeout: 8_000 }, async t => {
  const { wss, origin } = await mockWs(t), signer = await signing(), record = await connection(signer, origin);
  const waits = [];
  let connections = 0;
  wss.on("connection", (ws, req) => {
    const attempt = ++connections;
    acceptHello(ws, req, record, signer, frame => {
      if (frame.type === "computer.hello") ws.close(attempt === 1 ? 1001 : attempt === 2 ? 1011 : 4401, "synthetic");
    });
  });
  const result = await new ComputerConnector({
    connection: record, allowInsecureLoopback: true, environment: {}, detectRuntimes: async () => [],
    random: () => 0, wait: async ms => waits.push(ms), heartbeatMs: 50,
  }).run(new AbortController().signal);
  assert.deepEqual(result, { state: "reconnect_required", reason: "credential_rejected" });
  assert.equal(connections, 3); assert.deepEqual(waits, [1000, 2000]);
});

test("mock WSS: unknown frame fails closed; timeout and cancellation do not leave a second socket", { timeout: 8_000 }, async t => {
  const signer = await signing();
  {
    const { wss, origin } = await mockWs(t), record = await connection(signer, origin);
    let connects = 0, messages = 0;
    wss.on("connection", ws => { connects++; ws.on("message", () => messages++); ws.send(JSON.stringify({ ...header, type: "unknown" })); });
    const result = await new ComputerConnector({ connection: record, allowInsecureLoopback: true, environment: {},
      detectRuntimes: async () => [], wait: async () => assert.fail("malformed frame must not retry") }).run(new AbortController().signal);
    assert.deepEqual(result, { state: "failed", reason: "protocol_rejected" });
    assert.equal(connects, 1); assert.equal(messages, 0);
  }
  {
    const { wss, origin } = await mockWs(t), record = await connection(signer, origin), abort = new AbortController();
    let connects = 0, waits = 0;
    wss.on("connection", () => { connects++; }); // silent server: never sends challenge
    const result = await new ComputerConnector({ connection: record, allowInsecureLoopback: true, environment: {},
      detectRuntimes: async () => [], handshakeMs: 25, wait: async () => { waits++; abort.abort(); } }).run(abort.signal);
    assert.deepEqual(result, { state: "stopped" });
    assert.equal(connects, 1); assert.equal(waits, 1);
  }
});

test("four-engine metadata uses the existing isolated Step 1 scanner; no login assertion or path projection", { skip: process.platform === "win32" }, async t => {
  const home = await fixture(t), bin = join(home, ".local", "bin");
  await mkdir(bin, { recursive: true, mode: 0o700 });
  for (const executable of ["agy", "claude", "codex", "gemini", "grok"]) await writeFile(join(bin, executable), "#!/bin/sh\nprintf '1.2.3\\n'\n", { mode: 0o700 });
  const versionProbes = [];
  const projected = await probeComputerRuntimes({
    home, probeHome: home, path: bin, shell: "/bin/sh", systemBins: [],
    run: async (command, args, processEnv) => {
      assert.equal(processEnv.HOME, home);
      if (args[0] === "-lic") return "__HARA_RUNTIME_PATH__" + bin;
      assert.deepEqual(args, ["--version"]);
      versionProbes.push(command.split("/").at(-1));
      return "1.2.3";
    },
  });
  assert.deepEqual(projected.map(row => row.runtimeId), ["agy", "claude-code", "codex", "pi"]);
  assert.deepEqual([...versionProbes].sort(), ["agy", "claude", "codex"]);
  assert.ok(projected.every(row => !row.ready && row.models.length === 0));
  assert.equal(JSON.stringify(projected).includes(home), false);
});

test("CLI help routes before global profiles; empty isolated start is a fixed refusal", { skip: process.platform === "win32" }, async t => {
  const home = await fixture(t);
  const childEnv = { PATH: process.env.PATH, HOME: home, HARA_HOME: home, HARA_ALLOW_INSECURE_LOOPBACK: "1" };
  assert.match(execFileSync(process.execPath, ["runtime-bootstrap.cjs", "computer", "--help"], { env: childEnv, encoding: "utf8" }), /hara computer connect/);
  const child = (() => {
    try { execFileSync(process.execPath, ["runtime-bootstrap.cjs", "computer", "start"], { env: childEnv, encoding: "utf8", stdio: "pipe" }); }
    catch (error) { return error; }
  })();
  assert.equal(child?.status, 1);
  assert.match(child.stderr, /No computer connection/);
});

test("mock WSS oversized text never yields a second connection", { timeout: 8_000 }, async t => {
  const { wss, origin } = await mockWs(t), record = await connection(await signing(), origin);
  let connects = 0;
  wss.on("connection", ws => { connects++; ws.send("x".repeat(262_145)); });
  const result = await new ComputerConnector({ connection: record, allowInsecureLoopback: true, environment: {},
    detectRuntimes: async () => [], wait: async () => assert.fail("oversized frame must not retry") }).run(new AbortController().signal);
  assert.deepEqual(result, { state: "failed", reason: "protocol_rejected" });
  assert.equal(connects, 1);
});

test("upgrade HTTP 403 is terminal without hello or a retry", { timeout: 8_000 }, async t => {
  let requests = 0;
  const server = createServer((req, res) => { requests++; res.writeHead(403).end("synthetic"); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const record = await connection(await signing(), "http://127.0.0.1:" + server.address().port);
  const result = await new ComputerConnector({ connection: record, allowInsecureLoopback: true, environment: {},
    detectRuntimes: async () => [], wait: async () => assert.fail("403 must not retry") }).run(new AbortController().signal);
  assert.deepEqual(result, { state: "reconnect_required", reason: "credential_rejected" });
  assert.equal(requests, 1);
});

test("signed but wrong-device-kind credential is rejected before discovery and network", async () => {
  const signer = await signing(), record = await connection(signer, "http://127.0.0.1:7300");
  const token = await issue(signer, record.publicKeySpki, record.deviceId, record.realmId, { device_kind: "desktop" });
  const unusable = { ...record, deviceCredential: token,
    expiresAt: JSON.parse(Buffer.from(token.split(".")[1], "base64url")).exp * 1000 };
  let probes = 0;
  const result = await new ComputerConnector({ connection: unusable, allowInsecureLoopback: true, environment: {},
    detectRuntimes: async () => { probes++; return []; } }).run(new AbortController().signal);
  assert.deepEqual(result, { state: "reconnect_required", reason: "credential_rejected" });
  assert.equal(probes, 0);
});

test("Computer credential audience is a separate explicit pin, not a value chosen by the saved token", async () => {
  const signer = await signing("account:fixture"), record = await connection(signer, "http://127.0.0.1:7300");
  const cases = [
    [{ token_use: "device", device_kind: "desktop" }, { audience: "hara-relay" }],
    [{ token_use: "device" }, {}],
    [{ device_kind: "COMPUTER" }, {}],
    [{ realm_id: undefined }, {}],
    [{}, { audience: "hara-relay" }],
    [{}, { audience: ["hara-relay", "hara-computer"] }],
    [{}, { jti: "not-a-uuid" }],
  ];
  for (const [claims, options] of cases) {
    const token = await issue(signer, record.publicKeySpki, record.deviceId, record.realmId, claims, options);
    await assert.rejects(verifyComputerConnection({ ...record, deviceCredential: token,
      expiresAt: JSON.parse(Buffer.from(token.split(".")[1], "base64url")).exp * 1000 }, true), /COMPUTER_CREDENTIAL_INVALID/);
  }
  const custom = "computer-fixture-custom";
  const token = await issue(signer, record.publicKeySpki, record.deviceId, record.realmId, {}, { audience: custom });
  const candidate = { ...record, audience: custom, deviceCredential: token,
    expiresAt: JSON.parse(Buffer.from(token.split(".")[1], "base64url")).exp * 1000 };
  await assert.rejects(verifyComputerConnection(candidate, true), /COMPUTER_CREDENTIAL_INVALID/);
  assert.equal((await verifyComputerConnection(candidate, true, custom)).audience, custom);
  await assert.rejects(verifyComputerConnection(candidate, true, "hara-relay"), /COMPUTER_CREDENTIAL_INVALID/);
  const localToken = await issue(signer, record.publicKeySpki, record.deviceId, record.realmId, {}, { issuer: record.accountOrigin });
  const local = { ...record, issuer: record.accountOrigin, deviceCredential: localToken,
    expiresAt: JSON.parse(Buffer.from(localToken.split(".")[1], "base64url")).exp * 1000 };
  assert.equal((await verifyComputerConnection(local, true)).issuer, record.accountOrigin);
  await assert.rejects(verifyComputerConnection(local, false), /COMPUTER_CREDENTIAL_INVALID/);
});
