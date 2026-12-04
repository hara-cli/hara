import { runtimeErrorFirstLine, runtimeTransportErrorFirstLine } from "../security/runtime-error.js";
import { runtimeProxyFailureFromText } from "../security/runtime-proxy.js";
import { classifyRuntimeFailure, runtimeRpcDiagnostic, type RuntimeRpcDiagnostic } from "../agent-runtime/failure-diagnostics.js";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import crossSpawn from "cross-spawn";
import {
  redactToolSubprocessOutput,
  terminateSubprocessTree,
  toolSubprocessEnv,
} from "../security/subprocess-env.js";

export type ExternalSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

const defaultSpawn: ExternalSpawn = (command, args, options) => crossSpawn(command, [...args], options);

const boundedAppend = (current: string, chunk: string, limit: number): string => {
  if (current.length >= limit) return current;
  return (current + chunk).slice(0, limit);
};

export interface ExternalCommandOptions {
  command: string;
  argsPrefix?: readonly string[];
  spawnProcess?: ExternalSpawn;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Trusted policy hook; physical OS ownership never comes from a native protocol event. */
  onProcess?(child: ChildProcess, processGroup: boolean): void | Promise<void>;
  drainProcess?(): Promise<void>;
}

export interface ExternalCommandCaptureResult {
  ok: boolean;
  stdout: string;
  code: number | null;
  timedOut: boolean;
  /** A bounded machine-readable code only. Provider stderr is never returned. */
  errorCode?: string;
  /** Redacted, bounded first native error line, only for runtime diagnostics. */
  errorFirstLine?: string;
  /** Fixed-field runtime diagnostic plus an optional redacted first line. */
  runtimeFailure?: string;
  nativeFailureKind?: ReturnType<typeof classifyRuntimeFailure>;
  nativeRpc?: RuntimeRpcDiagnostic;
}

export interface ExternalCommandRunOptions {
  /** Internal governed runtimes only: the engine owns per-round deadlines and physical cancellation. */
  governedDeadline?: boolean;
  timeoutMs?: number;
  maxOutputBytes?: number;
  cwd?: string;
  /** Host-owned input for a single write followed by EOF. Other launches ignore stdin. */
  stdinOnce?: string;
  /** Abort a long-running provider turn and terminate its complete process group. */
  signal?: AbortSignal;
  /** Diagnostic notification after a successful OS spawn, with no PID authority. */
  onSpawn?: () => void;
  /** Protected runtimes retain their policy/tmp until the physical process has actually closed. */
  waitForClose?: boolean;
  /** Observe bounded stdout while retaining the same total output limit and redaction boundary. */
  onStdout?: (chunk: string) => void;
  /** Preserve bounded stdout on a non-zero exit only for callers that parse a documented structured
   * response. It must never be forwarded to users or diagnostics because provider output may hold account data. */
  retainStdoutOnFailure?: boolean;
  /** Opt-in, allowlisted classification. Raw stderr never crosses this boundary. */
  failureKind?: "registered-cli" | "runtime";
  /** Host runtime adapters opt in to the redacted first-line diagnostic. */
  captureErrorFirstLine?: boolean;
  /** Structured adapters consume stdout only. Even stderr-based classification is disabled. */
  discardStderr?: boolean;
  /** Explicit Workspace proxy only; enables evidence-based proxy diagnostics without exposing stderr. */
  proxyUrl?: string | null;
}

const safeExternalErrorCode = (stderr: string): string | undefined => {
  const line = stderr.trim().split(/\r?\n/u).at(-1);
  if (!line || line.length > 64 * 1024) return undefined;
  try {
    const parsed = JSON.parse(line) as { error?: { code?: unknown } };
    const code = parsed?.error?.code;
    return typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
};

/** Only fixed categories leave the process boundary; never return stderr, paths or account details. */
export function registeredCliFailureCode(stderr: string): string | undefined {
  if (/not inside a trusted directory|--skip-git-repo-check was not specified|not a git repository/i.test(stderr)) return "project_not_trusted";
  if (/\b401\b|\bunauthorized\b|not logged in|authentication (?:required|failed)|missing (?:authentication|credentials)|please (?:log|sign) in/i.test(stderr)) return "runtime_auth_required";
  return undefined;
}

/**
 * Execute one short-lived local runtime command with bounded output. Raw stderr is deliberately discarded:
 * coding-agent errors can contain prompts, native session identifiers, paths, or account details.
 */
export async function runExternalCommandCapture(
  options: ExternalCommandOptions,
  args: readonly string[],
  run: ExternalCommandRunOptions = {},
): Promise<ExternalCommandCaptureResult> {
  const timeoutMs = Math.max(250, Math.min(run.timeoutMs ?? options.timeoutMs ?? 10_000, 10 * 60_000));
  const maxOutputBytes = Math.max(4 * 1024, Math.min(run.maxOutputBytes ?? 4 * 1024 * 1024, 16 * 1024 * 1024));
  const spawnProcess = options.spawnProcess ?? defaultSpawn;
  const processGroup = platform() !== "win32";
  const stdinOnce = run.stdinOnce;
  const launch = resolveExternalCommandLaunch(options.command, options.env ?? process.env);
  if (!launch) return { ok: false, stdout: "", code: null, timedOut: false, errorCode: "command_not_found" };
  if (run.signal?.aborted) {
    return { ok: false, stdout: "", code: null, timedOut: false, errorCode: "interrupted" };
  }
  const cwd = run.cwd && isAbsolute(run.cwd) ? run.cwd : undefined;

  return await new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnProcess(launch.command, [...(options.argsPrefix ?? []), ...args], {
        stdio: [stdinOnce === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        env: externalLaunchEnv(options.env ?? process.env, launch.runtimeBin),
        detached: processGroup,
        windowsHide: true,
        ...(cwd ? { cwd } : {}),
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      resolve({ ok: false, stdout: "", code: null, timedOut: false, errorCode: run.failureKind === "runtime" && ["ENOENT", "EACCES", "EPERM"].includes(code ?? "")
        ? classifyRuntimeFailure({ code }) : "spawn_failed" });
      return;
    }

    let ownershipFailed = false;
    let ownershipReady: Promise<void> = Promise.resolve();
    try { ownershipReady = Promise.resolve(options.onProcess?.(child, processGroup)); }
    catch { ownershipFailed = true; terminateSubprocessTree(child, { force: true, processGroup }); }
    const physicalClose = new Promise<void>(resolveClose => child.once("close", () => resolveClose()));
    let done = false;
    let inputFlushed = stdinOnce === undefined;
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    const stdoutDecoder = new StringDecoder("utf8");
    const abort = (): void => {
      terminateSubprocessTree(child, { force: true, processGroup });
      finish({ ok: false, stdout: "", code: null, timedOut: false, errorCode: "interrupted" });
    };
    const finish = (result: ExternalCommandCaptureResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      run.signal?.removeEventListener("abort", abort);
      if (ownershipFailed) result = { ok: false, stdout: "", code: null, timedOut: false, errorCode: "runtime_process_ownership_failed" };
      void (async () => {
        try {
          await ownershipReady.catch(() => { ownershipFailed = true; });
          await options.drainProcess?.(); if (run.waitForClose) await physicalClose;
          resolve(ownershipFailed ? { ok: false, stdout: "", code: null, timedOut: false, errorCode: "runtime_process_ownership_failed" } : result);
        }
        catch { resolve({ ok: false, stdout: "", code: null, timedOut: false, errorCode: "runtime_process_cleanup_unverified" }); }
      })();
    };
    const timer = run.governedDeadline && run.signal ? undefined : setTimeout(() => {
      terminateSubprocessTree(child, { force: true, processGroup });
      finish({ ok: false, stdout: "", code: null, timedOut: true, errorCode: "timeout" });
    }, timeoutMs);
    timer?.unref();
    void ownershipReady.catch(() => {
      ownershipFailed = true; terminateSubprocessTree(child, { force: true, processGroup });
      finish({ ok: false, stdout: "", code: null, timedOut: false, errorCode: "runtime_process_ownership_failed" });
    });
    run.signal?.addEventListener("abort", abort, { once: true });
    child.once("spawn", () => {
      if (!done) { try { run.onSpawn?.(); } catch { /* Diagnostics cannot fail the command. */ } }
    });
    const captureStdout = (text: string) => {
      if (!text) return;
      stdout = boundedAppend(stdout, text, maxOutputBytes);
      try {
        run.onStdout?.(text);
      } catch {
        terminateSubprocessTree(child, { force: true, processGroup });
        finish({ ok: false, stdout: "", code: null, timedOut: false, errorCode: "output_handler_failed" });
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (done) return;
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        terminateSubprocessTree(child, { force: true, processGroup });
        finish({ ok: false, stdout: "", code: null, timedOut: false, errorCode: "output_limit" });
        return;
      }
      captureStdout(stdoutDecoder.write(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (!run.discardStderr && !done) stderr = boundedAppend(stderr, chunk.toString(), 64 * 1024);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        stdout: "",
        code: null,
        timedOut: false,
        errorCode: run.failureKind === "runtime" ? classifyRuntimeFailure({ code: error.code ?? "spawn_failed" })
          : error.code === "ENOENT" ? "command_not_found" : "spawn_failed",
      });
    });
    child.once("close", (code, signal) => {
      if (code === 0 && !inputFlushed) {
        finish({ ok: false, stdout: "", code, timedOut: false, errorCode: "stdin_failed" });
        return;
      }
      if (!done) captureStdout(stdoutDecoder.end());
      finish({
        ok: code === 0,
        stdout: code === 0 || run.retainStdoutOnFailure === true ? stdout : "",
        code,
        timedOut: false,
        ...(code === 0 ? {} : { ...(run.captureErrorFirstLine ? { errorFirstLine: runtimeErrorFirstLine(stderr, options.env) } : {}), errorCode: runtimeProxyFailureFromText(stderr, Boolean(run.proxyUrl))
          ?? (run.failureKind === "runtime" ? classifyRuntimeFailure({ stderr, code: safeExternalErrorCode(stderr), ...(signal ? { signal } : {}) })
            : (run.failureKind === "registered-cli" ? registeredCliFailureCode(stderr) : undefined) ?? safeExternalErrorCode(stderr) ?? "command_failed") }),
      });
    });
    if (stdinOnce !== undefined) {
      const pipe = child.stdin;
      const inputFailed = (): void => {
        if (done) return;
        if (child.exitCode === null && child.signalCode === null) terminateSubprocessTree(child, { force: true, processGroup });
        finish({ ok: false, stdout: "", code: null, timedOut: false, errorCode: "stdin_failed" });
      };
      // Stop/exit can race with end(). Install the listener before the owned launch can write.
      pipe?.on("error", inputFailed);
      void ownershipReady.then(() => {
        if (done) return;
        if (!pipe?.writable || pipe.destroyed) { inputFailed(); return; }
        try {
          pipe.end(stdinOnce, (error?: Error | null) => { if (error) inputFailed(); else inputFlushed = true; });
        } catch { inputFailed(); }
      }, () => { /* The ownership failure is handled above. */ });
    }
    if (run.signal?.aborted) abort();
  });
}

/** Start a persistent, non-interactive local runtime without retaining its stdio or a parent handle. */
export async function spawnExternalCommandDetached(
  options: ExternalCommandOptions,
  args: readonly string[],
  run: Pick<ExternalCommandRunOptions, "cwd"> = {},
): Promise<boolean> {
  const spawnProcess = options.spawnProcess ?? defaultSpawn;
  const launch = resolveExternalCommandLaunch(options.command, options.env ?? process.env);
  if (!launch) return false;
  const cwd = run.cwd && isAbsolute(run.cwd) ? run.cwd : undefined;
  return await new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnProcess(launch.command, [...(options.argsPrefix ?? []), ...args], {
        stdio: "ignore",
        env: externalLaunchEnv(options.env ?? process.env, launch.runtimeBin),
        detached: true,
        windowsHide: true,
        ...(cwd ? { cwd } : {}),
      });
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (started: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(started);
    };
    child.once("error", () => finish(false));
    child.once("spawn", () => {
      child.unref();
      finish(true);
    });
  });
}

/**
 * Hand the caller's real terminal to a verified provider CLI. Arguments may contain provider-native
 * identifiers, so this helper returns only exit metadata and never logs or echoes the argv.
 */
export async function runExternalCommandAttached(
  options: ExternalCommandOptions,
  args: readonly string[],
  run: Pick<ExternalCommandRunOptions, "cwd"> = {},
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const spawnProcess = options.spawnProcess ?? defaultSpawn;
  const launch = resolveExternalCommandLaunch(options.command, options.env ?? process.env);
  if (!launch) throw new Error("external session adapter command was not found");
  const cwd = run.cwd && isAbsolute(run.cwd) ? run.cwd : undefined;
  return await new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnProcess(launch.command, [...(options.argsPrefix ?? []), ...args], {
        stdio: "inherit",
        env: externalLaunchEnv(options.env ?? process.env, launch.runtimeBin),
        windowsHide: false,
        ...(cwd ? { cwd } : {}),
      });
    } catch {
      reject(new Error("external session terminal could not start"));
      return;
    }
    let settled = false;
    child.once("error", () => {
      if (settled) return;
      settled = true;
      reject(new Error("external session terminal could not start"));
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      resolve({ code, signal });
    });
  });
}

/**
 * Run one bounded provider-management command without retaining or returning its output. This is used for
 * lifecycle operations such as starting Codex's official local App Server daemon. Provider stderr can
 * contain paths or account details, so callers receive only the exit status.
 */
export async function runExternalCommandStatus(
  options: ExternalCommandOptions,
  args: readonly string[],
): Promise<boolean> {
  const timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? 10_000, 30_000));
  const spawnProcess = options.spawnProcess ?? defaultSpawn;
  const processGroup = platform() !== "win32";
  const launch = resolveExternalCommandLaunch(options.command, options.env ?? process.env);
  if (!launch) return false;
  return await new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnProcess(launch.command, [...(options.argsPrefix ?? []), ...args], {
        stdio: ["ignore", "ignore", "ignore"],
        env: externalLaunchEnv(options.env ?? process.env, launch.runtimeBin),
        detached: processGroup,
        windowsHide: true,
      });
    } catch {
      resolve(false);
      return;
    }
    let done = false;
    const finish = (result: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      terminateSubprocessTree(child, { force: true, processGroup });
      finish(false);
    }, timeoutMs);
    timer.unref();
    child.once("error", () => finish(false));
    child.once("close", (code) => finish(code === 0));
  });
}

const existingExecutable = (candidate: string): string | null => {
  if (!isAbsolute(candidate) || !existsSync(candidate)) return null;
  try {
    const resolved = realpathSync(candidate);
    const metadata = statSync(resolved);
    if (!metadata.isFile()) return null;
    if (platform() !== "win32" && (metadata.mode & 0o111) === 0) return null;
    // Execute the checked target, not a mutable symlink path that could be swapped after validation.
    return resolved;
  } catch {
    return null;
  }
};

const versionedCandidates = (root: string, suffix: string): string[] => {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => join(root, entry.name, suffix))
      .sort((left, right) => right.localeCompare(left, undefined, { numeric: true, sensitivity: "base" }))
      .slice(0, 128);
  } catch {
    return [];
  }
};

export interface ExternalCommandLaunch {
  command: string;
  runtimeBin: string;
}

const resolveExternalCommandLaunch = (
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  userHome = homedir(),
): ExternalCommandLaunch | null => {
  if (!command || /[\u0000-\u001f\u007f]/u.test(command)) return null;
  if (isAbsolute(command)) {
    const executable = existingExecutable(command);
    return executable ? { command: executable, runtimeBin: dirname(command) } : null;
  }
  if (command.includes("/") || command.includes("\\")) return null;

  const windows = platform() === "win32";
  const names = windows && !/\.(?:exe|cmd|bat)$/iu.test(command)
    ? [`${command}.exe`, `${command}.cmd`, `${command}.bat`, command]
    : [command];
  const candidates: string[] = [];
  for (const name of names) {
    candidates.push(
      join(userHome, ".local", "bin", name),
      join(userHome, ".volta", "bin", name),
      join(userHome, ".local", "share", "mise", "shims", name),
      join(userHome, ".asdf", "shims", name),
      join(userHome, ".bun", "bin", name),
      join(userHome, ".npm-global", "bin", name),
      join(userHome, ".local", "share", "pnpm", name),
      join(userHome, "Library", "pnpm", name),
    );
    candidates.push(...versionedCandidates(join(userHome, ".nvm", "versions", "node"), join("bin", name)));
    candidates.push(...versionedCandidates(join(userHome, ".fnm", "node-versions"), join("installation", "bin", name)));
    if (platform() === "darwin" && command === "codex") {
      // Official OpenAI desktop distributions may ship the same Codex App Server executable inside
      // an application bundle rather than installing a shell shim. Keep this list explicit and
      // resolve the checked target before execution; never scan arbitrary application resources.
      candidates.push(
        join("/Applications", "Codex.app", "Contents", "Resources", "codex"),
        join("/Applications", "ChatGPT.app", "Contents", "Resources", "codex"),
        join(userHome, "Applications", "Codex.app", "Contents", "Resources", "codex"),
        join(userHome, "Applications", "ChatGPT.app", "Contents", "Resources", "codex"),
      );
    }
    if (platform() === "darwin" && command === "wezterm") {
      // WezTerm's command shim is shipped beside wezterm-gui inside the signed app bundle. Resolve only
      // these documented application locations; never execute a project-local binary from PATH.
      candidates.push(
        join("/Applications", "WezTerm.app", "Contents", "MacOS", "wezterm"),
        join(userHome, "Applications", "WezTerm.app", "Contents", "MacOS", "wezterm"),
      );
    }
    if (windows) {
      const appData = env.APPDATA;
      const localAppData = env.LOCALAPPDATA;
      const programFiles = env.ProgramFiles;
      if (appData && isAbsolute(appData)) candidates.push(join(appData, "npm", name));
      if (localAppData && isAbsolute(localAppData)) candidates.push(join(localAppData, "pnpm", name));
      if (programFiles && isAbsolute(programFiles)) candidates.push(join(programFiles, "nodejs", name));
    } else {
      candidates.push(join("/opt/homebrew/bin", name), join("/usr/local/bin", name), join("/usr/bin", name));
    }
  }
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    const executable = existingExecutable(candidate);
    if (executable) return { command: executable, runtimeBin: dirname(candidate) };
  }
  return null;
};

const externalLaunchEnv = (source: NodeJS.ProcessEnv, runtimeBin: string): NodeJS.ProcessEnv => {
  const env = toolSubprocessEnv(source);
  const pathKey = Object.keys(env).find((candidate) => candidate.toUpperCase() === "PATH") ?? "PATH";
  const current = String(env[pathKey] ?? "");
  const comparable = (value: string): string => platform() === "win32" ? value.toLowerCase() : value;
  // A matching runtime directory later in PATH is not sufficient: an earlier legacy `node` can still
  // execute an NVM/FNM CLI's `#!/usr/bin/env node` shebang. Move the verified sibling runtime to the
  // front and de-duplicate it without mutating the parent environment.
  const runtimeKey = comparable(runtimeBin);
  const remaining = current
    .split(delimiter)
    .filter((entry) => entry && comparable(entry) !== runtimeKey);
  env[pathKey] = [runtimeBin, ...remaining].join(delimiter);
  return env;
};

/**
 * Resolve a user-installed coding-agent CLI without a login shell. Desktop launches commonly inherit a
 * minimal PATH, while NVM/FNM put tools below versioned directories. Only absolute, existing executables
 * from explicit or bounded install locations are accepted; PATH cannot select a project-local lookalike.
 */
export function resolveExternalCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  userHome = homedir(),
): string | null {
  return resolveExternalCommandLaunch(command, env, userHome)?.command ?? null;
}

export function resolveExternalCommandRuntime(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  userHome = homedir(),
): { command: string; env: NodeJS.ProcessEnv } | null {
  const launch = resolveExternalCommandLaunch(command, env, userHome);
  return launch ? { command: launch.command, env: externalLaunchEnv(env, launch.runtimeBin) } : null;
}

export async function probeExternalCommand(options: ExternalCommandOptions): Promise<{
  installed: boolean;
  version?: string;
  failed?: boolean;
}> {
  const timeoutMs = Math.max(250, Math.min(options.timeoutMs ?? 4_000, 15_000));
  const spawnProcess = options.spawnProcess ?? defaultSpawn;
  const processGroup = platform() !== "win32";
  const launch = resolveExternalCommandLaunch(options.command, options.env ?? process.env);
  if (!launch) return { installed: false };
  return await new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnProcess(launch.command, [...(options.argsPrefix ?? []), "--version"], {
        stdio: ["ignore", "pipe", "pipe"],
        env: externalLaunchEnv(options.env ?? process.env, launch.runtimeBin),
        detached: processGroup,
        windowsHide: true,
      });
    } catch {
      resolve({ installed: false });
      return;
    }
    let done = false;
    let out = "";
    let err = "";
    const finish = (value: { installed: boolean; version?: string; failed?: boolean }): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      terminateSubprocessTree(child, { force: true, processGroup });
      finish({ installed: true, failed: true });
    }, timeoutMs);
    timer.unref();
    child.stdout?.on("data", (chunk: Buffer) => {
      out = boundedAppend(out, chunk.toString(), 16 * 1024);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      err = boundedAppend(err, chunk.toString(), 16 * 1024);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ENOENT" ? { installed: false } : { installed: true, failed: true });
    });
    child.once("close", (code) => {
      const version = redactToolSubprocessOutput(out || err, options.env ?? process.env)
        .trim()
        .replace(/[\r\n]+/gu, " ")
        .slice(0, 120);
      finish(code === 0
        ? { installed: true, ...(version ? { version } : {}) }
        : { installed: true, failed: true, ...(version ? { version } : {}) });
    });
  });
}

export interface JsonlRpcSequenceOptions extends ExternalCommandOptions {
  requests: Array<{ id?: number; method: string; params?: Record<string, unknown> }>;
  resultId: number;
  maxOutputBytes?: number;
  /** Defaults to a private stdio App Server; Codex daemon clients use `app-server proxy`. */
  appServerArgs?: readonly string[];
}

export interface JsonlRpcRequest {
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

/** Sanitized provider RPC failure. The numeric code is safe for capability fallback; raw data stays local. */
export class ExternalJsonlRpcRequestError extends Error {
  constructor(readonly code: number, readonly runtimeFailureKind: ReturnType<typeof classifyRuntimeFailure> = "runtime_failed", readonly errorFirstLine?: string, readonly rpc?: RuntimeRpcDiagnostic) {
    super("external session adapter request failed");
    this.name = "ExternalJsonlRpcRequestError";
  }
}

/** Transport failure retains only a safe diagnostic; raw stderr never leaves its client. */
export class ExternalJsonlRpcTransportError extends Error {
  constructor(message: string, readonly runtimeFailureKind: ReturnType<typeof classifyRuntimeFailure>, readonly errorFirstLine?: string, readonly rpc?: RuntimeRpcDiagnostic) { super(message); }
}

export interface JsonlRpcClientOptions extends ExternalCommandOptions {
  /** Payload-free diagnostic hook after a request is written to the owned transport. */
  onRequestSent?: (method: string) => void;
  captureErrorFirstLine?: boolean;
  cwd?: string;
  signal?: AbortSignal;
  jsonRpcVersion?: "2.0";
  maxOutputBytes?: number;
  /** Defaults to a private stdio App Server; Codex daemon clients use `app-server proxy`. */
  appServerArgs?: readonly string[];
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  onClose?: (error: Error) => void;
  onSpawn?: () => void;
  onServerRequest?: (
    request: JsonlRpcRequest,
    reply: (result: unknown) => void,
    reject: (code: number, message: string) => void,
  ) => void;
}

interface PendingJsonlRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Long-lived, bounded JSONL client for one Codex App Server process. It deliberately exposes only JSON-RPC
 * request/notification mechanics; provider payload validation and redaction remain in the adapter. Every
 * pending request is rejected and the whole process group is stopped when the transport becomes invalid.
 */
export class JsonlRpcClient {
  private readonly exited: Promise<void>;
  private readonly child: ChildProcess;
  private readonly processGroup: boolean;
  private readonly requestTimeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly pending = new Map<number, PendingJsonlRequest>();
  private stderr = "";
  private processExit?: { code: number | null; signal?: string | null };
  /** Set once any RPC response arrives; before that, a non-zero exit is a startup failure. */
  private answered = false;
  private pendingText = "";
  private outputBytes = 0;
  private nextId = 1;
  private closed = false;

  private constructor(
    child: ChildProcess,
    processGroup: boolean,
    private readonly options: JsonlRpcClientOptions,
  ) {
    this.child = child;
    child.once("spawn", () => { try { options.onSpawn?.(); } catch { /* Diagnostic observer only. */ } });
    this.exited = new Promise(resolve => child.once("close", () => resolve()));
    this.processGroup = processGroup;
    this.requestTimeoutMs = Math.max(500, Math.min(options.timeoutMs ?? 30_000, 120_000));
    this.maxOutputBytes = Math.max(64 * 1024, Math.min(options.maxOutputBytes ?? 16 * 1024 * 1024, 64 * 1024 * 1024));
    options.signal?.addEventListener("abort", this.abort, { once: true });
    if (options.signal?.aborted) this.abort();
    child.stdout?.on("data", (chunk: Buffer) => this.consume(chunk));
    // Hold bounded native evidence locally, then expose only its redacted first line on failure.
    child.stderr?.on("data", (chunk: Buffer) => { if (options.captureErrorFirstLine) this.stderr = (this.stderr + chunk.toString()).slice(-65_536); });
    child.stdin?.on("error", () => this.fail("external session adapter input closed"));
    child.once("error", () => this.fail("external session adapter process failed"));
    child.once("exit", (code, signal) => { this.processExit = { code, signal }; });
    child.once("close", (code, signal) => {
      this.processExit = { code, signal };
      if (!this.closed) this.fail("external session adapter exited unexpectedly");
    });
  }

  private readonly abort = (): void => { this.fail("external session adapter aborted"); };

  static start(options: JsonlRpcClientOptions): JsonlRpcClient {
    if (options.signal?.aborted) throw new Error("external session adapter aborted");
    const spawnProcess = options.spawnProcess ?? defaultSpawn;
    const processGroup = platform() !== "win32";
    const launch = resolveExternalCommandLaunch(options.command, options.env ?? process.env);
    if (!launch) throw new Error("external session adapter command was not found");
    let child: ChildProcess;
    try {
      child = spawnProcess(launch.command, [
        ...(options.argsPrefix ?? []),
        ...(options.appServerArgs ?? ["app-server", "--stdio"]),
      ], {
        stdio: ["pipe", "pipe", "pipe"],
        env: externalLaunchEnv(options.env ?? process.env, launch.runtimeBin),
        detached: processGroup,
        windowsHide: true,
        ...(options.cwd && isAbsolute(options.cwd) ? { cwd: options.cwd } : {}),
      });
    } catch {
      throw new Error("external session adapter could not start");
    }
    const client = new JsonlRpcClient(child, processGroup, options);
    try { void Promise.resolve(options.onProcess?.(child, processGroup)).catch(() => client.close()); }
    catch { delete options.onClose; client.close(); throw new Error("Native process ownership could not be established"); }
    return client;
  }

  private write(value: unknown): void {
    if (this.closed || !this.child.stdin?.writable) throw new Error("external session adapter is closed");
    const message = this.options.jsonRpcVersion ? { jsonrpc: this.options.jsonRpcVersion, ...(value as object) } : value;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private consume(chunk: Buffer): void {
    if (this.closed) return;
    this.outputBytes += chunk.length;
    if (this.outputBytes > this.maxOutputBytes) {
      this.fail("external session adapter exceeded its output limit");
      return;
    }
    this.pendingText += chunk.toString();
    if (this.pendingText.length > this.maxOutputBytes) {
      this.fail("external session adapter returned an overlong JSONL frame");
      return;
    }
    let newline = this.pendingText.indexOf("\n");
    while (!this.closed && newline >= 0) {
      const line = this.pendingText.slice(0, newline).trim();
      this.pendingText = this.pendingText.slice(newline + 1);
      if (line) {
        try {
          this.onMessage(JSON.parse(line));
        } catch {
          this.fail("external session adapter returned invalid JSONL");
          return;
        }
      }
      newline = this.pendingText.indexOf("\n");
    }
  }

  private onMessage(value: unknown): void {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const record = value as Record<string, unknown>;
    if ((typeof record.id === "number" || typeof record.id === "string") && typeof record.method === "string") {
      const request: JsonlRpcRequest = {
        id: record.id,
        method: record.method,
        ...(record.params && typeof record.params === "object" && !Array.isArray(record.params)
          ? { params: record.params as Record<string, unknown> }
          : {}),
      };
      if (!this.options.onServerRequest) {
        this.replyError(request.id, -32601, "request is not supported by this client");
        return;
      }
      let answered = false;
      const reply = (result: unknown): void => {
        if (answered || this.closed) return;
        answered = true;
        this.write({ id: request.id, result });
      };
      const reject = (code: number, message: string): void => {
        if (answered || this.closed) return;
        answered = true;
        this.replyError(request.id, code, message);
      };
      try {
        this.options.onServerRequest(request, reply, reject);
      } catch {
        reject(-32603, "request handler failed");
      }
      return;
    }
    if (typeof record.id === "number") {
      const pending = this.pending.get(record.id);
      if (!pending) return;
      this.pending.delete(record.id);
      this.answered = true;
      clearTimeout(pending.timer);
      if (record.error && typeof record.error === "object" && !Array.isArray(record.error)) {
        const providerCode = (record.error as Record<string, unknown>).code;
        pending.reject(new ExternalJsonlRpcRequestError(
          typeof providerCode === "number" && Number.isSafeInteger(providerCode) ? providerCode : -32_000,
          classifyRuntimeFailure({ stderr: JSON.stringify(record.error).slice(0, 65_536) }),
          this.options.captureErrorFirstLine ? runtimeErrorFirstLine((record.error as Record<string, unknown>).message, this.options.env) : undefined,
          runtimeRpcDiagnostic({ rpcMethod: pending.method, rpcTimeoutMs: this.requestTimeoutMs }),
        ));
      }
      else pending.resolve(record.result);
      return;
    }
    if (typeof record.method === "string") {
      const params = record.params && typeof record.params === "object" && !Array.isArray(record.params)
        ? record.params as Record<string, unknown>
        : {};
      this.options.onNotification?.(record.method, params);
    }
  }

  private replyError(id: number | string, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  private fail(message: string, timedOutMethod?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.options.signal?.removeEventListener("abort", this.abort);
    const method = timedOutMethod ?? (this.pending.size === 1 ? this.pending.values().next().value?.method : undefined);
    const evidence = runtimeTransportErrorFirstLine(this.stderr, this.processExit, this.options.env, { beforeFirstResponse: !this.answered });
    // Exit evidence keeps stderr out of classification, except a pre-response startup reason.
    const startupStderr = !this.answered && !this.processExit?.signal && !!this.processExit && this.processExit.code !== 0
      && /\bERROR\b/iu.test(this.stderr.slice(-65_536));
    const error = new ExternalJsonlRpcTransportError(message, classifyRuntimeFailure({ stderr: this.processExit && !startupStderr ? "" : evidence,
      signal: this.processExit?.signal, timedOut: message.endsWith("timed out") }),
      this.options.captureErrorFirstLine ? evidence : undefined,
      runtimeRpcDiagnostic({ rpcMethod: method, rpcTimeoutMs: this.requestTimeoutMs }));
    this.stderr = "";
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    terminateSubprocessTree(this.child, { force: true, processGroup: this.processGroup });
    this.child.stdout?.destroy();
    this.child.stderr?.destroy();
    this.child.stdin?.destroy();
    this.options.onClose?.(error);
  }

  call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error("external session adapter is closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        // A provider may have accepted a turn even when its reply was lost. Once the request deadline
        // passes, the transport is no longer safe to reuse: terminate the owned process tree and reject
        // every in-flight request rather than leaving unobserved work running behind a live adapter.
        this.fail("external session adapter request timed out", method);
      }, this.requestTimeoutMs);
      timer.unref();
      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.write({ id, method, params });
        try { this.options.onRequestSent?.(method); } catch { /* Diagnostics never change delivery. */ }
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error("external session adapter request failed"));
      }
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.write({ method, params });
  }

  close(): void {
    this.fail("external session adapter closed");
  }

  /** Process completion, rather than logical cancellation, releases an owned execution lease. */
  async waitForClose(): Promise<void> { await this.exited; await this.options.drainProcess?.(); }

  /** Compatibility wrapper: physical exit and the shared drain hook are both mandatory. */
  async closeAndWait(): Promise<void> { this.close(); await this.waitForClose(); }
}

/**
 * Run a bounded JSONL request sequence against a short-lived local app-server process.
 * Notifications are ignored and no provider payload is logged. The process tree is always terminated after
 * the requested response, timeout, parse failure, or output overflow.
 */
export async function runJsonlRpcSequence<T>(options: JsonlRpcSequenceOptions): Promise<T> {
  const timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? 10_000, 30_000));
  const maxOutputBytes = Math.max(64 * 1024, Math.min(options.maxOutputBytes ?? 4 * 1024 * 1024, 16 * 1024 * 1024));
  const spawnProcess = options.spawnProcess ?? defaultSpawn;
  const processGroup = platform() !== "win32";
  const launch = resolveExternalCommandLaunch(options.command, options.env ?? process.env);
  if (!launch) throw new Error("external session adapter command was not found");

  return await new Promise<T>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnProcess(launch.command, [
        ...(options.argsPrefix ?? []),
        ...(options.appServerArgs ?? ["app-server", "--stdio"]),
      ], {
        stdio: ["pipe", "pipe", "pipe"],
        env: externalLaunchEnv(options.env ?? process.env, launch.runtimeBin),
        detached: processGroup,
        windowsHide: true,
      });
    } catch {
      reject(new Error("external session adapter could not start"));
      return;
    }

    let done = false;
    let pending = "";
    let outputBytes = 0;
    let stderr = "";
    let nextRequest = 0;
    const stop = (): void => {
      terminateSubprocessTree(child, { force: true, processGroup });
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();
    };
    const finish = (fn: () => void): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stop();
      fn();
    };
    const fail = (message: string): void => finish(() => reject(new Error(message)));
    const writeNext = (): void => {
      while (!done) {
        const request = options.requests[nextRequest++];
        if (!request) return;
        if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
          fail("external session adapter closed before completing its request");
          return;
        }
        try {
          child.stdin.write(`${JSON.stringify(request)}\n`, (error?: Error | null) => {
            if (error) fail("external session adapter closed before completing its request");
          });
        } catch {
          fail("external session adapter closed before completing its request");
          return;
        }
        // Notifications have no response. Flush any immediately following notification(s) and the next
        // request in one pass; otherwise the sequence would wait forever after `initialized`.
        if (request.id !== undefined) return;
      }
    };
    const onMessage = (message: unknown): void => {
      if (!message || typeof message !== "object" || Array.isArray(message)) return;
      const record = message as Record<string, unknown>;
      if (typeof record.id !== "number") return;
      if (record.error && typeof record.error === "object") {
        const providerCode = !Array.isArray(record.error)
          ? (record.error as Record<string, unknown>).code
          : undefined;
        finish(() => reject(new ExternalJsonlRpcRequestError(
          typeof providerCode === "number" && Number.isSafeInteger(providerCode) ? providerCode : -32_000,
        )));
        return;
      }
      if (record.id === options.resultId) {
        finish(() => resolve(record.result as T));
        return;
      }
      writeNext();
    };
    const consume = (chunk: string): void => {
      pending += chunk;
      if (pending.length > maxOutputBytes) {
        fail("external session adapter returned an overlong JSONL frame");
        return;
      }
      let newline = pending.indexOf("\n");
      while (!done && newline >= 0) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (line) {
          try {
            onMessage(JSON.parse(line));
          } catch {
            fail("external session adapter returned invalid JSONL");
            return;
          }
        }
        newline = pending.indexOf("\n");
      }
    };
    const timer = setTimeout(() => {
      fail("external session adapter timed out");
    }, timeoutMs);
    timer.unref();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (done) return;
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        fail("external session adapter exceeded its output limit");
        return;
      }
      consume(chunk.toString());
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = boundedAppend(stderr, chunk.toString(), 64 * 1024);
    });
    // A fast-exiting App Server can close its pipe between write() and its callback.
    // Writable emits EPIPE asynchronously even when write() itself did not throw.
    child.stdin?.on("error", () => fail("external session adapter closed before completing its request"));
    child.once("error", () => fail("external session adapter process failed"));
    child.once("close", (code) => {
      if (done) return;
      // Provider stderr can contain home paths, native session IDs, or configuration details. It is held
      // only for bounded draining and is intentionally never returned across Hara's protocol boundary.
      void stderr;
      fail(`external session adapter exited before replying (code ${code ?? "unknown"})`);
    });
    writeNext();
  });
}
