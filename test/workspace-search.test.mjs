import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { localWorkspaceFileTools } from "../dist/workspace/local-tools.js";
import { captureWorkspaceProjectIdentity } from "../dist/workspace/run-binding.js";
import { WorkspaceConversationStore } from "../dist/workspace/conversations.js";
import { WorkspaceSearchPool, parseWorkspaceSearch } from "../dist/workspace/workspace-search.js";
import { WorkspaceSearchSession } from "../dist/workspace/workspace-search-session.js";
import { withWorkspaceSearchScanner, workspaceSearchExecutable } from "../dist/workspace/workspace-search-scanner.js";
import { workspaceTaskProjection } from "../dist/workspace/model-context.js";
import { tools } from "./helpers/workspace-user-interaction.mjs";

const mac = { skip: process.platform !== "darwin" };
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const project = root => ({ project: captureWorkspaceProjectIdentity(root), managedRoot: false, sharedLegacyRoot: false, assertCurrent() {} });
const resultPair = (id, content) => [
  { role: "assistant", text: "", toolUses: [{ id, name: "workspace_search", input: {} }] },
  { role: "tool", results: [{ id, name: "workspace_search", content }] },
];
const rootFor = t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-workspace-search-test-")));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  return root;
};
function compileWorker(source, binary) {
  execFileSync("/usr/bin/clang", ["-Wall", "-Wextra", "-Werror", "-O2", source, "-o", binary]);
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", binary]);
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", binary]);
  const bytes = fs.readFileSync(binary);
  return { data: bytes.toString("base64"), sha256: sha(bytes) };
}
let scannerBytes;
function realWorker(t) {
  return scannerBytes ??= compileWorker(fileURLToPath(new URL("../native/workspace-search/main.c", import.meta.url)), join(rootFor(t), "scanner"));
}
const realPool = t => new WorkspaceSearchPool(workspaceSearchExecutable(realWorker(t)));

test("closed search contract rejects path escapes, alternate roots, control fields and oversized UTF-8", () => {
  assert.deepEqual(parseWorkspaceSearch({ mode: "text", query: " x ", glob: "**/*.md", under: "one/two" }),
    { mode: "text", query: " x ", glob: "**/*.md", under: "one/two" });
  for (const under of ["/root", "../file", "dir/../file", "dir//file", "dir\\file", "\uFF0E\uFF0E/safe", "drive:outside", "dir/\n", "dir/\u202e", "a".repeat(513)])
    assert.equal(parseWorkspaceSearch({ mode: "files", glob: "*", under }), null);
  for (const input of [
    { mode: "files", glob: "*", grantId: randomUUID() }, { mode: "files", glob: "**", root: "legacy" },
    { mode: "text", query: "first\nsecond" }, { mode: "text", query: "好".repeat(86) },
    { mode: "files", glob: "好".repeat(86) }, { mode: "files", glob: undefined }, { mode: "text", query: " " },
  ]) assert.equal(parseWorkspaceSearch(input), null);
});

test("both real scanner modes return only files accepted by workspace_read under the same root and fence", mac, async t => {
  const root = rootFor(t), outside = rootFor(t);
  const pool = realPool(t);
  const authority = { ...project(root), apiKey: "synthetic-current-authorization-value" };
  const expected = [];
  for (let seed = 1; seed <= 24; seed++) {
    const path = `dir-${seed % 5}/leaf-${seed}.md`;
    fs.mkdirSync(dirname(join(root, path)), { recursive: true });
    fs.writeFileSync(join(root, path), `line one\nneedle ${seed} ${"字".repeat(120)}\n`);
    expected.push(path);
  }
  for (const [path, bytes] of Object.entries({
    "secrets/plain.md": "needle", "NoDe_MoDuLeS/plain.md": "needle", ".hidden/plain.md": "needle",
    "conversation-diagnostics/attempt.md": "needle", "private/auth.json": "needle", "tail./safe.md": "needle",
    "gh.md": "needle github_pat_" + "A".repeat(42),
    "escaped.md": '{"api_key":"synthetic-current-authorization-\\u0076alue","api_key":"dummy"}\nneedle',
    "key.pem": "needle", "too-big.md": "needle".padEnd(128 * 1024 + 1, "x"), "binary.md": Buffer.from([65, 0, 66]),
    "non-utf8.md": Buffer.from([0xff, 0x41, 0xfe]),
  })) {
    fs.mkdirSync(dirname(join(root, path)), { recursive: true });
    fs.writeFileSync(join(root, path), bytes);
  }
  fs.writeFileSync(join(outside, "foreign.md"), "needle");
  fs.linkSync(join(outside, "foreign.md"), join(root, "hard.md"));
  fs.symlinkSync(join(outside, "foreign.md"), join(root, "nested-link.md"));
  fs.symlinkSync(outside, join(root, "linked"));
  execFileSync("/usr/bin/mkfifo", [join(root, "fifo.md")]);
  for (const request of [{ mode: "files", glob: "**/*" }, { mode: "text", query: "needle" }]) {
    const result = await pool.search(request, authority, new AbortController().signal);
    assert.deepEqual(result.results.map(item => item.path).sort(), expected.sort());
    assert.equal(result.status, "limited");
    assert.equal(result.limit, "file_bytes");
    for (const strict of [false, true]) {
      const read = localWorkspaceFileTools(root, authority.assertCurrent, undefined, undefined, strict).find(tool => tool.name === "workspace_read");
      for (const row of result.results) {
        const saved = JSON.parse(await read.run({ path: row.path }, {}));
        assert.equal(saved.exists, true);
        if (request.mode === "text") {
          assert.equal(row.line, 2);
          assert(saved.text.split("\n")[1].startsWith(row.snippet));
          assert(Buffer.byteLength(row.snippet) <= 256);
          assert(!row.snippet.includes("\uFFFD"));
        } else assert.deepEqual(Object.keys(row), ["path"]);
      }
    }
  }
  for (const under of ["NoDe_MoDuLeS", "secrets", ".hidden", "tail.", "linked"]) {
    const result = await pool.search({ mode: "files", glob: "*", under }, authority, new AbortController().signal);
    assert.deepEqual(result, { status: under === "linked" ? "unavailable" : "invalid_input", results: [] });
  }
  const under = await pool.search({ mode: "files", glob: "leaf-?.md", under: "dir-1" }, authority, new AbortController().signal);
  assert.deepEqual(under.results.map(row => row.path).sort(), ["dir-1/leaf-1.md", "dir-1/leaf-6.md"]);
});

test("scanner rejects a same-name inode replacement and stops when a held ancestor moves", mac, async t => {
  const root = rootFor(t);
  fs.mkdirSync(join(root, "dir"));
  fs.writeFileSync(join(root, "dir", "leaf"), "original");
  await withWorkspaceSearchScanner(workspaceSearchExecutable(realWorker(t)), project(root).project, AbortSignal.timeout(2000), () => {}, async send => {
    assert.equal(await send("D 0 646972"), "ok");
    assert.match(await send("L 1 8", 8192), /f6c656166/);
    fs.renameSync(join(root, "dir", "leaf"), join(root, "dir", "prior"));
    fs.writeFileSync(join(root, "dir", "leaf"), "replacement");
    assert.equal(await send("R 1 6c656166"), "skip");
    fs.renameSync(join(root, "dir"), join(root, "renamed"));
    await assert.rejects(send("L 1 8"), /scanner unavailable/);
  });
});

test("scanner seatbelt denies a synthetic outside read, write and loopback bind, and Host bounds its pipe", mac, async t => {
  const root = rootFor(t), outside = rootFor(t), source = join(outside, "probe.c");
  const foreign = join(outside, "sibling.txt");
  fs.writeFileSync(foreign, "synthetic");
  fs.writeFileSync(source, `
#include <arpa/inet.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <unistd.h>
int main(void) {
  struct sockaddr_in addr = { .sin_len = sizeof(addr), .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (open(${JSON.stringify(foreign)}, O_RDONLY) >= 0 || open("written", O_CREAT | O_WRONLY, 0600) >= 0
      || (fd >= 0 && bind(fd, (const struct sockaddr *)&addr, sizeof(addr)) == 0)
      || getenv("HOME") != NULL) return 1;
  char line[100];
  if (!fgets(line, sizeof(line), stdin)) return 1;
  puts("denied"); fflush(stdout);
  if (!fgets(line, sizeof(line), stdin)) return 1;
  puts("extra_long_bounded_pipe_output"); fflush(stdout);
  return 0;
}`);
  const worker = workspaceSearchExecutable(compileWorker(source, join(outside, "probe")));
  await withWorkspaceSearchScanner(worker, project(root).project, AbortSignal.timeout(2000), () => {}, async send => {
    assert.equal(await send("L 0 1"), "denied");
    await assert.rejects(send("L 0 1", 8), /scanner unavailable/);
  });
  assert.equal(fs.existsSync(join(root, "written")), false);
});

test("slow descriptor I/O has a two-second wall deadline and stop rejects late results", mac, async t => {
  const root = rootFor(t), fixture = rootFor(t), source = join(fixture, "slow.c");
  fs.writeFileSync(source, `
#include <stdio.h>
#include <unistd.h>
int main(void) {
  char line[100];
  if (!fgets(line, sizeof(line), stdin)) return 1;
  sleep(3);
  puts("L -");
  return 0;
}`);
  const pool = new WorkspaceSearchPool(workspaceSearchExecutable(compileWorker(source, join(fixture, "slow"))));
  const args = { mode: "files", glob: "*" };
  const before = performance.now();
  const timed = await pool.search(args, project(root), new AbortController().signal);
  assert.deepEqual(timed, { status: "timeout", results: [] });
  t.diagnostic(`Wall deadline elapsed ${Math.round(performance.now() - before)} ms`);
  assert.deepEqual(await pool.search(args, project(root), AbortSignal.timeout(75)), { status: "cancelled", results: [] });
});

test("late or revoked search results never enter a provider's next input, even after reselecting", mac, async t => {
  const root = rootFor(t), pool = realPool(t);
  fs.writeFileSync(join(root, "memory.txt"), "MATCH_CONTENT_726bc");
  let live = true;
  const authority = { ...project(root), assertCurrent() { if (!live) throw new Error("view revoked"); } };
  const search = new WorkspaceSearchSession(pool, authority);
  const raw = tools(["workspace_search", { mode: "text", query: "MATCH_" }]);
  const turn = search.mask({ ...raw, continuation: { type: "chat_reasoning", text: "OPAQUE_CANARY" } });
  const use = turn.toolUses[0];
  assert.deepEqual(use.input, {});
  assert.equal(turn.continuation, undefined);
  const receipt = await search.tool.run(search.takeInput(use), { toolCallId: use.id });
  const history = [{ role: "user", content: "Find a result." }, ...resultPair(use.id, receipt)];
  assert.equal(receipt, '{"status":"complete","count":1}');
  const sent = JSON.stringify(search.project(history));
  assert.equal(sent.match(/MATCH_CONTENT_726bc/g)?.length, 1);
  assert.match(sent, /OPAQUE_CANARY/);
  live = false;
  assert.throws(() => search.checkProviderSend(), /unavailable/);
  live = true;
  assert.deepEqual(JSON.parse(search.project(history).at(-1).results[0].content), { status: "unavailable", results: [] });
  assert.doesNotMatch(JSON.stringify(search.project(history)), /MATCH_|OPAQUE_CANARY|memory\.txt/);
  assert.doesNotMatch(JSON.stringify(history), /MATCH_|OPAQUE_CANARY|memory\.txt/);
});

test("compaction and receipt projection see only placeholders even for oversized or malformed search results", () => {
  const history = [{ role: "user", content: "question" },
    ...resultPair(randomUUID(), "SEARCH_ONLY_ORIGINAL".repeat(2_000)),
    { role: "user", content: "other question".repeat(300) }, { role: "assistant", text: "other answer", toolUses: [] }];
  let retained = 0;
  const options = { usedTokens: 100, maxTokens: 100, retain: () => { retained++; return "receipt"; } };
  const view = workspaceTaskProjection(history, 0, options);
  const uncompressed = workspaceTaskProjection(history, 0, { ...options, usedTokens: 0 });
  assert.equal(view.stats.compacted, true);
  assert.equal(retained, 0);
  assert.doesNotMatch(JSON.stringify([view, uncompressed]), /SEARCH_ONLY_ORIGINAL/);
});

for (const revokeView of [false, true]) test(revokeView
  ? "a Host view change after search and before provider assembly removes the in-memory result"
  : "governed Pi sends one scoped result to the model and retains only safe data in Host state", mac, async t => {
  const root = rootFor(t), traces = [], requests = [];
  const markers = ["search_leaf_7d64.md", "QUERY_79eb", "SEARCH_CONTENT_132e", "OPAQUE_SEARCH_72ac"];
  let afterSearch;
  const host = new LocalWorkspaceHost(root, { mode: "workspace", hostHome: root, discoveryHome: root,
    credentialVault: new MemoryCredentialVault(), workspaceSearchWorker: realWorker(t), onLiveTrace: (_client, frame) => traces.push(frame) > 0,
    onChange: () => afterSearch?.(),
    providerFactory(_connection, binding) { return { id: "openai", model: binding.model, async turn(args) {
      requests.push({ tools: args.tools, history: structuredClone(args.history) });
      return requests.length === 1 ? {
        ...tools(["workspace_search", { mode: "text", query: markers[1] }]),
        continuation: { type: "chat_reasoning", text: markers[3] },
      } : { text: "One matching file.", toolUses: [], stop: "end" };
    } }; },
  });
  t.after(() => host.close());
  const { workspaceId, selectedAgentId, resourceGeneration } = host.createWorkspace("Search fixture", host.list().revision);
  const context = host.context(workspaceId), agent = context.resources.agents.get(selectedAgentId);
  context.resources.agents.setPermissionTier(selectedAgentId, "controlled", agent.configRevision, agent.agentEpoch);
  fs.writeFileSync(join(context.project, markers[0]), `${markers[1]} ${markers[2]}\n`);
  await host.configureConnection(workspaceId, { label: "Synthetic", provider: "openai", baseURL: "http://127.0.0.1:1/v1",
    apiKey: "unused-local-fixture-credential", defaultModel: "synthetic" }, 0);
  host.select("client", workspaceId, host.list().revision);
  host.setLiveTraceCapability("client", true);
  const store = new WorkspaceConversationStore(context.storage, selectedAgentId);
  let changed = false;
  if (revokeView) afterSearch = () => {
    if (changed || !store.read().history.some(row => row.role === "tool" && row.results.some(result => result.name === "workspace_search"))) return;
    changed = true;
    host.selectAgent("client", workspaceId, selectedAgentId); // Same actor, new view generation.
  };
  const started = await host.start("client", workspaceId, selectedAgentId, "Search the working folder for the example.",
    randomUUID(), false, undefined, undefined, { source: "ui", channel: "rpc", clientId: "client" });
  await host.wait(started.runId);
  assert.equal(requests.length, 2);
  assert(requests[0].tools.some(tool => tool.name === "workspace_search"));
  const results = requests[1].history.flatMap(row => row.role === "tool" ? row.results : []).filter(row => row.name === "workspace_search");
  assert.equal(results.length, 1);
  if (revokeView) {
    assert.equal(changed, true);
    assert.deepEqual(JSON.parse(results[0].content), { status: "unavailable", results: [] });
    for (const fragment of markers) assert(!JSON.stringify(requests[1].history).includes(fragment));
  } else assert.deepEqual(JSON.parse(results[0].content), { status: "complete", results: [{ path: markers[0], line: 1, snippet: `${markers[1]} ${markers[2]}` }] });
  const durable = store.read();
  const diagnostics = await host.conversationDiagnostic("client", { workspaceId, resourceGeneration, agentId: selectedAgentId,
    sessionId: durable.sessionId, runId: started.runId, attemptId: durable.attempt.attemptId, channelId: null });
  assert(diagnostics, "P0 read/export opens the verified record");
  const ownCall = durable.history.flatMap(row => row.role === "assistant" ? row.toolUses : []).find(call => call.name === "workspace_search");
  assert.deepEqual(ownCall.input, {});
  const files = fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile() && /\.(?:json|jsonl)$/.test(file.name)).map(file => join(file.parentPath, file.name));
  for (const fragment of markers) {
    assert(!JSON.stringify([durable, traces, diagnostics.record]).includes(fragment));
    assert(!fs.readFileSync(diagnostics.receipt.path, "utf8").includes(fragment));
    for (const file of files) assert(!fs.readFileSync(file, "utf8").includes(fragment));
  }
  assert(files.some(file => /(?:\/|^)attempt-.*\.json$/.test(file)), "P0 export source was written");
  assert.equal(files.some(file => /(?:\/|^)receipt-.*\.json$/.test(file)), false);
});
