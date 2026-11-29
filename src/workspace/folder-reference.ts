import { posix, win32 } from "node:path";

const WINDOWS_ABSOLUTE = /^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i;
const POSIX_ABSOLUTE = /^\/(?!\/)/;

/** Recognize one unambiguous absolute path. Containment is lexical only: there is no
 * filesystem probe and this check cannot make any file or directory readable. */
export function workspaceFolderOutsideRoots(message: string, roots: readonly string[]): boolean {
  const paths = new Set<string>();
  const references = /(?:^|[\s(（[「])(?:\x60([^\x60\r\n]+)\x60|"([^"\r\n]+)"|'([^'\r\n]+)'|((?:[a-z]:[\\/]|\\\\|\/(?!\/))[^\s\x60"'<>|,:;!?()[\]{}，。；：！？）】」]*))/gi;
  for (const match of message.matchAll(references)) {
    const path = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (!path || (!WINDOWS_ABSOLUTE.test(path) && !POSIX_ABSOLUTE.test(path))) continue;
    // An unquoted /word can be a Hara command or a flag.
    if (match[4] && path.startsWith("/") && !path.slice(1).includes("/")) continue;
    paths.add(path);
  }
  if (paths.size !== 1) return false;
  const [path] = paths;
  const absolute = WINDOWS_ABSOLUTE.test(path) ? WINDOWS_ABSOLUTE : POSIX_ABSOLUTE;
  const pathsForPlatform = absolute === WINDOWS_ABSOLUTE ? win32 : posix;
  return !roots.some(root => {
    if (!absolute.test(root)) return false;
    const tail = pathsForPlatform.relative(root, path);
    return !pathsForPlatform.isAbsolute(tail) && tail !== ".." && !tail.startsWith(".." + pathsForPlatform.sep);
  });
}
