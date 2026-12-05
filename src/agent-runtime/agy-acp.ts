import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import {
  ExternalJsonlRpcRequestError,
  ExternalJsonlRpcTransportError,
  JsonlRpcClient,
  type ExternalCommandOptions,
} from "../external-sessions/process.js";
import { classifyRuntimeFailure } from "./failure-diagnostics.js";
import { isForbiddenNativeTool } from "./expanded-protocol.js";
import type { AgyToolRefusalReason } from "./failure-envelope.js";
import type { RuntimePermissionTier } from "./execution-policy.js";

/**
 * macOS Antigravity (`agy acp`) bounded single-turn ACP driver (Slice 1).
 *
 * Security invariants (Jeff 2026-12-03 & 2026-12-04 decisions):
 * - Never advertises Host fs/terminal capabilities; rejects non-permission server RPCs (-32601).
 * - Never passes --dangerously-skip-permissions; native permission prompts flow through Hara policy.
 * - Never passes MCP servers containing headers/env/URL credentials (agy persists session metadata to SQLite/pb).
 * - Separates first-event deadline from overall turn deadline and drains the subprocess on exit/abort/timeout.
 */

const object = (value: unknown): Record<string, any> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;

const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_.:/-]{1,128}$/.test(value);

export const AGY_ACP_ARGS = Object.freeze([
  "acp",
  "--stdio",
  "--sandbox",
  "--disable-telemetry",
  "--include-default-customizations=false",
]);

export interface AgyMcpServerSpec {
  name: string;
  url?: string;
  command?: string;
  headers?: ReadonlyArray<{ name: string; value: string }>;
  env?: Record<string, string>;
}

export interface AgyPermissionRequestContext {
  sessionId: string;
  toolCallId?: string;
  toolName: string;
  title: string;
  paths: readonly string[];
  allowOnceOptionId: string | null;
}

export interface AgyAcpTurnOptions {
  launch: ExternalCommandOptions & { args?: readonly string[] };
  cwd: string;
  authorizedRoots: readonly string[];
  prompt: string;
  tier: RuntimePermissionTier;
  /** Optional model ID applied via ACP session/set_config_option; omitted or "default" keeps CLI default. */
  model?: string | null;
  /** Must not carry headers/env/URL credentials because agy stores session metadata in local DB. */
  mcpServers?: readonly AgyMcpServerSpec[];
  signal?: AbortSignal;
  /** Deadline from session/prompt start until the first verified session/update arrives. */
  firstEventTimeoutMs: number;
  /** Overall wall-clock deadline covering initialize + session/new + session/prompt. */
  turnTimeoutMs: number;
  onSpawn?: () => void;
  /** Receives each verified session/update object for live-trace / stage-observer projection. */
  onVerifiedUpdate?: (update: Record<string, unknown>) => void;
  /** Optional Hara approval hook for native permission requests that pass policy/root checks. */
  onPermissionRequest?: (request: AgyPermissionRequestContext) => boolean | Promise<boolean>;
  assertCurrent?: () => void;
}

export interface AgyAcpTurnResult {
  ok: boolean;
  text: string;
  sessionId: string | null;
  agentVersion: string | null;
  authMethods: string[];
  timedOut: boolean;
  errorCode?: string;
  admissionReason?: AgyToolRefusalReason;
  errorFirstLine?: string;
}

/** Refuse any MCP entry carrying credentials/headers/env because agy persists session mcpServers to DB. */
export function assertNoAgyMcpCredentials(servers: readonly AgyMcpServerSpec[] | undefined): void {
  if (!servers?.length) return;
  for (const server of servers) {
    if (server.headers && server.headers.length > 0) throw new Error("mcp_credentials_forbidden");
    if (server.env && Object.keys(server.env).length > 0) throw new Error("mcp_credentials_forbidden");
    if (server.url && /:\/\/[^/@]+@|[?&](?:token|key|secret|auth)=/i.test(server.url)) {
      throw new Error("mcp_credentials_forbidden");
    }
  }
}

/** Match Gemini/Cursor NFKC @-reference refusal gate (546f5012): reject any NFKC '@' in prompt before spawn. */
export function hasAgyAtReference(prompt: string): boolean {
  return prompt.normalize("NFKC").includes("@");
}

function canonicalPath(target: string): string {
  const abs = resolve(target);
  try {
    return realpathSync(abs);
  } catch {
    let cur = dirname(abs);
    while (cur !== dirname(cur) && !existsSync(cur)) cur = dirname(cur);
    if (existsSync(cur)) {
      try {
        return resolve(realpathSync(cur), relative(cur, abs));
      } catch {
        return abs;
      }
    }
    return abs;
  }
}

export function isPathWithinAuthorizedRoots(candidate: string, baseCwd: string, authorizedRoots: readonly string[]): boolean {
  if (typeof candidate !== "string" || !candidate.trim() || /[\0\r\n]/.test(candidate)) return false;
  const resolvedCandidate = canonicalPath(isAbsolute(candidate) ? candidate : resolve(baseCwd, candidate));
  for (const root of authorizedRoots) {
    if (!root || !isAbsolute(root)) continue;
    const resolvedRoot = canonicalPath(root);
    const rel = relative(resolvedRoot, resolvedCandidate);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return true;
  }
  return false;
}

const PATH_PARAM_KEYS = [
  "path", "filePath", "file_path", "targetPath", "target_path",
  "directory", "dir", "cwd", "AbsolutePath", "TargetFile", "DirectoryPath",
];

function extractCandidatePaths(rawInput: Record<string, any> | null, locations?: unknown): string[] {
  const out: string[] = [];
  if (rawInput) {
    for (const key of PATH_PARAM_KEYS) {
      const value = rawInput[key];
      if (typeof value === "string" && value.trim()) out.push(value);
    }
    if (Array.isArray(rawInput.paths)) {
      for (const item of rawInput.paths) {
        if (typeof item === "string" && item.trim()) out.push(item);
      }
    }
  }
  if (Array.isArray(locations)) {
    for (const loc of locations) {
      const p = object(loc)?.path;
      if (typeof p === "string" && p.trim()) out.push(p);
    }
  }
  return out;
}

// Only classify names that the unchanged native-tool guard has already refused.
function forbiddenReason(...names: unknown[]): AgyToolRefusalReason | undefined {
  const forbidden = names.filter(isForbiddenNativeTool);
  if (!forbidden.length) return undefined;
  return forbidden.some(name => typeof name === "string" && /^(?:cron|schedule|wakeup|background|spawnbackground|startbackground|persistentagent)/.test(name.toLowerCase().replace(/[^a-z0-9]/g, "")))
    ? "agy_native_scheduler_forbidden" : "agy_native_tool_forbidden";
}

function isAuthRequiredRpcError(error: unknown): boolean {
  if (error instanceof ExternalJsonlRpcRequestError) {
    if (error.code === -32000) return true;
    if (/authentication required|not logged in|unauthorized/i.test(error.message)) return true;
  }
  return error instanceof Error && /authentication required/i.test(error.message);
}

/** Run one bounded Antigravity ACP turn with separate first-event and turn deadlines. */
export async function runAgyAcpTurn(options: AgyAcpTurnOptions): Promise<AgyAcpTurnResult> {
  let agentVersion: string | null = null;
  let authMethods: string[] = [];
  let sessionId: string | null = null;

  try {
    assertNoAgyMcpCredentials(options.mcpServers);
  } catch (error) {
    return {
      ok: false, text: "", sessionId: null, agentVersion: null, authMethods: [], timedOut: false,
      errorCode: error instanceof Error ? error.message : "mcp_credentials_forbidden",
    };
  }

  if (hasAgyAtReference(options.prompt)) {
    return {
      ok: false, text: "", sessionId: null, agentVersion: null, authMethods: [], timedOut: false,
      errorCode: "prompt_reference_refused",
    };
  }

  if (!isPathWithinAuthorizedRoots(options.cwd, options.cwd, options.authorizedRoots)) {
    return {
      ok: false, text: "", sessionId: null, agentVersion: null, authMethods: [], timedOut: false,
      errorCode: "runtime_permission_denied",
    };
  }

  if (options.signal?.aborted) {
    return {
      ok: false, text: "", sessionId: null, agentVersion: null, authMethods: [], timedOut: false,
      errorCode: "interrupted",
    };
  }

  let client: JsonlRpcClient | undefined;
  let active = false;
  let text = "";
  let totalBytes = 0;
  let sawFirstEvent = false;
  let failureCode: string | null = null;
  let failureReason: AgyToolRefusalReason | undefined;
  let firstEventExpired = false;
  let turnExpired = false;

  const pendingTools = new Set<string>();
  const knownTools = new Map<string, string>();
  const permissionReplies = new Map<string, { fingerprint: string; result: Record<string, unknown> }>();

  let firstEventTimer: ReturnType<typeof setTimeout> | undefined;
  const clearFirstEventTimer = () => {
    if (firstEventTimer) {
      clearTimeout(firstEventTimer);
      firstEventTimer = undefined;
    }
  };

  const abortWith = (code: string, reason?: AgyToolRefusalReason) => {
    if (!failureCode) { failureCode = code; failureReason = reason; }
    clearFirstEventTimer();
    client?.close();
  };

  const turnTimer = setTimeout(() => {
    turnExpired = true;
    abortWith("turn_timeout");
  }, Math.max(50, options.turnTimeoutMs));
  turnTimer.unref();

  const onAbort = () => {
    clearFirstEventTimer();
    if (client && sessionId && active) {
      try { client.notify("session/cancel", { sessionId }); } catch { /* best-effort cancel */ }
    }
    abortWith("interrupted");
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const assertCurrent = () => options.assertCurrent?.();

  try {
    assertCurrent();
    const args = options.launch.args ?? AGY_ACP_ARGS;
    client = JsonlRpcClient.start({
      ...options.launch,
      cwd: options.cwd,
      appServerArgs: args,
      jsonRpcVersion: "2.0",
      captureErrorFirstLine: true,
      signal: options.signal,
      timeoutMs: Math.max(50, options.turnTimeoutMs),
      maxOutputBytes: 4 * 1024 * 1024,
      onSpawn: options.onSpawn,
      onNotification(method, params) {
        if (method !== "session/update") return;
        const update = object(params?.update);
        if (!update) { abortWith("runtime_failed"); return; }
        const kind = update.sessionUpdate;
        if (!["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(kind)) return;
        if (!active || !sessionId || params?.sessionId !== sessionId || options.signal?.aborted) {
          abortWith("runtime_protocol_violation");
          return;
        }
        try {
          assertCurrent();
          if (!sawFirstEvent) {
            sawFirstEvent = true;
            clearFirstEventTimer();
          }
          if (kind === "agent_message_chunk") {
            if (update.content?.type === "text" && typeof update.content.text === "string" && update.content.text.length > 0) {
              text += update.content.text;
              totalBytes += Buffer.byteLength(update.content.text);
              if (totalBytes > 4 * 1024 * 1024 || text.length > 512 * 1024) throw new Error("runtime_failed");
            }
          } else if (kind === "tool_call" || kind === "tool_call_update") {
            const id = update.toolCallId;
            if (!identifier(id) || knownTools.size >= 1024) throw new Error("runtime_failed");
            if (kind === "tool_call") {
              if (knownTools.has(id) || typeof update.title !== "string") throw new Error("runtime_failed");
              const toolName = update.title.split(/[ (]/, 1)[0] || "native_tool";
              const forbidden = forbiddenReason(update.title, toolName);
              if (forbidden) { abortWith("runtime_permission_denied", forbidden); return; }
              const paths = extractCandidatePaths(object(update.rawInput), update.locations);
              for (const candidate of paths) {
                if (!isPathWithinAuthorizedRoots(candidate, options.cwd, options.authorizedRoots)) {
                  abortWith("runtime_permission_denied", "agy_resource_out_of_scope"); return;
                }
              }
              knownTools.set(id, toolName);
              pendingTools.add(id);
            } else {
              if (!knownTools.has(id)) throw new Error("runtime_failed");
              if (update.status === "completed" || update.status === "failed") {
                if (!pendingTools.delete(id)) throw new Error("runtime_failed");
              }
            }
          }
          options.onVerifiedUpdate?.(update);
        } catch (err) {
          abortWith(err instanceof Error ? err.message : "runtime_failed");
        }
      },
      onServerRequest(request, reply, reject) {
        if (request.method !== "session/request_permission") {
          reject(-32601, "Unsupported client method");
          return;
        }
        const params = object(request.params);
        const call = object(params?.toolCall);
        const reqKey = JSON.stringify(request.id);
        const fingerprint = JSON.stringify(params);

        if (!active || !sessionId || params?.sessionId !== sessionId || options.signal?.aborted) {
          reply({ outcome: { outcome: "cancelled" } });
          return;
        }
        try {
          assertCurrent();
          const prior = permissionReplies.get(reqKey);
          if (prior) {
            if (prior.fingerprint !== fingerprint) throw new Error("runtime_failed");
            reply(prior.result);
            return;
          }
          if (permissionReplies.size >= 64) throw new Error("runtime_failed");

          const deny = (reason?: AgyToolRefusalReason) => {
            const cancelled = { outcome: { outcome: "cancelled" } };
            permissionReplies.set(reqKey, { fingerprint, result: cancelled });
            reply(cancelled);
            abortWith("runtime_permission_denied", reason);
          };

          const forbidden = call && forbiddenReason(call.title, call.name);
          if (options.tier !== "full-protected") { deny(forbidden || "agy_controlled_permission_cancelled"); return; }
          if (!call || forbidden) { deny(forbidden || undefined); return; }

          const candidatePaths = extractCandidatePaths(object(call.rawInput), call.locations);
          for (const candidate of candidatePaths) {
            if (!isPathWithinAuthorizedRoots(candidate, options.cwd, options.authorizedRoots)) { deny("agy_resource_out_of_scope"); return; }
          }

          const allowOnce = Array.isArray(params?.options)
            ? params.options.find((item: any) => item?.kind === "allow_once" && identifier(item.optionId))
            : null;
          const allowOnceOptionId = allowOnce ? String(allowOnce.optionId) : null;
          const title = typeof call.title === "string" ? call.title : String(call.name ?? "native_tool");
          const toolName = title.split(/[ (]/, 1)[0] || "native_tool";

          const finalize = (approved: boolean) => {
            if (!active || options.signal?.aborted) {
              reply({ outcome: { outcome: "cancelled" } });
              return;
            }
            const result = approved && allowOnceOptionId
              ? { outcome: { outcome: "selected", optionId: allowOnceOptionId } }
              : { outcome: { outcome: "cancelled" } };
            permissionReplies.set(reqKey, { fingerprint, result });
            reply(result);
            if (!approved) abortWith("runtime_permission_denied", "agy_permission_cancelled");
          };

          if (options.onPermissionRequest) {
            Promise.resolve(options.onPermissionRequest({
              sessionId,
              ...(typeof call.toolCallId === "string" ? { toolCallId: call.toolCallId } : {}),
              toolName,
              title,
              paths: candidatePaths,
              allowOnceOptionId,
            })).then(finalize, () => deny("agy_permission_cancelled"));
            return;
          }
          finalize(Boolean(allowOnceOptionId));
        } catch {
          reject(-32602, "Permission request unavailable");
          abortWith("runtime_permission_denied");
        }
      },
    });

    const initialized = object(
      await client.call("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "hara", version: "1" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }),
    );
    if (initialized?.protocolVersion !== 1 || typeof initialized?.agentInfo?.name !== "string" || !/Antigravity/i.test(initialized.agentInfo.name)) {
      throw new Error("version_incompatible");
    }
    agentVersion = typeof initialized.agentInfo.version === "string" ? initialized.agentInfo.version : null;
    authMethods = Array.isArray(initialized.authMethods)
      ? initialized.authMethods.map((m: any) => (typeof m?.id === "string" ? m.id : "")).filter(Boolean)
      : [];
    assertCurrent();

    const session = object(
      await client.call("session/new", {
        cwd: options.cwd,
        mcpServers: (options.mcpServers ?? []).map((s) => ({
          name: s.name,
          ...(s.url ? { type: "http", url: s.url } : {}),
          ...(s.command ? { command: s.command } : {}),
        })),
      }),
    );
    if (!identifier(session?.sessionId)) throw new Error("version_incompatible");
    sessionId = session.sessionId;
    assertCurrent();

    const selectedModel = typeof options.model === "string" ? options.model.trim() : "";
    if (selectedModel && selectedModel !== "default") {
      try {
        await client.call("session/set_config_option", {
          sessionId,
          configId: "model",
          value: selectedModel,
        });
      } catch (error) {
        if (error instanceof ExternalJsonlRpcRequestError && error.code === -32602) {
          throw new Error("invalid_model");
        }
        throw error;
      }
      assertCurrent();
    }
    active = true;

    firstEventTimer = setTimeout(() => {
      if (!sawFirstEvent) {
        firstEventExpired = true;
        abortWith("first_event_timeout");
      }
    }, Math.max(50, options.firstEventTimeoutMs));
    firstEventTimer.unref();

    const promptResult = object(
      await client.call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: options.prompt }],
      }),
    );
    clearFirstEventTimer();
    active = false;
    assertCurrent();

    if (failureCode) throw new Error(failureCode);
    if (options.signal?.aborted) throw new Error("interrupted");
    if (promptResult?.stopReason !== "end_turn" || pendingTools.size > 0 || !text.trim()) {
      throw new Error("runtime_failed");
    }
    return { ok: true, text, sessionId, agentVersion, authMethods, timedOut: false };
  } catch (error) {
    const typed =
      error instanceof ExternalJsonlRpcRequestError || error instanceof ExternalJsonlRpcTransportError ? error : null;
    const errorCode = options.signal?.aborted
      ? "interrupted"
      : firstEventExpired
        ? "first_event_timeout"
        : turnExpired
          ? "turn_timeout"
          : failureCode
            ? failureCode
            : isAuthRequiredRpcError(error)
              ? "runtime_auth_required"
              : typed?.runtimeFailureKind ??
                classifyRuntimeFailure({ code: error instanceof Error ? error.message : undefined });
    return {
      ok: false,
      text: "",
      sessionId,
      agentVersion,
      authMethods,
      timedOut: errorCode === "first_event_timeout" || errorCode === "turn_timeout" || errorCode === "timeout",
      errorCode,
      ...(errorCode === "runtime_permission_denied" && failureReason ? { admissionReason: failureReason } : {}),
      ...(typed?.errorFirstLine ? { errorFirstLine: typed.errorFirstLine } : {}),
    };
  } finally {
    active = false;
    clearFirstEventTimer();
    clearTimeout(turnTimer);
    options.signal?.removeEventListener("abort", onAbort);
    await client?.closeAndWait();
  }
}
