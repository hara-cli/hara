import { decodeUtf8Strict } from "../fs-read.js";
import { matchesGlob } from "../fs-glob.js";
import { lexicalSensitiveFileReason } from "../security/sensitive-files.js";
import { managedWorkspaceStateFile, workspaceFileTarget } from "./file-target.js";
import { assertFolderModelText, isFolderCredentialFile } from "./folder-model-safety.js";
import { exact, plain, text } from "./local-state.js";
import type { WorkspaceProjectIdentity } from "./run-binding.js";
import { withWorkspaceSearchScanner, workspaceSearchExecutable, WORKSPACE_SEARCH_FILE_BYTES } from "./workspace-search-scanner.js";

export const WORKSPACE_SEARCH_TOOL = "workspace_search";
const MAX_DEPTH = 12, MAX_DIRS = 64, MAX_ENTRIES = 2048, MAX_FILES = 128, MAX_ROWS = 40, MAX_RESPONSE_BYTES = 16 * 1024;
const LIST_PAGE = 16, LIST_BYTES = 2 + LIST_PAGE * (2 + 2 * 255) + 3;
const UNSAFE_NAME = /[\p{C}:\\]/u;
const PRIVATE_DIRECTORIES = new Set(["workspace-data", "conversation-diagnostics"]);

type SearchLimit = "depth" | "directories" | "entries" | "files" | "file_bytes" | "read_bytes" | "matches" | "response_bytes";
type EmptyStatus = "invalid_input" | "unavailable" | "timeout" | "cancelled" | "busy";
export type SearchRequest = { mode: "files"; glob: string; under?: string } | { mode: "text"; query: string; glob?: string; under?: string };
type Row = { path: string; line?: number; snippet?: string };
export type SearchResult = { status: "complete"; results: Row[] }
  | { status: "limited"; limit: SearchLimit; results: Row[] }
  | { status: EmptyStatus; results: [] };

export const emptySearch = (status: EmptyStatus): SearchResult => ({ status, results: [] });
type SearchAuthority = {
  project: WorkspaceProjectIdentity;
  managedRoot: boolean;
  sharedLegacyRoot: boolean;
  apiKey?: string;
  assertCurrent(): void;
};

function usablePath(path: string): boolean {
  if (Buffer.byteLength(path) > 512 || UNSAFE_NAME.test(path)) return false;
  return path.split("/").every(part => {
    const normalized = part.normalize("NFKC");
    return part && normalized !== "." && normalized !== ".." && !normalized.includes("/") && !UNSAFE_NAME.test(normalized);
  });
}

export function parseWorkspaceSearch(input: unknown): SearchRequest | null {
  if (!plain(input) || (input.mode !== "files" && input.mode !== "text")) return null;
  const fields = input.mode === "files" ? ["mode", "glob"] : ["mode", "query", ...(Object.hasOwn(input, "glob") ? ["glob"] : [])];
  if (!exact(input, [...fields, ...(Object.hasOwn(input, "under") ? ["under"] : [])])) return null;
  if (Object.hasOwn(input, "under") && (!text(input.under, 512) || !usablePath(input.under))) return null;
  if (Object.hasOwn(input, "glob") && (!text(input.glob, 256) || Buffer.byteLength(input.glob) > 256 || !usablePath(input.glob))) return null;
  if (input.mode === "text" && (typeof input.query !== "string" || !input.query.trim() || Buffer.byteLength(input.query) > 256
    || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(input.query))) return null;
  const selectors = { ...(typeof input.glob === "string" ? { glob: input.glob } : {}),
    ...(typeof input.under === "string" ? { under: input.under } : {}) };
  return input.mode === "files" ? { ...selectors, mode: "files", glob: input.glob as string }
    : { ...selectors, mode: "text", query: input.query as string };
}

function safeTarget(authority: SearchAuthority, relative: string) {
  if (!usablePath(relative)) return false;
  try {
    const { path } = workspaceFileTarget(authority.project.root, relative);
    const normalized = relative.normalize("NFKC").toLowerCase();
    const normalizedPath = workspaceFileTarget(authority.project.root, normalized).path;
    const segments = normalized.split("/");
    if (segments.some(part => PRIVATE_DIRECTORIES.has(part)) || (authority.sharedLegacyRoot && segments[0] === "colleagues")
      || isFolderCredentialFile(normalized)) return false;
    if ([path, normalizedPath].some(candidate => lexicalSensitiveFileReason(candidate) && !managedWorkspaceStateFile(candidate, authority.managedRoot))) return false;
    assertFolderModelText(relative, authority.apiKey);
    return true;
  } catch { return false; }
}

function hexBytes(value: string, prefix: string, limit: number) {
  const payload = value.slice(1);
  if (value[0] !== prefix || payload.length > limit * 2 || payload.length % 2 || !/^[0-9a-f]*$/.test(payload))
    throw new Error("Invalid Workspace search scanner response");
  return Buffer.from(payload, "hex");
}

function snippet(line: string, match: number): string {
  // Start near the first match. Code points preserve the UTF-8 boundary for both ends.
  let start = Math.max(0, match - 32), bytes = 0, result = "";
  if (/[\uDC00-\uDFFF]/u.test(line.charAt(start))) start++;
  for (const char of line.slice(start)) {
    const size = Buffer.byteLength(char);
    if (bytes + size > 256) break;
    bytes += size;
    result += char;
  }
  return result;
}

async function scanTree(request: SearchRequest, authority: SearchAuthority, check: () => void,
  command: (value: string, limit?: number) => Promise<string>): Promise<SearchResult> {
  const rows: Row[] = [];
  let limit: SearchLimit | undefined;
  let stopped = false, dirs = 1, entries = 0, files = 0;
  const limited = (reason: SearchLimit) => { limit ??= reason; };
  const stop = (reason: SearchLimit) => { limited(reason); stopped = true; };
  const enter = async (depth: number, name: string) => {
    const value = await command(`D ${depth} ${Buffer.from(name).toString("hex")}`);
    if (value === "skip") return false;
    if (value !== "ok") throw new Error("Invalid Workspace search directory response");
    dirs++;
    return true;
  };
  const enterParts = request.under?.split("/") ?? [];
  if (enterParts.length > MAX_DEPTH) return { status: "limited", limit: "depth", results: [] };
  for (let depth = 0; depth < enterParts.length; depth++) {
    if (!await enter(depth, enterParts[depth]!)) return emptySearch("unavailable");
  }

  function add(row: Row) {
    if (rows.length === MAX_ROWS) { stop("matches"); return; }
    // Reserve the longest status/limit and the full serialized row, including JSON escaping.
    if (Buffer.byteLength(JSON.stringify({ status: "limited", limit: "response_bytes", results: [...rows, row] })) > MAX_RESPONSE_BYTES) {
      stop("response_bytes"); return;
    }
    rows.push(row);
  }

  async function readFile(path: string, depth: number, nameHex: string) {
    const inSearchRoot = request.under ? path.slice(request.under.length + 1) : path;
    if (request.glob && !matchesGlob(request.glob, inSearchRoot)) return;
    if (files === MAX_FILES) { stop("files"); return; }
    files++;
    const reply = await command(`R ${depth} ${nameHex}`, 2 * WORKSPACE_SEARCH_FILE_BYTES + 2);
    if (reply === "large") { limited("file_bytes"); return; }
    if (reply === "budget") { stop("read_bytes"); return; }
    if (reply === "skip") return;
    const bytes = hexBytes(reply, "F", WORKSPACE_SEARCH_FILE_BYTES);
    let content: string;
    try {
      content = decodeUtf8Strict(bytes, "workspace search");
      // Both modes reject an unreadable file. A name match also cannot disclose a secret-bearing file.
      assertFolderModelText(content, authority.apiKey);
    } catch { return; }
    if (request.mode === "files") { add({ path }); return; }
    let matches = 0, line = 0;
    for (const value of content.split(/\r\n|\n|\r/u)) {
      if (stopped) break;
      line++;
      const at = value.indexOf(request.query);
      if (at < 0) continue;
      if (matches === 3) { limited("matches"); break; }
      add({ path, line, snippet: snippet(value, at) });
      matches++;
    }
  }

  async function walk(prefix: string, depth: number): Promise<void> {
    while (!stopped) {
      check();
      const count = Math.min(MAX_ENTRIES - entries, LIST_PAGE);
      if (!count) { stop("entries"); return; }
      const [label, ...page] = (await command(`L ${depth} ${count}`, LIST_BYTES)).split(" ");
      const done = page.at(-1) === "-";
      if (done) page.pop();
      if (label !== "L" || page.length > count || (!done && page.length !== count)) throw new Error("Invalid Workspace search listing");
      entries += page.length;
      for (const entry of page) {
        if (stopped) return;
        check();
        const type = entry[0];
        if (type !== "d" && type !== "f") continue;
        const bytes = hexBytes(entry, type, 255);
        let name: string;
        try { name = decodeUtf8Strict(bytes, "workspace search name"); } catch { continue; }
        if (name.includes("/") || !name) continue;
        const path = prefix ? `${prefix}/${name}` : name;
        if (!safeTarget(authority, path)) continue;
        if (type === "f") { await readFile(path, depth, bytes.toString("hex")); continue; }
        if (depth === MAX_DEPTH) { limited("depth"); continue; }
        if (dirs === MAX_DIRS) { limited("directories"); continue; }
        if (await enter(depth, name)) {
          await walk(path, depth + 1);
          if (stopped) return; // Closing stdin releases all remaining handles.
          if (await command(`U ${depth + 1}`) !== "ok") throw new Error("Invalid Workspace search return");
        }
      }
      if (done) break;
    }
  }
  await walk(request.under ?? "", enterParts.length);
  check();
  return limit ? { status: "limited", limit, results: rows } : { status: "complete", results: rows };
}

export class WorkspaceSearchPool {
  private active = 0;
  constructor(private readonly executable: ReturnType<typeof workspaceSearchExecutable>) {}
  get available() { return Boolean(this.executable); }

  async search(request: SearchRequest, authority: SearchAuthority, signal: AbortSignal): Promise<SearchResult> {
    if (!this.executable) return emptySearch("unavailable");
    if (signal.aborted) return emptySearch("cancelled");
    const { under } = request;
    if (under && !under.split("/").every((_, index, parts) => safeTarget(authority, parts.slice(0, index + 1).join("/"))))
      return emptySearch("invalid_input");
    if (this.active >= 2) return emptySearch("busy");
    this.active++;
    const deadline = performance.now() + 2000;
    const timeout = new AbortController(), attempt = AbortSignal.any([signal, timeout.signal]);
    const timer = setTimeout(() => timeout.abort(), 2000);
    const check = () => {
      if (performance.now() >= deadline) timeout.abort();
      attempt.throwIfAborted();
      authority.assertCurrent();
    };
    let onAbort: () => void = () => {};
    const aborted = new Promise<SearchResult>(resolve => {
      onAbort = () => resolve(emptySearch(signal.aborted ? "cancelled" : "timeout"));
      attempt.addEventListener("abort", onAbort, { once: true });
    });
    const scan = withWorkspaceSearchScanner(this.executable, authority.project, attempt, check, reader => scanTree(request, authority, check, reader))
      .then(result => { check(); return result; })
      .catch(() => emptySearch(signal.aborted ? "cancelled" : timeout.signal.aborted ? "timeout" : "unavailable"))
      .finally(() => { this.active--; }); // A timed-out, unconfirmed process still owns a slot until close.
    try {
      if (attempt.aborted) onAbort();
      return await Promise.race([scan, aborted]);
    } finally {
      clearTimeout(timer);
      attempt.removeEventListener("abort", onAbort);
    }
  }
}
