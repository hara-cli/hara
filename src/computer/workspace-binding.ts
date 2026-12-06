import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { lexicalSensitiveFileReason } from "../security/sensitive-files.js";

// This is a local scope selection, not an execution grant. The remote control
// envelope must never construct or replace one of these records.
export const computerWorkspaceSelection = z.object({
  path: z.string().min(1).max(4095),
  dev: z.string().regex(/^\d{1,24}$/),
  ino: z.string().regex(/^\d{1,24}$/),
  birthtimeNs: z.string().regex(/^-?\d{1,30}$/),
}).strict();
export type ComputerWorkspaceSelection = Readonly<z.infer<typeof computerWorkspaceSelection>>;

const privateComponents = new Set([
  ".hara", ".hara-runners", ".ssh", ".aws", ".gnupg", ".gpg", ".azure", ".docker", ".kube",
  ".config", ".codex", ".claude", ".gemini", ".agy", ".npm", ".git", ".direnv",
  ".secrets", "keychains", "keyrings", "credentials",
]);
const protectedTrees = [
  "/system", "/library", "/applications", "/bin", "/sbin", "/usr", "/etc", "/dev", "/proc",
  "/sys", "/run", "/boot", "/root", "/private/etc", "/private/var/db", "/private/var/root",
  "/private/var/run", "/private/var/log", "/var/lib", "/var/run", "/var/log",
];
const normalized = (value: string) => value.normalize("NFKC").toLowerCase();
const within = (value: string, root: string) => value === root || value.startsWith(root.endsWith("/") ? root : root + "/");

/** Only metadata is inspected. No listing, content read, directory creation
 * or automatic folder grant takes place in the selected user's project. */
export function selectComputerWorkspace(input: string, stateHome: string): ComputerWorkspaceSelection {
  try {
    if (process.platform === "win32" || !isAbsolute(input) || input.length >= 4096
      || /[\u0000-\u001f\u007f]/u.test(input) || input.split("/").some(part => part === "." || part === "..")) throw new Error();
    const path = resolve(input);
    const folded = normalized(path);
    if (folded.split("/").filter(Boolean).length < 2
      || protectedTrees.some(root => within(folded, root) || within(root, folded))
      || folded.split("/").some(part => privateComponents.has(part))
      || lexicalSensitiveFileReason(path)) throw new Error();
    const accountHome = realpathSync.native(userInfo().homedir);
    const effectiveHome = realpathSync.native(homedir());
    const privateHome = realpathSync.native(stateHome);
    // Refuse the whole OS home, the effective home, their ancestors, and the
    // entire private state tree (including a selected ancestor of that tree).
    if ([accountHome, effectiveHome].some(home => within(normalized(home), folded))
      || within(folded, normalized(privateHome)) || within(normalized(privateHome), folded)) throw new Error();
    if ([accountHome, effectiveHome].some(home => ["Library", ".local/share", ".local/state", ".cache", ".npm", ".cargo"]
      .some(child => within(folded, normalized(join(home, child)))))) throw new Error();
    if (realpathSync.native(path) !== path) throw new Error();
    // Check every ancestor rather than accepting aliases normalized by
    // realpath; a path containing a symlink is never a scope selection.
    for (let current = path; current !== dirname(current); current = dirname(current)) {
      const info = lstatSync(current);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error();
    }
    const before = lstatSync(path, { bigint: true });
    if (before.uid !== BigInt(process.getuid!()) || (before.mode & 0o022n) !== 0n
      || before.dev !== lstatSync(dirname(path), { bigint: true }).dev) throw new Error();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
    try {
      const opened = fstatSync(fd, { bigint: true });
      const after = lstatSync(path, { bigint: true });
      const same = (info: typeof before) => info.isDirectory() && !info.isSymbolicLink()
        && info.dev === before.dev && info.ino === before.ino && info.birthtimeNs === before.birthtimeNs
        && info.uid === before.uid && info.mode === before.mode;
      if (!same(opened) || !same(after) || realpathSync.native(path) !== path) throw new Error();
      return Object.freeze(computerWorkspaceSelection.parse({
        path, dev: String(opened.dev), ino: String(opened.ino), birthtimeNs: String(opened.birthtimeNs),
      }));
    } finally { closeSync(fd); }
  } catch {
    // Never send a real directory or OS error string into the control plane.
    throw new Error("COMPUTER_WORKSPACE_INVALID");
  }
}

export function assertComputerWorkspaceCurrent(selection: ComputerWorkspaceSelection, stateHome: string): void {
  const current = selectComputerWorkspace(selection.path, stateHome);
  if (current.dev !== selection.dev || current.ino !== selection.ino || current.birthtimeNs !== selection.birthtimeNs) {
    throw new Error("COMPUTER_WORKSPACE_CHANGED");
  }
}
