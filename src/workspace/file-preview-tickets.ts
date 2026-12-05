import { join, resolve } from "node:path";
import { exact, isPreviewId, newPreviewId, plain, previewFormat, PREVIEW_LEASE_MS, PREVIEW_LIMITS,
  PREVIEW_OPERATION_MS, PREVIEW_POLL_MS, PREVIEW_REFERENCE_MS, PREVIEW_TICKET_MS, type PreviewFormat, type PreviewId, type PreviewRef } from "./file-preview-contract.js";
import type { WorkspaceFileLinkView, WorkspaceOpenedFileLink } from "./file-link-tickets.js";

/** Host-only grant adapter inputs: saved source metadata lives outside NeutralMsg.text.
 * No workspace-output adapter is admitted until its saved provenance and grant policy exist. */
export interface PreviewScope extends WorkspaceFileLinkView {
  nativeBindingId: string;
  instanceId: string;
  agentEpoch: number;
  grantId: string;
  grantRevision: number;
  messageDigest: string;
}
export type PreviewSource = Readonly<{ kind: "saved-message"; historyIndex: number; start: number; digest: string }
  | { kind: "work-card"; attemptId: string; index: number; digest: string }>;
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
type Entry = { scope: Readonly<PreviewScope>; source: PreviewSource; target: Readonly<PreviewTarget>; check: Check; until: number };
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
function sameScope(a: PreviewScope, b: PreviewScope) {
  return a.clientId === b.clientId && a.nativeBindingId === b.nativeBindingId && a.instanceId === b.instanceId
    && a.workspaceId === b.workspaceId && a.generation === b.generation && a.viewEpoch === b.viewEpoch
    && a.agentId === b.agentId && a.agentEpoch === b.agentEpoch && a.sessionId === b.sessionId
    && a.grantId === b.grantId && a.grantRevision === b.grantRevision && a.messageDigest === b.messageDigest;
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
  private readonly refs = new Map<PreviewId<"prf">, Entry>();
  private readonly leases = new Map<PreviewId<"prv">, Lease>();
  constructor(private readonly now: () => number = () => performance.now()) {}
  private expire() {
    const now = this.now();
    for (const [id, row] of this.refs) if (now >= row.until) this.refs.delete(id);
    for (const [id, row] of this.leases) if (now >= row.until || (row.stage !== "display" ? now >= row.ticketUntil : row.checkedAt === undefined || now - row.checkedAt >= PREVIEW_POLL_MS)) this.leases.delete(id);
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
    const total = this.refs.size + this.leases.size;
    if (total >= MAX_ENTRIES) return false;
    let count = 0;
    for (const entries of [this.refs, this.leases]) {
      for (const row of entries.values()) if (row.scope.clientId === clientId && ++count >= MAX_PER_CLIENT) return false;
    }
    return true;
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
    if (!row) return unavailable();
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
    if (!row || row.stage !== stage || row.ticket !== ticket || !isPreviewId(ticket, "prt", row.target.format)) return unavailable();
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
    } catch (error) { this.leases.delete(id); throw error; }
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
    if (!row || row.stage !== "display") return unavailable();
    try {
      this.approved(row, "check", current, observed, names);
      if (this.leases.get(id) !== row || row.checkedAt === undefined || this.now() - row.checkedAt >= PREVIEW_POLL_MS) return unavailable();
      row.checkedAt = this.now();
      return true;
    } catch (error) { this.leases.delete(id); throw error; }
  }
  close(id: unknown, current: PreviewScope) {
    if (!isPreviewId(id, "prv")) return unavailable();
    const row = this.leases.get(id);
    if (!row || !sameScope(row.scope, current)) return unavailable();
    this.leases.delete(id);
  }
  invalidate(affected?: (scope: Readonly<PreviewScope>) => boolean) {
    for (const [id, row] of this.refs) if (!affected || affected(row.scope)) this.refs.delete(id);
    for (const [id, row] of this.leases) if (!affected || affected(row.scope)) this.leases.delete(id);
  }
}
