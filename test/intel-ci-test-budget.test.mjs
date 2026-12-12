import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { INTEL_SLOW_FILES, NATIVE_CONTENTION_FILES, usesIntelBudget, intelCaseTimeout, intelTestBatches, intelTestGroups, npmIntelTestBatches, runIntelTestBatches } from "../scripts/intel-ci-test-budget.mjs";
import { nativeTestBatches, strictNativeTestBatches, runNativeTestGroups } from "../scripts/native-ci-tests.mjs";

test("temporary slow budgets require the exact Intel CI platform, matching flag and reviewed release", () => {
  for (const release of ["1.0.1", "1.0.2", "1.2.0", "1.3.0", "1.3.1", "1.3.2"]) {
    const allowed = { platform: "darwin", arch: "x64", release, env: { GITHUB_ACTIONS: "true", HARA_INTEL_TEST_BUDGET: release } };
    assert.equal(usesIntelBudget(allowed), true, `${release} is an explicitly reviewed Intel budget release`);
    assert.equal(intelCaseTimeout(5000, 30000, allowed), 30000);
  }
  const approved = { platform: "darwin", arch: "x64", release: "1.3.0", env: { GITHUB_ACTIONS: "true", HARA_INTEL_TEST_BUDGET: "1.3.0" } };
  assert.equal(intelCaseTimeout(5000, 30000, approved), 30000);
  const nextUnreviewed = { release: "1.3.3", env: { GITHUB_ACTIONS: "true", HARA_INTEL_TEST_BUDGET: "1.3.3" } };
  for (const changed of [{ platform: "linux" }, { arch: "arm64" }, { release: "1.0.3" }, { release: "1.0.1" }, nextUnreviewed, { env: {} }, { env: { ...approved.env, GITHUB_ACTIONS: "false" } }]) {
    assert.equal(usesIntelBudget({ ...approved, ...changed }), false);
    assert.equal(intelCaseTimeout(5000, 30000, { ...approved, ...changed }), 5000);
  }
  assert.ok(INTEL_SLOW_FILES.includes("workspace-onboarding.test.mjs"));
});
test("Intel batching runs every original test exactly once and only measured slow files receive extra time", () => {
  const files = readdirSync(new URL(".", import.meta.url)).filter(file => file.endsWith(".test.mjs")).sort();
  const [slow, normal, isolated] = intelTestBatches(files);
  assert.equal(normal.timeout, 120000); assert.equal(slow.timeout, 300000);
  assert.equal(normal.concurrency, 4); assert.equal(slow.concurrency, 1);
  assert.deepEqual([...normal.files, ...slow.files, ...isolated.files].sort(), files);
  assert.deepEqual([...slow.files].sort(), [...INTEL_SLOW_FILES].sort());
  assert.deepEqual([...isolated.files].sort(), [...NATIVE_CONTENTION_FILES].sort());
  assert.equal(isolated.timeout, 120000); assert.equal(isolated.concurrency, 1);
  assert.equal(isolated.slow, false, "isolating fixtures must not enable the extended Intel case budgets");
  assert.equal(isolated.isolated, true);
  assert.deepEqual([slow, normal, isolated].flatMap(intelTestGroups).flat().sort(), files,
    "the actual runner groups must execute every file once, without inserting the first legacy file into an isolated batch");
  assert(isolated.files.every(file => intelTestGroups(isolated).some(group => group.length === 1 && group[0] === file)));
  assert.throws(() => intelTestBatches(files.filter(file => file !== INTEL_SLOW_FILES[0])), /missing/);
  assert.throws(() => intelTestBatches(files.filter(file => file !== NATIVE_CONTENTION_FILES[0])), /missing/);
  assert.throws(() => intelTestBatches([...files, files[0]]), /duplicate/);
  for (const name of ["ci.yml", "release.yml"]) {
    const workflow = readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
    if (name === "ci.yml") {
      assert.match(workflow, /exec node scripts\/native-ci-tests\.mjs\n/);
      assert.match(workflow, /npm_native_verify:\s+type: boolean\s+default: false/);
      assert.match(workflow, /NPM_INTEL_VERIFY: .*inputs\.npm_native_verify && matrix\.os == 'macos-15-intel'/);
      assert.match(workflow, /inputs\.npm_native_verify && 90 \|\| 75/);
    } else {
      assert.match(workflow, /run: node scripts\/native-ci-tests\.mjs/);
      assert.doesNotMatch(workflow, /--npm-intel-verify/);
    }
    assert.doesNotMatch(workflow, /continue-on-error/);
    assert.match(workflow, /run: npm test/);
  }
  const runner = readFileSync(new URL("../scripts/intel-ci-test-budget.mjs", import.meta.url), "utf8");
  assert.match(runner, /\["workspace-production-entry\.test\.mjs",/);
  assert.match(runner, /batch\.slow[\s\S]*?\.map\(file => \[file\]\)/);
});
test("real ARM64 full suite precedes tag and keeps original file/case deadlines, isolation and all files", () => {
  const files = readdirSync(new URL(".", import.meta.url)).filter(file => file.endsWith(".test.mjs")).sort();
  const batches = nativeTestBatches(files,"arm64");
  assert.deepEqual(batches.flatMap(batch=>batch.files).sort(),files);
  assert(batches.every(batch=>batch.timeout===120000));assert.equal(batches[0].concurrency,1);assert.equal(batches[1].concurrency,4);
  assert.equal(batches[2].concurrency, 1);assert.equal(batches[2].isolated, true);
  for (const file of ["legacy-startup.test.mjs", "legacy-startup-pi.test.mjs", "legacy-startup-rollback.test.mjs"])
    assert(batches[0].files.includes(file), `legacy-startup scenarios stay serialized as durable fixtures: ${file}`);
  for (const file of ["legacy-copy-roundtrip.test.mjs", "legacy-copy-roundtrip-manual-a.test.mjs", "legacy-copy-roundtrip-manual-b.test.mjs"])
    assert(batches[0].files.includes(file), `legacy copy roundtrip scenarios stay serialized as durable fixtures: ${file}`);
  assert.deepEqual(nativeTestBatches(files,"x64"),intelTestBatches(files));
  assert.throws(()=>nativeTestBatches(files,"ia32"),/architecture/);
  const workflow=readFileSync(new URL("../.github/workflows/ci.yml",import.meta.url),"utf8");
  assert.match(workflow,/push:\s*branches: \[main\]/);assert.match(workflow,/if: \$\{\{ startsWith\(matrix.os, 'macos-'\) \}\}/);
  assert.match(workflow,/os: macos-15\s+target: bun-darwin-arm64/);assert.match(workflow,/os: macos-15-intel\s+target: bun-darwin-x64-baseline/);
  const runner=readFileSync(new URL("../scripts/native-ci-tests.mjs",import.meta.url),"utf8");
  assert.match(runner,/delete env\.HARA_INTEL_TEST_BUDGET/);assert.match(runner,/\.\/test\/setup-isolated-home\.mjs/);
  assert.doesNotMatch(runner,/--test-skip-pattern|--test-name-pattern|continue-on-error|\.retry\(/);
});
test("strict native candidate mode isolates every durable fixture with the original 120s deadlines on both Macs", () => {
  const files = readdirSync(new URL(".", import.meta.url)).filter(file => file.endsWith(".test.mjs")).sort();
  for (const arch of ["arm64", "x64"]) {
    const batches = strictNativeTestBatches(files, arch);
    assert.deepEqual(batches.flatMap(batch => batch.files).sort(), files);
    assert(batches.every(batch => batch.timeout === 120000));
    assert.equal(batches[0].concurrency, 1); assert.equal(batches[2].concurrency, 1);
    for (const file of [...INTEL_SLOW_FILES, ...NATIVE_CONTENTION_FILES]) {
      const batch = batches.find(batch => batch.files.includes(file));
      assert(batch.slow || batch.isolated, `durable fixture must not compete: ${file}`);
    }
  }
  const runner = readFileSync(new URL("../scripts/native-ci-tests.mjs", import.meta.url), "utf8");
  assert.match(runner, /process\.arch === "x64" && !strict/);
  assert.match(runner, /delete env\.HARA_INTEL_TEST_BUDGET/);
  assert.throws(() => strictNativeTestBatches(files, "ia32"), /architecture/);
});
test("a failed native group preserves all later groups and the final exit remains nonzero", () => {
  const batches = [{ slow: true, files: ["a.test.mjs", "b.test.mjs"], timeout: 120000, concurrency: 1 },
    { files: ["c.test.mjs", "d.test.mjs"], timeout: 120000, concurrency: 4 },
    { isolated: true, files: ["e.test.mjs"], timeout: 120000, concurrency: 1 }];
  for (const failure of [1, null]) {
    const seen = [], messages = [], env = { SYNTHETIC: "only" };
    const code = runNativeTestGroups(batches, "x64", { env, log: text => messages.push(text),
      run: (args, passedEnv) => { assert.equal(passedEnv, env); seen.push(args); return seen.length === 1 ? failure : 0; } });
    assert.equal(code, 1); assert.equal(seen.length, 4);
    assert.deepEqual(seen.flatMap(args => args.filter(arg => arg.startsWith("test/"))), batches.flatMap(batch => batch.files.map(file => `test/${file}`)));
    assert(seen.every(args => args.includes("--test-timeout=120000")));
    assert.match(messages.at(-1), /1 failed groups/);
  }
  assert.equal(runNativeTestGroups(batches, "arm64", { run: () => 0, log: () => {} }), 0);
});

test("partitioned fixtures retain their original CI budget family and native isolation", () => {
  const files = readdirSync(new URL(".", import.meta.url)).filter(file => file.endsWith(".test.mjs")).sort();
  const inheritedSlow = ["workspace-model-context-flow.test.mjs", "workspace-model-context-handoff.test.mjs", "workspace-model-context-ledger.test.mjs", "workspace-production-flow.test.mjs", "workspace-production-create.test.mjs", "workspace-production-create-refusal.test.mjs", "workspace-production-loopback.test.mjs", "workspace-onboarding-policy.test.mjs", "workspace-claude-auth-outcome-drift.test.mjs", "workspace-folder-lookup-separate.test.mjs", "workspace-folder-lookup-sources.test.mjs", "workspace-reply-output-wire-errors.test.mjs", "workspace-reply-output-wire-crash.test.mjs", "agy-workspace-rpc-schedules.test.mjs"];
  const native = ["agent-runtime-expanded-integration.test.mjs", "agent-runtime-expanded-cursor-integration.test.mjs", "agent-runtime-expanded-grok-integration.test.mjs", "runtime-permission-process.test.mjs", "runtime-permission-process-enforcement.test.mjs", "workspace-codex-budget-reset.test.mjs", "workspace-codex-budget-usage.test.mjs", "workspace-codex-budget-ceiling.test.mjs", "workspace-codex-budget-recovery.test.mjs", "workspace-codex-budget-busy.test.mjs", "workspace-codex-persistent-session.test.mjs", "workspace-codex-standing-context.test.mjs", "workspace-codex-colleague-fastpath.test.mjs", "workspace-governance-c-lite-native-a.test.mjs", "workspace-governance-c-lite-native-b.test.mjs", "workspace-governance-c-lite-native-write.test.mjs", "workspace-local-channels-native.test.mjs", "workspace-question-decisions-recovery.test.mjs", "workspace-folder-access-memory.test.mjs"];
  for (const file of inheritedSlow) assert.ok(INTEL_SLOW_FILES.includes(file), `parent budget family missing: ${file}`);
  for (const file of native) assert.ok(NATIVE_CONTENTION_FILES.includes(file), `native isolation missing: ${file}`);
  for (const arch of ["arm64", "x64"]) {
    const batches = strictNativeTestBatches(files, arch);
    for (const file of [...inheritedSlow, ...native]) {
      const batch = batches.find(row => row.files.includes(file));
      assert.equal(batch.timeout, 120000, `strict deadline unchanged: ${file}`);
      assert.equal(batch.concurrency, 1, `native/durable partition remains serial: ${file}`);
    }
    assert.deepEqual(batches.flatMap(row => row.files).sort(), files);
  }
});


test("npm Intel verify schedules the entire suite once and continues to collect failures without widening deadlines", () => {
  const files = readdirSync(new URL(".", import.meta.url)).filter(file => file.endsWith(".test.mjs")).sort();
  const batches = npmIntelTestBatches(files);
  const [slow, originalOrdinary, isolated] = intelTestBatches(files);
  assert.deepEqual(batches.map(batch => [batch.files.length, batch.concurrency, batch.timeout]),
    [[slow.files.length, 1, 300000], [5, 1, 120000], [originalOrdinary.files.length - 5, 2, 120000],
      [isolated.files.length, 1, 120000]]);
  assert.ok(batches[1].files.includes("workspace-codex-session-fencing.test.mjs"));
  assert.deepEqual(batches.flatMap(batch => batch.files).sort(), files);
  const logs = [];
  const calls = [];
  const run = (args, env) => {
    calls.push({ args, extendedBudget: Boolean(env.HARA_INTEL_TEST_BUDGET) });
    return calls.length === slow.files.length + 1 ? 9 : 0;
  };
  const env = { HARA_INTEL_TEST_BUDGET: "stale" };
  assert.equal(runIntelTestBatches(batches, { npmVerify: true, env, run, log: row => logs.push(row) }), 1);
  assert.equal(calls.length, slow.files.length + 5 + 1 + isolated.files.length);
  assert.equal(calls.filter(call => call.extendedBudget).length, slow.files.length);
  assert.deepEqual(calls.flatMap(call => call.args.filter(arg => arg.startsWith("test/"))).sort(),
    files.map(file => `test/${file}`));
  assert(logs.some(row => row.endsWith("; exit 9")));
  assert.equal(runIntelTestBatches(intelTestBatches(files), { run: () => 9, log: () => {} }), 9);
});
