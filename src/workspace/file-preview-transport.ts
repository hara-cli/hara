import type { IncomingMessage } from "node:http";
import { ADVERTISED_PREVIEW_FORMATS, FILE_PREVIEW_CAPABILITY, exact, isPreviewId, negotiatedPreviewFormats, plain, type PreviewFormat } from "./file-preview-contract.js";
import { samePreviewOwner, type PreviewOwner, type PreviewScope } from "./file-preview-tickets.js";
import type { WorkspaceFileLinkTransport } from "./file-link-transport.js";
import type { LocalWorkspaceHost } from "./local-host.js";
import { WORKSPACE_FILE_LINK_NATIVE_MAX_BODY } from "./file-link-native.js";

export const WORKSPACE_FILE_PREVIEW_NATIVE_PREFIX="/workspace-file-preview/native-v1/";
export const WORKSPACE_FILE_PREVIEW_NATIVE_PROTOCOL="workspace.file-preview.native.v1";
const BODY_MS=750;
const WAIT_MS=1000;
const MAX_BINDINGS=16;
const unavailable=():never=>{throw new Error("Workspace file preview unavailable");};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const viewId=(value:unknown):value is string=>typeof value==="string" && uuid.test(value);

export async function readWorkspaceFilePreviewNativeBody(request:IncomingMessage):Promise<unknown> {
  const timer=setTimeout(()=>request.destroy(),BODY_MS);
  const chunks:Buffer[]=[];let length=0;
  try {
    for await(const chunk of request) {
      if (!Buffer.isBuffer(chunk) || (length+=chunk.length)>WORKSPACE_FILE_LINK_NATIVE_MAX_BODY) return unavailable();
      chunks.push(chunk);
    }
    if (!request.complete || length!==Number(request.headers["content-length"])) return unavailable();
    const text=new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks,length));
    const value:unknown=JSON.parse(text);
    // Native sends compact typed JSON. Reject duplicate keys and ambiguous encodings
    // before dispatch; old P2 framing is deliberately untouched.
    if (!plain(value) || JSON.stringify(value)!==text) return unavailable();
    return value;
  } finally {clearTimeout(timer);}
}

type EventReply={kind:"heartbeat"|"invalidated";revision:number};
type Binding={
  native:readonly PreviewFormat[];
  owner?:Readonly<PreviewOwner>;
  formats:readonly PreviewFormat[];
  revision:number;
  cursor:number;
  waiter?:{finish:(event?:EventReply)=>void};
};
type PreviewAction="prepare"|"register"|"issue"|"open"|"return"|"check"|"close"|"discard";
const actions:readonly PreviewAction[]=["prepare","register","issue","open","return","check","close","discard"];

/** Same private P2 authentication, different routes/objects, no preview document content.
 * Server construction always supplies the reviewed production gate (currently empty).
 * No mode, public request or environment variable can select a different reviewed set. */
export class WorkspaceFilePreviewTransport {
  private readonly bindings=new Map<string,Binding>();
  private closed=false;
  constructor(private readonly host:LocalWorkspaceHost,private readonly links:WorkspaceFileLinkTransport,
    private readonly identity:()=>string|undefined,private readonly clientCurrent:(owner:PreviewOwner)=>boolean) {
    host.setFilePreviewInvalidationListener(scopes=>this.invalidate(scopes));
  }
  private prune() {
    for(const [id,row] of this.bindings) if(!this.links.bindingIdentity(id)) {
      this.retire(id,row);
    }
  }
  private current(row:Binding):boolean {
    const owner=row.owner;
    return !this.closed && !!owner && this.bindings.get(owner.nativeBindingId)===row && this.identity()===owner.instanceId
      && this.links.bindingIdentity(owner.nativeBindingId)?.clientId===owner.clientId && this.clientCurrent(owner);
  }
  attach(bindingId:unknown,clientId:string,credentialEpoch:number,capabilities:unknown,formats:unknown):readonly PreviewFormat[] {
    if(this.closed || !viewId(bindingId))return [];
    const row=this.bindings.get(bindingId), instanceId=this.identity();
    if(!row || row.owner || !instanceId || this.links.bindingIdentity(bindingId)?.clientId!==clientId
      || !Number.isSafeInteger(credentialEpoch) || credentialEpoch<1)return [];
    row.owner=Object.freeze({clientId,nativeBindingId:bindingId,instanceId,credentialEpoch});
    row.formats=Object.freeze(negotiatedPreviewFormats(capabilities,formats,this.current(row),row.native));
    return row.formats;
  }
  owner(clientId:string,credentialEpoch:number):{owner:Readonly<PreviewOwner>;formats:readonly PreviewFormat[]}|undefined {
    if(this.closed)return;
    for(const row of this.bindings.values()) {
      if(row.owner?.clientId===clientId && row.owner.credentialEpoch===credentialEpoch && row.formats.length && this.current(row))
        return {owner:row.owner,formats:row.formats};
    }
  }
  private revision(row:Binding) {
    if(row.revision===Number.MAX_SAFE_INTEGER) { row.waiter?.finish();return unavailable(); }
    return ++row.revision;
  }
  private revoke(row:Binding) {
    if(row.revision===Number.MAX_SAFE_INTEGER) { row.waiter?.finish();row.formats=[];return; }
    const revision=this.revision(row);
    row.waiter?.finish({kind:"invalidated",revision});
  }
  private invalidate(scopes:readonly Readonly<PreviewScope>[]) {
    // A grant/view change can affect several records, but one notification per binding.
    for(const row of this.bindings.values()) if(row.owner && scopes.some(scope=>samePreviewOwner(scope,row.owner!))) this.revoke(row);
  }
  private retire(id:string,row:Binding) {
    this.revoke(row);
    this.bindings.delete(id);
  }
  disconnect(clientId:string) {
    // Host deletes authority before this adapter retires its rendezvous/waiter.
    for(const [id,row] of this.bindings) if(row.owner?.clientId===clientId)this.retire(id,row);
  }
  close() {
    this.closed=true;
    for(const [id,row] of this.bindings)this.retire(id,row);
  }
  private events(row:Binding,after:unknown,signal:AbortSignal):Promise<EventReply> {
    if(!this.current(row) || !row.formats.length || signal.aborted || !Number.isSafeInteger(after) || Number(after)<0
      || after!==row.cursor || Number(after)>row.revision || row.waiter) return unavailable();
    if(row.revision>Number(after)) {
      row.cursor=row.revision;
      return Promise.resolve({kind:"invalidated",revision:row.revision});
    }
    // No registry or Host locks are held while waiting. Native opens a waiter only for
    // confirmation/in-flight/display; idle bindings have no timer or subscription.
    return new Promise((resolve,reject)=>{
      let done=false;
      const finish=(event?:EventReply)=>{
        if(done)return;done=true;
        clearTimeout(timer);signal.removeEventListener("abort",aborted);
        if(row.waiter?.finish===finish)row.waiter=undefined;
        if(!event)reject(new Error("Workspace file preview unavailable"));
        else {row.cursor=event.revision;resolve(event);}
      };
      const aborted=()=>finish();
      const timer=setTimeout(()=>{
        if(!this.current(row) || !row.formats.length)finish();
        else finish({kind:row.revision>Number(after)?"invalidated":"heartbeat",revision:row.revision});
      },WAIT_MS);
      row.waiter={finish};
      signal.addEventListener("abort",aborted,{once:true});
      if(signal.aborted)aborted();
    });
  }
  /** Recheck an action ack immediately before HTTP delivery. An event retirement
   * itself may have already removed the binding; it is content-free. */
  responseCurrent(action:string,body:unknown,result:unknown):boolean {
    if (!plain(body) || !viewId(body.bindingId)) return false;
    if (action==="hello" || action==="events")return true;
    const row=this.bindings.get(body.bindingId);
    if (!row || !row.formats.length || !this.current(row)) return false;
    return !["open","return","check"].includes(action) || plain(result) && result.revision===row.revision;
  }
  async native(action:string,body:unknown,signal:AbortSignal):Promise<unknown> {
    if(this.closed || signal.aborted || !plain(body) || !viewId(body.bindingId) || !this.identity())return unavailable();
    if(action==="hello") {
      if(!exact(body,["bindingId","protocol","supportedFormats"]) || body.protocol!==WORKSPACE_FILE_PREVIEW_NATIVE_PROTOCOL)return unavailable();
      this.prune();
      const binding=this.links.bindingIdentity(body.bindingId);
      if(!binding || binding.clientId || this.bindings.has(body.bindingId) || this.bindings.size>=MAX_BINDINGS)return unavailable();
      const native=Object.freeze(negotiatedPreviewFormats([FILE_PREVIEW_CAPABILITY],body.supportedFormats,true,ADVERTISED_PREVIEW_FORMATS));
      this.bindings.set(body.bindingId,{native,formats:[],revision:0,cursor:0});
      return {protocol:WORKSPACE_FILE_PREVIEW_NATIVE_PROTOCOL,formats:native,revision:0};
    }
    const row=this.bindings.get(body.bindingId);
    if(!row || !row.owner || !row.formats.length || !this.current(row))return unavailable();
    if(action==="events" && exact(body,["bindingId","after"]))return this.events(row,body.after,signal);
    if(!actions.includes(action as PreviewAction))return unavailable();
    const op=action as PreviewAction;
    const isRef=op==="prepare" || op==="register" || op==="issue" || op==="discard";
    const idKind=isRef?"prf":"prv";
    const obs=op==="register" || op==="open" || op==="return" || op==="check";
    const ticket=op==="open" || op==="return";
    const idKey=isRef?"referenceId":"previewId";
    if(!exact(body,["bindingId",idKey,...(ticket?["ticketId"]:[]),...(obs?["observed","exactNativeNames"]:[])]))return unavailable();
    const id=body[idKey], format=row.formats.find(f=>isPreviewId(id,idKind,f));
    if(!format || ticket && !isPreviewId(body.ticketId,"prt",format) || obs && typeof body.exactNativeNames!=="boolean")return unavailable();
    const result=this.host.nativeFilePreview(row.owner,op,id,body.ticketId,body.observed,body.exactNativeNames===true);
    if(signal.aborted || !this.current(row))return unavailable();
    // C1: the native caller must compare these acks with its subscribed cursor
    // before accepting the pulse/painting any data, never to renew authorization.
    if(op==="open" || op==="return" || op==="check") {
      if(!plain(result))return unavailable();
      return {...result,revision:row.revision};
    }
    return result;
  }
}
