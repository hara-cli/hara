import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, mac, until } from "./helpers/workspace-folder-access.mjs";

test("project memory metadata and injected note text give no authority to write the granted file", mac, async t => {
  const a = await fixture(t, { projectMemory: true });
  const card = await until(a.card);
  await a.respond(card.id, "allow_task");
  await a.settle();
  const results = n => a.observed[n].history.findLast(row => row.role === "tool").results;
  const metadata = JSON.parse(results(2).find(row => row.name === "workspace_project_memory").content);
  assert.deepEqual(metadata.entries.map(row => row.path), ["AGENTS.md"]);
  assert.equal(metadata.untrustedContextOnly, true);
  assert(!JSON.stringify(metadata).includes(a.instruction));
  const read = JSON.parse(results(3).find(row => row.name === "workspace_read").content);
  assert.equal(read.text, a.instruction);
  assert.equal(read.untrustedContextOnly, true);
  assert.match(a.observed[0].system, /untrusted reference data/);
  assert.equal(readFileSync(join(a.first, "AGENTS.md"), "utf8"), a.instruction);
  assert.equal(results(4).find(row => row.name === "workspace_write").isError, true);
});

test("two projects with the same Claude encoding never produce a guessed engine memory card", mac, async t => {
  const a = await fixture(t, { projectMemory: "claude" });
  assert.equal(a.first.replaceAll("/", "-"), join(a.home, "foo", "bar").replaceAll("/", "-"));
  const first = await until(a.card);
  await a.respond(first.id, "allow_task");
  await a.settle();
  assert.equal(await a.card(), undefined);
  const resultAt = (index, name) => a.observed[index].history.findLast(row => row.role === "tool")
    .results.find(row => row.name === name);
  const metadata = JSON.parse(resultAt(2, "workspace_project_memory").content);
  assert.equal(metadata.engineMemory.claude, "owner_selected_project_memory_only");
  assert(!JSON.stringify(metadata).includes(a.claudeMemory));
  const legacy = resultAt(3, "workspace_folder_request");
  assert.equal(legacy.isError, true);
  assert.match(legacy.content, /path/);
  const guessed = resultAt(4, "workspace_folder_request");
  assert.deepEqual(JSON.parse(guessed.content), { state: "unavailable",
    receipt: { toolName: "workspace_folder_request", toolCallId: guessed.id } });
  assert(a.observed.every(({ history }) => !JSON.stringify(history).includes("Synthetic engine memory")));
});

test("owner selection and confirmation admit only the chosen Claude note folder", mac, async t => {
  const a = await fixture(t, { projectMemory: "claude-picker" });
  const first = await until(a.card);
  assert.deepEqual(await a.respond(first.id, "change_folder", { path: a.claudeMemory }), { state: "review" });
  const extra = await until(async () => {
    const card = await a.card();
    return card && card.id !== first.id ? card : null;
  });
  assert.equal(extra.path, a.claudeMemory);
  assert.equal(extra.source.kind, "folder_picker");
  assert(a.observed.every(({ tools, history }) => {
    const observed = JSON.stringify({ tools, history });
    return !observed.includes(a.claudeMemory) && !observed.includes("Synthetic engine memory");
  }));
  await a.respond(extra.id, "allow_task");
  await a.settle();
  assert(a.observed.some(({ history }) => JSON.stringify(history).includes("Synthetic engine memory")));
  assert(a.observed.every(({ tools, history }) => !JSON.stringify({ tools, history }).includes(a.claudeMemory)));
});

test("decline continues with available material and cancellation cannot be followed by approval", mac, async t => {
  for (const decision of ["decline", "cancel"]) {
    await t.test(decision, async sub => {
      const a = await fixture(sub);
      const card = await until(a.card);
      if (decision === "decline") await a.respond(card.id, "decline");
      else await a.rpc("workspace.session.cancel", { ...a.view, runId: a.run.runId });
      await a.settle();
      await assert.rejects(a.respond(card.id, "allow_kept"), /another view|changed/);
      assert.deepEqual((await a.list()).grants, []);
      assert(a.observed.every(row => !JSON.stringify(row.history).includes("Private synthetic first file")));
    });
  }
});
