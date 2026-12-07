import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runGovernedAgent, type RunOpts, type RunOutcome } from "../agent/loop.js";
import type { NeutralMsg, ToolSpec } from "../providers/types.js";
import type { TaskRuntimeBinding } from "./bindings.js";
import type { GovernedAgentRuntimeDriver } from "./registry.js";
import { assertWorkspaceRunAdmission, workspaceRunChatWork, workspaceRunRuntimeStages, workspaceCompactionSource,
  workspaceRuntimeStorage, workspaceNativeSessionBoundary, reserveWorkspaceAgyTurn } from "../workspace/execution.js";
import { WorkspaceContextCompactions, compactionSourceKey, type ContextSummary } from "../workspace/context-compaction.js";
import { oneShotCompactionPrompt } from "./context-compaction.js";
import type { WorkspaceRuntimeInstaller } from "../workspace/runtime-install.js";
import type { WorkspaceRuntimeModels } from "../workspace/runtime-models.js";
import { classifyRuntimeFailure, runtimeFailureMessage } from "./failure-diagnostics.js";
import { runtimeFailureTracker } from "./failure-tracker.js";
import { createRuntimeStageProcessObserver } from "./stage-observer.js";
import { runtimeProxyFailure } from "../security/runtime-proxy.js";
import { redactToolSubprocessOutput } from "../security/subprocess-env.js";
import { redactSensitiveText } from "../security/secrets.js";
import { newWorkspaceNativePolicy, endWorkspaceNativePolicy } from "./workspace-native-policy.js";
import { workspaceRunPermissionTier } from "./execution-policy.js";
import { AGY_ACP_ARGS, AGY_REVIEWED_ACP_VERSION, AgySessionContinuityStore, runAgyAcpTurn, type AgySessionFingerprint } from "./agy-acp.js";
import { createRegisteredCliMcpTurn, createWorkspaceMcpEndpoint, WORKSPACE_MCP_TOKEN_ENV,
  type WorkspaceMcpEndpoint } from "./registered-cli-mcp.js";
import { WORKSPACE_SEARCH_TOOL } from "../workspace/workspace-search.js";

/** Config is created in a fresh, private policy directory, never in the user's Gemini directory
 * or a worktree. ACP session/new remains credential-free. No overlay/fallback on failure. */
function writeAttemptMcpConfig(tempRoot: string, endpoint: WorkspaceMcpEndpoint): string {
  const token = endpoint.env[WORKSPACE_MCP_TOKEN_ENV];
  if (!token || !/^[a-f0-9]{64}$/.test(token) || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp$/.test(endpoint.url)) {
    throw new Error("Invalid managed MCP endpoint");
  }
  const gemini = join(tempRoot, ".gemini"), config = join(gemini, "config");
  mkdirSync(gemini, { mode: 0o700 });
  mkdirSync(config, { mode: 0o700 });
  const target = join(config, "mcp_config.json"), temporary = target + ".tmp";
  writeFileSync(temporary, JSON.stringify({ mcpServers: { hara: {
    disabled: false, serverUrl: endpoint.url, headers: { Authorization: "Bearer " + token },
  } } }), { mode: 0o600, flag: "wx" });
  renameSync(temporary, target);
  return gemini;
}

/** Lazy loading in the reviewed CLI means the model needs the same tool names as the endpoint.
 * Do not include a tool that the native MCP adapter deliberately excludes. */
function agyMcpGuidance(tools: readonly ToolSpec[], controlled: boolean): string {
  const lines = tools.map(tool => {
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(tool.name)) throw new Error("Invalid managed MCP tool name");
    return tool.name + ": " + redactSensitiveText(tool.description).text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, " ").slice(0, 300);
  });
  return ["Available Hara MCP tools on server \"hara\" (call these names via MCP):", ...lines,
    ...(controlled ? ["Read-only mode: prefer the available Hara MCP tools for Workspace information, schedules, colleagues, and memory. Do not use native shell or native file tools for these requests. A denied native tool is not a failed Hara tool; use the authorized read-only alternative or explain the limitation."] :
      ["Use the available Hara MCP tools for Workspace operations, including schedules; native scheduling is not allowed."]),
    ...(tools.some(tool => tool.name === "schedule_list") ? ["For questions about schedule health, call schedule_list and report the saved states and their limits; do not infer a change request from a schedule's name. If closing the task requires a verified checkpoint, cite the actual read receipt and preserve its read-only intent."] : []),
  ].join("\n");
}

/** A fresh ACP turn, with the same permit-bound Host tool governor as other registered engines. */
export function agyCliDriver(installer: WorkspaceRuntimeInstaller, models?: WorkspaceRuntimeModels): GovernedAgentRuntimeDriver {
  const continuity = new AgySessionContinuityStore();
  return { id: "agy", async run(history: NeutralMsg[], options: RunOpts, binding: Readonly<TaskRuntimeBinding>): Promise<RunOutcome> {
    const permit = options.workspaceRun;
    if (!permit || permit.binding.agent.runtimeId !== "agy" || permit.binding.agent.taskId !== binding.taskId) {
      return { status: "error", error: "Antigravity Runtime requires its exact Workspace run permit" };
    }
    const assertCurrent = () => assertWorkspaceRunAdmission(permit, options, "agy");
    assertCurrent();
    const signal = options.signal ?? new AbortController().signal;
    if (signal.aborted) return { status: "error", error: "Antigravity Runtime execution cancelled" };
    if (process.platform !== "darwin") return { status: "error", error: "Agent Runtime 'agy' is only supported on macOS in this release" };
    const objective = options.taskIntake?.task.objective ?? history.slice().reverse().find(message => message.role === "user")?.content ?? "";
    const selection = models ? await models.launchSelection("agy", objective) : null;
    assertCurrent();
    const reportedModel = selection?.modelId ?? null, model = reportedModel === "default" ? null : reportedModel;
    let prepared: Awaited<ReturnType<WorkspaceRuntimeInstaller["prepareBound"]>> | undefined;
    const diagnostic = (kind: Parameters<typeof runtimeFailureMessage>[0]["kind"]) => runtimeFailureMessage({
      ...installer.failureContext("agy", prepared), kind, elapsedMs: 0,
    });
    let toolNames = new Set<string>();
    let hostSeed: { ledger: WorkspaceContextCompactions; summary: ContextSummary; source: NonNullable<ReturnType<typeof workspaceCompactionSource>>;
      tokens: number; historyBoundary: number; sourceKey: string } | undefined;
    const native = createRegisteredCliMcpTurn({
      signal, assertCurrent, jsonEvents: false, deferNativeCompletion: true,
      prompt(args) {
        const tools = args.tools.filter(tool => tool.name !== WORKSPACE_SEARCH_TOOL);
        toolNames = new Set(tools.map(tool => tool.name));
        if (toolNames.size !== tools.length) throw new Error("Ambiguous managed MCP tool names");
        const tokens = Math.ceil(Buffer.byteLength(JSON.stringify(args.history)) / 4);
        if (tokens >= 16_384 || args.history.filter(row => row.role === "user").length >= 40) {
          const source = workspaceCompactionSource(permit);
          if (source) {
            const ledger = new WorkspaceContextCompactions(workspaceRuntimeStorage(permit), permit.binding.agent.agentId, permit.binding.sessionId);
            const boundary = workspaceNativeSessionBoundary(permit, source.history.length), historyBoundary = boundary?.historyStart ?? 0,
              sourceKey = compactionSourceKey("agy", boundary ? permit.binding.runId + ":" + boundary.epoch : permit.binding.runId);
            const summary = ledger.plan(source, { runtimeId: "agy", sourceKey, tokens, idle: true, historyBoundary });
            if (summary) hostSeed = { ledger, summary, source, tokens, historyBoundary, sourceKey };
          }
        }
        return oneShotCompactionPrompt(args, hostSeed?.summary) + "\n\n" + agyMcpGuidance(tools, workspaceRunPermissionTier(permit) === "controlled");
      },
      async beforeEndpoint() {
        try { prepared = await installer.prepareBound("agy", signal); assertCurrent(); }
        catch (error) { return diagnostic(runtimeProxyFailure(error) ? "runtime_proxy" : "runtime_failed"); }
        if (prepared.loginSource !== "host") return diagnostic("runtime_auth_required");
        // The isolated configuration and literal @-bearing text have only been reviewed on this
        // version. Do not try an unverified transport or fall back to the old bare-prompt driver.
        if (prepared.version !== AGY_REVIEWED_ACP_VERSION) return diagnostic("version_incompatible");
        return undefined;
      },
      createEndpoint(input) {
        // Neither a later governor tool refresh nor native metadata can expand this attempt's list.
        const names = new Set(toolNames);
        return createWorkspaceMcpEndpoint({ ...input, tools: () => input.tools().filter(tool => names.has(tool.name)) });
      },
      async launch(endpoint, prompt, activity, args) {
        const resolved = prepared;
        if (!resolved) return { ok: false, stdout: "", code: null, timedOut: false, runtimeFailure: diagnostic("runtime_failed") };
        const tracker = runtimeFailureTracker(installer, "agy", permit.binding.agent.agentId,
          JSON.stringify([resolved.command, resolved.fingerprint, resolved.env.HOME, resolved.proxyRevision,
            permit.binding.agent.configRevision, reportedModel]), resolved, permit.binding.sessionId);
        const held = tracker.blocked();
        if (held) return { ok: false, stdout: "", code: null, timedOut: false, runtimeFailure: held };
        const stages = workspaceRunRuntimeStages(permit);
        try { stages?.setRuntime({ id: "agy", version: resolved.version, loginSource: "host", model: reportedModel, effort: null }); }
        catch { /* Observation only. */ }
        const launchSignal = args.signal ? AbortSignal.any([args.signal, native.signal]) : native.signal;
        const observer = createRuntimeStageProcessObserver(stages, "agy", launchSignal, undefined, workspaceRunChatWork(permit));
        const started = Date.now();
        let policy: ReturnType<typeof newWorkspaceNativePolicy> | undefined;
        let seedRecord: string | undefined, seedSucceeded = false;
        let settleAttempt: ReturnType<typeof reserveWorkspaceAgyTurn> = null;
        let failureKind: Parameters<typeof runtimeFailureMessage>[0]["kind"] | undefined;
        try {
          assertCurrent(); installer.assertPreparedBoundCurrent("agy", resolved);
          if (launchSignal.aborted) return { ok: false, stdout: "", code: null, timedOut: false, errorCode: "interrupted" };
          policy = newWorkspaceNativePolicy(permit, "agy", resolved, installer);
          const gemini = writeAttemptMcpConfig(policy.tempRoot, endpoint);
          const ephemeralToken = { [WORKSPACE_MCP_TOKEN_ENV]: endpoint.env[WORKSPACE_MCP_TOKEN_ENV] };
          const env: NodeJS.ProcessEnv = { ...resolved.env, TMPDIR: policy.tempRoot };
          delete env.SSH_CLIENT; delete env.SSH_CONNECTION; delete env.SSH_TTY;
          // The token lives only in the isolated config, not in env or ACP frames.
          delete env[WORKSPACE_MCP_TOKEN_ENV];
          const launch = policy.wrap({ command: resolved.command,
            args: [...AGY_ACP_ARGS, "--gemini-dir", gemini, "--app-data-dir", "hara-attempt"], env });
          const managedSchemaRoot = join(gemini, "hara-attempt", "mcp", "hara");
          const managedSchemaPaths = new Set([join(managedSchemaRoot, "instructions.md"), ...[...toolNames].map(name => join(managedSchemaRoot, name + ".json"))]);
          if (hostSeed) seedRecord = hostSeed.ledger.begin(hostSeed.source, { runtimeId: "agy", method: "host-seed",
            sourceKey: hostSeed.sourceKey, tokens: hostSeed.tokens, requests: 0, summary: hostSeed.summary, historyBoundary: hostSeed.historyBoundary });
          assertCurrent(); installer.assertPreparedBoundCurrent("agy", resolved);
          settleAttempt = reserveWorkspaceAgyTurn(permit);
          if (!settleAttempt) return { ok: false, stdout: "", code: null, timedOut: false, runtimeFailure: diagnostic("runtime_failed") };
          const turnTimeoutMs = Math.max(1000, permit.binding.budget.timeoutMs || 600_000);
          const sessionFingerprint: AgySessionFingerprint = {
            workspaceId: permit.binding.scope.workspaceId,
            agentId: permit.binding.agent.agentId,
            haraSessionId: permit.binding.sessionId,
            permissionTier: policy.tier,
            model: reportedModel,
            configRevision: permit.binding.agent.configRevision,
            binaryFingerprint: resolved.fingerprint,
          };
          const resumeSessionId = continuity.resolve(sessionFingerprint);
          const result = await runAgyAcpTurn({
            launch, cwd: options.ctx.cwd, authorizedRoots: [policy.workRoot], prompt, tier: policy.tier, model,
            resumeSessionId,
            mcpServers: [], expectedVersion: AGY_REVIEWED_ACP_VERSION, allowedMcpServerName: "hara", allowedMcpTools: toolNames,
            managedSchemaPaths, revokeTools: endpoint.close, signal: launchSignal,
            firstEventTimeoutMs: Math.min(turnTimeoutMs, 180_000), turnTimeoutMs, onSpawn: observer.onSpawn,
            onVerifiedUpdate(update) { observer.onVerifiedAgyUpdate(update); activity(); },
            onPermissionRequest(req) {
              const isCommand = /^(?:run_command|shell|bash|exec|terminal)$/i.test(req.toolName);
              policy?.observeNativeEvent({ type: isCommand ? "command" : "file", status: "started",
                ...(req.paths[0] ? { path: req.paths[0] } : {}), operation: req.toolName });
              return policy?.tier === "full-protected" && Boolean(req.allowOnceOptionId);
            }, assertCurrent,
          });
          observer.finish(result.ok, result.errorCode);
          if (!result.ok) {
            continuity.invalidate(sessionFingerprint.workspaceId, sessionFingerprint.agentId);
            if (launchSignal.aborted || result.errorCode === "interrupted") return { ok: false, stdout: "", code: null, timedOut: false, errorCode: "interrupted" };
            const kind = failureKind = classifyRuntimeFailure({ code: result.errorCode, timedOut: result.timedOut });
            // Native diagnostics can echo the private config. Keep only closed failure metadata.
            return { ok: false, stdout: "", code: null, timedOut: result.timedOut, errorCode: result.errorCode,
              runtimeFailure: tracker.failed(kind, Date.now() - started, undefined, undefined, result.admissionReason) };
          }
          assertCurrent(); policy.collectWorkspaceEvidence();
          const safeText = redactToolSubprocessOutput(result.text, env, ephemeralToken).split(endpoint.url).join("[redacted]").trim();
          if (!safeText) {
            continuity.invalidate(sessionFingerprint.workspaceId, sessionFingerprint.agentId);
            return { ok: false, stdout: "", code: null, timedOut: false, runtimeFailure: tracker.failed("runtime_failed", Date.now() - started) };
          }
          if (result.sessionId) continuity.recordSuccess(sessionFingerprint, result.sessionId);
          tracker.succeeded(); seedSucceeded = true;
          return { ok: true, stdout: safeText, code: 0, timedOut: false };
        } catch (error) {
          continuity.invalidate(permit.binding.scope.workspaceId, permit.binding.agent.agentId);
          if (launchSignal.aborted) return { ok: false, stdout: "", code: null, timedOut: false, errorCode: "interrupted" };
          const kind = failureKind = runtimeProxyFailure(error) ? "runtime_proxy" : classifyRuntimeFailure({ code: error instanceof Error ? error.message : undefined });
          return { ok: false, stdout: "", code: null, timedOut: false, runtimeFailure: tracker.failed(kind, Date.now() - started) };
        } finally {
          observer.finish(false);
          // Revocation starts synchronously even if setup failed before ACP started. Do not unlink
          // the private config while a native process still has the attempt open.
          try { await endpoint.close(); }
          catch (error) { seedSucceeded = false; failureKind = "runtime_failed"; throw error; }
          finally {
            try { if (policy) { await endWorkspaceNativePolicy(permit, policy); await policy.close(); } }
            catch (error) { seedSucceeded = false; failureKind = "runtime_failed"; throw error; }
            finally {
              settleAttempt?.(seedSucceeded, failureKind);
              if (hostSeed && seedRecord) hostSeed.ledger.recordOutcome(seedRecord, seedSucceeded ? "completed" : "failed",
                { requests: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 });
            }
          }
        }
      },
    });
    // This is a governed ACP tool bridge, not a Host HTTP-model transport for agy.
    try { return await runGovernedAgent(history, options, "agy", (_provider, args) => native.turn(args)); }
    finally { await native.close(history); }
  } };
}
