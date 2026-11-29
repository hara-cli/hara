import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {randomUUID} from "node:crypto";
import {WorkspaceResourceStorage,workspaceStateHome} from "../dist/workspace/resource-context.js";
import {WorkspaceColleagueHomes} from "../dist/workspace/colleague-homes.js";
import {LocalWorkspaceHost} from "../dist/workspace/local-host.js";
import {WorkspaceJsonState} from "../dist/workspace/local-state.js";
import {fixtureVolume,simulateStartupVolume} from "./helpers/project-volume-fixture.mjs";
const agent=()=>"ag_"+randomUUID();
function fixture(t){
 const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),"hara-colleague-home-"))),id="ws_"+randomUUID();
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));fs.mkdirSync(join(root,"home"),{mode:0o700});
 const storage=new WorkspaceResourceStorage(join(root,"home"),{schemaVersion:1,workspaceId:id,authority:{kind:"local",localAuthorityId:randomUUID()}});storage.initialize();
 const parent=join(root,"project"),project=join(parent,id);fs.mkdirSync(parent,{mode:0o700});fs.mkdirSync(project,{mode:0o700});
 return{root,id,storage,project,homes:new WorkspaceColleagueHomes(storage,project)};
}
test("Host-owned legacy project and colleague homes migrate after the startup volume is renumbered", {skip: typeof process.getuid !== "function"}, t => {
 const f=fixture(t),a=agent(),b=agent(),session=randomUUID(),request=randomUUID();
 simulateStartupVolume(t,f.root);
 f.homes.activateCodexSession(a,session,request);
 const one=f.homes.ensure(a),two=f.homes.ensure(b);
 const stateFile=f.storage.run(()=>join(workspaceStateHome(),".hara","workspace-colleague-homes-v1.json"));
 const read=()=>JSON.parse(fs.readFileSync(stateFile,"utf8"));
 const write=state=>fs.writeFileSync(stateFile,JSON.stringify(state)+"\n");
 const state=read(),oldDev=Number(one.project.dev)+1;
 const legacy=({root,ino})=>({root,ino,dev:oldDev});
 state.legacyProject=legacy(state.legacyProject);
 for(const row of state.homes)row.project=legacy(row.project);
 delete state.legacyDev;
 write(state);
 const reopened=new WorkspaceColleagueHomes(f.storage,f.project);
 assert.equal(reopened.view(a).available,true);
 assert.equal(one.project.volumeId,fixtureVolume);
 assert.deepEqual(read(),state,"view must not persist the upgrade");
 assert.deepEqual(reopened.ensure(a),one);
 assert.deepEqual(reopened.ensure(b),two);
 const migrated=read();
 assert.equal(migrated.legacyProject.volumeId,fixtureVolume);
 assert.equal(migrated.legacyProject.dev,one.project.dev);
 assert.deepEqual(migrated.homes.map(row=>row.project),[one.project,two.project]);
 assert.equal(reopened.legacyDeviceForProject(a,one.project),oldDev);
 assert.equal(reopened.legacyDeviceForProject(b,one.project),undefined);
 assert.equal(reopened.codexHomeActivated(a,session,[{requestId:request}]),true);
 const third=agent();
 assert.equal(reopened.ensure(third).project.volumeId,fixtureVolume,"new colleagues can use the migrated legacy project");

 const wrongVolume=read();
 wrongVolume.homes[0].project.volumeId="apfs:7ffa928d-1ac5-4cc7-be23-2c1b4acba982";
 write(wrongVolume);
 assert.equal(reopened.view(a).available,false);
 assert.throws(()=>reopened.ensure(a),{code:"workspace_primary_unavailable"});
 assert.deepEqual(read(),wrongVolume,"a same-device record with a different UUID must not be rewritten");
 write(state);
 fs.chmodSync(join(f.project,"colleagues"),0o755);
 assert.throws(()=>reopened.ensure(a),{code:"workspace_primary_unavailable"});
 assert.deepEqual(read(),state,"a non-private namespace cannot bootstrap old identities");
});
test("home metadata is read-only until lazy creation and identity survives reopen",t=>{
 const f=fixture(t),a=agent(),b=agent();fs.writeFileSync(join(f.project,"old-artifact.txt"),"Keep legacy artifact");
 assert.deepEqual(f.homes.view(a),{path:join(f.project,"colleagues",a),legacyPath:f.project,created:false,available:false,memoryScope:"private"});
 assert.equal(fs.existsSync(join(f.project,"colleagues")),false);
 const one=f.homes.ensure(a),two=f.homes.ensure(b);assert.notEqual(one.project.root,two.project.root);
 assert.equal(fs.readFileSync(join(f.project,"old-artifact.txt"),"utf8"),"Keep legacy artifact");
 const reopened=new WorkspaceColleagueHomes(f.storage,f.project);assert.deepEqual(reopened.ensure(a),one);assert.equal(reopened.view(a).available,true);
});
test("partial migration refuses an unproved sibling volume even when its old device number matches", {skip:typeof process.getuid!=="function"},t=>{
 const f=fixture(t),a=agent(),b=agent(),devices=simulateStartupVolume(t,f.root);
 const one=f.homes.ensure(a),two=f.homes.ensure(b);
 const file=f.storage.run(()=>join(workspaceStateHome(),".hara","workspace-colleague-homes-v1.json"));
 const state=JSON.parse(fs.readFileSync(file,"utf8")),oldDev=Number(one.project.dev)+1;
 const unpin=({root,ino})=>({root,ino,dev:oldDev});
 state.legacyProject=unpin(state.legacyProject);
 for(const row of state.homes)row.project=unpin(row.project);
 fs.writeFileSync(file,JSON.stringify(state)+"\n");
 assert.equal(f.homes.ensure(a).project.volumeId,fixtureVolume);
 const before=fs.readFileSync(file,"utf8");
 devices.set(two.project.root,BigInt(oldDev));
 assert.equal(f.homes.view(b).available,false);
 assert.throws(()=>f.homes.ensure(b),{code:"workspace_primary_unavailable"});
 assert.equal(fs.readFileSync(file,"utf8"),before);
});

test("same-device compatibility cannot enroll a non-private path or an owner-only proof lost during CAS", {skip:typeof process.getuid!=="function"},t=>{
 const f=fixture(t),a=agent();
 simulateStartupVolume(t,f.root);
 f.homes.ensure(a);
 const file=f.storage.run(()=>join(workspaceStateHome(),".hara","workspace-colleague-homes-v1.json"));
 const state=JSON.parse(fs.readFileSync(file,"utf8"));
 delete state.legacyProject.volumeId;
 delete state.homes[0].project.volumeId;
 const before=JSON.stringify(state)+"\n";
 fs.writeFileSync(file,before);
 const parent=dirname(f.project);
 fs.chmodSync(parent,0o755);
 assert.equal(f.homes.view(a).available,true,"exact legacy same-device checks remain readable");
 assert.equal(f.homes.ensure(a).project.volumeId,undefined);
 assert.equal(fs.readFileSync(file,"utf8"),before);
 fs.chmodSync(parent,0o700);
 const update=WorkspaceJsonState.prototype.update;
 const gate=t.mock.method(WorkspaceJsonState.prototype,"update",function (...args) {
  fs.chmodSync(parent,0o755);
  return update.apply(this,args);
 });
 assert.throws(()=>f.homes.ensure(a),{code:"workspace_primary_unavailable"});
 assert.equal(fs.readFileSync(file,"utf8"),before);
 gate.mock.restore();
 fs.chmodSync(parent,0o700);
 assert.equal(f.homes.ensure(a).project.volumeId,fixtureVolume);
});
test("a restarted Host can send a colleague message after legacy dev renumbering", {skip: typeof process.getuid !== "function"}, async t => {
 const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"hara-colleague-reboot-")));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const nativePlatform=process.platform;
 simulateStartupVolume(t,root);
 let host=new LocalWorkspaceHost(root);
 try {
  const {workspaceId}=host.createWorkspace("Reboot fixture",host.list().revision);
  host.configureSynthetic(workspaceId,0);
  const context=host.context(workspaceId);
  const colleague=context.resources.agents.create({username:"reboot-fixture",profile:{displayName:"Reboot fixture"},runtimeId:"pi"},context.resources.agents.list().revision);
  // Simulating the startup volume must not select macOS Seatbelt on a Linux runner.
  if(nativePlatform!=="darwin"&&colleague.permissionTier!=="controlled"){
   context.resources.agents.setPermissionTier(colleague.agentId,"controlled",colleague.configRevision,colleague.agentEpoch);
  }
  const home=context.homes.ensure(colleague.agentId);
  const stateFile=context.storage.run(()=>join(workspaceStateHome(),".hara","workspace-colleague-homes-v1.json"));
  await host.close();
  const state=JSON.parse(fs.readFileSync(stateFile,"utf8"));
  for(const identity of [state.legacyProject,state.homes[0].project]){
   delete identity.volumeId;
   identity.dev=Number(identity.dev)+1;
  }
  fs.writeFileSync(stateFile,JSON.stringify(state)+"\n");
  host=new LocalWorkspaceHost(root);
  host.select("client",workspaceId,host.list().revision);
  const send=await host.start("client",workspaceId,colleague.agentId,"生成 hello.md 並驗證",randomUUID());
  await host.wait(send.runId);
  const conversation=host.snapshot(workspaceId,colleague.agentId).conversation;
  assert.equal(conversation.state,"completed",conversation.blockReason??undefined);
  assert.equal(fs.readFileSync(join(home.project.root,"hello.md"),"utf8"),"hello workspace\n");
  const migrated=JSON.parse(fs.readFileSync(stateFile,"utf8"));
  assert.deepEqual(migrated.homes[0].project,home.project);
 } finally { await host.close(); }
});
test("an offline home or replacement inode never falls back or gets re-adopted",t=>{
 const f=fixture(t),a=agent(),row=f.homes.ensure(a),moved=join(f.root,"retained-home");fs.writeFileSync(join(row.project.root,"unique.txt"),"Preserve");fs.renameSync(row.project.root,moved);
 assert.equal(f.homes.view(a).available,false);assert.throws(()=>f.homes.ensure(a),error=>error.code==="workspace_primary_unavailable");assert.equal(fs.existsSync(row.project.root),false);
 fs.mkdirSync(row.project.root);assert.throws(()=>f.homes.ensure(a),error=>error.code==="workspace_primary_unavailable");assert.equal(fs.readFileSync(join(moved,"unique.txt"),"utf8"),"Preserve");
});
test("an offline legacy root is not recreated for an existing colleague",t=>{
 const f=fixture(t),a=agent();f.homes.ensure(a);const moved=join(f.root,"unmounted-fixture");fs.renameSync(f.project,moved);
 assert.throws(()=>f.homes.ensure(a),error=>error.code==="workspace_primary_unavailable");assert.equal(fs.existsSync(f.project),false);assert(fs.existsSync(moved));
});
test("unregistered folders and symlink namespaces preserve their unique data and give no grant",t=>{
 const f=fixture(t),a=agent(),home=join(f.project,"colleagues",a);fs.mkdirSync(home,{recursive:true});fs.writeFileSync(join(home,"unique.txt"),"Unregistered");
 assert.throws(()=>f.homes.ensure(a),error=>error.code==="workspace_primary_unavailable");assert.equal(f.homes.view(a).created,false);assert.equal(fs.readFileSync(join(home,"unique.txt"),"utf8"),"Unregistered");
 const other=fixture(t),outside=join(other.root,"outside");fs.mkdirSync(outside);fs.symlinkSync(outside,join(other.project,"colleagues"),"dir");
 assert.throws(()=>other.homes.ensure(a),error=>error.code==="workspace_primary_unavailable");assert.deepEqual(fs.readdirSync(outside),[]);
});
test("Codex cwd activation requires the matching committed reset, including after reopen",t=>{
 const f=fixture(t),a=agent(),session=randomUUID(),request=randomUUID();f.homes.activateCodexSession(a,session,request);
 assert.equal(f.homes.codexHomeActivated(a,session,[]),false);assert.equal(f.homes.codexHomeActivated(a,session,[{requestId:randomUUID()}]),false);
 assert.equal(f.homes.codexHomeActivated(a,session,[{requestId:request}]),true);assert.equal(f.homes.codexHomeActivated(a,randomUUID(),[{requestId:request}]),false);
 const reopened=new WorkspaceColleagueHomes(f.storage,f.project);reopened.activateCodexSession(a,session,request);assert.equal(reopened.codexHomeActivated(a,session,[{requestId:request}]),true);
});
test("paths cannot impersonate another Workspace or escape with a caller name",t=>{
 const f=fixture(t);assert.throws(()=>new WorkspaceColleagueHomes(f.storage,join(f.root,"project","ws_"+randomUUID())),error=>error.code==="workspace_primary_unavailable");
 for(const id of["../escape","name/child","ag_"+randomUUID()+"/..", ""]){assert.throws(()=>f.homes.path(id),error=>error.code==="workspace_primary_unavailable");assert.throws(()=>f.homes.ensure(id),error=>error.code==="workspace_primary_unavailable");}
 assert.equal(fs.existsSync(join(f.root,"escape")),false);
});

test("an interrupted later reset cannot erase a previously committed home activation",t=>{
 const f=fixture(t),a=agent(),session=randomUUID(),first=randomUUID(),uncommitted=randomUUID();f.homes.activateCodexSession(a,session,first);f.homes.activateCodexSession(a,session,uncommitted);
 const reopened=new WorkspaceColleagueHomes(f.storage,f.project);assert.equal(reopened.codexHomeActivated(a,session,[{requestId:first}]),true);assert.equal(reopened.codexHomeActivated(a,session,[]),false);
 reopened.activateCodexSession(a,session,uncommitted);assert.equal(reopened.codexHomeActivated(a,session,[{requestId:first}]),true);
});
