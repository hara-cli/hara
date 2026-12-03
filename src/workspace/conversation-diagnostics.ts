import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readdirSync, readSync, unlinkSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { decodeUtf8Strict } from "../fs-read.js";
import { optionalPosixOpenFlag } from "../fs-open-flags.js";
import { sameOpenedFileIdentity, serializePersistentFileId } from "../fs-identity.js";
import {
  assertPrivateStateDirectory, bindPrivateHaraStateFile, ensurePrivateStateSubdirectory,
  removePrivateStateFile, withPrivateStateLockSync, writePrivateStateFileSync,
  type PrivateStateDirectoryIdentity, type PrivateStateFileBinding,
} from "../security/private-state.js";
import { exact, plain, UUID } from "./local-state.js";
import { parseMessageTimingReport, type MessageTimingReport } from "./message-timing.js";
import { parseRuntimeStageReport, type RuntimeStageReport } from "./runtime-stage-events.js";
import { bindWindowsDiagnosticsLease } from "./windows-diagnostics-lease.js";

export const CONVERSATION_DIAGNOSTICS_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const CONVERSATION_DIAGNOSTICS_MAX_BYTES = 50_000_000;
export const CONVERSATION_DIAGNOSTICS_CAPABILITY = "workspace.conversation-diagnostics.v1";
const MAX_RECORD_BYTES = 32 * 1024;
const MAX_RECORD_EVENTS = 128;
const MAX_RECORDS = 1024;
const LOCK_BYTES = 1024; // Space for the private mutex and its reclaim record, including during replacement.
const SUBDIRECTORY = ["logs", "conversations-v1"] as const;
const KEY_NAME = "conversation-diagnostics-v1.key";
const windowsLease = Symbol("Windows diagnostic ACL lease");
type NativeArchiveLease = { [windowsLease]: boolean };
const FILE_PATTERN = /^attempt-([a-f0-9-]{36})\.json$/;
const TEMP_PATTERN = /^\.hara-(private|claim)-\d+-[a-f0-9-]{36}\.tmp$/;
const OWNER_PREFIX = '{"owner":"', OWNER_SUFFIX = '","record":', END = "}\n";
const OWNER_BYTES = OWNER_PREFIX.length + 36 + 1 + 24 + 1 + 1 + 1 + 64 + 1 + 64 + OWNER_SUFFIX.length;
const digest = (text: string): string => createHash("sha256").update(text).digest("hex");
const recordFile = (attemptId: string) => `attempt-${attemptId}.json`;
const utc = (value: unknown): value is string => typeof value === "string" && value.length === 24
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const sameAttempt = (a: RuntimeStageReport | MessageTimingReport, b: RuntimeStageReport | MessageTimingReport) =>
  a.workspaceId === b.workspaceId && a.resourceGeneration === b.resourceGeneration && a.agentId === b.agentId
  && a.sessionId === b.sessionId && a.runId === b.runId && a.attemptId === b.attemptId && a.historyStart === b.historyStart;
const tools = new Set(["workspace_read", "workspace_write", "workspace_edit", "workspace_verify", "read_file", "write_file", "edit_file", "ls", "workspace_search", "bash", "shell"]);

interface RecordData {
  schemaVersion: 1;
  stages: RuntimeStageReport;
  channelId: string | null;
  endedAt?: string;
  timing?: MessageTimingReport;
}

export interface ConversationDiagnosticScope {
  workspaceId: string;
  resourceGeneration: string;
  agentId: string;
  sessionId: string;
  channelId: string | null;
  runId: string;
  attemptId: string;
}

function projectRecord(input: unknown, channelId: string | null, timing?: unknown, endedAt?: unknown): RecordData {
  const report = parseRuntimeStageReport(input);
  if (!report.provenance || channelId !== null && !UUID.test(channelId)) throw new Error("Invalid conversation diagnostic identity");
  const parsedTiming = timing === undefined ? undefined : parseMessageTimingReport(timing);
  if (timing !== undefined && (!parsedTiming || !sameAttempt(report, parsedTiming))) throw new Error("Invalid conversation diagnostic timing");
  const retained = report.events.length <= MAX_RECORD_EVENTS ? report.events
    : [...report.events.slice(0, 32), ...report.events.slice(-(MAX_RECORD_EVENTS - 32))];
  return { schemaVersion: 1, stages: {
    ...report, runtime: { ...report.runtime, model: null },
    events: retained.map(({ targetLabel: _label, toolName, ...event }) => ({ ...event, toolName: toolName !== null && tools.has(toolName) ? toolName : null })),
    droppedEvents: Math.min(1_000_000, report.droppedEvents + report.events.length - retained.length),
  }, channelId, ...(report.durationMs !== null && utc(endedAt) && endedAt >= report.provenance.startedAt ? { endedAt } : {}),
    ...(parsedTiming ? { timing: parsedTiming } : {}) };
}

interface Archive {
  directory: PrivateStateDirectoryIdentity<bigint>;
  key: string;
  assertCurrent(): void;
}

interface OwnedLog {
  name: string;
  path: string;
  info: BigIntStats;
  attemptId: string;
  startedAt: number;
  running: boolean;
  sha: string;
}

const fileAt = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
function directoryAt(path: string): PrivateStateDirectoryIdentity<bigint> {
  const { dev, ino } = lstatSync(path, { bigint: true });
  return { path, dev, ino };
}

function seal(archive: Archive, path: string, stat: BigIntStats, stamp: string) {
  // Keep the legacy millisecond representation so existing seals with safe IDs still verify.
  // Windows may report a different device ID from a handle, so both seals use the bounded name.
  const { birthtimeMs } = lstatSync(path);
  if (!sameFileObservation(stat, fileAt(path)) || !Number.isFinite(birthtimeMs) || birthtimeMs <= 0)
    throw new Error("Conversation diagnostic identity changed before sealing");
  const ids = [archive.directory.dev, archive.directory.ino, stat.dev, stat.ino].map(serializePersistentFileId);
  return createHmac("sha256", Buffer.from(archive.key, "hex")).update(JSON.stringify([
    "conversations-v1", ...ids, birthtimeMs, stamp,
  ])).digest("hex");
}

function fileStat(info: BigIntStats) {
  return info.isFile() && (process.platform === "win32" || Number(info.uid) === process.getuid?.() && (info.mode & 0o777n) === 0o600n)
    && info.ino > 0n && info.birthtimeNs > 0n;
}

function sameFileObservation(a: BigIntStats, b: BigIntStats | undefined, descriptor = false) {
  return b !== undefined && b.isFile() && (descriptor ? sameOpenedFileIdentity(a, b) : a.dev === b.dev && a.ino === b.ino)
    && a.birthtimeNs === b.birthtimeNs && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function unchanged(a: BigIntStats, b: BigIntStats | undefined, descriptor = false) {
  return b !== undefined && fileStat(b) && sameFileObservation(a, b, descriptor);
}

function readBytes(path: string, info: BigIntStats, count: number): string {
  const fd = openSync(path, constants.O_RDONLY | optionalPosixOpenFlag("O_NOFOLLOW") | optionalPosixOpenFlag("O_NONBLOCK"));
  try {
    if (!unchanged(info, fstatSync(fd, { bigint: true }), true)) throw new Error("Conversation diagnostic identity changed while opening");
    const bytes = Buffer.alloc(count);
    let offset = 0;
    while (offset < count) {
      const received = readSync(fd, bytes, offset, count - offset, offset);
      if (!received) throw new Error("Incomplete conversation diagnostic");
      offset += received;
    }
    if (!unchanged(info, fstatSync(fd, { bigint: true }), true) || !unchanged(info, fileAt(path)))
      throw new Error("Conversation diagnostic identity changed while reading");
    return decodeUtf8Strict(bytes, path);
  } finally { closeSync(fd); }
}

/** Verify the fixed-size ownership header before ever reading the record body. */
function ownedLog(archive: Archive, name: string, temp = false): OwnedLog | undefined {
  const path = join(archive.directory.path, name), info = fileAt(path);
  if (!info || !fileStat(info) || info.nlink !== 1n && !(temp && info.nlink === 2n) || info.size < OWNER_BYTES) return;
  const header = readBytes(path, info, OWNER_BYTES);
  if (!header.startsWith(OWNER_PREFIX) || !header.endsWith(OWNER_SUFFIX)) return;
  const [attemptId, startedAt, state, sha, signature] = header.slice(OWNER_PREFIX.length, -OWNER_SUFFIX.length).split("|");
  if (!UUID.test(attemptId) || !temp && name !== recordFile(attemptId) || !/^[a-f0-9]{64}$/.test(sha)
    || !/^[a-f0-9]{64}$/.test(signature) || state !== "r" && state !== "s" || !utc(startedAt)) return;
  const stamp = [attemptId, startedAt, state, sha].join("|");
  if (!timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(seal(archive, path, info, stamp), "hex"))) return;
  return { name, path, info, attemptId, startedAt: Date.parse(startedAt), running: state === "r", sha };
}

function readOwnedRecord(entry: OwnedLog): { data: RecordData; text: string } {
  if (entry.info.size > MAX_RECORD_BYTES) throw new Error("Conversation diagnostic exceeds record bound");
  const text = readBytes(entry.path, entry.info, Number(entry.info.size));
  const payload = text.slice(OWNER_BYTES, -END.length);
  if (!text.endsWith(END) || digest(payload) !== entry.sha) throw new Error("Conversation diagnostic content changed");
  const value: unknown = JSON.parse(payload);
  if (!plain(value) || value.schemaVersion !== 1 || !exact(value, ["schemaVersion", "stages", "channelId",
    ...(Object.hasOwn(value, "timing") ? ["timing"] : []), ...(Object.hasOwn(value, "endedAt") ? ["endedAt"] : [])])
    || value.channelId !== null && typeof value.channelId !== "string") throw new Error("Invalid conversation diagnostic");
  const data = projectRecord(value.stages, value.channelId, value.timing, value.endedAt);
  if (JSON.stringify(data) !== payload || data.stages.attemptId !== entry.attemptId
    || Date.parse(data.stages.provenance!.startedAt) !== entry.startedAt || (data.stages.state === "running") !== entry.running)
    throw new Error("Invalid conversation diagnostic");
  return { data, text };
}

function removeOwnedRecord(archive: Archive, entry: OwnedLog, text = readOwnedRecord(entry).text) {
  archive.assertCurrent();
  const info = entry.info;
  removePrivateStateFile(entry.path, {
    text, dev: info.dev, ino: info.ino, mode: Number(info.mode & 0o777n), nlink: Number(info.nlink),
    size: Number(info.size), mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs,
  }, archive.directory);
}

/** Reconcile only temporary inodes sealed by this archive. The lock excludes a live writer. */
function recoverTemporary(archive: Archive, name: string, role: string): boolean {
  const entry = ownedLog(archive, name, true);
  if (!entry) return fileAt(join(archive.directory.path, name))?.size === 0n;
  const target = join(archive.directory.path, recordFile(entry.attemptId));
  const dest = fileAt(target);
  let expected = entry.info;
  if (entry.info.nlink === 2n) {
    // Exactly these two names represent the same committed bytes after an interrupted unlink.
    if (!unchanged(entry.info, dest)) return false;
  } else if (role === "claim") {
    if (dest) {
      const committed = ownedLog(archive, recordFile(entry.attemptId));
      if (!committed) return false;
      readOwnedRecord(committed);
    } else {
      readOwnedRecord(entry);
      // An interrupted replacement can leave the last complete record at the claim name.
      archive.assertCurrent();
      if (!unchanged(entry.info, fileAt(entry.path))) return false;
      linkSync(entry.path, target);
      const linked = lstatSync(target, { bigint: true });
      if (linked.nlink !== 2n || !unchanged(linked, fileAt(entry.path)) || linked.ino !== entry.info.ino
        || linked.dev !== entry.info.dev || linked.birthtimeNs !== entry.info.birthtimeNs) return false;
      expected = linked;
    }
  }
  archive.assertCurrent();
  if (!unchanged(expected, fileAt(entry.path))
    || expected.nlink === 2n && !unchanged(expected, fileAt(target))) return false;
  unlinkSync(entry.path);
  return true;
}

/** Core-owned archive. Failed storage observations never grant, replay or change a run. */
export class WorkspaceConversationDiagnostics {
  private readonly root: PrivateStateDirectoryIdentity<bigint>;
  constructor(private readonly home: string, private readonly maxBytes = CONVERSATION_DIAGNOSTICS_MAX_BYTES,
    private readonly lease?: NativeArchiveLease) {
    if (process.platform === "win32" && !lease?.[windowsLease]
      || !Number.isSafeInteger(maxBytes) || maxBytes <= LOCK_BYTES || maxBytes > CONVERSATION_DIAGNOSTICS_MAX_BYTES)
      throw new Error("Private conversation diagnostic storage unavailable");
    this.root = directoryAt(home);
    assertPrivateStateDirectory(this.root);
  }

  private locked<T>(create: boolean, operation: (archive: Archive) => T): T | undefined {
    assertPrivateStateDirectory(this.root);
    const path = join(this.home, ".hara", ...SUBDIRECTORY);
    if (this.lease) {
      if (!this.lease[windowsLease]) throw new Error("Windows conversation diagnostic ACL lease closed");
      const directory = directoryAt(path);
      // The native worker already verified the namespace and holds the exclusive mutex.
      return this.withOwnership(directory, { directory, path: join(path, KEY_NAME) }, create, operation);
    }
    if (!create && !fileAt(path)) return;
    const directory = directoryAt(ensurePrivateStateSubdirectory(this.home, [".hara", ...SUBDIRECTORY]).path);
    return withPrivateStateLockSync(this.home, SUBDIRECTORY, "rotation", () => {
      const key = bindPrivateHaraStateFile(this.home, [], KEY_NAME);
      return this.withOwnership(directory, { directory: directoryAt(key.directory.path), path: key.path }, create, operation);
    }, { attempts: 3, waitMs: 1 });
  }

  private withOwnership<T>(directory: PrivateStateDirectoryIdentity<bigint>, keyFile: PrivateStateFileBinding<bigint>,
    create: boolean, operation: (archive: Archive) => T): T | undefined {
    const assertCurrent = () => { assertPrivateStateDirectory(this.root); assertPrivateStateDirectory(directory); };
    assertCurrent();
    let keyInfo = fileAt(keyFile.path);
    if (!keyInfo) {
      if (!create || readdirSync(directory.path).some(name => FILE_PATTERN.test(name) || TEMP_PATTERN.test(name))) return;
      writePrivateStateFileSync(keyFile, randomBytes(32).toString("hex"), { expectedMissing: true, assertCurrent });
      keyInfo = lstatSync(keyFile.path, { bigint: true });
    }
    if (!fileStat(keyInfo) || keyInfo.nlink !== 1n || keyInfo.size !== 64n) throw new Error("Invalid conversation diagnostic ownership key");
    const key = readBytes(keyFile.path, keyInfo, 64);
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid conversation diagnostic ownership key");
    const ownership = keyInfo;
    return operation({ directory, key, assertCurrent() {
      assertCurrent();
      if (!unchanged(ownership, fileAt(keyFile.path))) throw new Error("Conversation diagnostic ownership changed");
    } });
  }

  private inventory(archive: Archive, now: number) {
    let blocked = false;
    for (const name of readdirSync(archive.directory.path)) {
      const temp = TEMP_PATTERN.exec(name);
      if (!temp) continue;
      try { if (!recoverTemporary(archive, name, temp[1]!)) blocked = true; }
      catch { blocked = true; } // Unidentified temporary data could be an interrupted write. Admit no further bytes.
    }
    const retained: OwnedLog[] = [];
    for (const name of readdirSync(archive.directory.path)) {
      if (!FILE_PATTERN.test(name)) continue;
      try {
        const row = ownedLog(archive, name);
        if (!row) continue;
        if (now - row.startedAt >= CONVERSATION_DIAGNOSTICS_TTL_MS) {
          try { removeOwnedRecord(archive, row); continue; } catch { /* Preserve a changed or unreadable inode. */ }
        }
        retained.push(row);
      } catch { /* A foreign entry never becomes an eviction candidate. */ }
    }
    return { retained: retained.sort((a, b) => a.startedAt - b.startedAt || a.name.localeCompare(b.name)), blocked };
  }

  prune(now = Date.now()): void {
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid conversation diagnostic maintenance time");
    this.locked(false, archive => this.inventory(archive, now));
  }

  /** Return a single owned attempt, reprojected under the writer's lock. Reads never sweep or refresh a record. */
  read(scope: ConversationDiagnosticScope, { assertScope, now }: { assertScope?: () => void; now?: number } = {}) {
    if (!UUID.test(scope.attemptId) || (now !== undefined && (!Number.isSafeInteger(now) || now < 0))) return;
    assertPrivateStateDirectory(this.root);
    let directory = this.root;
    for (const component of [".hara", ...SUBDIRECTORY]) {
      const path = join(directory.path, component), info = fileAt(path);
      if (!info) return;
      directory = { path, dev: info.dev, ino: info.ino };
      assertPrivateStateDirectory(directory);
    }
    return this.locked(false, archive => {
      assertScope?.();
      assertPrivateStateDirectory(directory);
      if (archive.directory.dev !== directory.dev || archive.directory.ino !== directory.ino) return;
      const entry = ownedLog(archive, recordFile(scope.attemptId));
      if (!entry || (now ?? Date.now()) - entry.startedAt >= CONVERSATION_DIAGNOSTICS_TTL_MS) return;
      const { data, text } = readOwnedRecord(entry);
      const { stages } = data;
      if (stages.workspaceId !== scope.workspaceId || stages.resourceGeneration !== scope.resourceGeneration
        || stages.agentId !== scope.agentId || stages.sessionId !== scope.sessionId || data.channelId !== scope.channelId
        || stages.runId !== scope.runId || stages.attemptId !== scope.attemptId) return;
      archive.assertCurrent();
      assertScope?.();
      if ((now ?? Date.now()) - entry.startedAt >= CONVERSATION_DIAGNOSTICS_TTL_MS
        || !unchanged(entry.info, fileAt(entry.path))) return;
      return { record: data, receipt: { fileName: entry.name, path: entry.path, bytes: Number(entry.info.size), sha256: digest(text) } };
    });
  }

  save(report: RuntimeStageReport, { channelId = null, timing, endedAt, assertScope, now = Date.now() }: {
    channelId?: string | null; timing?: MessageTimingReport; endedAt?: string; assertScope?: () => void; now?: number;
  } = {}): boolean {
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid conversation diagnostic write time");
    const data = projectRecord(report, channelId, timing, endedAt), payload = JSON.stringify(data);
    const bytes = OWNER_BYTES + Buffer.byteLength(payload) + END.length;
    if (bytes > MAX_RECORD_BYTES || bytes + LOCK_BYTES > this.maxBytes) return false;
    const startedAt = data.stages.provenance!.startedAt;
    const name = recordFile(data.stages.attemptId);
    return this.locked(true, archive => {
      assertScope?.();
      const { retained, blocked } = this.inventory(archive, now);
      if (blocked || now - Date.parse(startedAt) >= CONVERSATION_DIAGNOSTICS_TTL_MS) return false;
      const path = join(archive.directory.path, name);
      const previous = retained.find(row => row.name === name);
      const prior = previous ? readOwnedRecord(previous) : undefined;
      if (prior) {
        if (prior.text.slice(OWNER_BYTES, -END.length) === payload) return true;
        if (prior.data.stages.state !== "running" || !sameAttempt(prior.data.stages, data.stages) || prior.data.channelId !== data.channelId
          || prior.data.stages.provenance!.coreInstanceId !== data.stages.provenance!.coreInstanceId
          || prior.data.stages.provenance!.startedAt !== startedAt) return false;
      } else if (fileAt(path)) return false;

      // Reserve the staging bytes before publication. A replacement keeps the previous inode until the new one commits.
      let occupied = retained.reduce((sum, row) => sum + Number(row.info.size), LOCK_BYTES + (this.lease ? 64 : 0));
      let records = retained.length + (previous ? 0 : 1);
      const evictions: { row: OwnedLog; text: string }[] = [];
      for (const row of retained) {
        if (occupied + bytes <= this.maxBytes && records <= MAX_RECORDS) break;
        if (row === previous || row.running) continue;
        try {
          evictions.push({ row, text: readOwnedRecord(row).text });
          occupied -= Number(row.info.size);
          records--;
        }
        catch { /* Continue only with candidates that still pass their identity and content checks. */ }
      }
      if (occupied + bytes > this.maxBytes || records > MAX_RECORDS) return false;
      for (const { row, text } of evictions) removeOwnedRecord(archive, row, text);

      const stamp = [data.stages.attemptId, startedAt, data.stages.state === "running" ? "r" : "s", digest(payload)].join("|");
      writePrivateStateFileSync({ directory: archive.directory, path }, (opened, stagedPath) => {
        const identity = lstatSync(stagedPath, { bigint: true });
        if (identity.ino <= 0n || identity.birthtimeNs <= 0n || !("birthtimeNs" in opened) || !sameFileObservation(identity, opened, true))
          throw new Error("Unverifiable conversation diagnostic staging inode");
        return OWNER_PREFIX + stamp + "|" + seal(archive, stagedPath, identity, stamp) + OWNER_SUFFIX + payload + END;
      }, { ...(prior ? { expectedText: prior.text } : { expectedMissing: true }), assertCurrent: () => {
        archive.assertCurrent();
        assertScope?.();
        const current = fileAt(path);
        if (current && (!previous || !unchanged(previous.info, current))) throw new Error("Conversation diagnostic target changed");
      } });
      return true;
    }) ?? false;
  }
}

/** Windows keeps its native ACL lease alive around the same synchronous record transaction. */
export class WindowsConversationDiagnostics {
  private readonly withLease: ReturnType<typeof bindWindowsDiagnosticsLease>;
  private tail = Promise.resolve();
  private pending = 0;

  constructor(private readonly home: string) { this.withLease = bindWindowsDiagnosticsLease(home); }

  run<T>(create: boolean, operation: (archive: WorkspaceConversationDiagnostics) => T): Promise<T | undefined> {
    if (this.pending >= 32) return Promise.resolve(undefined);
    this.pending++;
    const run = this.tail.then(() => this.withLease(create, () => {
      const lease = { [windowsLease]: true };
      try { return operation(new WorkspaceConversationDiagnostics(this.home, CONVERSATION_DIAGNOSTICS_MAX_BYTES, lease)); }
      finally { lease[windowsLease] = false; }
    }));
    this.tail = run.then(() => { this.pending--; }, () => { this.pending--; });
    return run;
  }

  drain(): Promise<void> { return this.tail; }
}
