import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { DARWIN_O_NOFOLLOW_ANY } from "../fs-read.js";
import { workspaceFileIdMatches, type WorkspaceProjectIdentity } from "./run-binding.js";

export const WORKSPACE_SEARCH_FILE_BYTES = 128 * 1024;
export interface WorkspaceSearchWorker { data: string; sha256: string }
declare const __HARA_WORKSPACE_SEARCH_WORKER__: WorkspaceSearchWorker | undefined;

const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
export function workspaceSearchExecutable(worker = typeof __HARA_WORKSPACE_SEARCH_WORKER__ === "undefined" ? undefined : __HARA_WORKSPACE_SEARCH_WORKER__) {
  if (process.platform !== "darwin" || !worker || !/^[a-f0-9]{64}$/.test(worker.sha256)
    || typeof worker.data !== "string" || worker.data.length > 700_000) return;
  const bytes = Buffer.from(worker.data, "base64");
  if (!bytes.length || bytes.length > 512 * 1024 || digest(bytes) !== worker.sha256) return;
  const sha256 = worker.sha256;
  return { bytes: () => Buffer.from(bytes), sha256 };
}

const scannerError = () => new Error("Workspace search scanner unavailable");

/** Only one response can be in flight. Enforce bytes before decoding, and treat extra output as a protocol failure. */
class ScannerPipe {
  private pending?: { resolve(value: string): void; reject(error: Error): void; limit: number; bytes: Buffer[]; length: number };
  private failed = false;
  private readonly stdin: Writable;
  readonly closed: Promise<void>;
  constructor(private readonly child: ChildProcess) {
    if (!child.stdin || !child.stdout) throw scannerError();
    this.stdin = child.stdin;
    this.closed = new Promise(resolve => child.once("close", () => { this.fail(); resolve(); }));
    child.on("error", () => this.fail());
    child.stdin.on("error", () => this.fail());
    child.stdout.on("error", () => this.fail());
    child.stdout.on("data", (chunk: Buffer) => {
      const row = this.pending;
      if (!row || row.length + chunk.length > row.limit) { this.stop(); return; }
      row.length += chunk.length;
      row.bytes.push(chunk);
      const newline = chunk.indexOf(10);
      if (newline < 0) return;
      if (newline !== chunk.length - 1) { this.stop(); return; }
      this.pending = undefined;
      row.resolve(Buffer.concat(row.bytes, row.length).subarray(0, -1).toString("latin1"));
    });
  }

  private fail() {
    this.failed = true;
    this.pending?.reject(scannerError());
    this.pending = undefined;
  }

  stop() { this.fail(); this.child.kill("SIGKILL"); }
  finish() { this.stdin.end(); }

  send(command: string, limit: number): Promise<string> {
    if (this.failed || this.pending) return Promise.reject(scannerError());
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject, limit, bytes: [], length: 0 };
      this.stdin.write(command + "\n");
    });
  }
}

/** No inherited environment, working-tree path arguments or file descriptors other than fd 3. */
export async function withWorkspaceSearchScanner<T>(
  executable: NonNullable<ReturnType<typeof workspaceSearchExecutable>>, project: WorkspaceProjectIdentity, signal: AbortSignal,
  assertCurrent: () => void, scan: (read: (command: string, limit?: number) => Promise<string>) => Promise<T>,
): Promise<T> {
  const current = () => { signal.throwIfAborted(); assertCurrent(); };
  current();
  const directory = join(await realpath(tmpdir()), ".hara-workspace-search-");
  const temp = await mkdtemp(directory);
  const binary = join(temp, "scanner");
  let pipe: ScannerPipe | undefined;
  const abort = () => pipe?.stop();
  try {
    await writeFile(binary, executable.bytes(), { flag: "wx", mode: 0o500 });
    const root = await open(project.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK | DARWIN_O_NOFOLLOW_ANY);
    try {
      const info = await root.stat({ bigint: true });
      if (!info.isDirectory() || !workspaceFileIdMatches(project.dev, info.dev) || !workspaceFileIdMatches(project.ino, info.ino))
        throw scannerError();
      current();
      // dyld opens "/" as a directory on current macOS. This literal grants no children.
      const q = JSON.stringify;
      const profile = ["(version 1)", "(deny default)",
        `(allow process-exec file-map-executable (literal ${q(binary)}))`,
        `(allow file-read-data file-read-metadata (literal "/" ${q(binary)}) (subpath ${q(project.root)}))`,
      ].join("\n");
      const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, binary],
        { cwd: project.root, env: {}, stdio: ["pipe", "pipe", "ignore", root.fd] });
      pipe = new ScannerPipe(child);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    } finally {
      await root.close();
    }
    const scanner = pipe;
    return await scan(async (command, limit = 16) => {
      current();
      const response = await scanner.send(command, limit);
      current();
      return response;
    });
  } finally {
    if (pipe) {
      pipe.finish();
      await pipe.closed;
    }
    signal.removeEventListener("abort", abort);
    await unlink(binary).catch(() => {});
    await rmdir(temp).catch(() => {});
  }
}
