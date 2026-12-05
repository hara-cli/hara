import { basename, join, resolve } from "node:path";
import { exact, isPreviewId, newPreviewId, plain, previewFormat, PREVIEW_LEASE_MS, PREVIEW_LIMITS,
  PREVIEW_OPERATION_MS, PREVIEW_POLL_MS, PREVIEW_REFERENCE_MS, PREVIEW_TICKET_MS, type PreviewFormat, type PreviewId, type PreviewRef } from "./file-preview-contract.js";
import type { WorkspaceFileLinkView, WorkspaceOpenedFileLink } from "./file-link-tickets.js";
import { workspaceFileLinkPathComponents } from "./file-link-source.js";

/** Host-only grant adapter inputs: saved source metadata lives outside NeutralMsg.text.
 * No workspace-output adapter is admitted until its saved provenance and grant policy exist. */
export interface PreviewOwner {
  clientId: string;
  nativeBindingId: string;
  instanceId: string;
  credentialEpoch: number;
}
export interface PreviewScope extends WorkspaceFileLinkView, PreviewOwner {
  agentEpoch: number;
  grantId: string;
  grantRevision: number;
  messageDigest: string;
}
export type PreviewSource = Readonly<{ kind: "saved-message"; historyIndex: number; start: number; digest: string }
  | { kind: "work-card"; attemptId: string; index: number; digest: string }>;
export interface PreviewTargetPlan {
  root: string;
  rootLabel: string;
  components: readonly string[];
  format: PreviewFormat;
  volumeId: string;
  rootDevice: string;
  rootInode: string;
}
export interface PreviewTarget {
  root: string;
  components: readonly string[];
  format: PreviewFormat;
  witness: WorkspaceOpenedFileLink;
  /** Trusted native broker observation, including root directories and the leaf. */
  exactNativeNames: boolean;
}
type Check = (phase: "reference" | "issue" | "open" | "return" | "check", scope: Readonly<PreviewScope>,
  source: PreviewSource, target: Readonly<PreviewTarget>) => true;
type PlanCheck = (scope: Readonly<PreviewScope>, source: PreviewSource, plan: Readonly<PreviewTargetPlan>) => true;
type Provisional = { scope: Readonly<PreviewScope>; source: PreviewSource; plan: Readonly<PreviewTargetPlan>; checkPlan: PlanCheck; check: Check; until: number; prepared: boolean };
type Entry = { plan?: Readonly<PreviewTargetPlan>; scope: Readonly<PreviewScope>; source: PreviewSource; target: Readonly<PreviewTarget>; check: Check; until: number };
type Lease = Entry & { stage: "issued" | "opened" | "display"; ticket: PreviewId<"prt">; ticketUntil: number; checkedAt?: number };

const MAX_PER_CLIENT = 96;
const MAX_ENTRIES = 1024;
const unavailable = (): never => { throw new Error("Workspace file preview unavailable"); };
const keys = ["actualPath", "volumeId", "rootDevice", "rootInode", "leafDevice", "leafInode", "directoryChainSha256",
  "size", "modifiedNs", "changedNs"] as const;
const hex64 = /^[a-f0-9]{64}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
function witness(value: unknown, format: PreviewFormat): value is WorkspaceOpenedFileLink {
  return plain(value) && exact(value, keys) && typeof value.actualPath === "string"
    && value.actualPath.startsWith("/") && value.actualPath.length <= 4096
    && typeof value.volumeId === "string" && uuid.test(value.volumeId)
    && typeof value.directoryChainSha256 === "string" && hex64.test(value.directoryChainSha256)
    && Number.isSafeInteger(value.size) && Number(value.size) >= 0 && Number(value.size) <= PREVIEW_LIMITS[format]
    && ["rootDevice", "rootInode", "leafDevice", "leafInode"].every(k => typeof value[k] === "string" && /^(?:0|[1-9][0-9]{0,19})$/u.test(value[k] as string))
    && ["modifiedNs", "changedNs"].every(k => typeof value[k] === "string" && /^-?(?:0|[1-9][0-9]{0,19})$/u.test(value[k] as string))
    && value.rootDevice === value.leafDevice;
}
function sameWitness(a: WorkspaceOpenedFileLink, b: WorkspaceOpenedFileLink) {
  return keys.every(key => a[key] === b[key]);
}
export function samePreviewOwner(a: PreviewOwner, b: PreviewOwner) {
  return a.clientId === b.clientId && a.nativeBindingId === b.nativeBindingId && a.instanceId === b.instanceId && a.credentialEpoch === b.credentialEpoch;
}
function sameScope(a: PreviewScope, b: PreviewScope) {
  return samePreviewOwner(a,b) && a.workspaceId === b.workspaceId && a.generation === b.generation && a.viewEpoch === b.viewEpoch
    && a.agentId === b.agentId && a.agentEpoch === b.agentEpoch && a.sessionId === b.sessionId
    && a.grantId === b.grantId && a.grantRevision === b.grantRevision && a.messageDigest === b.messageDigest;
}
function safePlan(plan: PreviewTargetPlan): Readonly<PreviewTargetPlan> {
  if (!previewFormat(plan.format) || typeof plan.root!=="string" || !plan.root.startsWith("/") || resolve(plan.root)!==plan.root || plan.root==="/" || /[\p{Cc}\p{Cf}]/u.test(plan.root)
    || typeof plan.rootLabel!=="string" || !plan.rootLabel || Buffer.byteLength(plan.rootLabel)>320 || /[\/\\\p{Cc}\p{Cf}\p{Cs}]/u.test(plan.rootLabel)
    || plan.rootLabel!==basename(plan.root)
    || !Array.isArray(plan.components) || !workspaceFileLinkPathComponents(plan.components.join("/"))
    || plan.components.some(part=>typeof part!=="string" || !part || part.includes("/") || Buffer.byteLength(part)>255 || !/^[\p{L}\p{N}\u0300-\u036f_. -]+$/u.test(part))
    || !plan.components.at(-1)?.toLowerCase().endsWith("."+plan.format)
    || typeof plan.volumeId!=="string" || !uuid.test(plan.volumeId) || ![plan.rootDevice,plan.rootInode].every(v=>typeof v==="string" && /^(?:0|[1-9][0-9]{0,19})$/u.test(v))) return unavailable();
  return Object.freeze({root:plan.root,rootLabel:plan.rootLabel,components:Object.freeze([...plan.components]),format:plan.format,
    volumeId:plan.volumeId,rootDevice:plan.rootDevice,rootInode:plan.rootInode});
}
function planMatchesWitness(plan:PreviewTargetPlan, observed:WorkspaceOpenedFileLink) {
  return plan.volumeId===observed.volumeId && plan.rootDevice===observed.rootDevice && plan.rootInode===observed.rootInode
    && observed.actualPath===join(plan.root,...plan.components);
}
function sameSource(a:PreviewSource,b:PreviewSource) {
  return a.kind===b.kind && a.digest===b.digest && (a.kind==="saved-message" && b.kind==="saved-message"
    ? a.historyIndex===b.historyIndex && a.start===b.start
    : a.kind==="work-card" && b.kind==="work-card" && a.attemptId===b.attemptId && a.index===b.index);
}
function samePlan(a:PreviewTargetPlan,b:PreviewTargetPlan) {
  return a.root===b.root && a.rootLabel===b.rootLabel && a.format===b.format && a.volumeId===b.volumeId
    && a.rootDevice===b.rootDevice && a.rootInode===b.rootInode && a.components.length===b.components.length
    && a.components.every((part,i)=>part===b.components[i]);
}
function safeTarget(target: PreviewTarget): Readonly<PreviewTarget> {
  if (!previewFormat(target.format) || target.exactNativeNames !== true || !witness(target.witness, target.format)
    || !target.root.startsWith("/") || resolve(target.root) !== target.root || target.root === "/" || /[\p{Cc}\p{Cf}]/u.test(target.root)
    || !target.components.length || target.components.length > 32 || target.components.join("/").length > 512
    || target.components.some(part => !part || part.startsWith(".") || /[. ]$/u.test(part) || /[\/\\:%\p{Cc}\p{Cf}]/u.test(part))
    || target.witness.actualPath !== join(target.root, ...target.components)
    || !target.components.at(-1)!.toLowerCase().endsWith("." + target.format)) return unavailable();
  return Object.freeze({ ...target, components: Object.freeze([...target.components]), witness: Object.freeze({ ...target.witness }) });
}

/** In-memory lifecycle, invoked only by an authenticated native adapter. No raw preview bytes live here. */
export class WorkspaceFilePreviewTickets {
  private readonly provisional = new Map<PreviewId<"prf">, Provisional>();
  private readonly refs = new Map<PreviewId<"prf">, Entry>();
  private readonly leases = new Map<PreviewId<"prv">, Lease>();
  private invalidationGeneration=0;
  constructor(private readonly now: () => number = () => performance.now(), private readonly onInvalidated?: (scopes: readonly Readonly<PreviewScope>[]) => void) {}
  private notify(scopes: readonly Readonly<PreviewScope>[]) { if (scopes.length) this.onInvalidated?.(scopes); }
  private dropLease(id:PreviewId<"prv">, row:Lease) { if (this.leases.get(id)===row) { this.leases.delete(id); this.notify([row.scope]); } }
  private expire() {
    const now = this.now();
    for (const [id, row] of this.provisional) if (now >= row.until) this.provisional.delete(id);
    for (const [id, row] of this.refs) if (now >= row.until) this.refs.delete(id);
    for (const [id, row] of this.leases) if (now >= row.until || (row.stage !== "display" ? now >= row.ticketUntil : row.checkedAt === undefined || now - row.checkedAt >= PREVIEW_POLL_MS)) this.dropLease(id,row);
  }
  private approved(row: Entry, phase: Parameters<Check>[0], current: PreviewScope, observed?: unknown, names?: boolean) {
    if (this.now() >= row.until || !sameScope(row.scope, current)) return unavailable();
    if (phase === "open" || phase === "return" || phase === "check") {
      if (names !== true || !witness(observed, row.target.format) || !sameWitness(row.target.witness, observed)) return unavailable();
    }
    let valid = false;
    try { valid = row.check(phase, row.scope, row.source, row.target) === true; } catch { /* no raw error */ }
    if (!valid || this.now() >= row.until || !sameScope(row.scope, current)) return unavailable();
  }
  private available(clientId: string): boolean {
    const total = this.provisional.size + this.refs.size + this.leases.size;
    if (total >= MAX_ENTRIES) return false;
    let count = 0;
    for (const entries of [this.provisional, this.refs, this.leases]) {
      for (const row of entries.values()) if (row.scope.clientId === clientId && ++count >= MAX_PER_CLIENT) return false;
    }
    return true;
  }
  /** Transport-only: no PreviewRef until the native metadata witness is registered. */
  reserve(scope:PreviewScope, source:PreviewSource, plan:PreviewTargetPlan, checkPlan:PlanCheck, check:Check): PreviewId<"prf"> {
    this.expire();
    if (source.digest!==scope.messageDigest || !hex64.test(source.digest)) return unavailable();
    const saved=safePlan(plan), invalidation=this.invalidationGeneration;
    let ok=false;
    try { ok=checkPlan(scope,source,saved)===true; } catch { /* no raw error */ }
    if (!ok || invalidation!==this.invalidationGeneration) return unavailable();
    for (const [id,row] of this.provisional) {
      if (sameScope(row.scope,scope) && sameSource(row.source,source) && samePlan(row.plan,saved)) return id;
    }
    for (const [id,row] of this.refs) {
      if (row.plan && sameScope(row.scope,scope) && sameSource(row.source,source) && samePlan(row.plan,saved)) return id;
    }
    // C3: only the requesting client's oldest unregistered provisional is disposable.
    if (!this.available(scope.clientId)) {
      const oldest=[...this.provisional].find(([,row])=>row.scope.clientId===scope.clientId);
      if (!oldest) return unavailable();
      this.provisional.delete(oldest[0]);
      if (!this.available(scope.clientId)) return unavailable();
    }
    const id=newPreviewId("prf",saved.format);
    this.provisional.set(id,{scope:Object.freeze({...scope}),source:Object.freeze({...source}),plan:saved,checkPlan,check,
      until:this.now()+PREVIEW_REFERENCE_MS,prepared:false});
    return id;
  }
  /** A locator is only a lookup key for Host re-resolution, never proof of current authority. */
  locator(owner:PreviewOwner,id:unknown,stage:"provisional"|"prepared"|"registered"|"issued"|"opened"|"display"|"lease"|"reference") {
    this.expire();
    if (isPreviewId(id,"prf")) {
      const p=this.provisional.get(id), r=this.refs.get(id);
      const row=stage==="provisional" && p && !p.prepared || stage==="prepared" && p?.prepared ? p
        : stage==="registered" ? r : stage==="reference" ? p??r : undefined;
      if (row && samePreviewOwner(row.scope,owner)) return {scope:row.scope,source:row.source};
    } else if (isPreviewId(id,"prv")) {
      const row=this.leases.get(id);
      if (row && (stage==="lease" || stage===row.stage) && samePreviewOwner(row.scope,owner)) return {scope:row.scope,source:row.source};
    }
    return unavailable();
  }
  prepare(id:unknown,current:PreviewScope):Readonly<PreviewTargetPlan> {
    this.expire();
    if (!isPreviewId(id,"prf")) return unavailable();
    const row=this.provisional.get(id);
    if (!row || row.prepared || !samePreviewOwner(row.scope,current)) return unavailable();
    try {
      if (!sameScope(row.scope,current) || row.checkPlan(row.scope,row.source,row.plan)!==true
        || this.provisional.get(id)!==row || this.now()>=row.until) return unavailable();
      row.prepared=true;
      return row.plan;
    } catch { this.provisional.delete(id); return unavailable(); }
  }
  register(id:unknown,current:PreviewScope,observed:unknown,names:boolean):PreviewRef {
    this.expire();
    if (!isPreviewId(id,"prf")) return unavailable();
    const row=this.provisional.get(id);
    if (!row || !row.prepared || !samePreviewOwner(row.scope,current)) return unavailable();
    try {
      if (!sameScope(row.scope,current) || names!==true || !witness(observed,row.plan.format) || !planMatchesWitness(row.plan,observed)
        || row.checkPlan(row.scope,row.source,row.plan)!==true || this.provisional.get(id)!==row || this.now()>=row.until) return unavailable();
      const target=safeTarget({root:row.plan.root,components:row.plan.components,format:row.plan.format,witness:observed,exactNativeNames:names});
      const registered:Entry={scope:row.scope,source:row.source,target,check:row.check,until:row.until,plan:row.plan};
      this.approved(registered,"reference",current);
      if (this.provisional.get(id)!==row || this.now()>=row.until) return unavailable();
      this.refs.set(id,registered);
      return Object.freeze({referenceId:id,format:target.format,name:target.components.at(-1)!,bytes:target.witness.size});
    } catch { return unavailable(); }
    finally { this.provisional.delete(id); }
  }
  discard(id:unknown,owner:PreviewOwner) {
    this.locator(owner,id,"reference");
    if (!isPreviewId(id,"prf")) return unavailable();
    this.provisional.delete(id);this.refs.delete(id);
  }
  reference(scope: PreviewScope, source: PreviewSource, target: PreviewTarget, check: Check): PreviewRef {
    this.expire();
    if (source.digest !== scope.messageDigest || !hex64.test(source.digest) || !this.available(scope.clientId)) return unavailable();
    const saved = safeTarget(target);
    const row: Entry = { scope: Object.freeze({ ...scope }), source: Object.freeze({ ...source }), target: saved,
      check, until: this.now() + PREVIEW_REFERENCE_MS };
    const id = newPreviewId("prf", saved.format);
    this.refs.set(id, row);
    try {
      this.approved(row, "reference", scope);
      if (this.refs.get(id) !== row) return unavailable();
      return Object.freeze({ referenceId: id, format: saved.format, name: saved.components.at(-1)!, bytes: saved.witness.size });
    } catch (error) { this.refs.delete(id); throw error; }
  }
  /** Called only after genuine native confirmation; renderer cannot send confirmation. */
  issue(reference: unknown, current: PreviewScope): { previewId: PreviewId<"prv">; ticketId: PreviewId<"prt"> } {
    this.expire();
    if (!isPreviewId(reference, "prf")) return unavailable();
    const row = this.refs.get(reference);
    if (!row || !samePreviewOwner(row.scope,current)) return unavailable();
    try {
      this.approved(row, "issue", current);
      if (this.refs.get(reference) !== row) return unavailable();
      const id = newPreviewId("prv", row.target.format), ticket = newPreviewId("prt", row.target.format);
      const now = this.now();
      if (now >= row.until) return unavailable();
      // The original reference must be live at issue and is consumed here.
      // Its age does not shorten the separate bounded native operation.
      const ticketUntil = Math.min(now + PREVIEW_TICKET_MS, now + PREVIEW_OPERATION_MS);
      this.leases.set(id, { ...row, until: ticketUntil, ticket, stage: "issued", ticketUntil });
      return { previewId: id, ticketId: ticket };
    } finally { this.refs.delete(reference); }
  }
  private operation(id: unknown, ticket: unknown, stage: "issued" | "opened", current: PreviewScope,
    observed: unknown, names: boolean) {
    this.expire();
    if (!isPreviewId(id, "prv") || !isPreviewId(ticket, "prt")) return unavailable();
    const row = this.leases.get(id);
    if (!row || !samePreviewOwner(row.scope,current) || row.stage !== stage || row.ticket !== ticket || !isPreviewId(ticket, "prt", row.target.format)) return unavailable();
    try {
      this.approved(row, stage === "issued" ? "open" : "return", current, observed, names);
      const now = this.now();
      if (this.leases.get(id) !== row || now >= row.ticketUntil) return unavailable();
      row.stage = stage === "issued" ? "opened" : "display";
      // Start the non-renewable visible lease only after the native result
      // has passed final authority/identity confirmation, at window open.
      if (row.stage === "display") {
        row.checkedAt = now;
        row.until = now + PREVIEW_LEASE_MS;
      }
    } catch (error) { this.dropLease(id,row); throw error; }
  }
  open(id: unknown, ticket: unknown, current: PreviewScope, observed: unknown, names: boolean) {
    this.operation(id, ticket, "issued", current, observed, names);
  }
  confirm(id: unknown, ticket: unknown, current: PreviewScope, observed: unknown, names: boolean) {
    this.operation(id, ticket, "opened", current, observed, names);
  }
  /** Native checks each visible preview (including thumbnail); cannot extend lease. */
  check(id: unknown, current: PreviewScope, observed: unknown, names: boolean): true {
    this.expire();
    if (!isPreviewId(id, "prv")) return unavailable();
    const row = this.leases.get(id);
    if (!row || !samePreviewOwner(row.scope,current) || row.stage !== "display") return unavailable();
    try {
      this.approved(row, "check", current, observed, names);
      if (this.leases.get(id) !== row || row.checkedAt === undefined || this.now() - row.checkedAt >= PREVIEW_POLL_MS) return unavailable();
      row.checkedAt = this.now();
      return true;
    } catch (error) { this.dropLease(id,row); throw error; }
  }
  close(id: unknown, current: PreviewScope) {
    if (!isPreviewId(id, "prv")) return unavailable();
    const row = this.leases.get(id);
    if (!row || !sameScope(row.scope, current)) return unavailable();
    this.leases.delete(id);
  }
  invalidate(affected?: (scope: Readonly<PreviewScope>) => boolean) {
    this.invalidationGeneration++;
    const scopes: Readonly<PreviewScope>[]=[];
    const remove=<K,R extends {scope:Readonly<PreviewScope>}>(entries:Map<K,R>)=>{
      for (const [id,row] of entries) if (!affected || affected(row.scope)) {
        entries.delete(id); scopes.push(row.scope);
      }
    };
    // Delete all authoritative entries before notifying anyone.
    remove(this.provisional);remove(this.refs);remove(this.leases);
    this.notify(scopes);
  }
}
