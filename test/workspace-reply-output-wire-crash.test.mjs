import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import {
  createReplyWireFixture,
  openReplyWireHost,
  openaiWire,
  replyOutputInventory,
  compareReplyOutputInventory,
  assertAuthoritativeReplyHistory,
} from "./fixtures/reply-output-wire.mjs";
import {
  awaitFixtureCondition,
  closeServer,
  isolatedEnv,
  makeFixture,
  readRequest,
  redactSavedEdge,
  visible,
  write,
} from "./helpers/workspace-reply-output-wire.mjs";

test("a short quoted acknowledgement allows an ordinary tool round through the physical adapter", async t => {
  const { dirs } = makeFixture(), restore = isolatedEnv(dirs);
  const source = "OK";
  let host, requests = 0, fault;
  const server = createServer(async (request, response) => {
    try {
      const raw = await readRequest(request);
      if (++requests === 1) { write(response, openaiWire({ text: source })); return; }
      assert.ok(raw.includes("<hara-reply-to>"));
      if (requests === 2) write(response, openaiWire({ call: { name: "workspace_memory_search", input: { query: "token budget" } } }));
      else if (requests === 3) write(response, openaiWire({ text: visible }));
      else assert.fail("unexpected model replay");
    } catch (error) { fault = error; response.writeHead(400).end(); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    host = await createReplyWireFixture(dirs, "openai", `http://127.0.0.1:${server.address().port}/v1`, source, source);
    const accepted = await host.startQuote(); await host.wait(accepted.runId);
    if (fault) throw fault;
    const snapshot = host.snapshot();
    assert.equal(requests, 3, "an incidental substring must not refuse the ordinary tool round");
    assert.ok(snapshot.history.some(row => row.role === "tool" && row.results?.some(result => result.name === "workspace_memory_search")));
    assert.ok(snapshot.history.some(row => row.role === "assistant" && row.text === visible));
    t.diagnostic(JSON.stringify({ scenario: "short_acknowledgement", providerRequests: requests, toolRound: true }));
  } finally {
    await host?.close(); await closeServer(server); restore(); fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test("quoted text is buffered before a terminal result, even for a draft-eligible greeting", { timeout: 35000 }, async t => {
  const { dirs, marker, source } = makeFixture(), restore = isolatedEnv(dirs);
  const frames = [];
  let host, requests = 0, pending, fault;
  const server = createServer(async (request, response) => {
    try {
      const raw = await readRequest(request);
      if (++requests === 1) { write(response, openaiWire({ text: source })); return; }
      assert.equal(requests, 2); assert.ok(raw.includes("<hara-reply-to>") && raw.includes(marker));
      response.writeHead(200, { "content-type": "text/event-stream" });
      pending = response;
      // Let the actual provider stream reach first_token; hold the terminal frame.
      response.write(openaiWire({ text: marker + " ordinary words follow. " }).split("\n\n")[0] + "\n\n");
    } catch (error) { fault = error; if (response.headersSent) response.destroy(); else response.writeHead(400).end(); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    host = await createReplyWireFixture(dirs, "openai", `http://127.0.0.1:${server.address().port}/v1`, source, marker,
      { quoteText: "Hello", onPreview: (_client, frame) => { frames.push(frame); return true; } });
    // Positive control: ordinary greetings really have an active preview observer.
    assert.ok(frames.some(frame => frame.text.includes(marker)), "fixture's ordinary preview must be observable");
    frames.length = 0;
    const accepted = await host.startQuote();
    await awaitFixtureCondition(() => pending && host.snapshot().runtimeStages.some(report =>
      report.runId === accepted.runId && report.events.some(event => event.kind === "first_token")));
    // The preview's own flush is 16 ms. Observe it while the terminal frame is
    // still deliberately withheld, rather than sampling only after completion.
    await new Promise(resolve => setTimeout(resolve, 250));
    const earlyFrameCount = frames.length, earlyCopy = frames.some(frame => frame.text.includes(marker));
    pending.end("data: " + JSON.stringify({ error: { message: "Synthetic stream interrupted", type: "invalid_request_error" } }) + "\n\n");
    await host.wait(accepted.runId);
    if (fault) throw fault;
    t.diagnostic(JSON.stringify({ scenario: "stream_buffer", firstTokenSeen: true, ordinaryPreviewSeen: true,
      terminalFrameWithheld: true, earlyFrameCount, earlyCopy, providerRequests: requests }));
    assert.equal(earlyCopy, false, "quoted prose reached a preview before validation");
    assert.equal(earlyFrameCount, 0, "no quoted preview is eligible before the terminal result");
    assert.equal(frames.some(frame => frame.text.includes(marker)), false);
    assert.equal(JSON.stringify(redactSavedEdge(host.snapshot(), host.target.messageId)).includes(marker), false);
  } finally {
    if (pending && !pending.writableEnded) pending.end();
    await host?.close(); await closeServer(server); restore(); fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test("Host crash after a quoted upstream delta leaves no hidden reference copy", { timeout: 35000 }, async t => {
  const { dirs, marker, source } = makeFixture();
  let child, exited, before, requests = 0, fault;
  const server = createServer(async (request, response) => {
    try {
      const raw = await readRequest(request);
      if (++requests === 1) { write(response, openaiWire({ text: source })); return; }
      assert.equal(requests, 2); assert.ok(raw.includes(marker) && raw.includes("<hara-reply-to>"));
      response.writeHead(200, { "content-type": "text/event-stream" });
      // No terminal frame. The child must observe this exact physical text
      // delta, while its buffered result is still not eligible for persistence.
      response.write(openaiWire({ text: marker }).split("\n\n")[0] + "\n\n");
    } catch (error) { fault = error; response.writeHead(400).end(); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    child = spawn(process.execPath, [new URL("./fixtures/reply-output-crash-child.mjs", import.meta.url).pathname,
      dirs.root, `http://127.0.0.1:${server.address().port}/v1`, source, marker], {
      env: { HOME: dirs.home, USERPROFILE: dirs.home, TMPDIR: dirs.tmp, TMP: dirs.tmp, TEMP: dirs.tmp,
        PATH: process.execPath.slice(0, process.execPath.lastIndexOf("/")) + ":/usr/bin:/bin", LC_ALL: "C" },
      cwd: dirs.hostHome, stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let childOutput = "", originalOutputLength = 0;
    for (const stream of [child.stdout, child.stderr]) stream.on("data", block => {
      childOutput += String(block);
      if (childOutput.length > 1024 * 1024) child.kill("SIGKILL");
    });
    exited = once(child, "close");
    let phase = 0;
    await Promise.race([exited.then(() => { throw Error("fixture exited before observed stream"); }), new Promise((resolve, reject) => {
      child.on("message", message => {
        try {
          if (message === "prepared" && phase === 0) { phase = 1; before = replyOutputInventory(dirs.root, marker);
            assert.ok(before.hits.length > 0); originalOutputLength = childOutput.length; child.send("go"); }
          else if (message === "stream_seen" && phase === 1) { phase = 2; resolve(); }
          else reject(Error("unexpected crash fixture phase"));
        } catch (error) { reject(error); }
      });
      child.once("error", reject);
    })]);
    assert.equal(phase, 2); assert.equal(requests, 2);
    child.kill("SIGKILL");
    const [code, signal] = await exited; assert.equal(code, null); assert.equal(signal, "SIGKILL");
    assert.ok(childOutput.length <= 1024 * 1024);
    assert.equal(childOutput.slice(originalOutputLength).includes(marker), false);
    if (fault) throw fault;
    const after = replyOutputInventory(dirs.root, marker);
    assert.equal(compareReplyOutputInventory(before, after).extraReferenceHits, 0);
    assertAuthoritativeReplyHistory(dirs.root, after, source, marker);
    t.diagnostic(JSON.stringify({ scenario: "host_crash", providerRequests: requests, streamSeen: true, killed: true, ...compareReplyOutputInventory(before, after) }));
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
    await closeServer(server); fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test("reopening the authoritative snapshot after a killed quoted tool-round fixture never reveals an extra quote copy", { timeout: 45000 }, async t => {
  const { dirs, marker, source } = makeFixture(), restore = isolatedEnv(dirs);
  let child, exited, host, before, checkpoint, requests = 0, fault, bytes = 0;
  const server = createServer(async (request, response) => {
    try {
      const raw = await readRequest(request);
      if (++requests === 1) { write(response, openaiWire({ text: source })); return; }
      if (requests === 2) {
        assert.ok(raw.includes("<hara-reply-to>") && raw.includes(marker));
        // An ordinary, read-only fixture tool, accompanied by nonterminal
        // assistant prose. It is the whole result, not just partial stream
        // bytes, that must be checked before canonical history can be saved.
        write(response, openaiWire({ text: marker, call: { name: "workspace_memory_search", input: { query: "ordinary topic" } } }));
      } else if (requests === 3) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.flushHeaders(); // Keep a possible subsequent round open until the child is killed.
      } else assert.fail("unexpected model replay");
    } catch (error) { fault = error; if (response.headersSent) response.destroy(); else response.writeHead(400).end(); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    child = spawn(process.execPath, [new URL("./fixtures/reply-output-crash-child.mjs", import.meta.url).pathname,
      dirs.root, `http://127.0.0.1:${server.address().port}/v1`, source, marker, "checkpoint"], {
      env: { HOME: dirs.home, USERPROFILE: dirs.home, TMPDIR: dirs.tmp, TMP: dirs.tmp, TEMP: dirs.tmp,
        PATH: process.execPath.slice(0, process.execPath.lastIndexOf("/")) + ":/usr/bin:/bin", LC_ALL: "C" },
      cwd: dirs.hostHome, stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    exited = once(child, "close");
    for (const stream of [child.stdout, child.stderr]) stream.on("data", block => {
      bytes += block.length; if (bytes > 1024 * 1024) child.kill("SIGKILL");
    });
    await Promise.race([exited.then(() => { throw Error("fixture exited before checkpoint"); }), new Promise((resolve, reject) => {
      child.on("message", message => {
        try {
          if (message === "prepared" && !before) {
            before = replyOutputInventory(dirs.root, marker);
            assert.ok(before.hits.length > 0); child.send("go");
          } else if (message?.kind === "checkpoint_seen" && before && !checkpoint) {
            assert.ok(message.stopped || message.toolRound); checkpoint = message; resolve();
          } else reject(Error("unexpected checkpoint fixture phase"));
        } catch (error) { reject(error); }
      });
      child.once("error", reject);
    })]);
    assert.ok(checkpoint); child.kill("SIGKILL");
    const [code, signal] = await exited;
    assert.equal(code, null); assert.equal(signal, "SIGKILL"); assert.ok(bytes <= 1024 * 1024);
    if (fault) throw fault;
    // Open a new Host from the same durable fixture, not the killed process's
    // live object or a graceful-close snapshot. Preserve the original visible
    // source and normal reply projection; reject any additional hidden copy.
    host = openReplyWireHost(dirs);
    host.select(checkpoint.clientId, checkpoint.workspaceId, host.list().revision, true);
    host.selectAgent(checkpoint.clientId, checkpoint.workspaceId, checkpoint.agentId);
    host.setReplyToCapability(checkpoint.clientId, true);
    const snapshot = host.snapshot(checkpoint.workspaceId, checkpoint.agentId, checkpoint.clientId).conversation;
    assert.equal(snapshot.sessionId, checkpoint.target.sessionId);
    assert.equal(snapshot.history.filter(row => row.messageId === checkpoint.target.messageId && row.text === source).length, 1);
    const containsExtraCopy = JSON.stringify(redactSavedEdge(snapshot, checkpoint.target.messageId)).includes(marker);
    await host.close(); host = undefined;
    const after = replyOutputInventory(dirs.root, marker), delta = compareReplyOutputInventory(before, after);
    t.diagnostic(JSON.stringify({ scenario: "reopened_crash_snapshot", killed: true, reopened: true,
      observedStoredToolRound: checkpoint.toolRound, observedStopped: checkpoint.stopped, containsExtraCopy, providerRequests: requests, ...delta }));
    assert.equal(containsExtraCopy, false, "reopened snapshot included an extra quote copy");
    assert.equal(delta.extraReferenceHits, 0);
    assertAuthoritativeReplyHistory(dirs.root, after, source, marker);
    assert.equal(checkpoint.toolRound, false);
    assert.equal(checkpoint.stopped, true);
    assert.equal(requests, 2, "a refused tool round must not continue");
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
    await host?.close(); await closeServer(server); restore(); fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});
