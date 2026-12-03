import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, writeSync } from "node:fs";
import type { IncomingMessage } from "node:http";

export const WORKSPACE_FILE_LINK_NATIVE_FD = 3;
export const WORKSPACE_FILE_LINK_NATIVE_PREFIX = "/workspace-file-links/native-v1/";
export const WORKSPACE_FILE_LINK_NATIVE_STATUS = `${WORKSPACE_FILE_LINK_NATIVE_PREFIX}status`;
export const WORKSPACE_FILE_LINK_NATIVE_MAX_BODY = 8 * 1024;
const PROTOCOL = "workspace.file-links.native.v1";
const SCHEME = "HaraFileLink ";
const CREDENTIAL = /^wfl1\.[a-f0-9]{64}$/;
// Darwin sys/fcntl.h. Neither Node nor Bun exports O_CLOEXEC in fs.constants.
const DARWIN_O_CLOEXEC = 0x01000000;

export interface WorkspaceFileLinkNativePipe {
  write(frame: Buffer): boolean;
  close(): void;
}

function closePipeFd(fd: number): void {
  try { closeSync(fd); } catch { /* An unusable optional pipe cannot enable file links. */ }
}

/** Claim before loading the Host. Keep only a close-on-exec duplicate of the inherited writer. */
export function claimWorkspaceFileLinkNativePipe(fd: typeof WORKSPACE_FILE_LINK_NATIVE_FD): WorkspaceFileLinkNativePipe | undefined {
  if (process.platform !== "darwin" || fd !== WORKSPACE_FILE_LINK_NATIVE_FD) return;
  let inherited;
  try { inherited = fstatSync(fd, { bigint: true }); } catch { return; }
  if (!inherited.isFIFO()) return;
  let copy: number | undefined;
  const close = () => {
    if (copy === undefined) return;
    const opened = copy;
    copy = undefined;
    closePipeFd(opened);
  };
  try {
    copy = openSync(`/dev/fd/${fd}`, constants.O_WRONLY | DARWIN_O_CLOEXEC);
    const current = fstatSync(copy, { bigint: true });
    if (!current.isFIFO() || inherited.dev !== current.dev || inherited.ino !== current.ino) throw new Error();
    // Darwin can report the runtime's kqueue as a FIFO when no writer was inherited.
    closePipeFd(fd);
    return { close, write(frame) {
      if (copy === undefined) return false;
      try { return writeSync(copy, frame) === frame.length; }
      finally { close(); }
    } };
  } catch { close(); return; }
}

function rootIdentity(path: string) {
  const info = lstatSync(path, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== BigInt(process.getuid!())
    || (info.mode & 0o077n) !== 0n || info.ino <= 0n || realpathSync.native(path) !== path)
    throw new Error("Workspace file link root unavailable");
  return { rootDevice: String(info.dev), rootInode: String(info.ino) };
}

function singleHeader(request: IncomingMessage, name: string): string | undefined {
  let value: string | undefined;
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]!.toLowerCase() !== name) continue;
    if (value !== undefined) return;
    value = request.rawHeaders[index + 1];
  }
  return value;
}

/** An explicit native spawn hands this one frame to its parent on a dedicated inherited pipe.
 * Default CLI, Dev/Lab, and existing attach start without this private capability. */
export function offerWorkspaceFileLinkNative(pipe: WorkspaceFileLinkNativePipe, root: string, instanceId: string, port: number,
  permitted: () => boolean) {
  try {
    if (!permitted()) return;
    const identity = rootIdentity(root);
    const credential = "wfl1." + randomBytes(32).toString("hex");
    const expected = Buffer.from(credential, "ascii");
    const status = Object.freeze({ protocol: PROTOCOL, instanceId, pid: process.pid, port, ...identity });
    const frame = Buffer.from(JSON.stringify({ ...status, credential }) + "\n", "ascii");
    try {
      if (!pipe.write(frame)) {
        expected.fill(0);
        return;
      }
    } catch {
      expected.fill(0);
      return;
    } finally { frame.fill(0); }

    const isCurrent = () => {
      try {
        const current = rootIdentity(root);
        return current.rootDevice === identity.rootDevice && current.rootInode === identity.rootInode && permitted();
      } catch { return false; }
    };
    return {
      status,
      isCurrent,
      accepts(request: IncomingMessage, withBody = false): boolean {
        const length = singleHeader(request, "content-length");
        if (request.socket.remoteAddress !== "127.0.0.1" || request.headers.origin !== undefined
          || request.headers["transfer-encoding"] !== undefined
          || (withBody ? singleHeader(request, "content-type") !== "application/json" || length === undefined
            || !/^[1-9][0-9]{0,3}$/u.test(length) || Number(length) > WORKSPACE_FILE_LINK_NATIVE_MAX_BODY
            : request.headers["content-length"] !== undefined && length !== "0")
          || singleHeader(request, "host") !== `127.0.0.1:${port}`
          || singleHeader(request, "x-hara-file-link-instance") !== instanceId) return false;
        const authorization = singleHeader(request, "authorization");
        const actual = authorization?.startsWith(SCHEME) ? authorization.slice(SCHEME.length) : undefined;
        if (actual === undefined || actual.length !== expected.length || !CREDENTIAL.test(actual)
          || !timingSafeEqual(Buffer.from(actual, "ascii"), expected)) return false;
        return isCurrent();
      },
      close() { expected.fill(0); },
    };
  } catch {
    // A missing or unusable parent pipe disables file links. No fallback key is published.
    return;
  } finally { pipe.close(); }
}
