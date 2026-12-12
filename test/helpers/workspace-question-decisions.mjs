import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { WorkspaceConversationStore } from "../../dist/workspace/conversations.js";
import { parseWorkspaceQuestionDecision, workspaceQuestionDecisionMessage } from "../../dist/workspace/question-decisions.js";
import { tools } from "./workspace-user-interaction.mjs";

export const failures = () => tools(["workspace_write", { path: "/denied-one", content: "test" }],
  ["workspace_write", { path: "../denied-two", content: "test" }]);
export const done = { text: "Here is the evidence I could verify.", toolUses: [], stop: "end" };

export function decide(fixture, questionId, raw, requestId = randomUUID(), clientId = "client") {
  const { workspace, host } = fixture;
  const decision = parseWorkspaceQuestionDecision(raw);
  return host.start(clientId, workspace.workspaceId, workspace.selectedAgentId, workspaceQuestionDecisionMessage(decision), requestId, true,
    undefined, undefined, { source: "ui", channel: "rpc", clientId },
    undefined, questionId, undefined, undefined, undefined, undefined, false, decision);
}

export async function start(fixture) {
  const { workspace, host } = fixture;
  const run = await host.start("client", workspace.workspaceId, workspace.selectedAgentId, "Write the synthetic report", randomUUID());
  await host.wait(run.runId);
  return { runId: run.runId, conversation: host.snapshot(workspace.workspaceId, workspace.selectedAgentId).conversation };
}

export function assertReadOnlyTurn(turn) {
  const names = turn.tools.map(tool => tool.name);
  assert(names.includes("workspace_read"));
  for (const name of ["workspace_write", "schedule_create", "agent_rename", "workspace_folder_request"]) {
    assert(!names.includes(name), `${name} must stay outside recovery`);
  }
}

export function readConversation(a) {
  return new WorkspaceConversationStore(a.storage, a.workspace.selectedAgentId).read();
}

export async function answer(a, questionId, message) {
  const { host, workspace } = a, clientId = "client";
  const receipt = await host.start(clientId, workspace.workspaceId, workspace.selectedAgentId, message, randomUUID(), true,
    undefined, undefined, { source: "ui", channel: "rpc", clientId }, undefined, questionId);
  await host.wait(receipt.runId);
}
