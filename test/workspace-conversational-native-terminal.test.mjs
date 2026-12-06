import test from "node:test";
import assert from "node:assert/strict";
import { cliMcpFixture as codexFixture, until } from "./helpers/workspace-cli-mcp.mjs";
import { claudeCliMcpFixture as claudeFixture } from "./helpers/claude-cli-mcp.mjs";

const settled = view => ["completed", "blocked", "error", "paused", "cancelled"].includes(view.conversation.state);
for (const [runtimeId, fixture, lookup] of [
  ["codex", t => codexFixture(t, "reply", { zeroConnection: true }), "同事有誰"],
  ["claude", t => claudeFixture(t, "prose-only", "claude"), "排程有哪些"],
]) {
  test(runtimeId + " ordinary native terminal closes only the conversation, not an unobserved Workspace lookup", async t => {
    const f = await fixture(t);
    const run = async objective => {
      const { runId } = await f.send(objective);
      return until(f.read, view => view.conversation.runId === runId && settled(view));
    };
    const answer = await run("在這次合成討論裡，暫名是青檸。請簡短回覆你的理解。");
    assert.equal(answer.conversation.state, "completed");
    assert.equal(answer.conversation.taskState, "completed");
    assert.equal(answer.conversation.completion?.state, "verified");
    assert.match(answer.conversation.completion.evidence.join("\n"), /^conversational-answer result_sha256=/);
    assert.equal(answer.conversation.runUsage?.modelCalls ?? answer.conversation.usage.modelCalls, 1);
    assert.equal(answer.conversation.runUsage?.toolCalls ?? answer.conversation.usage.toolCalls, 0);

    const unsupported = await run(lookup);
    assert.equal(unsupported.conversation.sessionId, answer.conversation.sessionId);
    assert.equal(unsupported.conversation.state, "blocked");
    assert.equal(unsupported.conversation.taskState, "paused");
    assert.equal(unsupported.conversation.completion, null);
    assert.equal(unsupported.conversation.runUsage?.modelCalls ?? unsupported.conversation.usage.modelCalls, 1);
    assert.equal(unsupported.conversation.runUsage?.toolCalls ?? unsupported.conversation.usage.toolCalls, 0);
  });
}
