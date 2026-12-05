import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  ADVERTISED_PREVIEW_FORMATS, FILE_PREVIEW_CAPABILITY, decodePreviewOutput, isPreviewId,
  negotiatedPreviewFormats, newPreviewId, parsePreviewRequest, projectPreviewRef, visiblePreviewText,
} from "../dist/workspace/file-preview-contract.js";
import { WorkspaceFilePreviewTickets } from "../dist/workspace/file-preview-tickets.js";

const scope = { clientId:"socket-1", nativeBindingId:"binding-1", instanceId:"instance-1", workspaceId:"workspace-1",
  generation:"generation-1", viewEpoch:7, agentId:"agent-1", agentEpoch:1, sessionId:"session-1",
  messageDigest:"a".repeat(64), grantId:"grant-1", grantRevision:3 };
const source = {kind:"saved-message", historyIndex:7, start:4, digest:scope.messageDigest};
const target = { root:"/synthetic-root", components:["docs","sample.csv"], format:"csv", exactNativeNames:true,
  witness:{ actualPath:"/synthetic-root/docs/sample.csv", volumeId:"87654321-0000-0000-0000-000000000001",
    rootDevice:"42", rootInode:"123", leafDevice:"42", leafInode:"456", directoryChainSha256:"b".repeat(64),
    size:101, modifiedNs:"1741012345123456789", changedNs:"1741012345123456789" }};
const approve = () => true;
const denied = {message:"Workspace file preview unavailable"};
const raw = value => Buffer.from(JSON.stringify(value));
const list = {kind:"csv",rows:[[{kind:"text",display:"sample"}]],shownRows:1,shownColumns:1,totalRows:1,moreRows:false,moreColumns:false};
const md = {kind:"md",presentation:"plain",complete:true,text:"# ok"};
const register = (r, check=approve) => r.reference(scope,source,target,check);
function visible(r, check=approve) {
 const ref=register(r,check); const {previewId,ticketId}=r.issue(ref.referenceId,scope);
 r.open(previewId,ticketId,scope,target.witness,true);
 r.confirm(previewId,ticketId,scope,target.witness,true);
 return previewId;
}

test("typed IDs and closed renderer requests reject all legacy and cross-operation ID types", () => {
 const ref=newPreviewId("prf","csv"), pv=newPreviewId("prv","csv"), tk=newPreviewId("prt","csv");
 assert.ok(isPreviewId(ref,"prf","csv")); assert.ok(isPreviewId(newPreviewId("prf","md"),"prf","md"));
 for (const id of [pv,tk,"a".repeat(64),"87654321-0000-0000-0000-000000000001",ref+"\n",newPreviewId("prf","md")])
  assert.equal(isPreviewId(id,"prf","csv"),false);
 assert.deepEqual(parsePreviewRequest({op:"start",referenceId:ref}),{op:"start",referenceId:ref});
 for (const v of [{op:"start",referenceId:pv},{op:"start",referenceId:ref,path:"/x"},
  {op:"start",referenceId:ref,confirmed:true},{op:"sheet",previewId:pv,index:0},{op:"start",referenceId:"prf1_pdf_"+"a".repeat(32)}])
  assert.equal(parsePreviewRequest(v),undefined);
});
test("new Core has no advertised formats; old snapshot stays identical and simulated reviewed negotiation filters", () => {
 const card={name:"sample.csv",bytes:101}, ref=register(new WorkspaceFilePreviewTickets());
 assert.deepEqual(ADVERTISED_PREVIEW_FORMATS,[]);
 assert.deepEqual(negotiatedPreviewFormats([FILE_PREVIEW_CAPABILITY],["csv"],true),[]);
 assert.strictEqual(projectPreviewRef(card,ref,[]),card);
 assert.deepEqual(negotiatedPreviewFormats([],["csv"],true,["csv"]),[]);
 assert.deepEqual(negotiatedPreviewFormats([FILE_PREVIEW_CAPABILITY],["csv"],false,["csv"]),[]);
 assert.deepEqual(negotiatedPreviewFormats([FILE_PREVIEW_CAPABILITY],["csv","pdf"],true,["csv"]),["csv"]);
 const negotiated=negotiatedPreviewFormats([FILE_PREVIEW_CAPABILITY],["csv","md"],true,["csv"]);
 assert.deepEqual(negotiated,["csv"]); assert.deepEqual(projectPreviewRef(card,ref,negotiated),{...card,preview:ref});
});
test("source and witness metadata separate from message text and require native exact names", () => {
 const registry=new WorkspaceFilePreviewTickets(), msg={text:"synthetic text"};
 const digest=createHash("sha256").update(JSON.stringify(msg.text)).digest("hex");
 const ref=registry.reference({...scope,messageDigest:digest},{...source,digest},target,approve);
 assert.deepEqual(msg,{text:"synthetic text"});
 assert.equal(Object.hasOwn(ref,"path"),false); assert.equal(Object.hasOwn(ref,"root"),false);
 for (const x of [{...target,exactNativeNames:false},{...target,witness:{...target.witness,size:5_000_001}},
  {...target,witness:{...target.witness,leafDevice:"43"}},{...target,components:["..","sample.csv"]},
  {...target,witness:{...target.witness,actualPath:"/different/a.csv"}}])
  assert.throws(()=>registry.reference(scope,source,x,approve),denied);
});
test("registry gates each stage, consumes references and operation ticket, no refresh after close", () => {
 const phases=[], registry=new WorkspaceFilePreviewTickets();
 const ref=register(registry,(phase)=>{phases.push(phase);return true;});
 const {previewId,ticketId}=registry.issue(ref.referenceId,scope);
 assert.throws(()=>registry.issue(ref.referenceId,scope),denied);
 assert.throws(()=>registry.confirm(previewId,ticketId,scope,target.witness,true),denied);
 registry.open(previewId,ticketId,scope,target.witness,true);
 assert.throws(()=>registry.open(previewId,ticketId,scope,target.witness,true),denied);
 registry.confirm(previewId,ticketId,scope,target.witness,true);
 assert.throws(()=>registry.confirm(previewId,ticketId,scope,target.witness,true),denied);
 assert.equal(registry.check(previewId,scope,target.witness,true),true);
 registry.close(previewId,scope);
 assert.throws(()=>registry.check(previewId,scope,target.witness,true),denied);
 assert.deepEqual(phases,["reference","issue","open","return","check"]);
});
test("cross-scope controls including native instance, view and grant revision reject", () => {
 for (const key of ["clientId","nativeBindingId","instanceId","workspaceId","generation","viewEpoch","agentId","agentEpoch","sessionId","grantId","grantRevision","messageDigest"]) {
  const r=new WorkspaceFilePreviewTickets(), ref=register(r);
  assert.throws(()=>r.issue(ref.referenceId,{...scope,[key]:"other"}),denied);
 }
});
test("witness drift, revocation during all callbacks and async approval cannot advance", () => {
 for (const phase of ["reference","issue","open","return","check"]) {
  const r=new WorkspaceFilePreviewTickets();
  assert.throws(()=>{const id=visible(r,(current)=>{if(current===phase)r.invalidate();return true;});
   r.check(id,scope,target.witness,true);},denied);
 }
 const r=new WorkspaceFilePreviewTickets(), ref=register(r);
 const issued=r.issue(ref.referenceId,scope);
 assert.throws(()=>r.open(issued.previewId,issued.ticketId,scope,{...target.witness,modifiedNs:"2"},true),denied);
 assert.throws(()=>register(r,async()=>true),denied);
});
test("operation deadline and visible lease expiry do not extend through polling", () => {
 let t=0;
 const r=new WorkspaceFilePreviewTickets(()=>t);
 const ref=register(r), issued=r.issue(ref.referenceId,scope);
 t=3000; assert.throws(()=>r.open(issued.previewId,issued.ticketId,scope,target.witness,true),denied);
 t=4000;const missed=visible(r); t=6000;
 assert.throws(()=>r.check(missed,scope,target.witness,true),denied);
 const id=visible(r); for(let i=1;i<300;i++){t=6000+i*1000;assert.equal(r.check(id,scope,target.witness,true),true);}
 t=306000; assert.throws(()=>r.check(id,scope,target.witness,true),denied);
});
test("typed worker output validates dimensions and full canonical JSON, rejects extra or duplicate keys", () => {
 assert.deepEqual(decodePreviewOutput(raw(list),"csv"),list);
 assert.deepEqual(decodePreviewOutput(raw(md),"md"),md);
 for (const value of [{...list,shownRows:2},{...list,totalRows:2},{...list,moreRows:true},
  {...list,rows:[[{kind:"formula",display:"1"}]]},{...list,rows:[[{kind:"text",display:"x".repeat(4097)}]]},
  {...list,rows:[[{kind:"text",display:"a",clipped:false}]]},{...list,path:"/x"},{...list,shownColumns:2}])
  assert.equal(decodePreviewOutput(raw(value),"csv"),undefined);
 for(const v of [Buffer.from('{"kind":"md","kind":"md","presentation":"plain","complete":true,"text":"# ok"}'),
  raw({...md,text:"a\0"}),raw({...md,text:"\uD800"}),raw({...md,complete:false}),raw({...md,text:"x".repeat(1000001)}),raw({...md,html:"<a>"}),raw(list)])
  assert.equal(decodePreviewOutput(v,"md"),undefined);
 assert.equal(decodePreviewOutput(Buffer.from([0xff]),"md"),undefined);
 assert.equal(visiblePreviewText("A\u202eB\u200bC"),"A\\u202eB\\u200bC");
});

// R1: isolate each guard from later authority callbacks: valid witness, scope,
// source or deadline everywhere except the one value under test.
for (const phase of ["open", "return", "check"]) {
 test(`R1 exact native names required at ${phase}`, () => {
  const r=new WorkspaceFilePreviewTickets(), ref=register(r);
  const {previewId,ticketId}=r.issue(ref.referenceId,scope);
  if (phase !== "open") r.open(previewId,ticketId,scope,target.witness,true);
  if (phase === "check") r.confirm(previewId,ticketId,scope,target.witness,true);
  const call = phase === "open" ? () => r.open(previewId,ticketId,scope,target.witness,false)
    : phase === "return" ? () => r.confirm(previewId,ticketId,scope,target.witness,false)
    : () => r.check(previewId,scope,target.witness,false);
  assert.throws(call,denied);
  assert.throws(()=>r.check(previewId,scope,target.witness,true),denied);
 });
}
test("R1 reference digest must bind the current message for each saved source type", () => {
 const r=new WorkspaceFilePreviewTickets();
 for(const wrong of [{...source,digest:"b".repeat(64)},
  {kind:"work-card",attemptId:"synthetic-attempt",index:1,digest:"b".repeat(64)}]) {
  let checked=0;
  assert.throws(()=>r.reference(scope,wrong,target,()=>{checked++;return true;}),denied);
  assert.equal(checked,0);
 }
 assert.ok(register(r).referenceId);
});

test("R2 visible text escapes every Unicode Cf code point including supplementary tags", () => {
 const expected=c=>c<=0xffff?`\\u${c.toString(16).padStart(4,"0")}`:`\\u{${c.toString(16)}}`;
 const cf=[];
 for(let cp=0;cp<=0x10ffff;cp++) {
  const c=String.fromCodePoint(cp);
  if (/\p{Cf}/u.test(c)) {
   cf.push(cp);
   assert.equal(visiblePreviewText(c),expected(cp),`U+${cp.toString(16)}`);
  }
 }
 assert.ok(cf.length>=149);
 for(const cp of [0x00ad,0x0600,0x180e,0x206a,0x206f,0xfff9,0xfffb,0xe0001,0xe0020,0xe007f])
  assert.equal(visiblePreviewText(String.fromCodePoint(cp)),expected(cp));
 assert.equal(visiblePreviewText("\u2065"),"\\u2065");
 assert.equal(visiblePreviewText("plain 中文 📄 e\u0301\n"),"plain 中文 📄 e\u0301\n");
 const tagged=String.fromCodePoint(0xe0020,0xe007f);
 assert.equal(visiblePreviewText("A"+tagged+"B"),"A\\u{e0020}\\u{e007f}B");
});

test("R3 bounded future formats are ignored without discarding reviewed known formats", () => {
 const caps=[FILE_PREVIEW_CAPABILITY];
 assert.deepEqual(negotiatedPreviewFormats(caps,["pdf","csv","xlsx","md","future","csv"],true,["md","csv"]),["md","csv"]);
 assert.deepEqual(negotiatedPreviewFormats(caps,["pdf","csv","xlsx","md"],true,["md"]),["md"]);
 assert.deepEqual(negotiatedPreviewFormats(caps,["pdf","xlsx"],true,["md","csv"]),[]);
 assert.deepEqual(negotiatedPreviewFormats(caps,["csv","future"],true),[]);
 for(const bad of [["csv",null],["csv",1],["md",""],["md","x".repeat(65)],["csv","x\u202e"],["md",...Array(32).fill("future")],["csv",,...[]]]) {
  assert.deepEqual(negotiatedPreviewFormats(caps,bad,true,["md","csv"]),[]);
 }
 assert.deepEqual(negotiatedPreviewFormats(caps,["md",...Array(31).fill("future")],true,["md"]),["md"]);
});

test("R4 each client has its own shared ref and lease quota; issued reference does not consume two slots", () => {
 let now=0;
 const r=new WorkspaceFilePreviewTickets(()=>now);
 const first=Array.from({length:96},()=>register(r));
 assert.throws(()=>register(r),denied);
 const other={...scope,clientId:"socket-2",nativeBindingId:"binding-2"};
 assert.ok(r.reference(other,source,target,approve).referenceId);
 const {previewId,ticketId}=r.issue(first[0].referenceId,scope);
 assert.throws(()=>register(r),denied);
 r.open(previewId,ticketId,scope,target.witness,true);
 r.confirm(previewId,ticketId,scope,target.witness,true);
 assert.throws(()=>register(r),denied);
 r.close(previewId,scope);
 assert.ok(register(r).referenceId);
 assert.throws(()=>register(r),denied);
 now=300000;
 assert.ok(register(r).referenceId);
});

test("R4 registry retains a finite global cap across distinct clients, then frees invalidated rows", () => {
 const r=new WorkspaceFilePreviewTickets();
 for(let i=0;i<1024;i++) {
  const different={...scope,clientId:`client-${i}`};
  r.reference(different,source,target,approve);
 }
 assert.throws(()=>register(r),denied);
 r.invalidate(row=>row.clientId==="client-1");
 assert.ok(register(r).referenceId);
 assert.throws(()=>r.reference({...scope,clientId:"last"},source,target,approve),denied);
});

test("R4 display lifetime starts at final successful open confirmation, not card reference creation", () => {
 let now=0;
 const r=new WorkspaceFilePreviewTickets(()=>now);
 const stale=register(r), late=register(r);
 now=299999;
 const {previewId,ticketId}=r.issue(late.referenceId,scope);
 now=300000;
 assert.throws(()=>r.issue(stale.referenceId,scope),denied);
 r.open(previewId,ticketId,scope,target.witness,true);
 now=300001;
 r.confirm(previewId,ticketId,scope,target.witness,true);
 for(let i=1;i<300;i++) {
  now=300001+i*1000;
  assert.equal(r.check(previewId,scope,target.witness,true),true);
 }
 now=600000;assert.equal(r.check(previewId,scope,target.witness,true),true);
 now=600001;assert.throws(()=>r.check(previewId,scope,target.witness,true),denied);
});
