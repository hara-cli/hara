import assert from "node:assert/strict";
import test from "node:test";
import { WorkspaceFilePreviewTickets } from "../dist/workspace/file-preview-tickets.js";

const scope={clientId:"client",nativeBindingId:"binding",instanceId:"instance",credentialEpoch:1,workspaceId:"ws",generation:"g",viewEpoch:1,agentId:"agent",agentEpoch:1,sessionId:"s",grantId:"grant",grantRevision:1,messageDigest:"a".repeat(64)};
const source={kind:"saved-message",historyIndex:1,start:1,digest:scope.messageDigest};
const plan={root:"/fixture-root",rootLabel:"fixture-root",components:["notes","sample.md"],format:"md",volumeId:"87654321-0000-0000-0000-000000000001",rootDevice:"42",rootInode:"123"};
const observed={actualPath:"/fixture-root/notes/sample.md",volumeId:plan.volumeId,rootDevice:"42",rootInode:"123",leafDevice:"42",leafInode:"456",size:8,modifiedNs:"100",changedNs:"101",directoryChainSha256:"b".repeat(64)};
const yes=()=>true, denied={message:"Workspace file preview unavailable"};
const reserve=(r,s=source,p=plan,o=scope)=>r.reserve(o,s,p,yes,yes);
const register=(r,s=source,p=plan,o=scope)=>{
  const id=reserve(r,s,p,o);r.prepare(id,o);
  return r.register(id,o,p===plan?observed:{...observed,actualPath:p.root+"/"+p.components.join("/")},true);
};
test("C3/C4 provisional deduplication and stage/binding are exact; register cannot replay",()=>{
  const registry=new WorkspaceFilePreviewTickets();
  const id=reserve(registry);assert.equal(reserve(registry),id);
  assert.throws(()=>registry.issue(id,scope),denied);
  assert.throws(()=>registry.register(id,scope,observed,true),denied);
  const other={...scope,nativeBindingId:"other"};
  assert.throws(()=>registry.prepare(id,other),denied);
  assert.throws(()=>registry.locator({...scope,credentialEpoch:2},id,"provisional"),denied);
  assert.deepEqual(registry.prepare(id,scope),plan);
  assert.throws(()=>registry.prepare(id,scope),denied);
  const registered=registry.register(id,scope,observed,true);assert.equal(registered.referenceId,id);
  assert.equal(reserve(registry),id);
  assert.throws(()=>registry.register(id,scope,observed,true),denied);
  assert.throws(()=>registry.issue(id,other),denied);
  const issued=registry.issue(id,scope);
  assert.throws(()=>registry.open(issued.previewId,issued.ticketId,other,observed,true),denied);
  assert.throws(()=>registry.confirm(issued.previewId,issued.ticketId,scope,observed,true),denied);
  assert.throws(()=>registry.open(issued.previewId,issued.ticketId.replace("_md_","_csv_"),scope,observed,true),denied);
  registry.open(issued.previewId,issued.ticketId,scope,observed,true);
  registry.confirm(issued.previewId,issued.ticketId,scope,observed,true);
  assert.equal(registry.check(issued.previewId,scope,observed,true),true);
  registry.close(issued.previewId,scope);assert.throws(()=>registry.check(issued.previewId,scope,observed,true),denied);
  const second=reserve(registry);registry.prepare(second,scope);registry.discard(second,scope);
  assert.throws(()=>registry.register(second,scope,observed,true),denied);
});

test("C3 oldest unregistered eviction never evicts registered or another client",()=>{
  const r=new WorkspaceFilePreviewTickets(), registered=register(r);
  const other={...scope,clientId:"other",nativeBindingId:"other"};
  const otherRef=reserve(r,source,plan,other);
  const ids=[];
  for(let i=0;i<95;i++)ids.push(reserve(r,{...source,start:10+i}));
  const next=reserve(r,{...source,start:999});
  assert.throws(()=>r.locator(scope,ids[0],"provisional"),denied);
  assert.ok(r.locator(scope,ids[1],"provisional"));assert.ok(r.locator(other,otherRef,"provisional"));
  assert.ok(r.locator(scope,registered.referenceId,"registered"));
  assert.ok(r.locator(scope,next,"provisional"));
});
test("C7 frozen root label/components and format are checked before any native metadata output",()=>{
  const r=new WorkspaceFilePreviewTickets();
  for(const p of [{...plan,rootLabel:"other"},{...plan,rootLabel:"fixture\u202eroot"},{...plan,root:"/x",rootLabel:"/"},{...plan,components:["notes","../sample.md"]},
    {...plan,components:["notes","sample.csv"]},{...plan,components:["notes","x".repeat(256)+".md"]}])assert.throws(()=>reserve(r,source,p),denied);
  assert.throws(()=>reserve(r,{...source,digest:"b".repeat(64)}),denied);
  assert.throws(()=>r.reserve(scope,source,plan,()=>{r.invalidate();return true;},yes),denied);
  const id=reserve(r);r.prepare(id,scope);
  assert.throws(()=>r.register(id,scope,{...observed,rootInode:"456"},true),denied);
  assert.throws(()=>r.register(id,scope,observed,true),denied);
});
test("reference age starts at reserve, register cannot renew, failed/expired display emits after deletion",()=>{
  let now=0;const events=[];let r;
  r=new WorkspaceFilePreviewTickets(()=>now,scopes=>{
    events.push(scopes);
    if(events.length===1)assert.throws(()=>r.locator(scope,active,"display"),denied);
  });
  let id=reserve(r);now=299999;r.prepare(id,scope);r.register(id,scope,observed,true);
  now=300000;assert.throws(()=>r.issue(id,scope),denied);
  id=reserve(r);now+=300000;assert.throws(()=>r.prepare(id,scope),denied);
  const ref=register(r);const issued=r.issue(ref.referenceId,scope);let active=issued.previewId;
  r.open(active,issued.ticketId,scope,observed,true);r.confirm(active,issued.ticketId,scope,observed,true);
  r.invalidate(s=>s.clientId==="client");assert.equal(events.length,1);
  const next=register(r), issued2=r.issue(next.referenceId,scope);active=issued2.previewId;
  r.open(active,issued2.ticketId,scope,observed,true);r.confirm(active,issued2.ticketId,scope,observed,true);
  now+=2000;assert.throws(()=>r.check(active,scope,observed,true),denied);assert.equal(events.length,2);
});
