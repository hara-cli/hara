// external_agent — delegate a self-contained task to an EXTERNAL coding-agent CLI (Claude Code / Codex / OpenCode)
// running headless on the host, and return its final text. Inspired by openclaw's ACP subagent feature, but
// zero-dep: we drive each agent's native headless flag (`claude -p`, `codex exec`, `opencode run`) over node:child_process
// instead of the heavy ACP/acpx stack.
//
// Safety: kind:"exec" → inherits the loop's approval gate. It can read/write/run on the host, so it is the most
// privileged tool — and because fan-out sub-agents only get the read-only allow-list (READONLY_TOOLS), they
// never see this tool. Trust tiers (off|gated|full) gate the dangerous bypass/full-access sub-modes.
import type { ChildProcess } from "node:child_process";
import { platform } from "node:os";
import { StringDecoder } from "node:string_decoder";
import crossSpawn from "cross-spawn";
import { registerTool, type ToolContext } from "./registry.js";
import { capHeadTail } from "./builtin.js";
import { loadConfig } from "../config.js";
import type { SandboxMode } from "../sandbox.js";
import { HARA_CODE_RUNTIME_UNAVAILABLE_MESSAGE, resolveHaraCodeRuntime } from "../opencode-runtime.js";
import { CLAUDE_STRUCTURED_OUTPUT_LIMIT, claudeFirstMessage, parseClaudeCliOutput } from "../agent-runtime/claude-cli.js";
import {
  createBoundedToolNoticeEmitter,
  createToolOutputLineRedactor,
  redactToolSubprocessOutput,
  terminateSubprocessTree,
  toolSubprocessEnv,
} from "../security/subprocess-env.js";

export type Trust = "off" | "gated" | "full";

export interface ExternalArgvOpts {
  cwd: string;
  model?: string;
  sandbox: SandboxMode;
  trust: Trust;
}

export interface ExternalSpawnSpec {
  cmd: string;
  args: string[];
  /** Invocation-only policy. It is merged after Hara scrubs inherited secret/injection variables. */
  env?: Record<string, string>;
}

/** OpenCode is a provider-neutral coding runtime, not an OS sandbox. Keep Hara's outer approval as the
 * authority and overlay a deterministic, fail-closed permission set for every gated invocation. The
 * wildcard must remain first: OpenCode evaluates the last matching rule, so explicit capabilities below
 * override the fallback without allowing a user config to silently broaden this run. */
function openCodePermissionOverlay(o: ExternalArgvOpts): Record<string, unknown> {
  if (o.trust === "full") return { "*": "allow" };
  const canEdit = o.sandbox === "workspace-write";
  return {
    "*": "deny",
    read: "allow",
    glob: "allow",
    grep: "allow",
    list: "allow",
    lsp: "allow",
    todoread: "allow",
    todowrite: "allow",
    edit: canEdit ? "allow" : "deny",
    bash: "deny",
    task: "deny",
    external_directory: "deny",
    webfetch: "deny",
    websearch: "deny",
    question: "deny",
  };
}

/** Pure: build the spawn (cmd, args) for a backend, or null if unknown. Maps hara's sandbox/trust → the agent's
 *  own permission flags; the dangerous bypass/full-access modes are only reachable at trust "full". */
export function buildExternalArgv(backend: string, task: string, o: ExternalArgvOpts): ExternalSpawnSpec | null {
  if (backend === "claude") {
    const mode = o.trust === "full" ? "bypassPermissions" : o.sandbox === "workspace-write" ? "acceptEdits" : "plan";
    return { cmd: "claude", args: ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      ...(o.model ? [`--model=${o.model}`] : []), "--permission-mode", mode] };
  }
  if (backend === "codex") {
    const sb = o.trust === "full" ? "danger-full-access" : o.sandbox === "workspace-write" ? "workspace-write" : "read-only";
    return { cmd: "codex", args: ["exec", task, "--cd", o.cwd, ...(o.model ? ["-m", o.model] : []), "--sandbox", sb] };
  }
  if (backend === "opencode") {
    const runtime = resolveHaraCodeRuntime();
    if (!runtime.available) return null;
    const agent = o.trust === "full" || o.sandbox === "workspace-write" ? "build" : "plan";
    return {
      cmd: runtime.command,
      args: [
        "--pure",
        "run",
        "--dir",
        o.cwd,
        "--agent",
        agent,
        ...(o.model ? ["--model", o.model] : []),
        ...(o.trust === "full" ? ["--auto"] : []),
        "--",
        task,
      ],
      env: {
        OPENCODE_PERMISSION: JSON.stringify(openCodePermissionOverlay(o)),
      },
    };
  }
  return null;
}

// Preserve the established native-runtime preference when Hara is asked to choose automatically.
const BUILTIN_BACKENDS = ["claude", "codex", "opencode"];
const EXTERNAL_CAPTURE_PER_STREAM = 2 * 1024 * 1024;
const EXTERNAL_OUTPUT_KILL_LIMIT = 4 * 1024 * 1024;

export function appendBoundedExternalOutput(current: string, chunk: string, limit = EXTERNAL_CAPTURE_PER_STREAM): string {
  if (!Number.isSafeInteger(limit) || limit < 1) return "";
  const combined = current + chunk;
  if (combined.length <= limit) return combined;
  const marker = "\n…[external output truncated]…\n";
  const retained = Math.max(0, limit - marker.length);
  const head = Math.floor(retained / 4);
  const tail = retained - head;
  return combined.slice(0, head) + marker.slice(0, limit - head - tail) + (tail ? combined.slice(-tail) : "");
}

/** Probe a CLI's availability via `<bin> --version`. Successful probes are cached only for the current PATH;
 * misses are deliberately not cached because Desktop can install a CLI while its Serve process stays alive. */
const availCache = new Set<string>();
async function available(bin: string, signal?: AbortSignal): Promise<boolean> {
  // PATH can legitimately change in a long-running Serve process (for example after the user installs an
  // agent CLI or Desktop refreshes its launch environment). A bin-only cache would keep a stale "missing"
  // result forever and also makes concurrent isolated-path tests order-dependent.
  const cacheKey = `${bin}\0${process.env.PATH ?? ""}`;
  if (availCache.has(cacheKey)) return true;
  if (signal?.aborted) throw new Error("external agent interrupted before availability probe");
  const ok = await new Promise<boolean>((resolve, reject) => {
    const processGroup = platform() !== "win32";
    let child: ChildProcess;
    try {
      child = crossSpawn(bin, ["--version"], {
        stdio: "ignore",
        env: toolSubprocessEnv(),
        detached: processGroup,
      });
    } catch {
      resolve(false);
      return;
    }
    let done = false;
    let aborted = false;
    let stopping = false;
    let fallback: NodeJS.Timeout | undefined;
    const settle = (value: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (fallback) clearTimeout(fallback);
      signal?.removeEventListener("abort", abortProbe);
      if (aborted) reject(new Error("external agent interrupted during availability probe"));
      else resolve(value);
    };
    const stop = (fromAbort: boolean): void => {
      if (done || stopping) return;
      stopping = true;
      aborted = fromAbort;
      terminateSubprocessTree(child, { force: true, processGroup });
      fallback = setTimeout(() => settle(false), 750);
    };
    const abortProbe = (): void => stop(true);
    const timer = setTimeout(() => stop(false), 5_000);
    signal?.addEventListener("abort", abortProbe, { once: true });
    if (signal?.aborted) abortProbe();
    child.once("error", () => settle(false));
    child.once("close", (code) => settle(code === 0));
  });
  if (ok) availCache.add(cacheKey);
  return ok;
}

function resolveTrust(): Trust {
  const cfg = loadConfig() as any;
  const v = (process.env.HARA_EXTERNAL_AGENT_TRUST ?? cfg.externalAgentTrust ?? "gated") as Trust;
  return v === "off" || v === "full" ? v : "gated";
}

registerTool({
  name: "external_agent",
  description:
    "Delegate a self-contained coding task to an EXTERNAL agent CLI — `claude` (Claude Code), `codex`, or provider-neutral `opencode` — " +
    "running headless in the current directory, and return its result. Use for heavy, isolated work you want " +
    "another agent to own end-to-end. It can read/write/run on the host, so it's gated by approval. " +
    "Args: task (required), backend (claude|codex|opencode; default = first installed), model (optional; OpenCode uses provider/model).",
  kind: "exec", // → approval gate; never exposed to read-only fan-out sub-agents
  visibility: "deferred",
  requiresProjectWorkspace: true,
  trustBoundary: "external",
  input_schema: {
    type: "object",
    properties: {
      task: { type: "string", description: "the self-contained task for the external agent" },
      backend: { type: "string", description: "claude | codex | built-in provider-neutral code runtime (default: first available)" },
      model: { type: "string", description: "optional model id override for the external agent" },
      timeout_ms: { type: "number", description: "hard cap in ms (default 600000, max 1800000)" },
    },
    required: ["task"],
  },
  async run(input: any, ctx: ToolContext): Promise<string> {
    if (ctx.signal?.aborted) return "[external agent] interrupted before start by agent run deadline or cancellation";
    if (!ctx.ask && process.env.HARA_ALLOW_TRUSTED_EXTENSIONS !== "1") {
      return (
        "Blocked: external_agent runs another host coding agent outside Hara's protected-file boundary. " +
        "Use it interactively after approval, or restart with HARA_ALLOW_TRUSTED_EXTENSIONS=1 only after reviewing that agent."
      );
    }
    const trust = resolveTrust();
    if (trust === "off") return "external_agent is disabled (set externalAgentTrust to gated|full, or HARA_EXTERNAL_AGENT_TRUST).";
    const task = typeof input.task === "string" ? input.task.trim() : "";
    if (!task) return "external_agent needs a non-empty `task`.";

    const requestedBackend = String(input.backend ?? "").trim();
    if (requestedBackend && !BUILTIN_BACKENDS.includes(requestedBackend)) {
      return `Unknown backend '${requestedBackend}'. Supported: ${BUILTIN_BACKENDS.join(", ")}.`;
    }
    // An explicit choice must not wait for an unrelated CLI's slow or broken `--version` command.
    // Discovery still probes all built-ins concurrently only when the caller asks Hara to choose.
    const candidates = requestedBackend ? [requestedBackend] : BUILTIN_BACKENDS;
    const runtime = candidates.includes("opencode") ? resolveHaraCodeRuntime() : undefined;
    const commands = candidates.map((candidate) => candidate === "opencode"
      ? runtime?.available ? runtime.command : undefined : candidate);
    const availability = await Promise.all(commands.map((command) => command ? available(command, ctx.signal) : false));
    if (ctx.signal?.aborted) return "[external agent] interrupted before start by agent run deadline or cancellation";
    const installed = candidates.filter((_candidate, index) => availability[index]);
    const backend = requestedBackend || installed[0] || "";
    if (!backend) return `Unknown backend '(none)'. Supported: ${BUILTIN_BACKENDS.join(", ")}.`;
    // Misses stay uncached across calls so Desktop notices a later installation, but this invocation has
    // already probed its candidate set. Reuse that result instead of repeating a five-second miss.
    if (!availability[candidates.indexOf(backend)]) {
      return requestedBackend
        ? backend === "opencode"
          ? HARA_CODE_RUNTIME_UNAVAILABLE_MESSAGE
          : `'${backend}' CLI not found on PATH. Other external-agent CLIs were not probed because you explicitly selected ${backend}.`
        : `'${backend}' coding runtime is unavailable. Available runtimes: ${installed.join(", ") || "none"}.`;
    }
    if (ctx.signal?.aborted) return "[external agent] interrupted before start by agent run deadline or cancellation";

    const built = buildExternalArgv(backend, task, { cwd: ctx.cwd, model: input.model ? String(input.model) : undefined, sandbox: ctx.sandbox ?? "off", trust });
    if (!built) return backend === "opencode" ? HARA_CODE_RUNTIME_UNAVAILABLE_MESSAGE : `Unknown backend '${backend}'.`;
    const timeout = Math.min(Math.max(30_000, Number(input.timeout_ms) || 600_000), 1_800_000);
    const firstMessage = backend === "claude" ? claudeFirstMessage(task) : undefined;
    const outputLimit = firstMessage ? CLAUDE_STRUCTURED_OUTPUT_LIMIT : EXTERNAL_OUTPUT_KILL_LIMIT;

    return await new Promise<string>((resolve) => {
      const processGroup = platform() !== "win32";
      let child: ChildProcess;
      try {
        child = crossSpawn(built.cmd, built.args, {
          cwd: ctx.cwd,
          env: toolSubprocessEnv(process.env, built.env),
          detached: processGroup,
        });
      } catch (error) {
        resolve(firstMessage ? "[claude] failed to start" :
          redactToolSubprocessOutput(`[${backend}] failed to start: ${error instanceof Error ? error.message : String(error)}`));
        return;
      }
      const structuredOutput = firstMessage ? new StringDecoder("utf8") : undefined;
      let inputFlushed = !firstMessage;
      let out = "";
      let err = "";
      let outputBytes = 0;
      let done = false;
      let stoppingReason: string | null = null;
      let forceIssued = false;
      let closeBeforeForce = false;
      let cancelTermination: ((cancelForce?: boolean) => void) | undefined;
      const liveNotice = ctx.ui && !firstMessage
        ? createBoundedToolNoticeEmitter((line) => ctx.ui!.notice(line.replace(/\r?\n$/, "")))
        : null;
      const liveOut = liveNotice ? createToolOutputLineRedactor(liveNotice) : null;
      const liveErr = liveNotice ? createToolOutputLineRedactor(liveNotice) : null;
      const finish = (s: string): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", abortRun);
        // A stopped tree must still receive its scheduled group KILL even if the direct shell closed first.
        // The default cancellation removes only the wall-clock fallback, not the force timer.
        cancelTermination?.();
        liveOut?.flush();
        liveErr?.flush();
        resolve(capHeadTail(redactToolSubprocessOutput(s)));
      };
      const stoppedText = (): string => {
        if (firstMessage) return stoppingReason ?? "[claude] stopped";
        const text = out.trim() || "(external agent produced no output)";
        return `${stoppingReason}\n${text}${err ? `\n[stderr]\n${err.trim()}` : ""}`;
      };
      const stopTree = (reason: string): void => {
        if (done || stoppingReason) return;
        stoppingReason = reason;
        cancelTermination = terminateSubprocessTree(child, {
          processGroup,
          graceMs: 2_000,
          fallbackMs: 3_000,
          onForce: () => {
            forceIssued = true;
            if (closeBeforeForce) finish(stoppedText());
          },
          onFallback: () => {
            // A deliberately daemonized descendant may retain the pipes after escaping the owned group.
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish(stoppedText());
          },
        });
      };
      const timer = setTimeout(() => {
        stopTree(`[${backend}] timed out after ${timeout}ms`);
      }, timeout);
      const abortRun = (): void => stopTree(`[${backend}] interrupted by agent run deadline or cancellation`);
      ctx.signal?.addEventListener("abort", abortRun, { once: true });
      if (ctx.signal?.aborted) abortRun();
      const stdinFailed = (): void => {
        if (firstMessage) stopTree("[claude] failed to send the first message");
      };
      child.stdin?.on("error", stdinFailed);
      const captureOutput = (bytes: number): boolean => {
        outputBytes += bytes;
        if (outputBytes <= outputLimit) return true;
        stopTree(`[${backend}] stopped after exceeding ${outputLimit} output bytes`);
        return false;
      };
      child.stdout?.on("data", (d: Buffer) => {
        if (done || stoppingReason) return;
        if (structuredOutput) {
          if (captureOutput(d.length)) out += structuredOutput.write(d);
          return;
        }
        const text = d.toString();
        out = appendBoundedExternalOutput(out, text);
        liveOut?.push(text);
        captureOutput(d.length);
      });
      child.stderr?.on("data", (d: Buffer) => {
        if (done || stoppingReason) return;
        if (!firstMessage) {
          const text = d.toString();
          err = appendBoundedExternalOutput(err, text);
          liveErr?.push(text);
        }
        captureOutput(d.length);
      });
      child.on("error", (e) => {
        if (stoppingReason && !forceIssued) {
          closeBeforeForce = true;
          return;
        }
        finish(stoppingReason ? stoppedText()
          : firstMessage ? "[claude] failed to start" : `[${backend}] failed to start: ${e.message} (is it installed?)`);
      });
      child.on("close", (code) => {
        if (stoppingReason) {
          if (!forceIssued) {
            closeBeforeForce = true;
            return;
          }
          finish(stoppedText());
          return;
        }
        if (firstMessage && structuredOutput) {
          if (!inputFlushed) {
            finish("[claude] failed to send the first message");
            return;
          }
          const result = code === 0 ? parseClaudeCliOutput(out + structuredOutput.end(), undefined, { firstMessageId: firstMessage.id }) : null;
          finish(result?.ok ? result.text.trim() || "(external agent produced no output)" : "[claude] did not return a valid result");
          return;
        }
        const text = out.trim() || "(external agent produced no output)";
        finish(code === 0 ? text : `[${backend} exit ${code}]\n${text}${err ? `\n[stderr]\n${err.trim()}` : ""}`);
      });
      if (firstMessage) {
        if (stoppingReason) {
          child.stdin?.destroy();
        } else if (!child.stdin?.writable || child.stdin.destroyed) {
          stdinFailed();
        } else {
          try {
            child.stdin.end(firstMessage.frame, (error?: Error | null) => {
              if (error) stdinFailed();
              else inputFlushed = true;
            });
          } catch { stdinFailed(); }
        }
      } else {
        child.stdin?.end();
      }
    });
  },
});
