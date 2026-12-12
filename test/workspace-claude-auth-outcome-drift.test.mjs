import assert from "node:assert/strict";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import test from "node:test";
import { LocalWorkspaceCatalog } from "../dist/workspace/local-catalog.js";
import { WorkspaceClaudeOutcomeStore } from "../dist/workspace/claude-outcome-store.js";
import { WorkspaceResourceStorage } from "../dist/workspace/resource-context.js";
import { WorkspaceRuntimeInstaller } from "../dist/workspace/runtime-install.js";
import { until } from "./helpers/claude-cli-mcp.mjs";
import { CAPABILITY, darwin, files, fixture, readProbe, settled, sleep } from "./helpers/workspace-claude-auth-outcome.mjs";

for (const drift of ["login", "reconfirmation", "executable", "proxy", "reauthentication"]) test("Claude query rejects " + drift + " drift before the model process", { skip: darwin }, async t => {
  const f = await fixture(t, "drift-" + drift);
  await f.send("Hello.");
  await until(() => readProbe(f), Boolean);
  if (drift === "login" || drift === "reconfirmation") await f.request("workspace.runtime.registerLocal", { ...f.scope, runtimeId: "claude",
    fingerprint: f.runtime.fingerprint, loginSource: drift === "login" ? "isolated" : "host", approved: true });
  if (drift === "executable") fs.appendFileSync(f.command, "// fixture executable changed\n");
  if (drift === "proxy") {
    const prior = await f.request("workspace.runtime.proxy.get", f.scope);
    await f.request("workspace.runtime.proxy.set", { ...f.scope, expectedRevision: prior.revision, proxyUrl: "http://127.0.0.1:1" });
  }
  if (drift === "reauthentication") await f.reauthenticate([CAPABILITY]);
  fs.writeFileSync(f.command + ".release", "");
  const view = await until(f.read, settled);
  assert.equal(view.conversation.state, "blocked");
  assert.equal(view.conversation.runtimeProviderOutcome, undefined);
  assert.equal(f.meta(), null);
});

test("registering another engine preserves Claude launch admission and the saved outcome", { skip: darwin }, async t => {
  const f = await fixture(t, "drift-other-engine");
  fs.writeFileSync(join(f.account, ".local/bin/codex"), "#!/bin/sh\nprintf '%s\\n' 'codex 0.173.0'\n", { mode: 0o755 });
  const runtimes = await f.request("workspace.runtime.detect", f.scope);
  const peer = runtimes.options.find(row => row.runtimeId === "codex");
  assert(peer.fingerprint);
  const confirm = (runtimeId, fingerprint) => f.request("workspace.runtime.registerLocal", {
    ...f.scope, runtimeId, fingerprint, loginSource: "host", approved: true,
  });
  await f.send("Hello.");
  await until(() => readProbe(f), Boolean);
  await confirm("codex", peer.fingerprint);
  f.mode("quota");
  fs.writeFileSync(f.command + ".release", "");
  const view = await until(f.read, settled);
  assert.equal(f.meta()?.launchCount, 1, "Claude should still launch after the Codex registration changed");
  const outcome = view.conversation.runtimeProviderOutcome;
  assert.equal(outcome.reason, "usage_window_exhausted");
  await confirm("codex", peer.fingerprint);
  assert.deepEqual((await f.read()).conversation.runtimeProviderOutcome, outcome);
  await confirm("claude", f.runtime.fingerprint);
  assert.equal((await f.read()).conversation.runtimeProviderOutcome, undefined);
});

test("Claude quota is not a Workspace provider outcome or automatic wait", { skip: darwin }, async t => {
  const f = await fixture(t, "quota");
  await f.send("Hello.");
  const view = await until(f.read, settled);
  assert.equal(view.conversation.state, "blocked");
  const { kind, reason, resetAtMs, retryable, httpStatus } = view.conversation.runtimeProviderOutcome;
  assert.deepEqual({ kind, reason, retryable, httpStatus }, { kind: "rate_limited", reason: "usage_window_exhausted", retryable: true, httpStatus: 429 });
  assert(resetAtMs > Date.now());
  assert.equal(view.conversation.rateLimit, undefined);
  assert.equal(view.conversation.connectionRecovery, undefined);
  assert.equal(view.conversation.providerOutcome, undefined);
  await sleep(120);
  assert.equal(f.meta().launchCount, 1);
});

test("Claude outcome reopen verifies attempt and authority and workspace revoke clears its file", { skip: darwin }, async t => {
  const f = await fixture(t, "quota");
  await f.send("Hello.");
  const { conversation } = await until(f.read, settled);
  const catalogPath = files(f, "catalog-v2.json").find(path => path.includes("/workspace-local-dev/"));
  const reopened = new LocalWorkspaceCatalog(dirname(dirname(dirname(catalogPath))));
  const row = reopened.resolve(f.scope.workspaceId), catalog = reopened.read();
  const storage = new WorkspaceResourceStorage(reopened.home, row.scope);
  storage.initialize();
  const raw = JSON.parse(fs.readFileSync(files(f, "conversation-").find(path => path.endsWith(conversation.sessionId + ".json")), "utf8"));
  const receiptPath = files(f, "claude-outcome-")[0];
  const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  const store = new WorkspaceClaudeOutcomeStore(storage, f.main.agentId), binding = raw.task.workspaceRunBinding;
  const runtimeInstaller = new WorkspaceRuntimeInstaller(storage);
  t.after(() => runtimeInstaller.close());
  const exact = { agentEpoch: binding.agent.agentEpoch, configRevision: binding.agent.configRevision, host: binding.host,
    ...runtimeInstaller.boundLoginIdentity("claude") };
  assert.deepEqual(store.read(binding, receipt.evidence.attemptId, exact), conversation.runtimeProviderOutcome);
  assert.equal(store.read(binding, receipt.evidence.attemptId, { ...exact, registrationHash: "0".repeat(64) }), undefined);
  assert.equal(store.read(binding, randomUUID(), exact), undefined);
  assert.equal(store.read(binding, receipt.evidence.attemptId, { ...exact, agentEpoch: exact.agentEpoch + 1 }), undefined);
  assert.equal(store.read(binding, receipt.evidence.attemptId, { ...exact, host: { ...exact.host, grantRevision: exact.host.grantRevision + 1 } }), undefined);
  assert.equal(store.read(binding, receipt.evidence.attemptId, exact, conversation.runtimeProviderOutcome.resetAtMs).resetAtMs, undefined);
  delete receipt.evidence.registrationHash;
  receipt.evidence.registrationRevision = exact.legacyRegistrationRevision;
  fs.writeFileSync(receiptPath, JSON.stringify(receipt) + "\n");
  assert.deepEqual(store.read(binding, receipt.evidence.attemptId, exact), conversation.runtimeProviderOutcome);
  assert.equal(store.read(binding, receipt.evidence.attemptId, { ...exact, legacyRegistrationRevision: exact.legacyRegistrationRevision + 1 }), undefined);
  reopened.revoke(f.scope.workspaceId, catalog.revision);
  assert.equal(files(f, "claude-outcome-").length, 0);
  await assert.rejects(f.read);
});
