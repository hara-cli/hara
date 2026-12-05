import { migrateDefaultLabels, markDefaultWorkspaces, validDefaultLabel, type DefaultLabel } from "../i18n/default-labels.js";
import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import {
  bindPrivateHaraStateFile, ensurePrivateStateSubdirectory, assertPrivateStateDirectory, readPrivateStateFileSnapshotSync, withPrivateStateLockSync, writePrivateStateFileSync,
} from "../security/private-state.js";
import { parseWorkspaceResourceScope, WorkspaceResourceStorage, workspaceResourceScopeKey, type WorkspaceResourceScope } from "./resource-context.js";
import { clearWorkspaceClaudeOutcomes } from "./claude-outcome-store.js";
import { clearWorkspaceReplyIndexes } from "./reply-to.js";
import { WorkspaceConversationStore } from "./conversations.js";
import { exact, plain, positive, text, UUID } from "./local-state.js";
import { isWorkspaceId } from "./registry.js";

export interface LocalWorkspaceRecord extends DefaultLabel {
  scope: WorkspaceResourceScope;
  label: string;
  actorId: string;
  policyRevision: number;
  grantId: string;
  grantRevision: number;
  active: boolean;
  /** Immutable owner-home marker, not an organizational tier or cross-Workspace authority. */
  personal?: true;
}
export interface LocalWorkspaceCatalogState {
  schemaVersion: 2;
  revision: number;
  localAuthorityId: string;
  hostId: string;
  hostEpoch: number;
  activeWorkspaceId: string | null;
  workspaces: LocalWorkspaceRecord[];
}
const fields = ["schemaVersion", "revision", "localAuthorityId", "hostId", "hostEpoch", "activeWorkspaceId", "workspaces"];
function parse(value: unknown): LocalWorkspaceCatalogState {
  const fail = (): never => { throw new Error("invalid local Workspace catalog; existing state was preserved"); };
  if (!plain(value) || !exact(value, fields) || value.schemaVersion !== 2 || !positive(value.revision)
    || typeof value.localAuthorityId !== "string" || !UUID.test(value.localAuthorityId)
    || !text(value.hostId) || !positive(value.hostEpoch) || !Array.isArray(value.workspaces) || value.workspaces.length > 128) return fail();
  const seen = new Set<string>();
  for (const row of value.workspaces) {
    if (!plain(row) || !exact(row, ["scope", "label", "actorId", "policyRevision", "grantId", "grantRevision", "active", ...(row.personal !== undefined ? ["personal"] : []), ...["labelSource", "labelKey"].filter(key => Object.hasOwn(row, key))])
      || !validDefaultLabel(row) || !text(row.label, 80) || !text(row.actorId) || !text(row.grantId) || !positive(row.policyRevision)
      || !positive(row.grantRevision) || typeof row.active !== "boolean" || row.personal !== undefined && (row.personal !== true || !row.active)) return fail();
    const scope = parseWorkspaceResourceScope(row.scope);
    if (scope.authority.kind !== "local" || scope.authority.localAuthorityId !== value.localAuthorityId || seen.has(scope.workspaceId)) return fail();
    seen.add(scope.workspaceId);
  }
  if (value.workspaces.filter(row => row.personal === true).length > 1) return fail();
  if (value.activeWorkspaceId !== null && (!isWorkspaceId(value.activeWorkspaceId)
    || !value.workspaces.some(row => row.scope.workspaceId === value.activeWorkspaceId && row.active))) return fail();
  return structuredClone(value) as unknown as LocalWorkspaceCatalogState;
}

/** Local owner registration for the opt-in Dev host; no Account/profile import or global home access. */
export class LocalWorkspaceCatalog {
  readonly home: string;
  private readonly registration: Pick<LocalWorkspaceCatalogState, "localAuthorityId" | "hostId">;
  private boundFile?: ReturnType<typeof bindPrivateHaraStateFile>;
  private privateRoot?: ReturnType<typeof ensurePrivateStateSubdirectory>;
  constructor(home: string) {
    if (!isAbsolute(home)) throw new Error("local Workspace requires an explicit absolute private host home");
    this.home = realpathSync.native(home);
    const initial = withPrivateStateLockSync(this.home, ["workspace-local-dev"], "catalog", () => {
      const file = this.file(), snapshot = readPrivateStateFileSnapshotSync(file.path, 128 * 1024);
      if (snapshot) return this.decode(snapshot.text);
      const state: LocalWorkspaceCatalogState = { schemaVersion: 2, revision: 1, localAuthorityId: randomUUID(),
        hostId: `host_${randomUUID()}`, hostEpoch: 1, activeWorkspaceId: null, workspaces: [] };
      writePrivateStateFileSync(file, JSON.stringify(state) + "\n", { expectedMissing: true });
      return state;
    });
    this.registration = { localAuthorityId: initial.localAuthorityId, hostId: initial.hostId };
    this.migrateDefaultLabels();
  }
  /** Host-only metadata migration. Existing labels and all authority fields remain byte values. */
  migrateDefaultLabels(rollback = false): boolean {
    return withPrivateStateLockSync(this.home, ["workspace-local-dev"], "catalog", () => migrateDefaultLabels({
      file: this.file(), backup: bindPrivateHaraStateFile(this.home, ["workspace-local-dev"], "default-labels-v1.json"),
      parse: raw => { const value = parse(raw); if (value.localAuthorityId !== this.registration.localAuthorityId || value.hostId !== this.registration.hostId) throw new Error("local Workspace registration changed"); return value; }, rollback, assertCurrent: () => { assertPrivateStateDirectory(this.privateRoot!); assertPrivateStateDirectory(this.boundFile!.directory); },
      mark: value => { if (!markDefaultWorkspaces(value.workspaces)) return false; if (value.revision >= Number.MAX_SAFE_INTEGER) throw new Error("Workspace revision exhausted"); value.revision++; return true; },
    }));
  }
  private file() {
    // Catalog reads occur at every authority fence. Retain namespace identities, never grant data.
    // Verify both original private ancestors on every access; file bytes are still freshly read.
    if (!this.boundFile || !this.privateRoot) {
      const file = bindPrivateHaraStateFile(this.home, ["workspace-local-dev"], "catalog-v2.json");
      this.privateRoot = Object.freeze({ ...ensurePrivateStateSubdirectory(this.home, [".hara"]) });
      this.boundFile = Object.freeze({ path: file.path, directory: Object.freeze({ ...file.directory }) });
    }
    assertPrivateStateDirectory(this.privateRoot); assertPrivateStateDirectory(this.boundFile.directory);
    return this.boundFile;
  }
  private decode(body: string) { try { return parse(JSON.parse(body)); } catch { throw new Error("invalid local Workspace catalog; existing state was preserved"); } }
  read(): LocalWorkspaceCatalogState {
    const file = this.file(), snapshot = readPrivateStateFileSnapshotSync(file.path, 128 * 1024);
    if (!snapshot) throw new Error("local Workspace registration disappeared; no identity was recreated");
    assertPrivateStateDirectory(this.privateRoot!); assertPrivateStateDirectory(file.directory);
    const state = this.decode(snapshot.text);
    if (state.localAuthorityId !== this.registration.localAuthorityId || state.hostId !== this.registration.hostId) throw new Error("local Workspace registration changed");
    return state;
  }
  private update(expectedRevision: number, mutate: (state: LocalWorkspaceCatalogState) => void): LocalWorkspaceCatalogState {
    if (!positive(expectedRevision)) throw new Error("invalid local Workspace revision");
    return withPrivateStateLockSync(this.home, ["workspace-local-dev"], "catalog", () => {
      const file = this.file(), snapshot = readPrivateStateFileSnapshotSync(file.path, 128 * 1024), state = this.read();
      if (!snapshot || state.revision !== expectedRevision || state.revision >= Number.MAX_SAFE_INTEGER) throw new Error("local Workspace catalog changed; refresh");
      mutate(state); state.revision++;
      const next = parse(state);
      // The private writer temporarily claims the target during publication. Re-reading that same
      // path in its commit callback would mistake its own claim for revocation. The exact snapshot
      // CAS and directory-identity checks belong to the writer; registration was checked above.
      writePrivateStateFileSync(file, JSON.stringify(next) + "\n", { expectedText: snapshot.text });
      return next;
    });
  }
  create(label: string, expectedRevision: number): LocalWorkspaceRecord {
    if (!text(label, 80)) throw new Error("invalid Workspace label");
    const workspaceId = `ws_${randomUUID()}`;
    const next = this.update(expectedRevision, state => {
      state.workspaces.push({ scope: { schemaVersion: 1, workspaceId, authority: { kind: "local", localAuthorityId: state.localAuthorityId } },
        label, ...(markDefaultWorkspaces([{ label }]) ? { labelSource: "default" as const, labelKey: "core.name.workspace" as const } : {}), actorId: `owner_${randomUUID()}`, policyRevision: 1, grantId: `grant_${randomUUID()}`, grantRevision: 1, active: true });
      state.activeWorkspaceId ??= workspaceId;
    });
    return next.workspaces.find(row => row.scope.workspaceId === workspaceId)!;
  }
  rename(workspaceId: string, label: string, expectedRevision: number): void {
    if (!text(label, 80)) throw new Error("invalid Workspace label");
    this.update(expectedRevision, state => { const row = state.workspaces.find(row => row.scope.workspaceId === workspaceId && row.active);
      if (!row) throw new Error("Workspace unavailable"); row.label = label; delete row.labelSource; delete row.labelKey; });
  }
  select(workspaceId: string, expectedRevision: number): void {
    this.update(expectedRevision, state => {
      if (!state.workspaces.some(row => row.scope.workspaceId === workspaceId && row.active)) throw new Error("Workspace unavailable");
      state.activeWorkspaceId = workspaceId;
    });
  }
  /** Host-owner operation, not an Agent tool or model-call option. Does not change foreground selection authority. */
  revoke(workspaceId: string, expectedRevision: number): void {
    const revoked = this.update(expectedRevision, state => {
      const row = state.workspaces.find(row => row.scope.workspaceId === workspaceId && row.active);
      if (!row || row.grantRevision >= Number.MAX_SAFE_INTEGER) throw new Error("Workspace grant unavailable");
      if (row.personal) throw new Error("The personal Workspace cannot be revoked or replaced");
      row.active = false; row.grantRevision++;
      if (state.activeWorkspaceId === workspaceId) state.activeWorkspaceId = null;
    });
    const row = revoked.workspaces.find(row => row.scope.workspaceId === workspaceId)!;
    // Revocation is authoritative before optional cleanup. Never open every workspace or initialize missing state.
    const scopeMarker = join(this.home, ".hara", "workspace-data", "v1", workspaceResourceScopeKey(row.scope), "scope.json");
    if (!existsSync(scopeMarker)) return;
    try {
      const storage = new WorkspaceResourceStorage(this.home, row.scope, () => {
        const latest = this.read(), match = latest.workspaces.find(entry => entry.scope.workspaceId === workspaceId);
        if (!match || match.active || match.grantId !== row.grantId || match.grantRevision !== row.grantRevision
          || latest.hostEpoch !== revoked.hostEpoch || !existsSync(scopeMarker)) throw new Error("Revoked resource cleanup is no longer current");
      });
      storage.initialize();
      try { clearWorkspaceClaudeOutcomes(storage); } catch { /* Independent optional archive. */ }
      clearWorkspaceReplyIndexes(storage, agentId => new WorkspaceConversationStore(storage, agentId).clearReplies());
    } catch { /* Revoked content cannot be projected even when optional cleanup is unavailable. */ }
  }
  resolve(workspaceId: string): LocalWorkspaceRecord {
    const row = this.read().workspaces.find(row => row.scope.workspaceId === workspaceId && row.active);
    if (!row) throw new Error("Workspace is unavailable or revoked");
    return row;
  }
  /** Explicit owner operation. Never infer identity from label, foreground selection or Agent input.
   * Existing v2 catalogs use their stable bootstrap (first) row, not the first currently active row. */
  resolvePersonalWorkspace(): LocalWorkspaceRecord {
    const state = this.read(), marked = state.workspaces.filter(row => row.personal);
    if (marked.length === 1) return marked[0]!;
    const first = state.workspaces[0];
    if (!first?.active) throw new Error("Personal Workspace is missing or revoked; legacy data was not imported");
    const next = this.update(state.revision, current => { current.workspaces[0]!.personal = true; });
    return next.workspaces[0]!;
  }
}
