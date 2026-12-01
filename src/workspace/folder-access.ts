import { randomUUID } from "node:crypto";
import {
  WorkspaceFolderChangedError, type WorkspaceFolderGrant, type WorkspaceFolderGrants, type WorkspaceFolderIdentity,
} from "./folder-grants.js";
import { workspaceFolderPathMentioned } from "./folder-reference.js";
import { containsFolderCredentialValue, folderModelLabel } from "./folder-model-safety.js";

export const FOLDER_ACCESS_CAPABILITY = "workspace.folder-access.read.v1";
export const FOLDER_ACCESS_DECISIONS = ["allow_task", "allow_kept", "change_folder", "decline"] as const;
export type FolderAccessDecision = typeof FOLDER_ACCESS_DECISIONS[number];
type Source = { kind: "user_message"; messageId: string } | { kind: "unverified_context" | "folder_picker" };
type Result = (
  | { state: "granted"; grantId: string; label: string; lifetime: "task" | "kept" }
  | { state: "declined" | "closed" | "unavailable" }
) & { requestId?: string };
interface FolderAccessCard {
  id: string;
  kind: "folder_access";
  path: string;
  scope: "read";
  source: Source;
  requestedAt: string;
  choices: typeof FOLDER_ACCESS_DECISIONS;
}
interface Pending {
  card: FolderAccessCard;
  identity: WorkspaceFolderIdentity;
  resolve(result: Result): void;
}

/** Owned by one live Host attempt. Neither offers nor task grants survive stop, end or restart. */
export class WorkspaceFolderAccess {
  private pending?: Pending;
  private readonly grants = new Map<string, WorkspaceFolderGrant>();
  private readonly declined = new Set<string>();
  private requestCount = 0;

  constructor(private readonly input: {
    store: WorkspaceFolderGrants;
    agentId: string;
    signal: AbortSignal;
    assertController(): void;
    changed(): void;
    userMessage?: { id: string; text: string };
    apiKey?: string;
  }) {}

  card() { return this.pending && !this.input.signal.aborted ? structuredClone(this.pending.card) : null; }
  taskGrants() { return this.input.signal.aborted ? [] : [...this.grants.values()]; }
  taskGrant(id: string) { return this.input.signal.aborted ? undefined : this.grants.get(id); }
  removeTaskGrant(id: string) { return !this.input.signal.aborted && this.grants.delete(id); }

  private offer(identity: WorkspaceFolderIdentity, source: Source): FolderAccessCard {
    return { id: randomUUID(), kind: "folder_access", path: identity.path, scope: "read", source,
      requestedAt: new Date().toISOString(), choices: FOLDER_ACCESS_DECISIONS };
  }

  private readonly onAbort = () => this.close();

  private finish(result: Result): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    this.input.signal.removeEventListener("abort", this.onAbort);
    pending.resolve({ ...result, requestId: pending.card.id });
    this.input.changed();
  }

  dismiss() { this.finish({ state: "closed" }); }
  close() { this.grants.clear(); this.dismiss(); }

  private prepare(path: string, source: Source): WorkspaceFolderIdentity {
    const assertDisplayable = (candidate: string) => {
      if (containsFolderCredentialValue(candidate, this.input.apiKey)) throw new Error("Workspace folder selection may expose credentials");
    };
    assertDisplayable(path);
    const identity = this.input.store.prepare(path, { allowEngineMemory: source.kind !== "unverified_context" });
    assertDisplayable(identity.path);
    return identity;
  }

  ask(path: string): Promise<Result> {
    let folder: WorkspaceFolderIdentity;
    const user = this.input.userMessage;
    const source: Source = user && workspaceFolderPathMentioned(user.text) === path
      ? { kind: "user_message", messageId: user.id } : { kind: "unverified_context" };
    try {
      this.input.assertController();
      if (this.pending || this.requestCount >= 8) return Promise.resolve({ state: "unavailable" });
      folder = this.prepare(path, source);
    } catch { return Promise.resolve({ state: "unavailable" }); }
    if (this.declined.has(folder.path)) return Promise.resolve({ state: "declined" });
    return new Promise(resolve => {
      this.requestCount++;
      this.pending = { card: this.offer(folder, source), identity: folder, resolve };
      this.input.signal.addEventListener("abort", this.onAbort, { once: true });
      this.input.changed();
    });
  }

  respond(id: string, decision: FolderAccessDecision, path?: string): { state: Result["state"] | "review" } {
    this.input.assertController();
    if (!FOLDER_ACCESS_DECISIONS.includes(decision) || (decision === "change_folder") !== (path !== undefined))
      throw new Error("Invalid Workspace folder decision");
    const pending = this.pending;
    if (!pending || pending.card.id !== id) throw new Error("Workspace folder request changed; refresh before answering");
    if (decision === "change_folder") {
      if (this.requestCount >= 8) throw new Error("Workspace folder request limit reached");
      const source = { kind: "folder_picker" } as const;
      const identity = this.prepare(path!, source);
      this.requestCount++;
      this.pending = { ...pending, identity, card: this.offer(identity, source) };
      this.input.changed();
      return { state: "review" };
    }
    if (decision === "decline") {
      this.declined.add(pending.identity.path);
      this.finish({ state: "declined" });
      return { state: "declined" };
    }
    const lifetime = decision === "allow_kept" ? "kept" : "task";
    try {
      const grant = this.input.store.confirm(this.input.agentId, pending.identity, "request");
      this.input.assertController();
      if (lifetime === "kept") this.input.store.remember(grant);
      else this.grants.set(grant.id, grant);
      this.finish({ state: "granted", grantId: grant.id, label: folderModelLabel(grant.path, this.input.apiKey), lifetime });
      return { state: "granted" };
    } catch (error) {
      if (!(error instanceof WorkspaceFolderChangedError)) throw error;
      if (this.requestCount < 8) {
        let identity: WorkspaceFolderIdentity | undefined;
        try { identity = this.prepare(pending.card.path, pending.card.source); } catch { /* Removed or unsafe. */ }
        if (identity) {
          this.requestCount++;
          this.pending = { ...pending, identity, card: this.offer(identity, pending.card.source) };
          this.input.changed();
          return { state: "review" };
        }
      }
      this.finish({ state: "unavailable" });
      return { state: "unavailable" };
    }
  }
}
