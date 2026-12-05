import assert from "node:assert/strict";
import { fixtureDirectories, createReplyWireFixture } from "./reply-output-wire.mjs";
const [root, baseURL, source, marker, mode = "stream"] = process.argv.slice(2);
assert.ok(mode === "stream" || mode === "checkpoint");
const fixture = await createReplyWireFixture(fixtureDirectories(root), "openai", baseURL, source, marker);
const go = new Promise(resolve => process.once("message", resolve));
process.send("prepared");
if (await go !== "go") throw Error("fixture input");
const accepted = await fixture.startQuote();
const deadline = Date.now() + 12_000;
while (Date.now() < deadline) {
  const snapshot = fixture.snapshot();
  const report = snapshot.runtimeStages.find(row => row.runId === accepted.runId);
  if (report?.events.some(event => event.kind === "first_token")) {
    if (mode === "checkpoint") {
      // For the checkpoint regression, wait for the actual stored tool round
      // or terminal refusal, not for a match against the reference text.
      const toolRound = snapshot.history.some(row => row.role === "tool" &&
        row.results?.some(result => result.name === "workspace_memory_search"));
      const stopped = snapshot.state !== "running" && snapshot.state !== "draining";
      if (toolRound || stopped) {
        process.send({ kind: "checkpoint_seen", workspaceId: fixture.workspaceId, agentId: fixture.agentId,
          clientId: fixture.clientId, target: fixture.target, runId: accepted.runId, toolRound, stopped });
        // Also keep the stopped/refusal branch alive for the parent's SIGKILL.
        await new Promise(resolve => setTimeout(resolve, 25000));
        throw Error("fixture parent did not terminate child at checkpoint");
      }
      await new Promise(resolve => setTimeout(resolve, 20));
      continue;
    }
    const safe = { ...snapshot, history: snapshot.history.filter(row => row.messageId !== fixture.target.messageId)
      .map(({ replyTo: _reply, ...row }) => row) };
    assert.equal(JSON.stringify(safe).includes(marker), false);
    process.send("stream_seen");
    // The test parent owns this one fixture PID and kills it with the stream
    // still open. No tool was returned, no graceful shutdown is substituted.
    await new Promise(() => {});
  }
  await new Promise(resolve => setTimeout(resolve, 20));
}
await fixture.close();
throw Error("fixture did not observe a physical stream delta");
