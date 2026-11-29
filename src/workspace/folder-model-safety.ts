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
  let value: unknown;
  try { value = JSON.parse(text); } catch { return; }
  try {
    // Inspect decoded JSON as well, so escaped names and opaque credential fields cannot evade the text check.
    if (!containsFolderCredentialValue(JSON.stringify(value), apiKey)
      && !redactSensitiveValue(value, [apiKey]).redactions.length) return;
  } catch { /* Refuse a JSON value that cannot be inspected safely. */ }
  throw new FolderCredentialBlocked();
}
