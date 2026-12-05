// Testable native-broker reference runner for A. Not imported by LocalWorkspaceHost,
// not an RPC, and not advertised. Desk must bind signed helper and implement its own
// native transport/consent/fd witness before rollout.
import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePreviewOutput, previewFormat, PREVIEW_LIMITS, PREVIEW_OPERATION_MS,
  PREVIEW_RESULT_BYTES, type PreviewContent, type PreviewFormat } from "./file-preview-contract.js";

interface PinnedBinary { bytes: Uint8Array; sha256: string; cdhash: string }
export interface PreviewWorkerBundle { supervisor: PinnedBinary; worker: PinnedBinary; auditGate: PinnedBinary }
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const unavailable = (): never => { throw new Error("Workspace file preview unavailable"); };
function freezeBinary(binary: PinnedBinary) {
  if (!/^[a-f0-9]{40}$/u.test(binary.cdhash) || !/^[a-f0-9]{64}$/u.test(binary.sha256) || !binary.bytes.length || binary.bytes.length > 8 * 1024 * 1024) return unavailable();
  const bytes = Buffer.from(binary.bytes);
  if (digest(bytes) !== binary.sha256) return unavailable();
  return bytes;
}

let active = false;
let quarantined = false;
/** In a Desk port, called only with an immutable snapshot from a verified fd and
 * pin material from the trusted signed app. Neither argument comes from renderer. */
export async function parseIsolatedLocalPreview(bundle: PreviewWorkerBundle, format: PreviewFormat,
  input: Uint8Array, deadline: number, signal: AbortSignal): Promise<PreviewContent> {
  if (active || quarantined || process.platform !== "darwin" || !previewFormat(format)
    || input.length > PREVIEW_LIMITS[format] || signal.aborted || !Number.isFinite(deadline)
    || performance.now() >= deadline) return unavailable();
  active = true;
  const until = Math.min(deadline, performance.now() + PREVIEW_OPERATION_MS);
  const current = () => { if (signal.aborted || performance.now() >= until) return unavailable(); };
  let dir: string | undefined;
  let snapshot: Buffer | undefined;
  try {
    const supervisor = freezeBinary(bundle.supervisor), worker = freezeBinary(bundle.worker), gateBytes = freezeBinary(bundle.auditGate);
    const supervisorHash = bundle.supervisor.cdhash, workerHash = bundle.worker.cdhash;
    snapshot = Buffer.from(input);
    current();
    dir = await mkdtemp(join(await realpath(tmpdir()), "hp3-"));
    await chmod(dir, 0o700);
    const launch = join(dir, "supervisor"), parser = join(dir, "worker"),
      gatePath = join(dir, "gate"), socketPath = join(dir, "r");
    await writeFile(launch, supervisor, { flag: "wx", mode: 0o555 });
    await writeFile(parser, worker, { flag: "wx", mode: 0o555 });
    await writeFile(gatePath, gateBytes, { flag: "wx", mode: 0o555 });
    current();
    const result = await new Promise<Buffer>((resolve, reject) => {
      // This executable is only a synthetic audit-token verifier for the
      // reference runner, not part of the product/native IPC surface.
      const gate = spawn(gatePath, ["listen", socketPath, supervisorHash], { cwd: dir, env: {}, stdio: ["pipe", "pipe", "ignore"] });
      let child: ChildProcess | undefined;
      const chunks: Buffer[] = [];
      let count = 0, failed = false, started = false, ready = false;
      let gateListening = false, gateVerified = false, gateDone = false, childDone = false, childOk = false;
      // Never kill the supervisor with SIGKILL: its SIGTERM handler reaps the parser.
      const stop = () => {
        if (failed) return;
        failed = true;
        if (!gateDone) gate.kill("SIGTERM");
        if (child && !childDone) {
          if (!started) child.stdin?.destroy();
          child.kill("SIGTERM");
        }
      };
      const finish = () => {
        if (!gateDone || (child && !childDone)) return;
        clearTimeout(timer); signal.removeEventListener("abort", stop);
        if (!started || !childOk || failed || signal.aborted || performance.now() >= until) {
          for (const chunk of chunks) chunk.fill(0);
          reject(new Error("Workspace file preview unavailable"));
        } else {
          const bytes = Buffer.concat(chunks, count);
          for (const chunk of chunks) chunk.fill(0);
          resolve(bytes);
        }
      };
      const start = () => {
        if (failed || started || !ready || !gateDone || !gateVerified || !child || childDone) return;
        if (signal.aborted || performance.now() >= until) { stop(); return; }
        started = true;
        child.stdin!.write("G");
        child.stdin!.end(snapshot);
      };
      const timer = setTimeout(stop, Math.max(0, until - performance.now()));
      signal.addEventListener("abort", stop, { once: true });
      gate.on("error", stop); gate.stdin.on("error", stop); gate.stdout.on("error", stop);
      gate.stdout.on("data", (data: Buffer) => {
        if (failed) return;
        if (data.length !== 1 || signal.aborted || performance.now() >= until) { stop(); return; }
        if (!gateListening && data[0] === 76) {
          gateListening = true;
          child = spawn(launch, [parser, format, socketPath, workerHash], { cwd: dir, env: {}, stdio: ["pipe", "pipe", "ignore"] });
          child.on("error", stop); child.stdin!.on("error", stop); child.stdout!.on("error", stop);
          child.stdout!.on("data", (chunk: Buffer) => {
            if (failed) return;
            if (!started) {
              if (ready || chunk.length !== 1 || chunk[0] !== 82) { stop(); return; }
              ready = true; start(); return;
            }
            if ((count += chunk.length) > PREVIEW_RESULT_BYTES[format]) { stop(); return; }
            chunks.push(chunk);
          });
          child.once("close", (code, termination) => {
            childDone = true; childOk = code === 0 && !termination;
            if (started && (termination || code === 74)) quarantined = true;
            if (!started || !childOk) stop();
            finish();
          });
          if (!child.pid) { stop(); return; }
          gate.stdin.end(String(child.pid) + "\n");
        } else if (gateListening && !gateVerified && data[0] === 86) gateVerified = true;
        else stop();
      });
      gate.once("close", (code, termination) => {
        gateDone = true;
        if (code !== 0 || termination || !gateVerified) stop();
        else start();
        finish();
      });
      if (signal.aborted) stop();
    });
    try {
      current();
      const decoded = decodePreviewOutput(result, format);
      if (!decoded) return unavailable();
      current();
      return decoded;
    } finally { result.fill(0); }
  } finally {
    snapshot?.fill(0);
    try { if (dir) await rm(dir, { recursive: true, force: true }); }
    finally { active = false; }
  }
}
