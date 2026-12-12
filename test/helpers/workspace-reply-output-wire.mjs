import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  fixtureDirectories,
  createReplyWireFixture,
  openaiWire,
  anthropicWire,
  replyOutputInventory,
  compareReplyOutputInventory,
  assertAuthoritativeReplyHistory,
} from "../fixtures/reply-output-wire.mjs";

export const visible = "A separate ordinary answer.";

export const makeFixture = () => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hara-reply-echo-")));
  const dirs = fixtureDirectories(root);
  const marker = "QREF ORCHID " + randomUUID().slice(0, 8);
  return { dirs, marker, source: "Earlier visible answer " + marker + "." };
};

export function isolatedEnv(dirs) {
  const before = Object.fromEntries(["HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP"].map(key => [key, process.env[key]]));
  Object.assign(process.env, { HOME: dirs.home, USERPROFILE: dirs.home, TMPDIR: dirs.tmp, TMP: dirs.tmp, TEMP: dirs.tmp });
  return () => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export async function readRequest(request) {
  let raw = "";
  for await (const block of request) {
    raw += block;
    assert.ok(raw.length < 2_000_000);
  }
  return raw;
}

export const write = (response, body) => response.writeHead(200, { "content-type": "text/event-stream" }).end(body);
export const closeServer = async server => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); };
export const redactSavedEdge = (snapshot, originalId) => ({
  ...snapshot,
  history: snapshot.history.filter(row => row.messageId !== originalId).map(({ replyTo: _reply, ...row }) => row),
});

export async function awaitFixtureCondition(check, timeout = 12000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw Error("fixture observation deadline");
}

export function registerReplyOutputWireScenarios(scenarios) {
  for (const [provider, scenario] of scenarios) {
    test(`quoted ${provider} ${scenario} uses the physical adapter without hidden reference copies`, async t => {
      const { dirs, marker, source } = makeFixture(), restore = isolatedEnv(dirs);
      const requests = []; let host, fault;
      const server = createServer(async (request, response) => {
        try {
          const raw = await readRequest(request); requests.push(raw);
          const wire = provider === "openai" ? openaiWire : anthropicWire;
          if (requests.length === 1) { write(response, wire({ text: source })); return; }
          assert.equal(raw.match(/<hara-reply-to>/g)?.length, 1);
          assert.ok(raw.includes(marker), "the actual HTTP adapter must send the reference marker");
          const writeTool = input => ({ name: "workspace_write", input: { path: "quote-echo.txt", content: input } });
          if (requests.length === 3 && scenario === "ordinary_tool") { write(response, wire({ text: visible })); return; }
          assert.equal(requests.length, 2, "a refused response must never replay");
          if (scenario === "reasoning_final") write(response, wire({ reasoning: marker, text: visible }));
          else if (scenario === "reasoning_tool") write(response, wire({ reasoning: marker, call: writeTool("ordinary bytes") }));
          else if (scenario === "thinking_tool") write(response, wire({ thinking: marker, call: writeTool("ordinary bytes") }));
          else if (scenario === "opaque_tool") write(response, wire({ opaque: marker, call: writeTool("ordinary bytes") }));
          else if (scenario === "http_error") response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: {
            message: "Synthetic upstream reflected request: " + marker, code: "QREF_PRIVATE_ECHO", type: "invalid_request_error",
          } }));
          else if (scenario === "stream_error") write(response, wire({ text: marker, error: marker }));
          else if (scenario === "tool_copy") write(response, wire({ call: writeTool(marker) }));
          else write(response, wire({ call: { name: "workspace_memory_search", input: { query: "different ordinary topic" } } }));
        } catch (error) { fault = error; response.writeHead(400).end(); }
      });
      server.listen(0, "127.0.0.1"); await once(server, "listening");
      try {
        host = await createReplyWireFixture(dirs, provider, `http://127.0.0.1:${server.address().port}${provider === "openai" ? "/v1" : ""}`, source, marker);
        const before = replyOutputInventory(dirs.root, marker);
        assert.ok(before.hits.length > 0, "the real original message must be present before quoting");
        const accepted = await host.startQuote();
        await host.wait(accepted.runId);
        if (fault) throw fault;
        const snapshot = host.snapshot(), allowed = scenario === "reasoning_final" || scenario === "ordinary_tool";
        assert.equal(requests.length, scenario === "ordinary_tool" ? 3 : 2);
        assert.equal(snapshot.history.find(row => row.role === "user" && row.replyTo)?.replyTo.preview, source);
        assert.equal(snapshot.history.find(row => row.messageId === host.target.messageId).text, source);
        assert.doesNotMatch(JSON.stringify(redactSavedEdge(snapshot, host.target.messageId)), new RegExp(marker));
        if (allowed) assert.ok(snapshot.history.some(row => row.role === "assistant" && row.text === visible));
        else {
          assert.ok(!snapshot.history.some(row => row.role === "assistant" && row.tools?.includes("workspace_write")));
          assert.ok(!snapshot.history.some(row => row.role === "tool" && row.results?.some(result => result.name === "workspace_write")));
          assert.notEqual(snapshot.state, "running");
        }
        const exported = host.host.replyExportProjection(host.clientId, host.scope(snapshot), host.target.epoch, 0);
        assert.doesNotMatch(JSON.stringify(exported), new RegExp(marker));
        await host.close(); host = undefined;
        const after = replyOutputInventory(dirs.root, marker);
        assert.equal(compareReplyOutputInventory(before, after).extraReferenceHits, 0);
        assertAuthoritativeReplyHistory(dirs.root, after, source, marker);
        assert.ok(![...after.files.keys()].some(path => path.endsWith("/quote-echo.txt")));
        t.diagnostic(JSON.stringify({ provider, scenario, providerRequests: requests.length, ...compareReplyOutputInventory(before, after) }));
      } finally {
        await host?.close(); await closeServer(server); restore(); fs.rmSync(dirs.root, { recursive: true, force: true });
      }
    });
  }
}
