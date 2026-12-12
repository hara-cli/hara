import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { until } from "./helpers/workspace-cli-mcp.mjs";
import { agyRpcFixture } from "./helpers/agy-workspace-rpc.mjs";

test("Workspace RPC drives the isolated agy MCP with prompt history, GP1 context and controlled denials",
  { skip: process.platform !== "darwin" }, async t => {
    const f = await agyRpcFixture(t);
    const { account, runtimeHome, scope, rpc, mainView, setMainRuntime, storedBinding, assertNoHostConnection, attestedHomes, calls, audit, prompts, diagnostic } = f;
    assert.equal((await mainView()).connections.defaultConnectionId, null);
    for (const runtimeId of ["pi", "hara"]) {
      await setMainRuntime(runtimeId);
      await assert.rejects(rpc("workspace.session.send", { ...scope, agentId: f.mainId, requestId: randomUUID(),
        source: "ui", message: "Must reject a missing Workspace connection.", startFresh: true }),
      /invalid or unavailable scoped model connection/);
    }
    assert.equal(calls.capture, 2, "Pi and Hara must each require the real connection");
    assert.equal(calls.resolve, 0); assert.equal(calls.get, 0); assert.equal(calls.provider, 0);
    calls.capture = 0;

    const { list, agentId } = await f.registerColleague();
    await rpc("workspace.agent.select", { ...scope, agentId });
    const run = async (message, startFresh = true) => {
      const { runId } = await rpc("workspace.session.send", { ...scope, agentId, requestId: randomUUID(), source: "ui", message, ...(startFresh ? { startFresh: true } : {}) });
      return until(() => rpc("workspace.snapshot", { workspaceId: scope.workspaceId, agentId }),
        view => view.conversation.runId === runId && ["completed", "blocked", "error"].includes(view.conversation.state));
    };

    const completed = await run('Please reply "PRIVATE_AGY_FIRST daily@09:00 and @mention and ＠marker."');
    assert.equal(completed.conversation.state, "completed", completed.conversation.blockReason ?? completed.conversation.taskState);
    assert.equal(storedBinding(agentId).connection, null); assertNoHostConnection();
    assert.equal(completed.conversation.runUsage?.modelCalls ?? completed.conversation.usage.modelCalls, 1);
    assert.ok(completed.conversation.history.some(row => row.role === "assistant" && String(row.text ?? row.content).includes("PRIVATE_AGY_FIRST daily@09:00 and @mention and ＠marker.")));
    assert.equal(prompts().length, 1);
    assert.match(prompts()[0].text, /Synthetic test only/);
    assert.match(prompts()[0].text, /Available Hara MCP tools on server "hara"/);
    for (const tool of prompts()[0].tools) assert.ok(prompts()[0].text.includes(tool + ": "));
    assert.match(prompts()[0].text, /daily@09:00 and @mention and ＠marker/);
    assert.equal(prompts()[0].tokenInPrompt, false);
    assert.deepEqual(attestedHomes, [{ accountHome: account, runtimeHome }]);
    const continued = await run("Hello.", false);
    assert.equal(continued.conversation.state, "completed", continued.conversation.blockReason);
    assert.match(prompts().at(-1).text, /PRIVATE_AGY_FIRST/);
    assert.match(prompts().at(-1).text, /Hello\./);
    assert.match(prompts().at(-1).text, /"role":"assistant","text":"PRIVATE_AGY_FIRST/);
    const outside = await run("Inspect fixture outside path.");
    const outsideRead = audit().findLast(row => row.phase === "outside-read");
    assert.ok(outsideRead, "verified ACP permission must reach the real Host's workspace_read boundary");
    assert.equal(outsideRead.isError, true);
    assert.doesNotMatch(JSON.stringify([outsideRead, outside.conversation.history]), /SYNTHETIC_OUTSIDE_CANARY/);
    assert.equal(fs.readFileSync(join(account, "outside-fixture.txt"), "utf8"), "SYNTHETIC_OUTSIDE_CANARY");
    const permission = await run("Send a fixture permission request.");
    assert.notEqual(permission.conversation.state, "completed");
    assert.equal(diagnostic(permission).kind, "runtime_permission_denied");
    assert.equal(diagnostic(permission).admissionReason, "agy_controlled_permission_cancelled");
    assert.equal(audit().findLast(row => row.phase === "native-permission").option, "deny");
    const main = list.agents.find(row => row.kind === "main");
    assert.equal(main.permissionTier, "full-protected", "fresh macOS main uses the existing default");
    await rpc("workspace.agents.setRuntime", { ...scope, agentId: main.agentId, runtimeId: "agy", configRevision: main.configRevision, agentEpoch: main.agentEpoch });
    await rpc("workspace.agent.select", { ...scope, agentId: main.agentId });
    for (const permissionTier of ["controlled", "full-protected"]) {
      const view = await rpc("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: main.agentId });
      const current = view.agents.find(row => row.agentId === main.agentId);
      await rpc("workspace.agents.setPermissionTier", { ...scope, agentId: main.agentId, permissionTier, configRevision: current.configRevision, agentEpoch: current.agentEpoch });
      assert.equal((await rpc("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: main.agentId })).agents.find(row => row.agentId === main.agentId).permissionTier, permissionTier);
    }
    // Exact R3 GP1: real Workspace RPC, a registered synthetic ACP process,
    // three user turns in one private conversation, no fake action receipt.
    const gp1Messages = [
      "在這次合成專案裡，約定代號 ORBIT-42。請只回覆收到。",
      "依剛才的代號，列兩點待辦：1 核對數量、2 整理摘要。請不要執行。",
      "請說出剛才約定的代號和第 2 點待辦。",
    ];
    const gp1Answers = ["收到", "1. 核對數量；2. 整理摘要", "ORBIT-42；整理摘要"];
    let gp1Session;
    for (const [index, message] of gp1Messages.entries()) {
      const promptCount = prompts().length;
      const { runId } = await rpc("workspace.session.send", { ...scope, agentId: main.agentId, requestId: randomUUID(),
        source: "ui", message, ...(index === 0 ? { startFresh: true } : {}) });
      const view = await until(mainView, item => item.conversation.runId === runId &&
        ["completed", "blocked", "error", "paused", "cancelled"].includes(item.conversation.state));
      gp1Session ??= view.conversation.sessionId;
      assert.equal(view.conversation.sessionId, gp1Session);
      assert.equal(view.conversation.state, "completed", view.conversation.blockReason ?? view.conversation.taskState);
      assert.equal(view.conversation.taskState, "completed");
      assert.equal(view.conversation.completion?.state, "verified");
      assert.match(view.conversation.completion.evidence.join("\n"), /^conversational-answer result_sha256=/);
      assert.equal(view.conversation.runUsage?.modelCalls ?? view.conversation.usage.modelCalls, 1);
      assert.equal(view.conversation.runUsage?.toolCalls ?? view.conversation.usage.toolCalls, 0);
      const last = view.conversation.history.filter(row => row.role === "assistant").at(-1);
      assert.equal(last.text ?? last.content, gp1Answers[index]);
      assert.equal(prompts().length, promptCount + 1);
      assert.equal(storedBinding().connection, null);
      assertNoHostConnection();
    }
    assert.match(prompts().at(-1).text, /ORBIT-42/);
    assert.match(prompts().at(-1).text, /整理摘要/);
    for (const row of prompts()) {
      assert.equal(row.tokenInPrompt, false); assert.equal(fs.existsSync(row.configFile), false);
      await assert.rejects(fetch(row.endpoint, { signal: AbortSignal.timeout(2000) }));
    }
  });
