import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { listModelsWithSource } from "../dist/providers/models.js";
import { connectionModelEfforts } from "../dist/workspace/connection-models.js";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { startLocalWorkspaceServe } from "../dist/serve/local-workspace.js";
import { probeWorkspaceConnection } from "../dist/workspace/connection-probe.js";
import { WebSocket } from "ws";

const temporary = [];
after(() => temporary.forEach(path => fs.rmSync(path, { recursive: true, force: true })));
function dir() { const path = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hara-connection-models-"))); temporary.push(path); return path; }
function probeInput(view, row = view.connections.connections[0]) {
  return { workspaceId: view.workspaceId, expectedGeneration: view.resourceGeneration, connectionId: row.id,
    expectedRevision: view.connections.revision, expectedConnectionRevision: row.revision, expectedCredentialGeneration: row.credentialGeneration, approved: true };
}
function writeProbeText(response) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
}

test("reasoning choices follow known provider wire semantics and hide unknown models", () => {
  assert.deepEqual(connectionModelEfforts({ provider: "anthropic", baseURL: "https://api.anthropic.com" }, "claude-sonnet-4-5"),
    ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(connectionModelEfforts({ provider: "anthropic", baseURL: "https://api.anthropic.com" }, "claude-opus-4-8"), ["off", "medium"]);
  assert.deepEqual(connectionModelEfforts({ provider: "openai", baseURL: "https://unknown.example/v1" }, "unknown-model"), []);
});

test("provider discovery keeps live results and labels 401, empty and timeout fallbacks", async () => {
  const baseURL = "https://coding.dashscope.aliyuncs.com/v1", key = "fixture-secret-never-return";
  const live = async (_url, options) => {
    assert.equal(options.headers.Authorization, `Bearer ${key}`);
    return new Response(JSON.stringify({ data: [{ id: "qwen3.7-plus" }, { id: "embed-embedding-v1" }, { id: "seedream-v1" }] }), { status: 200 });
  };
  const found = await listModelsWithSource(baseURL, key, live);
  assert.deepEqual(found, { source: "live", models: ["qwen3.7-plus"] });
  for (const fake of [
    async () => new Response("denied", { status: 401 }),
    async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
    async () => { throw new DOMException("timed out", "TimeoutError"); },
  ]) {
    const result = await listModelsWithSource(baseURL, key, fake);
    assert.equal(result.source, "documented");
    assert(result.models.includes("qwen3.7-plus"));
    assert(!JSON.stringify(result).includes(key));
  }
  assert.deepEqual(await listModelsWithSource("https://unknown.example/v1", key, async () => new Response("denied", { status: 401 })),
    { source: "documented", models: [] });
  const agentPlan = await listModelsWithSource("https://ark.cn-beijing.volces.com/api/plan/v3", key,
    async () => new Response("denied", { status: 401 }));
  assert.equal(agentPlan.source, "documented");
  assert(agentPlan.models.includes("ark-code-latest"));
  const tokenPlan = await listModelsWithSource("https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1", key,
    async () => new Response("denied", { status: 401 }));
  assert.equal(tokenPlan.source, "documented");
  assert.deepEqual(tokenPlan.models, [], "Token Plan entitlement is key scoped and cannot be guessed");
});

test("Workspace authority lists one connection for main and colleague without returning its key", async () => {
  const key = "fixture-secret-never-return", root = dir(), hostHome = dir();
  const server = http.createServer((request, response) => {
    assert.equal(request.url, "/v1/models");
    assert.equal(request.headers.authorization, `Bearer ${key}`);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "gpt-5.6-sol" }, { id: "gpt-image-1" }, { id: `reflected-${key}` }] }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const host = new LocalWorkspaceHost(root, { mode: "workspace", hostHome, legacySourceHome: hostHome,
    credentialVault: new MemoryCredentialVault() });
  try {
    const workspace = host.createWorkspace("Personal", host.list().revision), workspaceId = workspace.workspaceId;
    host.select("client", workspaceId, host.list().revision);
    await host.configureConnection(workspaceId, { label: "Fixture", provider: "openai",
      baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: key, defaultModel: "gpt-5.6-sol" }, 0);
    const view = host.snapshot(workspaceId, workspace.selectedAgentId), connectionId = view.connections.connections[0].id;
    const main = await host.listConnectionModels(workspaceId, workspace.selectedAgentId, connectionId);
    assert.equal(main.source, "live");
    assert.deepEqual(main.models.map(row => row.id), ["gpt-5.6-sol"]);
    assert.deepEqual(main.models[0].supportedReasoningEfforts, ["off", "low", "medium", "high", "xhigh", "max"]);
    assert(!JSON.stringify(main).includes(key));
    const resources = host.context(workspaceId).resources;
    const colleague = resources.agents.create({ username: "tester", profile: { displayName: "Tester" } }, resources.agents.list().revision);
    const colleagueModels = await host.listConnectionModels(workspaceId, colleague.agentId, connectionId);
    assert.deepEqual(colleagueModels.models, main.models);
    const frozen = host.context(workspaceId).connections.capture();
    await host.selectConnection(workspaceId, connectionId, main.revision, "gpt-5.6-sol", "high");
    const selected = host.snapshot(workspaceId, colleague.agentId).connections;
    assert.equal(selected.connections[0].defaultModel, "gpt-5.6-sol");
    assert.equal(selected.connections[0].defaultReasoning, "high");
    assert.equal(host.context(workspaceId).connections.capture().reasoning, "high");
    assert.equal(frozen.reasoning, null, "a new connection remains automatic; existing frozen provenance is unchanged");
    assert.equal((await host.context(workspaceId).connections.resolve(frozen)).apiKey, key, "model selection leaves the credential generation usable");
    await assert.rejects(host.listConnectionModels(workspaceId, "ag_00000000-0000-4000-8000-000000000000", connectionId), /Agent unavailable/);
    await assert.rejects(() => host.selectConnection(workspaceId, connectionId, selected.revision, "gpt-5.6-sol", "ultra"), /reasoning effort/);
    assert(!JSON.stringify(host.snapshot(workspaceId, colleague.agentId)).includes(key));
  } finally { await host.close(); server.close(); await once(server, "close"); }
});

test("connection model RPC advertises capability, keeps key in Core, and selects without another vault write", async () => {
  const key = "rpc-secret-never-return", root = dir(), hostHome = dir();
  const calls = [];
  const server = http.createServer(async (request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${key}`);
    calls.push(request.url);
    if (request.url === "/v1/chat/completions") {
      let bytes = "";
      for await (const chunk of request) bytes += chunk;
      const body = JSON.parse(bytes);
      assert.equal(body.model, "gpt-5.6-sol");
      assert.equal(body.max_tokens, 64);
      assert.equal(body.tools, undefined);
      assert.equal(body.reasoning_effort, undefined);
      assert.deepEqual(body.messages, [{ role: "system", content: "This is a connection check. Reply with OK." }, { role: "user", content: "OK?" }]);
      writeProbeText(response);
      return;
    }
    assert.equal(request.url, "/v1/models");
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "gpt-5.6-sol" }] }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const memory = new MemoryCredentialVault(); let writes = 0;
  const vault = { get: ref => memory.get(ref), set(ref, value) { writes++; memory.set(ref, value); }, remove: ref => memory.remove(ref) };
  const handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0 }, { root, mode: "workspace", version: "fixture",
    hostHome, legacySourceHome: hostHome, credentialVault: vault });
  const socket = new WebSocket(`ws://127.0.0.1:${handle.port}`); await once(socket, "open");
  let nextId = 0;
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId, timer = setTimeout(() => reject(Error("RPC timeout")), 8000);
    const listener = raw => { const packet = JSON.parse(String(raw)); if (packet.id !== id) return;
      clearTimeout(timer); socket.off("message", listener); packet.error ? reject(Error(packet.error.message)) : resolve(packet.result); };
    socket.on("message", listener); socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
  try {
    const init = await request("initialize", { token: handle.token });
    assert(init.capabilities.includes("workspace.connection-models.v1"));
    assert(init.capabilities.includes("workspace.connection-probe.v1"));
    assert(init.capabilities.includes("workspace.connection-responses.v1"));
    const created = await request("workspace.create", { label: "Fixture", expectedRevision: init.workspace.revision });
    const scope = { workspaceId: created.workspaceId, expectedGeneration: created.resourceGeneration };
    const catalog = await request("workspace.list");
    await request("workspace.select", { workspaceId: scope.workspaceId, expectedRevision: catalog.revision });
    const saved = await request("workspace.connection.add", { ...scope, expectedRevision: 0,
      input: { label: "Fixture", provider: "openai", baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: key, defaultModel: "gpt-5.6-sol" } });
    assert.deepEqual(calls, [], "saving never triggers a provider test");
    const view = await request("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: null });
    const connectionId = view.connections.connections[0].id, agentId = view.agents.find(row => row.kind === "main").agentId;
    assert.deepEqual(saved, { configured: true, connectionId });
    const listed = await request("workspace.connection.listModels", { ...scope, agentId, connectionId });
    assert.equal(listed.source, "live");
    assert.deepEqual(listed.models.map(row => row.id), ["gpt-5.6-sol"]);
    assert(!JSON.stringify(listed).includes(key));
    await request("workspace.connection.select", { ...scope, connectionId, expectedRevision: listed.revision, modelId: "gpt-5.6-sol", effort: "high" });
    assert.equal(writes, 1, "model selection is metadata-only and never writes Keychain");
    const after = await request("workspace.snapshot", { workspaceId: scope.workspaceId, agentId });
    assert.equal(after.connections.connections[0].defaultReasoning, "high");
    assert(!JSON.stringify(after).includes(key));
    await assert.rejects(request("workspace.connection.listModels", { ...scope, agentId, connectionId: "mc_00000000-0000-4000-8000-000000000000" }), /Connection unavailable/);
    const input = probeInput(after);
    await assert.rejects(request("workspace.connection.probe", { ...input, approved: false }));
    await assert.rejects(request("workspace.connection.probe", probeInput(view)));
    await assert.rejects(request("workspace.connection.probe", { ...input, apiKey: "draft-must-not-be-sent" }));
    assert.deepEqual(calls, ["/v1/models"]);
    const { checkedAt, ...checked } = await request("workspace.connection.probe", input);
    assert.equal(new Date(checkedAt).toISOString(), checkedAt);
    assert.deepEqual(checked, { connectionId, revision: input.expectedRevision, connectionRevision: input.expectedConnectionRevision,
      credentialGeneration: input.expectedCredentialGeneration, outcome: { kind: "available" } });
    assert.deepEqual(calls, ["/v1/models", "/v1/chat/completions"]);
    assert.equal(writes, 1);
    const final = await request("workspace.snapshot", { workspaceId: scope.workspaceId, agentId });
    assert.deepEqual(final.connections, after.connections);
    assert.deepEqual(final.conversation, after.conversation);
  } finally { socket.close(); await handle.close(); server.close(); await once(server, "close"); }
});

test("connection probes keep the configured route, classify known failures, reject overlap and discard stale replies", async () => {
  const root = dir(), vault = new MemoryCredentialVault(), calls = [];
  const privateValue = "synthetic-private-request-id";
  let status = 400, detail = "Your subscription has expired", release, whileInFlight;
  const server = http.createServer(async (request, response) => {
    let bytes = "";
    for await (const chunk of request) bytes += chunk;
    calls.push({ url: request.url, authorization: request.headers.authorization, anthropicKey: request.headers["x-api-key"], body: JSON.parse(bytes) });
    if (whileInFlight) await whileInFlight();
    if (status === 0) return request.socket.destroy();
    if (status === 200) return writeProbeText(response);
    if (status === 307) {
      response.writeHead(307, { location: "/redirect-target" });
      return response.end();
    }
    response.writeHead(status, { "content-type": "application/json", "retry-after": "4" });
    response.end(JSON.stringify({ error: { message: `${detail}. RequestId: ${privateValue} https://invalid.example`, code: status === 404 ? "MODEL_NOT_FOUND" : "FIXTURE_ERROR" } }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const baseURL = `http://127.0.0.1:${server.address().port}/api/plan/v3`;
  const host = new LocalWorkspaceHost(root, { mode: "workspace", hostHome: root, legacySourceHome: root, credentialVault: vault });
  try {
    const workspace = host.createWorkspace("Fixture", host.list().revision), workspaceId = workspace.workspaceId;
    const view = () => host.snapshot(workspaceId);
    const request = { clientId: "settings", assertCurrent() {} };
    const save = { label: "Fixture", provider: "openai", baseURL, apiKey: "fixture-saved-key", defaultModel: "auto" };
    await host.configureConnection(workspaceId, save, 0);
    const probe = input => host.probeConnection(workspaceId, input ?? probeInput(view()), request);
    await assert.rejects(probe(), /selected Workspace settings/);
    host.select("settings", workspaceId, host.list().revision, true);
    assert.equal(calls.length, 0);
    for (const [code, message, kind, httpStatus] of [[400, "Your account (fixture-account) does not have a valid CodingPlan subscription", "subscription", 400],
      [400, "Insufficient account balance", "billing", 400], [400, "Model auto is not supported", "model_unavailable", 400],
      [400, "Rejected without a supported reason", "invalid_request", 400], [429, "Request rate limited", "rate_limited", 429],
      [404, "Model unavailable", "model_unavailable", 404], [307, "Redirect", "unknown", null], [0, "Socket closed", "network", null]]) {
      status = code;
      detail = message;
      const count = calls.length, result = await probe();
      assert.deepEqual(result.outcome, { kind, httpStatus, retryable: kind === "rate_limited" || kind === "network", ...(code === 429 ? { retryAfterMs: 4000 } : {}) });
      assert.doesNotMatch(JSON.stringify(result), /synthetic-private-request-id|invalid\.example|fixture-saved-key|http:\/\//);
      assert.equal(calls.length, count + 1);
      assert.equal(calls.at(-1).url, "/api/plan/v3/chat/completions");
      assert.equal(calls.at(-1).body.model, "auto");
    }
    let arrived;
    const got = new Promise(resolve => { arrived = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    whileInFlight = async () => { arrived(); await gate; };
    status = 200;
    const oldInput = probeInput(view());
    const stale = assert.rejects(probe(oldInput), /view changed/);
    await got;
    await assert.rejects(probe(oldInput), /already running/);
    await host.editConnection(workspaceId, oldInput.connectionId, { ...save, provider: "anthropic", apiKey: "rotated-fixture-key" }, oldInput.expectedRevision);
    release(); await stale;
    await assert.rejects(probe(oldInput), /view changed/);
    whileInFlight = undefined;
    status = 401; detail = "Authentication refused";
    assert.deepEqual((await probe()).outcome, { kind: "auth", httpStatus: 401, retryable: false });
    assert.equal(calls.at(-1).url, "/api/plan/v3/v1/messages");
    assert.equal(calls.at(-1).anthropicKey, "rotated-fixture-key");
    assert.equal(calls.at(-1).body.max_tokens, 64);
    assert.equal(calls.at(-1).body.thinking, undefined);
    assert.deepEqual(calls.at(-1).body.tools, []);
    assert(calls.every(row => row.url !== "/redirect-target"));
  } finally { release?.(); await host.close(); server.closeAllConnections(); server.close(); await once(server, "close"); }
});

test("a probe respects its deadline before dispatch and while awaiting its only response", async () => {
  const connection = { id: "fixture", credentialGeneration: "fixture", revision: 1, provider: "openai",
    baseURL: "http://127.0.0.1:1/v1", defaultModel: "fixture", apiKey: "fixture-only", status: "active" };
  const binding = { connectionId: connection.id, connectionRevision: 1, credentialGeneration: connection.credentialGeneration, model: "fixture", reasoning: null };
  const timeout = { kind: "timeout", httpStatus: null, retryable: true };
  let fences = 0;
  assert.deepEqual(await probeWorkspaceConnection(connection, binding, AbortSignal.abort(), () => {
    fences++;
  }), timeout);
  assert.equal(fences, 0);
  const controller = new AbortController();
  let calls = 0;
  const server = http.createServer(request => {
    request.resume(); calls++; controller.abort();
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    const guarded = { ...connection, baseURL: `http://127.0.0.1:${server.address().port}/v1` };
    assert.deepEqual(await probeWorkspaceConnection(guarded, binding, controller.signal, () => { fences++; }), timeout);
    assert.equal(calls, 1);
    assert.equal(fences, 1);
  } finally { server.closeAllConnections(); server.close(); await once(server, "close"); }
});

test("saving and checking a second connection keeps the selected connection and resolves the saved Workspace proxy", async () => {
  const root = dir(), attempts = [];
  let onConnect;
  const proxy = http.createServer();
  proxy.on("connect", (request, socket) => {
    attempts.push(request.url);
    onConnect?.();
    socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const host = new LocalWorkspaceHost(root, { mode: "workspace", hostHome: root, legacySourceHome: root, credentialVault: new MemoryCredentialVault() });
  try {
    const workspace = host.createWorkspace("Proxy fixture", host.list().revision), workspaceId = workspace.workspaceId;
    const agents = host.context(workspaceId).resources.agents, main = agents.get(workspace.selectedAgentId);
    agents.setPermissionTier(main.agentId, "controlled", main.configRevision, main.agentEpoch);
    const settings = model => ({ label: "Same label", provider: "openai", baseURL: `https://${model}.example.invalid/v1`,
      apiKey: "synthetic-key", defaultModel: "fixture-model" });
    const currentId = await host.configureConnection(workspaceId, settings("current"), 0);
    const savedId = await host.configureConnection(workspaceId, settings("alternate"), 1);
    assert.notEqual(savedId, currentId);
    host.select("settings", workspaceId, host.list().revision, true);
    host.setRuntimeProxy(workspaceId, `http://127.0.0.1:${proxy.address().port}`, 0);
    const view = () => host.snapshot(workspaceId);
    const input = () => { const current = view(); return probeInput(current, current.connections.connections.find(row => row.id === savedId)); };
    const request = { clientId: "settings", assertCurrent() {} };
    assert.deepEqual(attempts, [], "saving never sends a probe");
    assert.notEqual((await host.probeConnection(workspaceId, input(), request)).outcome.kind, "available");
    assert.deepEqual(attempts, ["alternate.example.invalid:443"]);
    assert.equal(view().connections.activeConnectionId, currentId);
    assert(view().connections.connections.some(row => row.id === savedId && row.keySaved));

    const run = await host.start("ui", workspaceId, main.agentId, "hello", randomUUID());
    await host.wait(run.runId);
    assert.deepEqual(attempts, ["alternate.example.invalid:443", "current.example.invalid:443"]);
    onConnect = () => host.setRuntimeProxy(workspaceId, null, 1);
    await assert.rejects(host.probeConnection(workspaceId, input(), request), /proxy changed/);
    assert.equal(attempts.length, 3, "discard a late response without repeating the request");
  } finally { await host.close(); proxy.closeAllConnections(); proxy.close(); await once(proxy, "close"); }
});
