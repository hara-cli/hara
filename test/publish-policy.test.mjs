import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseNpmReleaseWorkflow } from "./helpers/npm-release-workflow.mjs";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const ci = read("../.github/workflows/ci.yml");
const publishing = read("../.github/workflows/publish-npm.yml");
const publisher = read("../.github/scripts/verify_npm_release.py");

function workflowJob(workflow, name) {
  const lines = workflow.split("\n");
  const start = lines.indexOf(`  ${name}:`);
  assert.ok(start >= 0, `workflow must define ${name}`);
  const next = lines.findIndex((line, index) => index > start && /^  [A-Za-z0-9_-]+:\s*$/.test(line));
  return lines.slice(start + 1, next < 0 ? undefined : next).join("\n");
}

function commandStep(job, command) {
  const steps = job.split(/^      - /m).slice(1);
  const matches = steps.filter((step) => step.split("\n").some((line) => line.trim() === `run: ${command}`));
  assert.equal(matches.length, 1, `workflow must run ${command} in one unambiguous step`);
  return matches[0];
}

test("full CI tests and the package smoke cover the exact pinned npm publication toolchain", () => {
  const build = workflowJob(ci, "build-test"), pack = workflowJob(publishing, "pack"), publish = workflowJob(publishing, "publish");
  const nodeVersion = /^          node-version: "(\d+\.\d+\.\d+)"$/m.exec(publish)?.[1];
  const packNode = /^          node-version: "(\d+\.\d+\.\d+)"$/m.exec(pack)?.[1];
  const npmVersion = /^          npm install --global --ignore-scripts --no-audit --no-fund npm@(\d+\.\d+\.\d+)$/m.exec(pack)?.[1];
  assert.ok(nodeVersion && npmVersion, "publication Node and npm versions must be exact pins");
  assert.equal(packNode, nodeVersion, "the pack and publishing jobs must use the same Node");
  assert.ok(pack.includes('[[ "$npm_version" == "' + npmVersion + '" ]]'), "the pack step checks the installed npm version");
  assert.ok(publisher.includes('node.stdout.strip() == b"v' + nodeVersion + '"'), "the publisher independently checks Node");
  assert.ok(publisher.includes('"--no-fund", "npm@' + npmVersion + '"'), "the publisher installs the same npm pin in isolation");
  assert.ok(publisher.includes('result.stdout.strip() == b"' + npmVersion + '"'), "the publisher checks the installed npm version");
  assert.match(nodeVersion, /^24\./u, "the publication-class Node 24 lane remains explicit");
  const matrix = /^        node: (\[[^\n]+\])$/m.exec(build)?.[1];
  assert.ok(matrix, "the complete-suite job must declare its Node matrix");
  const nodes = JSON.parse(matrix);
  assert.deepEqual(nodes, ["22.23.1", nodeVersion], "keep the minimum runtime and the exact publication pin");
  assert.match(build, /^    runs-on: ubuntu-latest$/m, "npm bootstrap is scoped to the disposable runner");
  assert.match(build, /^          node-version: \$\{\{ matrix\.node \}\}$/m);
  const bootstrapCommand = `npm install --global npm@${npmVersion}`;
  const bootstrap = commandStep(build, bootstrapCommand);
  assert.ok(bootstrap.split("\n").includes(`        if: \${{ matrix.node == '${nodeVersion}' }}`),
    "only the exact publication Node lane receives its pinned npm");
  assert.doesNotMatch(bootstrap, /^\s*continue-on-error:/m);
  const full = commandStep(build, "npm test");
  const smokeCommand = 'node scripts/npm-package-smoke.mjs --cache "$(npm config get cache)"';
  const smoke = commandStep(build, smokeCommand);
  for (const step of [commandStep(build, "npm ci"), full, smoke]) {
    assert.doesNotMatch(step, /^\s*(?:if|continue-on-error):/m, "install, full suite and artifact gate cannot be optional");
  }
  assert.ok(build.indexOf("node-version: ${{ matrix.node }}") < build.indexOf(`run: ${bootstrapCommand}`));
  assert.ok(build.indexOf(`run: ${bootstrapCommand}`) < build.indexOf("run: npm ci"));
  assert.ok(build.indexOf("run: npm ci") < build.indexOf("run: npm test"));
  assert.ok(build.indexOf("run: npm test") < build.indexOf(`run: ${smokeCommand}`),
    "the actual isolated npm artifact gate follows the full suite on the publication toolchain");
});

test("npm publication waits for admission, reusable CI and the verified pack from an eligible tag push", () => {
  assert.match(ci, /^on:\n  workflow_call:/m);
  assert.match(publishing, /^on:\n  push:\n    tags: \["v\*", "!v1\.3\.1"\]\n\npermissions:/m);
  assert.doesNotMatch(publishing, /^  workflow_dispatch:/m);
  const verify = workflowJob(publishing, "verify");
  const pack = workflowJob(publishing, "pack");
  assert.match(verify, /^    needs: admit$/m);
  assert.match(verify, /^    uses: \.\/\.github\/workflows\/ci\.yml$/m);
  assert.match(verify, /^    with:\n      npm_native_verify: true$/m);
  assert.doesNotMatch(verify, /^    if:|continue-on-error:\s*true/m, "verification cannot be optional");
  assert.match(pack, /^    needs: \[admit, verify\]$/m);
  assert.doesNotMatch(pack, /^    if:|continue-on-error:\s*true/m);
  const publish = workflowJob(publishing, "publish");
  assert.match(publish, /^    needs: \[admit, verify, pack\]$/m);
  assert.match(publish, /^    if: \$\{\{ success\(\) && github\.event_name == 'push' && needs\.verify\.result == 'success' && needs\.pack\.result == 'success' \}\}$/m);
  for (const job of ["build-test", "legacy-runtime-message", "windows-runtime", "complete-default-suite", "docker-runtime", "standalone-runtime"]) {
    assert.doesNotMatch(workflowJob(ci, job), /^    if:|continue-on-error:\s*true/m, `${job} must remain a required check`);
  }
});

function assertNpmPublishPermissions(workflow) {
  const { jobs, permissions } = parseNpmReleaseWorkflow(workflow);
  assert.deepEqual(permissions, { contents: "read" });
  assert.deepEqual(Object.keys(jobs).sort(), ["admit", "pack", "publish", "verify"]);
  for (const job of ["admit", "pack"]) {
    assert.equal(jobs[job].permissions, undefined, job + " must inherit workflow read-only permissions");
  }
  assert.deepEqual(jobs.verify.permissions, { contents: "read" });
  assert.deepEqual(jobs.publish.permissions, { actions: "read", contents: "read", "id-token": "write" });
}

test("Trusted Publishing stays in publish-npm while admission, pack, and reusable verification remain read-only", () => {
  assertNpmPublishPermissions(publishing);
  assert.doesNotMatch(workflowJob(publishing, "verify"), /secrets:\s*inherit/);
  const publish = workflowJob(publishing, "publish");
  assert.match(publish, /run: python3 -I -B control\/\.github\/scripts\/verify_npm_release\.py publish/);
  assert.match(publisher, /required = \("ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"\)/);
  assert.match(publisher, /"pre-existing npm configuration or credentials"/);
  assert.match(publisher, /REGISTRY = "https:\/\/registry\.npmjs\.org\/"/);
  assert.match(publisher, /npm_command\(command \+ \["publish", str\(tar\), "--ignore-scripts", "--registry", REGISTRY\]/);
  assert.doesNotMatch(ci, /npm publish|id-token:\s*write/);
});

test("a write-all override in the npm pack job is rejected", () => {
  for (const line of ["permissions: write-all", '"permissions": write-all']) {
    const changed = publishing.replace("  pack:\n", "  pack:\n    " + line + "\n");
    assert.notEqual(changed, publishing);
    assert.throws(() => assertNpmPublishPermissions(changed), /pack must inherit workflow read-only permissions/);
  }
});

test("Windows verification exercises package isolation and native worktree path contracts", () => {
  const windows = workflowJob(ci, "windows-runtime");
  assert.match(windows, /node scripts\/windows-ci-tests\.mjs/);
  const contracts = readFileSync(new URL("../scripts/windows-ci-tests.mjs", import.meta.url), "utf8");
  assert.match(contracts, /"test\/npm-package-smoke\.test\.mjs"/);
  assert.match(contracts, /"test\/agent-worktree-registration\.test\.mjs"/);
  assert.match(windows, /node scripts\/npm-package-smoke\.mjs/);
  assert.match(windows, /node scripts\/standalone-pi-runtime-smoke\.mjs dist\/bin\/hara\.exe/);
  assert.doesNotMatch(windows, /continue-on-error:\s*true/);
});
