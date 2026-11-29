import { redactKnownSecrets, redactSensitiveValue } from "../security/secrets.js";
import { runtimeToolTargetLabel } from "./runtime-tool-label.js";

export class FolderCredentialBlocked extends Error {
  readonly code = "HARA_FOLDER_CREDENTIAL_BLOCKED";

  constructor() { super("Workspace folder read refused because the file may contain credentials"); }
}

export function isFolderCredentialFile(path: string): boolean {
  return /(?:^|[\\/])(?:auth|authentication|oauth[-_]?tokens?|tokens?)\.json$/iu.test(path);
}

export function containsFolderCredentialValue(value: string, apiKey?: string): boolean {
  return redactKnownSecrets(value, [apiKey]).redactions.length > 0;
}

export function folderModelLabel(path: string, apiKey?: string): string {
  if (!containsFolderCredentialValue(path, apiKey)) {
    const label = runtimeToolTargetLabel("workspace_read", { path });
    if (label) return label;
  }
  return "Authorized folder";
}

export function assertFolderModelText(text: string, apiKey?: string): void {
  if (containsFolderCredentialValue(text, apiKey)) throw new FolderCredentialBlocked();
  const json = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let value: unknown;
  try { value = JSON.parse(json); } catch { return; }
  // The snapshot returns original bytes. Inspect escaped literals even when a duplicate key hides
  // their decoded values from JSON.parse's object projection.
  for (const [literal] of json.matchAll(/"(?:[^"\\]|\\.)*"/gsu)) {
    if (literal.includes("\\") && containsFolderCredentialValue(JSON.parse(literal), apiKey)) throw new FolderCredentialBlocked();
  }
  try {
    // The object projection still identifies credential fields with values of an otherwise ordinary shape.
    if (!containsFolderCredentialValue(JSON.stringify(value), apiKey)
      && !redactSensitiveValue(value, [apiKey]).redactions.length) return;
  } catch { /* Refuse a JSON value that cannot be inspected safely. */ }
  throw new FolderCredentialBlocked();
}
