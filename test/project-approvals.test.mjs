import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  projectApprovalPolicy,
  projectApprovalScope,
} from "../dist/security/project-approvals.js";
import { runAgent } from "../dist/agent/loop.js";
import { fixtureVolume, simulateStartupVolume } from "./helpers/project-volume-fixture.mjs";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "hara-project-approval-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const nested = join(project, "packages", "app");
  mkdirSync(home);
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(project, "package.json"), "{}\n");
  return { root, home, project, nested };
}

test("project approval scopes match project-level operation families and stay credential-free", () => {
  const { root, project, nested } = fixture();
  try {
    const bashA = projectApprovalScope("bash", { command: "npm test" }, nested);
    const bashB = projectApprovalScope("bash", { command: "npm test" }, project);
    const bashOther = projectApprovalScope("bash", { command: "npm run build" }, project);
    const bashEnvironment = projectApprovalScope("bash", { command: "NODE_ENV=test npm test" }, project);
    assert.equal(bashA.key, bashB.key, "subdirectory cwd preserves the project Bash scope");
    assert.equal(bashA.key, bashOther.key, "another Bash command reuses the project category grant");
    assert.equal(bashA.key, bashEnvironment.key, "operation parameters do not fracture a project category grant");
    assert.match(bashA.summary, /Bash commands for this project/);

    const pythonA = projectApprovalScope("python", { code: "print('one')" }, project);
    const pythonB = projectApprovalScope("python", { code: "print('two')" }, nested);
    assert.equal(pythonA.key, pythonB.key, "the UI explicitly grants the project's Python operation family");
    assert.match(pythonA.summary, /Python execution for this project/);

    const tempA = projectApprovalScope("write_file", { path: ".tmp/a.txt", content: "a" }, project);
    const tempB = projectApprovalScope("edit_file", { path: ".tmp/b.txt", old_string: "b", new_string: "c" }, project);
    const log = projectApprovalScope("write_file", { path: "logs/a.txt", content: "a" }, project);
    assert.equal(tempA.key, tempB.key, "write and edit share the project file-change scope");
    assert.equal(tempA.key, log.key, "paths and content do not fracture the project file-change grant");

    const sourceA = projectApprovalScope("write_file", { path: "src/a.ts", content: "SECRET_A" }, project);
    const sourceB = projectApprovalScope("edit_file", { path: "src/b.ts", old_string: "x", new_string: "SECRET_B" }, project);
    const patch = projectApprovalScope("apply_patch", { patch: "SECRET_PATCH" }, project);
    assert.equal(sourceA.key, sourceB.key, "ordinary file changes share one explicit project category");
    assert.equal(sourceA.key, patch.key, "patch and file editors share the same category grant");
    const manyFieldsA = Object.fromEntries(Array.from({ length: 1_001 }, (_, index) => [`field${index}`, index]));
    const manyFieldsB = { ...manyFieldsA, field1000: "changed" };
    assert.equal(
      projectApprovalScope("scoped_exec", manyFieldsA, project).key,
      projectApprovalScope("scoped_exec", manyFieldsB, project).key,
      "request IDs and other operation arguments do not create one-off grants",
    );
    assert.notEqual(
      projectApprovalScope("scoped_exec", manyFieldsA, project).key,
      projectApprovalScope("other_exec", manyFieldsA, project).key,
      "different tool categories remain independent",
    );
    for (const scope of [bashA, bashOther, bashEnvironment, pythonA, tempA, log, sourceA, sourceB, patch]) {
      assert.match(scope.key, /^v1:[a-f0-9]{64}$/);
      assert.doesNotMatch(scope.key, /npm|SECRET|src|project/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("project approvals persist privately and never store commands or tool input", () => {
  const { root, home, project } = fixture();
  try {
    const scope = projectApprovalScope("bash", {
      command: "deploy --token DO_NOT_PERSIST_THIS_SECRET",
    }, project);
    const first = projectApprovalPolicy(project, home);
    assert.equal(first.has(scope.key), false);
    first.remember(scope.key);
    assert.equal(first.has(scope.key), true);
    assert.equal(projectApprovalPolicy(project, home).has(scope.key), true, "a new session inherits the project grant");

    const store = join(home, ".hara", "project-approvals.json");
    const text = readFileSync(store, "utf8");
    assert.doesNotMatch(text, /deploy|token|DO_NOT_PERSIST_THIS_SECRET/);
    assert.equal(text.includes(project), false, "the store keeps an opaque project identity, not its path");
    if (process.platform !== "win32") assert.equal(statSync(store).mode & 0o777, 0o600);

    const unsafeHomePolicy = projectApprovalPolicy(home, home);
    assert.equal(unsafeHomePolicy.has(scope.key), false);
    assert.throws(
      () => unsafeHomePolicy.remember(scope.key),
      /unavailable|allowed once/,
      "Home itself can never become a remembered project-execution scope",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("remembered approval survives dev renumbering only with the original volume UUID", { skip: typeof process.getuid !== "function" }, t => {
  const { root, project, home } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  simulateStartupVolume(t, root);
  const { key, legacyKey } = projectApprovalScope("bash", {}, project);
  assert.notEqual(key, legacyKey);
  projectApprovalPolicy(project, home).remember(key);
  const path = join(home, ".hara", "project-approvals.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  const pinned = state.projects[0];
  assert.equal(pinned.volumeId, fixtureVolume);
  function store(project) { writeFileSync(path, JSON.stringify({ ...state, projects: [project] })); }
  store({ ...pinned, dev: pinned.dev + 1 });
  assert.equal(projectApprovalPolicy(project, home).has(key, legacyKey), true);
  store({ ...pinned, volumeId: "apfs:7ffa928d-1ac5-4cc7-be23-2c1b4acba982" });
  assert.equal(projectApprovalPolicy(project, home).has(key, legacyKey), false);
  const { volumeId, ...unversioned } = pinned;
  unversioned.grants = [{ ...pinned.grants[0], key: legacyKey }];
  store(unversioned);
  assert.equal(projectApprovalPolicy(project, home).has(key, legacyKey), true);
  store({ ...unversioned, dev: unversioned.dev + 1 });
  assert.equal(projectApprovalPolicy(project, home).has(key, legacyKey), false);
});

test("a replaced project directory cannot inherit the previous inode's grants", () => {
  const { root, home, project } = fixture();
  try {
    const scope = projectApprovalScope("python", { code: "print('safe')" }, project);
    projectApprovalPolicy(project, home).remember(scope.key);
    const retired = `${project}-retired`;
    renameSync(project, retired);
    mkdirSync(project);
    writeFileSync(join(project, "package.json"), "{}\n");
    const replacementScope = projectApprovalScope("python", { code: "print('safe')" }, project);
    assert.notEqual(replacementScope.key, scope.key, "a live session also observes the replaced directory identity");
    assert.equal(
      projectApprovalPolicy(project, home).has(scope.key),
      false,
      "the private store additionally binds the directory identity",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an open approval policy does not use either key after losing its project volume", {skip:typeof process.getuid!=="function"},t=>{
  const {root,home,project}=fixture();
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const devices=simulateStartupVolume(t,root);
  const anchor="/System/Volumes/Data";
  const dev=fs.lstatSync(root,{bigint:true}).dev;
  devices.set(anchor,dev+1n);
  const legacy=projectApprovalScope("bash",{},project);
  projectApprovalPolicy(project,home).remember(legacy.key);
  devices.delete(anchor);
  const python=projectApprovalScope("python",{},project);
  projectApprovalPolicy(project,home).remember(python.key);
  const open=projectApprovalPolicy(project,home);
  const bash=projectApprovalScope("bash",{},project);
  assert.equal(open.has(bash.key,bash.legacyKey),true);
  assert.equal(open.has(python.key),true);
  const path=join(home,".hara","project-approvals.json");
  const before=readFileSync(path,"utf8");
  devices.set(anchor,dev+1n);
  const scope=projectApprovalScope("bash",{},project);
  assert.equal(open.has(scope.key,scope.legacyKey),false);
  assert.equal(open.has(python.key),false);
  assert.throws(()=>open.remember(scope.key),/identity changed/);
  const reopened=projectApprovalPolicy(project,home);
  assert.equal(reopened.has(scope.key,scope.legacyKey),false);
  assert.throws(()=>reopened.remember(scope.key),/volume identity unavailable/);
  assert.equal(readFileSync(path,"utf8"),before);
});

test("remembered approvals preserve full-width native file IDs on the same project", t => {
  const { root, project, home } = fixture();
  const canonical = fs.realpathSync.native(project);
  let inode = 9007199254740992n;
  const original = fs.lstatSync;
  const mock = t.mock.method(fs, "lstatSync", (name, options) => {
    const observed = original(name, options);
    if (name === canonical && options?.bigint) observed.ino = inode;
    return observed;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); rmSync(root, { recursive: true, force: true }); });
  const first = projectApprovalScope("bash", {}, project);
  projectApprovalPolicy(project, home).remember(first.key);
  assert.equal(projectApprovalPolicy(project, home).has(first.key), true);
  const stored = JSON.parse(readFileSync(join(home, ".hara", "project-approvals.json"), "utf8"));
  assert.equal(stored.projects[0].ino, "9007199254740992");
  inode += 1n;
  assert.notEqual(projectApprovalScope("bash", {}, project).key, first.key);
  assert.equal(projectApprovalPolicy(project, home).has(first.key), false);
});

test("a corrupt approval store fails closed and is never silently overwritten", () => {
  const { root, home, project } = fixture();
  try {
    mkdirSync(join(home, ".hara"));
    const store = join(home, ".hara", "project-approvals.json");
    writeFileSync(store, "{not-json", { mode: 0o600 });
    const scope = projectApprovalScope("python", { code: "print('safe')" }, project);
    const policy = projectApprovalPolicy(project, home);
    assert.equal(policy.has(scope.key), false);
    assert.throws(() => policy.remember(scope.key), /unavailable|allowed once/);
    assert.equal(readFileSync(store, "utf8"), "{not-json");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the agent reuses one accepted project operation family across different inputs", async () => {
  const { root, project } = fixture();
  const accepted = new Set();
  const policy = {
    has: (key) => accepted.has(key),
    remember: (key) => accepted.add(key),
  };
  const inputs = [{ target: "one" }, { target: "one" }, { target: "two" }];
  let providerTurn = 0;
  let executions = 0;
  let confirmations = 0;
  const provider = {
    id: "approval-scope-provider",
    model: "approval-scope-model",
    async turn() {
      if (providerTurn < inputs.length) {
        const input = inputs[providerTurn];
        providerTurn += 1;
        return {
          text: "",
          toolUses: [{ id: `tool-${providerTurn}`, name: "scoped_exec", input }],
          stop: "tool_use",
        };
      }
      return { text: "done", toolUses: [], stop: "end" };
    },
  };
  try {
    const outcome = await runAgent([{ role: "user", content: "run scoped actions" }], {
      provider,
      ctx: { cwd: project },
      approval: "suggest",
      confirm: async () => {
        confirmations += 1;
        return "always";
      },
      autoApprove: new Set(),
      projectApprovals: policy,
      extraTools: [{
        name: "scoped_exec",
        description: "test-only scoped execution",
        input_schema: {
          type: "object",
          properties: { target: { type: "string" } },
          required: ["target"],
        },
        kind: "exec",
        async run() {
          executions += 1;
          return "ok";
        },
      }],
      quiet: true,
    });
    assert.equal(outcome.status, "completed");
    assert.equal(executions, 3);
    assert.equal(confirmations, 1, "different request parameters reuse the explicit project category grant");
    assert.equal(accepted.size, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
