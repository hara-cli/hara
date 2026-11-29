import { redactKnownSecrets, redactSensitiveValue, sensitiveFieldName } from "../security/secrets.js";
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
  // Inspect JSON strings in documents too, including JSONL and fenced blocks. A credential field
  // applies only to the string at the exact value offset, even if a later duplicate hides it.
  const stringFieldValue = /\s*:\s*"/y;
  let credentialValueStart = -1;
  for (const match of json.matchAll(/"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/gu)) {
    const literal = match[0], escaped = literal.includes("\\");
    const decoded: string = escaped ? JSON.parse(literal) : literal.slice(1, -1);
    if ((match.index === credentialValueStart && decoded)
      || (escaped && containsFolderCredentialValue(decoded, apiKey))) throw new FolderCredentialBlocked();
    stringFieldValue.lastIndex = match.index! + literal.length;
    credentialValueStart = sensitiveFieldName(decoded) && stringFieldValue.test(json) ? stringFieldValue.lastIndex - 1 : -1;
  }
  let value: unknown;
  try { value = JSON.parse(json); } catch { return; }
  try {
    // The object projection still identifies credential fields with values of an otherwise ordinary shape.
    if (!containsFolderCredentialValue(JSON.stringify(value), apiKey)
      && !redactSensitiveValue(value, [apiKey]).redactions.length) return;
  } catch { /* Refuse a JSON value that cannot be inspected safely. */ }
  throw new FolderCredentialBlocked();
}
