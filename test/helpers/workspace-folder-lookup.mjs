import { test } from "node:test";
import assert from "node:assert/strict";
import { coreText } from "../../dist/i18n/messages.js";
import { call, reply, scripted, send, setup } from "./recent-conversation.mjs";

export function registerSeparateMemoryCases(cases) {
  for (const [label, message, queries, origin, firstRoundNotice] of cases) {
    test(label + " keeps folder access separate from ordinary zero-hit memory results", async () => {
      const { calls, factory } = scripted({ [message]: [
        ...queries.map(query => call("workspace_memory_search", { query, scope: "workspace" })),
        reply("No matching workspace notes."),
      ] });
      const fixture = await setup(1, factory, "controlled");
      const agent = fixture.members[0];
      try {
        await send(fixture, agent, message, origin);
        const view = fixture.host.snapshot(fixture.id, agent).conversation;
        assert.equal(calls.length, 3);
        assert.equal(view.pendingQuestion, null);
        if (firstRoundNotice) {
          const notice = coreText("core.workspace.folder_read_unavailable", firstRoundNotice.locale);
          assert.equal(JSON.stringify(calls[0].history).includes(notice), firstRoundNotice.present);
        }
        const results = view.history.filter(row => row.role === "tool").flatMap(row => row.results)
          .filter(result => result.name === "workspace_memory_search");
        assert.equal(results.length, 2);
        for (const result of results) {
          assert.ok(!result.isError);
          const payload = JSON.parse(result.content.split("\n\n<system-reminder>")[0]);
          assert.deepEqual(payload.hits, []);
          assert.equal(payload.folderAccessNotice, undefined);
        }
      } finally { await fixture.host.close(); }
    });
  }
}
