import { isAbsolute, relative, resolve, sep } from "node:path";
import { lexicalSensitiveFileReason } from "../security/sensitive-files.js";
import { assertAgentBoundaryFileAccess } from "./agent-boundary-execution.js";
import { WorkspaceFolderReadAccessDenied } from "./folder-reference.js";
import { text } from "./local-state.js";

export class WorkspaceFileToolError extends Error {
  constructor(readonly code: "EINVAL" | "EACCES", message: string) { super(message); }
}

/** Lexical half of the Host file target check. Callers must separately verify the descriptor chain. */
export function workspaceFileTarget(root: string, value: unknown, write = false) {
  if (!text(value, 512)) throw new WorkspaceFileToolError("EINVAL", "Workspace file path must be project-relative");
  const path = resolve(root, value), rel = relative(root, path), parts = rel.split(sep);
  if (!write && (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))) throw new WorkspaceFolderReadAccessDenied();
  if (isAbsolute(value)) throw new WorkspaceFileToolError("EINVAL", "Workspace file path must be project-relative");
  assertAgentBoundaryFileAccess(path, write ? "write" : "read");
  if (!rel || isAbsolute(rel) || parts.some(part => {
    const normalized = part.toLowerCase();
    return !normalized || normalized.startsWith(".") || normalized === "node_modules" || /[. ]$/.test(normalized) || normalized.includes(":");
  }) || /(?:^|[\\/])(?:credentials?|secrets?|id_rsa|id_ed25519)(?:\.|[\\/]|$)/i.test(rel)) {
    throw new WorkspaceFileToolError("EACCES", "Workspace file path is outside the granted safe project");
  }
  return { path, parts };
}

/** This exception takes only the Host-composed managed-root decision. */
export function managedWorkspaceStateFile(path: string, managedRoot: boolean): boolean {
  return managedRoot && lexicalSensitiveFileReason(path) === "private Hara state";
}
