import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";
import { WorkspaceFileLinkTickets } from "../dist/workspace/file-link-tickets.js";

const scope = Object.freeze({ clientId: "socket-1", workspaceId: "workspace-1", generation: "generation-1", viewEpoch: 7,
  agentId: "agent-1", sessionId: "session-1", messageDigest: "a".repeat(64), grantId: "grant-1", grantRevision: 3, attemptId: "attempt-1" });
const root = resolve("synthetic-granted-root");
const target = Object.freeze({ root, components: Object.freeze(["docs", "note.md"]), line: 41,
  expected: Object.freeze({ actualPath: join(root, "docs", "note.md"), volumeId: "87654321-0000-0000-0000-000000000001",
    rootDevice: "42", rootInode: "123", leafDevice: "42", leafInode: "456", directoryChainSha256: "b".repeat(64),
    size: 101, modifiedNs: "1741012345123456789", changedNs: "1741012345123456789" }) });
const unavailable = { message: "Workspace file link unavailable" };

test("each link, open, and read confirmation is single use and checks original authority", () => {
  const tickets = new WorkspaceFileLinkTickets();
  const checks = [];
  const link = tickets.register(scope, target, (phase, registeredScope, actualPath) => {
    checks.push([phase, registeredScope, actualPath]);
    return true;
  });
  const ticket = tickets.issue(link, scope);
  assert.throws(() => tickets.issue(link, scope), unavailable);
  assert.throws(() => tickets.confirm(ticket, scope, target.expected), unavailable);
  assert.deepEqual(tickets.open(ticket, scope), target);
  assert.throws(() => tickets.open(ticket, scope), unavailable);
  tickets.confirm(ticket, scope, Object.fromEntries(Object.entries(target.expected).reverse()));
  assert.throws(() => tickets.confirm(ticket, scope, target.expected), unavailable);
  assert.deepEqual(checks, ["issue", "open", "return"].map(phase => [phase, scope, target.expected.actualPath]));
});

test("wrong client, generation, view, colleague, workspace or conversation cannot spend a reference", () => {
  const tickets = new WorkspaceFileLinkTickets();
  const checks = [];
  const link = tickets.register(scope, target, phase => { checks.push(phase); return true; });
  const changed = Object.entries({ clientId: "socket-2", workspaceId: "workspace-2", generation: "generation-2",
    viewEpoch: 8, agentId: "agent-2", sessionId: "session-2" }).map(([key, value]) => ({ ...scope, [key]: value }));
  for (const other of changed) assert.throws(() => tickets.issue(link, other), unavailable);
  assert.throws(() => tickets.issue("missing", scope), unavailable);
  assert.deepEqual(checks, []);
  const ticket = tickets.issue(link, scope);
  for (const other of changed) assert.throws(() => tickets.open(ticket, other), unavailable);
  tickets.open(ticket, scope);
  for (const other of changed) assert.throws(() => tickets.confirm(ticket, other, target.expected), unavailable);
  tickets.confirm(ticket, scope, target.expected);
  assert.deepEqual(checks, ["issue", "open", "return"]);
});

test("the actual descriptor path and every identity field must match before exposing a read", () => {
  const tickets = new WorkspaceFileLinkTickets();
  for (const [key, value] of Object.entries({ actualPath: join(root, "private", "note.md"),
    volumeId: "87654321-0000-0000-0000-000000000002", rootDevice: "99", rootInode: "124", leafDevice: "99", leafInode: "457",
    directoryChainSha256: "c".repeat(64), size: 102, modifiedNs: "1741012345123456790", changedNs: "1741012345123456790",
    unexpected: true })) {
    let returned = false;
    const link = tickets.register(scope, target, phase => { returned ||= phase === "return"; return true; });
    const ticket = tickets.issue(link, scope);
    tickets.open(ticket, scope);
    assert.throws(() => tickets.confirm(ticket, scope, { ...target.expected, [key]: value }), unavailable, key);
    assert.throws(() => tickets.confirm(ticket, scope, target.expected), unavailable);
    assert.equal(returned, false);
  }
});

test("metadata admission rejects a traversal, root alias, malformed volume and cross-device file", () => {
  const tickets = new WorkspaceFileLinkTickets();
  const alias = `${root}${process.platform === "win32" ? "\\.\\" : "/./"}`;
  const invalidTargets = [
    { ...target, root: alias }, { ...target, components: ["..", "note.md"] }, { ...target, components: ["folder\\note.md"] },
    { ...target, expected: { ...target.expected, volumeId: "-".repeat(36) } },
    { ...target, expected: { ...target.expected, leafDevice: "43" } },
    { ...target, expected: { ...target.expected, size: 1024 * 1024 + 1 } },
  ];
  for (const invalid of invalidTargets) assert.throws(() => tickets.register(scope, invalid, () => true), unavailable);
});

test("revocation during any authority check prevents the reference from advancing", () => {
  for (const revokedAt of ["issue", "open", "return"]) {
    const tickets = new WorkspaceFileLinkTickets();
    const link = tickets.register(scope, target, (phase, registeredScope) => {
      if (phase === revokedAt) tickets.invalidate(candidate => candidate.grantId === registeredScope.grantId);
      return true;
    });
    const open = () => {
      const ticket = tickets.issue(link, scope);
      tickets.open(ticket, scope);
      tickets.confirm(ticket, scope, target.expected);
    };
    assert.throws(open, unavailable);
    assert.throws(open, unavailable);
  }
});

test("the Host must synchronously and explicitly approve every stage", () => {
  for (const check of [() => undefined, async () => true, () => { throw new Error("private example"); }]) {
    const tickets = new WorkspaceFileLinkTickets();
    const link = tickets.register(scope, target, check);
    assert.throws(() => tickets.issue(link, scope), unavailable);
    assert.throws(() => tickets.issue(link, scope), unavailable);
  }
});

test("reference caps, expiration and clearing are enforced without leaving live tickets", () => {
  let now = 0;
  const tickets = new WorkspaceFileLinkTickets(() => now);
  const links = Array.from({ length: 96 }, () => tickets.register(scope, target, () => true));
  assert.throws(() => tickets.register(scope, target, () => true), unavailable);
  const ticket = tickets.issue(links[0], scope);
  assert.throws(() => tickets.register(scope, target, () => true), unavailable);
  tickets.open(ticket, scope);
  now = 30_000;
  assert.throws(() => tickets.confirm(ticket, scope, target.expected), unavailable);
  assert.ok(tickets.register(scope, target, () => true));
  now = 5 * 60_000;
  assert.throws(() => tickets.issue(links[1], scope), unavailable);
  const other = tickets.register({ ...scope, clientId: "socket-2" }, target, () => true);
  tickets.invalidate();
  assert.throws(() => tickets.issue(other, { ...scope, clientId: "socket-2" }), unavailable);
});

test("metadata references share the cap and time budget with the eventual open ticket", () => {
  let now = 0;
  const tickets = new WorkspaceFileLinkTickets(() => now);
  const source = { historyIndex: 1, digest: scope.messageDigest };
  const spans = Array.from({ length: 97 }, (_, index) => ({ start: index * 3, end: index * 3 + 2 }));
  const offered = tickets.referencesFor(scope, source, spans);
  assert.equal(offered.length, 96);
  assert.throws(() => tickets.register(scope, target, () => true), unavailable);
  const [{ referenceId }] = offered;
  const foreign = { ...scope, clientId: "another-socket" };
  assert.throws(() => tickets.scopeFor(foreign.clientId, referenceId), unavailable);
  assert.throws(() => tickets.takePrepared(referenceId, scope), unavailable);
  now = 5 * 60_000 - 5;
  const basis = { grantId: "fixture-grant", grantRevision: 2, agentEpoch: 1 };
  tickets.prepare(referenceId, scope, () => basis);
  assert.throws(() => tickets.prepare(referenceId, scope, () => basis), unavailable);
  const prepared = tickets.takePrepared(referenceId, scope);
  const link = tickets.register(scope, target, () => true, prepared.until);
  const ticket = tickets.issue(link, scope);
  tickets.open(ticket, scope);
  now += 5;
  assert.throws(() => tickets.confirm(ticket, scope, target.expected), unavailable);
  assert.throws(() => tickets.scopeFor(scope.clientId, offered[1].referenceId), unavailable);
});
