// Test-only budgets retained for the measured slow Intel CI files in 1.0.1/1.0.2/1.2.0/1.3.0/1.3.1.
// All files/assertions still run; Linux, arm64 and every other file retain their original budgets.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version;
const INTEL_BUDGET_RELEASES = ["1.0.1", "1.0.2", "1.2.0", "1.3.0", "1.3.1", "1.3.2"];
export const INTEL_SLOW_FILES = Object.freeze([
  "config-live.test.mjs", "cron-route-binding.test.mjs", "gateway-runtime-state.test.mjs", "home-workspace-cli.test.mjs",
  "legacy-copy-roundtrip.test.mjs", "legacy-copy-roundtrip-manual-a.test.mjs", "legacy-copy-roundtrip-manual-b.test.mjs",
  "legacy-startup.test.mjs", "legacy-startup-pi.test.mjs", "legacy-startup-rollback.test.mjs",
  "session-profile-cli.test.mjs", "workspace-local-host.test.mjs", "workspace-model-context.test.mjs", "workspace-production-entry.test.mjs",
  // Partitions inherit the original measured parent suite classification.
  "workspace-model-context-flow.test.mjs",
  "workspace-model-context-handoff.test.mjs",
  "workspace-model-context-ledger.test.mjs",
  "workspace-production-flow.test.mjs",
  "workspace-production-create.test.mjs",
  "workspace-production-create-refusal.test.mjs",
  "workspace-production-loopback.test.mjs",
  "session-profile-cli-doctor.test.mjs",
  "workspace-local-host-isolation.test.mjs",
  // Measured 41.4s on arm64 at low load (durable LocalWorkspaceHost + lock-retry IO).
  "workspace-onboarding.test.mjs",
  "workspace-onboarding-policy.test.mjs",
  // Measured 40s-80s on arm64 at concurrency 1 (multi-case Host/Seatbelt/MCP/crash-reopen suites).
  "agy-workspace-rpc.test.mjs",
  "agy-workspace-rpc-schedules.test.mjs",
  "workspace-claude-auth-outcome.test.mjs",
  "workspace-claude-auth-outcome-drift.test.mjs",
  "workspace-folder-lookup.test.mjs",
  "workspace-folder-lookup-separate.test.mjs",
  "workspace-folder-lookup-memory-switch.test.mjs",
  "workspace-folder-lookup-sources.test.mjs",
  "workspace-folder-lookup-followups.test.mjs",
  "workspace-reply-output-wire.test.mjs",
  "workspace-reply-output-wire-errors.test.mjs",
  "workspace-reply-output-wire-crash.test.mjs",
  "workspace-reply-to-host.test.mjs",
]);
// These fixtures compete for the hosted Mac's durable disk, browser or process-start capacity.
// Isolate them without increasing their original 120s file deadline or any product/case deadline.
export const NATIVE_CONTENTION_FILES = Object.freeze([
  "agent-command-control-b.test.mjs",
  "jobs.test.mjs", "presentations.test.mjs", "provider-connections-cli.test.mjs",
  "workspace-local-channels.test.mjs", "workspace-local-channels-sessions.test.mjs",
  "workspace-local-channels-recovery.test.mjs", "workspace-provider-recovery.test.mjs",
  // Keep split native cases serial instead of introducing parallel process/disk contention.
  "agent-runtime-expanded-integration.test.mjs",
  "agent-runtime-expanded-cursor-integration.test.mjs",
  "agent-runtime-expanded-grok-integration.test.mjs",
  "runtime-permission-process.test.mjs",
  "runtime-permission-process-enforcement.test.mjs",
  "workspace-codex-budget-reset.test.mjs",
  "workspace-codex-budget-usage.test.mjs",
  "workspace-codex-budget-ceiling.test.mjs",
  "workspace-codex-budget-recovery.test.mjs",
  "workspace-codex-budget-busy.test.mjs",
  "workspace-codex-persistent-session.test.mjs",
  "workspace-codex-standing-context.test.mjs",
  "workspace-codex-colleague-fastpath.test.mjs",
  "workspace-governance-c-lite-native-a.test.mjs",
  "workspace-governance-c-lite-native-b.test.mjs",
  "workspace-governance-c-lite-native-write.test.mjs",
  "workspace-local-channels-native.test.mjs",
  "runtime-controlled-read-scope.test.mjs",
  // Measured >= 65s in Intel 4-way ordinary batch; isolate serially without widening 120s deadline.
  "workspace-question-decisions.test.mjs",
  "workspace-question-decisions-recovery.test.mjs",
  "workspace-folder-access.test.mjs",
  "workspace-folder-access-memory.test.mjs",
  "workspace-registered-cli-mcp.test.mjs",
  "workspace-local-server.test.mjs",
  "workspace-channel-peer-collab.test.mjs",
  "workspace-recent-conversation-lookup.test.mjs",
  "workspace-colleague-home-rpc.test.mjs",
  "agent-boundaries-c13-joint.test.mjs",
  "workspace-claude-cli-mcp.test.mjs",
  "workspace-chat-work.test.mjs",
  "workspace-connection-resume.test.mjs",
  "workspace-codex-create-preload.test.mjs",
  "workspace-codex-restart-delay.test.mjs",
  "workspace-codex-restart-timeout.test.mjs",
  "workspace-codex-second-turn-exit.test.mjs",
  "workspace-codex-second-turn-recovery-rollout.test.mjs",
  "dev-keychain-k1-native.test.mjs",
]);
const NPM_INTEL_CONTENTION_FILES = Object.freeze([
  "workspace-codex-session-fencing-busy.test.mjs",
  "workspace-codex-session-fencing.test.mjs",
  "workspace-codex-session-recovery.test.mjs",
  "workspace-codex-warm-launcher-warm.test.mjs",
  "workspace-codex-warm-launcher.test.mjs",
]);

export function usesIntelBudget({ platform = process.platform, arch = process.arch, env = process.env, release = version } = {}) {
  return INTEL_BUDGET_RELEASES.includes(release) && platform === "darwin" && arch === "x64"
    && env.GITHUB_ACTIONS === "true" && env.HARA_INTEL_TEST_BUDGET === release;
}
export function intelCaseTimeout(normal, intel, options) { return usesIntelBudget(options) ? intel : normal; }
export function intelTestBatches(files) {
  assert.equal(new Set(files).size, files.length, "duplicate test file");
  for (const file of INTEL_SLOW_FILES) assert(files.includes(file), `required Intel test missing: ${file}`);
  for (const file of NATIVE_CONTENTION_FILES) assert(files.includes(file), `required native contention test missing: ${file}`);
  return [
    { timeout: 300000, concurrency: 1, files: files.filter(file => INTEL_SLOW_FILES.includes(file)), slow: true },
    { timeout: 120000, concurrency: 4, files: files.filter(file => !INTEL_SLOW_FILES.includes(file) && !NATIVE_CONTENTION_FILES.includes(file)), slow: false },
    { timeout: 120000, concurrency: 1, files: files.filter(file => NATIVE_CONTENTION_FILES.includes(file)), slow: false, isolated: true },
  ];
}
export function npmIntelTestBatches(files) {
  const [slow, ordinary, isolated] = intelTestBatches(files);
  for (const file of NPM_INTEL_CONTENTION_FILES) {
    assert(ordinary.files.includes(file), `required npm Intel ordinary test missing: ${file}`);
  }
  const exclusive = ordinary.files.filter(file => NPM_INTEL_CONTENTION_FILES.includes(file));
  return [slow, { ...ordinary, files: exclusive, concurrency: 1, isolated: true },
    { ...ordinary, files: ordinary.files.filter(file => !NPM_INTEL_CONTENTION_FILES.includes(file)), concurrency: 2 },
    isolated];
}

export function intelTestGroups(batch) {
  if (batch.slow)
    return ["workspace-production-entry.test.mjs", ...batch.files.filter(file => file !== "workspace-production-entry.test.mjs")].map(file => [file]);
  return batch.isolated ? batch.files.map(file => [file]) : [batch.files];
}
export function runIntelTestBatches(batches, { npmVerify, run, env = process.env, log = console.log, now = Date.now }) {
  let failed = false;
  if (npmVerify) log(`npm Intel file inventory: ${JSON.stringify(batches.flatMap(batch => batch.files))}`);
  for (const batch of batches) {
    log(`Intel ${version} test batch: ${batch.files.length} files, ${batch.timeout}ms, concurrency${batch.concurrency}; no skips`);
    const testEnv = { ...env };
    delete testEnv.HARA_INTEL_TEST_BUDGET;
    if (batch.slow) testEnv.HARA_INTEL_TEST_BUDGET = version;
    for (const group of intelTestGroups(batch)) {
      const started = now(), label = group.length === 1 ? group[0] : `${group.length} ordinary files`;
      log(`Intel test start: ${label}`);
      const code = run(["--import", "./test/setup-isolated-home.mjs", "--test", `--test-concurrency=${batch.concurrency}`,
        `--test-timeout=${batch.timeout}`, ...group.map(file => `test/${file}`)], testEnv);
      if (code !== 0 && !npmVerify) return code ?? 1;
      if (code !== 0) failed = true;
      log(npmVerify ? `Intel test completed: ${label}; ${now() - started}ms; exit ${code ?? 1}`
        : `Intel test completed: ${label}; ${now() - started}ms`);
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert(INTEL_BUDGET_RELEASES.includes(version), "temporary Intel budget needs an explicitly reviewed release");
  assert(process.platform === "darwin" && process.arch === "x64" && process.env.GITHUB_ACTIONS === "true", "Intel CI only");
  const args = process.argv.slice(2);
  assert(args.length === 0 || (args.length === 1 && args[0] === "--npm-intel-verify"), "unsupported Intel test mode");
  const npmVerify = args[0] === "--npm-intel-verify";
  const run = (args, env, keepGoing = false) => {
    const result = spawnSync(process.execPath, args, { env, stdio: "inherit" });
    if (result.error && !keepGoing) throw result.error;
    return result.status ?? 1;
  };
  const preflight = args => { const code = run(args, process.env); if (code !== 0) process.exit(code); };
  // Same build, feedback evaluation, isolation and assertions as npm test. Heavy durable migration
  // fixtures must not contend with each other on Intel's virtual disk. Keep ordinary concurrency4.
  preflight(["node_modules/typescript/bin/tsc"]);
  preflight(["scripts/normalize-dist-modes.mjs"]); preflight(["scripts/check-local-bin-link.mjs"]);
  preflight(["scripts/evaluate-feedback-traces.mjs"]);
  const files = readdirSync("test").filter(file => file.endsWith(".test.mjs")).sort();
  const batches = npmVerify ? npmIntelTestBatches(files) : intelTestBatches(files);
  process.exitCode = runIntelTestBatches(batches, { npmVerify, run: (args, env) => run(args, env, npmVerify) });
}
