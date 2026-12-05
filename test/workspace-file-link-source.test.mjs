import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkspaceConversationStore } from "../dist/workspace/conversations.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { workspaceFileLinkMessageRef, workspaceSavedFileLinkCandidates } from "../dist/workspace/file-link-source.js";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";

const mac = { skip: process.platform !== "darwin" };
const unavailable = { message: "Workspace file link unavailable" };
const assistant = text => ({ role: "assistant", text, toolUses: [] });
const parse = text => {
  const history = [assistant(text)];
  return workspaceSavedFileLinkCandidates(history, workspaceFileLinkMessageRef(history, 0));
};

test("only the exact saved assistant text contributes bounded offsets", () => {
  const body = "檢查 notes/方案.md:42，接著 (/Users/synthetic/docs.txt:7)。\r\n`notes/Project X.md:8`";
  const history = [{ role: "user", content: "/Users/synthetic/canary.md:1" }, assistant(body)];
  const source = workspaceFileLinkMessageRef(history, 1);
  assert.deepEqual(workspaceSavedFileLinkCandidates(history, source).map(row => [row.path, row.line, body.slice(row.start, row.end)]),
    [["notes/方案.md", 42, "notes/方案.md:42"], ["/Users/synthetic/docs.txt", 7, "/Users/synthetic/docs.txt:7"], ["notes/Project X.md", 8, "notes/Project X.md:8"]]);
  assert.equal(workspaceFileLinkMessageRef(history, 0), undefined);
  assert.equal(workspaceFileLinkMessageRef([{ ...assistant(body), toolUses: [{}] }], 0), undefined);
  assert.deepEqual(workspaceSavedFileLinkCandidates([history[0], assistant("updated " + body)], source), []);
  assert.deepEqual(workspaceSavedFileLinkCandidates(history, { ...source, path: "/Users/synthetic/canary.md" }), []);
  assert.equal(parse(Array.from({ length: 30 }, (_, index) => `notes/item-${index}.md:1`).join(" ")).length, 24);
  assert.equal(parse(" ".repeat(65_536) + "notes/long.md:1").length, 0);
});

test("fences, HTML, links, ambiguous Markdown and nonliteral path syntax supply no file path", () => {
  const safe = "docs/plain.md:3";
  assert.deepEqual(parse(["````ts", "/synthetic/code.md:4", "```", "/synthetic/still-code.md:5", "````", safe].join("\n")).map(row => row.path), ["docs/plain.md"]);
  assert.deepEqual(parse(["~~~", "/synthetic/code.md:4", "~~~", safe].join("\n")).map(row => row.path), ["docs/plain.md"]);
  assert.deepEqual(parse(["    /synthetic/indented.md:2", safe].join("\n")).map(row => row.path), ["docs/plain.md"]);
  for (const text of ["<div>\n/synthetic/html.md:3\n</div>", "[label](\n/synthetic/link.md:3\n)",
    "[label][a]\n[a]: /synthetic/definition.md:3", "`multiline\n/synthetic/code.md:3\n`", "- ~~~\n /synthetic/nested.md:1",
    "/home/../other.md:3", "~/notes.md:1", "https://example.invalid/note.md:4", "file:///notes/doc.md:3", "C:/notes.md:9",
    "`a/%2Fsecret.md:3`", "`a/./doc.md:3`", "a//doc.md:3", "`a/‮doc.md:3`", "a/doc.md:0", "a/doc.md:1000001"])
    assert.deepEqual(parse(text), [], text);
});

function hostFixture(t) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "hara-file-link-authority-")));
  const root = join(directory, "runtime"), folder = join(directory, "approved"), project = join(folder, "notes");
  for (const path of [root, folder, project]) mkdirSync(path, { mode: 0o700 });
  const leaf = join(project, "example.md");
  writeFileSync(leaf, "synthetic preview text");
  const host = new LocalWorkspaceHost(root, { mode: "workspace", hostHome: directory, discoveryHome: directory, credentialVault: new MemoryCredentialVault() });
  t.after(async () => { await host.close(); rmSync(directory, { recursive: true, force: true }); });
  const workspace = host.createWorkspace("Fixture", host.list().revision);
  const clientId = "view-a", { workspaceId, resourceGeneration: generation } = workspace;
  host.select(clientId, workspaceId, host.list().revision);
  host.createAgentBatch(clientId, workspaceId, { runId: randomUUID(), rows: [{ draftKey: "reader", username: "reader",
    profile: { displayName: "Reader" }, instructions: "Synthetic", runtimeId: "pi", permissionTier: "controlled" }] }, workspace.agentRevision);
  const context = host.context(workspaceId);
  const agent = context.resources.agents.list().agents.find(row => row.kind === "colleague");
  host.selectAgent(clientId, workspaceId, agent.agentId);
  const registration = host.folderGrants(clientId, workspaceId, agent.agentId, agent.agentEpoch,
    { kind: "register", path: folder, expectedRevision: 1 });
  const store = new WorkspaceConversationStore(context.storage, agent.agentId);
  const view = { clientId, workspaceId, generation, viewEpoch: 2, agentId: agent.agentId, sessionId: store.sessionId };
  const save = text => {
    const previous = store.read();
    store.saveIfChanged(previous.revision, { ...previous, history: [assistant(text)] });
    return host.fileLinkMessageRef(view, 0);
  };
  const witness = grant => {
    const leafInfo = lstatSync(leaf, { bigint: true });
    return { actualPath: leaf, volumeId: grant.volumeId, rootDevice: grant.rootDevice, rootInode: grant.rootInode,
      leafDevice: String(leafInfo.dev), leafInode: String(leafInfo.ino), size: Number(leafInfo.size),
      modifiedNs: String(leafInfo.mtimeNs), changedNs: String(leafInfo.ctimeNs), directoryChainSha256: "a".repeat(64) };
  };
  return { host, view, agent, root, directory, folder, project, leaf, save, witness, registration };
}

test("Host prepares from saved history and requires a matching native observation before issuing", mac, t => {
  const { host, view, leaf, root, directory, folder, save, witness } = hostFixture(t);
  const exactSource = save(`${leaf}:42`);
  const ready = host.prepareFileLink(view, exactSource, 0);
  assert.equal(ready.line, 42);
  assert.deepEqual(ready.components, ["notes", "example.md"]);
  assert.equal(ready.root, folder);
  assert.equal(ready.rootLabel, "approved");
  const observed = witness(ready);
  assert.throws(() => host.prepareFileLink(view, exactSource, 1), unavailable);
  assert.throws(() => host.registerFileLink(view, exactSource, 0, ready, { ...observed, actualPath: join(root, "home", "diagnostic.md") }), unavailable);
  assert.throws(() => host.registerFileLink(view, exactSource, 0, ready, { ...observed, volumeId: randomUUID() }), unavailable);
  const ticket = host.issueFileLink(view, host.registerFileLink(view, exactSource, 0, ready, observed));
  assert.deepEqual(host.openFileLink(view, ticket).expected, observed);
  host.confirmFileLink(view, ticket, observed);
  assert.throws(() => host.confirmFileLink(view, ticket, observed), unavailable);
  for (const path of ["notes/example.md", join(directory, "APPROVED", "notes", "example.md"), join(folder, ".sSh", "private"),
    join(folder, "AuTH.json"), join(root, "home", "logs", "diagnostics.json"), join(directory, "ungranted.md")]) {
    const ref = save(`${path}:1`);
    assert.throws(() => host.prepareFileLink(view, ref, 0), unavailable);
  }
});

test("a changed saved message or engine alias invalidates a link at the next authority check", mac, t => {
  const { host, view, directory, project, leaf, save, witness } = hostFixture(t);
  const source = save(`${leaf}:4`), initial = host.prepareFileLink(view, source, 0), observed = witness(initial);
  const oldLink = host.registerFileLink(view, source, 0, initial, observed);
  save(`${leaf}:5`);
  assert.throws(() => host.issueFileLink(view, oldLink), unavailable);

  const restored = save(`${leaf}:4`);
  const ticket = host.issueFileLink(view, host.registerFileLink(view, restored, 0, initial, observed));
  host.openFileLink(view, ticket);
  symlinkSync(project, join(directory, ".claude"), "dir");
  assert.throws(() => host.confirmFileLink(view, ticket, observed), unavailable);
});

test("revocation and selection changes retire issued receipts and stale native observations", mac, t => {
  const { host, view, agent, folder, leaf, save, witness, registration } = hostFixture(t);
  const source = save(`${leaf}:4`), initial = host.prepareFileLink(view, source, 0), observed = witness(initial);
  const add = () => host.registerFileLink(view, source, 0, initial, observed);
  const before = host.issueFileLink(view, add());
  host.folderGrants(view.clientId, view.workspaceId, agent.agentId, agent.agentEpoch,
    { kind: "remove", grantId: initial.grantId, expectedRevision: registration.revision });
  assert.throws(() => host.openFileLink(view, before), unavailable);
  host.folderGrants(view.clientId, view.workspaceId, agent.agentId, agent.agentEpoch,
    { kind: "register", path: folder, expectedRevision: registration.revision + 1 });
  assert.throws(add, unavailable);
  const fresh = host.prepareFileLink(view, source, 0);
  const link = host.registerFileLink(view, source, 0, fresh, witness(fresh));
  host.selectAgent(view.clientId, view.workspaceId, agent.agentId);
  assert.throws(() => host.issueFileLink(view, link), unavailable);
  assert.throws(() => host.issueFileLink({ ...view, viewEpoch: 3 }, link), unavailable);
});

test("an overlapping grant or alternate Unicode spelling does not pick a different authority", mac, t => {
  const { host, view, agent, directory, folder, project, leaf, save, registration } = hostFixture(t);
  const grant = change => host.folderGrants(view.clientId, view.workspaceId, view.agentId, agent.agentEpoch, change);
  grant({ kind: "remove", grantId: registration.grants[0].id, expectedRevision: 2 });
  grant({ kind: "register", path: project, expectedRevision: 3 });
  const source = save(`${leaf}:4`);
  assert.equal(host.prepareFileLink(view, source, 0).root, project);
  grant({ kind: "register", path: folder, expectedRevision: 4 });
  assert.throws(() => host.prepareFileLink(view, source, 0), unavailable);

  const unicode = join(directory, "Café");
  mkdirSync(unicode, { mode: 0o700 });
  writeFileSync(join(unicode, "memo.md"), "synthetic note");
  const actual = realpathSync.native(unicode);
  grant({ kind: "register", path: actual, expectedRevision: 5 });
  const literal = join(actual, "memo.md");
  assert.equal(host.prepareFileLink(view, save(`${literal}:4`), 0).root, actual);
  const alternate = literal === literal.normalize("NFD") ? literal.normalize("NFC") : literal.normalize("NFD");
  assert.notEqual(alternate, literal);
  assert.throws(() => host.prepareFileLink(view, save(`${alternate}:4`), 0), unavailable);
});

test("preview A private adapter uses saved source and grant policy; change or revoke closes it", mac, t => {
  const { host, view, agent, leaf, folder, save, witness, registration } = hostFixture(t);
  const message = save(`${leaf}:4`);
  const grant = host.prepareFileLink(view, message, 0), observed = witness(grant);
  const scope = { ...view, nativeBindingId: "synthetic-native", instanceId: "synthetic-instance",
    agentEpoch: grant.agentEpoch, grantId: grant.grantId, grantRevision: grant.grantRevision, messageDigest: message.digest };
  const source = { kind: "saved-message", ...message, start: 0 };
  const target = { root: grant.root, components: grant.components, witness: observed, format: "md", exactNativeNames: true };
  const ref = host.registerFilePreviewReference(scope, source, target);
  assert.equal(ref.format, "md"); assert.equal(ref.name, "example.md"); assert.equal(Object.hasOwn(ref, "path"), false);
  assert.deepEqual(host.fileLinkMessageRef(view, 0), message);
  const { previewId, ticketId } = host.filePreviewTickets.issue(ref.referenceId, scope);
  host.filePreviewTickets.open(previewId, ticketId, scope, observed, true);
  host.filePreviewTickets.confirm(previewId, ticketId, scope, observed, true);
  assert.equal(host.filePreviewTickets.check(previewId, scope, observed, true), true);
  const protectedPath = join(folder, "credentials", "sample.md");
  const deniedSource = save(`${protectedPath}:1`);
  const before = process.env.HARA_ALLOW_SENSITIVE_FILES;
  try {
    process.env.HARA_ALLOW_SENSITIVE_FILES = "1";
    assert.throws(() => host.registerFilePreviewReference({ ...scope, messageDigest: deniedSource.digest },
      { kind: "saved-message", ...deniedSource, start: 0 },
      { ...target, components: ["credentials", "sample.md"], witness: { ...observed, actualPath: protectedPath } }));
  } finally {
    if (before === undefined) delete process.env.HARA_ALLOW_SENSITIVE_FILES; else process.env.HARA_ALLOW_SENSITIVE_FILES = before;
  }
  assert.throws(() => host.filePreviewTickets.check(previewId, scope, observed, true));
  const restored = save(`${leaf}:4`);
  const ref2 = host.registerFilePreviewReference({ ...scope, messageDigest: restored.digest }, { kind: "saved-message", ...restored, start: 0 }, target);
  host.folderGrants(view.clientId, view.workspaceId, agent.agentId, agent.agentEpoch,
    { kind: "remove", grantId: grant.grantId, expectedRevision: registration.revision });
  assert.throws(() => host.filePreviewTickets.issue(ref2.referenceId, scope));
});
