import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { homedir } from "node:os";
import { readVerifiedRegularFileSnapshotSync } from "../fs-read.js";
import { isPersistentFileId, serializePersistentFileId, type PersistentFileId } from "../fs-identity.js";
import { isProjectVolumeId, mountedProjectVolumeId, projectVolumeId, startupProjectVolumeId } from "../security/project-volume.js";
import { lexicalSensitiveFileReason } from "../security/sensitive-files.js";
import { canonical, exact, plain, positive, text, UUID, WorkspaceJsonState } from "./local-state.js";
import type { WorkspaceResourceStorage } from "./resource-context.js";
import { WorkspaceFolderReadAccessDenied } from "./folder-reference.js";
import { workspaceFileLinkPathComponents } from "./file-link-source.js";
import { workRelativePath, type WorkFileLinkProof } from "./chat-work.js";
import { isFolderCredentialFile } from "./folder-model-safety.js";

export const FOLDER_GRANTS_CAPABILITY = "workspace.folder-grants.read.v1";
const MAX_GRANTS = 24;
const MAX_PATH = 4096;
const MAX_READ_BYTES = 128 * 1024;
const PROJECT_MEMORY_ENTRIES = [
  "AGENTS.md", "CLAUDE.md", "GEMINI.md", "README", "README.md", "MEMORY.md", "INDEX.md",
  "memory/INDEX.md", "memory/README.md", "memory/MEMORY.md",
  "docs/memory/INDEX.md", "docs/memory/README.md", "docs/memory/MEMORY.md",
  ".learnings/LEARNINGS.md", ".learnings/ERRORS.md", ".learnings/FEATURE_REQUESTS.md",
  "inbox/INDEX.md", "inbox/README.md",
] as const;

export interface WorkspaceFolderIdentity {
  path: string;
  volumeId: string;
  hostVolumeId?: string;
  inode: PersistentFileId;
}
export interface WorkspaceFolderGrant extends WorkspaceFolderIdentity {
  id: string;
  agentId: string;
  createdAt: string;
  source?: "request";
}
interface GrantState { revision: number; grants: WorkspaceFolderGrant[] }

function parseGrants(value: unknown): GrantState {
  if (!plain(value) || !exact(value, ["revision", "grants"]) || !positive(value.revision)
    || !Array.isArray(value.grants) || value.grants.length > MAX_GRANTS) throw new Error("Invalid Workspace folder grants");
  const ids = new Set<string>();
  for (const row of value.grants) {
    if (!plain(row) || !exact(row, ["id", "agentId", "path", "volumeId", "inode", "createdAt", ...(Object.hasOwn(row, "hostVolumeId") ? ["hostVolumeId"] : []), ...(Object.hasOwn(row, "source") ? ["source"] : [])])
      || !text(row.id) || !UUID.test(row.id) || ids.has(row.id) || !text(row.agentId)
      || !text(row.path, MAX_PATH) || !isAbsolute(row.path) || !isProjectVolumeId(row.volumeId)
      || (Object.hasOwn(row, "hostVolumeId") && !isProjectVolumeId(row.hostVolumeId))
      || (Object.hasOwn(row, "source") && row.source !== "request")
      || !isPersistentFileId(row.inode) || !text(row.createdAt, 40) || !Number.isFinite(Date.parse(row.createdAt))) {
      throw new Error("Invalid Workspace folder grant");
    }
    ids.add(row.id);
  }
  return { revision: value.revision, grants: value.grants as WorkspaceFolderGrant[] };
}

function contains(root: string, candidate: string): boolean {
  const tail = relative(root, candidate);
  return tail === "" || (!isAbsolute(tail) && tail !== ".." && !tail.startsWith(".." + sep));
}

function fileLinkFold(path: string): string { return path.normalize("NFC").toLowerCase(); }

function safeComponents(parts: string[]): boolean {
  return parts.every(part => part && !part.startsWith(".") && !/[. ]$/.test(part)
    && !/[:\\]/.test(part) && !/^(?:node_modules|library|keychains?|credentials?|secrets?|id_rsa|id_ed25519)(?:\.|$)/i.test(part));
}

const CODEX_SESSION_DATA = /rollout|raw|session|summar/iu;
function engineMemoryRoot(home: string, path: string): "claude" | "codex" | undefined {
  const parts = relative(home, path).split(sep);
  // Admit only a selected project note folder, never an engine root, index or conversation directory.
  if (parts[0] === ".claude" && parts[1] === "projects" && parts.length === 4
    && /^-[a-z0-9_-]+$/iu.test(parts[2]!) && parts[3] === "memory") return "claude";
  if (parts[0] === ".codex" && parts[1] === "memories" && parts.length === 3 && safeComponents(parts.slice(2))
    && !CODEX_SESSION_DATA.test(parts[2]!)
    && !/^(?:history|logs?|config|settings|auth|accounts?|keys?)(?:[._-]|$)/iu.test(parts[2]!)) return "codex";
}

function namesEngineDirectory(home: string, path: string): boolean {
  const head = relative(home, path).split(sep)[0]?.toLowerCase();
  return head === ".claude" || head === ".codex";
}

function engineAliasTargets(home: string): string[] {
  // Inspect directory metadata only in the fixed engine namespaces. The canonical
  // target of an alias is private even when reached through a previously granted parent.
  const targets: string[] = [];
  const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
  const recordAlias = (path: string) => {
    try {
      if (lstatSync(path).isSymbolicLink()) targets.push(realpathSync.native(path));
    } catch (error) { if (!missing(error)) throw error; }
  };
  for (const name of [".claude", ".claude/projects", ".codex", ".codex/memories", ".codex/sessions", ".codex/archived_sessions"])
    recordAlias(join(home, name));

  const projects = join(home, ".claude", "projects");
  for (const root of [projects, join(home, ".codex", "memories")]) {
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        const path = join(root, entry.name);
        if (entry.isSymbolicLink()) recordAlias(path);
        if (root === projects && (entry.isDirectory() || entry.isSymbolicLink())) recordAlias(join(path, "memory"));
      }
    } catch (error) { if (!missing(error)) throw error; }
  }
  return targets;
}
const insideEngineAlias = (targets: readonly string[], path: string) => targets.some(target => contains(target, path));

export class WorkspaceFolderChangedError extends Error {
  constructor() { super("Workspace folder changed; review the new selection"); }
}

function folderUnavailable(): Error {
  return new Error("Workspace folder is unavailable; check the folder authorization");
}

/** Persist only a checked macOS startup or mounted APFS folder identity. */
export class WorkspaceFolderGrants {
  private readonly state: WorkspaceJsonState<GrantState>;

  constructor(storage: WorkspaceResourceStorage, private readonly hostRoot: string, private readonly accountHome = homedir(),
    private readonly onGrantChange?: () => void) {
    this.state = new WorkspaceJsonState(storage, "folder-grants.json", parseGrants, () => ({ revision: 1, grants: [] }));
  }

  private rootIdentity(candidate: string) {
    if (process.platform !== "darwin") throw folderUnavailable();
    const home = realpathSync.native(this.accountHome);
    const path = realpathSync.native(candidate);
    const external = /^\/Volumes\/([^/]+)\/(.+)$/u.exec(path);
    const selected = external ? external[2]!.split(sep) : relative(home, path).split(sep);
    const memoryEngine = external ? undefined : engineMemoryRoot(home, path);
    const engineAliases = engineAliasTargets(home);
    if ((!external && !contains(home, path)) || (!safeComponents(selected) && !memoryEngine)
      || (candidate !== path && (memoryEngine || namesEngineDirectory(home, candidate) || namesEngineDirectory(this.accountHome, candidate)))
      || insideEngineAlias(engineAliases, path)
      || (external && (!safeComponents([external[1]!]) || /^(?:Users|System|private|Applications)$/i.test(selected[0]!)))
      || contains(this.hostRoot, path) || contains(path, this.hostRoot) || lexicalSensitiveFileReason(path)) throw folderUnavailable();
    accessSync(path, constants.R_OK | constants.X_OK);
    const before = lstatSync(path, { bigint: true });
    if (!before.isDirectory() || before.isSymbolicLink()) throw folderUnavailable();
    const volumeId = external ? mountedProjectVolumeId(join("/Volumes", external[1]!), before.dev) : projectVolumeId(before.dev);
    const hostVolumeId = external ? startupProjectVolumeId() : undefined;
    const after = lstatSync(path, { bigint: true });
    if (!volumeId || (external && !hostVolumeId) || !after.isDirectory() || after.isSymbolicLink() || before.dev !== after.dev
      || before.ino !== after.ino || realpathSync.native(path) !== path) throw folderUnavailable();
    return { path, volumeId, ...(hostVolumeId ? { hostVolumeId } : {}), inode: serializePersistentFileId(after.ino), dev: after.dev, memoryEngine, engineAliases };
  }

  private assertRoot(grant: WorkspaceFolderIdentity) {
    const current = this.rootIdentity(grant.path);
    if (current.path !== grant.path || current.volumeId !== grant.volumeId || current.hostVolumeId !== grant.hostVolumeId || current.inode !== grant.inode) throw folderUnavailable();
    return current;
  }

  list(agentId: string) {
    const state = this.state.read();
    return { revision: state.revision, grants: state.grants.filter(grant => grant.agentId === agentId).map(grant => this.view(grant)) };
  }

  /** One authority snapshot for reply contents. A work file may contain material from any of these grants. */
  workGrantScope(agentId: string) {
    const { revision, grants } = this.state.read();
    return { revision, grantIds: grants.filter(grant => grant.agentId === agentId).map(grant => grant.id) };
  }

  /** A quoted reply may carry material from any root the source run could read. Checking
   * only the grant IDs would miss a replaced or unavailable root. This is metadata-only. */
  replyGrantScope(agentId: string, requiredIds?: readonly string[]) {
    return this.state.withReadLock(() => {
      const { revision, grants } = this.state.read();
      // An accepted quote is bound to the grants it could have used at admission.
      // New or unrelated grants must not widen that proof (or interrupt the run).
      const required = requiredIds === undefined ? undefined : new Set(requiredIds);
      const owned = grants.filter(grant => grant.agentId === agentId && (!required || required.has(grant.id)))
        .sort((a, b) => a.id.localeCompare(b.id));
      if (required && (required.size !== requiredIds!.length || owned.length !== required.size)) throw folderUnavailable();
      for (const grant of owned) this.assertRoot(grant);
      return { revision, grantIds: owned.map(grant => grant.id),
        rootDigest: createHash("sha256").update(canonical(owned)).digest("hex") };
    });
  }

  view(grant: WorkspaceFolderGrant) {
    let status: "ready" | "unavailable" = "ready";
    try { this.assertRoot(grant); } catch { status = "unavailable"; }
    return { id: grant.id, path: grant.path, createdAt: grant.createdAt, source: grant.source ?? "manual" as const, access: "read" as const, status };
  }

  references(agentId: string) {
    // A broken grant store makes external reads unavailable. It does not strand unrelated runs.
    try { return this.list(agentId).grants.filter(grant => grant.status === "ready").map(({ id, path }) => ({ id, path })); }
    catch { return []; }
  }

  /** Authority and root identity only. Native code supplies the no-follow leaf observation. */
  fileLinkTarget(agentId: string, absolutePath: string) {
    if (process.platform !== "darwin" || !absolutePath.startsWith("/") || !workspaceFileLinkPathComponents(absolutePath)
      || lexicalSensitiveFileReason(absolutePath.normalize("NFC")) || isFolderCredentialFile(absolutePath)) return;
    const folded = fileLinkFold(absolutePath);
    if (contains(fileLinkFold(this.hostRoot), folded)) return;
    try {
      return this.state.withReadLock(() => {
        const { revision, grants } = this.state.read();
        const matches = grants.filter(grant => grant.agentId === agentId && contains(fileLinkFold(grant.path), folded));
        if (matches.length !== 1) return;
        const grant = matches[0]!;
        const components = workspaceFileLinkPathComponents(relative(grant.path, absolutePath));
        if (!components || !safeComponents(components) || join(grant.path, ...components) !== absolutePath) return;
        const root = this.assertRoot(grant);
        if (root.memoryEngine || root.engineAliases.some(alias => contains(fileLinkFold(alias), folded))) return;
        return { grantId: grant.id, grantRevision: revision, root: root.path, rootLabel: basename(root.path), components,
          volumeId: root.volumeId.slice("apfs:".length), rootDevice: String(root.dev), rootInode: String(root.inode) };
      });
    } catch { return; }
  }

  /** Work-card source is a kept grant and a verified relative path, never renderer-supplied authority. */
  workFileLinkTarget(agentId: string, grantId: string, rel: string) {
    if (!workRelativePath(rel)) return;
    try {
      const entry = this.state.read().grants.find(row => row.id === grantId && row.agentId === agentId);
      if (!entry) return;
      const path = join(entry.path, ...rel.split("/"));
      const grant = this.fileLinkTarget(agentId, path);
      if (!grant || grant.grantId !== grantId || realpathSync.native(path) !== path) return;
      const leaf = lstatSync(path, { bigint: true });
      if (!leaf.isFile() || leaf.isSymbolicLink() || leaf.nlink !== 1n || String(leaf.dev) !== grant.rootDevice) return;
      const proof: WorkFileLinkProof = { ref: { root: grantId, rel }, grantRevision: grant.grantRevision,
        leafDevice: String(leaf.dev), leafInode: String(leaf.ino), modifiedNs: String(leaf.mtimeNs), changedNs: String(leaf.ctimeNs) };
      return { grant, path, proof };
    } catch { return; }
  }

  prepare(path: string, { allowEngineMemory = true } = {}): WorkspaceFolderIdentity {
    if (!text(path, MAX_PATH) || !isAbsolute(path) || lexicalSensitiveFileReason(path)) throw folderUnavailable();
    try {
      const { dev: _currentDevice, memoryEngine, engineAliases: _engineAliases, ...identity } = this.rootIdentity(path);
      if (memoryEngine && !allowEngineMemory) throw folderUnavailable();
      return Object.freeze(identity);
    } catch { throw folderUnavailable(); }
  }

  confirm(agentId: string, identity: WorkspaceFolderIdentity, source?: "request"): WorkspaceFolderGrant {
    try { this.assertRoot(identity); } catch { throw new WorkspaceFolderChangedError(); }
    return Object.freeze({ id: randomUUID(), agentId, ...identity, createdAt: new Date().toISOString(), ...(source ? { source } : {}) });
  }

  remember(grant: WorkspaceFolderGrant, expectedRevision = this.state.read().revision): void {
    this.onGrantChange?.();
    this.state.update(expectedRevision, state => {
      try { this.assertRoot(grant); } catch { throw new WorkspaceFolderChangedError(); }
      if (state.grants.some(row => row.agentId === grant.agentId && contains(row.path, grant.path))) throw new Error("Workspace folder is already covered");
      if (state.grants.length >= MAX_GRANTS) throw new Error("Workspace folder grant limit reached");
      return { ...state, grants: [...state.grants, grant] };
    });
  }

  register(agentId: string, path: string, expectedRevision: number) {
    const identity = this.prepare(path);
    this.remember(this.confirm(agentId, identity), expectedRevision);
    return this.list(agentId);
  }

  remove(agentId: string, id: string, expectedRevision: number) {
    this.onGrantChange?.();
    this.state.update(expectedRevision, state => {
      if (!state.grants.some(row => row.id === id && row.agentId === agentId)) throw folderUnavailable();
      return { ...state, grants: state.grants.filter(row => row.id !== id) };
    });
    return this.list(agentId);
  }

  read(agentId: string, grantId: string, relativePath: string, assertFile: (path: string) => void) {
    return this.state.withReadLock(() => {
      const grant = this.state.read().grants.find(row => row.id === grantId && row.agentId === agentId);
      if (!grant) throw new WorkspaceFolderReadAccessDenied("Workspace folder is unavailable; I need authorization for that folder before reading it.");
      return this.readConfirmed(grant, relativePath, assertFile);
    });
  }

  projectMemory(agentId: string, grantId: string, assertFile: (path: string) => void) {
    return this.state.withReadLock(() => {
      const grant = this.state.read().grants.find(row => row.id === grantId && row.agentId === agentId);
      if (!grant) throw new WorkspaceFolderReadAccessDenied();
      return this.projectMemoryConfirmed(grant, assertFile);
    });
  }

  projectMemoryConfirmed(grant: WorkspaceFolderGrant, assertFile: (path: string) => void) {
    try {
      const root = this.assertRoot(grant);
      const entries = PROJECT_MEMORY_ENTRIES.flatMap(path => {
        if (root.memoryEngine && path.includes("/")) return [];
        try {
          const target = join(root.path, path);
          if (lexicalSensitiveFileReason(target) || insideEngineAlias(root.engineAliases, target)) return [];
          assertFile(target);
          const parts = path.split(sep);
          const before = this.inspectFile(root, parts), initial = before.at(-1)!;
          if (!Number.isSafeInteger(initial.size) || initial.size > MAX_READ_BYTES || !Number.isFinite(initial.mtimeMs)) return [];
          const after = this.inspectFile(root, parts), final = after.at(-1)!;
          return after.every((item, index) => item.dev === before[index]!.dev && item.ino === before[index]!.ino)
            && initial.size === final.size && initial.mtimeMs === final.mtimeMs
            ? [{ path, bytes: final.size, modifiedAt: new Date(final.mtimeMs).toISOString() }] : [];
        } catch { return []; }
      });
      const current = this.assertRoot(grant);
      return { entries: entries.filter(row => !insideEngineAlias(current.engineAliases, join(root.path, row.path))),
        memoryOnly: Boolean(current.memoryEngine) };
    } catch { throw folderUnavailable(); }
  }

  private inspectFile(root: { path: string; dev: bigint }, parts: string[]) {
    let cursor = root.path;
    return parts.map((part, index) => {
      cursor = join(cursor, part);
      const info = lstatSync(cursor);
      if (!Number.isSafeInteger(info.ino) || !Number.isSafeInteger(info.dev)
        || info.isSymbolicLink() || BigInt(info.dev) !== root.dev
        || !(index === parts.length - 1 ? info.isFile() && info.nlink === 1 : info.isDirectory())) throw folderUnavailable();
      return info;
    });
  }

  readConfirmed(grant: WorkspaceFolderGrant, relativePath: string, assertFile: (path: string) => void) {
    const parts = relativePath.split(sep);
    const learningIndex = relativePath.startsWith(".learnings/") && PROJECT_MEMORY_ENTRIES.some(entry => entry === relativePath);
    if (isAbsolute(relativePath) || !safeComponents(parts.slice(learningIndex ? 1 : 0))) throw folderUnavailable();
    try {
      const root = this.assertRoot(grant), target = join(root.path, relativePath);
      if (root.memoryEngine && (parts.length !== 1 || !/^(?:README|[^.][^/]*\.md)$/iu.test(relativePath))) throw folderUnavailable();
      if (root.memoryEngine === "codex" && CODEX_SESSION_DATA.test(relativePath)) throw folderUnavailable();
      if (lexicalSensitiveFileReason(target) || insideEngineAlias(root.engineAliases, target)) throw folderUnavailable();
      assertFile(target);
      const before = this.inspectFile(root, parts);
      const snapshot = readVerifiedRegularFileSnapshotSync(target, MAX_READ_BYTES, { expectedCanonicalPath: target });
      const after = this.inspectFile(root, parts);
      const current = this.assertRoot(grant);
      if (insideEngineAlias(current.engineAliases, target)) throw folderUnavailable();
      if (after.some((info, i) => info.dev !== before[i]!.dev || info.ino !== before[i]!.ino)
        || snapshot.dev !== after.at(-1)!.dev || snapshot.ino !== after.at(-1)!.ino) throw folderUnavailable();
      assertFile(target);
      return snapshot;
    } catch (error) {
      // Never expose a host path or raw system error to the model, even after a partial open.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        try { this.assertRoot(grant); return null; } catch { /* Revoked/replaced roots are not missing files. */ }
      }
      throw folderUnavailable();
    }
  }
}
