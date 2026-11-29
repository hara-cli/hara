import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { lstatSync, realpathSync } from "node:fs";
import { findProjectRoot } from "../context/agents-md.js";
import { isUnsafeProjectWorkspace } from "../context/workspace-scope.js";
import { isPersistentFileId, serializePersistentFileId, type PersistentFileId } from "../fs-identity.js";
import { isProjectVolumeId, projectVolumeId } from "./project-volume.js";
import {
  PrivateStateConflictError,
  bindPrivateHaraStateFile,
  readPrivateStateFileSnapshotSync,
  writePrivateStateFileSync,
} from "./private-state.js";

const STORE_VERSION = 1;
const MAX_STORE_BYTES = 256 * 1024;
const MAX_PROJECTS = 128;
const MAX_GRANTS_PER_PROJECT = 256;
const GRANT_KEY = /^v1:[a-f0-9]{64}$/;
const PROJECT_KEY = /^p1:[a-f0-9]{64}$/;

interface ProjectIdentity {
  root: string;
  rootKey: string;
  dev: PersistentFileId;
  ino: PersistentFileId;
  volumeId?: string;
}

interface StoredGrant {
  key: string;
  createdAt: string;
}

interface StoredProject {
  rootKey: string;
  dev: PersistentFileId;
  ino: PersistentFileId;
  volumeId?: string;
  updatedAt: string;
  grants: StoredGrant[];
}

interface ProjectApprovalState {
  version: 1;
  projects: StoredProject[];
}

export interface ProjectApprovalScope {
  /** Opaque, non-reversible identity. Commands, source code and paths never enter the state file. */
  key: string;
  /** Same-device lookup for older approvals that did not record a volume UUID. */
  legacyKey?: string;
  /** Safe text appended to the interactive approval question. */
  summary: string;
}

export interface ProjectApprovalPolicy {
  has(key: string, legacyKey?: string): boolean;
  remember(key: string): void;
}

const emptyState = (): ProjectApprovalState => ({ version: STORE_VERSION, projects: [] });

function boundedText(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

function parseState(text: string): ProjectApprovalState {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("project approval store is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("project approval store has an invalid root");
  }
  const record = value as Record<string, unknown>;
  if (record.version !== STORE_VERSION || !Array.isArray(record.projects)) {
    throw new Error("project approval store has an unsupported schema");
  }
  const projects: StoredProject[] = [];
  for (const rawProject of record.projects.slice(0, MAX_PROJECTS)) {
    if (!rawProject || typeof rawProject !== "object" || Array.isArray(rawProject)) continue;
    const item = rawProject as Record<string, unknown>;
    const rootKey = boundedText(item.rootKey, 80);
    const { dev, ino, volumeId } = item;
    const updatedAt = boundedText(item.updatedAt, 64);
    if (!rootKey || !PROJECT_KEY.test(rootKey) || !isPersistentFileId(dev) || !isPersistentFileId(ino) || !updatedAt || !Array.isArray(item.grants)) continue;
    if (Object.hasOwn(item, "volumeId") && !isProjectVolumeId(volumeId)) continue;
    const grants: StoredGrant[] = [];
    const seen = new Set<string>();
    for (const rawGrant of item.grants.slice(0, MAX_GRANTS_PER_PROJECT)) {
      if (!rawGrant || typeof rawGrant !== "object" || Array.isArray(rawGrant)) continue;
      const grant = rawGrant as Record<string, unknown>;
      const key = boundedText(grant.key, 80);
      const createdAt = boundedText(grant.createdAt, 64);
      if (!key || !GRANT_KEY.test(key) || !createdAt || seen.has(key)) continue;
      seen.add(key);
      grants.push({ key, createdAt });
    }
    projects.push({ rootKey, dev, ino, updatedAt, grants, ...(isProjectVolumeId(volumeId) ? { volumeId } : {}) });
  }
  return { version: STORE_VERSION, projects };
}

function projectIdentity(cwd: string, home = homedir()): ProjectIdentity {
  const root = realpathSync.native(findProjectRoot(cwd));
  if (isUnsafeProjectWorkspace(root, home)) {
    throw new Error("remembered approvals require an explicit project workspace");
  }
  const info = lstatSync(root, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync.native(root) !== root) {
    throw new Error("project approval root is not a stable directory");
  }
  const dev = serializePersistentFileId(info.dev), ino = serializePersistentFileId(info.ino);
  const volumeId = projectVolumeId(info.dev);
  if (volumeId) {
    const after = lstatSync(root, { bigint: true });
    if (!after.isDirectory() || after.dev !== info.dev || after.ino !== info.ino || realpathSync.native(root) !== root) {
      throw new Error("project approval root is not a stable directory");
    }
  }
  const rootKey = `p1:${createHash("sha256").update(root).digest("hex")}`;
  return { root, rootKey, dev, ino, ...(volumeId ? { volumeId } : {}) };
}

function sameProject(left: Pick<ProjectIdentity, "rootKey" | "dev" | "ino" | "volumeId">, right: ProjectIdentity): boolean {
  return left.rootKey === right.rootKey && String(left.ino) === String(right.ino)
    && (left.volumeId === undefined ? String(left.dev) === String(right.dev) : left.volumeId === right.volumeId);
}

function serialized(state: ProjectApprovalState): string {
  const text = `${JSON.stringify(state, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_STORE_BYTES) {
    throw new Error("project approval store exceeds its private-state limit");
  }
  return text;
}

function fitProjects(projects: StoredProject[]): StoredProject[] {
  const fitted: StoredProject[] = [];
  for (const project of projects.slice(0, MAX_PROJECTS)) {
    const candidate = [...fitted, project];
    const text = `${JSON.stringify({ version: STORE_VERSION, projects: candidate }, null, 2)}\n`;
    if (Buffer.byteLength(text, "utf8") <= MAX_STORE_BYTES) fitted.push(project);
  }
  return fitted;
}

class DurableProjectApprovalPolicy implements ProjectApprovalPolicy {
  private grants = new Set<string>();
  private acceptsLegacyKeys = false;
  private identity: ProjectIdentity;
  private readonly binding: ReturnType<typeof bindPrivateHaraStateFile>;
  private loadError: Error | null = null;

  constructor(private readonly cwd: string, private readonly home: string) {
    this.identity = projectIdentity(cwd, home);
    this.binding = bindPrivateHaraStateFile(home, [], "project-approvals.json");
    try {
      const snapshot = readPrivateStateFileSnapshotSync(this.binding.path, MAX_STORE_BYTES);
      if (!snapshot) return;
      const state = parseState(snapshot.text);
      const project = state.projects.find((entry) => sameProject(entry, this.identity));
      if (project) {
        this.grants = new Set(project.grants.map(grant => grant.key));
        this.acceptsLegacyKeys = String(project.dev) === String(this.identity.dev);
      }
    } catch (error) {
      this.loadError = error instanceof Error ? error : new Error(String(error));
    }
  }

  has(key: string, legacyKey?: string): boolean {
    if (!GRANT_KEY.test(key) || this.loadError !== null) return false;
    const primary = this.grants.has(key);
    const legacy = this.acceptsLegacyKeys && legacyKey !== undefined && GRANT_KEY.test(legacyKey) && this.grants.has(legacyKey);
    if (!primary && !legacy) return false;
    try {
      const observed = this.currentProject();
      return primary || String(observed.dev) === String(this.identity.dev);
    } catch { return false; }
  }

  private currentProject(expected = this.identity): ProjectIdentity {
    const observed = projectIdentity(this.cwd, this.home);
    if (!sameProject(expected, observed)) throw new Error("project approval identity changed");
    return observed;
  }

  remember(key: string): void {
    if (!GRANT_KEY.test(key)) throw new Error("invalid project approval grant");
    if (this.loadError) {
      throw new Error("project approval store is unavailable; the action was allowed once", { cause: this.loadError });
    }
    const identity = this.currentProject();
    if (this.grants.has(key)) return;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = readPrivateStateFileSnapshotSync(this.binding.path, MAX_STORE_BYTES);
      const state = snapshot ? parseState(snapshot.text) : emptyState();
      const now = new Date().toISOString();
      if (!identity.volumeId && state.projects.some(entry => entry.rootKey === identity.rootKey
        && String(entry.ino) === String(identity.ino) && entry.volumeId !== undefined)) {
        throw new Error("project approval volume identity unavailable; the action was allowed once");
      }
      const retained = state.projects.filter((entry) => entry.rootKey !== identity.rootKey);
      const current = state.projects.find((entry) => sameProject(entry, identity));
      const grants = current?.grants.filter((grant) => GRANT_KEY.test(grant.key)) ?? [];
      if (!grants.some((grant) => grant.key === key)) {
        grants.push({ key, createdAt: now });
      }
      const nextProject: StoredProject = {
        rootKey: identity.rootKey,
        dev: identity.dev,
        ino: identity.ino,
        ...(identity.volumeId ? { volumeId: identity.volumeId } : {}),
        updatedAt: now,
        grants: grants.slice(-MAX_GRANTS_PER_PROJECT),
      };
      const next: ProjectApprovalState = {
        version: STORE_VERSION,
        projects: fitProjects(
          [
            nextProject,
            ...retained.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
          ],
        ),
      };
      try {
        writePrivateStateFileSync(this.binding, serialized(next), {
          ...(snapshot ? { expectedText: snapshot.text } : {}),
          assertCurrent: () => { this.currentProject(identity); },
        });
        this.identity = identity;
        this.grants = new Set(nextProject.grants.map((grant) => grant.key));
        this.acceptsLegacyKeys = true;
        return;
      } catch (error) {
        if (error instanceof PrivateStateConflictError && attempt < 2) continue;
        throw error;
      }
    }
  }
}

class UnavailableProjectApprovalPolicy implements ProjectApprovalPolicy {
  constructor(private readonly error: Error) {}
  has(): boolean {
    return false;
  }
  remember(): void {
    throw new Error("project approval store is unavailable; the action was allowed once", { cause: this.error });
  }
}

export function projectApprovalPolicy(cwd: string, home = homedir()): ProjectApprovalPolicy {
  try {
    return new DurableProjectApprovalPolicy(cwd, home);
  } catch (error) {
    return new UnavailableProjectApprovalPolicy(error instanceof Error ? error : new Error(String(error)));
  }
}

function scopeKey(scope: unknown): string {
  const encoded = JSON.stringify(scope);
  const digest = createHash("sha256").update(encoded).digest("hex");
  return `v1:${digest}`;
}

/**
 * Compute the project + operation-family scope offered by “always”. Concrete commands, request IDs,
 * paths, and tool arguments are deliberately excluded: the UI says "for this project", so repeating the
 * same category must hit the remembered grant. Protected-file, permission, guardian, computer, and
 * external-action boundaries are evaluated separately and cannot be bypassed by this scope.
 */
export function projectApprovalScope(
  toolName: string,
  _input: Record<string, unknown>,
  cwd: string,
): ProjectApprovalScope {
  const identity = projectIdentity(cwd);
  const { rootKey, dev, ino, volumeId } = identity;
  const legacyProject = { rootKey, dev, ino };
  const keys = (operation: { kind: string; toolName?: string }) => {
    const legacyKey = scopeKey({ version: 2, project: legacyProject, ...operation });
    return volumeId ? { key: scopeKey({ version: 3, project: { rootKey, ino, volumeId }, ...operation }), legacyKey } : { key: legacyKey };
  };
  if (toolName === "python") {
    return {
      ...keys({ kind: "python" }),
      summary: "Always grants Python execution for this project; protected-file and high-risk guards still apply.",
    };
  }
  if (toolName === "bash") {
    return {
      ...keys({ kind: "bash" }),
      summary: "Always grants Bash commands for this project; protected-file, permission, and high-risk guards still apply.",
    };
  }
  if (toolName === "write_file" || toolName === "edit_file" || toolName === "apply_patch") {
    return {
      ...keys({ kind: "file-change" }),
      summary: "Always grants file changes inside this project; project and protected-file boundaries still apply.",
    };
  }
  const safeToolName = toolName.replace(/[^a-z0-9_.:-]/giu, "").slice(0, 80) || "this tool";
  return {
    ...keys({ kind: "tool-family", toolName }),
    summary: `Always grants ${safeToolName} actions for this project; independent safety boundaries still apply.`,
  };
}
