import assert from "node:assert/strict";
import test from "node:test";
import { LiveReasoningSummary } from "../dist/workspace/live-reasoning-summary.js";

test("withholds split token fragments and preserves the following public prose", () => {
  const summary = new LiveReasoningSummary();
  summary.push("先檢查設定。github_pa", []);
  assert.equal(summary.snapshot()?.text, "先檢查設定。");
  summary.push("t_AAAAAAAAAAAA", []);
  assert.equal(summary.snapshot()?.text, "先檢查設定。");
  summary.push("BBBBBBBBBBBB。再核對規則。", []);
  assert.deepEqual(summary.snapshot(), { text: "先檢查設定。github_pat_***。再核對規則。", truncated: false });
});

test("never publishes a partial opaque credential across whitespace, punctuation or JSON escapes", () => {
  const key = 'opaque。first\nsecond"last';
  const escaped = JSON.stringify(key).slice(1, -1);
  for (const form of [key, escaped, encodeURIComponent(key)]) {
    const summary = new LiveReasoningSummary();
    summary.push("Reviewed the setup. " + form.slice(0, 12), [key]);
    assert.equal(summary.snapshot()?.text, "Reviewed the setup.");
    summary.push(form.slice(12) + " Next step. ", [key]);
    assert.deepEqual(summary.snapshot(), { text: "Reviewed the setup. *** Next step.", truncated: false });
  }
  const opaque = new LiveReasoningSummary(), suffixKey = "fixture-opaque-secret";
  opaque.push("Ready. fixture-opaque", [suffixKey]);
  opaque.push("-secret Keep going. ", [suffixKey]);
  assert.equal(opaque.snapshot()?.text, "Ready. *** Keep going.");
});

test("masks ambiguous credential tails, including a header or private key split across chunks", () => {
  for (const [start, end] of [
    ["Authoriz", "ation: Bearer short opaque value"],
    ["--api-", 'key "synthetic credential with spaces"'],
    ['{\\"api_', 'key\\":\\"a synthetic credential\\"}'],
    ["-----BE", "GIN PRIVATE KEY-----\nfixture material\n-----END PRIVATE KEY-----"],
  ]) {
    const summary = new LiveReasoningSummary();
    summary.push("Preparing. " + start, []);
    assert.equal(summary.snapshot()?.text, "Preparing.");
    summary.push(end + "\n", []);
    summary.finish();
    const { text, truncated } = summary.snapshot();
    assert.match(text, /^Preparing\..*\*\*\*$/u);
    assert.doesNotMatch(text, /opaque value|synthetic credential|fixture material/);
    assert.equal(truncated, false);
  }
});

test("keeps unfinished URLs and canonical redaction intact across CJK punctuation", () => {
  const summary = new LiveReasoningSummary();
  summary.push("Preparing. https://user:opaque。", []);
  assert.equal(summary.snapshot()?.text, "Preparing.");
  summary.push("split@fixture.invalid/ Checking. ", []);
  assert.equal(summary.snapshot()?.text, "Preparing. https://user:***@fixture.invalid/ Checking.");
});

test("bounds Unicode output, masks tokens at the input limit and leaves literal markup as text", () => {
  const summary = new LiveReasoningSummary();
  summary.push("\u202e[link](file:///tmp/fixture) <b>literal</b>\u0000 ", []);
  assert.deepEqual(summary.snapshot(), { text: "[link](file:///tmp/fixture) <b>literal</b>", truncated: false });
  summary.push("😀".repeat(2_001) + " ", []);
  const { text, truncated } = summary.snapshot();
  assert.equal(Array.from(text).length, 2_000);
  assert.equal(truncated, true);
  assert.match(text, /😀$/u);

  const clipped = new LiveReasoningSummary();
  clipped.push(" ".repeat(8_170) + "Ready. github_pat_" + "A".repeat(40), []);
  clipped.finish();
  assert.deepEqual(clipped.snapshot(), { text: "Ready.", truncated: true });
});

test("flushes a completed word only on success and drops the view if known secrets exceed the bound", () => {
  const summary = new LiveReasoningSummary();
  summary.push("Checking setup", []);
  assert.equal(summary.snapshot()?.text, "Checking");
  summary.finish();
  assert.equal(summary.snapshot()?.text, "Checking setup");
  summary.push(" another fragment ", ["x".repeat(16_385)]);
  assert.equal(summary.snapshot(), undefined);
});
