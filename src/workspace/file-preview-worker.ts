// Testable native-broker reference runner for A. Not imported by LocalWorkspaceHost,
// not an RPC, and not advertised. Desk must bind signed helper and implement its own
// native transport/consent/fd witness before rollout.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePreviewOutput, previewFormat, PREVIEW_LIMITS, PREVIEW_OPERATION_MS,
  PREVIEW_RESULT_BYTES, type PreviewContent, type PreviewFormat } from "./file-preview-contract.js";

interface PinnedBinary { bytes: Uint8Array; sha256: string }
export interface PreviewWorkerBundle { supervisor: PinnedBinary; worker: PinnedBinary }
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const unavailable = (): never => { throw new Error("Workspace file preview unavailable"); };
function freezeBinary(binary: PinnedBinary) {
  if (!/^[a-f0-9]{64}$/u.test(binary.sha256) || !binary.bytes.length || binary.bytes.length > 8 * 1024 * 1024) return unavailable();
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
    const supervisor = freezeBinary(bundle.supervisor), worker = freezeBinary(bundle.worker);
    snapshot = Buffer.from(input);
    current();
    dir = await mkdtemp(join(await realpath(tmpdir()), ".hara-preview-worker-"));
    await chmod(dir, 0o700);
    const launch = join(dir, "supervisor"), parser = join(dir, "worker");
    await writeFile(launch, supervisor, { flag: "wx", mode: 0o500 });
    await writeFile(parser, worker, { flag: "wx", mode: 0o500 });
    current();
    const result = await new Promise<Buffer>((resolve, reject) => {
      const child = spawn(launch, [parser, format], { cwd: dir, env: {}, stdio: ["pipe", "pipe", "ignore"] });
      const chunks: Buffer[] = [];
      let count = 0, failed = false, started = false;
      // Never kill the supervisor with SIGKILL: its SIGTERM handler reaps the
      // parser before exit. On unknown cleanup, the slot is held.
      const stop = () => {
        if (failed) return;
        failed = true;
        if (!started) child.stdin.destroy(); // no G was sent, so no helper can exist
        child.kill("SIGTERM");
      };
      const timer = setTimeout(stop, Math.max(0, until - performance.now()));
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
      child.on("error", () => { failed = true; });
      child.stdin.on("error", stop);
      child.stdout.on("error", stop);
      child.stdout.on("data", (data: Buffer) => {
        if (failed) return;
        if (!started) {
          // Readiness is exactly one byte, before input; never part of the DTO.
          if (data.length !== 1 || data[0] !== 82 || signal.aborted || performance.now() >= until) { stop(); return; }
          started = true;
          child.stdin.write(Buffer.from("G"));
          child.stdin.end(snapshot);
          return;
        }
        if ((count += data.length) > PREVIEW_RESULT_BYTES[format]) { stop(); return; }
        chunks.push(data);
      });
      child.once("close", (code, termination) => {
        clearTimeout(timer); signal.removeEventListener("abort", stop);
        if (started && (termination || code === 74)) quarantined = true; // supervisor cleanup not independently proven
        if (!started || failed || code !== 0 || termination || signal.aborted || performance.now() >= until) {
          for (const chunk of chunks) chunk.fill(0);
          reject(new Error("Workspace file preview unavailable"));
        } else {
          const bytes = Buffer.concat(chunks, count);
          for (const chunk of chunks) chunk.fill(0);
          resolve(bytes);
        }
      });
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
