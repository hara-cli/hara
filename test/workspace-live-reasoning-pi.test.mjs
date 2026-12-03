import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createResponsesProvider } from "../dist/providers/responses.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { adaptCredentialVault } from "../dist/workspace/credential-vault-host.js";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { until } from "./helpers/workspace-cli-mcp.mjs";

test("Pi Responses binds public summaries to the preference at admission and suppresses private deltas", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hara-pi-public-reasoning-")));
  const providerKey = "fixture-opaque-secret";
  const canary = "PI_DISCLOSED_SUMMARY。";
  const reads = Promise.withResolvers(), releaseRead = Promise.withResolvers(), finishSecond = Promise.withResolvers();
  const origin = { source: "ui", channel: "rpc", clientId: "owner" }, frames = [], requests = [], observers = [];
  const vault = adaptCredentialVault(new MemoryCredentialVault());
  let delayRead = false;
  const host = new LocalWorkspaceHost(root, {
    mode: "workspace",
    asyncCredentialVault: { ...vault, async get(ref, call) {
      if (delayRead) { reads.resolve(); await releaseRead.promise; }
      return vault.get(ref, call);
    } },
    onLiveTrace(clientId, trace) { assert.equal(clientId, origin.clientId); frames.push(trace); return true; },
    providerFactory(connection, binding) {
      const provider = createResponsesProvider({ apiKey: connection.apiKey, model: binding.model, workspaceScoped: true, store: false,
        baseURL: "http://127.0.0.1:1/v1", async fetch(_url, init) {
          requests.push(JSON.parse(init.body));
          const waitForFinish = requests.length === 2;
          return new Response(new ReadableStream({ async start(controller) {
            const encoder = new TextEncoder();
            const send = event => controller.enqueue(encoder.encode("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n"));
            send({ type: "response.reasoning_text.delta", item_id: "rs_fixture", output_index: 0, sequence_number: 1, delta: "PI_UNPUBLISHED_REASONING " });
            for (const [index, delta] of [canary + " fixture-opaque", "-secret 繼續核對。"].entries())
              send({ type: "response.reasoning_summary_text.delta", item_id: "rs_fixture", output_index: 0, summary_index: 0, sequence_number: index + 2, delta });
            if (waitForFinish) await finishSecond.promise;
            send({ type: "response.completed", sequence_number: 4, response: { id: "resp_fixture", status: "completed",
              output: [{ id: "msg_fixture", type: "message", role: "assistant", content: [{ type: "output_text", text: "Ready." }] }] } });
            controller.close();
          } }), { headers: { "content-type": "text/event-stream" } });
        } });
      return { ...provider, turn(args) {
        observers.push(Boolean(args.onPublicReasoningSummary));
        return provider.turn(args);
      } };
    },
  });
  t.after(async () => {
    releaseRead.resolve(); finishSecond.resolve();
    await host.close(); rmSync(root, { recursive: true, force: true });
  });
  const workspace = host.createWorkspace("Fixture", host.list().revision);
  const id = workspace.workspaceId, agent = workspace.agents.find(row => row.agentId === workspace.selectedAgentId);
  host.setAgentPermissionTier(id, agent.agentId, "controlled", agent.configRevision, agent.agentEpoch);
  await host.configureConnection(id, { label: "Fixture", provider: "openai", baseURL: "http://127.0.0.1:1/v1",
    apiKey: providerKey, defaultModel: "fixture-model" }, 0);
  host.select(origin.clientId, id, host.list().revision);
  host.setLiveTraceCapability(origin.clientId, true);
  assert.equal(host.setReasoningSummaryEnabled(origin.clientId, true), true);
  const snapshot = () => host.snapshot(id, agent.agentId, origin.clientId).conversation;
  const send = () => host.start(origin.clientId, id, agent.agentId, 'Reply "Ready.".', randomUUID(), false, undefined, undefined, origin);

  delayRead = true;
  const starting = send();
  const timeout = AbortSignal.timeout(5_000);
  await Promise.race([
    reads.promise,
    starting.then(() => assert.fail("The run started before the credential read was released")),
    new Promise((_, reject) => timeout.addEventListener("abort", () => reject(new Error("Credential admission did not pause")))),
  ]);
  assert.equal(host.setReasoningSummaryEnabled(origin.clientId, false), false);
  assert.equal(host.setReasoningSummaryEnabled(origin.clientId, true), true);
  delayRead = false;
  releaseRead.resolve();
  const first = await starting;
  await host.wait(first.runId);
  assert.equal(snapshot().state, "completed");
  assert.deepEqual(observers, [false]);
  assert.ok(frames.length > 0);
  assert.ok(frames.every(trace => !trace.reasoningSummary));

  const second = await send();
  await until(async () => observers.length, count => count === 2, 5_000);
  assert.deepEqual(observers, [false, true]);
  const active = await until(async () => snapshot(), view => Boolean(view.liveTrace?.reasoningSummary), 5_000).catch(error => {
    const view = snapshot();
    t.diagnostic(JSON.stringify({ requests: requests.length, state: view.state, phase: view.liveTrace?.phase ?? null }));
    throw error;
  });
  assert.equal(active.liveTrace.phase, "thinking");
  assert.equal(active.liveTrace.reasoningSummary.text, canary + " *** 繼續核對。");
  assert.equal(active.liveTrace.report.runId, second.runId);
  finishSecond.resolve();
  await host.wait(second.runId);
  assert.equal(snapshot().state, "completed");
  assert.equal(requests.length, 2);
  assert.equal(JSON.stringify(requests).includes(canary), false);
  assert.equal(JSON.stringify(snapshot()).includes(canary), false);
  assert.doesNotMatch(JSON.stringify(frames), /PI_UNPUBLISHED_REASONING|fixture-opaque/);
});
