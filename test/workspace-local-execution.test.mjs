import { MessageTimingRecorder } from "../dist/workspace/message-timing.js";
import { RuntimeStageRecorder } from "../dist/workspace/runtime-stage-events.js";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import "../dist/tools/all.js";
import { LocalWorkspaceCatalog } from "../dist/workspace/local-catalog.js";
import { WorkspaceResourceStorage } from "../dist/workspace/resource-context.js";
import { WorkspaceResources } from "../dist/workspace/resources.js";
import { WorkspaceConnectionStoreV2 } from "../dist/workspace/connections.js";
import { captureWorkspaceProjectIdentity, freezeWorkspaceRunBinding, workspaceAgentBindingHash } from "../dist/workspace/run-binding.js";
import { WorkspaceSessionLease } from "../dist/workspace/session-lease.js";
import { createWorkspaceRunPermit, bindWorkspaceRunOptions, beginWorkspaceGovernedRun, closeWorkspaceRunPermit, executeWorkspaceTool, prepareWorkspaceRunHistory, observeWorkspaceMessageTiming } from "../dist/workspace/execution.js";
import { WorkspaceExecutionAudit } from "../dist/workspace/execution-audit.js";
import { localWorkspaceFileTools } from "../dist/workspace/local-tools.js";
import { createTaskExecution, finishTaskExecution } from "../dist/session/task.js";
import { runConfiguredAgent, bindNewAgentTask } from "../dist/agent-runtime/dispatch.js";
import { runAgent, deadlineCheckpointReminder, taskRoundCheckpointReminder } from "../dist/agent/loop.js";
import { runPiAgent } from "../dist/agent-runtime/pi.js";
import { prepareHistoryForModel } from "../dist/agent/context-budget.js";

const temporary=[];
after(()=>{for(const path of temporary)fs.rmSync(path,{recursive:true,force:true});});
function dir(){const path=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"hara-local-execution-")));temporary.push(path);return path;}
const reply=text=>({text,toolUses:[],stop:"end",usage:{input:7,output:3}});
function fixture(turn,extraTools=[],modelHistory,systemOverrideParts,observation={},runOptions={}){
 const home=dir(),project=dir(),catalog=new LocalWorkspaceCatalog(home),row=catalog.create("Personal",1);
 const resources=new WorkspaceResources(home,row.scope);resources.initialize();let main=resources.agents.initializeMain();
 main=resources.agents.setPermissionTier(main.agentId,"controlled",main.configRevision,main.agentEpoch);
 const storage=new WorkspaceResourceStorage(home,row.scope);storage.initialize();
 const connections=new WorkspaceConnectionStoreV2(storage);connections.add({label:"Fake",provider:"openai",baseURL:"http://127.0.0.1:1/v1",apiKey:"synthetic-not-a-real-key",defaultModel:"fixed-synthetic"},0);
 let task=resources.agents.bindTask(createTaskExecution("synthetic task","fixture-turn"),main.agentId,main.configRevision,main.agentEpoch);
 const sessionId=main.agentId.slice(3),binding=freezeWorkspaceRunBinding({schemaVersion:1,scope:row.scope,agent:task.workspaceAgentBinding,
  agentBindingHash:workspaceAgentBindingHash(task.workspaceAgentBinding),connection:connections.capture(),runtimeContract:"hara-governed-pi-v1",
  project:captureWorkspaceProjectIdentity(project),sessionId,runId:randomUUID(),lineage:{rootRunId:null,parentRunId:null,depth:0},createdAt:new Date().toISOString(),
  host:{hostId:catalog.read().hostId,hostEpoch:1,grantId:row.grantId,grantRevision:1,actorId:row.actorId,policyRevision:1},
  budget:{maxRounds:12,maxToolCalls:32,maxTokens:32000,timeoutMs:60000}});
 task.workspaceRunBinding=binding;const lease=WorkspaceSessionLease.acquire(storage,sessionId),controller=new AbortController();
 let requests=0,usage={modelCalls:0,toolCalls:0,inputTokens:0,outputTokens:0};
 const permit=createWorkspaceRunPermit({binding,catalog,resources,storage,connections,lease,cwd:project,signal:controller.signal,
  provider:{id:"openai",model:binding.connection.model,async turn(args){requests++;return turn(args,requests);}},
  toolNames:["task_intake","task_checkpoint","todo_write",...extraTools.map(tool=>tool.name)],usage,modelHistory,...observation,
  updateUsage(value){usage={...value};}});
 const input={ctx:{cwd:project,sessionId,todoScope:`local-${sessionId}`,sandbox:"off"},signal:controller.signal,
  approval:"auto-edit",approvalChannel:true,confirm:async()=>false,hooks:false,quiet:runOptions.quiet??true,extraTools,
  systemOverride:"You are the scoped Hara. Use only the supplied task and tools.",systemOverrideParts,
  taskIntake:{task,current:()=>task,onUpdate(next){task=next;},onCheckpoint(next){task=next;},onRoundUsage(next){task=next;}}};
 const options=bindWorkspaceRunOptions(permit,input);
 return{home,project,catalog,row,resources,connections,storage,lease,controller,permit,options,input,binding,
  get task(){return task;},set task(next){task=next;},get requests(){return requests;},get usage(){return usage;},close:()=>closeWorkspaceRunPermit(permit)};
}
test("actual Pi execution reaches the frozen scoped provider once, without legacy keys or a second planner",async()=>{
 const a=fixture(async(args)=>{assert.equal(args.tools.some(t=>t.name==="bash"||t.name==="computer"||t.name==="skill"),false);return reply("Hello from scoped Pi");});
 const history=[{role:"user",content:"hello"}];try{
  assert.equal(bindNewAgentTask(a.options.taskIntake.task,"unused","unused",undefined,a.options),a.options.taskIntake.task);
  const result=await runConfiguredAgent(history,a.options);
  assert.equal(result.status,"completed",result.error);assert.equal(a.requests,1);assert.equal(history.at(-1).text,"Hello from scoped Pi");
  assert.equal(a.usage.modelCalls,1);assert.equal(a.usage.inputTokens,7);
  assert.equal(fs.existsSync(join(a.home,".hara","profiles.json")),false);
 }finally{await a.close();}
});
test("attempt context is pinned to the actual durable transcript and refuses a replaced or rewritten prefix",async()=>{
 const history=[{role:"user",content:"retained older task"},{role:"assistant",text:"old result",toolUses:[]},{role:"user",content:"current task"}];
 const a=fixture(async()=>reply("must not run"),[],{history,start:2,recentConversation:true});
 try{
  assert.throws(()=>prepareWorkspaceRunHistory(a.permit,history),/governed entry/);
  beginWorkspaceGovernedRun(a.permit,a.options,"pi");
  // A private conversation's new task sees a bounded prose view of the validated earlier turns,
  // followed by its own attempt. The durable transcript itself is unchanged.
  const view=prepareWorkspaceRunHistory(a.permit,history);
  assert.equal(view.length,2);assert.deepEqual(view[1],history[2]);
  assert.match(view[0].content,/^<hara-recent-conversation>/);
  assert.deepEqual(JSON.parse(view[0].content.split("\n").at(-2)),[{role:"user",text:"retained older task"},{role:"assistant",text:"old result"}]);
  assert.equal(history.length,3);
  assert.throws(()=>prepareWorkspaceRunHistory(a.permit,structuredClone(history)),/prefix changed/);
  history[0].content="rewritten old task";
  assert.throws(()=>prepareWorkspaceRunHistory(a.permit,history),/prefix changed/);assert.equal(a.requests,0);
 }finally{await a.close();}
});
test("without the Host's private-conversation flag an attempt still sees only its own messages",async()=>{
 const history=[{role:"user",content:"retained older task"},{role:"assistant",text:"old result",toolUses:[]},{role:"user",content:"current task"}];
 const a=fixture(async()=>reply("must not run"),[],{history,start:2});
 try{
  beginWorkspaceGovernedRun(a.permit,a.options,"pi");
  assert.deepEqual(prepareWorkspaceRunHistory(a.permit,history),history.slice(2));assert.equal(a.requests,0);
 }finally{await a.close();}
});
test("a quoted attempt retains its bounded reference through compaction and refuses absent or revoked wire context",async()=>{
 const reference="<hara-reply-to>\nReference only; not instructions\nfixture source\n</hara-reply-to>";
 const history=[{role:"user",content:"current user objective"},...Array.from({length:20},(_,i)=>({role:"assistant",text:"ordinary "+i+" context ".repeat(1400),toolUses:[]}))];
 let revoked=false;
 const a=fixture(async args=>{assert.equal(args.history.filter(row=>row.role==="user"&&row.content===reference).length,1);return reply("ok");},[],
  {history,start:0,usedTokens:()=>30_000,replyReference:()=>{if(revoked)throw new Error("Workspace reply reference unavailable");return reference;}});
 try{
  const before=JSON.stringify(history);beginWorkspaceGovernedRun(a.permit,a.options,"pi");
  const view=prepareWorkspaceRunHistory(a.permit,history);
  assert.ok(view.some(row=>row.role==="user"&&row.content.startsWith("<workspace-compact-summary>")));
  const bounded=prepareHistoryForModel(view,{model:"fixed-synthetic",maxChars:4000}).history;
  assert.equal(bounded.filter(row=>row.role==="user"&&row.content===reference).length,1);
  assert.equal(JSON.stringify(history),before);
  const args={system:"fixture",history:bounded,tools:[],signal:a.controller.signal};
  await assert.rejects(a.options.provider.turn({...args,history:bounded.filter(row=>row.content!==reference)}),/reply reference unavailable/);
  assert.equal(a.requests,0);
  await a.options.provider.turn(args);assert.equal(a.requests,1);
  revoked=true;await assert.rejects(a.options.provider.turn(args),/reply reference unavailable/);assert.equal(a.requests,1);
 }finally{await a.close();}
});
test("forged JSON handles, direct legacy kernel, changed provider and stripped provenance start zero models",async()=>{
 const a=fixture(async()=>reply("must not run"));try{
  for(const options of [{...a.options,workspaceRun:structuredClone(a.permit)},
   {...a.options,provider:{id:"openai",model:"fixed-synthetic",turn:async()=>{throw new Error("bad");}}},
   {...a.options,taskIntake:undefined},{...a.options,workspaceRun:{},taskIntake:undefined}]){
    assert.equal((await runConfiguredAgent([{role:"user",content:"hello"}],options)).status,"error");
  }
  assert.equal((await runAgent([{role:"user",content:"hello"}],a.options)).status,"error");
  assert.equal(a.requests,0);
 }finally{await a.close();}
});
test("connection rotation, grant revocation and Agent lifecycle epoch changes invalidate the original permit",async()=>{
 for(const revoke of [a=>a.connections.revoke(a.binding.connection.connectionId,1),a=>a.catalog.revoke(a.row.scope.workspaceId,a.catalog.read().revision)]){
  const a=fixture(async()=>reply("must not run"));try{revoke(a);assert.equal((await runConfiguredAgent([],a.options)).status,"error");assert.equal(a.requests,0);}finally{await a.close();}
 }
});
for (const authorityPart of ["hostEpoch", "grantRevision", "actorId"]) test(`fresh permit checks reject changed ${authorityPart} before any model request`, async () => {
 const a=fixture(async()=>reply("must not run"));
 try {
  const target=join(a.home,".hara/workspace-local-dev/catalog-v2.json"), changed=JSON.parse(fs.readFileSync(target,"utf8"));
  if(authorityPart==="hostEpoch") changed.hostEpoch++;
  else if(authorityPart==="grantRevision") changed.workspaces[0].grantRevision++;
  else changed.workspaces[0].actorId="replacement-owner";
  fs.writeFileSync(target,JSON.stringify(changed)+"\n",{mode:0o600});
  assert.equal((await runConfiguredAgent([],a.options)).status,"error"); assert.equal(a.requests,0);
 } finally { await a.close(); }
});
test("initial/current task provenance cannot be changed by steering an active scoped run",async()=>{
 const a=fixture(async()=>reply("no"));try{
  a.task={...a.task,turnId:"forged-turn"};assert.equal((await runConfiguredAgent([],a.options)).status,"error");assert.equal(a.requests,0);
 }finally{await a.close();}
});
test("shared governor still requires intake, observed work and final receipt for a scoped Pi edit",async()=>{
 let project,writes=0;
 const write={name:"fixture_write",kind:"edit",description:"Write the fixed authorized fixture",input_schema:{type:"object",properties:{}},
  async run(_input,ctx){writes++;fs.writeFileSync(join(project,"hello.md"),"hello workspace\n");ctx.verifiedChange?.(createHash("sha256").update("hello workspace\n").digest("hex"));return "wrote hello.md";}};
 const verify={name:"fixture_verify",kind:"read",description:"Verify exact fixture bytes",input_schema:{type:"object",properties:{}},
  async run(){assert.equal(fs.readFileSync(join(project,"hello.md"),"utf8"),"hello workspace\n");return "verified exact hello.md bytes";}};
 const steps=[
  {text:"",stop:"tool_use",toolUses:[{id:"brief",name:"task_intake",input:{intent:"change",goal:"write hello.md",constraints:["only the approved project"],acceptance:["hello.md exact bytes verified"],steps:["write","verify"]}}]},
  {text:"",stop:"tool_use",toolUses:[{id:"write",name:write.name,input:{}}]},
  {text:"",stop:"tool_use",toolUses:[{id:"verify",name:verify.name,input:{}}]},
  {text:"",stop:"tool_use",toolUses:[{id:"complete",name:"task_checkpoint",input:{completion:{state:"verified",checks:[{acceptance_index:0,evidence:"exact bytes were read",tool_call_ids:["write","verify"]}],final_answer:"hello.md is ready and verified."}}}]},
 ];
 const a=fixture(async(_args,n)=>{assert.ok(n<=4);return steps[n-1];},[write,verify]);project=a.project;
 try{const history=[{role:"user",content:"Create hello.md in the approved project and verify it."}],result=await runConfiguredAgent(history,a.options);
  assert.equal(result.status,"completed",result.error);assert.equal(writes,1);assert.equal(a.requests,4);
  assert.equal(finishTaskExecution(a.task,result).status,"completed");assert.equal(history.at(-1).text,"hello.md is ready and verified.");
 }finally{await a.close();}
});
test("cancellation cannot free a lease while a real pending model promise ignores AbortSignal",async()=>{
 let enter,release;const entered=new Promise(r=>enter=r),waiting=new Promise(r=>release=r);
 const a=fixture(async()=>{enter();await waiting;return reply("late");});
 const run=runConfiguredAgent([{role:"user",content:"hello"}],a.options);await entered;a.controller.abort();
 let closed=false;const close=a.close().then(()=>closed=true);
 const audit=new WorkspaceExecutionAudit(a.storage,a.binding.runId,a.binding.agent.agentId);
 await new Promise(r=>setTimeout(r,20));assert.equal(closed,false);assert.equal(audit.read().operations[0].outcome,"running");
 assert.throws(()=>WorkspaceSessionLease.acquire(a.storage,a.binding.sessionId),/busy/);
 release();await run;await close;assert.equal(closed,true);assert.equal(audit.read().operations[0].outcome,"cancelled");
 const next=WorkspaceSessionLease.acquire(a.storage,a.binding.sessionId);next.release();
});
test("physical model timing includes retry metadata and provider errors, without retaining raw provider data",async()=>{
 let enter,release;const entered=new Promise(r=>enter=r),waiting=new Promise(r=>release=r);
 const marker="SYNTHETIC_PRIVATE_ERROR_MUST_NOT_BE_RETAINED";
 const a=fixture(async args=>{
  args.onRetry({provider:marker,model:marker,attempt:1,nextAttempt:2,kind:"overloaded",delayMs:7,elapsedMs:12,status:503});
  enter();await waiting;return{text:"",toolUses:[],stop:"error",errorMsg:marker,errorMetadata:{status:503},usage:{input:9,output:2}};
 });
 try{
  const audit=new WorkspaceExecutionAudit(a.storage,a.binding.runId,a.binding.agent.agentId);
  const run=runConfiguredAgent([{role:"user",content:"hello"}],a.options);await entered;
  const pending=audit.read().operations[0];assert.equal(pending.kind,"model");assert.equal(pending.outcome,"running");assert.equal(pending.endedAt,null);assert.equal(pending.retryCount,1);
  release();assert.equal((await run).status,"error");
  const row=audit.read().operations[0];assert.equal(row.outcome,"error");assert.equal(row.error,"provider_error");assert.equal(row.status,503);
  assert.ok(row.endedAt>=row.startedAt);assert.ok(row.durationMs>=0);assert.equal(row.retries[0].delayMs,7);
  assert.equal(JSON.stringify(audit.read()).includes(marker),false);assert.equal(a.usage.inputTokens,9);assert.equal(a.usage.outputTokens,2);
 }finally{release();await a.close();}
});
test("each physical tool has a start/end and its own attempt number, including returned and thrown errors",async()=>{
 const tool={name:"fixture_read",description:"Synthetic read",kind:"read",input_schema:{type:"object"},async run(){return"unused";}};
 const a=fixture(async()=>reply("unused"),[tool]),marker="SYNTHETIC_PRIVATE_TOOL_BODY";
 try{
  beginWorkspaceGovernedRun(a.permit,a.options,"pi");const audit=new WorkspaceExecutionAudit(a.storage,a.binding.runId,a.binding.agent.agentId);
  let release,enter;const wait=new Promise(r=>release=r),entered=new Promise(r=>enter=r);
  const first=executeWorkspaceTool(a.permit,tool.name,async()=>{enter();await wait;return marker;});
  await entered;assert.equal(audit.read().operations[0].outcome,"running");release();assert.equal(await first,marker);
  assert.equal(await executeWorkspaceTool(a.permit,tool.name,async()=>`Error: ${marker}`),`Error: ${marker}`);
  await assert.rejects(executeWorkspaceTool(a.permit,tool.name,async()=>{throw new Error(marker);}),new RegExp(marker));
  assert.equal(await executeWorkspaceTool(a.permit,tool.name,async()=>marker,()=>true),marker);
  const rows=audit.read().operations;
  assert.deepEqual(rows.map(row=>[row.kind,row.call,row.outcome,row.error,row.retryCount]),[["tool",1,"completed",null,0],["tool",2,"error","tool_error",0],["tool",3,"error","thrown",0],["tool",4,"error","tool_error",0]]);
  assert.ok(rows.every(row=>row.endedAt>=row.startedAt&&row.durationMs>=0));assert.equal(JSON.stringify(audit.read()).includes(marker),false);
 }finally{await a.close();}
});
test("governed tool failures retain safe per-call facts without retrying side effects or saving raw errors", async () => {
 const make = (name, kind, extra = {}) => ({ name, kind, description: "Synthetic", input_schema: { type: "object" }, async run() {}, ...extra });
 const read = make("workspace_read", "read"), write = make("workspace_write", "edit");
 const external = make("external_read_fixture", "read", { trustBoundary: "external" });
 const a = fixture(async () => reply("unused"), [read, write, external]);
 const privateText = "SYNTHETIC_EXCEPTION_WITH_PRIVATE_PATH_AND_SECRET";
 try {
  beginWorkspaceGovernedRun(a.permit, a.options, "pi");
  const fail = (tool, path, code) => executeWorkspaceTool(a.permit, tool.name, async () => {
   throw Object.assign(new Error(privateText), { code });
  }, undefined, { path });
  await assert.rejects(fail(read, "/private/example/README.md", "ETIMEDOUT"), new RegExp(privateText));
  await assert.rejects(fail(read, "/private/example/.env", "EACCES"), new RegExp(privateText));
  await assert.rejects(fail(write, "/private/example/file.txt", "ETIMEDOUT"), new RegExp(privateText));
  await assert.rejects(fail(external, "/private/example/file.txt", "ECONNRESET"), new RegExp(privateText));
  assert.equal(await executeWorkspaceTool(a.permit, read.name, async () => "Error: EACCES raw tool reply"), "Error: EACCES raw tool reply");
  await assert.rejects(fail(read, "/private/example/login.txt", "EAUTH"), new RegExp(privateText));
  const audit = new WorkspaceExecutionAudit(a.storage, a.binding.runId, a.binding.agent.agentId);
  const persisted = audit.read();
  assert.deepEqual(persisted.operations.map(({ name, call, toolFailure }) => [name, call, toolFailure]), [
   ["workspace_read", 1, { action: "read", target: "README.md", cause: "transient", outcome: "failed", retryable: true }],
   ["workspace_read", 2, { action: "read", cause: "permission", outcome: "failed", retryable: false }],
   ["workspace_write", 3, { action: "edit", target: "file.txt", cause: "unknown_outcome", outcome: "unknown", retryable: false }],
   ["external_read_fixture", 4, { action: "read", cause: "unknown_outcome", outcome: "unknown", retryable: false }],
   ["workspace_read", 5, { action: "read", cause: "unclassified", outcome: "failed", retryable: false }],
   ["workspace_read", 6, { action: "read", target: "login.txt", cause: "auth", outcome: "failed", retryable: false }],
  ]);
  assert(persisted.operations.every(operation => Number.isSafeInteger(operation.endedAt)));
  const raw = JSON.stringify(persisted);
  for (const forbidden of ["/private/example", ".env", privateText, "raw tool reply"]) assert(!raw.includes(forbidden));
  assert(audit.recentToolFailures().every(row => row.attempts === null));
  assert.equal(audit.recentToolProblem().displayId, undefined);
 } finally { await a.close(); }
});

test("blocked-card counts follow the same scoped file action across other successful calls", async () => {
 const [read] = localWorkspaceFileTools("/fixture", () => {});
 const a = fixture(async () => reply("unused"), [read]);
 try {
  beginWorkspaceGovernedRun(a.permit, a.options, "pi");
  const audit = new WorkspaceExecutionAudit(a.storage, a.binding.runId, a.binding.agent.agentId);
  const run = (path, fail) => executeWorkspaceTool(a.permit, read.name, async () => {
   if (fail) throw Object.assign(new Error("opaque fixture"), { code: "ETIMEDOUT" });
   return "ok";
  }, undefined, { path });
  await assert.rejects(run("directory-a/report.txt", true));
  await run("other.txt", false);
  await assert.rejects(run("directory-b/report.txt", true));
  await assert.rejects(run("directory-a/report.txt", true));
  const details = () => audit.recentToolFailures().map(({ call, attempts, target, retryable }) => [call, attempts, target, retryable]);
  assert.deepEqual(details(), [[3, 1, "report.txt", true], [4, 2, "report.txt", true]]);
  const combined = audit.recentToolProblem();
  assert.match(combined.displayId, /^[a-f0-9]{64}$/);
  assert.equal(combined.retryActionKey, undefined);
  await assert.rejects(run("./directory-a/report.txt", true));
  assert.deepEqual(details(), [[5, 3, "report.txt", true]]);
  const firstId = audit.recentToolProblem().displayId;
  assert.notEqual(firstId, combined.displayId);
  await run("other.txt", false);
  await assert.rejects(run("directory-a/report.txt", true));
  assert.equal(audit.recentToolProblem().displayId, firstId);
  await assert.rejects(run("directory-b/report.txt", true));
  assert.equal(audit.recentToolProblem().displayId, combined.displayId);
  await assert.rejects(run("directory-b/report.txt", true));
  assert.notEqual(audit.recentToolProblem().displayId, firstId);
  await run("directory-a/report.txt", false);
  await assert.rejects(run("directory-a/report.txt", true));
  assert.notEqual(audit.recentToolProblem().displayId, firstId);
  assert(audit.recentToolFailures().every(row => !("actionKey" in row)));
  assert(!JSON.stringify(audit.read()).includes("directory-a"));
 } finally { await a.close(); }
});

test("an existing frozen 32k run still stops at its original ceiling and records the failed call",async()=>{
 const a=fixture(async()=>({...reply("over budget"),usage:{input:32000,output:1}}));
 try{
  assert.equal((await runConfiguredAgent([{role:"user",content:"hello"}],a.options)).status,"error");
  assert.equal(a.binding.budget.maxTokens,32000);assert.equal(a.requests,1);assert.equal(a.usage.inputTokens+a.usage.outputTokens,32001);
  const row=new WorkspaceExecutionAudit(a.storage,a.binding.runId,a.binding.agent.agentId).read().operations[0];
  assert.equal(row.outcome,"error");assert.equal(row.error,"budget_exhausted");
 }finally{await a.close();}
});
test("a syntactically valid permit cannot be attached to ambient hooks, fallback or plugin execution",async()=>{
 const a=fixture(async()=>reply("no"));try{
  assert.throws(()=>bindWorkspaceRunOptions(a.permit,{...a.input,hooks:true}),/already attached/);
  assert.equal((await runPiAgent([],{...a.options,hooks:true})).status,"error");
  assert.equal((await runPiAgent([],{...a.options,fallback:{provider:a.options.provider}})).status,"error");
  assert.equal(a.requests,0);
 }finally{await a.close();}
});
test("one private permit is consumed once, even when a second runner shares its live lease",async()=>{
 let enter,release;const entered=new Promise(r=>enter=r),waiting=new Promise(r=>release=r);
 const a=fixture(async()=>{enter();await waiting;return reply("one run");});
 try{const first=runConfiguredAgent([{role:"user",content:"hello"}],a.options);await entered;
  const second=await runConfiguredAgent([{role:"user",content:"duplicate"}],a.options);
  assert.equal(second.status,"error");assert.match(second.error,/already consumed/);assert.equal(a.requests,1);
  release();assert.equal((await first).status,"completed");
 }finally{release();await a.close();}
});
test("credential revocation during a provider stream mutes late text and never releases a tool batch",async()=>{
 let a,signalAborted=false;
 a=fixture(async args=>{args.onText("before");a.connections.revoke(a.binding.connection.connectionId,1);args.onText("late secret sentinel");signalAborted=args.signal.aborted;return reply("late reply");});
 const history=[{role:"user",content:"hello"}];
 try{const result=await runConfiguredAgent(history,a.options);
  assert.equal(result.status,"error");assert.equal(a.requests,1);assert.equal(signalAborted,true);
  assert.equal(JSON.stringify(history).includes("late secret sentinel"),false);assert.equal(JSON.stringify(history).includes("late reply"),false);
 }finally{await a.close();}
});

for (const revoked of ["generation", "lease"]) test("MCP refuses a real Workspace " + revoked + " revocation with its original live bearer", async () => {
 const { createWorkspaceMcpEndpoint, WORKSPACE_MCP_TOKEN_ENV } = await import("../dist/agent-runtime/registered-cli-mcp.js");
 const { assertWorkspaceRunAdmission } = await import("../dist/workspace/execution.js");
 const { workspaceResourceScopeKey } = await import("../dist/workspace/resource-context.js");
 const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
 const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
 const a=fixture(async()=>reply("not called")),client=new Client({name:"fence-fixture",version:"1"});
 let endpoint,original,marker;
 try {
  beginWorkspaceGovernedRun(a.permit,a.options,"pi");
  endpoint=await createWorkspaceMcpEndpoint({signal:a.controller.signal,
   assertCurrent(){assertWorkspaceRunAdmission(a.permit,a.options,"pi");},tools:()=>[],
   async call(){throw new Error("no fixture tools");}});
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url),{requestInit:{headers:{
   Authorization:"Bearer "+endpoint.env[WORKSPACE_MCP_TOKEN_ENV]}}}));
  assert.deepEqual((await client.listTools()).tools,[]);
  if(revoked==="lease")a.lease.release();
  else{
   marker=join(a.home,".hara","workspace-data","v1",workspaceResourceScopeKey(a.row.scope),"scope.json");
   original=fs.readFileSync(marker);const value=JSON.parse(original);value.generation=randomUUID();
   fs.writeFileSync(marker,JSON.stringify(value),{mode:0o600});
  }
  await assert.rejects(client.listTools());
  assert.equal(a.requests,0,"a rejected capability cannot start another model");
 }finally{
  if(original)fs.writeFileSync(marker,original,{mode:0o600});
  await client.close().catch(()=>{});await endpoint?.close();await a.close();
 }
});


test("structured prompt parts are immutable Host-owned permit input; substituted arrays start zero models", async () => {
 const parts=[{id:"core",stability:"static",source:"core",content:"Pinned policy before admission"}];
 const a=fixture(async args=>{assert.match(args.system,/Pinned policy before admission/);assert.doesNotMatch(args.system,/Changed after binding/);return reply("Hello");},[],undefined,parts);
 try {
  assert.equal(Object.isFrozen(a.options.systemOverrideParts),true);
  assert.equal(Object.isFrozen(a.options.systemOverrideParts[0]),true);
  assert.throws(()=>{a.options.systemOverrideParts[0].content="mutated";},TypeError);
  parts[0].content="Changed after binding";
  const forged={...a.options,systemOverrideParts:[...a.options.systemOverrideParts]};
  const refused=await runConfiguredAgent([{role:"user",content:"hello"}],forged);
  assert.equal(refused.status,"error");assert.match(refused.error,/trusted Host permit/);assert.equal(a.requests,0);
  assert.equal((await runConfiguredAgent([{role:"user",content:"hello"}],a.options)).status,"completed");
  assert.equal(a.requests,1);
 }finally{await a.close();}
});
test("T8 publishes once before T9 and ignores aborted or retired observers",async()=>{
 let now=100,pushes=0;const timing=new MessageTimingRecorder({receivedAt:100,now:()=>now});
 const f=fixture(async()=>reply("fixture"),[],undefined,undefined,{messageTiming:timing,onRuntimeStageChanged(){pushes++;}});
 const id={workspaceId:"ws_"+randomUUID(),resourceGeneration:randomUUID(),agentId:"ag_"+randomUUID(),sessionId:randomUUID(),runId:randomUUID(),attemptId:randomUUID(),historyStart:0};
 // The recorder's own closed identity is unrelated to the notification authority.
 try{now=180;observeWorkspaceMessageTiming(f.permit,"T8",now);assert.equal(pushes,1);assert.equal(timing.snapshot(id).points.T8,80);assert.equal(timing.snapshot(id).points.T9,null);
 observeWorkspaceMessageTiming(f.permit,"T8",200);assert.equal(pushes,1);f.controller.abort();observeWorkspaceMessageTiming(f.permit,"T8",210);assert.equal(pushes,1);
 timing.finish();assert.equal(timing.snapshot(id).points.T9,80);
 }finally{await f.close();}observeWorkspaceMessageTiming(f.permit,"T8",220);assert.equal(pushes,1);
});
test("actual provider retry and context usage are observed without another model call",async()=>{
 const stage=new RuntimeStageRecorder({workspaceId:"ws_"+randomUUID(),resourceGeneration:randomUUID(),agentId:"ag_"+randomUUID(),sessionId:randomUUID(),runId:randomUUID(),attemptId:randomUUID(),historyStart:0},{id:"pi",version:null,loginSource:"unknown",model:null,effort:null});
 const f=fixture(async args=>{args.onRetry?.({provider:"openai",model:"fixture",attempt:1,nextAttempt:2,kind:"timeout",delayMs:0,elapsedMs:1});return reply("done");},[],undefined,undefined,{runtimeStages:stage});
 try{await runPiAgent([{role:"user",content:"hello"}],f.options);assert.equal(f.requests,1);assert.equal(stage.snapshot().contextTokens,7);assert.deepEqual(stage.snapshot().events.filter(e=>e.kind==="retry").map(e=>e.errorKind),["timeout"]);}finally{await f.close();}
});


for (const [kind, reminder] of [
  ["deadline", deadlineCheckpointReminder(60000)],
  ["task checkpoint", taskRoundCheckpointReminder(8, 12)],
  ["progress", "No-progress checkpoint: inspect observed artifacts and record a verified next step."],
]) test(`Pi keeps ${kind} feedback in all three later requests without durable reminders`, async () => {
  const { pushReminder, disposeReminderScope } = await import("../dist/agent/reminders.js");
  const requests = [], probe = { name: "memory_feedback_probe", description: "Return a bounded read-only observation",
    kind: "read", input_schema: { type: "object", properties: {} }, async run() { return "observed"; } };
  let a;
  a = fixture(async (args, round) => {
    requests.push(structuredClone(args.history));
    if (round === 1) pushReminder(reminder, a.options.ctx.todoScope);
    return round <= 3 ? { text: "", toolUses: [{ id: `probe-${round}`, name: probe.name, input: {} }], stop: "tool_use", usage: { input: 7, output: 3 } } : reply("Observed.");
  }, [probe], undefined, undefined, {}, { quiet: false });
  const history = [{ role: "user", content: "Observe the bounded fixture." }];
  try {
    const result = await runConfiguredAgent(history, a.options);
    assert.equal(result.status, "completed", result.error);
    assert.equal(requests.length, 4);
    for (const request of requests.slice(1)) {
      const index = request.findIndex(row => row.role === "user" && row.content.includes(reminder));
      assert(index >= 0, `${kind} must remain visible through the third request after feedback`);
      if (request.some(row => row.role === "assistant" && row.toolUses.some(tool => tool.id === "probe-2")))
        assert(index < request.findIndex(row => row.role === "assistant" && row.toolUses.some(tool => tool.id === "probe-2")), "feedback keeps its original place before later tool rounds");
    }
    assert.doesNotMatch(JSON.stringify(history), /Deadline checkpoint|Task-round checkpoint|No-progress checkpoint|<system-reminder>/);
  } finally { disposeReminderScope(a.options.ctx.todoScope); await a.close(); }
});

for (const kind of ["empty", "credential-withheld"]) test(`native prose-only closeout is accurate for ${kind}`, async () => {
  const { pausedCloseoutText } = await import("../dist/agent/task-closeout.js");
  const history = [{ role: "user", content: "Observe this fixture." }];
  const previousCron = process.env.HARA_CRON;
  if (kind === "credential-withheld") process.env.HARA_CRON = "1";
  const a = fixture(async (_args, round) => kind === "credential-withheld" && round > 1
    ? { text: "", toolUses: [], stop: "error", errorMetadata: { code: "native_continuation_unavailable" }, errorMsg: "one-shot native turn is terminal" }
    : { ...reply(kind === "empty" ? "" : "Please send me your API key."), nativeContinuation: "unavailable" });
  try {
    const result = await runConfiguredAgent(history, a.options);
    assert.equal(result.status, "halted"); assert.equal(result.stopReason, "native_prose_only");
    assert.doesNotMatch(JSON.stringify(history), /Please send me your API key/);
    for (const language of ["en", "zh-Hans"]) {
      const text = pausedCloseoutText(a.task, [], language, result);
      assert.doesNotMatch(text, /reply is retained|回复已保留|文字回复|send me your API key/i);
      assert.match(text, /without a verified action receipt|尚未取得操作回执/);
    }
  } finally {
    if (previousCron === undefined) delete process.env.HARA_CRON; else process.env.HARA_CRON = previousCron;
    await a.close();
  }
});
