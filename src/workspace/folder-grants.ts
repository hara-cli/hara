import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { homedir } from "node:os";
import { readVerifiedRegularFileSnapshotSync } from "../fs-read.js";
import { isPersistentFileId, serializePersistentFileId, type PersistentFileId } from "../fs-identity.js";
import { isProjectVolumeId, projectVolumeId } from "../security/project-volume.js";
import { lexicalSensitiveFileReason } from "../security/sensitive-files.js";
import { exact, plain, positive, text, UUID, WorkspaceJsonState } from "./local-state.js";
import type { WorkspaceResourceStorage } from "./resource-context.js";

export const FOLDER_GRANTS_CAPABILITY = "workspace.folder-grants.read.v1";
const MAX_GRANTS = 24;
const MAX_PATH = 4096;
const MAX_READ_BYTES = 128 * 1024;

interface FolderGrant {
  id: string;
  agentId: string;
  path: string;
  volumeId: string;
  inode: PersistentFileId;
  createdAt: string;
}
interface GrantState { revision: number; grants: FolderGrant[] }

function parseGrants(value: unknown): GrantState {
  if (!plain(value) || !exact(value, ["revision", "grants"]) || !positive(value.revision)
    || !Array.isArray(value.grants) || value.grants.length > MAX_GRANTS) throw new Error("Invalid Workspace folder grants");
  const ids = new Set<string>();
  for (const row of value.grants) {
    if (!plain(row) || !exact(row, ["id", "agentId", "path", "volumeId", "inode", "createdAt"])
      || !text(row.id) || !UUID.test(row.id) || ids.has(row.id) || !text(row.agentId)
      || !text(row.path, MAX_PATH) || !isAbsolute(row.path) || !isProjectVolumeId(row.volumeId)
      || !isPersistentFileId(row.inode) || !text(row.createdAt, 40) || !Number.isFinite(Date.parse(row.createdAt))) {
      throw new Error("Invalid Workspace folder grant");
    }
    ids.add(row.id);
  }
  return { revision: value.revision, grants: value.grants as FolderGrant[] };
}

function contains(root: string, candidate: string): boolean {
  const tail = relative(root, candidate);
  return tail === "" || (!isAbsolute(tail) && tail !== ".." && !tail.startsWith(".." + sep));
}

function safeComponents(parts: string[]): boolean {
  return parts.every(part => part && !part.startsWith(".") && !/[. ]$/.test(part)
    && !/[:\\]/.test(part) && !/^(?:node_modules|library|keychains?|credentials?|secrets?|id_rsa|id_ed25519)(?:\.|$)/i.test(part));
}

class FolderAuthorizationRequired extends Error {
  readonly code = "HARA_FOLDER_AUTHORIZATION_REQUIRED";

  constructor() { super("Workspace folder is unavailable; check the folder authorization"); }
}

function folderUnavailable(): Error {
  return new Error("Workspace folder is unavailable; check the folder authorization");
}

/** First local slice: stable UUIDs on the macOS startup Data volume. Unknown volumes are refused. */
export class WorkspaceFolderGrants {
  private readonly state: WorkspaceJsonState<GrantState>;

  constructor(storage: WorkspaceResourceStorage, private readonly hostRoot: string, private readonly accountHome = homedir()) {
    this.state = new WorkspaceJsonState(storage, "folder-grants.json", parseGrants, () => ({ revision: 1, grants: [] }));
  }

  private rootIdentity(candidate: string) {
    if (process.platform !== "darwin") throw folderUnavailable();
    const home = realpathSync.native(this.accountHome);
    const path = realpathSync.native(candidate);
    if (path === home || !contains(home, path) || !safeComponents(relative(home, path).split(sep))
      || contains(this.hostRoot, path) || contains(path, this.hostRoot) || lexicalSensitiveFileReason(path)) throw folderUnavailable();
    const before = lstatSync(path, { bigint: true });
    if (!before.isDirectory() || before.isSymbolicLink()) throw folderUnavailable();
    const volumeId = projectVolumeId(before.dev);
    const after = lstatSync(path, { bigint: true });
    if (!volumeId || !after.isDirectory() || after.isSymbolicLink() || before.dev !== after.dev
      || before.ino !== after.ino || realpathSync.native(path) !== path) throw folderUnavailable();
    return { path, volumeId, inode: serializePersistentFileId(after.ino), dev: after.dev };
  }

  private assertRoot(grant: FolderGrant) {
    const current = this.rootIdentity(grant.path);
    if (current.path !== grant.path || current.volumeId !== grant.volumeId || current.inode !== grant.inode) throw folderUnavailable();
    return current;
  }

  list(agentId: string) {
    const state = this.state.read();
    return { revision: state.revision, grants: state.grants.filter(grant => grant.agentId === agentId).map(grant => {
      let status: "ready" | "unavailable" = "ready";
      try { this.assertRoot(grant); } catch { status = "unavailable"; }
      return { id: grant.id, path: grant.path, createdAt: grant.createdAt, source: "manual" as const, access: "read" as const, status };
    }) };
  }

  references(agentId: string) {
    // A broken grant store makes external reads unavailable. It does not strand unrelated runs.
    try { return this.list(agentId).grants.filter(grant => grant.status === "ready").map(({ id, path }) => ({ id, path })); }
    catch { return []; }
  }

  register(agentId: string, path: string, expectedRevision: number) {
    if (!isAbsolute(path) || lexicalSensitiveFileReason(path)) throw folderUnavailable();
    let identity: ReturnType<WorkspaceFolderGrants["rootIdentity"]>;
    try { identity = this.rootIdentity(path); } catch { throw folderUnavailable(); }
    this.state.update(expectedRevision, state => {
      const { path, volumeId, inode } = identity;
      const grant = { id: randomUUID(), agentId, path, volumeId, inode, createdAt: new Date().toISOString() };
      try { this.assertRoot(grant); } catch { throw folderUnavailable(); }
      if (state.grants.some(row => row.agentId === agentId && contains(row.path, path))) throw new Error("Workspace folder is already covered");
      if (state.grants.length >= MAX_GRANTS) throw new Error("Workspace folder grant limit reached");
      return { ...state, grants: [...state.grants, grant] };
    });
    return this.list(agentId);
  }

  remove(agentId: string, id: string, expectedRevision: number) {
    this.state.update(expectedRevision, state => {
      if (!state.grants.some(row => row.id === id && row.agentId === agentId)) throw folderUnavailable();
      return { ...state, grants: state.grants.filter(row => row.id !== id) };
    });
    return this.list(agentId);
  }

  read(agentId: string, grantId: string, relativePath: string, assertFile: (path: string) => void) {
    const parts = relativePath.split(sep);
    if (isAbsolute(relativePath) || !safeComponents(parts)) throw folderUnavailable();
    return this.state.withReadLock(() => {
      const grant = this.state.read().grants.find(row => row.id === grantId && row.agentId === agentId);
      if (!grant) throw new FolderAuthorizationRequired();
      try {
        const root = this.assertRoot(grant), target = join(root.path, relativePath);
        if (lexicalSensitiveFileReason(target)) throw folderUnavailable();
        assertFile(target);
        const inspect = () => {
          let cursor = root.path;
          return parts.map((part, index) => {
            cursor = join(cursor, part);
            const info = lstatSync(cursor);
            if (!Number.isSafeInteger(info.ino) || !Number.isSafeInteger(info.dev)
              || info.isSymbolicLink() || BigInt(info.dev) !== root.dev
              || !(index === parts.length - 1 ? info.isFile() && info.nlink === 1 : info.isDirectory())) throw folderUnavailable();
            return info;
          });
        };
        const before = inspect();
        const snapshot = readVerifiedRegularFileSnapshotSync(target, MAX_READ_BYTES, { expectedCanonicalPath: target });
        const after = inspect();
        this.assertRoot(grant);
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
    });
  }
}
