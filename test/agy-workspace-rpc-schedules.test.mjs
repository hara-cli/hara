import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parseChatScheduleTime } from "../dist/workspace/chat-schedule.js";
import { SYNTHETIC_CONNECTION } from "../dist/workspace/synthetic-provider.js";
import { until } from "./helpers/workspace-cli-mcp.mjs";
import { governedToolResult } from "./helpers/governed-tool-result.mjs";
import { agyRpcFixture } from "./helpers/agy-workspace-rpc.mjs";

test("Workspace RPC scopes agy schedules, room isolation and zero-connection credential mutations",
  { skip: process.platform !== "darwin" }, async t => {
    const f = await agyRpcFixture(t);
    const { runtimeHome, scope, rpc, mainId, mainView, hostContext, storedBinding, assertNoHostConnection, mutateCredentials, audit, prompts, diagnostic } = f;
    const { list, agentId } = await f.registerColleague();
    const main = list.agents.find(row => row.kind === "main");
    await rpc("workspace.agents.setRuntime", { ...scope, agentId: main.agentId, runtimeId: "agy", configRevision: main.configRevision, agentEpoch: main.agentEpoch });
    await rpc("workspace.agent.select", { ...scope, agentId: main.agentId });
    const run = async (message, startFresh = true) => {
      const { runId } = await rpc("workspace.session.send", { ...scope, agentId, requestId: randomUUID(), source: "ui", message, ...(startFresh ? { startFresh: true } : {}) });
      return until(() => rpc("workspace.snapshot", { workspaceId: scope.workspaceId, agentId }),
        view => view.conversation.runId === runId && ["completed", "blocked", "error"].includes(view.conversation.state));
    };

    const features = await rpc("workspace.features.list", scope);
    await rpc("workspace.schedule.save", { ...scope, expectedRevision: features.revision, approved: true,
      input: { id: randomUUID(), name: "PRIVATE_SCHEDULE_NAME", task: "PRIVATE_SCHEDULE_TASK", agentId: main.agentId,
        enabled: false, schedule: { kind: "once", runAt: Date.now() + 3600000, display: "fixture" } } });
    const before = await rpc("workspace.features.list", scope);
    const { runId: statusRun } = await rpc("workspace.session.send", { ...scope, agentId: main.agentId, requestId: randomUUID(),
      source: "ui", message: "檢查一下hara的定時任務，有沒有正常的工作", startFresh: true });
    const status = await until(() => rpc("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: main.agentId }),
      view => view.conversation.runId === statusRun && ["completed", "blocked", "error"].includes(view.conversation.state));
    assert.equal(status.conversation.state, "completed", status.conversation.blockReason);
    assert.equal(status.conversation.taskState, "completed");
    assert.equal(status.conversation.completion?.state, "verified");
    assert.match(status.conversation.completion.evidence.join("\n"), /schedule_list tool_call_id=/);
    assert.deepEqual(status.conversation.history.flatMap(row => row.role === "tool" ? row.results : []).map(item => item.name), ["schedule_list"]);
    const answer = status.conversation.history.at(-1).text ?? status.conversation.history.at(-1).content;
    assert.match(String(answer), /Synthetic Antigravity checked saved schedules/);
    const mainResult = audit().findLast(row => row.phase === "schedule-list");
    assert.equal(mainResult.isError, false);
    const mainList = governedToolResult(mainResult.result);
    assert.equal(mainList.summary.total, 1);
    assert.equal(mainList.summary.disabled, 1);
    assert.deepEqual(mainList.schedules[0].lastRun, { state: "noRecord", occurredAt: null });
    assert.equal(mainList.schedules[0].nextRunAt, null);
    assert.equal(mainList.schedulerEnabled, mainList.summary.schedulerEnabled);
    const { runId: mainNext } = await rpc("workspace.session.send", { ...scope, agentId: main.agentId, requestId: randomUUID(), source: "ui", message: "Hello." });
    const mainFollowup = await until(() => rpc("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: main.agentId }),
      view => view.conversation.runId === mainNext && ["completed", "blocked", "error"].includes(view.conversation.state));
    assert.equal(mainFollowup.conversation.state, "completed", mainFollowup.conversation.blockReason);
    assert.equal(storedBinding().connection, null); assertNoHostConnection();
    assert.match(prompts().at(-1).text, /檢查一下hara的定時任務/);
    assert.match(prompts().at(-1).text, /Synthetic Antigravity checked saved schedules/);
    assert.doesNotMatch(prompts().at(-1).text, /PRIVATE_AGY_FIRST/);
    await rpc("workspace.agent.select", { ...scope, agentId });
    const scoped = await run("Show fixture schedules.");
    assert.equal(scoped.conversation.state, "completed", scoped.conversation.blockReason);
    const colleagueResult = audit().findLast(row => row.phase === "schedule-list");
    assert.equal(colleagueResult.isError, false);
    const colleagueList = governedToolResult(colleagueResult.result);
    assert.equal(colleagueList.summary.total, 0); assert.deepEqual(colleagueList.schedules, []);
    assert.doesNotMatch(colleagueResult.result, /PRIVATE_SCHEDULE_(?:NAME|TASK)/);
    for (const row of prompts()) {
      assert.equal(row.tokenInPrompt, false); assert.equal(fs.existsSync(row.configFile), false);
      await assert.rejects(fetch(row.endpoint, { signal: AbortSignal.timeout(2000) }));
    }
    const after = await rpc("workspace.features.list", scope);
    assert.deepEqual(after.schedules, before.schedules);

    // The same colleague's private chat must not become a room's model context.
    const channelId = randomUUID(), rooms = await rpc("workspace.channels.list", scope);
    await rpc("workspace.channels.create", { ...scope, channelId, name: "Synthetic room", memberIds: [agentId], expectedRevision: rooms.revision });
    await rpc("workspace.channels.select", { ...scope, channelId });
    await rpc("workspace.channels.send", { ...scope, channelId, requestId: randomUUID(), message: "ROOM_AGY_FIRST", recipientIds: [] });
    const promptCount = prompts().length;
    await rpc("workspace.channels.send", { ...scope, channelId, requestId: randomUUID(), message: "Hello.", recipientIds: [agentId] });
    await until(() => rpc("workspace.channels.snapshot", { ...scope, channelId }), view => prompts().length > promptCount && view.pendingCount === 0 && ["completed", "blocked", "error", "paused"].includes(view.state));
    const roomPrompt = prompts().at(-1);
    assert.match(roomPrompt.text, /ROOM_AGY_FIRST/);
    assert.match(roomPrompt.text, /Hello\./);
    assert.doesNotMatch(roomPrompt.text, /PRIVATE_AGY_FIRST|fixture permission request|Show fixture schedules/);
    assert.equal(roomPrompt.tokenInPrompt, false);
    assert.equal(fs.existsSync(roomPrompt.configFile), false);
    assert.equal(storedBinding(agentId, channelId).connection, null);
    assertNoHostConnection();

    // A chat-created, zero-connection anchor must retain scheduled (not interactive) admission.
    await rpc("workspace.agent.select", { ...scope, agentId: mainId });
    const sendMain = async (message, startFresh = true) => (await rpc("workspace.session.send", {
      ...scope, agentId: mainId, requestId: randomUUID(), source: "ui", message, ...(startFresh ? { startFresh: true } : {}),
    })).runId;
    const settled = id => until(mainView, view => view.conversation.runId === id &&
      ["completed", "blocked", "error", "paused", "cancelled"].includes(view.conversation.state));
    const creation = await settled(await sendMain("Create fixture schedule."));
    assert.equal(creation.conversation.state, "completed", creation.conversation.blockReason);
    const schedule = audit().findLast(row => row.phase === "schedule-create");
    assert.ok(schedule && !schedule.isError, "actual Hara MCP schedule_create must succeed");
    const createdSchedule = governedToolResult(schedule.result);
    assert.equal(createdSchedule.created, true);
    const row = hostContext().features.schedules().find(item => item.id === createdSchedule.id);
    assert.equal(row.source, "chat");
    assert.equal(row.definition.anchor.connection, null);
    assert.equal(row.definition.anchor.runtimeId, "agy");
    assert.throws(() => hostContext().features.createChatSchedule({
      title: "Invalid Pi anchor", task: "Fixture only", agentId: mainId, time: parseChatScheduleTime({ delay_seconds: 3600 }, Date.now(), "UTC"),
      anchor: { ...row.definition.anchor, runtimeId: "pi" },
    }), /Invalid chat schedule/);
    await rpc("workspace.schedule.run", { ...scope, id: row.id, approved: true });
    const scheduled = await until(() => rpc("workspace.features.list", scope), view =>
      view.scheduler.runs.some(item => item.scheduleId === row.id && item.state !== "running"));
    const executed = scheduled.scheduler.runs.find(item => item.scheduleId === row.id);
    assert.ok(audit().some(item => item.phase === "scheduled-native"), "the scheduled objective reached the synthetic native program");
    const scheduleView = await mainView();
    assert.equal(executed.state, "completed", JSON.stringify({ state: scheduleView.conversation.state,
      taskState: scheduleView.conversation.taskState, blockReason: scheduleView.conversation.blockReason, result: executed.state, reason: executed.reason }));
    assert.equal(storedBinding().connection, null);
    assert.notEqual(storedBinding().budget.mode, "interactive");
    assertNoHostConnection();

    // Explicit Pi credential mutations are permitted only within the fixture's deliberate management RPCs.
    // New native runs neither read those credentials nor track those connection generations.
    await mutateCredentials("workspace.connection.add", { ...scope, input: SYNTHETIC_CONNECTION, expectedRevision: 0 });
    const connection = (await mainView()).connections.connections[0];
    assert.ok(connection?.id && connection.keyState === "saved");
    const runHeld = async operation => {
      const id = await sendMain('Please reply "Native held ' + operation + '."');
      await until(audit, rows => rows.some(item => item.phase === "holding" && item.operation === operation));
      assert.equal(storedBinding().connection, null);
      const { connections } = await mainView();
      const saved = connections.connections.find(item => item.id === connection.id);
      assert.equal(saved.keyState, "saved");
      if (operation === "edit") await mutateCredentials("workspace.connection.edit", {
        ...scope, connectionId: saved.id, expectedRevision: connections.revision,
        input: { ...SYNTHETIC_CONNECTION, apiKey: "fixture-replacement-local-only" },
      });
      else await mutateCredentials("workspace.connection.delete", {
        ...scope, connectionId: saved.id, expectedRevision: connections.revision, approved: true,
      });
      assert.equal(f.getHost().jobs.get(id)?.signal.aborted, false, "unrelated Pi connection mutation must not cancel a native run");
      fs.writeFileSync(join(runtimeHome, "log/release-" + operation), "release");
      const view = await settled(id);
      assert.equal(view.conversation.state, "completed", JSON.stringify({ blockReason: view.conversation.blockReason,
        taskState: view.conversation.taskState, state: view.conversation.state, operation }));
      assert.equal(String(view.conversation.history.at(-1).text ?? view.conversation.history.at(-1).content), "Native held " + operation + ".");
      assertNoHostConnection();
    };
    await runHeld("edit");
    const authError = await settled(await sendMain("Fixture native auth error."));
    assert.notEqual(authError.conversation.state, "completed");
    assert.ok(audit().some(item => item.phase === "native-auth-error"));
    assert.equal((await mainView()).connections.connections.find(item => item.id === connection.id).keyState, "saved");
    assertNoHostConnection();
    // Use the observed native retry window; never bypass it for the next explicit user message.
    const authFailure = diagnostic(authError);
    if (Number.isSafeInteger(authFailure.retryAtMs) && authFailure.retryAtMs > Date.now())
      await new Promise(resolve => setTimeout(resolve, authFailure.retryAtMs - Date.now() + 2));
    await runHeld("delete");
    assert.equal((await mainView()).connections.connections.some(item => item.id === connection.id && item.status === "active"), false);
    assertNoHostConnection();
  });
