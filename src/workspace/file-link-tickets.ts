import { randomUUID } from "node:crypto";
import { isAbsolute, join, parse, resolve } from "node:path";
import { exact, plain, UUID } from "./local-state.js";
import type { WorkspaceFileLinkMessageRef } from "./file-link-source.js";

const LINK_MS = 5 * 60_000;
const TICKET_MS = 30_000;
const MAX_PER_CLIENT = 96;
const MAX_ENTRIES = 1_024;
const MAX_FILE_BYTES = 1024 * 1024;

/** Scope and target are built by the Host from an admitted message and checked native metadata.
 * Renderer parameters never reach this interface. */
export interface WorkspaceFileLinkView {
  clientId: string;
  workspaceId: string;
  generation: string;
  viewEpoch: number;
  agentId: string;
  sessionId: string;
}

export interface WorkspaceFileLinkScope extends WorkspaceFileLinkView {
  messageDigest: string;
  grantId?: string;
  grantRevision?: number;
  attemptId?: string;
}

export interface WorkspaceOpenedFileLink {
  actualPath: string;
  volumeId: string;
  rootDevice: string;
  rootInode: string;
  leafDevice: string;
  leafInode: string;
  directoryChainSha256: string;
  size: number;
  modifiedNs: string;
  changedNs: string;
}

export interface WorkspaceFileLinkTarget {
  root: string;
  components: readonly string[];
  line: number;
  expected: WorkspaceOpenedFileLink;
}

export interface WorkspaceFileLinkBasis { agentEpoch: number; grantId: string; grantRevision: number }
type Reference = {
  scope: Readonly<WorkspaceFileLinkScope>;
  source: Readonly<WorkspaceFileLinkMessageRef>;
  start: number;
  end: number;
  until: number;
  basis?: Readonly<WorkspaceFileLinkBasis>;
};
type Check = (phase: "issue" | "open" | "return", scope: Readonly<WorkspaceFileLinkScope>, actualPath: string) => true;
type Admission = { scope: Readonly<WorkspaceFileLinkScope>; target: WorkspaceFileLinkTarget; check: Check };
type Link = Admission & { until: number; issuing: boolean };
type Ticket = Admission & { until: number; stage: "issued" | "opening" | "opened" | "returning" };
const unavailable = (): never => { throw new Error("Workspace file link unavailable"); };
const identityKeys = ["actualPath", "volumeId", "rootDevice", "rootInode", "leafDevice", "leafInode",
  "directoryChainSha256", "size", "modifiedNs", "changedNs"] as const;

export function isWorkspaceOpenedFileLink(value: unknown): value is WorkspaceOpenedFileLink {
  if (!plain(value) || !exact(value, identityKeys) || typeof value.actualPath !== "string"
    || value.actualPath.length > 4_096 || !isAbsolute(value.actualPath)
    || typeof value.volumeId !== "string" || !UUID.test(value.volumeId)
    || typeof value.directoryChainSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(value.directoryChainSha256)
    || !Number.isSafeInteger(value.size) || Number(value.size) < 0 || Number(value.size) > MAX_FILE_BYTES) return false;
  return ["rootDevice", "rootInode", "leafDevice", "leafInode"].every(key =>
    typeof value[key] === "string" && /^(?:0|[1-9][0-9]{0,19})$/u.test(value[key] as string))
    && ["modifiedNs", "changedNs"].every(key => typeof value[key] === "string" && /^-?(?:0|[1-9][0-9]{0,19})$/u.test(value[key] as string));
}

function strictTarget(target: WorkspaceFileLinkTarget): WorkspaceFileLinkTarget {
  if (!isAbsolute(target.root) || resolve(target.root) !== target.root || target.root === parse(target.root).root
    || /[\p{Cc}\p{Cf}]/u.test(target.root) || !target.components.length || target.components.length > 32
    || target.components.join("/").length > 512 || !Number.isSafeInteger(target.line) || target.line < 1 || target.line > 1_000_000
    || target.components.some(part => !part || part === "." || part === ".." || /[\\/:%\p{Cc}\p{Cf}]/u.test(part))
    || !isWorkspaceOpenedFileLink(target.expected) || target.expected.actualPath !== join(target.root, ...target.components)
    || target.expected.rootDevice !== target.expected.leafDevice) return unavailable();
  return Object.freeze({ root: target.root, components: Object.freeze([...target.components]), line: target.line,
    expected: Object.freeze({ ...target.expected }) });
}

function sameView(scope: WorkspaceFileLinkView, current: WorkspaceFileLinkView): boolean {
  return scope.clientId === current.clientId && scope.workspaceId === current.workspaceId
    && scope.generation === current.generation && scope.viewEpoch === current.viewEpoch
    && scope.agentId === current.agentId && scope.sessionId === current.sessionId;
}

/** One forward-only exchange. Changes to a scope invalidate links and in-flight tickets together. */
export class WorkspaceFileLinkTickets {
  private readonly references = new Map<string, Reference>();
  private readonly links = new Map<string, Link>();
  private readonly tickets = new Map<string, Ticket>();
  constructor(private readonly now: () => number = () => performance.now()) {}

  referencesFor(scope: WorkspaceFileLinkView, source: WorkspaceFileLinkMessageRef, spans: readonly { start: number; end: number }[]) {
    const now = this.now();
    this.expire(now);
    const reusable = [...this.references].filter(([, row]) => sameView(row.scope, scope)
      && row.source.historyIndex === source.historyIndex && row.source.digest === source.digest && !row.basis);
    let available = this.available(scope.clientId);
    const rows: { referenceId: string; start: number; end: number }[] = [];
    for (const { start, end } of spans) {
      const previous = reusable.find(([, row]) => row.start === start && row.end === end);
      if (previous) rows.push({ referenceId: previous[0], start, end });
      else if (available > 0) {
        const referenceId = randomUUID();
        this.references.set(referenceId, { scope: Object.freeze({ ...scope, messageDigest: source.digest }),
          source: Object.freeze({ ...source }), start, end, until: now + LINK_MS });
        rows.push({ referenceId, start, end });
        available--;
      }
    }
    return rows;
  }

  prepare<T extends WorkspaceFileLinkBasis>(id: string, current: WorkspaceFileLinkView, inspect: (row: Readonly<Reference>) => T): T {
    const ref = this.references.get(id);
    if (!ref || ref.basis || this.now() >= ref.until || !sameView(ref.scope, current)) return unavailable();
    try {
      const target = inspect(ref);
      if (this.references.get(id) !== ref || this.now() >= ref.until) return unavailable();
      ref.basis = Object.freeze({ agentEpoch: target.agentEpoch, grantId: target.grantId, grantRevision: target.grantRevision });
      return target;
    } finally { if (!ref.basis) this.references.delete(id); }
  }

  takePrepared(id: string, current: WorkspaceFileLinkView) {
    const ref = this.references.get(id);
    if (!ref?.basis || this.now() >= ref.until || !sameView(ref.scope, current)) return unavailable();
    this.references.delete(id);
    return { ...ref, basis: ref.basis };
  }

  scopeFor(clientId: string, id: string): Readonly<WorkspaceFileLinkView> {
    const entry = this.references.get(id) ?? this.links.get(id) ?? this.tickets.get(id);
    if (!entry || entry.scope.clientId !== clientId || this.now() >= entry.until) return unavailable();
    return entry.scope;
  }

  discard(clientId: string, id: string): void {
    this.scopeFor(clientId, id);
    this.references.delete(id);
    this.links.delete(id);
    this.tickets.delete(id);
  }

  register(scope: WorkspaceFileLinkScope, target: WorkspaceFileLinkTarget, check: Check, expires?: number): string {
    const now = this.now(), until = Math.min(now + LINK_MS, expires ?? Infinity);
    this.expire(now);
    if (until <= now || this.available(scope.clientId) <= 0) return unavailable();
    const linkId = randomUUID();
    this.links.set(linkId, { scope: Object.freeze({ ...scope }), target: strictTarget(target), check, until, issuing: false });
    return linkId;
  }

  issue(linkId: string, current: WorkspaceFileLinkView): string {
    const link = this.links.get(linkId);
    if (!link || link.issuing || this.now() >= link.until || !sameView(link.scope, current)) return unavailable();
    link.issuing = true;
    try {
      this.check(link, "issue");
      const now = this.now();
      if (this.links.get(linkId) !== link || now >= link.until) return unavailable();
      const ticketId = randomUUID();
      this.tickets.set(ticketId, { scope: link.scope, target: link.target, check: link.check,
        until: Math.min(link.until, now + TICKET_MS), stage: "issued" });
      return ticketId;
    } finally { this.links.delete(linkId); }
  }

  open(ticketId: string, current: WorkspaceFileLinkView): WorkspaceFileLinkTarget {
    const ticket = this.tickets.get(ticketId);
    if (!ticket || ticket.stage !== "issued" || this.now() >= ticket.until || !sameView(ticket.scope, current)) return unavailable();
    ticket.stage = "opening";
    try {
      this.check(ticket, "open");
      if (this.tickets.get(ticketId) !== ticket || this.now() >= ticket.until) return unavailable();
      ticket.stage = "opened";
      return ticket.target;
    } finally {
      if (ticket.stage === "opening") this.tickets.delete(ticketId);
    }
  }

  confirm(ticketId: string, current: WorkspaceFileLinkView, opened: unknown): void {
    const ticket = this.tickets.get(ticketId);
    if (!ticket || ticket.stage !== "opened" || this.now() >= ticket.until || !sameView(ticket.scope, current)) return unavailable();
    ticket.stage = "returning";
    try {
      if (!isWorkspaceOpenedFileLink(opened) || !identityKeys.every(key => opened[key] === ticket.target.expected[key])) return unavailable();
      this.check(ticket, "return", opened.actualPath);
      if (this.tickets.get(ticketId) !== ticket || this.now() >= ticket.until) return unavailable();
    } finally { this.tickets.delete(ticketId); }
  }

  invalidate(affected?: (scope: Readonly<WorkspaceFileLinkScope>) => boolean): void {
    for (const entries of [this.references, this.links, this.tickets]) {
      for (const [id, entry] of entries) if (!affected || affected(entry.scope)) entries.delete(id);
    }
  }

  private check(entry: Admission, phase: Parameters<Check>[0], actualPath = entry.target.expected.actualPath): void {
    let admitted: true | undefined;
    try { admitted = entry.check(phase, entry.scope, actualPath); }
    catch { /* Untrusted failure details stay outside the file-link contract. */ }
    if (admitted !== true) unavailable();
  }

  private expire(now: number) {
    for (const entries of [this.references, this.links, this.tickets]) {
      for (const [id, entry] of entries) if (now >= entry.until) entries.delete(id);
    }
  }

  private available(clientId: string): number {
    const entries = [...this.references.values(), ...this.links.values(), ...this.tickets.values()];
    return Math.min(MAX_ENTRIES - entries.length, MAX_PER_CLIENT - entries.filter(entry => entry.scope.clientId === clientId).length);
  }
}
