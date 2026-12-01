import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { createWorkspaceProvider } from "../dist/workspace/provider.js";
import { probeWorkspaceConnection } from "../dist/workspace/connection-probe.js";
import { VOLCENGINE_AGENT_PLAN_BASE_URL, VOLCENGINE_CODING_PLAN_BASE_URL } from "../dist/providers/volcengine.js";

const key = "only-the-saved-fixture-key";
const unsupported = "The requested model does not support the agent plan feature";
const accountRejection = "Your account (fixture-account) does not have a valid CodingPlan subscription.";
const turn = { system: "Reply OK", history: [{ role: "user", content: "OK?" }], tools: [], onText() {} };
const configuration = (baseURL, model = "auto") => ({ label: "Fixture", provider: "openai", baseURL, apiKey: key, defaultModel: model });
function bound(baseURL, model = "auto") {
  const connection = { ...configuration(baseURL, model), id: "fixture", credentialGeneration: "generation", revision: 1, status: "active" };
  return [connection, { connectionId: connection.id, credentialGeneration: connection.credentialGeneration, connectionRevision: connection.revision, model, reasoning: null }];
}
const httpError = (status, message) => Response.json({ error: { message } }, { status });
function responses(...events) {
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}
function accepted() {
  return responses(
    { type: "response.output_text.delta", sequence_number: 1, item_id: "msg_test", output_index: 0, delta: "OK" },
    { type: "response.completed", sequence_number: 2, response: { id: "resp_test", status: "completed", output: [], usage: { input_tokens: 2, output_tokens: 1 } } },
  );
}
function wire(t, respond) {
  const calls = [];
  const loopbackFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).hostname === "127.0.0.1") return loopbackFetch(request);
    const headers = request.headers;
    calls.push({ url: request.url, body: await request.json(), redirect: request.redirect });
    assert.equal(request.method, "POST");
    assert.equal(headers.get("authorization"), `Bearer ${key}`);
    assert.equal(headers.get("openai-organization"), null);
    assert.equal(headers.get("openai-project"), null);
    return respond(calls.at(-1), calls.length);
  });
  return calls;
}

test("a saved Agent Plan Workspace task uses Responses and retries auto once on the same authorized URL", async t => {
  const calls = wire(t, (_call, number) => number === 1 ? httpError(404, unsupported) : accepted());
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "hara-workspace-responses-")));
  const host = new LocalWorkspaceHost(root, { mode: "workspace", credentialVault: new MemoryCredentialVault(), legacySourceHome: root, hostHome: root });
  try {
    const workspace = host.createWorkspace("Ark fixture", host.list().revision);
    const agents = host.context(workspace.workspaceId).resources.agents, main = agents.get(workspace.selectedAgentId);
    agents.setPermissionTier(main.agentId, "controlled", main.configRevision, main.agentEpoch);
    await host.configureConnection(workspace.workspaceId, configuration(VOLCENGINE_AGENT_PLAN_BASE_URL + "/"), 0);
    assert.equal(calls.length, 0);
    const run = await host.start("ui", workspace.workspaceId, main.agentId, "Reply OK", randomUUID());
    await host.wait(run.runId);
    const view = host.snapshot(workspace.workspaceId);
    assert.equal(view.conversation.providerOutcome, undefined);
    assert(calls.length, view.conversation.blockReason ?? view.conversation.runtimeStages.at(-1)?.errorKind ?? "No model dispatch recorded");
    assert.equal(view.connections.connections[0].defaultModel, "auto");
    assert.deepEqual(calls.map(call => [call.url, call.body.model, call.redirect]), [
      [VOLCENGINE_AGENT_PLAN_BASE_URL + "/responses", "auto", "manual"],
      [VOLCENGINE_AGENT_PLAN_BASE_URL + "/responses", "ark-code-latest", "manual"],
    ]);
    assert(calls.every(call => call.body.store === false && !Object.hasOwn(call.body, "messages") && Array.isArray(call.body.input)));
    assert(calls[0].body.tools.length > 0);
    assert.deepEqual(calls[1].body.tools, calls[0].body.tools);
  } finally { await host.close(); rmSync(root, { recursive: true, force: true }); }
});

test("the workspace only retries explicit Agent Plan model refusals before streaming", async t => {
  let outcome = () => accepted();
  const calls = wire(t, () => outcome());
  const agent = createWorkspaceProvider(...bound(VOLCENGINE_AGENT_PLAN_BASE_URL));
  for (const response of [
    () => httpError(401, unsupported), () => httpError(403, unsupported), () => httpError(429, unsupported),
    () => httpError(503, unsupported), () => httpError(404, "route unavailable"), () => httpError(400, accountRejection + " " + unsupported),
    () => httpError(400, "Invalid input: " + unsupported), () => new Response(null, { status: 302, headers: { Location: "https://different.example/" } }),
    () => responses({ type: "response.failed", sequence_number: 1, response: { error: { message: unsupported } } }),
  ]) {
    outcome = response;
    const before = calls.length;
    assert.equal((await agent.turn(turn)).stop, "error");
    assert.equal(calls.length - before, 1);
  }
  outcome = () => httpError(400, unsupported);
  let dispatches = calls.length;
  assert.equal((await agent.turn(turn)).stop, "error");
  assert.deepEqual(calls.slice(dispatches).map(call => call.body.model), ["auto", "ark-code-latest"]);
  dispatches = calls.length;
  let fence = 0;
  const revoked = createWorkspaceProvider(...bound(VOLCENGINE_AGENT_PLAN_BASE_URL), {
    assertCurrent() { if (++fence === 2) throw new Error("Fixture route no longer current"); },
  });
  assert.equal((await revoked.turn(turn)).stop, "error");
  assert.equal(fence, 2);
  assert.equal(calls.length - dispatches, 1);
});

test("Coding Plan uses its fixed Responses endpoint and unrelated OpenAI endpoints retain Chat Completions", async t => {
  const calls = wire(t, call => call.url.endsWith("/responses") ? accepted() : httpError(404, unsupported));
  const coding = createWorkspaceProvider(...bound(VOLCENGINE_CODING_PLAN_BASE_URL, "ark-code-latest"));
  assert.equal((await coding.turn(turn)).text, "OK");
  const routes = [
    "https://ark.cn-beijing.volces.com/api/v3",
    "https://ark.cn-beijing.volces.com/api/plan/v3/other",
    "https://ark.cn-beijing.volces.com.example/api/plan/v3",
    "https://ark.cn-beijing.volces.com:8443/api/plan/v3",
  ];
  for (const url of routes) assert.equal((await createWorkspaceProvider(...bound(url)).turn(turn)).stop, "error");
  assert.deepEqual(calls.map(call => [call.url, call.body.model]), [
    [VOLCENGINE_CODING_PLAN_BASE_URL + "/responses", "ark-code-latest"],
    ...routes.map(url => [url + "/chat/completions", "auto"]),
  ]);
});

test("manual connection checks use the fixed Responses route and send exactly one bounded request", async t => {
  const calls = wire(t, call => call.body.model === "auto" ? httpError(404, unsupported) : accepted());
  const explicit = [...bound(VOLCENGINE_AGENT_PLAN_BASE_URL), new AbortController().signal, () => {}];
  assert.deepEqual(await probeWorkspaceConnection(...explicit), { kind: "model_unavailable", httpStatus: 404, retryable: false });
  assert.deepEqual(await probeWorkspaceConnection(...bound(VOLCENGINE_CODING_PLAN_BASE_URL, "ark-code-latest"), explicit[2], explicit[3]), { kind: "available" });
  assert.deepEqual(calls.map(call => [call.url, call.body.model]), [
    [VOLCENGINE_AGENT_PLAN_BASE_URL + "/responses", "auto"],
    [VOLCENGINE_CODING_PLAN_BASE_URL + "/responses", "ark-code-latest"],
  ]);
  assert(calls.every(call => call.body.max_output_tokens === 64 && !call.body.tools && call.body.store === false && call.redirect === "manual"));
});
