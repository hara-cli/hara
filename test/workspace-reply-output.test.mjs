import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { workspaceReplyPrompt } from "../dist/workspace/reply-to.js";
import { protectQuotedModelResult, quotedModelError, QUOTED_MODEL_OUTPUT_REFUSED } from "../dist/workspace/reply-output.js";
import { workspaceProviderOutcome } from "../dist/workspace/provider-outcome.js";

const marker = "QREF ORCHID 7QDM9";
const reference = workspaceReplyPrompt({ state: "available", sourceRole: "assistant", messageId: randomUUID(),
  preview: "Earlier " + marker + " source.", truncated: false });
const usage = { input: 8, output: 2 };
const tool = input => ({ id: "call-fixture", name: "workspace_write", input });
const turn = (toolUses, text = "", extra = {}) => ({ stop: "tool_use", toolUses, text, usage, ...extra });
const refused = { text: "", toolUses: [], stop: "error", errorMsg: QUOTED_MODEL_OUTPUT_REFUSED, usage };

test("quoted private reasoning is removed from a normal terminal answer and never retained as a tool continuation", () => {
  const continuation = { type: "chat_reasoning", text: marker };
  const result = { stop: "end", text: "Ordinary answer.", toolUses: [], continuation, usage };
  assert.deepEqual(protectQuotedModelResult(result, reference, true), { stop: "end", text: "Ordinary answer.", toolUses: [], usage });
  assert.deepEqual(protectQuotedModelResult(turn([tool({ path: "safe.txt", content: "unrelated" })], "", { continuation }), reference, false), refused);
  assert.deepEqual(protectQuotedModelResult(turn([tool({ path: "safe.txt", content: "unrelated" })]), reference, true), refused);
  assert.deepEqual(protectQuotedModelResult({ ...result, text: "<think>" + marker + "</think>Only visible." }, reference, true),
    { stop: "end", text: "Only visible.", toolUses: [], usage });
});

test("quoted intermediate text and literal, fragmented or encoded tool copies are refused as a whole", () => {
  const variants = [marker, marker.toLowerCase(), marker.split("").join("\u200b"), marker.split("").map(c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join(""),
    Buffer.from(marker).toString("base64"), Buffer.from(marker).toString("hex"), encodeURIComponent(marker),
    gzipSync(Buffer.from(marker)).toString("base64"), "<hara-reply-to>"];
  for (const text of variants)
    assert.deepEqual(protectQuotedModelResult(turn([tool({ path: "safe.txt", content: text })]), reference, false), refused);
  assert.deepEqual(protectQuotedModelResult(turn([tool({ path: "safe.txt", first: "QREF OR", second: "CHID 7QDM9" })]), reference, false), refused);
  assert.deepEqual(protectQuotedModelResult(turn([tool({ path: "safe.txt", content: "unrelated" })], marker), reference, false), refused);
  assert.deepEqual(protectQuotedModelResult(turn([tool({ path: "safe.txt", content: "x".repeat(70000) })]), reference, false), refused);
  const normal = turn([{ id: "call-ordinary", name: "workspace_memory_search", input: { query: "different question" } }]);
  assert.deepEqual(protectQuotedModelResult(normal, reference, false), normal);
  // A normal visible answer may refer to an earlier message; it is not a hidden copy.
  const answer = { text: marker, toolUses: [], stop: "end", usage };
  assert.deepEqual(protectQuotedModelResult(answer, reference, false), answer);
});

test("short acknowledgements do not reject unrelated paths, prose or argument field names", () => {
  const quote = preview => workspaceReplyPrompt({ state: "available", sourceRole: "assistant", messageId: randomUUID(), preview, truncated: false });
  for (const [preview, input] of [
    ["OK", { path: "book.md", query: "token budget", nested: { OK: "ordinary value" } }],
    ["a", { path: "src/main.ts", nested: { a: "ordinary value" } }],
    ["好", { query: "好用的工具", nested: { 好: "ordinary value" } }],
    ["好的", { query: "好的例子" }],
    ["abcdefghijk", { query: "prefixabcdefghijkSuffix" }],
  ]) {
    const ordinary = turn([tool(input)], "A normal sentence.");
    assert.deepEqual(protectQuotedModelResult(ordinary, quote(preview), false), ordinary, preview);
  }
  // The same literal values, rather than their accidental substrings or keys,
  // remain refused, including normalized and decoded values.
  for (const [preview, value] of [["OK", "ＯＫ"], ["OK", "%4f%4b"], ["a", "A"], ["好", "好"], ["好的", "好的"]]) {
    assert.deepEqual(protectQuotedModelResult(turn([tool({ path: "safe.txt", nested: [value] })]), quote(preview), false), refused);
    assert.deepEqual(protectQuotedModelResult(turn([tool({ path: "safe.txt" })], preview), quote(preview), false), refused);
  }
  // Reaching the threshold retains fragment and field-name checking.
  const long = quote("abcdefghijkl");
  assert.deepEqual(protectQuotedModelResult(turn([tool({ query: "prefixABCDefghijklSuffix" })]), long, false), refused);
  assert.deepEqual(protectQuotedModelResult(turn([tool({ abcdefghijkl: "ordinary" })]), long, false), refused);
});

test("short acknowledgements do not weaken private reasoning, frame, opaque-payload or shape guards", () => {
  const short = workspaceReplyPrompt({ state: "available", sourceRole: "assistant", messageId: randomUUID(), preview: "OK", truncated: false });
  const ordinary = turn([tool({ path: "book.md" })]);
  assert.deepEqual(protectQuotedModelResult(ordinary, short, true), refused);
  assert.deepEqual(protectQuotedModelResult({ ...ordinary, continuation: { type: "chat_reasoning", text: "ordinary" } }, short, false), refused);
  assert.deepEqual(protectQuotedModelResult(turn([tool({ "hara-reply-to": "ordinary" })]), short, false), refused);
  assert.deepEqual(protectQuotedModelResult(turn([tool({ query: "base64:opaque" })]), short, false), refused);
  assert.deepEqual(protectQuotedModelResult(turn([tool({ query: "x".repeat(70000) })]), short, false), refused);
});

test("quoted provider error projection never carries raw text, code or partially assembled calls", () => {
  const outcome = workspaceProviderOutcome("upstream rejected " + marker, { status: 400, code: "QREF_RAW_ECHO" });
  assert.deepEqual(quotedModelError(outcome, usage), { text: "", toolUses: [], stop: "error",
    errorMsg: "400 workspace_provider_invalid_request", errorMetadata: { status: 400 }, usage });
});
