import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, fstatSync, lstatSync, realpathSync, writeSync } from "node:fs";
import type { IncomingMessage } from "node:http";

export const WORKSPACE_FILE_LINK_NATIVE_FD = 3;
export const WORKSPACE_FILE_LINK_NATIVE_STATUS = "/workspace-file-links/native-v1/status";
const PROTOCOL = "workspace.file-links.native.v1";
const SCHEME = "HaraFileLink ";
const CREDENTIAL = /^wfl1\.[a-f0-9]{64}$/;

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
export function offerWorkspaceFileLinkNative(fd: typeof WORKSPACE_FILE_LINK_NATIVE_FD, root: string, instanceId: string, port: number,
  permitted: () => boolean) {
  if (process.platform !== "darwin" || fd !== WORKSPACE_FILE_LINK_NATIVE_FD) return;
  let inherited = false;
  try {
    const pipe = fstatSync(fd);
    if (!pipe.isFIFO()) return;
    inherited = true;
    if (!permitted()) return;
    const identity = rootIdentity(root);
    const credential = "wfl1." + randomBytes(32).toString("hex");
    const expected = Buffer.from(credential, "ascii");
    const status = Object.freeze({ protocol: PROTOCOL, instanceId, pid: process.pid, port, ...identity });
    const frame = Buffer.from(JSON.stringify({ ...status, credential }) + "\n", "ascii");
    try {
      if (writeSync(fd, frame) !== frame.length) {
        expected.fill(0);
        return;
      }
    } catch {
      expected.fill(0);
      return;
    } finally { frame.fill(0); }

    return {
      status,
      accepts(request: IncomingMessage): boolean {
        if (request.socket.remoteAddress !== "127.0.0.1" || request.headers.origin !== undefined
          || request.headers["transfer-encoding"] !== undefined
          || (request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0")
          || singleHeader(request, "host") !== `127.0.0.1:${port}`
          || singleHeader(request, "x-hara-file-link-instance") !== instanceId) return false;
        const authorization = singleHeader(request, "authorization");
        const actual = authorization?.startsWith(SCHEME) ? authorization.slice(SCHEME.length) : undefined;
        if (actual === undefined || actual.length !== expected.length || !CREDENTIAL.test(actual)
          || !timingSafeEqual(Buffer.from(actual, "ascii"), expected)) return false;
        try {
          const current = rootIdentity(root);
          return current.rootDevice === identity.rootDevice && current.rootInode === identity.rootInode;
        } catch { return false; }
      },
      close() { expected.fill(0); },
    };
  } catch {
    // A missing or unusable parent pipe disables file links. No fallback key is published.
    return;
  } finally {
    if (inherited) try { closeSync(fd); } catch { /* The optional inherited descriptor was unavailable. */ }
  }
}
