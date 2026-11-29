import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isWorkspaceAgentId } from "./agent-binding.js";
import { captureWorkspaceProjectIdentity, isWorkspaceProjectIdentity, workspaceProjectIdentityMatches, type WorkspaceProjectIdentity } from "./run-binding.js";
import { canonical, exact, plain, positive, UUID, WorkspaceJsonState } from "./local-state.js";
import { sameWorkspaceResourceBinding, type WorkspaceResourceBinding, type WorkspaceResourceStorage } from "./resource-context.js";

type Identity = WorkspaceProjectIdentity;
interface Activation { sessionId: string; requestId: string }
interface Home { agentId: string; project: Identity; createdAt: string; codexActivations: Activation[] }
interface State {
  schemaVersion: 1; revision: number; resourceBinding: WorkspaceResourceBinding;
  legacyProject: Identity | null; legacyDev?: Identity["dev"]; homes: Home[];
}
const identity = (value: unknown, root: string): value is Identity => isWorkspaceProjectIdentity(value) && value.root === root;
const fields = ["schemaVersion", "revision", "resourceBinding", "legacyProject", "homes"];
export class WorkspacePrimaryDirectoryError extends Error {
  readonly code = "workspace_primary_unavailable";
  constructor() { super("The colleague working folder is unavailable or changed. Reconnect the drive or review the folder before retrying."); }
}
/** Host-owned paths only. No renderer/model path can register a root or become an execution grant. */
export class WorkspaceColleagueHomes {
  private readonly state: WorkspaceJsonState<State>;
  constructor(private readonly storage: WorkspaceResourceStorage, readonly legacyRoot: string) {
    if (basename(legacyRoot) !== storage.scope.workspaceId || basename(dirname(legacyRoot)) !== "project") throw new WorkspacePrimaryDirectoryError();
    this.state = new WorkspaceJsonState<State>(storage, "workspace-colleague-homes-v1.json", raw => {
      if (!plain(raw) || !(exact(raw, fields) || exact(raw, [...fields, "legacyDev"])) || raw.schemaVersion !== 1 || !positive(raw.revision)
        || !sameWorkspaceResourceBinding(raw.resourceBinding as WorkspaceResourceBinding, this.state.binding())
        || !(raw.legacyProject === null || identity(raw.legacyProject, legacyRoot)) || !Array.isArray(raw.homes) || raw.homes.length > 4096
        || (Object.hasOwn(raw, "legacyDev") && (!raw.legacyProject?.volumeId
          || !isWorkspaceProjectIdentity({ root: legacyRoot, dev: raw.legacyDev, ino: raw.legacyProject.ino })))
        || new Set(raw.homes.map(row => row?.agentId)).size !== raw.homes.length) throw new WorkspacePrimaryDirectoryError();
      for (const row of raw.homes) {
        if (!plain(row) || !exact(row, ["agentId", "project", "createdAt", "codexActivations"]) || !isWorkspaceAgentId(row.agentId) || !identity(row.project, this.path(row.agentId))
          || typeof row.createdAt !== "string" || !Number.isFinite(Date.parse(row.createdAt)) || !Array.isArray(row.codexActivations)
          || row.codexActivations.length > 1024 || new Set(row.codexActivations.map(item => JSON.stringify([item?.sessionId, item?.requestId]))).size !== row.codexActivations.length
          || row.codexActivations.some(item => !plain(item) || !exact(item, ["sessionId", "requestId"]) || typeof item.sessionId !== "string" || !UUID.test(item.sessionId)
            || typeof item.requestId !== "string" || !UUID.test(item.requestId))) throw new WorkspacePrimaryDirectoryError();
      }
      return structuredClone(raw) as unknown as State;
    }, () => ({ schemaVersion: 1, revision: 0, resourceBinding: this.state.binding(), legacyProject: null, homes: [] }));
  }
  path(agentId: string): string {
    if (!isWorkspaceAgentId(agentId)) throw new WorkspacePrimaryDirectoryError();
    return join(this.legacyRoot, "colleagues", agentId);
  }
  private capture(root: string): Identity {
    try { return captureWorkspaceProjectIdentity(root); } catch { throw new WorkspacePrimaryDirectoryError(); }
  }
  /** Old records lack a UUID. Only the exact private layout owned by this Host may bridge
   * that gap on the startup Data volume, and every component must be on that volume. */
  private managedOnStartupVolume(project: Identity): boolean {
    if (!project.volumeId || typeof process.getuid !== "function") return false;
    const projectParent = dirname(this.legacyRoot), hostRoot = dirname(projectParent);
    const hostHome = join(hostRoot, "home"), namespace = join(this.legacyRoot, "colleagues");
    if (this.storage.runtimeProtectedStateRoot() !== join(hostHome, ".hara")) return false;
    const paths = [hostRoot, hostHome, projectParent, this.legacyRoot];
    if (project.root !== this.legacyRoot) paths.push(namespace, project.root);
    try {
      return paths.every(path => {
        const info = lstatSync(path, { bigint: true });
        return info.isDirectory() && !info.isSymbolicLink() && realpathSync.native(path) === path
          && String(info.dev) === String(project.dev) && info.uid === BigInt(process.getuid!())
          && !(info.mode & 0o077n);
      });
    } catch { return false; }
  }
  private checked(expected: Identity, legacyDev?: Identity["dev"], volumeId?: string): Identity {
    const actual = this.capture(expected.root);
    if (volumeId !== undefined && actual.volumeId !== volumeId) throw new WorkspacePrimaryDirectoryError();
    const matches = workspaceProjectIdentityMatches(expected, actual);
    if (expected.volumeId !== undefined || actual.volumeId === undefined) {
      if (matches) return actual;
    } else {
      const verifiedLegacyDevice = legacyDev !== undefined && String(expected.dev) === String(legacyDev);
      if (String(expected.ino) === String(actual.ino) && (matches || verifiedLegacyDevice)
        && this.managedOnStartupVolume(actual)) return actual;
      // Preserve the original same-device check without enrolling a volume outside the private layout.
      if (matches && volumeId === undefined) return expected;
    }
    throw new WorkspacePrimaryDirectoryError();
  }
  private legacy(value: State): Identity | null {
    return value.legacyProject && this.checked(value.legacyProject, value.legacyProject.dev);
  }
  private checkedHome(value: State, project: Identity, legacy: Identity | null): Identity {
    return this.checked(project, value.legacyDev ?? value.legacyProject?.dev, legacy?.volumeId);
  }
  /** A verified historical device is only a candidate for reading an already-bound Codex thread. */
  legacyDeviceForProject(agentId: string, project: Identity): Identity["dev"] | undefined {
    try {
      const value = this.state.read(), legacy = this.legacy(value);
      if (value.legacyDev === undefined || !legacy?.volumeId || project.volumeId !== legacy.volumeId
        || !this.managedOnStartupVolume(project)) return undefined;
      const recorded = project.root === legacy.root ? legacy : value.homes.find(row => row.agentId === agentId)?.project;
      if (recorded?.volumeId && workspaceProjectIdentityMatches(recorded, project)) return value.legacyDev;
    } catch {
      // No legacy fallback can be derived. A separately verified current binding may still run.
    }
  }
  /** Existing records never recreate an offline/moved directory and never adopt a replacement inode. */
  ensure(agentId: string): Readonly<Home> {
    return this.storage.run(() => {
      const value = this.state.read();
      const currentLegacy = this.legacy(value);
      const legacyDev = value.legacyDev ?? value.legacyProject?.dev;
      const legacyHint = !value.legacyProject?.volumeId && currentLegacy?.volumeId && legacyDev !== undefined ? { legacyDev } : {};
      const old = value.homes.find(row => row.agentId === agentId);
      if (old) {
        const project = this.checkedHome(value, old.project, currentLegacy);
        const record = { ...old, project };
        if (project.dev !== old.project.dev || project.volumeId !== old.project.volumeId
          || currentLegacy?.dev !== value.legacyProject?.dev || currentLegacy?.volumeId !== value.legacyProject?.volumeId) {
          this.state.update(value.revision, current => {
            const verifiedLegacy = this.legacy(current);
            if (canonical(verifiedLegacy) !== canonical(currentLegacy)
              || canonical(this.checkedHome(current, old.project, verifiedLegacy)) !== canonical(project)) {
              throw new WorkspacePrimaryDirectoryError();
            }
            return { ...current, ...legacyHint, legacyProject: currentLegacy, homes: current.homes.map(row => row.agentId === agentId ? record : row) };
          });
        }
        return Object.freeze(structuredClone(record));
      }
      const root = this.path(agentId), legacyProject = currentLegacy ?? this.capture(this.legacyRoot), parent = join(this.legacyRoot, "colleagues");
      this.checked(legacyProject);
      try { mkdirSync(parent, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new WorkspacePrimaryDirectoryError(); }
      const namespace = this.capture(parent); this.checked(namespace, undefined, legacyProject.volumeId);
      // An unregistered existing folder may contain unique user data or an interrupted operation: hold.
      try { mkdirSync(root, { mode: 0o700 }); } catch { throw new WorkspacePrimaryDirectoryError(); }
      const project = this.capture(root), record: Home = { agentId, project, createdAt: new Date().toISOString(), codexActivations: [] };
      this.state.update(value.revision, current => {
        if (canonical(this.legacy(current)) !== canonical(currentLegacy)) throw new WorkspacePrimaryDirectoryError();
        this.checked(legacyProject);
        this.checked(namespace, undefined, legacyProject.volumeId);
        this.checked(project, undefined, legacyProject.volumeId);
        return { ...current, ...legacyHint, legacyProject, homes: [...current.homes, record] };
      });
      return Object.freeze(structuredClone(record));
    });
  }
  /** A write-ahead choice activates only when the matching native reset has also committed. */
  activateCodexSession(agentId: string, sessionId: string, requestId: string): void {
    if (!UUID.test(sessionId) || !UUID.test(requestId)) throw new WorkspacePrimaryDirectoryError();
    this.ensure(agentId);
    const value = this.state.read(), row = value.homes.find(item => item.agentId === agentId)!;
    if (row.codexActivations.some(item => item.sessionId === sessionId && item.requestId === requestId)) return;
    if (row.codexActivations.length >= 1024) throw new WorkspacePrimaryDirectoryError();
    this.state.update(value.revision, current => ({ ...current, homes: current.homes.map(item => item.agentId === agentId ? { ...item,
      codexActivations: [...item.codexActivations, { sessionId, requestId }] } : item) }));
  }
  codexHomeActivated(agentId: string, sessionId: string, committedResets: readonly { requestId: string }[]): boolean {
    const value = this.state.read(), row = value.homes.find(item => item.agentId === agentId);
    return Boolean(row?.codexActivations.some(activation => activation.sessionId === sessionId && committedResets.some(item => item.requestId === activation.requestId)));
  }
  view(agentId: string) {
    const value = this.state.read(), row = value.homes.find(item => item.agentId === agentId);
    let available = false;
    if (row) {
      try {
        const legacy = this.legacy(value);
        this.checkedHome(value, row.project, legacy);
        available = true;
      } catch { /* Metadata reports unavailable; never creates a fallback. */ }
    }
    return { path: this.path(agentId), legacyPath: this.legacyRoot, created: Boolean(row), available, memoryScope: "private" as const };
  }
}
