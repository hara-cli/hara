import { closeSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Stats } from "node:fs";
import { join, posix, sep } from "node:path";

export const WORKSPACE_FILE_MAX_BYTES = 65_536;
export const WORKSPACE_LIST_MAX_ENTRIES = 200;
export const WORKSPACE_LIST_DEFAULT_ENTRIES = 100;
export const MAX_ATTACHED_PATHS = 8;

export type WorkspaceFileErrorCode =
  | "COMPUTER_FILE_PATH_INVALID"
  | "COMPUTER_FILE_FORBIDDEN"
  | "COMPUTER_FILE_NOT_FOUND"
  | "COMPUTER_FILE_BINARY_UNSUPPORTED"
  | "COMPUTER_ATTACHMENT_INVALID"
  | "COMPUTER_WORKSPACE_CHANGED";

export class WorkspaceFileError extends Error {
  constructor(
    readonly code: WorkspaceFileErrorCode,
    readonly safeMessage: string,
  ) {
    super(code);
    this.name = "WorkspaceFileError";
  }
}

export interface WorkspaceFileEntry {
  readonly relativePath: string;
  readonly kind: "file" | "dir";
  readonly sizeBytes: number;
  readonly modifiedAtMs: number;
}

export interface WorkspaceFileListResult {
  readonly entries: readonly WorkspaceFileEntry[];
}

export interface WorkspaceFileReadResult {
  readonly relativePath: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly sizeBytes: number;
}

const SENSITIVE_EXACT = new Set([".git", ".hg", ".svn", ".env", ".npmrc", ".pypirc", ".netrc"]);

export function isSensitiveWorkspaceSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (SENSITIVE_EXACT.has(lower)) return true;
  if (lower.startsWith(".env.")) return true;
  if (lower.endsWith(".pem") || lower.endsWith(".key") || lower.endsWith(".p12") || lower.endsWith(".pfx") || lower.endsWith(".jwk")) {
    return true;
  }
  if (lower.startsWith("id_rsa") || lower.startsWith("id_ed25519")) return true;
  if (lower.includes("secret") || lower.includes("credential")) return true;
  return false;
}

function parseRelativeSegments(
  rawPath: string,
  allowEmpty: boolean,
  invalidCode: WorkspaceFileErrorCode,
  forbiddenCode: WorkspaceFileErrorCode,
): string[] {
  if (typeof rawPath !== "string" || rawPath.length > 260) {
    throw new WorkspaceFileError(invalidCode, "Workspace path is invalid.");
  }
  if (rawPath.includes("\u0000") || rawPath.includes("\\")) {
    throw new WorkspaceFileError(invalidCode, "Workspace path contains disallowed characters.");
  }
  const trimmed = rawPath.trim();
  if (trimmed === "" || trimmed === ".") {
    if (allowEmpty) return [];
    throw new WorkspaceFileError(invalidCode, "Workspace file path is required.");
  }
  if (trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
    throw new WorkspaceFileError(invalidCode, "Absolute workspace paths are not allowed.");
  }
  const segments = trimmed.split("/");
  const clean: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new WorkspaceFileError(invalidCode, "Workspace path traversal is not allowed.");
    }
    if (/[\u0000-\u001f\u007f]/u.test(segment)) {
      throw new WorkspaceFileError(invalidCode, "Workspace path contains control characters.");
    }
    if (isSensitiveWorkspaceSegment(segment)) {
      throw new WorkspaceFileError(forbiddenCode, "Access to sensitive workspace files is not allowed.");
    }
    clean.push(segment);
  }
  return clean;
}

function resolveCanonicalSafePath(
  workspaceRoot: string,
  rawPath: string,
  options: {
    allowEmpty: boolean;
    invalidCode: WorkspaceFileErrorCode;
    forbiddenCode: WorkspaceFileErrorCode;
    notFoundCode: WorkspaceFileErrorCode;
  },
): { relativePath: string; absolutePath: string; stat: Stats } {
  const segments = parseRelativeSegments(rawPath, options.allowEmpty, options.invalidCode, options.forbiddenCode);
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync.native(workspaceRoot);
  } catch {
    throw new WorkspaceFileError("COMPUTER_WORKSPACE_CHANGED", "Local workspace root is unavailable.");
  }

  let current = canonicalRoot;
  let currentStat: Stats;
  try {
    currentStat = lstatSync(current);
  } catch {
    throw new WorkspaceFileError("COMPUTER_WORKSPACE_CHANGED", "Local workspace root is unavailable.");
  }
  if (currentStat.isSymbolicLink() || !currentStat.isDirectory()) {
    throw new WorkspaceFileError("COMPUTER_WORKSPACE_CHANGED", "Local workspace root is not a directory.");
  }

  for (const segment of segments) {
    current = join(current, segment);
    try {
      currentStat = lstatSync(current);
    } catch {
      throw new WorkspaceFileError(options.notFoundCode, "Requested workspace path does not exist.");
    }
    if (currentStat.isSymbolicLink()) {
      throw new WorkspaceFileError(options.forbiddenCode, "Symbolic links inside the workspace are not accessible.");
    }
  }

  let canonicalTarget: string;
  try {
    canonicalTarget = realpathSync.native(current);
  } catch {
    throw new WorkspaceFileError(options.notFoundCode, "Requested workspace path could not be resolved.");
  }
  if (canonicalTarget !== canonicalRoot && !canonicalTarget.startsWith(canonicalRoot + sep)) {
    throw new WorkspaceFileError(options.forbiddenCode, "Requested path escapes the selected workspace.");
  }

  return {
    relativePath: segments.length > 0 ? posix.join(...segments) : "",
    absolutePath: canonicalTarget,
    stat: currentStat,
  };
}

export function listWorkspaceFiles(
  workspaceRoot: string,
  relativeDir: string | undefined,
  maxEntries: number | undefined,
  assertCurrent: () => void,
): WorkspaceFileListResult {
  try { assertCurrent(); } catch { throw new WorkspaceFileError("COMPUTER_WORKSPACE_CHANGED", "Local workspace identity changed."); }
  const resolved = resolveCanonicalSafePath(workspaceRoot, relativeDir ?? "", {
    allowEmpty: true,
    invalidCode: "COMPUTER_FILE_PATH_INVALID",
    forbiddenCode: "COMPUTER_FILE_FORBIDDEN",
    notFoundCode: "COMPUTER_FILE_NOT_FOUND",
  });
  if (!resolved.stat.isDirectory()) {
    throw new WorkspaceFileError("COMPUTER_FILE_PATH_INVALID", "Requested path is not a directory.");
  }
  const limit = maxEntries ?? WORKSPACE_LIST_DEFAULT_ENTRIES;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > WORKSPACE_LIST_MAX_ENTRIES) {
    throw new WorkspaceFileError("COMPUTER_FILE_PATH_INVALID", "Workspace entry limit is invalid.");
  }

  const rawEntries = readdirSync(resolved.absolutePath, { withFileTypes: true });
  const visible: WorkspaceFileEntry[] = [];
  for (const entry of rawEntries) {
    if (entry.isSymbolicLink()) continue;
    if (isSensitiveWorkspaceSegment(entry.name)) continue;
    if (/[\u0000-\u001f\u007f]/u.test(entry.name) || entry.name.length > 160) continue;
    const entryPath = resolved.relativePath ? posix.join(resolved.relativePath, entry.name) : entry.name;
    if (entryPath.length > 260) continue;
    const kind = entry.isDirectory() ? "dir" : entry.isFile() ? "file" : null;
    if (!kind) continue;
    try {
      // Recheck the entry's real type without following a link. The DTO
      // carries metadata only; no new file content is opened for listing.
      const st = lstatSync(join(resolved.absolutePath, entry.name));
      if (st.isSymbolicLink() || (kind === "dir" ? !st.isDirectory() : !st.isFile())) continue;
      const sizeBytes = kind === "dir" ? 0 : st.size;
      const modifiedAtMs = Math.trunc(st.mtimeMs);
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0
        || !Number.isSafeInteger(modifiedAtMs) || modifiedAtMs < 0) continue;
      visible.push({ relativePath: entryPath, kind, sizeBytes, modifiedAtMs });
    } catch { continue; }
  }

  visible.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return posix.basename(a.relativePath).localeCompare(posix.basename(b.relativePath));
  });

  try { assertCurrent(); } catch { throw new WorkspaceFileError("COMPUTER_WORKSPACE_CHANGED", "Local workspace identity changed."); }
  return { entries: visible.slice(0, limit) };
}

export function readWorkspaceFile(
  workspaceRoot: string,
  rawRelativePath: string,
  maxBytes: number | undefined,
  assertCurrent: () => void,
): WorkspaceFileReadResult {
  try { assertCurrent(); } catch { throw new WorkspaceFileError("COMPUTER_WORKSPACE_CHANGED", "Local workspace identity changed."); }
  const resolved = resolveCanonicalSafePath(workspaceRoot, rawRelativePath, {
    allowEmpty: false,
    invalidCode: "COMPUTER_FILE_PATH_INVALID",
    forbiddenCode: "COMPUTER_FILE_FORBIDDEN",
    notFoundCode: "COMPUTER_FILE_NOT_FOUND",
  });
  if (!resolved.stat.isFile()) {
    throw new WorkspaceFileError("COMPUTER_FILE_PATH_INVALID", "Requested path is not a regular file.");
  }

  const limit = Math.min(WORKSPACE_FILE_MAX_BYTES, Math.max(1, Math.floor(maxBytes ?? WORKSPACE_FILE_MAX_BYTES)));
  const buffer = Buffer.allocUnsafe(limit + 1);
  let bytesRead = 0;
  const fd = openSync(resolved.absolutePath, "r");
  try {
    bytesRead = readSync(fd, buffer, 0, limit + 1, 0);
  } finally {
    closeSync(fd);
  }

  const truncated = bytesRead > limit || resolved.stat.size > limit;
  const slice = buffer.subarray(0, Math.min(bytesRead, limit));
  if (slice.includes(0)) {
    throw new WorkspaceFileError("COMPUTER_FILE_BINARY_UNSUPPORTED", "Binary files cannot be read.");
  }

  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(slice);
  } catch {
    throw new WorkspaceFileError("COMPUTER_FILE_BINARY_UNSUPPORTED", "Non-UTF-8 or binary files cannot be read.");
  }

  try { assertCurrent(); } catch { throw new WorkspaceFileError("COMPUTER_WORKSPACE_CHANGED", "Local workspace identity changed."); }
  return {
    relativePath: resolved.relativePath,
    content,
    truncated,
    sizeBytes: resolved.stat.size,
  };
}

export function validateAttachedPaths(
  workspaceRoot: string,
  attachedPaths: readonly string[],
  assertCurrent: () => void,
): readonly string[] {
  if (attachedPaths.length > MAX_ATTACHED_PATHS) {
    throw new WorkspaceFileError("COMPUTER_ATTACHMENT_INVALID", "Too many attached workspace paths.");
  }
  try { assertCurrent(); } catch { throw new WorkspaceFileError("COMPUTER_WORKSPACE_CHANGED", "Local workspace identity changed."); }
  const validated: string[] = [];
  const seen = new Set<string>();
  for (const raw of attachedPaths) {
    const resolved = resolveCanonicalSafePath(workspaceRoot, raw, {
      allowEmpty: false,
      invalidCode: "COMPUTER_ATTACHMENT_INVALID",
      forbiddenCode: "COMPUTER_ATTACHMENT_INVALID",
      notFoundCode: "COMPUTER_ATTACHMENT_INVALID",
    });
    if (!resolved.stat.isFile()) {
      throw new WorkspaceFileError("COMPUTER_ATTACHMENT_INVALID", "Attached workspace path must be a regular file.");
    }
    if (!seen.has(resolved.relativePath)) {
      seen.add(resolved.relativePath);
      validated.push(resolved.relativePath);
    }
  }
  return validated;
}
