import assert from "node:assert/strict";
import { fixtureDirectories, createReplyWireFixture } from "./reply-output-wire.mjs";
const [root, baseURL, source, marker] = process.argv.slice(2);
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
