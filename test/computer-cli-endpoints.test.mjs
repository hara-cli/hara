import assert from "node:assert/strict";
import test from "node:test";
import { resolveComputerConnectOptions } from "../dist/computer/cli.js";

function endpoints(args = [], env = {}) {
  const { accountOrigin, webOrigin, region } = resolveComputerConnectOptions(args, env);
  return { accountOrigin, webOrigin, region };
}

const cn = {
  accountOrigin: "https://api.nanhara.tech", webOrigin: "https://app.nanhara.tech", region: "CN",
};
const global = {
  accountOrigin: "https://api.hara.run", webOrigin: "https://app.hara.run", region: "GLOBAL",
};

test("computer connect chooses the canonical CN Account and Cloud Web with --region", () => {
  for (const region of ["CN", "cn", "cN"]) assert.deepEqual(endpoints(["--region", region]), cn);
});

test("computer connect infers the CN region from the canonical Account origin", () => {
  assert.deepEqual(endpoints(["--account-origin", cn.accountOrigin]), cn);
  assert.deepEqual(endpoints([], { HARA_ACCOUNT_ORIGIN: cn.accountOrigin }), cn);
});

test("computer connect preserves the GLOBAL default and explicit GLOBAL region", () => {
  assert.deepEqual(endpoints(), global);
  for (const region of ["GLOBAL", "global", "GlObAl"]) assert.deepEqual(endpoints(["--region", region]), global);
  assert.deepEqual(endpoints(["--account-origin", global.accountOrigin]), global);
  assert.deepEqual(endpoints([], { HARA_ACCOUNT_ORIGIN: global.accountOrigin }), global);
  assert.deepEqual(endpoints([], { HARA_ACCOUNT_REGION: "GLOBAL" }), global);
});

test("computer connect region and origin flags take precedence over environment configuration", () => {
  assert.deepEqual(endpoints(["--region", "CN"], { HARA_ACCOUNT_REGION: "GLOBAL" }), cn);
  assert.deepEqual(endpoints([], { HARA_ACCOUNT_REGION: "CN" }), cn);
  assert.deepEqual(endpoints(["--region", "GLOBAL", "--account-origin", global.accountOrigin], {
    HARA_ACCOUNT_REGION: "CN", HARA_ACCOUNT_ORIGIN: cn.accountOrigin,
  }), global);
  assert.throws(() => endpoints(["--region", "GLOBAL"], { HARA_ACCOUNT_ORIGIN: cn.accountOrigin }),
    /COMPUTER_ORIGIN_INVALID/);
});

test("computer connect rejects the legacy CN Account alias before authorization", () => {
  for (const alias of ["https://api.hara.nanhara.tech", "https://API.HARA.NANHARA.TECH:443/",
    "https://api.hara.nanhara.tech.", "https://api.hara.nanhara.tech:444"]) {
    for (const region of [[], ["--region", "CN"], ["--region", "GLOBAL"]]) {
      assert.throws(() => endpoints([...region, "--account-origin", alias]), /COMPUTER_ORIGIN_INVALID/);
    }
    assert.throws(() => endpoints([], { HARA_ACCOUNT_ORIGIN: alias }), /COMPUTER_ORIGIN_INVALID/);
  }
});

test("computer connect does not permit a canonical service origin in the wrong region", () => {
  assert.throws(() => endpoints(["--region", "CN", "--account-origin", global.accountOrigin]), /COMPUTER_ORIGIN_INVALID/);
  assert.throws(() => endpoints(["--region", "GLOBAL", "--account-origin", cn.accountOrigin]), /COMPUTER_ORIGIN_INVALID/);
  assert.throws(() => endpoints(["--account-origin", cn.accountOrigin], { HARA_ACCOUNT_REGION: "GLOBAL" }),
    /COMPUTER_ORIGIN_INVALID/);
});

test("computer connect rejects missing, invalid or repeated region arguments", () => {
  for (const args of [["--region"], ["--region", ""], ["--region", "OTHER"], ["--region", " CN "],
    ["--region", "CN", "--region", "GLOBAL"], ["--region", "--label", "fixture"], ["--unknown", "CN"]]) {
    assert.throws(() => endpoints(args), /COMPUTER_ARGUMENTS_INVALID/);
  }
  assert.throws(() => endpoints([], { HARA_ACCOUNT_REGION: "OTHER" }), /COMPUTER_ARGUMENTS_INVALID/);
});

test("computer connect keeps the explicit Web override and existing opt-in loopback defaults", () => {
  assert.deepEqual(endpoints(["--region", "CN"], { HARA_CLOUD_WEB_ORIGIN: "https://fixture.example.test" }),
    { ...cn, webOrigin: "https://fixture.example.test" });
  assert.deepEqual(endpoints(["--region", "GLOBAL"], { HARA_CLOUD_WEB_ORIGIN: "https://global-fixture.example.test" }),
    { ...global, webOrigin: "https://global-fixture.example.test" });
  const local = { accountOrigin: "http://127.0.0.1:7200", webOrigin: "http://127.0.0.1:5174", region: "CN" };
  const env = { HARA_ALLOW_INSECURE_LOOPBACK: "1" };
  assert.deepEqual(endpoints([], env), local);
  assert.deepEqual(endpoints(["--region", "GLOBAL"], env), { ...local, region: "GLOBAL" });
  assert.deepEqual(endpoints(["--account-origin", "http://localhost:7301"], env),
    { ...local, accountOrigin: "http://localhost:7301" });
  assert.throws(() => endpoints(["--account-origin", local.accountOrigin]), /COMPUTER_ORIGIN_INVALID/);
  assert.deepEqual(endpoints(["--region", "CN", "--account-origin", cn.accountOrigin], env), cn);
});

test("computer connect resolution preserves its label and credential audience/issuer configuration", () => {
  const options = resolveComputerConnectOptions(["--region", "CN", "--label", "Fixture"], {
    HARA_ACCOUNT_AUTH_ISSUER: cn.accountOrigin, HARA_ACCOUNT_COMPUTER_AUDIENCE: "fixture-computer",
  });
  assert.equal(options.label, "Fixture");
  assert.equal(options.issuer, cn.accountOrigin);
  assert.equal(options.audience, "fixture-computer");
  assert.throws(() => resolveComputerConnectOptions([], {
    HARA_ACCOUNT_COMPUTER_AUDIENCE: "fixture-other", HARA_ACCOUNT_AUTH_AUDIENCE: "fixture-other",
  }), /COMPUTER_CREDENTIAL_INVALID/);
});
