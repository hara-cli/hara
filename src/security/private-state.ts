// Owner-only migration for Hara's local control plane. New writers should still create private files
// directly, but this repairs installations created by older releases and makes ~/.hara non-traversable by
// other local users before credentials/session state are read.
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { BigIntStats, Stats } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import { currentPrivateWriteObserver } from "./private-write-observer.js";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  FileReadLimitError,
  MAX_EDIT_READ_BYTES,
  decodeUtf8Strict,
  openVerifiedRegularFileNoFollow,
  verifyOpenedRegularFileSync,
  type RegularFileSnapshot,
} from "../fs-read.js";
import { optionalPosixOpenFlag } from "../fs-open-flags.js";
import { tightenPrivateDescriptorMode } from "../fs-permissions.js";
import { sameOpenedFileIdentity, type FileIdentity } from "../fs-identity.js";
import { sleepSync } from "../sync-sleep.js";

const PRIVATE_TREES = new Set(["sessions", "checkpoints", "index", "gateway", "cron", "weixin", "tool-results", "plugin-receipts", "artifacts", "agent-teams", "serve", "decision", "mail"]);
const tightenedHomes = new Set<string>();
const DEFAULT_MIGRATION_CAP = 50_000;

interface MigrationBudget {
  seen: number;
  readonly cap: number;
}

export interface PrivateStateDirectoryIdentity<T extends FileIdentity["ino"] = number> {
  path: string;
  dev: T;
  ino: T;
}

export interface PrivateStateFileSnapshot<T extends FileIdentity["ino"] = number> extends Omit<RegularFileSnapshot, "dev" | "ino"> {
  dev: T;
  ino: T;
  size: number;
  mtimeMs: T;
  ctimeMs: T;
  mtimeNs?: bigint;
  ctimeNs?: bigint;
}

export interface PrivateStateFileBinding<T extends FileIdentity["ino"] = number> {
  readonly directory: PrivateStateDirectoryIdentity<T>;
  readonly path: string;
}

type StateDirectory = PrivateStateDirectoryIdentity<FileIdentity["ino"]>;
type Stat = Stats | BigIntStats;
type StateFileIdentity = FileIdentity & Pick<RegularFileSnapshot, "mode" | "nlink">;

export interface PrivateStateWriteOptions {
  /** Host-private synchronous fence. Recovery may restore the original inode after denial, but must
   * never authorize publishing replacement bytes. Not a renderer/model callback or a Promise. */
  assertCurrent?: () => void;
  /**
   * Optional compare-and-swap guard. When present, the current file must exist with exactly this text
   * before replacement; otherwise no caller data is written.
   */
  expectedText?: string;
  /** Require that the target is still absent. Used by first-run registries after taking their resource lock. */
  expectedMissing?: boolean;
}

export interface PrivateStateLockOptions {
  /** Total acquisition attempts. Each attempt waits at most `waitMs`; defaults to roughly five seconds. */
  attempts?: number;
  waitMs?: number;
  busyMessage?: string;
}

export class PrivateStateConflictError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PrivateStateConflictError";
  }
}

// Bumped on entry to every exported in-process private-state data mutation (text/binary write, file
// removal, tree tightening), whether or not it later succeeds. Lock entries and new empty directories
// are not data and do not count. Never an authority, identity or ordering proof: a synchronous fence
// frame only uses "unchanged" to learn that THIS process cannot have revoked authority, replaced a
// marker or rewritten the catalog since its last full fence. Cross-process changes are not counted.
let privateStateMutations = 0;

/** @internal In-process private-state data mutation counter for synchronous fence frames only. */
export function privateStateMutationCount(): number {
  return privateStateMutations;
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function checkedPrivateComponent(component: string): string {
  if (
    !component
    || component === "."
    || component === ".."
    || basename(component) !== component
    || /[\\/]/.test(component)
    || component.includes("\0")
  ) {
    throw new Error(`invalid private Hara state path component '${component}'`);
  }
  return component;
}

function verifyPrivateDirectory(identity: StateDirectory): void {
  const info = lstatSync(identity.path, { bigint: typeof identity.ino === "bigint" });
  if (
    !info.isDirectory()
    || info.isSymbolicLink()
    || info.dev !== identity.dev
    || info.ino !== identity.ino
    || realpathSync.native(identity.path) !== identity.path
  ) throw new Error(`private Hara state directory changed: '${identity.path}'`);
}

/** Revalidate a previously bound private namespace without creating or repairing directories. */
export function assertPrivateStateDirectory(identity: StateDirectory): void {
  verifyPrivateDirectory(identity);
  const info = lstatSync(identity.path, { bigint: typeof identity.ino === "bigint" });
  if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== identity.dev || info.ino !== identity.ino
    || (process.platform !== "win32" && (Number(info.uid) !== process.getuid?.() || (Number(info.mode) & 0o077) !== 0))) {
    throw new Error(`private Hara state directory identity or permissions changed: '${identity.path}'`);
  }
}

/** Tighten one directory through a no-follow descriptor so a pre-existing link is never chmod'd. */
function inspectPrivateDirectory(path: string): PrivateStateDirectoryIdentity {
  const before = lstatSync(path);
  if (!before.isDirectory() || before.isSymbolicLink()) {
    throw new Error(`refusing private Hara state directory: '${path}' is not a real directory`);
  }
  if (realpathSync.native(path) !== path) {
    throw new Error(`refusing private Hara state directory: '${path}' contains a symbolic-link component`);
  }
  return { path, dev: before.dev, ino: before.ino };
}

/** Tighten one directory through a no-follow descriptor so a pre-existing link is never chmod'd. */
function verifyAndTightenPrivateDirectory(path: string): PrivateStateDirectoryIdentity {
  const inspected = inspectPrivateDirectory(path);

  // Opening a directory descriptor is not portable to Windows. There, re-checking the link identity around
  // the validation retains the same fail-closed preseed policy and POSIX ownership bits do not apply;
  // POSIX uses O_NOFOLLOW + fchmod.
  if (process.platform === "win32") {
    // no POSIX ownership mode to repair
  } else {
    const fd = openSync(
      path,
      constants.O_RDONLY
        | optionalPosixOpenFlag("O_NONBLOCK")
        | optionalPosixOpenFlag("O_NOFOLLOW")
        | optionalPosixOpenFlag("O_DIRECTORY"),
    );
    try {
      const opened = fstatSync(fd);
      if (!opened.isDirectory() || opened.dev !== inspected.dev || opened.ino !== inspected.ino) {
        throw new Error(`private Hara state directory changed while opening: '${path}'`);
      }
      tightenPrivateDescriptorMode(fd, 0o700);
    } finally {
      closeSync(fd);
    }
  }
  const after = lstatSync(path);
  if (after.dev !== inspected.dev || after.ino !== inspected.ino) {
    throw new Error(`private Hara state directory changed while tightening: '${path}'`);
  }
  const identity = { path, dev: inspected.dev, ino: inspected.ino } satisfies PrivateStateDirectoryIdentity;
  verifyPrivateDirectory(identity);
  return identity;
}

/**
 * Create a private control-plane subdirectory one component at a time below a canonical trusted base.
 * Existing `.hara`/child components must be real directories; recursive mkdir/chmod is intentionally
 * avoided because either operation would follow a malicious repository-provided link.
 */
export function ensurePrivateStateSubdirectory(
  base: string,
  components: readonly string[],
  tightenExistingFrom = 0,
): PrivateStateDirectoryIdentity {
  if (!Number.isInteger(tightenExistingFrom) || tightenExistingFrom < 0 || tightenExistingFrom > components.length) {
    throw new TypeError("private Hara state tighten boundary is out of range");
  }
  let current = realpathSync.native(resolve(base));
  const baseInfo = lstatSync(current);
  if (!baseInfo.isDirectory() || baseInfo.isSymbolicLink()) {
    throw new Error(`private Hara state base is not a canonical directory: '${current}'`);
  }
  let parent = { path: current, dev: baseInfo.dev, ino: baseInfo.ino } satisfies PrivateStateDirectoryIdentity;
  verifyPrivateDirectory(parent);
  for (let index = 0; index < components.length; index++) {
    const raw = components[index];
    const component = checkedPrivateComponent(raw);
    verifyPrivateDirectory(parent);
    current = join(current, component);
    try {
      const existing = lstatSync(current);
      if (!existing.isDirectory() || existing.isSymbolicLink()) {
        throw new Error(`refusing private Hara state directory: '${current}' is not a real directory`);
      }
    } catch (error: any) {
      if (error?.code !== "ENOENT") throw error;
      // Parent identity is checked immediately before the namespace mutation. mkdir is non-recursive and
      // therefore cannot walk through a newly supplied child link.
      verifyPrivateDirectory(parent);
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (mkdirError: any) {
        if (mkdirError?.code !== "EEXIST") throw mkdirError;
      }
    }
    parent = index >= tightenExistingFrom
      ? verifyAndTightenPrivateDirectory(current)
      : inspectPrivateDirectory(current);
    verifyPrivateDirectory(parent);
  }
  return parent;
}

/** Bind one immediate file below a symlink-free, owner-only Hara state directory. */
export function bindPrivateHaraStateFile(
  home: string,
  subdirectories: readonly string[],
  filename: string,
): PrivateStateFileBinding {
  const directory = ensurePrivateStateSubdirectory(home, [".hara", ...subdirectories]);
  const name = checkedPrivateComponent(filename);
  const path = join(directory.path, name);
  if (dirname(path) !== directory.path) throw new Error(`private Hara state file is outside '${directory.path}'`);
  verifyPrivateDirectory(directory);
  return { directory, path };
}

interface PrivateStateLockRecord {
  pid: number;
  token: string;
}

interface PrivateStateLockSnapshot {
  record: PrivateStateLockRecord | null;
  snapshot: PrivateStateFileSnapshot;
  /** Exact second name for the same inode while the stable two-link lock is held. */
  companion?: string;
}

function parsePrivateStateLockRecord(text: string): PrivateStateLockRecord | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return Number.isInteger(parsed?.pid)
      && Number(parsed.pid) > 0
      && typeof parsed?.token === "string"
      && /^[a-f0-9-]{16,64}$/i.test(parsed.token)
      ? { pid: Number(parsed.pid), token: parsed.token }
      : null;
  } catch {
    return null;
  }
}

function privateStateLockCompanion(
  binding: PrivateStateFileBinding,
  record: PrivateStateLockRecord,
): string {
  return join(
    binding.directory.path,
    checkedPrivateComponent(`.hara-lock-${record.pid}-${record.token}.tmp`),
  );
}

function readPrivateStateLock(binding: PrivateStateFileBinding): PrivateStateLockSnapshot | null {
  let before;
  try {
    before = lstatSync(binding.path);
  } catch (error: any) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (before.isFile() && !before.isSymbolicLink() && before.nlink === 0) {
    throw new Error(`private Hara state lock changed while opening: '${binding.path}'`);
  }
  if (
    !before.isFile()
    || before.isSymbolicLink()
    || (before.nlink !== 1 && before.nlink !== 2)
    || (process.platform !== "win32" && (before.mode & 0o777) !== 0o600)
  ) throw new Error(
    `private Hara state lock is unsafe: '${binding.path}'`
    + ` (file=${before.isFile()}, symlink=${before.isSymbolicLink()}, nlink=${before.nlink}, mode=${(before.mode & 0o777).toString(8)})`,
  );
  const fd = openSync(
    binding.path,
    constants.O_RDONLY | optionalPosixOpenFlag("O_NONBLOCK") | optionalPosixOpenFlag("O_NOFOLLOW"),
  );
  try {
    const opened = fstatSync(fd);
    if (
      !opened.isFile()
      || opened.nlink !== before.nlink
      || !sameOpenedFileIdentity(opened, before)
      || (process.platform !== "win32" && (opened.mode & 0o777) !== 0o600)
    ) {
      throw new Error(`private Hara state lock changed while opening: '${binding.path}'`);
    }
    if (opened.size > 4096) throw new Error(`private Hara state lock is too large: '${binding.path}'`);
    const bytes = readFdBytes(fd, opened.size);
    const latest = fstatSync(fd);
    if (
      latest.dev !== opened.dev
      || latest.ino !== opened.ino
      || latest.nlink !== opened.nlink
      || latest.size !== opened.size
      || latest.mtimeMs !== opened.mtimeMs
      || latest.ctimeMs !== opened.ctimeMs
    ) throw new Error(`private Hara state lock changed while reading: '${binding.path}'`);
    let current;
    try {
      current = lstatSync(binding.path);
    } catch (error: any) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    if (!sameOpenedFileIdentity(current, latest) || current.nlink !== latest.nlink) {
      throw new Error(`private Hara state lock changed after reading: '${binding.path}'`);
    }
    const snapshot: PrivateStateFileSnapshot = {
      text: decodeUtf8Strict(bytes, binding.path),
      dev: latest.dev,
      ino: latest.ino,
      mode: latest.mode & 0o777,
      nlink: latest.nlink,
      size: latest.size,
      mtimeMs: latest.mtimeMs,
      ctimeMs: latest.ctimeMs,
    };
    const record = parsePrivateStateLockRecord(snapshot.text);
    let companion: string | undefined;
    if (snapshot.nlink === 2) {
      if (!record) throw new Error(`private Hara state lock has an invalid two-link record: '${binding.path}'`);
      companion = privateStateLockCompanion(binding, record);
      let alias;
      try {
        alias = lstatSync(companion);
      } catch (error: any) {
        if (error?.code === "ENOENT") {
          // A release removes the companion first. If the target made the corresponding 2→1 transition,
          // this is an ordinary namespace race; a stable two-link target without its exact alias is unsafe.
          let target;
          try { target = lstatSync(binding.path); } catch { /* classified below as a changed generation */ }
          if (!target || !sameOpenedFileIdentity(target, snapshot) || target.nlink !== 2) {
            throw new Error(`private Hara state lock changed after reading: '${binding.path}'`);
          }
          throw new Error(`private Hara state lock companion is missing: '${binding.path}'`);
        }
        throw error;
      }
      const aliasValid = (
        !alias.isFile()
        ? false
        : !alias.isSymbolicLink()
          && alias.nlink === 2
          && sameOpenedFileIdentity(alias, snapshot)
          && (process.platform === "win32" || (alias.mode & 0o777) === 0o600)
      );
      if (!aliasValid) {
        // lstat may resolve the companion immediately before release unlinks it, yet return the inode's
        // post-unlink nlink=1 state. Distinguish that changing generation from a stable attacker-supplied
        // alias: re-read both names and retry only when an identity/link/mode actually transitioned.
        let targetAfter;
        let aliasAfter;
        try {
          targetAfter = lstatSync(binding.path);
          aliasAfter = lstatSync(companion);
        } catch (error: any) {
          if (error?.code === "ENOENT") {
            throw new Error(`private Hara state lock changed after reading companion: '${binding.path}'`);
          }
          throw error;
        }
        const targetChanged = !sameOpenedFileIdentity(targetAfter, snapshot) || targetAfter.nlink !== 2;
        const aliasChanged = !sameOpenedFileIdentity(aliasAfter, alias)
          || aliasAfter.nlink !== alias.nlink
          || aliasAfter.isFile() !== alias.isFile()
          || aliasAfter.isSymbolicLink() !== alias.isSymbolicLink()
          || (process.platform !== "win32" && (aliasAfter.mode & 0o777) !== (alias.mode & 0o777));
        const becameValid = aliasAfter.isFile()
          && !aliasAfter.isSymbolicLink()
          && aliasAfter.nlink === 2
          && sameOpenedFileIdentity(aliasAfter, snapshot)
          && (process.platform === "win32" || (aliasAfter.mode & 0o777) === 0o600);
        if (targetChanged || aliasChanged || becameValid) {
          throw new Error(`private Hara state lock changed after reading companion: '${binding.path}'`);
        }
        throw new Error(`private Hara state lock companion is unsafe: '${companion}'`);
      }
    }
    return { record, snapshot, companion };
  } finally {
    closeSync(fd);
  }
}

function privateStateLockOwnerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM";
  }
}

/** Create one immutable O_EXCL lock entry. The record is never replaced in place, so readers never observe
 * the move-claim window used by the general private-state CAS writer. */
function createPrivateStateLock(
  binding: PrivateStateFileBinding,
  record: PrivateStateLockRecord,
): PrivateStateFileSnapshot | null {
  verifyPrivateDirectory(binding.directory);
  const staging = privateStateLockCompanion(binding, record);
  let fd: number | undefined;
  let staged: Pick<RegularFileSnapshot, "dev" | "ino" | "mode" | "nlink"> | undefined;
  let published = false;
  let acquired = false;
  try {
    fd = openSync(staging, "wx", 0o600);
    writeFileSync(fd, `${JSON.stringify(record)}\n`, "utf8");
    tightenPrivateDescriptorMode(fd, 0o600);
    fsyncSync(fd);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1) throw new Error("unsafe private Hara state lock inode");
    staged = { dev: opened.dev, ino: opened.ino, mode: opened.mode & 0o777, nlink: opened.nlink };
    closeSync(fd);
    fd = undefined;
    verifyPrivateDirectory(binding.directory);
    try {
      linkSync(staging, binding.path);
      published = true;
    } catch (error: any) {
      if (error?.code === "EEXIST") return null;
      throw error;
    }
    const linked = { ...staged, nlink: 2 };
    if (!samePrivateFile(staging, linked) || !samePrivateFile(binding.path, linked)) {
      throw new Error(`private Hara state lock changed during publication: '${binding.path}'`);
    }
    const created = readPrivateStateLock(binding);
    if (
      !created?.record
      || created.record.pid !== record.pid
      || created.record.token !== record.token
      || created.companion !== staging
    ) {
      throw new Error(`private Hara state lock changed during acquisition: '${binding.path}'`);
    }
    acquired = true;
    return created.snapshot;
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* preserve the original error */ }
      fd = undefined;
    }
    // Remove only an entry that still contains our exact token. A malformed or replaced entry is retained
    // for inspection instead of unlinking a successor owned by another process.
    try {
      const current = readPrivateStateLock(binding);
      if (current?.record?.pid === record.pid && current.record.token === record.token) {
        removePrivateStateLock(binding, current);
      }
    } catch {
      /* fail closed; the bounded stale-owner recovery below can reclaim a complete dead record */
    }
    throw error;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* preserve the original result */ }
    if (staged && !acquired) {
      try {
        const current = lstatSync(staging);
        if (sameOpenedFileIdentity(current, staged) && current.nlink === 1) unlinkSync(staging);
      } catch {
        /* already removed, still published for dead-owner recovery, or an unexpected replacement */
      }
    }
    // No directory fsync for lock entries (A8). A lock entry is mutual exclusion, not data: every
    // process that could hold it dies with a power loss, so whichever of {absent, complete dead-owner
    // record, record + companion, orphan companion} reaches disk is reclaimable or free. The record
    // bytes ARE fsynced above before link(): a durable name with torn bytes would parse as malformed
    // and fail closed (busy) forever, which dead-owner recovery deliberately never reclaims.
  }
}

function privateStateLockReadRaced(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  if (code === "ENOENT") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /private Hara state lock changed (?:while|after)/.test(message);
}

function removePrivateStateLock(
  binding: PrivateStateFileBinding,
  current: PrivateStateLockSnapshot,
): void {
  if (current.snapshot.nlink === 2) {
    if (!current.companion) throw new Error(`private Hara state lock companion is missing: '${binding.path}'`);
    verifyPrivateDirectory(binding.directory);
    const target = lstatSync(binding.path);
    const alias = lstatSync(current.companion);
    if (
      !sameOpenedFileIdentity(target, current.snapshot)
      || !sameOpenedFileIdentity(alias, current.snapshot)
      || target.nlink !== 2
      || alias.nlink !== 2
    ) throw new Error(`private Hara state lock changed while releasing: '${binding.path}'`);
    unlinkSync(current.companion);
    // Release is not fsynced either (A8): a release lost to power failure leaves a complete record
    // whose owner is dead, which the reclaim guard below removes on the next acquisition.
    const remaining = readPrivateStateLock(binding);
    if (!remaining) return;
    if (
      !sameOpenedFileIdentity(remaining.snapshot, current.snapshot)
      || remaining.record?.pid !== current.record?.pid
      || remaining.record?.token !== current.record?.token
    ) throw new Error(`private Hara state lock changed after companion release: '${binding.path}'`);
    removeVerifiedPrivateStateFile(binding.path, remaining.snapshot, binding.directory);
    return;
  }
  removeVerifiedPrivateStateFile(binding.path, current.snapshot, binding.directory);
}

function releasePrivateStateLock(
  binding: PrivateStateFileBinding,
  record: PrivateStateLockRecord,
): void {
  const current = readPrivateStateLock(binding);
  if (current?.record?.pid === record.pid && current.record.token === record.token) {
    removePrivateStateLock(binding, current);
  }
}

/**
 * Bounded cross-process mutex for one private Hara state resource.
 *
 * The primary record is created with O_EXCL and removed only after a no-follow identity snapshot. A dead
 * owner can be reclaimed only while holding a second O_EXCL guard; malformed records fail closed. This is
 * intentionally synchronous because profile/config readers and startup authorization APIs are synchronous.
 */
export function withPrivateStateLockSync<T>(
  home: string,
  subdirectories: readonly string[],
  resource: string,
  fn: () => T,
  options: PrivateStateLockOptions = {},
): T {
  const attempts = Math.max(1, Math.min(5_000, Math.floor(options.attempts ?? 500)));
  const waitMs = Math.max(1, Math.min(100, Math.floor(options.waitMs ?? 10)));
  const lock = bindPrivateHaraStateFile(home, subdirectories, `${checkedPrivateComponent(resource)}.lock`);
  const reclaim = bindPrivateHaraStateFile(home, subdirectories, `${checkedPrivateComponent(resource)}.lock.reclaim`);
  let claim: PrivateStateLockRecord | undefined;

  for (let attempt = 0; attempt < attempts; attempt++) {
    let reclaimState: PrivateStateLockSnapshot | null;
    try {
      reclaimState = readPrivateStateLock(reclaim);
    } catch (error) {
      if (!privateStateLockReadRaced(error)) throw error;
      sleepSync(waitMs);
      continue;
    }
    if (reclaimState) {
      if (reclaimState.record && !privateStateLockOwnerAlive(reclaimState.record.pid)) {
        try {
          removePrivateStateLock(reclaim, reclaimState);
          continue;
        } catch {
          // Another contender changed/reclaimed the guard. Retry without guessing ownership.
        }
      }
      sleepSync(waitMs);
      continue;
    }

    const candidate = { pid: process.pid, token: randomUUID() } satisfies PrivateStateLockRecord;
    const acquired = createPrivateStateLock(lock, candidate);
    if (acquired) {
      claim = candidate;
      break;
    }

    let held: PrivateStateLockSnapshot | null;
    try {
      held = readPrivateStateLock(lock);
    } catch (error) {
      if (!privateStateLockReadRaced(error)) throw error;
      sleepSync(waitMs);
      continue;
    }
    if (held?.record && !privateStateLockOwnerAlive(held.record.pid)) {
      const guard = { pid: process.pid, token: randomUUID() } satisfies PrivateStateLockRecord;
      if (createPrivateStateLock(reclaim, guard)) {
        try {
          const current = readPrivateStateLock(lock);
          if (
            current?.record
            && current.record.pid === held.record.pid
            && current.record.token === held.record.token
            && !privateStateLockOwnerAlive(current.record.pid)
          ) removePrivateStateLock(lock, current);
        } finally {
          try { releasePrivateStateLock(reclaim, guard); } catch { /* successor/reclaimer wins */ }
        }
      }
    }
    sleepSync(waitMs);
  }

  if (!claim) throw new Error(options.busyMessage ?? `private Hara state '${resource}' is busy; retry the operation`);
  try {
    return fn();
  } finally {
    try { releasePrivateStateLock(lock, claim); } catch { /* never remove a successor lock */ }
  }
}

function privateReadLimit(maxBytes: number): number {
  const requested = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : MAX_EDIT_READ_BYTES;
  return Math.min(MAX_EDIT_READ_BYTES, Math.max(1, requested));
}

function readFdBytes(fd: number, count: number): Buffer {
  const out = Buffer.allocUnsafe(count);
  let offset = 0;
  while (offset < count) {
    const read = readSync(fd, out, offset, count - offset, offset);
    if (!read) break;
    offset += read;
  }
  return out.subarray(0, offset);
}

/** Synchronous private-state reader for startup/auth APIs that cannot make their public contract async. */
export function readPrivateStateFileSnapshotSync(
  path: string,
  maxBytes = MAX_EDIT_READ_BYTES,
): PrivateStateFileSnapshot | null {
  return readPrivateStateSnapshot(path, maxBytes, filename => lstatSync(filename), fd => fstatSync(fd));
}

function readPrivateStateSnapshot<T extends Stat>(
  path: string,
  maxBytes: number,
  statPath: (path: string) => T,
  statHandle: (fd: number) => T,
): PrivateStateFileSnapshot<T["ino"]> | null {
  const limit = privateReadLimit(maxBytes);
  let before;
  try {
    before = statPath(path);
  } catch (error: any) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (before.isSymbolicLink()) throw new Error(`refusing private Hara state file: '${path}' is a symbolic link`);
  const fd = openSync(
    path,
    constants.O_RDONLY | optionalPosixOpenFlag("O_NONBLOCK") | optionalPosixOpenFlag("O_NOFOLLOW"),
  );
  try {
    let info = statHandle(fd);
    verifyOpenedRegularFileSync(path, info, {
      action: "read private Hara state",
      rejectHardLinks: true,
      protectSensitive: false,
    });
    if (process.platform === "win32" || (Number(info.mode) & 0o777) !== 0o600) {
      tightenPrivateDescriptorMode(fd, 0o600);
      // chmod may update ctime; capture the authoritative baseline afterwards.
      info = statHandle(fd);
    }
    if (info.size > limit) throw new FileReadLimitError(path, limit);
    const bytes = readFdBytes(fd, Math.min(limit + 1, Number(info.size) + 1));
    if (bytes.length > limit) throw new FileReadLimitError(path, limit);
    const latest = statHandle(fd);
    verifyOpenedRegularFileSync(path, latest, {
      action: "read private Hara state",
      rejectHardLinks: true,
      protectSensitive: false,
    });
    if (
      latest.dev !== info.dev
      || latest.ino !== info.ino
      || latest.size !== info.size
      || latest.mtimeMs !== info.mtimeMs
      || latest.ctimeMs !== info.ctimeMs
      || ("mtimeNs" in latest && "mtimeNs" in info && (latest.mtimeNs !== info.mtimeNs || latest.ctimeNs !== info.ctimeNs))
    ) throw new Error(`private Hara state file changed while reading: '${path}'`);
    return {
      text: decodeUtf8Strict(bytes, path),
      dev: latest.dev,
      ino: latest.ino,
      mode: Number(latest.mode) & 0o777,
      nlink: Number(latest.nlink),
      size: Number(latest.size),
      mtimeMs: latest.mtimeMs,
      ctimeMs: latest.ctimeMs,
      ...("mtimeNs" in latest ? { mtimeNs: latest.mtimeNs, ctimeNs: latest.ctimeNs } : {}),
    };
  } finally {
    closeSync(fd);
  }
}

function samePrivateFile(path: string, expected: StateFileIdentity): boolean {
  const info = lstatSync(path, { bigint: typeof expected.ino === "bigint" });
  return (
    info.isFile()
    && !info.isSymbolicLink()
    && privateStateFileIdentityMatches({
      dev: info.dev,
      ino: info.ino,
      mode: Number(info.mode) & 0o777,
      nlink: Number(info.nlink),
    }, expected)
  );
}

/**
 * Compare the fields Node can use as a stable file identity on the current platform. Windows only exposes
 * owner read/write permission semantics, so its synthetic POSIX mode can differ between descriptor- and
 * path-based stats without identifying a different file. File type, dev/ino and hard-link count remain
 * mandatory there; POSIX additionally requires the exact owner-only mode.
 */
export function privateStateFileIdentityMatches(
  actual: StateFileIdentity,
  expected: StateFileIdentity,
  platform: string = process.platform,
): boolean {
  return (
    sameOpenedFileIdentity(actual, expected, platform)
    && actual.nlink === expected.nlink
    && (platform === "win32" || actual.mode === expected.mode)
  );
}

function privateFileIdentitySummary(path: string): string {
  try {
    const info = lstatSync(path);
    return JSON.stringify({
      file: info.isFile(),
      symlink: info.isSymbolicLink(),
      dev: info.dev,
      ino: info.ino,
      mode: info.mode & 0o777,
      nlink: info.nlink,
    });
  } catch (error: any) {
    return JSON.stringify({ error: error?.code ?? error?.message ?? String(error) });
  }
}

function restorePrivateClaim(
  claimed: string,
  target: string,
  expected: StateFileIdentity,
): void {
  if (!samePrivateFile(claimed, expected)) {
    throw new Error(`private Hara state claim changed; original entry is preserved at '${claimed}'`);
  }
  try {
    linkSync(claimed, target);
  } catch (error: any) {
    if (error?.code === "EEXIST") {
      throw new Error(`another entry appeared at '${target}'; original entry is preserved at '${claimed}'`);
    }
    throw error;
  }
  const linked = { ...expected, nlink: expected.nlink + 1 };
  if (!samePrivateFile(claimed, linked) || !samePrivateFile(target, linked)) {
    throw new Error(`private Hara state restore changed; original entry is preserved at '${claimed}'`);
  }
  unlinkSync(claimed);
}

function syncPrivateDirectory(path: string): void {
  try {
    const fd = openSync(
      path,
      constants.O_RDONLY
        | optionalPosixOpenFlag("O_NONBLOCK")
        | optionalPosixOpenFlag("O_NOFOLLOW")
        | optionalPosixOpenFlag("O_DIRECTORY"),
    );
    try {
      if (fstatSync(fd).isDirectory()) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* Directory fsync is not portable; the staged file itself is always fsynced. */
  }
}

/**
 * Crash-safe immutable binary creation below a bound private-state directory.
 *
 * Artifact revisions use this instead of the text replacement writer: revision content is immutable,
 * may be a binary Office file, and must never replace an entry that appeared concurrently. The staged
 * inode is fsync'd, hard-linked into place with create-if-absent semantics, and checked again after the
 * temporary name is removed.
 */
export function writePrivateStateBytesOnceSync(
  binding: PrivateStateFileBinding,
  bytes: Uint8Array,
  options: Pick<PrivateStateWriteOptions, "assertCurrent"> = {},
): void {
  privateStateMutations++;
  const assertCurrent = () => { if (options.assertCurrent?.() !== undefined) throw new Error("private state authority fence must be synchronous and return void"); };
  assertCurrent();
  const { directory, path } = binding;
  if (currentPrivateWriteObserver()) throw new Error("Binary writes are not part of a text inheritance transaction");
  verifyPrivateDirectory(directory);
  if (resolve(path) !== join(directory.path, checkedPrivateComponent(basename(path)))) {
    throw new Error(`private Hara state file is outside '${directory.path}'`);
  }
  try {
    lstatSync(path);
    throw new Error(`private Hara state file already exists: '${path}'`);
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }

  const temp = join(directory.path, `.hara-private-${process.pid}-${randomUUID()}.tmp`);
  let fd: number | undefined;
  let staged: Pick<RegularFileSnapshot, "dev" | "ino" | "mode" | "nlink"> | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeFileSync(fd, bytes);
    tightenPrivateDescriptorMode(fd, 0o600);
    fsyncSync(fd);
    const stagedInfo = fstatSync(fd);
    if (!stagedInfo.isFile() || stagedInfo.nlink !== 1) {
      throw new Error("unsafe private Hara binary staging inode");
    }
    staged = {
      dev: stagedInfo.dev,
      ino: stagedInfo.ino,
      mode: stagedInfo.mode & 0o777,
      nlink: stagedInfo.nlink,
    };
    closeSync(fd);
    fd = undefined;

    verifyPrivateDirectory(directory);
    assertCurrent();
    try {
      linkSync(temp, path);
    } catch (error: any) {
      if (error?.code === "EEXIST") {
        throw new Error(`private Hara state file changed before create: '${path}'`);
      }
      throw error;
    }

    const linkedStaged = { ...staged, nlink: staged.nlink + 1 };
    if (!samePrivateFile(temp, linkedStaged) || !samePrivateFile(path, linkedStaged)) {
      throw new Error(
        `private Hara binary staging identity changed during commit: '${path}'`
        + `; expected=${JSON.stringify(linkedStaged)}`
        + `; staging=${privateFileIdentitySummary(temp)}`
        + `; target=${privateFileIdentitySummary(path)}`,
      );
    }
    unlinkSync(temp);
    const committed = lstatSync(path);
    if (
      !committed.isFile()
      || committed.isSymbolicLink()
      || !sameOpenedFileIdentity(committed, staged)
      || committed.nlink !== 1
      || (process.platform !== "win32" && (committed.mode & 0o777) !== 0o600)
    ) throw new Error(`private Hara state file changed during commit: '${path}'`);
    verifyPrivateDirectory(directory);
    syncPrivateDirectory(directory.path);
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* preserve original error */ }
    if (staged) {
      try {
        if (samePrivateFile(temp, staged)) unlinkSync(temp);
      } catch {
        /* A changed entry is retained rather than unlinking an attacker-supplied replacement. */
      }
    }
  }
}

/**
 * Crash-safe, no-follow, compare-and-swap replacement for one bound private state file. Existing entries
 * are move-claimed before verification so a concurrent alias/replacement is never overwritten silently.
 */
export function writePrivateStateFileSync(
  binding: PrivateStateFileBinding<FileIdentity["ino"]>,
  input: string | ((staging: Stat, stagingPath: string) => string),
  options: PrivateStateWriteOptions = {},
): void {
  privateStateMutations++;
  const { directory, path } = binding;
  const exact = typeof directory.ino === "bigint";
  const statPath = (filename: string) => lstatSync(filename, { bigint: exact });
  const statHandle = (fd: number) => fstatSync(fd, { bigint: exact });
  const observer = currentPrivateWriteObserver();
  const observe = (action: () => unknown): void => {
    if (action() !== undefined) throw new Error("private write observation must be synchronous and return void");
  };
  if (observer) observe(() => observer.checkPath(path));
  const assertCurrent = (): void => {
    const result: unknown = options.assertCurrent?.();
    if (result !== undefined) throw new Error("private state authority fence must be synchronous and return void");
  };
  assertCurrent();
  verifyPrivateDirectory(directory);
  if (resolve(path) !== join(directory.path, checkedPrivateComponent(basename(path)))) {
    throw new Error(`private Hara state file is outside '${directory.path}'`);
  }
  const existing = readPrivateStateSnapshot(path, MAX_EDIT_READ_BYTES, statPath, statHandle);
  if (options.expectedMissing === true && existing) {
    throw new PrivateStateConflictError(`private Hara state file appeared before create: '${path}'`);
  }
  if (options.expectedText !== undefined && existing?.text !== options.expectedText) {
    throw new PrivateStateConflictError(`private Hara state file no longer matches the expected version: '${path}'`);
  }
  const observeText = (text: string): string | undefined => {
    if (!observer) return;
    const hash = createHash("sha256").update(text).digest("hex");
    observe(() => observer.before(path, existing ? createHash("sha256").update(existing.text).digest("hex") : null, hash));
    return hash;
  };
  let nextHash = typeof input === "string" ? observeText(input) : undefined;
  verifyPrivateDirectory(directory);

  const temp = join(directory.path, `.hara-private-${process.pid}-${randomUUID()}.tmp`);
  let fd: number | undefined;
  let staged: StateFileIdentity | undefined;
  try {
    // `wx` maps to O_WRONLY|O_CREAT|O_EXCL/CREATE_NEW and refuses an already-present symlink or file.
    // Bun's Windows numeric-open compatibility can otherwise turn this valid create into a false ENOENT.
    fd = openSync(temp, "wx", 0o600);
    let text: string;
    if (typeof input === "string") {
      assertCurrent();
      verifyPrivateDirectory(directory);
      text = input;
    } else {
      // The trusted producer can seal this exact inode before any record bytes are published.
      const opened = statHandle(fd);
      if (!opened.isFile() || Number(opened.nlink) !== 1) throw new Error("unsafe private Hara state staging inode");
      staged = { dev: opened.dev, ino: opened.ino, mode: Number(opened.mode) & 0o777, nlink: 1 };
      assertCurrent();
      verifyPrivateDirectory(directory);
      text = input(opened, temp);
      nextHash = observeText(text);
      assertCurrent();
      verifyPrivateDirectory(directory);
    }
    writeFileSync(fd, text, "utf8");
    tightenPrivateDescriptorMode(fd, 0o600);
    fsyncSync(fd);
    const stagedInfo = statHandle(fd);
    if (!stagedInfo.isFile() || Number(stagedInfo.nlink) !== 1) throw new Error("unsafe private Hara state staging inode");
    staged = {
      dev: stagedInfo.dev,
      ino: stagedInfo.ino,
      mode: Number(stagedInfo.mode) & 0o777,
      nlink: Number(stagedInfo.nlink),
    };
    closeSync(fd);
    fd = undefined;

    if (!existing) {
      try {
        verifyPrivateDirectory(directory);
        assertCurrent();
        linkSync(temp, path);
      } catch (error: any) {
        if (error?.code === "EEXIST") {
          throw new PrivateStateConflictError(`private Hara state file changed before create: '${path}'`, { cause: error });
        }
        throw error;
      }
    } else {
      const claimed = join(directory.path, `.hara-claim-${process.pid}-${randomUUID()}.tmp`);
      try {
        verifyPrivateDirectory(directory);
        assertCurrent();
        renameSync(path, claimed);
      } catch (error: any) {
        if (error?.code === "ENOENT") {
          throw new PrivateStateConflictError(`private Hara state file changed before replace: '${path}'`, { cause: error });
        }
        throw error;
      }
      let verifiedClaim = false;
      try {
        const claimedSnapshot = readPrivateStateSnapshot(claimed, MAX_EDIT_READ_BYTES, statPath, statHandle);
        verifiedClaim = Boolean(
          claimedSnapshot
          && sameOpenedFileIdentity(claimedSnapshot, existing)
          && claimedSnapshot.mode === existing.mode
          && claimedSnapshot.nlink === existing.nlink
          && claimedSnapshot.text === existing.text
        );
        if (!verifiedClaim) {
          throw new PrivateStateConflictError(`private Hara state file changed before replace: '${path}'`);
        }
      } catch (error) {
        try {
          restorePrivateClaim(claimed, path, existing);
        } catch (restoreError: any) {
          throw new Error(
            `${error instanceof Error ? error.message : String(error)}; safe restore was incomplete: ${restoreError?.message ?? String(restoreError)}`,
            { cause: error },
          );
        }
        throw error;
      }
      try {
        verifyPrivateDirectory(directory);
        assertCurrent();
        linkSync(temp, path);
      } catch (error: any) {
        let recovery = "";
        try {
          restorePrivateClaim(claimed, path, existing);
        } catch (restoreError: any) {
          recovery = `; original entry is retained: ${restoreError?.message ?? String(restoreError)}`;
        }
        throw new Error(`${error?.message ?? String(error)}${recovery}`, { cause: error });
      }
      if (verifiedClaim) {
        try {
          if (samePrivateFile(claimed, existing)) unlinkSync(claimed);
        } catch {
          // The new entry is already committed. Retain a changed/unremovable unpredictable claim instead of
          // risking deletion of a concurrently supplied path; it contains only the previous private state.
        }
      }
    }

    const linkedStaged = { ...staged, nlink: staged.nlink + 1 };
    if (!samePrivateFile(temp, linkedStaged) || !samePrivateFile(path, linkedStaged)) {
      throw new Error(
        `private Hara state staging identity changed during commit: '${path}'`
        + `; expected=${JSON.stringify(linkedStaged, (_, value) => typeof value === "bigint" ? String(value) : value)}`
        + `; staging=${privateFileIdentitySummary(temp)}`
        + `; target=${privateFileIdentitySummary(path)}`,
      );
    }
    unlinkSync(temp);
    const committed = statPath(path);
    if (
      !staged
      || !committed.isFile()
      || committed.isSymbolicLink()
      || !sameOpenedFileIdentity(committed, staged)
      || Number(committed.nlink) !== 1
      || (process.platform !== "win32" && (Number(committed.mode) & 0o777) !== 0o600)
    ) throw new Error(`private Hara state file changed during commit: '${path}'`);
    verifyPrivateDirectory(directory);
    syncPrivateDirectory(directory.path);
    if (observer) observe(() => observer.committed(path, nextHash!));
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* preserve original error */ }
    if (staged) {
      try {
        if (samePrivateFile(temp, staged)) unlinkSync(temp);
      } catch {
        /* A changed entry is retained rather than unlinking an attacker-supplied replacement. */
      }
    }
  }
}

/** Open/read one internal state file without following aliases, reject hard links, and repair mode by fd. */
export async function readPrivateStateFileSnapshot(
  path: string,
  maxBytes = MAX_EDIT_READ_BYTES,
): Promise<PrivateStateFileSnapshot | null> {
  const requested = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : MAX_EDIT_READ_BYTES;
  const limit = Math.min(MAX_EDIT_READ_BYTES, Math.max(1, requested));
  let verified;
  try {
    verified = await openVerifiedRegularFileNoFollow(path, {
      action: "read private Hara state",
      rejectHardLinks: true,
      protectSensitive: false,
    });
  } catch (error: any) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  try {
    const { handle } = verified;
    let before = await handle.stat();
    if (process.platform === "win32" || (before.mode & 0o777) !== 0o600) {
      try {
        await handle.chmod(0o600);
      } catch (error) {
        if (process.platform !== "win32") throw error;
      }
      before = await handle.stat();
    }
    if (before.size > limit) throw new FileReadLimitError(path, limit);
    const chunks: Buffer[] = [];
    let total = 0;
    let position = 0;
    while (total <= limit) {
      const want = Math.min(64 * 1024, limit + 1 - total);
      const buffer = Buffer.allocUnsafe(want);
      const { bytesRead } = await handle.read(buffer, 0, want, position);
      if (!bytesRead) break;
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
      position += bytesRead;
    }
    if (total > limit) throw new FileReadLimitError(path, limit);
    const after = await handle.stat();
    verifyOpenedRegularFileSync(path, after, {
      action: "read private Hara state",
      rejectHardLinks: true,
      protectSensitive: false,
    });
    if (
      after.dev !== before.dev
      || after.ino !== before.ino
      || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs
      || after.ctimeMs !== before.ctimeMs
    ) throw new Error(`private Hara state file changed while reading: '${path}'`);
    return {
      text: decodeUtf8Strict(Buffer.concat(chunks, total), path),
      dev: after.dev,
      ino: after.ino,
      mode: after.mode & 0o777,
      nlink: after.nlink,
      size: after.size,
      mtimeMs: after.mtimeMs,
      ctimeMs: after.ctimeMs,
    };
  } finally {
    await verified.handle.close().catch(() => {});
  }
}

/** Remove only the exact single-link inode previously read from the same still-bound private directory. */
export function removePrivateStateFile(
  path: string,
  expected: PrivateStateFileSnapshot<FileIdentity["ino"]>,
  directory: StateDirectory,
): void {
  privateStateMutations++;
  if (currentPrivateWriteObserver()) throw new Error("File deletion is not part of a text inheritance transaction");
  removeVerifiedPrivateStateFile(path, expected, directory);
}

// Internal lock ownership cleanup is not a domain data mutation. Keep this bypass private and
// reachable only after the lock token/inode checks above; exported deletion cannot evade tracing.
function removeVerifiedPrivateStateFile(
  path: string,
  expected: PrivateStateFileSnapshot<FileIdentity["ino"]>,
  directory: StateDirectory,
): void {
  verifyPrivateDirectory(directory);
  if (resolve(path) !== join(directory.path, basename(path))) {
    throw new Error(`private Hara state file is outside '${directory.path}'`);
  }
  const current = lstatSync(path, { bigint: typeof expected.ino === "bigint" });
  if (
    !current.isFile()
    || current.isSymbolicLink()
    || Number(current.nlink) !== 1
    || !sameOpenedFileIdentity(current, expected)
    || (process.platform !== "win32" && (Number(current.mode) & 0o777) !== expected.mode)
    || Number(current.size) !== expected.size
    || current.mtimeMs !== expected.mtimeMs
    || current.ctimeMs !== expected.ctimeMs
    || ("mtimeNs" in current && (current.mtimeNs !== expected.mtimeNs || current.ctimeNs !== expected.ctimeNs))
  ) throw new Error(`private Hara state file changed before removal: '${path}'`);
  verifyPrivateDirectory(directory);
  unlinkSync(path);
}

function consumeBudget(path: string, budget: MigrationBudget): void {
  budget.seen++;
  if (budget.seen > budget.cap) {
    throw new Error(
      `private Hara state migration exceeded ${budget.cap} entries at '${path}'; ` +
        "refusing to cache an incomplete permission repair",
    );
  }
}

function privateStateTransientEntry(name: string): boolean {
  return /^(?:\.hara-(?:lock|private|claim)-[A-Za-z0-9-]+\.tmp|.+\.lock(?:\.reclaim)?)$/.test(name);
}

function tightenExistingDirectoryMode(path: string, expected: Stats): boolean {
  if (process.platform === "win32" || (expected.mode & 0o777) === 0o700) return true;
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY
        | optionalPosixOpenFlag("O_NONBLOCK")
        | optionalPosixOpenFlag("O_NOFOLLOW")
        | optionalPosixOpenFlag("O_DIRECTORY"),
    );
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isDirectory() || !sameOpenedFileIdentity(opened, expected)) {
      throw new Error(`private Hara state directory changed while tightening: '${path}'`);
    }
    if ((opened.mode & 0o777) !== 0o700) tightenPrivateDescriptorMode(fd, 0o700);
    const latest = fstatSync(fd);
    if (
      !latest.isDirectory()
      || !sameOpenedFileIdentity(latest, opened)
      || (latest.mode & 0o777) !== 0o700
    ) {
      throw new Error(`private Hara state directory changed while tightening: '${path}'`);
    }
  } finally {
    closeSync(fd);
  }
  return true;
}

function tightenExistingFileMode(path: string, expected: Stats): void {
  if (process.platform === "win32" || (expected.mode & 0o777) === 0o600) return;
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | optionalPosixOpenFlag("O_NONBLOCK") | optionalPosixOpenFlag("O_NOFOLLOW"),
    );
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || !sameOpenedFileIdentity(opened, expected)) {
      throw new Error(`private Hara state file changed while tightening: '${path}'`);
    }
    if ((opened.mode & 0o777) !== 0o600) tightenPrivateDescriptorMode(fd, 0o600);
    const latest = fstatSync(fd);
    if (
      !latest.isFile()
      || latest.nlink !== 1
      || !sameOpenedFileIdentity(latest, opened)
      || (latest.mode & 0o777) !== 0o600
    ) {
      throw new Error(`private Hara state file changed while tightening: '${path}'`);
    }
  } finally {
    closeSync(fd);
  }
}

function tightenTree(root: string, budget: MigrationBudget): void {
  const stack = [root];
  while (stack.length) {
    const path = stack.pop()!;
    consumeBudget(path, budget);
    let info;
    try {
      info = lstatSync(path);
    } catch (error) {
      if (isMissing(error)) continue; // a concurrently removed derived file needs no repair
      throw error;
    }
    if (privateStateTransientEntry(basename(path))) continue;
    if (info.isSymbolicLink()) continue; // never chmod a target chosen through a replaceable link
    if (info.isDirectory()) {
      if (!tightenExistingDirectoryMode(path, info)) continue;
      let current;
      let entries: string[];
      try {
        current = lstatSync(path);
        if (!current.isDirectory() || current.isSymbolicLink() || !sameOpenedFileIdentity(current, info)) {
          throw new Error(`private Hara state directory changed before migration read: '${path}'`);
        }
        entries = readdirSync(path);
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      for (const entry of entries) stack.push(join(path, entry));
    } else if (info.isFile() && info.nlink === 1) {
      tightenExistingFileMode(path, info);
    }
  }
}

/** Repair one Hara home. Exported with an injected path for offline tests. */
export function tightenPrivateHaraState(home = homedir(), cap = DEFAULT_MIGRATION_CAP): void {
  privateStateMutations++;
  if (!Number.isSafeInteger(cap) || cap < 1) throw new TypeError("private Hara state migration cap must be a positive integer");
  const root = join(home, ".hara");
  let rootInfo;
  try {
    rootInfo = lstatSync(root);
  } catch (error) {
    if (!isMissing(error)) throw error;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    rootInfo = lstatSync(root);
  }
  // `chmod` follows symlinks. Reject the control-plane root before touching it so ~/.hara cannot be
  // redirected to an unrelated user directory by a local link/race left from an older installation.
  if (rootInfo.isSymbolicLink()) throw new Error(`refusing private Hara state migration: '${root}' is a symbolic link`);
  if (!rootInfo.isDirectory()) throw new Error(`refusing private Hara state migration: '${root}' is not a directory`);
  if (!tightenExistingDirectoryMode(root, rootInfo)) {
    throw new Error(`private Hara state migration root disappeared: '${root}'`);
  }

  const rootAfter = lstatSync(root);
  if (
    !rootAfter.isDirectory()
    || rootAfter.isSymbolicLink()
    || !sameOpenedFileIdentity(rootAfter, rootInfo)
  ) throw new Error(`private Hara state migration root changed: '${root}'`);

  const budget: MigrationBudget = { seen: 0, cap };
  const entries = readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(root, entry.name);
    // Re-check with lstat inside tightenTree instead of trusting a possibly stale Dirent. It also skips
    // symlinks, including top-level file links, without following their targets.
    if (entry.isFile() || (entry.isDirectory() && PRIVATE_TREES.has(entry.name))) tightenTree(path, budget);
  }
}

/** Process-once startup migration; repeated loadConfig calls stay cheap. */
export function ensurePrivateHaraState(home = homedir(), cap = DEFAULT_MIGRATION_CAP): void {
  if (tightenedHomes.has(home)) return;
  tightenPrivateHaraState(home, cap);
  // Cache only after the whole migration succeeds. Cap/permission failures are therefore retryable.
  tightenedHomes.add(home);
}

/** @internal test helper. */
export function resetPrivateHaraStateForTests(): void {
  tightenedHomes.clear();
}
