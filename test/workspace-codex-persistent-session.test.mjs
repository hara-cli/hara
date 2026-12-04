import assert from "node:assert/strict";
import test from "node:test";
import { cliMcpFixture, until } from "./helpers/workspace-cli-mcp.mjs";
import { registerCases } from "./helpers/workspace-codex-persistent-session-cases.mjs";

registerCases([0, 1]);

test("a new Codex login binding drains the old process even when the executable, account and project are the same", async t => {
  const fixture = await cliMcpFixture(t, "list");
  async function exchange(message) {
    const receipt = await fixture.send(message);
    return until(fixture.read, view => view.conversation.runId === receipt.runId && ["completed", "blocked"].includes(view.conversation.state));
  }
  assert.equal((await exchange("List synthetic colleagues once.")).conversation.state, "completed");
  const original = fixture.meta().pid;
  const options = await fixture.request("workspace.runtime.detect", fixture.scope);
  const { fingerprint } = options.options.find(runtime => runtime.runtimeId === "codex");
  await fixture.request("workspace.runtime.registerLocal", { ...fixture.scope, runtimeId: "codex",
    fingerprint, approved: true, loginSource: "host" });
  assert.equal((await exchange("List synthetic colleagues again.")).conversation.state, "completed");
  assert.notEqual(fixture.meta().pid, original);
  assert.throws(() => process.kill(original, 0), { code: "ESRCH" });
});
