import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { startServe } from "../dist/serve/server.js";
import { startLocalWorkspaceServe } from "../dist/serve/local-workspace.js";
import { MemoryCredentialVault } from "../dist/workspace/credential-vault.js";

const temporary=[];
after(()=>{for(const path of temporary)fs.rmSync(path,{recursive:true,force:true});});
function dir(){const path=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"hara-local-server-")));temporary.push(path);return path;}
async function connect(handle,origin){
 const socket=new WebSocket(`ws://127.0.0.1:${handle.port}`,origin?{origin}:{}),pending=new Map();let counter=0;
 socket.on("error",()=>{});socket.on("message",raw=>{const value=JSON.parse(raw.toString()),wait=pending.get(value.id);if(wait){pending.delete(value.id);clearTimeout(wait.timer);value.error?wait.reject(Object.assign(new Error(value.error.message),{code:value.error.code})):wait.resolve(value.result);}});
 await once(socket,"open");
 return{socket,request(method,params={}){return new Promise((resolve,reject)=>{const id=++counter,timer=setTimeout(()=>{pending.delete(id);reject(new Error("bounded RPC timeout"));},30_000);pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({jsonrpc:"2.0",id,method,params}));});},
  async close(){if(socket.readyState===WebSocket.CLOSED)return;const closed=once(socket,"close");socket.close();await closed;}};
}
async function until(check){for(let attempt=0;attempt<150;attempt++){const value=await check();if(value)return value;await new Promise(r=>setTimeout(r,20));}throw new Error("bounded RPC state wait expired");}
test("connection replacement RPC binds the selected private conversation and returns the same run", async () => {
 const root = dir(), routes = [];
 const handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0, cwd: root }, {
  root, hostHome: root, legacySourceHome: root, mode: "workspace", version: "fixture", credentialVault: new MemoryCredentialVault(),
  providerFactory(connection, binding) { return { id: "openai", model: binding.model, async turn() {
   routes.push(connection.id);
   return { text: "", toolUses: [], stop: "error", errorMsg: "Authentication rejected", errorMetadata: { status: 401 } };
  } }; },
 });
 const client = await connect(handle), other = await connect(handle);
 try {
  const init = await client.request("initialize", { token: handle.token });
  assert(init.capabilities.includes("workspace.connection-resume.v1"));
  await other.request("initialize", { token: handle.token });
  const created = await client.request("workspace.create", { label: "Resume connection", expectedRevision: init.workspace.revision });
  const scope = { workspaceId: created.workspaceId, expectedGeneration: created.resourceGeneration, agentId: created.selectedAgentId };
  const catalog = await client.request("workspace.list");
  await client.request("workspace.select", { workspaceId: scope.workspaceId, expectedRevision: catalog.revision });
  const agent = created.agents.find(row => row.agentId === scope.agentId);
  await client.request("workspace.agents.setPermissionTier", { ...scope, configRevision: agent.configRevision, agentEpoch: agent.agentEpoch, permissionTier: "controlled" });
  const add = (name, expectedRevision) => client.request("workspace.connection.add", { workspaceId: scope.workspaceId,
   expectedGeneration: scope.expectedGeneration, expectedRevision, input: { label: name, provider: "openai", apiKey: `fixture-${name}`,
    defaultModel: name, baseURL: `https://${name}.example.invalid/v1` } });
  const old = (await add("old", 0)).connectionId, replacement = (await add("new", 1)).connectionId;
  const { runId } = await client.request("workspace.session.send", { ...scope, requestId: randomUUID(), message: "hello" });
  const snapshot = () => client.request("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: scope.agentId });
  const failed = await until(async () => { const view = await snapshot(); return view.conversation.connectionRecovery ? view : null; });
  assert.deepEqual(failed.conversation.connectionRecovery, { runId, connectionId: old });
  const row = failed.connections.connections.find(item => item.id === replacement);
  const input = { ...scope, runId, requestId: randomUUID(), connectionId: replacement, approved: true,
   expectedConversationRevision: failed.conversation.revision, expectedRevision: failed.connections.revision,
   expectedConnectionRevision: row.revision, expectedCredentialGeneration: row.credentialGeneration };
  await assert.rejects(other.request("workspace.session.resumeWithConnection", input));
  await assert.rejects(client.request("workspace.session.resumeWithConnection", { ...input, approved: false }));
  await assert.rejects(client.request("workspace.session.resumeWithConnection", { ...input, key: "not-a-saved-connection" }));
  assert.deepEqual(routes, [old]);
  assert.deepEqual(await client.request("workspace.session.resumeWithConnection", input), { runId, duplicate: false });
  await until(async () => (await snapshot()).conversation.connectionRecovery?.connectionId === replacement);
  assert.deepEqual(routes, [old, replacement]);
  const receipt = await client.request("workspace.session.receipt", { ...scope, requestId: input.requestId });
  assert.equal(receipt.reason, "connection_switched");
 } finally { await client.close(); await other.close(); await handle.close(); }
});
test("Workspace RPC advertises the provider outcome and only sends the closed failure DTO", async () => {
 const root = dir();
 const handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0, cwd: root }, {
  root, version: "fixture", providerFactory(_connection, binding) { return {
   id: "openai", model: binding.model, async turn() { return { text: "", toolUses: [], stop: "error",
    errorMsg: "Synthetic account 4420011, requestId: secret-fixture-request, https://invalid.example",
    errorMetadata: { status: 503, retryAfterMs: 1200, code: "BACKEND_OVERLOADED" } }; },
  }; },
 });
 const client = await connect(handle);
 try {
  const init = await client.request("initialize", { token: handle.token });
  assert.ok(init.capabilities.includes("workspace.provider-outcome.v1"));
  const created = await client.request("workspace.create", { label: "Outcome", expectedRevision: init.workspace.revision });
  const scope = { workspaceId: created.workspaceId, expectedGeneration: created.resourceGeneration };
  const snapshot = () => client.request("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: null });
  const initial = await snapshot();
  assert.equal(initial.conversation.providerOutcome, undefined);
  const agent = initial.agents.find(row => row.agentId === created.selectedAgentId);
  await client.request("workspace.agents.setPermissionTier", { ...scope, agentId: agent.agentId, permissionTier: "controlled",
   configRevision: agent.configRevision, agentEpoch: agent.agentEpoch });
  await client.request("workspace.connection.synthetic", { ...scope, expectedRevision: 0 });
  await client.request("workspace.session.send", { ...scope, agentId: created.selectedAgentId, message: "hello", requestId: randomUUID() });
  const conversation = await until(async () => {
   const { conversation } = await snapshot();
   return conversation.providerOutcome ? conversation : null;
  });
  assert.deepEqual(conversation.providerOutcome, { kind: "server", httpStatus: 503, retryable: true, retryAfterMs: 1200 });
  assert.doesNotMatch(JSON.stringify(conversation), /4420011|secret-fixture-request|invalid\.example|BACKEND_OVERLOADED/);
 } finally { await client.close(); await handle.close(); }
});
test("Soft Dark agent RPC exposes Registry options and fences persona and runtime edits",async()=>{
 const root=dir(),handle=await startLocalWorkspaceServe({host:"127.0.0.1",port:0,cwd:root},{root,version:"synthetic"});
 const client=await connect(handle);try{
  const init=await client.request("initialize",{token:handle.token});
  const created=await client.request("workspace.create",{label:"Personal",expectedRevision:init.workspace.revision});
  const scope={workspaceId:created.workspaceId,expectedGeneration:created.resourceGeneration};
  const before=await client.request("workspace.snapshot",{workspaceId:created.workspaceId,agentId:null});
  assert.ok(before.runtimeOptions.some(row=>row.id==="pi"&&row.available));
  assert.ok(before.runtimeOptions.some(row=>row.id==="opencode"&&!row.available));
  const agent=before.agents[0],fence={...scope,agentId:agent.agentId,configRevision:agent.configRevision,agentEpoch:agent.agentEpoch};
  await assert.rejects(client.request("workspace.agents.setRuntime",{...fence,runtimeId:"opencode"}),/not available|adapter|pending/i);
  await assert.rejects(client.request("workspace.agents.updatePersona",{...fence,input:{profile:{displayName:"Updated Hara"}},grant:true}),/unsupported/);
  const renamed=await client.request("workspace.agents.updatePersona",{...fence,input:{profile:{displayName:"Updated Hara"}}});
  assert.equal(renamed.identity.displayName,"Updated Hara");assert.equal(renamed.description,agent.description);
  await assert.rejects(client.request("workspace.agents.setRuntime",{...fence,runtimeId:"hara"}),/changed|refresh/);
  const updated=await client.request("workspace.agents.setRuntime",{...fence,configRevision:renamed.configRevision,runtimeId:"hara"});
  assert.equal(updated.runtime.id,"hara");
  const after=await client.request("workspace.snapshot",{workspaceId:created.workspaceId,agentId:null});
  assert.equal(after.agents[0].runtime.id,"hara");assert.equal(after.agents[0].identity.displayName,"Updated Hara");
 }finally{await client.close();await handle.close();}
});
test("formal startServe local branch boots without provider/global config and enforces token/origin/protocol scope",async()=>{
 const root=dir(),handle=await startServe({host:"127.0.0.1",port:0,cwd:root},{version:"synthetic-dev",localWorkspace:{root}});
 const client=await connect(handle);try{
  await assert.rejects(client.request("workspace.list"),/unauthorized/);
  await assert.rejects(client.request("initialize",{token:"x".repeat(64)}),/unauthorized/);
  await assert.rejects(client.request("initialize",{token:"中".repeat(64)}),/unauthorized/);
  await assert.rejects(client.request("initialize",{token:handle.token,clientCapabilities:[1]}),/capabilities/);
  const init=await client.request("initialize",{token:handle.token,clientCapabilities:["workspace.extensions.manager.v1"]});assert.deepEqual(init.capabilities,["workspace.local-dev.v2","workspace.question-decisions.v1","workspace.read-only-release.v1","workspace.extensions.v1","workspace.extensions.manager.v1","workspace.extensions.owner-review.v1","workspace.user-interaction.v1","workspace.interaction.v2","workspace.interaction-lifecycle.v1","workspace.rate-limit-wait.v1","workspace.question-withdrawal.v1","workspace.paused-closeout.v1","workspace.chat-recovery.v1","workspace.local-channels.v1","workspace.local-channels.peer.v1","workspace.channel-pass.v1","workspace.channel-queue.v1","workspace.channel-autonomy.v1","workspace.colleague-schedules.v1","workspace.runtime-login-effort.v1","workspace.runtime-form.v1","workspace.default-runtime.v1","workspace.onboarding.v1","workspace.agents.create-batch.v1", "workspace.media.v1","workspace.media.states.v1", "workspace.media.import.v1", "workspace.i18n.v1","workspace.agents.archive.v1","workspace.agents.appearance.v1","workspace.runtime-proxy.v1","workspace.runtime-stage-events.v1","workspace.live-trace.v1","workspace.message-timing.v1","workspace.assistant-preview.v1","workspace.native-session.v1","workspace.runtime-permissions.v1","workspace.native-zero-connection.v1","workspace.provider-outcome.v1"]);assert.equal(init.workspace.workspaces.length,0);
  await assert.rejects(client.request("session.create",{}),/Workspace must be explicit|legacy/);
  const created=await client.request("workspace.create",{label:"Personal",expectedRevision:init.workspace.revision});
  await client.request("workspace.connection.synthetic",{workspaceId:created.workspaceId,expectedGeneration:created.resourceGeneration,expectedRevision:0});
  const before=await client.request("workspace.snapshot",{workspaceId:created.workspaceId,agentId:null}),agent=before.agents[0];
  await client.request("workspace.agents.setPermissionTier",{workspaceId:created.workspaceId,expectedGeneration:created.resourceGeneration,agentId:agent.agentId,permissionTier:"controlled",configRevision:agent.configRevision,agentEpoch:agent.agentEpoch});
  const listed=await client.request("workspace.list");await client.request("workspace.select",{workspaceId:created.workspaceId,expectedRevision:listed.revision});
  await assert.rejects(client.request("workspace.session.send",{workspaceId:created.workspaceId,expectedGeneration:randomUUID(),agentId:created.selectedAgentId,message:"hello",requestId:randomUUID()}),/generation/);
  await assert.rejects(client.request("workspace.session.send",{workspaceId:created.workspaceId,expectedGeneration:created.resourceGeneration,agentId:created.selectedAgentId,message:"hello",requestId:randomUUID(),workspaceRunBinding:{authorized:true}}),/unsupported/);
  await assert.rejects(client.request("workspace.session.send",{workspaceId:created.workspaceId,expectedGeneration:created.resourceGeneration,agentId:created.selectedAgentId+"\n",message:"hello",requestId:randomUUID()}),/invalid/);
  await assert.rejects(client.request("workspace.session.send",{workspaceId:created.workspaceId,expectedGeneration:created.resourceGeneration,agentId:created.selectedAgentId,message:"hello\x1bworld",requestId:randomUUID()}),/invalid/);
  const run=await client.request("workspace.session.send",{workspaceId:created.workspaceId,expectedGeneration:created.resourceGeneration,agentId:created.selectedAgentId,message:"hello\n你好\r\n第二行\t內容",requestId:randomUUID()});assert.equal(typeof run.runId,"string");
  const snapshot=await until(async()=>{const view=await client.request("workspace.snapshot",{workspaceId:created.workspaceId,agentId:null});return view.conversation.state==="completed"?view:null;});
  assert.equal(snapshot.conversation.taskState,"completed");
  assert.equal(snapshot.conversation.usage.modelCalls,1);assert.equal(snapshot.syntheticOnly,true);
  assert.equal(snapshot.conversation.history[0].content,"hello\n你好\r\n第二行\t內容");
  const blocked=new WebSocket(`ws://127.0.0.1:${handle.port}`,{origin:"https://evil.example.invalid"});blocked.on("error",()=>{});
  const [error]=await once(blocked,"error");assert.match(error.message,/403/);blocked.terminate();
 }finally{await client.close();await handle.close();}
});
test("RPC creation approval is tied to original controller and Workspace, not a bare approval id",async()=>{
 const root=dir(),handle=await startLocalWorkspaceServe({host:"127.0.0.1",port:0,cwd:root},{root,version:"synthetic"});
 const a=await connect(handle),b=await connect(handle);try{
  const init=await a.request("initialize",{token:handle.token});await b.request("initialize",{token:handle.token});
  const workspace=await a.request("workspace.create",{label:"A",expectedRevision:init.workspace.revision});
  await a.request("workspace.connection.synthetic",{workspaceId:workspace.workspaceId,expectedGeneration:workspace.resourceGeneration,expectedRevision:0});
  const list=await a.request("workspace.list");await a.request("workspace.select",{workspaceId:workspace.workspaceId,expectedRevision:list.revision});
  await a.request("workspace.session.send",{workspaceId:workspace.workspaceId,expectedGeneration:workspace.resourceGeneration,agentId:workspace.selectedAgentId,message:"建立 Pi 同事 Coder",requestId:randomUUID()});
  const card=await until(async()=>(await a.request("workspace.snapshot",{workspaceId:workspace.workspaceId,agentId:null})).approvals[0]);
  const other=await a.request("workspace.create",{label:"B",expectedRevision:(await a.request("workspace.list")).revision});
  await assert.rejects(b.request("workspace.approval.respond",{workspaceId:workspace.workspaceId,expectedGeneration:workspace.resourceGeneration,approvalId:card.id,approved:true}),/approval/);
  await assert.rejects(a.request("workspace.approval.respond",{workspaceId:other.workspaceId,expectedGeneration:other.resourceGeneration,approvalId:card.id,approved:true}),/approval/);
  await a.request("workspace.approval.respond",{workspaceId:workspace.workspaceId,expectedGeneration:workspace.resourceGeneration,approvalId:card.id,approved:true});
  const done=await until(async()=>{const view=await a.request("workspace.snapshot",{workspaceId:workspace.workspaceId,agentId:null});return view.conversation.state==="completed"?view:null;});
  assert.equal(done.agents.length,2);assert.equal((await a.request("workspace.snapshot",{workspaceId:other.workspaceId,agentId:null})).agents.length,1);
 }finally{await a.close();await b.close();await handle.close();}
});
test("RPC acknowledges a slow mock task, records its source, and receipt lookup never resends or calls a Provider",async()=>{
 const root=dir();let release,entered,calls=0;const ready=new Promise(r=>entered=r),pending=new Promise(r=>release=r);
 const handle=await startLocalWorkspaceServe({host:"127.0.0.1",port:0,cwd:root},{root,version:"synthetic",providerFactory(_connection,binding){return{id:"openai",model:binding.model,async turn(){calls++;entered();await pending;return{text:"Hello from the slow synthetic provider.",toolUses:[],stop:"end",usage:{input:1,output:1}};}};}});
 const c=await connect(handle);try{
  const init=await c.request("initialize",{token:handle.token}),w=await c.request("workspace.create",{label:"Slow mock",expectedRevision:init.workspace.revision});
  await c.request("workspace.connection.synthetic",{workspaceId:w.workspaceId,expectedGeneration:w.resourceGeneration,expectedRevision:0});
  const requestId=randomUUID(),params={workspaceId:w.workspaceId,expectedGeneration:w.resourceGeneration,agentId:w.selectedAgentId,message:"hello",requestId,source:"ui"};
  const ack=await c.request("workspace.session.send",params);assert.equal(typeof ack.runId,"string");await ready;
  const receiptParams={workspaceId:w.workspaceId,expectedGeneration:w.resourceGeneration,agentId:w.selectedAgentId,requestId};
  const receipt=await c.request("workspace.session.receipt",receiptParams);assert.equal(receipt.state,"accepted");assert.equal(receipt.runId,ack.runId);assert.equal(receipt.source,"ui");assert.equal(receipt.sourceAssurance,"client_declared");
  assert.equal((await c.request("workspace.snapshot",{workspaceId:w.workspaceId,agentId:w.selectedAgentId})).conversation.state,"running");
  for(let i=0;i<3;i++)await c.request("workspace.session.receipt",receiptParams);assert.equal(calls,1);
  await assert.rejects(c.request("workspace.session.send",{...params,requestId:randomUUID(),source:"delegation"}),/source/);
  await assert.rejects(c.request("workspace.session.receipt",{...receiptParams,expectedGeneration:randomUUID()}),/generation/);
   // A pure greeting now closes with the Host no-tool proof; receipt reads must still start zero additional model calls.
  release();await until(async()=>{const view=await c.request("workspace.snapshot",{workspaceId:w.workspaceId,agentId:w.selectedAgentId});return view.conversation.state==="completed"&&view.conversation.taskState==="completed"&&view.conversation.completion?.state==="verified";});assert.equal(calls,1);
 }finally{release();await c.close();await handle.close();}
});


test("two answer connections compete for one durable question; stale/cross-scope answers never restart work", async () => {
 const root=dir();let calls=0;
 const handle=await startLocalWorkspaceServe({host:"127.0.0.1",port:0,cwd:root},{root,version:"synthetic",providerFactory(_connection,binding){return{id:"openai",model:binding.model,async turn(){
  calls++;return calls===1?{text:"",toolUses:[{id:randomUUID(),name:"ask_user",input:{question:"Which synthetic target?",options:["Alpha","Beta"]}}],stop:"tool_use",usage:{input:1,output:1}}:{text:"Answer retained",toolUses:[],stop:"end",usage:{input:1,output:1}};
 }};}});
 const a=await connect(handle),b=await connect(handle);
 try {
  const init=await a.request("initialize",{token:handle.token});await b.request("initialize",{token:handle.token});
  assert(init.capabilities.includes("workspace.user-interaction.v1"));
  const w=await a.request("workspace.create",{label:"Question",expectedRevision:init.workspace.revision});
  await a.request("workspace.connection.synthetic",{workspaceId:w.workspaceId,expectedGeneration:w.resourceGeneration,expectedRevision:0});
  // This fixture tests durable in-process ask recovery, distinct from native outcome-unknown refusal.
  const before=await a.request("workspace.snapshot",{workspaceId:w.workspaceId,agentId:w.selectedAgentId});
  const agent=before.agents.find(row=>row.agentId===w.selectedAgentId);
  await a.request("workspace.agents.setPermissionTier",{workspaceId:w.workspaceId,expectedGeneration:w.resourceGeneration,agentId:agent.agentId,permissionTier:"controlled",configRevision:agent.configRevision,agentEpoch:agent.agentEpoch});
  const base={workspaceId:w.workspaceId,expectedGeneration:w.resourceGeneration,agentId:w.selectedAgentId};
  const first=await a.request("workspace.session.send",{...base,message:"Clarify this target",requestId:randomUUID()});
  const pending=await until(async()=>{const view=await a.request("workspace.snapshot",{workspaceId:w.workspaceId,agentId:w.selectedAgentId});return view.conversation.state==="awaiting_user"?view.conversation.pendingQuestion:null;});
  await assert.rejects(a.request("workspace.session.send",{...base,message:"Guess instead",requestId:randomUUID()}),/specific answer/);
  await assert.rejects(a.request("workspace.session.answer",{...base,questionId:randomUUID(),message:"Alpha",requestId:randomUUID()}),/specific answer|changed/);
  await assert.rejects(a.request("workspace.session.answer",{...base,expectedGeneration:randomUUID(),questionId:pending.id,message:"Alpha",requestId:randomUUID()}),/generation/);
  const requests=[{...base,questionId:pending.id,message:"Alpha",requestId:randomUUID()},{...base,questionId:pending.id,message:"Beta",requestId:randomUUID()}];
  const results=await Promise.allSettled([a.request("workspace.session.answer",requests[0]),b.request("workspace.session.answer",requests[1])]);
  assert.equal(results.filter(row=>row.status==="fulfilled").length,1);assert.equal(results.filter(row=>row.status==="rejected").length,1);
  const index=results.findIndex(row=>row.status==="fulfilled"),accepted=results[index].value;
  assert.equal(accepted.runId,first.runId);
  await until(async()=>{const view=await a.request("workspace.snapshot",{workspaceId:w.workspaceId,agentId:w.selectedAgentId});return view.conversation.state==="blocked"&&view.conversation.taskState==="paused";});
  assert.equal(calls,2);
  const replay=await a.request("workspace.session.answer",requests[index]);assert.equal(replay.duplicate,true);assert.equal(calls,2);
  await assert.rejects(a.request("workspace.session.answer",{...requests[index],message:"Other answer"}),/another request/);
  const receipt=await a.request("workspace.session.receipt",{...base,requestId:requests[index].requestId});assert.equal(receipt.state,"accepted");assert.equal(receipt.runId,first.runId);
  const other=await a.request("workspace.create",{label:"Other",expectedRevision:(await a.request("workspace.list")).revision});
  await assert.rejects(a.request("workspace.session.answer",{workspaceId:other.workspaceId,expectedGeneration:other.resourceGeneration,agentId:other.selectedAgentId,questionId:pending.id,message:"Alpha",requestId:randomUUID()}),/changed|no answer/);
  assert.equal(calls,2);
 } finally {await a.close();await b.close();await handle.close();}
});

test("RPC stops a saved question only from the selected private conversation", async () => {
  const root = dir();
  let modelCalls = 0;
  const handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0, cwd: root }, {
    root, version: "synthetic", providerFactory(_connection, binding) {
      return { id: "openai", model: binding.model, async turn() {
        modelCalls++;
        return { text: "", stop: "tool_use", usage: { input: 1, output: 1 }, toolUses: [
          { id: randomUUID(), name: "ask_user", input: { question: "Which format?", options: ["PDF", "Markdown"] } },
        ] };
      } };
    },
  });
  const owner = await connect(handle), other = await connect(handle);
  try {
    const init = await owner.request("initialize", { token: handle.token });
    await other.request("initialize", { token: handle.token });
    const workspace = await owner.request("workspace.create", { label: "Question", expectedRevision: init.workspace.revision });
    const scope = { workspaceId: workspace.workspaceId, expectedGeneration: workspace.resourceGeneration };
    const select = async (client, workspaceId) => client.request("workspace.select", {
      workspaceId, expectedRevision: (await client.request("workspace.list")).revision,
    });
    await select(owner, scope.workspaceId);
    await owner.request("workspace.connection.synthetic", { ...scope, expectedRevision: 0 });
    const main = workspace.agents.find(row => row.agentId === workspace.selectedAgentId);
    const target = { ...scope, agentId: main.agentId };
    const read = async () => (await owner.request("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: main.agentId })).conversation;
    await owner.request("workspace.agents.setPermissionTier", { ...target, permissionTier: "controlled",
      configRevision: main.configRevision, agentEpoch: main.agentEpoch });
    const roster = await owner.request("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: main.agentId });
    await owner.request("workspace.agents.createBatch", { ...scope, expectedCatalogRevision: roster.agentRevision,
      runId: randomUUID(), rows: [{ draftKey: "other", username: "other", profile: { displayName: "Other colleague" },
        instructions: "Synthetic fixture", runtimeId: "pi", permissionTier: "controlled" }] });
    const colleague = (await owner.request("workspace.snapshot", { workspaceId: scope.workspaceId, agentId: main.agentId }))
      .agents.find(row => row.kind === "colleague");
    const { runId } = await owner.request("workspace.session.send", { ...target, message: "Prepare a report", requestId: randomUUID() });
    const before = await until(async () => {
      const view = await read();
      return view.state === "awaiting_user" ? view : null;
    });
    const stop = { ...target, runId };
    const expectRejected = async () => {
      await assert.rejects(other.request("workspace.session.cancel", stop), /another view/);
      assert.equal((await read()).revision, before.revision);
    };
    await expectRejected();
    const elsewhere = await other.request("workspace.create", { label: "Other Workspace",
      expectedRevision: (await other.request("workspace.list")).revision });
    await select(other, elsewhere.workspaceId);
    await expectRejected();
    await select(other, scope.workspaceId);
    await other.request("workspace.agent.select", { ...scope, agentId: colleague.agentId });
    await expectRejected();
    const kept = await read();
    assert.equal(kept.pendingQuestion.id, before.pendingQuestion.id);
    assert.equal(kept.closedInteractions, undefined);
    assert.equal(modelCalls, 1);

    await other.request("workspace.agent.select", target);
    await other.request("workspace.session.cancel", stop);
    const stopped = await read();
    assert.equal(stopped.state, "cancelled");
    assert.equal(stopped.pendingQuestion, null);
    assert.deepEqual(stopped.closedInteractions, [{ kind: "ask_user_question", requestId: before.pendingQuestion.id,
      runId, taskId: before.taskId, outcome: "aborted" }]);
    assert.equal(modelCalls, 1);
  } finally { await owner.close(); await other.close(); await handle.close(); }
});

test("question follow-up RPC verifies a later non-answer and publishes a durable withdrawal", async () => {
  const root = dir(), originalMessage = randomUUID();
  const observed = [];
  const handle = await startLocalWorkspaceServe({ host: "127.0.0.1", port: 0, cwd: root }, {
    root, version: "synthetic", providerFactory(_connection, binding) {
      return { id: "openai", model: binding.model, async turn(args) {
        const call = observed.push(args);
        if (call === 1) return { text: "", stop: "tool_use", toolUses: [
          { id: randomUUID(), name: "ask_user", input: { question: "Which format?", options: ["PDF", "Markdown"] } },
        ] };
        if (call > 4) return { text: "Now continuing explicitly.", stop: "end", toolUses: [] };
        const { questionId, afterMessageId } = JSON.parse(args.history.at(-1).content);
        const withdrawal = { id: randomUUID(), name: "withdraw_question",
          input: { questionId, afterMessageId: call === 2 ? originalMessage : afterMessageId } };
        return { text: "", stop: "tool_use", toolUses: call === 3
          ? [withdrawal, { id: randomUUID(), name: "workspace_write", input: { path: "never.txt", content: "never" } }]
          : [withdrawal] };
      } };
    },
  });
  const owner = await connect(handle), other = await connect(handle);
  try {
    const init = await owner.request("initialize", { token: handle.token });
    assert(init.capabilities.includes("workspace.question-withdrawal.v1"));
    await other.request("initialize", { token: handle.token });
    const w = await owner.request("workspace.create", { label: "Follow-up", expectedRevision: init.workspace.revision });
    await owner.request("workspace.select", { workspaceId: w.workspaceId, expectedRevision: (await owner.request("workspace.list")).revision });
    const scope = { workspaceId: w.workspaceId, expectedGeneration: w.resourceGeneration, agentId: w.selectedAgentId };
    await owner.request("workspace.connection.synthetic", { workspaceId: w.workspaceId, expectedGeneration: w.resourceGeneration, expectedRevision: 0 });
    const main = w.agents.find(row => row.agentId === w.selectedAgentId);
    await owner.request("workspace.agents.setPermissionTier", { ...scope, permissionTier: "controlled",
      configRevision: main.configRevision, agentEpoch: main.agentEpoch });
    const sent = await owner.request("workspace.session.send", { ...scope, message: "Prepare the fixture report", requestId: originalMessage, source: "ui" });
    const read = async () => (await owner.request("workspace.snapshot", { workspaceId: w.workspaceId, agentId: w.selectedAgentId })).conversation;
    const pending = await until(async () => { const view = await read(); return view.state === "awaiting_user" ? view : null; });
    const questionId = pending.pendingQuestion.id;
    assert.equal(pending.pendingInteractions[0].metadata.canFollowUp, true);
    const params = { ...scope, questionId, message: "Change of plan: I no longer need a report." };
    const followUp = (client, extra = {}) => client.request("workspace.session.follow-up-question", { ...params, requestId: randomUUID(), ...extra });
    await assert.rejects(followUp(other), /view/);
    await assert.rejects(followUp(owner, { requestId: originalMessage }), /request/);
    await assert.rejects(followUp(owner, { questionId: randomUUID() }), /ordinary question/);
    assert.equal(observed.length, 1);
    for (let call = 2; call <= 3; call++) {
      assert.equal((await followUp(owner)).runId, sent.runId);
      const retained = await until(async () => { const view = await read(); return observed.length === call && view.state === "awaiting_user" ? view : null; });
      assert.equal(retained.pendingQuestion.id, questionId);
      assert.equal(retained.closedInteractions, undefined);
      assert.deepEqual(observed[call - 1].tools.map(tool => tool.name), ["withdraw_question"]);
    }
    const requestId = randomUUID();
    assert.equal((await followUp(owner, { requestId })).runId, sent.runId);
    const closed = await until(async () => { const view = await read(); return view.state === "blocked" && view.closedInteractions?.length ? view : null; });
    assert.equal(closed.pendingQuestion, null);
    const [receipt] = closed.closedInteractions;
    assert.deepEqual(receipt, { kind: "ask_user_question", requestId: questionId, runId: sent.runId, taskId: pending.taskId,
      outcome: "withdrawn", afterMessageId: requestId, afterMessageAt: new Date(receipt.afterMessageAt).toISOString() });
    assert.equal(closed.history.at(-1).content, params.message);
    assert.equal(observed.length, 4);
    assert.equal((await followUp(owner, { requestId })).duplicate, true);
    await assert.rejects(owner.request("workspace.session.answer", { ...scope, questionId, message: "PDF", requestId: randomUUID() }), /changed|no answer/);
    const resumed = await owner.request("workspace.session.resume", { ...scope, message: "/continue", requestId: randomUUID(), source: "ui" });
    assert.equal(resumed.runId, sent.runId);
    await until(async () => observed.length === 5 && (await read()).state !== "running");
  } finally { await owner.close(); await other.close(); await handle.close(); }
});

test("chat recovery RPC sends a fresh task with explicit intent even when text says continue", async () => {
 const root=dir();let calls=0;
 const handle=await startLocalWorkspaceServe({host:"127.0.0.1",port:0,cwd:root},{root,version:"synthetic",providerFactory(_connection,binding){return{
  id:"openai",model:binding.model,async turn(){
   calls++;
   return calls===1?{text:"",toolUses:[{id:randomUUID(),name:"ask_user",input:{question:"Which target?"}}],stop:"tool_use",usage:{input:1,output:1}}
    :{text:"Fresh task received",toolUses:[],stop:"end",usage:{input:1,output:1}};
  },
 };}});
 const client=await connect(handle);
 try{
  const init=await client.request("initialize",{token:handle.token});assert(init.capabilities.includes("workspace.chat-recovery.v1"));
  const w=await client.request("workspace.create",{label:"Fresh fixture",expectedRevision:init.workspace.revision});
  const scope={workspaceId:w.workspaceId,expectedGeneration:w.resourceGeneration};
  await client.request("workspace.connection.synthetic",{...scope,expectedRevision:0});
  const agent=w.agents.find(row=>row.agentId===w.selectedAgentId);
  const params={...scope,agentId:agent.agentId};
  await client.request("workspace.agents.setPermissionTier",{...params,permissionTier:"controlled",configRevision:agent.configRevision,agentEpoch:agent.agentEpoch});
  const first=await client.request("workspace.session.send",{...params,message:"Clarify target",requestId:randomUUID()});
  const snapshot=()=>client.request("workspace.snapshot",{workspaceId:w.workspaceId,agentId:agent.agentId});
  await until(async()=>(await snapshot()).conversation.pendingQuestion);
  const fresh={...params,startFresh:true,message:"继续",requestId:randomUUID()};
  await assert.rejects(client.request("workspace.session.resume",fresh),/fresh Workspace/);
  const next=await client.request("workspace.session.send",fresh);
  assert.notEqual(first.runId,next.runId);
  await until(async()=>calls===2&&!(await snapshot()).conversation.pendingQuestion);
  assert.equal((await client.request("workspace.session.send",fresh)).duplicate,true);
  assert.equal(calls,2);
 }finally{await client.close();await handle.close();}
});
