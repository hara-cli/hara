import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { relative, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { lcsDiff } from "../diff.js";
import { readVerifiedRegularFileSnapshotSync, type RegularFileSnapshot } from "../fs-read.js";
import { lexicalSensitiveFileReason } from "../security/sensitive-files.js";
import { workspaceFileLinkPathComponents } from "./file-link-source.js";
import { assertFolderModelText, containsFolderCredentialValue, isFolderCredentialFile } from "./folder-model-safety.js";
import { exact, plain, UUID } from "./local-state.js";
import { workspaceProjectIdentityCurrent, type WorkspaceProjectIdentity } from "./run-binding.js";
import { MAX_RUNTIME_STAGE_EVENTS, type RuntimeStageRecorder } from "./runtime-stage-events.js";
import { CodexWorkCommandObserver, presentWorkCommand, WORKSPACE_CHAT_WORK_HIDDEN, workCommandRequest,
  type SavedWorkCommand, type SavedWorkCommands } from "./chat-work-commands.js";
import {
  WORKSPACE_CHAT_WORK_WEB_SEARCH_CAPABILITY,
  WORKSPACE_LIVE_WEB_SEARCH_CAPABILITY,
  WorkWebSearchCollector,
  extractVerifiedWebCitationMarkers,
  isWorkWebCitationMarkerList,
  isWorkWebSearchList,
  type WorkWebCitationMarker,
  type WorkWebSearchStep,
  type WorkWebSource,
} from "./chat-work-web-search.js";

import {
  WORKSPACE_CHAT_WORK_SUBTASKS_CAPABILITY,
  WORKSPACE_LIVE_SUBTASKS_CAPABILITY,
  isWorkSubtaskList,
  type WorkSubtaskItem,
  type WorkSubtaskResultCode,
  type WorkSubtaskStatus,
} from "./chat-work-subtasks.js";

export const WORKSPACE_CHAT_WORK_CAPABILITY = "workspace.chat-work.v1";
export const WORKSPACE_CHAT_WORK_COMMANDS_CAPABILITY = "workspace.chat-work.commands.v1";
export { WORKSPACE_CHAT_WORK_HIDDEN, WORKSPACE_CHAT_WORK_WEB_SEARCH_CAPABILITY, WORKSPACE_LIVE_WEB_SEARCH_CAPABILITY, WORKSPACE_CHAT_WORK_SUBTASKS_CAPABILITY, WORKSPACE_LIVE_SUBTASKS_CAPABILITY };
export type { WorkWebCitationMarker, WorkWebSearchStep, WorkWebSource, WorkSubtaskItem, WorkSubtaskResultCode, WorkSubtaskStatus };
export const MAX_WORK_CARD_BYTES = 512 * 1024;
const MAX_CHANGE_BYTES = 256 * 1024;
const MAX_WRITE_SNAPSHOT = 128 * 1024;
const MAX_OBSERVED_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 50;
const MAX_HUNK_LINES = 400;
const MAX_COMPARISONS = 1_000_000;
const HEX = /^[a-f0-9]{64}$/u;
const CONTROL = /[\p{Cc}\p{Cf}\p{Cs}]/u;

export interface WorkRef { root: string; rel: string }
export interface WorkToolDetail { endSeq: number; ref?: WorkRef; query?: string }
type DiffLine = [" " | "+" | "-", string];
interface WorkHunk { oldStart: number; newStart: number; lines: DiffLine[] }
export interface WorkFileChange extends WorkRef {
  kind: "add" | "modify" | "delete" | "rename";
  from?: string;
  adds: number | null;
  dels: number | null;
  hunks?: WorkHunk[];
  omitted?: "large" | "binary" | "secret" | "outside";
}
export interface WorkChangeSet { files: WorkFileChange[]; moreFiles: number | null; outside?: true; copyable: boolean }
export interface WorkCommandRun {
  startSeq: number; cmd: string; dir: string; end: "exit"; exit: number; show: true; copyable: boolean;
}
export interface ConversationWorkV1 {
  version: 1;
  attemptId: string;
  tools: WorkToolDetail[];
  changeSet?: WorkChangeSet;
  commands?: WorkCommandRun[];
  webSearches?: WorkWebSearchStep[];
  webCitationMarkers?: WorkWebCitationMarker[];
  subtasks?: WorkSubtaskItem[];
  moreSubtasks?: number;
}

export interface WorkFileLinkProof {
  ref: WorkRef;
  grantRevision: number;
  leafDevice: string;
  leafInode: string;
  modifiedNs: string;
  changedNs: string;
}
export interface SavedWorkToolDetail extends Omit<WorkToolDetail, "ref"> { file?: WorkFileLinkProof }
export interface CapturedWork {
  tools: SavedWorkToolDetail[];
  changeSet?: WorkChangeSet;
  commandWork?: SavedWorkCommands;
  webSearches?: WorkWebSearchStep[];
  webCitationMarkers?: WorkWebCitationMarker[];
}

export const workSeq = (value: unknown): value is number => workInt(value, 1_000_000) && value > 0;
const workInt = (value: unknown, upper = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= upper;
export const workUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
export const workDigest = (value: unknown): value is string => typeof value === "string" && HEX.test(value);
function fields(value: Record<string, unknown>, required: string[], optional: string[]): boolean {
  return exact(value, required.concat(optional.filter(key => Object.hasOwn(value, key))));
}
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const codePoints = (value: string) => Array.from(value);
const safeString = (value: unknown, limit: number): value is string =>
  typeof value === "string" && (value === WORKSPACE_CHAT_WORK_HIDDEN || !CONTROL.test(value) && codePoints(value).length <= limit);

export function workRelativePath(value: unknown): value is string {
  return typeof value === "string" && !CONTROL.test(value) && Buffer.byteLength(value) <= 512 && !value.startsWith("/")
    && !!workspaceFileLinkPathComponents(value) && !isFolderCredentialFile(value) && !lexicalSensitiveFileReason(value);
}
function workRef(value: unknown): value is WorkRef {
  return plain(value) && exact(value, ["root", "rel"]) && (workUuid(value.root) || workDigest(value.root)) && workRelativePath(value.rel);
}
export function isWorkFileLinkProof(value: unknown): value is WorkFileLinkProof {
  return plain(value) && exact(value, ["ref", "grantRevision", "leafDevice", "leafInode", "modifiedNs", "changedNs"])
    && workRef(value.ref) && workUuid(value.ref.root) && workInt(value.grantRevision) && value.grantRevision > 0
    && [value.leafDevice, value.leafInode].every(value => typeof value === "string" && /^(?:0|[1-9][0-9]{0,19})$/u.test(value))
    && [value.modifiedNs, value.changedNs].every(value => typeof value === "string" && /^-?(?:0|[1-9][0-9]{0,19})$/u.test(value));
}
function hunk(value: unknown): value is WorkHunk {
  return plain(value) && exact(value, ["oldStart", "newStart", "lines"])
    && workInt(value.oldStart) && workInt(value.newStart) && Array.isArray(value.lines) && value.lines.length <= MAX_HUNK_LINES
    && value.lines.length > 0 && value.lines.every(row => Array.isArray(row) && row.length === 2 && [" ", "+", "-"].includes(row[0])
      && typeof row[1] === "string" && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(row[1].replaceAll("\t", "")));
}
export function isWorkChangeSet(value: unknown): value is WorkChangeSet {
  if (!plain(value) || !fields(value, ["files", "moreFiles", "copyable"], ["outside"])
    || !Array.isArray(value.files) || value.files.length > MAX_FILES || value.moreFiles !== null && !workInt(value.moreFiles)
    || value.outside !== undefined && value.outside !== true || typeof value.copyable !== "boolean") return false;
  for (const file of value.files) {
    if (!plain(file) || !fields(file, ["root", "rel", "kind", "adds", "dels"], ["from", "hunks", "omitted"])
      || !workRef({ root: file.root, rel: file.rel }) || !["add", "modify", "delete", "rename"].includes(file.kind as string)
      || (file.kind === "rename" ? !workRelativePath(file.from) : Object.hasOwn(file, "from"))
      || file.adds !== null && !workInt(file.adds) || file.dels !== null && !workInt(file.dels)
      || file.omitted !== undefined && !["large", "binary", "secret", "outside"].includes(file.omitted as string)) return false;
    if (file.hunks !== undefined && (file.omitted !== undefined || file.kind === "delete" || !Array.isArray(file.hunks)
      || !file.hunks.length || file.hunks.length > MAX_HUNK_LINES || !file.hunks.every(hunk)
      || file.hunks.reduce((count, entry) => count + entry.lines.length, 0) > MAX_HUNK_LINES)) return false;
    if (value.copyable && (!file.hunks || file.adds === null || file.dels === null)) return false;
  }
  return (!value.copyable || value.files.length > 0 && value.moreFiles === 0 && !value.outside) && bytes(value) <= MAX_CHANGE_BYTES;
}
function command(value: unknown): value is WorkCommandRun {
  return plain(value) && exact(value, ["startSeq", "cmd", "dir", "end", "exit", "show", "copyable"])
    && workSeq(value.startSeq) && safeString(value.cmd, 200) && !!value.cmd && value.show === true && typeof value.copyable === "boolean"
    && (!value.copyable || value.cmd !== WORKSPACE_CHAT_WORK_HIDDEN && !value.cmd.includes("…"))
    && (value.dir === "." || workRelativePath(value.dir)) && value.end === "exit" && workInt(value.exit, 0x7fff_ffff);
}
export function isConversationWorkV1(value: unknown): value is ConversationWorkV1 {
  if (!plain(value) || !fields(value, ["version", "attemptId", "tools"], ["changeSet", "commands", "webSearches", "webCitationMarkers", "subtasks", "moreSubtasks"]) || value.version !== 1
    || !workUuid(value.attemptId) || !Array.isArray(value.tools) || value.tools.length > MAX_RUNTIME_STAGE_EVENTS
    || (value.changeSet !== undefined && !isWorkChangeSet(value.changeSet))) return false;
  let previous = 0;
  for (const tool of value.tools) {
    if (!plain(tool) || !fields(tool, ["endSeq"], ["ref", "query"]) || !workSeq(tool.endSeq) || tool.endSeq <= previous
      || tool.ref === undefined && tool.query === undefined || tool.ref !== undefined && !workRef(tool.ref)
      || tool.query !== undefined && (!safeString(tool.query, 80) || !tool.query)) return false;
    previous = tool.endSeq;
  }
  if (Object.hasOwn(value, "commands") && (!Array.isArray(value.commands) || !value.commands.length || value.commands.length > 3
    || !value.commands.every(command) || value.commands.some((row, i, all) => i > 0 && all[i - 1]!.startSeq >= row.startSeq))) return false;
  if (Object.hasOwn(value, "webSearches") && !isWorkWebSearchList(value.webSearches)) return false;
  if (Object.hasOwn(value, "webCitationMarkers") && !isWorkWebCitationMarkerList(value.webCitationMarkers, value.webSearches as WorkWebSearchStep[] | undefined)) return false;
  if (Object.hasOwn(value, "moreSubtasks") && !Object.hasOwn(value, "subtasks")) return false;
  if (Object.hasOwn(value, "subtasks") && !isWorkSubtaskList(value.subtasks, value.moreSubtasks, "persisted")) return false;
  return bytes(value) <= MAX_WORK_CARD_BYTES;
}

function cleanWorkText(value: string): string | undefined {
  const stripped = stripVTControlCharacters(value);
  // An incomplete escape may carry a URL/control payload. Reject the entire field in that case.
  if (/[\x1b\x90\x9b\x9d]/u.test(stripped)) return;
  return stripped.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, char => char === "\n" || char === "\t" ? char : "");
}
function credentials(value: string, apiKey?: string): boolean {
  try { assertFolderModelText(value, apiKey); return false; } catch { return true; }
}
// Memory search has no file root. Its displayed query must not be a path or a locator.
function workQuery(raw: string, apiKey?: string): string | undefined {
  const clean = cleanWorkText(raw);
  if (!clean) return;
  const scopeText = clean.normalize("NFKC");
  if (/[\\/\u2044\u2215\u29f8]|%[\da-f]{2}|(^|\s)~|(?:\b[a-z]:[\s\w])/iu.test(scopeText)) return;
  const line = clean.replace(/\s+/gu, " ").trim();
  if (credentials(line, apiKey) || credentials(clean, apiKey) || credentials(scopeText, apiKey)) return WORKSPACE_CHAT_WORK_HIDDEN;
  return codePoints(line).slice(0, 80).join("") || undefined;
}

const absoluteLocator = /(?:^|[\s"'`=:([{,;])(?:\/(?![\s/*])[^\s]+|(?:~|\.\.)[\\/]|[a-z]:[\\/]|\\\\[^\s]+)|\bfile\s*:\s*\//imu;
function restrictedContent(value: string): boolean {
  const normalized = value.normalize("NFKC").replace(/[\u2044\u2215\u29f8]/gu, "/");
  return absoluteLocator.test(normalized)
    || absoluteLocator.test(normalized
      .replace(/%([\da-f]{2})|\\(?:u([\da-f]{4})|x([\da-f]{2}))/giu,
        (_whole, uri: string, unicode: string, byte: string) => String.fromCharCode(parseInt(uri ?? unicode ?? byte, 16)))
      .replaceAll("\\/", "/"));
}
export function workProjectKey(project: WorkspaceProjectIdentity): string {
  return createHash("sha256").update(JSON.stringify([project.root, project.volumeId ?? String(project.dev), String(project.ino)])).digest("hex");
}
type Write = { ref: WorkRef; path: string; before: RegularFileSnapshot | null; after: RegularFileSnapshot };
interface Capture {
  owner: WorkspaceChatWorkCollector;
  tool: string;
  startSeq?: number;
  file?: WorkFileLinkProof;
  query?: string;
}
const captures = new AsyncLocalStorage<Capture>();

function diffFile(write: Write, apiKey?: string): { file: WorkFileChange; exactText: boolean } | undefined {
  if (write.before?.text === write.after.text) return;
  const file: WorkFileChange = { ...write.ref, kind: write.before ? "modify" : "add", adds: null, dels: null };
  const before = write.before?.text ?? "", after = write.after.text;
  const cleanBefore = cleanWorkText(before), cleanAfter = cleanWorkText(after);
  if (cleanBefore === undefined || cleanAfter === undefined)
    return { file: { ...file, omitted: "secret" }, exactText: false };
  if (restrictedContent(cleanBefore) || restrictedContent(cleanAfter))
    return { file: { ...file, omitted: "outside" }, exactText: false };
  if ([before, after, cleanBefore, cleanAfter].some(text => credentials(text, apiKey)))
    return { file: { ...file, omitted: "secret" }, exactText: false };
  // Keep original line numbers. CRLF and sanitized controls make the display ineligible for exact copy.
  const oldLines = before ? before.replace(/\r\n/gu, "\n").replace(/\n$/u, "").split("\n") : [];
  const newLines = after ? after.replace(/\r\n/gu, "\n").replace(/\n$/u, "").split("\n") : [];
  if ((oldLines.length + 1) * (newLines.length + 1) > MAX_COMPARISONS)
    return { file: { ...file, omitted: "large" }, exactText: false };
  const ops = lcsDiff(oldLines, newLines);
  file.adds = ops.filter(row => row.t === "+").length;
  file.dels = ops.filter(row => row.t === "-").length;
  if (ops.length > MAX_HUNK_LINES) return { file: { ...file, omitted: "large" }, exactText: false };
  if (file.adds || file.dels) {
    const lines: DiffLine[] = [];
    for (const row of ops) {
      const line = cleanWorkText(row.s);
      if (line === undefined || line.includes("\n") || credentials(line, apiKey))
        return { file: { ...file, omitted: "secret" }, exactText: false };
      lines.push([row.t, line]);
    }
    file.hunks = [{ oldStart: oldLines.length ? 1 : 0, newStart: newLines.length ? 1 : 0, lines }];
  }
  const exactText = !!file.hunks && cleanBefore === before && cleanAfter === after
    && (!before || before.endsWith("\n")) && (!after || after.endsWith("\n"));
  return { file, exactText };
}

function sameSnapshot(left: RegularFileSnapshot, right: RegularFileSnapshot): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode && left.nlink === right.nlink && left.text === right.text;
}

/** Only the admitted tool invocation can report evidence. Raw before/after bytes never leave this
 * attempt's memory and never become a tool result, stage event or provider argument. */
export class WorkspaceChatWorkCollector {
  private readonly details: SavedWorkToolDetail[] = [];
  private readonly writes = new Map<string, Write>();
  private retainedBytes = 0;
  private incompleteWrites = false;
  private closed = false;
  private commandWork?: SavedWorkCommands;
  private readonly webSearchCollector: WorkWebSearchCollector;
  private readonly requestedCommand?: string;
  private readonly commandsEnabled: boolean;

  constructor(private readonly project: WorkspaceProjectIdentity, private readonly apiKey?: string,
    commandIntent?: { readonly message?: string }) {
    this.commandsEnabled = commandIntent !== undefined;
    this.requestedCommand = workCommandRequest(commandIntent?.message);
    this.webSearchCollector = new WorkWebSearchCollector([apiKey]);
  }

  recordWebSearchStart(seq: number, rawQuery: unknown, origin: "host" | "native" = "native"): void {
    if (!this.closed) this.webSearchCollector.recordStart(seq, rawQuery, origin);
  }

  recordWebSearchSources(seq: number, rawSources: ReadonlyArray<{ url?: unknown; title?: unknown }>): void {
    if (!this.closed) this.webSearchCollector.recordSources(seq, rawSources);
  }

  liveWebSearches(): readonly WorkWebSearchStep[] | undefined {
    return this.closed ? undefined : this.webSearchCollector.snapshot();
  }

  codexCommands(stages: RuntimeStageRecorder, secrets: readonly string[]): CodexWorkCommandObserver {
    return new CodexWorkCommandObserver(stages, this.commandsEnabled ? (cwd, command, source) =>
      this.closed ? undefined : presentWorkCommand(this.project, cwd, command, source, this.requestedCommand, [this.apiKey, ...secrets]) : undefined);
  }

  retainCommands(rows: SavedWorkCommand[]): void {
    if (!this.closed && this.commandsEnabled && rows.length && workspaceProjectIdentityCurrent(this.project)) {
      this.commandWork = { root: workProjectKey(this.project), rows };
    }
  }

  span(tool: string, startSeq?: number) {
    const capture: Capture = { owner: this, tool, ...(startSeq ? { startSeq } : {}) };
    return {
      run: <T>(execute: () => Promise<T>) => captures.run(capture, execute),
      end: (seq: number | undefined) => {
        if (this.closed || !seq || this.details.length >= MAX_RUNTIME_STAGE_EVENTS || !capture.file && !capture.query) return;
        this.details.push({ endSeq: seq, ...(capture.file ? { file: capture.file } : {}), ...(capture.query ? { query: capture.query } : {}) });
      },
    };
  }

  query(capture: Capture, value: string): void {
    if (!this.closed && capture.tool === "workspace_memory_search") capture.query = workQuery(value, this.apiKey);
  }

  read(capture: Capture, proof: WorkFileLinkProof): void {
    if (!this.closed && capture.tool === "workspace_read" && isWorkFileLinkProof(proof)
      && !containsFolderCredentialValue(proof.ref.rel, this.apiKey)) capture.file = proof;
  }

  write(path: string, before: RegularFileSnapshot | null, after?: RegularFileSnapshot): void {
    if (this.closed || this.incompleteWrites) return;
    const rel = relative(this.project.root, path).split(sep).join("/");
    if (!workRelativePath(rel) || containsFolderCredentialValue(rel, this.apiKey)) return;
    const protectedPath = lexicalSensitiveFileReason(path);
    if (protectedPath && protectedPath !== "private Hara state") return;
    // This root is the admitted colleague work directory, not the parent private data root.
    const prior = this.writes.get(path);
    if (!after || prior && (!before || !sameSnapshot(prior.after, before))) {
      this.incompleteWrites = true;
      this.writes.clear();
      return;
    }
    const first = prior ? prior.before : before;
    this.retainedBytes += Buffer.byteLength(after.text)
      + (prior ? -Buffer.byteLength(prior.after.text) : Buffer.byteLength(first?.text ?? ""));
    if (this.retainedBytes > MAX_OBSERVED_WRITE_BYTES || !prior && this.writes.size >= MAX_RUNTIME_STAGE_EVENTS) {
      this.incompleteWrites = true;
      this.writes.clear();
      return;
    }
    this.writes.set(path, { path, ref: { root: workProjectKey(this.project), rel }, before: first, after });
  }

  finish(replyText?: string): CapturedWork {
    this.closed = true;
    try {
      const work: CapturedWork = { tools: this.details.splice(0) };
      const positionalReliable = this.webSearchCollector.isPositionalCitationReliable();
      const webSearches = this.webSearchCollector.finish();
      if (webSearches?.length) {
        work.webSearches = webSearches;
        if (replyText) {
          const markers = extractVerifiedWebCitationMarkers(replyText, webSearches, positionalReliable);
          if (markers?.length) work.webCitationMarkers = markers;
        }
      }
      if (!workspaceProjectIdentityCurrent(this.project)) return work;
      if (this.commandWork) work.commandWork = this.commandWork;
      if (this.incompleteWrites || !this.writes.size) return work;
      const writes = [...this.writes.values()];
      try {
        if (!writes.every(write => sameSnapshot(write.after, readVerifiedRegularFileSnapshotSync(write.path, MAX_WRITE_SNAPSHOT,
          { expectedCanonicalPath: write.path, protectSensitive: false }))) || !workspaceProjectIdentityCurrent(this.project)) return work;
      } catch { return work; }
      const changes = writes.flatMap(write => diffFile(write, this.apiKey) ?? []);
      if (!changes.length) return work;
      const files: WorkFileChange[] = [];
      const changeSet: WorkChangeSet = { files, moreFiles: Math.max(0, changes.length - MAX_FILES), copyable: false };
      let exact = changeSet.moreFiles === 0;
      for (const { file, exactText } of changes.slice(0, MAX_FILES)) {
        files.push(file);
        if (bytes(changeSet) > MAX_CHANGE_BYTES) {
          delete file.hunks;
          file.omitted = "large";
          exact = false;
        }
        exact &&= exactText;
      }
      changeSet.copyable = exact;
      if (isWorkChangeSet(changeSet)) work.changeSet = changeSet;
      return work;
    } finally { this.discard(); }
  }

  discard(): void {
    this.closed = true;
    this.writes.clear();
    this.details.length = 0;
    this.retainedBytes = 0;
    this.commandWork = undefined;
    this.webSearchCollector.discard();
  }
}

export function observeWorkWebSearch(query: unknown, sources?: ReadonlyArray<{ url?: unknown; title?: unknown }>): void {
  const current = captures.getStore();
  if (current?.tool !== "web_search" || !current.startSeq) return;
  try {
    current.owner.recordWebSearchStart(current.startSeq, query, "host");
    if (sources?.length) current.owner.recordWebSearchSources(current.startSeq, sources);
  } catch { /* Optional display evidence. */ }
}

export function observeWorkQuery(value: string): void {
  const current = captures.getStore();
  if (current) {
    try { current.owner.query(current, value); } catch { /* The query itself has already settled. */ }
  }
}
export function observeWorkRead(proof: () => WorkFileLinkProof | undefined): void {
  const current = captures.getStore();
  if (current?.tool !== "workspace_read") return;
  try { const value = proof(); if (value) current.owner.read(current, value); } catch { /* Optional evidence. */ }
}
export function observeWorkWrite(path: string, before: RegularFileSnapshot | null, after?: RegularFileSnapshot): void {
  const current = captures.getStore();
  if (current?.tool === "workspace_write") {
    try { current.owner.write(path, before, after); } catch { /* Optional evidence. */ }
  }
}
