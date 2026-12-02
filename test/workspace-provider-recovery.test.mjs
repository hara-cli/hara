import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { localeDescriptor, withClientLocale } from "../dist/i18n/locale.js";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { WorkspaceResourceStorage, workspaceStateHome } from "../dist/workspace/resource-context.js";
import { legacyWorkspaceProviderFailure, workspaceProviderBlockReason, workspaceProviderFailure, workspaceProviderSubscriptionOrBillingRejection,
  WorkspaceProviderRecovery } from "../dist/workspace/provider-recovery.js";
import { workspaceProviderOutcome } from "../dist/workspace/provider-outcome.js";
import { hostFixture, tools } from "./helpers/workspace-user-interaction.mjs";

const temporary = () => fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-provider-recovery-")));
function useControlledProvider(host, workspace) {
  // This suite exercises the Provider boundary, including injected status metadata and restart admission.
  const agents = host.context(workspace.workspaceId).resources.agents;
  const main = agents.get(workspace.selectedAgentId);
  agents.setPermissionTier(main.agentId, "controlled", main.configRevision, main.agentEpoch);
}
const files = (host, w) => {
  const storage = new WorkspaceResourceStorage(host.home, host.catalog.resolve(w.workspaceId).scope);storage.initialize();
  return storage.run(() => ({ conversation: join(workspaceStateHome(), ".hara", `conversation-${w.selectedAgentId.slice(3)}.json`),
    failure: join(workspaceStateHome(), ".hara", `provider-recovery-${w.selectedAgentId.slice(3)}.json`) }));
};
test("configuration, authentication and allowance failures stay distinct from transient provider failures", () => {
  for (const [message, metadata, reason] of [
    ["generic route missing", { status: 404 }, "connection_model_unavailable"],
    ["无效模型", { status: 404 }, "connection_model_unavailable"],
    ["The requested model does not support the agent plan feature", { status: 400 }, "connection_model_unavailable"],
    ["fixture", { status: 401 }, "connection_auth_required"], ["fixture", { status: 403 }, "connection_auth_required"],
    ["insufficient quota", { status: 429 }, "connection_quota_exhausted"], ["fixture", { status: 402 }, "connection_quota_exhausted"],
    ["model is unsupported in this region", { status: 400 }, "connection_region_unavailable"],
    ["temporary failure", { status: 503 }, null], ["rate limit", { status: 429 }, null], ["network timeout", {}, null],
  ]) assert.equal(workspaceProviderFailure(message, metadata), reason);
  assert.equal(legacyWorkspaceProviderFailure("[openai error] 404 model unavailable"), "connection_model_unavailable");
  assert.equal(workspaceProviderFailure("exceeded your requests per minute quota", { status: 429 }), null);
  assert.equal(workspaceProviderFailure("429", { status: 429, code: "insufficient_quota" }), "connection_quota_exhausted");
  assert.equal(legacyWorkspaceProviderFailure("[openai error] 429 exceeded your requests per minute quota — the provider reported this account allowance or balance is exhausted; select another authorized connection or wait for its reset"), null);
  for (const text of ["404", "User asked about model not found", "Tool failed: [openai error] 404", "[openai error] network timeout"]) assert.equal(legacyWorkspaceProviderFailure(text), null);
});

for (const refusal of [
  { message: "exceeded your requests per minute quota", code: "rate_limit_exceeded", terminal: false },
  { message: "quota exceeded", code: "insufficient_quota", terminal: true },
  { message: "account balance is exhausted", terminal: true },
]) test(`a real loopback 429 ${refusal.terminal ? "refuses exhausted allowance" : "allows manual continuation after a rate window"} across restart: ${refusal.message}`, async () => {
  const root = temporary(), requests = [], server = createServer(async (request, response) => {
    let raw = "";for await (const chunk of request) raw += chunk;
    requests.push({ path: request.url, model: JSON.parse(raw).model });
    response.writeHead(429, { "content-type": "application/json", "retry-after": "17" });response.end(JSON.stringify({ error: { message: refusal.message, ...(refusal.code ? { code: refusal.code } : {}) } }));
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const options = { mode: "workspace", credentialVault: new MemoryCredentialVault(), legacySourceHome: root, hostHome: root };
  let host = new LocalWorkspaceHost(root, options);
  try {
    const w = host.createWorkspace("HTTP quota fixture", host.list().revision);
    useControlledProvider(host, w);
    await host.configureConnection(w.workspaceId, { label: "Loopback fixture", provider: "openai", baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "local-fixture-credential", defaultModel: "fixture-model" }, 0);
    const first = await host.start("ui", w.workspaceId, w.selectedAgentId, "hello", randomUUID());await host.wait(first.runId);
    assert.equal(requests.length, 1, "no automatic Workspace resend");
    const paths = files(host, w), bytes = fs.readFileSync(paths.conversation);
    await host.close();host = new LocalWorkspaceHost(root, options);
    const after = withClientLocale(localeDescriptor("zh-Hant"), () => host.snapshot(w.workspaceId).conversation);
    assert.equal(after.resumeAdmission.allowed, !refusal.terminal);
    assert.deepEqual(after.providerOutcome, refusal.terminal ? { kind: "billing", httpStatus: 429, retryable: false }
      : { kind: "rate_limited", httpStatus: 429, retryable: true, retryAfterMs: 17000 });
    assert.match(after.blockReason, refusal.terminal ? /配額或餘額已用完/u : /限制請求頻率/u);
    assert.ok(!after.blockReason.includes(refusal.message));
    assert.equal(fs.readFileSync(paths.conversation).equals(bytes), true);
    if (refusal.terminal) {
      assert.equal(host.snapshot(w.workspaceId).conversation.resumeAdmission.reason, "connection_quota_exhausted");
      await assert.rejects(() => host.start("ui", w.workspaceId, w.selectedAgentId, "/continue", randomUUID(), true), /no new model call/);
      assert.equal(requests.length, 1);
    } else {
      assert.equal(fs.existsSync(paths.failure), false);
      const resumed = await host.start("ui", w.workspaceId, w.selectedAgentId, "/continue", randomUUID(), true);await host.wait(resumed.runId);
      assert.equal(resumed.runId, first.runId);assert.equal(requests.length, 2);
    }
  } finally { await host.close();server.closeAllConnections();await new Promise(done => server.close(done));fs.rmSync(root, { recursive: true, force: true }); }
});
test("recovery observation preserves provider capabilities, preparation and health methods with their original receiver", async () => {
  const root = temporary(), host = new LocalWorkspaceHost(root);
  try {
    const w = host.createWorkspace("Provider contract", host.list().revision), storage = new WorkspaceResourceStorage(host.home, host.catalog.resolve(w.workspaceId).scope);storage.initialize();
    class Provider {
      #label = "local-contract";
      get id() { return this.#label; }get model() { return this.#label; }get supportsToolImages() { return true; }get trailingTurnContext() { return true; }
      prepareTurn() { return { organizationPolicyVersion: this.#label.length }; }
      connectionHealth() { return { state: this.#label }; }
      async turn() { return { text: this.#label, toolUses: [], stop: "end" }; }
    }
    const observed = new WorkspaceProviderRecovery(storage, w.selectedAgentId).observe(new Provider(), randomUUID());
    assert.equal(observed.id, "local-contract");assert.equal(observed.supportsToolImages, true);assert.equal(observed.trailingTurnContext, true);
    assert.deepEqual(observed.prepareTurn([]), { organizationPolicyVersion: 14 });assert.deepEqual(observed.connectionHealth(), { state: "local-contract" });
    assert.equal((await observed.turn({ history: [], tools: [], system: "", onText() {} })).text, "local-contract");
  } finally { await host.close();fs.rmSync(root, { recursive: true, force: true }); }
});
test("unverifiable or foreign recovery evidence refuses continuation without treating it as an authorization or retry", async () => {
  const root = temporary();let calls = 0;
  const host = new LocalWorkspaceHost(root, { providerFactory(_connection, binding) { return { id: "openai", model: binding.model, async turn() {
    calls++;return { text: "", toolUses: [], stop: "error", errorMsg: "temporary failure", errorMetadata: { status: 503 } };
  } }; } });
  try {
    const w = host.createWorkspace("Unverifiable evidence", host.list().revision);host.configureSynthetic(w.workspaceId, 0);
    useControlledProvider(host, w);
    const first = await host.start("ui", w.workspaceId, w.selectedAgentId, "hello", randomUUID());await host.wait(first.runId);
    const paths = files(host, w), bytes = fs.readFileSync(paths.conversation);
    fs.writeFileSync(paths.failure, JSON.stringify({ schemaVersion: 1, revision: 1, resourceBinding: {}, agentId: w.selectedAgentId,
      runId: first.runId, reason: "connection_model_unavailable" }), { mode: 0o600 });
    assert.equal(host.snapshot(w.workspaceId).conversation.resumeAdmission.reason, "connection_recovery_unavailable");
    await assert.rejects(() => host.start("ui", w.workspaceId, w.selectedAgentId, "/continue", randomUUID(), true), /connection_recovery_unavailable/);
    assert.equal(calls, 1);assert.equal(fs.readFileSync(paths.conversation).equals(bytes), true);
  } finally { await host.close();fs.rmSync(root, { recursive: true, force: true }); }
});
for (const status of [404, 401, 403, 402]) test(`${status} refuses every continuation before provider construction and survives restart without rewriting history or budget`, async () => {
  const root = temporary();let factories = 0, calls = 0;
  const options = { providerFactory(_connection, binding) { factories++;return { id: "openai", model: binding.model, async turn() {
    calls++;return { text: "", toolUses: [], stop: "error", errorMsg: "synthetic refusal", errorMetadata: { status } };
  } }; } };
  let host = new LocalWorkspaceHost(root, options);
  try {
    const w = host.createWorkspace("Local recovery fixture", host.list().revision);host.configureSynthetic(w.workspaceId, 0);
    useControlledProvider(host, w);
    const first = await host.start("ui", w.workspaceId, w.selectedAgentId, "hello", randomUUID());await host.wait(first.runId);
    const before = host.snapshot(w.workspaceId), paths = files(host, w), bytes = fs.readFileSync(paths.conversation);
    assert.equal(before.conversation.resumeAdmission.allowed, false);assert.equal(factories, 1);assert.equal(calls, 1);
    const reason = before.conversation.resumeAdmission.reason;
    assert.equal(reason, status === 404 ? "connection_model_unavailable" : status === 402 ? "connection_quota_exhausted" : "connection_auth_required");
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(paths.failure))), ["schemaVersion", "revision", "resourceBinding", "agentId", "runId", "reason"]);
    for (const source of ["ui", "cli", "automatic_retry"]) {
      const nonce = randomUUID();
      await assert.rejects(() => host.start(source, w.workspaceId, w.selectedAgentId, "/continue", nonce, false, undefined, undefined,
        { source, channel: source === "cli" ? "cli" : "rpc", clientId: source }), /continuation refused/);
      assert.equal(host.requestReceipt(w.workspaceId, w.selectedAgentId, nonce).reason, reason);
      assert.equal(fs.readFileSync(paths.conversation).equals(bytes), true);
    }
    await host.close();host = new LocalWorkspaceHost(root, options);
    assert.equal(host.snapshot(w.workspaceId).conversation.resumeAdmission.reason, reason);
    await assert.rejects(() => host.start("ui", w.workspaceId, w.selectedAgentId, "/continue", randomUUID(), true), /no new model call/);
    assert.equal(factories, 1);assert.equal(calls, 1);assert.equal(fs.readFileSync(paths.conversation).equals(bytes), true);
    assert.deepEqual(host.snapshot(w.workspaceId).conversation.runUsage, before.conversation.runUsage);
    if (status === 404) {
      fs.unlinkSync(paths.failure);
      const old = JSON.parse(fs.readFileSync(paths.conversation));old.task.checkpoint.blockReason = "[openai error] 404 The requested model does not support the agent plan feature";
      fs.writeFileSync(paths.conversation, JSON.stringify(old), { mode: 0o600 });
      assert.equal(host.snapshot(w.workspaceId).conversation.resumeAdmission.reason, reason, "old conversation checkpoints also stop the loop");
      await assert.rejects(() => host.start("ui", w.workspaceId, w.selectedAgentId, "/continue", randomUUID(), true), /continuation refused/);
    }
  } finally { await host.close();fs.rmSync(root, { recursive: true, force: true }); }
});
test("a transient error still permits explicit continuation on the original frozen run without an automatic resend", async () => {
  const root = temporary();let calls = 0;
  const host = new LocalWorkspaceHost(root, { providerFactory(_connection, binding) { return { id: "openai", model: binding.model, async turn() {
    calls++;return { text: "", toolUses: [], stop: "error", errorMsg: "temporarily unavailable", errorMetadata: { status: 503 } };
  } }; } });
  try {
    const w = host.createWorkspace("Transient fixture", host.list().revision);host.configureSynthetic(w.workspaceId, 0);
    useControlledProvider(host, w);
    const first = await host.start("ui", w.workspaceId, w.selectedAgentId, "hello", randomUUID());await host.wait(first.runId);
    assert.equal(host.snapshot(w.workspaceId).conversation.resumeAdmission.allowed, true);assert.equal(calls, 1);
    const resumed = await host.start("ui", w.workspaceId, w.selectedAgentId, "/continue", randomUUID(), true);await host.wait(resumed.runId);
    assert.equal(resumed.runId, first.runId);assert.equal(calls, 2);
  } finally { await host.close();fs.rmSync(root, { recursive: true, force: true }); }
});
test("repairing the selected connection does not rebind or replay the old run; an explicit new task captures it once", async () => {
  const root = temporary(), models = [];
  const host = new LocalWorkspaceHost(root, { providerFactory(_connection, binding) { return { id: "openai", model: binding.model, async turn() {
    models.push(binding.model);return { text: "", toolUses: [], stop: "error", errorMsg: "synthetic refusal", errorMetadata: { status: 404 } };
  } }; } });
  try {
    const w = host.createWorkspace("Repair fixture", host.list().revision);host.configureSynthetic(w.workspaceId, 0);
    useControlledProvider(host, w);
    const first = await host.start("ui", w.workspaceId, w.selectedAgentId, "hello", randomUUID());await host.wait(first.runId);
    const old = host.snapshot(w.workspaceId), paths = files(host, w), originalBinding = JSON.parse(fs.readFileSync(paths.conversation)).task.workspaceRunBinding;
    await host.configureConnection(w.workspaceId, { label: "New fixture", provider: "openai", baseURL: "http://127.0.0.1:1/v1", apiKey: "synthetic-new-key", defaultModel: "explicit-new-model" }, old.connections.revision);
    let connections = host.snapshot(w.workspaceId).connections;
    await host.selectConnection(w.workspaceId, connections.connections.find(item => item.defaultModel === "explicit-new-model").id, connections.revision);
    await assert.rejects(() => host.start("ui", w.workspaceId, w.selectedAgentId, "/continue", randomUUID(), true), /continuation refused/);
    assert.deepEqual(models, [originalBinding.connection.model]);assert.deepEqual(JSON.parse(fs.readFileSync(paths.conversation)).task.workspaceRunBinding, originalBinding);
    const next = await host.start("ui", w.workspaceId, w.selectedAgentId, "Start a new diagnostic task; do not repeat any previous actions", randomUUID());await host.wait(next.runId);
    assert.notEqual(next.runId, first.runId);assert.deepEqual(models, [originalBinding.connection.model, "explicit-new-model"]);
    const saved = JSON.parse(fs.readFileSync(paths.conversation));assert.deepEqual(saved.pastTasks.at(-1).task.workspaceRunBinding, originalBinding);
    assert.equal(saved.pastTasks.at(-1).usage.modelCalls, old.conversation.runUsage.modelCalls);
  } finally { await host.close();fs.rmSync(root, { recursive: true, force: true }); }
});

test("429 metadata without a numeric message prefix stays resumable through the legacy checkpoint and restart", async () => {
  for (const message of ["requests per minute quota exhausted", "每分钟请求额度用尽"]) {
    const root = temporary();let calls = 0;
    const options = { providerFactory(_connection, binding) { return { id: "openai", model: binding.model, async turn() {
      calls++;return { text: "", toolUses: [], stop: "error", errorMsg: message, errorMetadata: { status: 429 } };
    } }; } };
    let host = new LocalWorkspaceHost(root, options);
    try {
      const w = host.createWorkspace("Rate-window checkpoint", host.list().revision);host.configureSynthetic(w.workspaceId, 0);
      useControlledProvider(host, w);
      const first = await host.start("ui", w.workspaceId, w.selectedAgentId, "hello", randomUUID());await host.wait(first.runId);
      assert.equal(host.snapshot(w.workspaceId).conversation.resumeAdmission.allowed, true);assert.equal(calls, 1);
      assert.equal(legacyWorkspaceProviderFailure(`[openai error] ${message}`), null);
      await host.close();host = new LocalWorkspaceHost(root, options);
      assert.equal(host.snapshot(w.workspaceId).conversation.resumeAdmission.allowed, true);
      const resumed = await host.start("ui", w.workspaceId, w.selectedAgentId, "/continue", randomUUID(), true);await host.wait(resumed.runId);
      assert.equal(resumed.runId, first.runId);assert.equal(calls, 2);
    } finally { await host.close();fs.rmSync(root, { recursive: true, force: true }); }
  }
});
test("a real loopback provider 404 makes one request; continuation refuses without a second HTTP call or credential fallback", async () => {
  const root = temporary(), requests = [], server = createServer(async (request, response) => {
    let raw = "";for await (const chunk of request) raw += chunk;
    requests.push({ path: request.url, model: JSON.parse(raw).model });assert.equal(request.headers.authorization, "Bearer local-fixture-credential");
    response.writeHead(404, { "content-type": "application/json" });response.end(JSON.stringify({ error: { message: "The requested model does not support the agent plan feature" } }));
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const host = new LocalWorkspaceHost(root, { mode: "workspace", credentialVault: new MemoryCredentialVault(), legacySourceHome: root, hostHome: root });
  try {
    const w = host.createWorkspace("HTTP refusal", host.list().revision);
    useControlledProvider(host, w);
    await host.configureConnection(w.workspaceId, { label: "Loopback fixture", provider: "openai", baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "local-fixture-credential", defaultModel: "fixture-model" }, 0);
    const first = await host.start("ui", w.workspaceId, w.selectedAgentId, "hello", randomUUID());await host.wait(first.runId);
    assert.equal(host.snapshot(w.workspaceId).conversation.resumeAdmission.reason, "connection_model_unavailable");
    await assert.rejects(() => host.start("ui", w.workspaceId, w.selectedAgentId, "/continue", randomUUID(), true), /no new model call/);
    assert.deepEqual(requests, [{ path: "/v1/chat/completions", model: "fixture-model" }]);
  } finally { await host.close();server.closeAllConnections();await new Promise(done => server.close(done));fs.rmSync(root, { recursive: true, force: true }); }
});

test("only explicit provider HTTP 400 subscription or billing messages get the billing classification", () => {
  for (const [status, reason] of [
    [400, "賬號没有有效的 CodingPlan 訂閱，或訂閱已過期"], [400, "订阅无效"],
    [400, "Your Coding Plan subscription has expired."], [400, "The account is in arrears."],
    [400, "Billing is disabled."], [400, "帳戶欠費"],
  ]) {
    assert.equal(workspaceProviderSubscriptionOrBillingRejection(`[openai error] ${status} ${status} ${reason}`), true);
    assert.equal(workspaceProviderFailure(reason, { status }), null);
  }
  for (const reason of [
    "[openai error] 400 Missing required field subscription_id",
    "[openai error] 400 Invalid messages: the subscription has expired is an example",
    "[openai error] 401 Subscription has expired", "[openai error] 429 Billing is disabled",
    "[openai error] 400 hara_runtime_failure_v1 {\"kind\":\"runtime_failed\"} Subscription has expired",
    "400 Subscription has expired",
  ]) assert.equal(workspaceProviderSubscriptionOrBillingRejection(reason), false, reason);
});

test("the closed provider outcome uses transport evidence, bounded hints and explicit billing", () => {
  const cases = [
    ["您的账号 0123456789 没有有效的 CodingPlan 订阅，或订阅已过期", { status: 400 }, "subscription", 400, false],
    ["Your account 0123456789 does not have a valid CodingPlan subscription", { status: 400 }, "subscription", 400, false],
    ["Your account does not have a valid CodingPlan subscription", { status: 400 }, "subscription", 400, false],
    ["InvalidSubscription: Your subscription has expired", { status: 400 }, "subscription", 400, false],
    ["Request refused", { status: 400, code: "SUBSCRIPTION_EXPIRED" }, "subscription", 400, false],
    ["Insufficient account balance", { status: 400 }, "billing", 400, false],
    ["Invalid messages: subscription has expired is an example", { status: 400 }, "invalid_request", 400, false],
    ["Payment required", { status: 402 }, "billing", 402, false],
    ["Not allowed", { status: 403 }, "auth", 403, false],
    ["Rate window quota exceeded", { status: 429, retryAfterMs: 0 }, "rate_limited", 429, true, 0],
    ["Insufficient quota", { status: 429, code: "INSUFFICIENT_QUOTA", retryAfterMs: 1_000 }, "billing", 429, false],
    ["Unknown", { status: 504 }, "timeout", 504, true],
    ["Generic", { code: "UND_ERR_HEADERS_TIMEOUT" }, "timeout", null, true],
    ["Generic", { code: "ECONNRESET" }, "network", null, true],
    ["Generic", { status: 404 }, "invalid_request", 404, false],
    ["Generic", { status: 529, retryAfterMs: 86_400_001 }, "server", 529, true],
    ["Generic", { status: 503, retryAfterMs: "3000" }, "server", 503, true],
    ["Generic", { status: 503, retryAfterMs: 3_000 }, "server", 503, true, 3_000],
    ["Generic", { status: 501 }, "server", 501, false],
    ['hara_runtime_failure_v1 {"kind":"runtime_failed","elapsedMs":429}', undefined, "unknown", null, false],
    ["400 subscription expired", { status: "400", retryAfterMs: 8_000 }, "unknown", null, false],
  ];
  for (const [detail, metadata, kind, httpStatus, retryable, retryAfterMs] of cases) {
    assert.deepEqual(workspaceProviderOutcome(detail, metadata), { kind, httpStatus, retryable,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }) }, detail);
  }
});

test("provider HTTP 400 recognizes bounded English and Chinese account references without matching quoted messages", () => {
  const reason = "does not have a valid CodingPlan subscription, or your subscription has expired";
  const suffix = ". AccountId: fixture-account RequestId: fixture-request https://private.example/link";
  const recognized = [
    `Your account (2100123456) ${reason}`, `Your account(2100123456) ${reason}`,
    `Your account ( 2100123456 ) ${reason}`, `Your account（2100123456）${reason}`,
    `Your account: 2100123456 ${reason}`, `Your account (ID: 2100123456) ${reason}`,
    `Your account ${reason}`, `Your account (2100123456) does not have an active CodingPlan subscription`,
    "账号（2100123456）没有有效的 CodingPlan 订阅，或订阅已过期",
    "您的账号(2100123456)没有有效的 CodingPlan 订阅",
    "您的帳號（2100123456）沒有有效的 CodingPlan 訂閱", `400 Your account (2100123456) ${reason}`,
  ];
  const unrecognized = [
    `Your account (${"9".repeat(60)}) ${reason}`, `Your account (2100123456） ${reason}`,
    `Invalid messages: \"Your account (2100123456) ${reason}\"`,
    "Invalid input: the subscription has expired is an example", "Missing required field subscription_id",
    'invalid JSON: {"message":"Your subscription has expired"}', "Invalid input\nYour subscription has expired",
    "租户 2100123456 尚未开通",
  ];
  for (const message of recognized) {
    const outcome = workspaceProviderOutcome(message + suffix, { status: 400 });
    assert.deepEqual(outcome, { kind: "subscription", httpStatus: 400, retryable: false }, message);
    assert.equal(workspaceProviderSubscriptionOrBillingRejection(`[openai error] 400 ${message}${suffix}`), true, message);
  }
  for (const message of unrecognized) {
    assert.deepEqual(workspaceProviderOutcome(message + suffix, { status: 400 }), { kind: "invalid_request", httpStatus: 400, retryable: false }, message);
  }
});

test("an HTTP 400 subscription refusal is masked before storage and projected only for the failed Workspace attempt", async () => {
  const root = temporary();
  const requests = [];
  const privateBody = "Your account (2100123456) does not have a valid CodingPlan subscription, or your subscription has expired. AccountId: fake-private-account RequestId: fake-private-request https://invalid.example/private";
  const privateFields = /fake-private-account|fake-private-request|invalid\.example|2100123456/;
  const server = createServer((request, response) => {
    request.resume();
    const message = requests.length === 0 ? privateBody : "Missing required field subscription_id. RequestId: fake-private-request https://invalid.example/private";
    requests.push(request.url);
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message, code: "INVALID_REQUEST" } }));
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const options = { mode: "workspace", credentialVault: new MemoryCredentialVault(), legacySourceHome: root, hostHome: root };
  let host = new LocalWorkspaceHost(root, options);
  try {
    const w = host.createWorkspace("Request rejection fixture", host.list().revision);
    useControlledProvider(host, w);
    await host.configureConnection(w.workspaceId, { label: "Loopback fixture", provider: "openai",
      baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "fixture-only-credential", defaultModel: "fixture-model" }, 0);
    const first = await host.start("ui", w.workspaceId, w.selectedAgentId, "hello", randomUUID());
    await host.wait(first.runId);
    assert.deepEqual(requests, ["/v1/chat/completions"]);
    const path = files(host, w).conversation;
    const persisted = fs.readFileSync(path);
    assert.doesNotMatch(persisted.toString(), privateFields);
    await host.close();
    host = new LocalWorkspaceHost(root, options);
    for (const [locale, copy] of [["en", /subscription or billing status/i], ["zh-Hans", /订阅或计费状态/u], ["zh-Hant", /訂閱或計費狀態/u]]) {
      const snapshot = withClientLocale(localeDescriptor(locale), () => host.snapshot(w.workspaceId).conversation);
      assert.deepEqual(snapshot.providerRequestRejection, { kind: "subscription_or_billing", httpStatus: 400 });
      assert.deepEqual(snapshot.providerOutcome, { kind: "subscription", httpStatus: 400, retryable: false });
      assert.match(snapshot.blockReason, copy);
      assert.match(snapshot.blockReason, /HTTP 400/);
      assert.doesNotMatch(JSON.stringify(snapshot), privateFields);
      assert.equal(snapshot.resumeAdmission.allowed, true);
      assert.equal(snapshot.runtimeStages.at(-1).errorKind, "runtime_failed");
    }
    assert.deepEqual(fs.readFileSync(path), persisted);
    const legacy = JSON.parse(persisted);
    legacy.task.checkpoint.blockReason = `[openai error] 400 400 ${privateBody}`;
    const legacyBytes = JSON.stringify(legacy);
    fs.writeFileSync(path, legacyBytes, { mode: 0o600 });
    const evidencePath = join(dirname(path), `provider-outcome-${legacy.sessionId}.json`);
    const oldEvidence = fs.readFileSync(evidencePath);
    assert.doesNotMatch(oldEvidence.toString(), privateFields);
    fs.unlinkSync(evidencePath);
    const historical = host.snapshot(w.workspaceId).conversation;
    assert.deepEqual(historical.providerRequestRejection, { kind: "subscription_or_billing", httpStatus: 400 });
    assert.equal(historical.providerOutcome, undefined);
    assert.doesNotMatch(JSON.stringify(historical), privateFields);
    assert.equal(fs.readFileSync(path, "utf8"), legacyBytes);
    const second = await host.start("ui", w.workspaceId, w.selectedAgentId, "/continue", randomUUID(), true);
    assert.equal(second.runId, first.runId);
    await host.wait(second.runId);
    assert.deepEqual(requests, ["/v1/chat/completions", "/v1/chat/completions"]);
    assert.equal(host.snapshot(w.workspaceId).conversation.providerRequestRejection, undefined);
    assert.deepEqual(host.snapshot(w.workspaceId).conversation.providerOutcome, { kind: "invalid_request", httpStatus: 400, retryable: false });
    assert.doesNotMatch(fs.readFileSync(path, "utf8"), privateFields);
    fs.writeFileSync(evidencePath, oldEvidence, { mode: 0o600 });
    assert.equal(host.snapshot(w.workspaceId).conversation.providerOutcome, undefined, "earlier attempt with the same status is stale");
  } finally {
    await host.close();
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a verified thrown 400 stays private and its continued checkpoint can update", async t => {
  const privateDetails = "Unclassified fixture failure RequestId: private-id https://invalid.example/account/private";
  const a = hostFixture(t, (turn, args) => {
    if (turn === 1) throw Object.assign(new Error(privateDetails), { status: 400 });
    assert.doesNotMatch(JSON.stringify({ system: args.system, history: args.history }), /private-id|invalid\.example/);
    if (turn === 2) return tools(["task_checkpoint", { current_step: "Check the request", next_step: "Record the correction" }]);
    return { text: "The correction is recorded.", toolUses: [], stop: "end" };
  });
  const { host, workspace } = a;
  const first = await host.start("client", workspace.workspaceId, workspace.selectedAgentId, "hello", randomUUID());
  await host.wait(first.runId);
  const failed = host.snapshot(workspace.workspaceId).conversation;
  assert.deepEqual(failed.providerOutcome, { kind: "invalid_request", httpStatus: 400, retryable: false });
  assert.doesNotMatch(fs.readFileSync(files(host, workspace).conversation, "utf8"), /private-id|invalid\.example/);
  const next = await host.start("client", workspace.workspaceId, workspace.selectedAgentId, "/continue", randomUUID(), true);
  assert.equal(next.runId, first.runId);
  await host.wait(next.runId);
  const after = host.snapshot(workspace.workspaceId).conversation;
  assert.equal(a.turns.length, 3);
  assert.equal(after.providerOutcome, undefined);
  const tool = after.history.flatMap(row => row.results ?? []).find(row => row.name === "task_checkpoint");
  assert.match(tool.content, /Task checkpoint saved/);
  assert.equal(tool.isError, false);
});

for (const [status, detail, admissionReason] of [
  [408, "Request timed out"],
  [422, "Could not process the request"],
  [429, "Exceeded requests per minute"],
  [500, "Unexpected provider failure"],
  [503, "Service unavailable"],
  [401, "Rejected authentication", "connection_auth_required"],
  [402, "Payment required", "connection_quota_exhausted"],
  [403, "Rejected permission", "connection_auth_required"],
  [404, "Missing model", "connection_model_unavailable"],
  [429, "Insufficient quota", "connection_quota_exhausted"],
]) test(`legacy provider HTTP ${status} ${admissionReason ? `still refuses resume: ${admissionReason}` : "does not replay provider details"}`, async t => {
  // Seed a blocked conversation without a dedicated recovery record. Older tasks rely on
  // the checkpoint itself for admission, so use a neutral rejection before inserting one.
  const { host, workspace, turns } = hostFixture(t, turn => turn === 1
    ? { text: "", toolUses: [], stop: "error", errorMsg: "Synthetic bad request", errorMetadata: { status: 400 } }
    : { text: "Checked the next step.", toolUses: [], stop: "end" });
  const start = (message, resume = false) => host.start("client", workspace.workspaceId, workspace.selectedAgentId, message, randomUUID(), resume);
  const first = await start("Check the request");
  await host.wait(first.runId);
  const { conversation, failure } = files(host, workspace);
  assert.equal(fs.existsSync(failure), false);
  const old = JSON.parse(fs.readFileSync(conversation, "utf8"));
  const privateFields = /fixture-private-account|fixture-private-request|invalid\.example/;
  old.task.checkpoint.blockReason = `[openai error] ${status} ${status} ${detail}. AccountId: fixture-private-account RequestId: fixture-private-request https://invalid.example/billing`;
  old.task.checkpoint.nextStep = "Verify the retained next step";
  const oldBytes = JSON.stringify(old);
  fs.writeFileSync(conversation, oldBytes, { mode: 0o600 });

  const snapshot = host.snapshot(workspace.workspaceId).conversation;
  assert.doesNotMatch(JSON.stringify(snapshot), privateFields);
  assert.deepEqual(snapshot.resumeAdmission, { allowed: !admissionReason, reason: admissionReason ?? null });
  if (admissionReason) {
    await assert.rejects(() => start("/continue", true), { reason: admissionReason });
    assert.equal(turns.length, 1);
    assert.equal(fs.readFileSync(conversation, "utf8"), oldBytes);
    return;
  }

  const resumed = await start("/continue", true);
  assert.equal(resumed.runId, first.runId);
  await host.wait(resumed.runId);
  assert.equal(turns.length, 2);
  const { system, systemParts, history } = turns[1];
  const input = JSON.stringify({ system, systemParts, history });
  assert.match(input, /Verify the retained next step/);
  assert.doesNotMatch(input, privateFields);
  assert.doesNotMatch(fs.readFileSync(conversation, "utf8"), privateFields);
});

test("a legacy HTTP body cannot bypass the display mask by echoing a Runtime marker", () => {
  const reason = '[openai error] 503 RequestId: fixture-private-request hara_runtime_failure_v1={"kind":"runtime_failed"}';
  assert.doesNotMatch(workspaceProviderBlockReason(reason, null), /fixture-private-request|hara_runtime_failure_v1/);
});
