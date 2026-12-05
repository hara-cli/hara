import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join, relative } from "node:path";
import { createRequire } from "node:module";
import { gunzipSync, inflateSync } from "node:zlib";
import { LocalWorkspaceHost } from "../../dist/workspace/local-host.js";
import { MemoryCredentialVault } from "../../dist/workspace/credential-vault.js";

export function fixtureDirectories(root) {
  const home = join(root, "home"), hostHome = join(root, "host"), tmp = join(root, "tmp");
  for (const dir of [home, hostHome, tmp]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { root, home, hostHome, tmp };
}

export function openReplyWireHost(dirs, options = {}) {
  return new LocalWorkspaceHost(dirs.hostHome, { mode: "workspace", hostHome: dirs.hostHome,
    discoveryHome: dirs.home, legacySourceHome: dirs.hostHome, credentialVault: new MemoryCredentialVault(),
    ...(options.onPreview ? { onAssistantPreview: options.onPreview } : {}) });
}

export async function createReplyWireFixture(dirs, provider, baseURL, sourceText, marker, options = {}) {
  const clientId = "literal-reply-output-fixture", origin = { source: "ui", channel: "rpc", clientId };
  const host = openReplyWireHost(dirs, options);
  try {
    const created = host.createWorkspace("Quoted output fixture", host.list().revision);
    const workspaceId = created.workspaceId, agentId = created.selectedAgentId, context = host.context(workspaceId);
    const agent = context.resources.agents.get(agentId);
    if (agent.permissionTier !== "controlled") context.resources.agents.setPermissionTier(agentId, "controlled", agent.configRevision, agent.agentEpoch);
    await host.configureConnection(workspaceId, { label: "Loopback quote fixture", provider, baseURL,
      apiKey: "fixture-only-not-a-real-credential", defaultModel: provider === "openai" ? "deepseek-v4-flash" : "claude-local" }, 0);
    host.select(clientId, workspaceId, host.list().revision, true); host.selectAgent(clientId, workspaceId, agentId);
    host.setReplyToCapability(clientId, true);
    host.setLiveTraceCapability(clientId, true);
    host.setReasoningSummaryEnabled(clientId, true);
    host.setAssistantPreviewCapability(clientId, true);
    host.setChatWorkCapability(clientId, true);
    const snapshot = () => host.snapshot(workspaceId, agentId, clientId).conversation;
    const scope = value => ({ workspaceId, agentId, expectedGeneration: host.snapshot(workspaceId, agentId, clientId).resourceGeneration,
      sessionId: value.sessionId, expectedConversationRevision: value.revision });
    const initial = snapshot();
    assert.equal(host.prepareReplyIndex(clientId, scope(initial)).state, "ready");
    const start = (text, reply) => host.start(clientId, workspaceId, agentId, text, randomUUID(), false,
      undefined, undefined, origin, undefined, undefined, undefined, undefined, undefined,
      () => {}, false, undefined, undefined, undefined, reply);
    const first = await start("Hello");
    await host.wait(first.runId);
    const before = snapshot(), row = before.history.find(row => row.role === "assistant" && row.text === sourceText);
    assert.equal(before.canSendReply, true, JSON.stringify({ state: before.state, taskState: before.taskState, blockReason: before.blockReason }));
    assert.ok(row?.canReply, "authoritative ordinary answer must exist");
    const target = { sessionId: before.sessionId, epoch: before.replyIndex.epoch, messageId: row.messageId };
    const preview = host.replyPreview(clientId, scope(before), target);
    assert.equal(preview.state, "available");
    assert.equal(preview.preview, sourceText);
    return { host, snapshot, scope, clientId, workspaceId, agentId, target,
      startQuote: () => start(options.quoteText ?? "Please answer this new question.", { target, expectedConversationRevision: snapshot().revision }),
      wait: runId => host.wait(runId), close: () => host.close() };
  } catch (error) { await host.close(); throw error; }
}

export function openaiWire({ text = "", reasoning, call, error } = {}) {
  const delta = { role: "assistant", ...(text ? { content: text } : {}), ...(reasoning === undefined ? {} : { reasoning_content: reasoning }),
    ...(call ? { tool_calls: [{ index: 0, id: "call_fixture", type: "function", function: { name: call.name, arguments: JSON.stringify(call.input) } }] } : {}) };
  const chunk = (delta, finish_reason, usage) => "data: " + JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "local",
    choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) }) + "\n\n";
  return chunk(delta, null) + (error ? "data: " + JSON.stringify({ error: { message: error, type: "invalid_request_error" } }) + "\n\n"
    : chunk({}, call ? "tool_calls" : "stop", { prompt_tokens: 10, completion_tokens: 4 }) + "data: [DONE]\n\n");
}

export function anthropicWire({ text = "", thinking, opaque, call } = {}) {
  const frames = [{ type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", content: [], model: "claude-local",
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } }];
  let index = 0;
  const block = (content_block, deltas = []) => {
    frames.push({ type: "content_block_start", index, content_block });
    for (const delta of deltas) frames.push({ type: "content_block_delta", index, delta });
    frames.push({ type: "content_block_stop", index }); index++;
  };
  if (thinking !== undefined) block({ type: "thinking", thinking: "", signature: "" },
    [{ type: "thinking_delta", thinking }, { type: "signature_delta", signature: "fixture-signature" }]);
  if (opaque !== undefined) block({ type: "redacted_thinking", data: Buffer.from(opaque).toString("base64") });
  if (text) block({ type: "text", text: "" }, [{ type: "text_delta", text }]);
  if (call) block({ type: "tool_use", id: "toolu_fixture", name: call.name, input: {} },
    [{ type: "input_json_delta", partial_json: JSON.stringify(call.input) }]);
  frames.push({ type: "message_delta", delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: "message_stop" });
  return frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join("");
}

/** Scan a fully writable, disposable fixture HOME, state and TMP. No sandboxed
 * rejected writes are used as proof. The real original message is present at
 * baseline; compare per-file occurrence counts rather than pretending it is absent. */
export function replyOutputInventory(root, marker) {
  const files = new Map(), hits = [], formats = { gzip: 0, zlib: 0, sqlite: 0, wal: 0, encoded: 0 }, require = createRequire(import.meta.url);
  const needle = Buffer.from(marker), hex = needle.toString("hex"), base64 = needle.toString("base64");
  const occurrences = (buffer, token) => {
    let count = 0, at = 0;
    while ((at = buffer.indexOf(token, at)) !== -1) { count++; at += token.length; }
    return count;
  };
  let bytes = 0;
  const inspect = (buffer, depth = 0) => {
    if (depth > 3 || buffer.length > 16 * 1024 * 1024) throw Error("fixture inventory decode bound");
    let count = occurrences(buffer, needle);
    const text = buffer.toString("utf8");
    count += occurrences(buffer, Buffer.from(hex)) + occurrences(buffer, Buffer.from(base64)) + occurrences(buffer, Buffer.from(encodeURIComponent(marker)));
    const escaped = text.replace(/\\u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
    if (escaped !== text) count += Math.max(0, occurrences(Buffer.from(escaped), needle) - occurrences(buffer, needle));
    if (buffer[0] === 0x1f && buffer[1] === 0x8b) {
      formats.gzip++; const decoded = gunzipSync(buffer, { maxOutputLength: 16 * 1024 * 1024 }); return count + inspect(decoded, depth + 1);
    }
    if (buffer[0] === 0x78 && [0x01, 0x5e, 0x9c, 0xda].includes(buffer[1])) {
      try { const decoded = inflateSync(buffer, { maxOutputLength: 16 * 1024 * 1024 }); formats.zlib++; return count + inspect(decoded, depth + 1); }
      catch (error) { if (error.message === "fixture inventory decode bound") throw error; }
    }
    if (buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 3 && buffer[3] === 4) throw Error("uninspected ZIP in fixture");
    for (const match of text.matchAll(/[A-Za-z0-9+/_-]{20,}={0,2}/gu)) {
      const token = match[0].replace(/-/g, "+").replace(/_/g, "/");
      if (token.length > 1024 * 1024 || token.length % 4 === 1) continue;
      const decoded = Buffer.from(token, "base64");
      if (decoded.toString("base64").replace(/=+$/u, "") !== token.replace(/=+$/u, "")) continue;
      formats.encoded++;
      count += occurrences(decoded, needle);
      if (depth < 3 && decoded[0] === 0x1f && decoded[1] === 0x8b) count += inspect(decoded, depth + 1);
    }
    return count;
  };
  const walk = dir => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, item.name), stat = fs.lstatSync(file);
      if (stat.isDirectory()) { walk(file); continue; }
      assert.ok(stat.isFile() && stat.nlink === 1 && !stat.isSymbolicLink(), "all fixture members must be directly inspectable");
      assert.ok(stat.size <= 16 * 1024 * 1024 && (bytes += stat.size) <= 64 * 1024 * 1024 && files.size < 3000, "fixture inventory bound");
      const raw = fs.readFileSync(file), key = relative(root, file);
      files.set(key, { size: stat.size, digest: createHash("sha256").update(raw).digest("hex") });
      let hit = inspect(raw);
      if (raw.subarray(0, 16).toString() === "SQLite format 3\0") {
        formats.sqlite++;
        const { DatabaseSync } = require("node:sqlite"), db = new DatabaseSync(file, { readOnly: true });
        try {
          for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
            const rows = db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '" LIMIT 10001').all();
            assert.ok(rows.length <= 10000, "fixture SQLite read bound");
            for (const row of rows) for (const value of Object.values(row)) if (typeof value === "string" || value instanceof Uint8Array)
              hit += inspect(Buffer.from(value));
          }
        } finally { db.close(); }
      }
      if (key.endsWith("-wal")) formats.wal++;
      if (hit) hits.push({ key, count: hit });
    }
  };
  walk(root);
  return { files, hits, bytes, formats };
}

export function compareReplyOutputInventory(before, after) {
  const added = [...after.files.keys()].filter(key => !before.files.has(key)).length;
  const changed = [...after.files].filter(([key, value]) => before.files.has(key) && before.files.get(key).digest !== value.digest).length;
  const removed = [...before.files.keys()].filter(key => !after.files.has(key)).length;
  const baseline = new Map(before.hits.map(row => [row.key, row.count]));
  const extra = after.hits.reduce((sum, row) => sum + Math.max(0, row.count - (baseline.get(row.key) ?? 0)), 0);
  return { beforeFiles: before.files.size, afterFiles: after.files.size, beforeBytes: before.bytes, afterBytes: after.bytes,
    added, changed, removed, referenceHitsBefore: before.hits.reduce((n, row) => n + row.count, 0),
    referenceHitsAfter: after.hits.reduce((n, row) => n + row.count, 0), extraReferenceHits: extra, decoded: after.formats };
}

/** In the authoritative history, retain exactly the original visible message.
 * A hidden continuation must not replace a different baseline copy and evade
 * the aggregate per-file count test. */
export function assertAuthoritativeReplyHistory(root, inventory, source, marker) {
  let originals = 0;
  for (const key of inventory.files.keys()) {
    if (!/(?:^|\/)conversation-[0-9a-f-]{36}\.json$/u.test(key)) continue;
    const parsed = JSON.parse(fs.readFileSync(join(root, key), "utf8"));
    if (!Array.isArray(parsed.history)) continue;
    for (const row of parsed.history) {
      if (row.role === "assistant" && row.text === source) {
        originals++;
        const { text: _original, ...rest } = row;
        assert.equal(JSON.stringify(rest).includes(marker), false, "the original visible row must not acquire an opaque copy");
      } else assert.equal(JSON.stringify(row).includes(marker), false, "another durable history row must not carry the reference marker");
    }
  }
  assert.equal(originals, 1);
}
