import test from "node:test";
import assert from "node:assert/strict";
import { claudeRuntimeEnvironment, parseClaudeCliOutput } from "../dist/agent-runtime/claude-cli.js";
import { claudeAuthVisibility } from "../dist/agent-runtime/claude-auth.js";
const frame = value => JSON.stringify(value);
const result = value => frame({ type: "result", subtype: "success", is_error: false, result: value });
test("Claude requires its terminal success frame and forwards only the final result", () => {
  const output = [frame({ type: "system", subtype: "init" }),
    frame({ type: "assistant", message: { content: [{ type: "text", text: "private intermediate" }] } }), result("Final reply")].join("\n");
  assert.deepEqual(parseClaudeCliOutput(output), { ok: true, text: "Final reply" });
  for (const invalid of ["plain prose", frame({ type: "assistant" }), result("done") + "\ntrailing text",
    result("done") + "\n" + result("again"), frame({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["401 Unauthorized"] })])
    assert.equal(parseClaudeCliOutput(invalid).ok, false);
  assert.equal(parseClaudeCliOutput(result("x".repeat(2 * 1024 * 1024))).ok, false);
});
test("native tool events are observations and do not accept model claims as write evidence", () => {
  const observed = [];
  const output = [frame({ type: "assistant", message: { content: [
    { type: "text", text: "I changed everything" },
    { type: "tool_use", id: "cmd", name: "Bash", input: { command: "git push" } },
    { type: "tool_use", id: "edit", name: "Edit", input: { file_path: "actual.txt" } },
    { type: "tool_use", id: "mcp", name: "mcp__hara__agent_create", input: { file_path: "invented.txt" } }] } }),
    frame({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "edit", is_error: true }] } }), result("Done")].join("\n");
  assert.equal(parseClaudeCliOutput(output, value => observed.push(value)).ok, true);
  assert.deepEqual(observed.map(row => [row.type, row.status, row.id]), [["command", "started", "cmd"], ["file", "started", "edit"], ["file", "failed", "edit"]]);
  assert(observed.every(row => !("verified" in row) && row.id !== "mcp"));
});
test("Claude child drops ambient plugin-directory injection and cannot auto-background work", () => {
  const source = { HOME: "/fixture", CLAUDE_CODE_PLUGIN_DIRS: "/personal/plugins", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "0" };
  const env = claudeRuntimeEnvironment(source, "/private-policy-temp");
  assert.equal(env.HOME, source.HOME); assert.equal(env.CLAUDE_CODE_PLUGIN_DIRS, undefined);
  assert.equal(env.CLAUDE_CODE_DISABLE_AGENT_VIEW, "1"); assert.equal(env.CLAUDE_CODE_DISABLE_CRON, "1");
  assert.equal(env.CLAUDE_CODE_TMPDIR, "/private-policy-temp");
  assert.equal(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1"); assert.equal(source.CLAUDE_CODE_PLUGIN_DIRS, "/personal/plugins");
});

test("Claude auth status requires one bounded object and a consistent exit code", () => {
  assert.equal(claudeAuthVisibility('{"loggedIn":true,"email":"synthetic-auth-sentinel"}', 0), "configured");
  assert.equal(claudeAuthVisibility('{"loggedIn":false}', 1), "undetected");
  for (const [stdout, code] of [
    ['{"loggedIn":true}', 1], ['{"loggedIn":false}', 0], ['{"loggedIn":"false"}', 1], ['{"loggedIn":false}', null],
    ['{"loggedIn":false}\n{"loggedIn":false}', 1], ['{"loggedIn":true,"logged\\u0049n":false}', 1],
    ['{"loggedIn":false,"other":{"x":0,"x":1}}', 1], ['{"loggedIn":false', 1],
    [frame({ loggedIn: false, other: "中".repeat(6000) }), 1],
  ]) assert.equal(claudeAuthVisibility(stdout, code), "unknown");
});

const session = "fixture-primary";
const init = { type: "system", subtype: "init", session_id: session };
const assistant = (error, api_error_status) => ({ type: "assistant", parent_tool_use_id: null, session_id: session, error, api_error_status });
const failure = (api_error_status, extra) => ({ type: "result", subtype: "success", is_error: true, session_id: session,
  api_error_status, result: "quota exhausted, unauthorized req_fixture_secret", ...extra });
const now = 1_796_355_000_000;
const parse = (frames, options) => parseClaudeCliOutput(frames.map(frame).join("\n"), undefined, { now, resetUnitsVerified: true, ...options });
const windowAt = (resetsAt, extra) => ({ type: "rate_limit_event", session_id: session,
  rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt, ...extra } });

test("only the same session and first-message completion event may follow a Claude result", () => {
  const firstMessageId = "c5b8a4c3-e1f5-44cf-a704-63c3b736c149";
  const completion = { type: "command_lifecycle", state: "completed", session_id: session,
    command_uuid: firstMessageId, uuid: "2a404df0-39ad-4112-b4d2-aca60ea163c4", written_at: "2026-12-04T06:55:02.123Z" };
  const final = { ...JSON.parse(result("Final reply")), session_id: session };
  assert.deepEqual(parse([init, final, completion], { firstMessageId }), { ok: true, text: "Final reply" });
  assert.equal(parse([init, assistant("authentication_failed", 401), failure(401), completion], { firstMessageId }).failure.reason,
    "credentials_rejected");
  assert.equal(parse([init, final, completion]).ok, false);
  assert.equal(parse([init, { ...final, session_id: undefined }, completion], { firstMessageId }).ok, false);
  for (const extra of [
    [completion, completion], [{ ...completion, command_uuid: completion.uuid }], [{ ...completion, state: "started" }],
    [{ ...completion, session_id: "foreign" }], [{ ...completion, content: "late body" }], [{ ...completion, written_at: "bad time" }],
    [init], [final], [{ type: "assistant", session_id: session }], [{ type: "control_request", session_id: session }],
    [completion, { type: "assistant", session_id: session }],
  ]) assert.deepEqual(parse([init, final, ...extra], { firstMessageId }), { ok: false, text: "" });
});

test("only a matching top-level terminal failure projects Claude types", () => {
  const cases = [
    ["authentication_failed", 401, "auth", "credentials_rejected"], ["authentication_failed", 403, "auth", "account_action_required"],
    ["oauth_org_not_allowed", undefined, "auth", "account_action_required"], ["account_on_hold", undefined, "auth", "account_action_required"],
    ["unknown", 402, "billing", "billing_blocked"], ["billing_error", undefined, "billing", "billing_blocked"],
    ["rate_limit", 429, "rate_limited", "rate_limit"], ["model_not_found", 404, "invalid_request", "model_unavailable"],
    ["invalid_request", 400, "invalid_request", "invalid_request"], ["server_error", 529, "server", "overloaded"],
    ["server_error", 504, "timeout", "api_timeout"],
  ];
  for (const [error, http, kind, reason] of cases)
    assert.deepEqual(parse([init, assistant(error, http), failure(http)]).failure, {
      kind, reason, httpStatus: http ?? null, retryable: kind === "rate_limited" || kind === "server" || kind === "timeout",
    }, reason);
  assert.equal(parse([init, assistant("authentication_failed"), failure()], { hostLoginUndetected: true }).failure.reason, "host_login_required");
  assert.equal(parse([init, assistant("authentication_failed", 401), failure(401)], { hostLoginUndetected: true }).failure.reason, "credentials_rejected");
});

test("subagent, aborted and unscoped evidence cannot promote prose or fail a main success", () => {
  const oldError = assistant("billing_error", 402);
  const subagent = { ...oldError, parent_tool_use_id: "fixture-subagent" };
  const otherSession = { ...oldError, session_id: "fixture-other" };
  for (const isolated of [subagent, otherSession, { ...oldError, agent_id: "fixture-subagent" }, { ...oldError, aborted: true }])
    assert.equal(parse([init, isolated, failure()]).failure, undefined);
  assert.deepEqual(parse([init, subagent, otherSession, { ...JSON.parse(result("Final reply")), session_id: session }]), { ok: true, text: "Final reply" });
  for (const frames of [
    [init, failure()], [init, oldError], [init, oldError, failure(402), failure(402)], [init, oldError, failure(429)],
    [init, oldError, failure(402, { subtype: "error_max_budget_usd" })],
    [init, oldError, failure(402, { session_id: "fixture-other" })], [init, oldError, failure(402, { subtype: "error_max_turns" })],
  ]) assert.deepEqual(parse(frames), { ok: false, text: "" });
});

test("only a same-session rejection provides a display-only Claude quota window", () => {
  const seconds = now / 1000 + 600;
  const check = (windows, options) => parse([init, ...windows, assistant("rate_limit", 429), failure(429)], options).failure;
  assert.deepEqual(check([windowAt(seconds)]), {
    kind: "rate_limited", reason: "usage_window_exhausted", httpStatus: 429, retryable: true, resetAtMs: seconds * 1000,
  });
  assert.deepEqual(check([windowAt(seconds, { errorCode: "credits_required" })]), {
    kind: "billing", reason: "usage_credits_required", httpStatus: 429, retryable: false,
  });
  for (const window of [windowAt(seconds * 1000), windowAt(now / 1000 - 1), windowAt(seconds + 7 * 86400), windowAt(-1)])
    assert.equal(check([window]).resetAtMs, undefined);
  assert.equal(check([windowAt(seconds)], { resetUnitsVerified: false }).resetAtMs, undefined);
  for (const windows of [[{ ...windowAt(seconds), session_id: "fixture-other" }], [windowAt(seconds), windowAt(seconds, { status: "allowed" })],
    [windowAt(seconds), { ...assistant(null), message: { content: [] } }]])
    assert.equal(check(windows).reason, "rate_limit");
});
