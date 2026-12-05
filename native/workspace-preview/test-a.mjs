// Explicit local Darwin synthetic acceptance; not an advertised capability or release gate.
// Run after tsc with modern Node, outside a nested sandbox if necessary.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, realpathSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { parseIsolatedLocalPreview } from "../../dist/workspace/file-preview-worker.js";

assert.equal(process.platform,"darwin");
const dir=mkdtempSync(join(realpathSync(tmpdir()),"hara-preview-a-fixture-"));
const cwd=realpathSync(new URL(".",import.meta.url).pathname);
const env={...process.env,MACOSX_DEPLOYMENT_TARGET:"13.3"};
const clang=(args)=>execFileSync("/usr/bin/clang",["-std=c11","-D_DARWIN_C_SOURCE","-mmacosx-version-min=13.3","-Wall","-Wextra","-Werror",...args],{cwd,env,stdio:["ignore","pipe","pipe"]});
const gate=join(dir,"gate");
const signing=["-framework","Security","-framework","CoreFoundation"];
const local=["-DHARA_PREVIEW_LOCAL_B",...signing];
const sign=path=>{execFileSync("/usr/bin/codesign",["--force","--sign","-","--options","runtime",path],{stdio:"pipe"});
 chmodSync(path,0o555);execFileSync("/usr/bin/codesign",["--verify","--strict",path],{stdio:"pipe"});};
const pin=path=>{const bytes=readFileSync(path);return {bytes,sha256:createHash("sha256").update(bytes).digest("hex"),
 cdhash:execFileSync(gate,["hash",path],{encoding:"utf8"}).trim()};};
const fixture=(name,source,extra=[])=>{
 const c=join(dir,name+".c"), exe=join(dir,name);writeFileSync(c,source,{mode:0o600});clang([c,...extra,"-o",exe]);sign(exe);return pin(exe);
};
let n=0;
async function check(name,fn){await fn();console.log(`ok ${++n} - ${name}`);}
try{
 const lib=join(dir,"preview.a"), worker=join(dir,"worker"), supervisor=join(dir,"supervisor");
 execFileSync(process.env.HARA_PREVIEW_RUSTC ?? join(process.env.HOME,".cargo/bin/rustc"),["--edition=2024","--crate-type","staticlib","-C","opt-level=2","-C","panic=abort","-C","strip=debuginfo","preview.rs","-o",lib],{cwd,env,stdio:["ignore","pipe","pipe"]});
 clang(["test-g3-audit-gate.c",...signing,"-lbsm","-o",gate]);sign(gate);
 clang(["worker.c",lib,"-o",worker]);clang(["supervisor.c",...local,"-O2","-o",supervisor]);sign(worker);sign(supervisor);
 const bundle={worker:pin(worker),supervisor:pin(supervisor),auditGate:pin(gate)};
 const preview=(f,input,b=bundle,deadline=performance.now()+3000,signal=new AbortController().signal)=>
  parseIsolatedLocalPreview(b,f,Buffer.isBuffer(input)?input:Buffer.from(input),deadline,signal);
 const rejects=(f,input,b=bundle)=>assert.rejects(preview(f,input,b),{message:"Workspace file preview unavailable"});
 console.log("TAP version 13");
 await check("MD complete plain text and UTF-8 BOM",async()=>{
  const text="# synthetic\n**text** <i>inert</i>\n";
  assert.deepEqual(await preview("md", "\uFEFF"+text),{kind:"md",presentation:"plain",complete:true,text});
 });
 await check("CSV quoted comma, escaped quote and embedded newline",async()=>{
  const t=await preview("csv",'name,value\r\n"A,B","line 1\nline ""2"""\r\n');
  assert.deepEqual(t.rows.map(r=>r.map(c=>c.display)),[["name","value"],["A,B",'line 1\nline "2"']]);assert.equal(t.totalRows,2);
 });
 await check("CSV exact counts with omitted rows and columns, no eager additional output",async()=>{
  const t=await preview("csv",Array.from({length:201},()=>Array(51).fill("x").join(",")).join("\n"));
  assert.equal(t.shownRows,200);assert.equal(t.shownColumns,50);assert.equal(t.totalRows,201);
  assert.equal(t.moreRows,true);assert.equal(t.moreColumns,true);
 });
 await check("CSV UTF-8 cell cap at character boundary",async()=>{
  const t=await preview("csv","é".repeat(2049));assert.equal(Buffer.byteLength(t.rows[0][0].display),4096);assert.equal(t.rows[0][0].clipped,true);
 });
 await check("MD exact input cap and one byte over",async()=>{
  const t=await preview("md","a".repeat(1_000_000));assert.equal(t.text.length,1_000_000);await rejects("md","a".repeat(1_000_001));
 });
 await check("CSV exact input cap and one byte over",async()=>{
  const t=await preview("csv","a".repeat(5_000_000));assert.equal(t.totalRows,1);assert.equal(t.rows[0][0].clipped,true);await rejects("csv","a".repeat(5_000_001));
 });
 await check("wrong format, control characters, malformed quotes and invalid UTF-8",async()=>{
  for(const f of ["csv","md"]) for(const input of ["%PDF-1.7","GIF89a","a\0b",Buffer.from([0xff])]) await rejects(f,input);
  for(const input of ['"unterminated','x"y','"a"tail','ok\n'.repeat(201)+'"unclosed']) await rejects("csv",input);
 });
 await check("CSV output budget fails rather than claims partial success",async()=>await rejects("csv",Array.from({length:200},()=>Array(50).fill("x".repeat(500)).join(",")).join("\n")));
 await check("tampered helper pin, deadline expired, unsupported format and concurrent slot",async()=>{
  await rejects("md","x",{...bundle,worker:{...bundle.worker,sha256:"0".repeat(64)}});
  await assert.rejects(preview("md","x",bundle,performance.now()-1));
  await rejects("pdf","x");
  const first=preview("md","x");await rejects("md","x");assert.equal((await first).text,"x");
 });
 await check("kernel peer dynamic CDHash and static worker CDHash reject wrong pins",async()=>{
  await rejects("md","synthetic",{...bundle,supervisor:{...bundle.supervisor,cdhash:"0".repeat(40)}});
  await rejects("md","synthetic",{...bundle,worker:{...bundle.worker,cdhash:"0".repeat(40)}});
  assert.equal((await preview("md","still usable")).text,"still usable");
 });
 // The probe has no access to real user data; check a fixture file, loopback
 // connection to a freshly allocated local listener, and a no-op child only.
 const canary=join(dir,"private-canary");writeFileSync(canary,"synthetic-only",{mode:0o600});
 const server=createServer(s=>s.destroy());await new Promise((r,j)=>{server.once("error",j);server.listen(0,"127.0.0.1",r);});
 try {
  const port=server.address().port;
  const probe=fixture("sandbox-probe",`
#include <fcntl.h>
#include <sys/socket.h>
#include <arpa/inet.h>
#include <sys/wait.h>
#include <unistd.h>
#include <stdio.h>
int main(void){
 int fd=open(${JSON.stringify(canary)},O_RDONLY);
 if(fd>=0){close(fd);return 1;}
 int s=socket(AF_INET,SOCK_STREAM,0);
 if(s>=0){struct sockaddr_in a={0};a.sin_family=AF_INET;a.sin_port=htons(${port});a.sin_addr.s_addr=htonl(INADDR_LOOPBACK);
  if(connect(s,(struct sockaddr*)&a,sizeof(a))==0){close(s);return 2;}close(s);}
 pid_t p=fork();if(p==0)_exit(0);if(p>0){waitpid(p,0,0);return 3;}
 fputs("{\\"kind\\":\\"md\\",\\"presentation\\":\\"plain\\",\\"complete\\":true,\\"text\\":\\"denied\\"}",stdout);
 return 0;
}`);
  await check("deny-default worker cannot open fixture canary, connect to loopback or fork",async()=>{
   assert.equal((await preview("md","",{...bundle,worker:probe})).text,"denied");
  });
 } finally {await new Promise(r=>server.close(r));}
 const bad=fixture("bad-output",'#include <stdio.h>\nint main(void){fputs("{\\"kind\\":\\"md\\",\\"kind\\":\\"md\\",\\"presentation\\":\\"plain\\",\\"complete\\":true,\\"text\\":\\"x\\"}",stdout);return 0;}');
 await check("native supervisor success is insufficient when worker DTO is invalid",async()=>await rejects("md","",{...bundle,worker:bad}));
 const slow=fixture("slow",'#include <unistd.h>\nint main(void){sleep(10);return 0;}');
 await check("deadline and cancellation stop the native child before reuse",async()=>{
  await rejects("md","",{...bundle,worker:slow});
  const ac=new AbortController();const p=preview("md","",{...bundle,worker:slow},performance.now()+3000,ac.signal);setTimeout(()=>ac.abort(),150);
  await assert.rejects(p);assert.equal((await preview("md","next")).text,"next");
 });
 const low=join(dir,"low");clang(["-DPREVIEW_FOOTPRINT_LIMIT=1","supervisor.c",...local,"-O2","-o",low]);sign(low);
 await check("parent watchdog rejects actual footprint with a test-only lower threshold",async()=>await rejects("md","",{...bundle,worker:slow,supervisor:pin(low)}));
 const names=join(dir,"names");
 const namesC=join(dir,"names.c");writeFileSync(namesC,`
#include <fcntl.h>
#include <string.h>
#include <unistd.h>
extern int workspace_preview_exact_fd_name(int,const char*,unsigned long);
int main(int argc,char **argv){if(argc!=3)return 2;int fd=open(argv[1],O_RDONLY|O_NOFOLLOW);
 if(fd<0)return 3;int match=workspace_preview_exact_fd_name(fd,argv[2],strlen(argv[2]));close(fd);return match?0:1;}`);
 clang([namesC,"name-witness.c","-o",names]);
 const match=(p,component)=>{try{execFileSync(names,[p,component],{stdio:"ignore"});return true;}catch(e){assert.ok([1,3].includes(e.status));return false;}};
 for(const [i,correct,wrong] of [[0,"Report.csv","report.csv"],[1,"Café.md","Cafe\u0301.md"]]){
  await check(`actual ATTR_CMN_NAME variant ${i} for leaf and directory, both lookup orders`,async()=>{
   for(const type of ["file","dir"])for(const order of [0,1]){
    const root=join(dir,`case-${i}-${type}-${order}`);mkdirSync(root);
    if(type==="file")writeFileSync(join(root,correct),"synthetic");else mkdirSync(join(root,correct));
    for(const name of order?[correct,wrong,correct]:[wrong,correct,wrong])assert.equal(match(join(root,name),name),name===correct);
   }
  });
 }
 const beforeReady=fixture("before-ready",'#include <unistd.h>\nint main(void){sleep(10);return 1;}');
 await check("cancel before supervisor readiness sends no start; subsequent operation works",async()=>{
  const ac=new AbortController();const p=preview("md","",{...bundle,supervisor:beforeReady},performance.now()+3000,ac.signal);
  setTimeout(()=>ac.abort(),100);await assert.rejects(p);assert.equal((await preview("md","after")).text,"after");
 });
 // Last test: deliberately simulate a lost supervisor after the start handshake.
 // No worker is actually launched by this synthetic supervisor. The reference
 // runner must still hold the slot because it cannot prove native cleanup.
 const unknown=fixture("unknown-cleanup",`
#include <unistd.h>
#include <signal.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <stddef.h>
int main(int argc,char **argv){
 if(argc!=5)return 1;
 struct sockaddr_un a={0};a.sun_family=AF_UNIX;
 size_t len=strlen(argv[3]);if(!len||len>=sizeof(a.sun_path))return 1;
 a.sun_len=(unsigned char)(offsetof(struct sockaddr_un,sun_path)+len+1);
 memcpy(a.sun_path,argv[3],len+1);
 int s=socket(AF_UNIX,SOCK_STREAM,0);
 if(s<0||connect(s,(struct sockaddr*)&a,a.sun_len)||write(s,"R",1)!=1)return 1;
 char c;if(write(1,"R",1)!=1||read(0,&c,1)!=1||c!='G')return 1;
 close(s);raise(SIGTERM);return 1;
}`);
 await check("unknown supervisor cleanup after start quarantines the shared slot",async()=>{
  await rejects("md","",{...bundle,supervisor:unknown});await rejects("md","no reuse");
 });
 console.log(`1..${n}`);
}finally{rmSync(dir,{recursive:true,force:true});}
