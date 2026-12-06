import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { LocalWorkspaceHost } from "../dist/workspace/local-host.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";
import { WorkspaceChangeTrace, engineTaskBrief, simpleChangeObjective, conversationalAnswerObjective, changeTaskObjective, requiresWorkspaceLookupObjective } from "../dist/agent/governance-c-lite.js";

const roots = [];
after(() => roots.forEach(path => fs.rmSync(path, { recursive: true, force: true })));
const root = () => { const path = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-c-lite-"))); roots.push(path); return path; };
const response = (text, toolUses = []) => ({ text, toolUses, stop: toolUses.length ? "tool_use" : "end", usage: { input: 5, output: 5 } });
const call = (id, name, input = {}) => ({ id, name, input });

// These exact tool-ID ledger tests exercise the governed in-process path explicitly.
async function run(message, turns, tier = "controlled") {
  const path = root(); let rounds = 0; const requests = [];
  const host = new LocalWorkspaceHost(path, { credentialVault: new MemoryCredentialVault(),
    providerFactory(_connection, binding) { return { id: "openai", model: binding.model, async turn(args) {
      requests.push(args.history); return turns[rounds++] ?? response("Still done.");
    } }; } });
  try {
    const ws = host.createWorkspace("C-lite", host.list().revision); host.configureSynthetic(ws.workspaceId, 0);
    const agent = host.context(ws.workspaceId).resources.agents.get(ws.selectedAgentId);
    if (agent.permissionTier !== tier) host.context(ws.workspaceId).resources.agents.setPermissionTier(agent.agentId, tier, agent.configRevision, agent.agentEpoch);
    host.select("tester", ws.workspaceId, host.list().revision);
    const receipt = await host.start("tester", ws.workspaceId, ws.selectedAgentId, message, randomUUID());
    await host.wait(receipt.runId);
    return { rounds, requests, view: host.snapshot(ws.workspaceId, ws.selectedAgentId, "tester").conversation,
      project: join(path, "project", ws.workspaceId) };
  } finally { await host.close(); }
}

test("engine creates brief and closes a simple verified write without model bookkeeping", async () => {
  const { rounds, view, project } = await run("写入 note.txt 内容 hello", [
    response("", [call("read", "workspace_read", { path: "note.txt" })]),
    response("", [call("write", "workspace_write", { path: "note.txt", content: "hello" })]),
    response("", [call("verify", "workspace_verify", { path: "note.txt", expectedContent: "hello" })]),
    response("已写入 note.txt。"),
  ]);
  assert.equal(rounds, 4);
  assert.equal(fs.readFileSync(join(project, "note.txt"), "utf8"), "hello");
  assert.equal(view.taskState, "completed");
  assert.equal(view.completion.state, "verified");
  assert.match(view.completion.evidence.join("\n"), /workspace_write toolCallId=write resultSummarySha256=[a-f0-9]{64} verify=passed/);
  assert.equal(view.history.filter(row => row.role === "assistant" && (row.tools ?? []).some(t => t.name === "task_intake" || t.name === "task_checkpoint")).length, 0);
});

test("engine creates an answer brief and closes a read-only response without bookkeeping", async () => {
  const { rounds, view } = await run("列出同事", [
    response("", [call("roster", "agent_list")]),
    response("当前只有主管理。"),
  ]);
  assert.equal(rounds, 2);
  assert.equal(view.taskState, "completed");
  assert.match(view.completion.evidence.join("\n"), /agent_list tool_call_id=roster/);
});

test("fabricated completion without write is corrected once and stays uncompleted", async () => {
  const { rounds, view, requests } = await run("写入 note.txt 内容 hello", [response("完成了。"), response("已经完成。")]);
  assert.equal(rounds, 2);
  assert.notEqual(view.taskState, "completed");
  assert.equal(view.completion, null);
  assert.doesNotMatch(JSON.stringify(view.history), /未见实际修改回执/);
  assert.match(JSON.stringify(requests[1]), /未见实际修改回执/);
});

test("explicit checkpoint cannot verify a change from read receipts alone", async () => {
  const { view } = await run("写入 note.txt 内容 hello", [
    response("", [call("roster", "agent_list")]),
    response("", [call("claim", "task_checkpoint", { completion: { state: "verified", evidence: ["done"], final_answer: "done" } })]),
    response("完成了。"), response("完成了。"),
  ]);
  assert.notEqual(view.taskState, "completed");
  assert.equal(view.completion, null);
  assert.match(JSON.stringify(view.history), /no verified write, create, rename or delegation receipt/);
});

test("host receipt ledger requires matching verify and rejects forged results", () => {
  const task = { objective: "写入 note.txt 内容 hello" };
  assert.equal(engineTaskBrief(task, response("", [call("x", "workspace_write")])).intent, "change");
  assert.equal(simpleChangeObjective("写入 note.txt 内容 hello"), true);
  assert.equal(simpleChangeObjective("写入 note.txt，并删除 another.txt"), false);
  const trace = new WorkspaceChangeTrace();
  trace.observe({ id: "w", name: "workspace_write", content: JSON.stringify({ path: "note.txt", sha256: "a", written: true,
    receipt: { toolCallId: "w", toolName: "workspace_write" } }) }, false);
  assert.equal(trace.evidence(), null);
  trace.observe({ id: "v", name: "workspace_verify", content: JSON.stringify({ path: "note.txt", sha256: "b", verified: true,
    receipt: { toolCallId: "v", toolName: "workspace_verify" } }) }, false);
  assert.equal(trace.evidence(), null);
  trace.observe({ id: "v2", name: "workspace_verify", content: JSON.stringify({ path: "note.txt", sha256: "a", verified: true,
    receipt: { toolCallId: "v2", toolName: "workspace_verify" } }) }, false);
  assert.equal(trace.evidence().length, 1);
  const reversed = new WorkspaceChangeTrace();
  reversed.observe({ id: "v", name: "workspace_verify", content: JSON.stringify({ path: "note.txt", sha256: "a", verified: true,
    receipt: { toolCallId: "v", toolName: "workspace_verify" } }) }, false);
  reversed.observe({ id: "w", name: "workspace_write", content: JSON.stringify({ path: "note.txt", sha256: "a", written: true,
    receipt: { toolCallId: "w", toolName: "workspace_write" } }) }, false);
  assert.equal(reversed.evidence(), null, "a prior verification cannot validate a later write");
});


for(const objective of ["你好，请修改 note.txt", "请用中文回答，然后删除 note.txt", "请安排明天的任务"])
 test("Chinese presentation and greeting cannot bypass write intent: "+objective,()=>{
  assert.equal(engineTaskBrief({objective},response("已完成。",[])).intent,"change");
 });

test("explicit memory verbs authorize a private note or confirmed share, while questions and refusals do not",()=>{
 for(const objective of["Remember orchid private Alpha","Share this orchid fact after I confirm","記住我喜歡簡潔回覆","共享這段記憶"])
  assert.equal(engineTaskBrief({objective},response("",[call("memory","workspace_memory_write")])).intent,"change",objective);
 for(const objective of["What do you remember about orchid?","不要記住這段資料","Do not share this note","Can colleagues share notes?"])
  assert.notEqual(engineTaskBrief({objective},response("",[call("memory","workspace_memory_write")])).intent,"change",objective);
});

test("one private note cannot auto-close a request with a second side effect",()=>{
 for(const text of["Remember orchid and delete note.txt","Share this fact and create a colleague","記住這段偏好並刪除檔案"])assert.equal(simpleChangeObjective(text),false,text);
 assert.equal(simpleChangeObjective("Remember orchids and lilies"),true);
});

test("a second greeting stays an answer while explicit changes after a greeting keep their authority",()=>{
 assert.equal(engineTaskBrief({objective:"Hello again"},response("Hello",[])).intent,"answer");
 assert.equal(conversationalAnswerObjective("Hello again"),true);
 assert.equal(conversationalAnswerObjective("Hello again, delete note.txt"),false);
 assert.equal(engineTaskBrief({objective:"Hello again, delete note.txt"},response("",[])).intent,"change");
});

test("only explicitly negated action words are ignored; positive or ambiguous actions retain change authority", () => {
  for (const objective of [
    "依剛才的代號，列兩點待辦：1 核對數量、2 整理摘要。請不要執行。",
    "草擬回覆先不要發送", "不更改檔案", "不要再修改文件", "請勿刪除檔案",
    "draft an email, do not send", "do not edit files", "Explain the idea without changing files",
    "檢查一下hara的定時任務，有沒有正常的工作", "幫我看看測試排程上次跑得順不順",
    "check whether the scheduled tasks last ran", "list schedules", "檢查定時任務是否正常",
  ]) assert.equal(changeTaskObjective(objective), false, objective);
  for (const objective of [
    "請修改 README", "把明天 9 點的排程取消", "不要刪 a.txt，請寫入 b.txt",
    "不要修改 a.txt，刪除 b.txt", "do not delete a.txt, then edit b.txt",
    "不得不修改 README", "不要不修改 README", "不是不要修改 README",
    "do not not edit README", "not never delete note.txt", "Hello again, delete note.txt",
    "不要刪除 note.txt，記住我喜歡簡潔回覆", "Do not delete notes, remember my preference",
    "建立定時任務", "安排每天 9 點檢查", "取消這個排程", "Cancel the schedule",
    "schedule a daily check", "please schedule backup tomorrow", "創建同事",
  ]) {
    assert.equal(changeTaskObjective(objective), true, objective);
    assert.equal(engineTaskBrief({ objective }, response("Done.")).intent, "change", objective);
  }
});

test("tool-free replies distinguish contextual discussion from Workspace and external-work lookups", () => {
  for (const objective of [
    "列出同事", "同事有誰", "有幾位同事", "介紹自己並列出同事", "檢查當前同事清單",
    "Who are my colleagues?", "list colleagues / agents", "how many agents are there?",
    "排程有哪些", "檢查定時任務", "check whether the scheduled tasks last ran", "list schedules", "cron status",
    "工作空間記憶", "工作區有哪些技能", "show workspace memory", "list workspace skills",
    "讀取 README", "README 有什麼內容？", "inspect the repository", "what is in note.txt?",
    "run tests", "請跑一下測試",
  ]) assert.equal(requiresWorkspaceLookupObjective(objective), true, objective);
  for (const objective of [
    "在這次合成專案裡，約定代號 ORBIT-42。請只回覆收到。",
    "依剛才的代號，列兩點待辦：1 核對數量、2 整理摘要。請不要執行。",
    "請說出剛才約定的代號和第 2 點待辦。",
    "draft an email, do not send", "不更改檔案", "Explain why the sky is blue", "請翻譯這段話",
  ]) assert.equal(requiresWorkspaceLookupObjective(objective), false, objective);
});
