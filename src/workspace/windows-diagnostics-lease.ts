import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { bundledWindowsCredentialWorker, verifyWindowsCredentialWorker, windowsCredentialWorkerSpawnOptions,
  type WindowsCredentialWorkerBundle } from "./windows-credential-vault.js";

const MAGIC = "HDA1";
const REPLY_BYTES = 5;
const MAX_HOME_BYTES = 4096;
const DEADLINE_MS = 5_000;
const unavailable = () => new Error("Private Windows conversation diagnostic storage unavailable");

/** Use only the package worker and the Host's resolved Home. No request fields select either. */
export function bindWindowsDiagnosticsLease(home: string) {
  if (process.platform !== "win32" || process.arch !== "x64") throw unavailable();
  const bundle = bundledWindowsCredentialWorker();
  const info = lstatSync(bundle.path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw unavailable();
  return async <T>(create: boolean, operation: () => T) => {
    await verifyWindowsCredentialWorker(bundle);
    return useWindowsDiagnosticsLease(bundle, home, create, operation);
  };
}

function useWindowsDiagnosticsLease<T>(bundle: WindowsCredentialWorkerBundle, home: string, create: boolean,
  operation: () => T): Promise<T | undefined> {
  const path = Buffer.from(home, "utf8");
  if (!path.length || path.length > MAX_HOME_BYTES || path.toString("utf8") !== home) throw unavailable();
  const request = Buffer.alloc(4 + REPLY_BYTES + path.length);
  request.writeUInt32LE(request.length - 4);
  request.write(MAGIC, 4, "ascii");
  request[8] = create ? 1 : 0;
  path.copy(request, 9);
  return new Promise((resolve, reject) => {
    const child = spawn(bundle.path, [], windowsCredentialWorkerSpawnOptions());
    let reply = Buffer.alloc(0);
    let result: T | undefined;
    let failure: unknown;
    let accepted = false;
    let stopping = false;
    const stop = (error: unknown) => {
      failure ??= error;
      if (stopping) return;
      stopping = true;
      child.stdin.destroy();
      child.kill();
    };
    const deadline = setTimeout(() => stop(unavailable()), DEADLINE_MS);
    child.on("error", stop);
    child.stdin.on("error", stop);
    child.stderr.on("data", () => stop(unavailable()));
    child.stdout.on("data", (bytes: Buffer) => {
      if (failure || accepted || reply.length + bytes.length > REPLY_BYTES) { stop(unavailable()); return; }
      reply = Buffer.concat([reply, bytes]);
      if (reply.length !== REPLY_BYTES) return;
      if (reply.toString("ascii", 0, 4) !== MAGIC || reply[4] !== 0 && (create || reply[4] !== 1)) {
        stop(unavailable()); return;
      }
      accepted = true;
      // The native process keeps its directory handles and mutex open during this synchronous callback.
      try { if (reply[4] === 0) result = operation(); }
      catch (error) { failure = error; }
      if (reply[4] === 0) child.stdin.end();
    });
    child.once("close", (code, signal) => {
      clearTimeout(deadline);
      if (failure || !accepted || code !== 0 || signal) reject(failure ?? unavailable());
      else resolve(result);
    });
    child.stdin.write(request);
  });
}
