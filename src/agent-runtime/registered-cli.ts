import { WorkspaceContextCompactions, compactionSourceKey, type ContextSummary } from "../workspace/context-compaction.js";
import { workspaceCompactionSource, workspaceRuntimeStorage, workspaceNativeSessionBoundary } from "../workspace/execution.js";
import { oneShotCompactionPrompt } from "./context-compaction.js";
import { claudeFirstMessage, claudeRestrictedSettingsArgs, claudeRuntimeEnvironment, parseClaudeCliOutput } from "./claude-cli.js";
import { canProbeWorkspaceClaudeAuth, claudeEnvironmentWithoutMcp, probeWorkspaceClaudeAuth } from "./claude-auth.js";
import { claudeRuntimeFailureKind } from "./claude-outcome.js";
import { runtimeWriteProtection, workspaceRunPermissionTier } from "./execution-policy.js";
import { beginWorkspaceNativePolicy, controlledReadFailure, newWorkspaceNativePolicy, endWorkspaceNativePolicy,
  observeWorkspaceNativeItem, prepareWorkspaceControlledRead } from "./workspace-native-policy.js";
import { classifyRuntimeFailure, runtimeFailureMessage } from "./failure-diagnostics.js";
import { runtimeFailureKind } from "./failure-envelope.js";
import { runtimeFailureTracker } from "./failure-tracker.js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runExternalCommandCapture } from "../external-sessions/process.js";
import { runGovernedAgent, type RunOpts, type RunOutcome } from "../agent/loop.js";
import type { NeutralMsg } from "../providers/types.js";
import type { TaskRuntimeBinding } from "./bindings.js";
import type { GovernedAgentRuntimeDriver } from "./registry.js";
import type { WorkspaceRuntimeInstaller } from "../workspace/runtime-install.js";
import type { WorkspaceRuntimeModels } from "../workspace/runtime-models.js";
import { ENGINE_DEFAULT_EFFORT, launchableSavedEffort } from "../workspace/default-effort.js";
import { assertWorkspaceRunAdmission, attachWorkspaceRuntimeModel, recordWorkspaceClaudeFailure, recordWorkspaceRuntimeUsage, workspaceClaudeAuthViewGuard,
  workspaceRunChatWork, workspaceRunHasManagedProject, workspaceRunRuntimeStages } from "../workspace/execution.js";
import type { WorkspaceClaudeFailure } from "../workspace/claude-outcome-store.js";
import { redactToolSubprocessOutput } from "../security/subprocess-env.js";
import { createRegisteredCliMcpTurn, createWorkspaceMcpEndpoint, WORKSPACE_MCP_TOKEN_ENV, type WorkspaceMcpAttemptInput } from "./registered-cli-mcp.js";
import { codexHostToolOverrides } from "./codex-host-config.js";
import { runtimeProxyFailure } from "../security/runtime-proxy.js";
import { createRuntimeStageProcessObserver } from "./stage-observer.js";
import { runtimeUseProtocolSucceeded } from "./runtime-use-success.js";
import { CODEX_SESSION_ORIGIN_MISMATCH, CodexSessionOriginMismatchError, codexSessionPool } from "./codex-session.js";

/** Only the level published by this Workspace's live model inventory may reach the native CLI. */
function codexEffortArgs(effort: string | null): string[] {
  return effort ? ["-c", "model_reasoning_effort=" + JSON.stringify(effort)] : [];
}
function claudeEffortArgs(effort: string | null): string[] { return effort ? ["--effort", effort] : []; }

/** The outer runtime policy owns native confinement; Codex's nested OS sandbox stays disabled.
 * Only the private per-attempt Hara MCP server is trusted, with canonical governor/Desk approval. */
export function registeredCliArgs(input: {
  id: "codex" | "claude"; prompt: string; cwd: string; model: string | null; effort: string | null; skipGitRepoCheck: boolean;
  mcp?: { url: string; timeoutMs: number; serverName?: string }; hostToolOverrides?: string[]; permissionTier?: "full-protected" | "controlled"; claudePermissionMode?: "plan" | "bypassPermissions";
  /** True only when the launch runs inside the macOS Seatbelt boundary. Defaults to the Host platform. */
  osWriteSandbox?: boolean;
}): string[] {
  // Codex bypasses its own sandbox only for the full-protected tier inside the macOS Seatbelt boundary. The controlled
  // tier, a launch without an OS write sandbox, or an unknown tier keeps Codex's read-only sandbox (the 1.0.x mode).
  const codexFull = (input.osWriteSandbox ?? runtimeWriteProtection() === "seatbelt") && input.permissionTier === "full-protected";
  const codexSandbox = codexFull ? ["--dangerously-bypass-approvals-and-sandbox"] : ["--sandbox", "read-only"];
  const bridge = input.mcp;
  const server = bridge?.serverName ?? "hara_workspace";
  if (!/^hara_workspace(?:_[a-f0-9]{24})?$/u.test(server)) throw new Error("Invalid Host MCP namespace");
  const mcp = !bridge ? [] : input.id === "codex" ? [
    "-c", `mcp_servers.${server}={}`,
    "-c", `mcp_servers.${server}.url=` + JSON.stringify(bridge.url),
    "-c", `mcp_servers.${server}.bearer_token_env_var=` + JSON.stringify(WORKSPACE_MCP_TOKEN_ENV),
    "-c", `mcp_servers.${server}.default_tools_approval_mode="approve"`,
    "-c", `mcp_servers.${server}.required=true`,
    "-c", `mcp_servers.${server}.tool_timeout_sec=` + Math.ceil(bridge.timeoutMs / 1000),
    "-c", 'approval_policy="never"',
    "-c", 'shell_environment_policy.set.HARA_WORKSPACE_MCP_TOKEN=""', "--json",
  ] : ["--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: { hara: { type: "http", url: bridge.url,
    headers: { Authorization: "Bearer $" + "{" + WORKSPACE_MCP_TOKEN_ENV + "}" }, timeout: bridge.timeoutMs } } }),
    "--allowedTools", "mcp__hara__*"];
  return input.id === "codex"
    ? ["exec", input.prompt, "--cd", input.cwd, ...(input.skipGitRepoCheck ? ["--skip-git-repo-check"] : []),
      ...(input.model ? ["-m", input.model] : []), ...codexEffortArgs(input.effort), ...codexSandbox,
      ...(bridge ? input.hostToolOverrides ?? [] : []), ...mcp]
    : ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", ...(input.model ? ["--model", input.model] : []),
      ...claudeEffortArgs(input.effort), "--permission-mode", input.permissionTier !== undefined ? input.permissionTier === "full-protected" ? "bypassPermissions" : "plan" : input.claudePermissionMode ?? "plan",
      ...(input.permissionTier === "full-protected" ? ["--allow-dangerously-skip-permissions", "--dangerously-skip-permissions"] : []),
      // No file-based settings: a repository's .claude/settings(.local).json must not inject env (for example a base URL
      // that would carry the host login elsewhere), an apiKeyHelper or permissions. Claude still loads --settings (flag)
      // and managed policy; an empty source list is what Claude's own --restricted mode uses.
      ...claudeRestrictedSettingsArgs(),
      "--disallowedTools", "EnterPlanMode", "ExitPlanMode", "ScheduleWakeup", "CronCreate", "CronList", "CronDelete", "Cron*", "Monitor", "Agent", "Task", ...mcp];
}

/** Native CLIs own model inference. Hara owns the exact same tool/governor path as Pi. */
export function registeredCliDriver(id: "codex" | "claude", installer: WorkspaceRuntimeInstaller,
  models?: WorkspaceRuntimeModels): GovernedAgentRuntimeDriver {
  return { id, async run(history: NeutralMsg[], options: RunOpts, binding: Readonly<TaskRuntimeBinding>): Promise<RunOutcome> {
    const permit = options.workspaceRun;
    if (!permit || permit.binding.agent.runtimeId !== id || permit.binding.agent.taskId !== binding.taskId) {
      return { status: "error", error: "Agent Runtime '" + id + "' requires its exact Workspace run permit" };
    }
    const assertAdmitted = () => assertWorkspaceRunAdmission(permit, options, id);
    const strict = id === "claude" && installer.requiresControlledNativeRead(id, workspaceRunPermissionTier(permit));
    const readCancellation = strict ? new AbortController() : undefined;
    const signal = readCancellation ? AbortSignal.any([options.signal!, readCancellation.signal]) : options.signal!;
    let readAdmission: Awaited<ReturnType<typeof prepareWorkspaceControlledRead>> | undefined;
    const assertCurrent = () => readAdmission ? readAdmission.assertCurrent() : assertAdmitted();
    const assertClaudeView = id === "claude" ? workspaceClaudeAuthViewGuard(permit) : undefined;
    let claudeProbeStarted = false;
    let terminalClaudeFailure: WorkspaceClaudeFailure | undefined;
    assertCurrent();
    if (options.signal?.aborted) return { status: "error", error: "Agent Runtime execution cancelled" };
    const objective = options.taskIntake?.task.objective ?? history.slice().reverse().find(message => message.role === "user")?.content ?? "";
    const savedStrict = strict ? models?.selection(id) : undefined;
    const selection = savedStrict ? { ...savedStrict, effort: launchableSavedEffort(savedStrict.effort), effortSource: "default" as const }
      : models ? await models.launchSelection(id, objective).catch(() => {
      const saved = models.selection(id); return { ...saved, effort: launchableSavedEffort(saved.effort),
        effortSource: saved.effort === ENGINE_DEFAULT_EFFORT ? "default" as const : saved.effort != null && saved.effort !== "auto" ? "user" as const : "auto" as const };
    }) : null;
    assertCurrent();
    const model = selection?.modelId ?? null, effort = selection?.effort ?? null;
    try { workspaceRunRuntimeStages(permit)?.setRuntime({ effortSource: selection?.effortSource ?? "default" }); } catch { /* Observation only. */ }
    if (effort && models && !strict && !(await models.effortLaunchable(id))) {
      return { status: "error", error: "Agent Runtime '" + id + "' does not support reasoning effort; no level was applied" };
    }
    let successfulUse: (() => void) | undefined;
    let session;
    try { session = id === "codex" ? await codexSessionPool(installer).acquire(permit, assertCurrent) : undefined; }
    catch (error) {
      if (!(error instanceof CodexSessionOriginMismatchError)) throw error;
      return { status: "error", error: CODEX_SESSION_ORIGIN_MISMATCH };
    }
    let hostSeed: { ledger: WorkspaceContextCompactions; summary: ContextSummary; source: NonNullable<ReturnType<typeof workspaceCompactionSource>>; tokens: number; historyBoundary: number; sourceKey: string } | undefined;
    const native = createRegisteredCliMcpTurn({
      signal, assertCurrent, jsonEvents: id === "codex",
      ...(readCancellation ? { async beforeEndpoint() {
        try {
          readAdmission = await prepareWorkspaceControlledRead(permit, "claude", installer, signal, assertAdmitted, readCancellation);
          if (!assertClaudeView || !canProbeWorkspaceClaudeAuth(readAdmission.resolved)) return controlledReadFailure(installer, "claude");
          assertClaudeView();
          const visibility = await probeWorkspaceClaudeAuth(permit, installer, readAdmission.resolved, options.ctx.cwd, signal, readAdmission.input);
          assertClaudeView();
          installer.assertPreparedBoundCurrent("claude", readAdmission.resolved);
          assertCurrent();
          return visibility === "configured" ? undefined : controlledReadFailure(installer, "claude");
        } catch { return controlledReadFailure(installer, "claude"); }
      } } : {}),
      ...(id === "claude" && workspaceRunPermissionTier(permit) === "controlled"
        ? { createEndpoint: (input: WorkspaceMcpAttemptInput) => createWorkspaceMcpEndpoint(input, options.extraTools) } : {}),
      ...(session ? { bearerToken: session.token, createEndpoint: session.createEndpoint.bind(session),
        prompt: (args: import("../providers/types.js").TurnArgs) => args.history.flatMap(message => message.role === "user" ? [message.content] : []).join("\n\n"),
        takeUsage: () => session.takeUsage(), decorateResult: session.decorateResult.bind(session),
        prepareContinuation: () => session.prepareContinuation(assertCurrent) } : { prompt: (args: import("../providers/types.js").TurnArgs) => {
        // Claude is a fresh -p process, with no native resumed thread to compact. Bound only an actually long launch view.
        const original = oneShotCompactionPrompt(args);
        const tokens = Math.ceil(Buffer.byteLength(JSON.stringify(args.history)) / 4);
        if (tokens < 16_384 && args.history.filter(row => row.role === "user").length < 40) return original;
        const source = workspaceCompactionSource(permit);
        if (!source) return original;
        const ledger = new WorkspaceContextCompactions(workspaceRuntimeStorage(permit), permit.binding.agent.agentId, permit.binding.sessionId);
        const boundary = workspaceNativeSessionBoundary(permit, source.history.length), historyBoundary = boundary?.historyStart ?? 0,
          sourceKey = compactionSourceKey("claude", boundary ? permit.binding.runId + ":" + boundary.epoch : permit.binding.runId);
        const summary = ledger.plan(source, { runtimeId: "claude", sourceKey, tokens, idle: true, historyBoundary });
        if (!summary) return original;
        hostSeed = { ledger, summary, source, tokens, historyBoundary, sourceKey };
        return oneShotCompactionPrompt(args, summary);
      } }),
      async launch(endpoint, prompt, activity, turnArgs) {
        assertCurrent();
        if (session) {
          if (turnArgs.system.length > 200_000) throw new Error("Native Agent Runtime system context is too large");
          const resolved = installer.resolveBound(id), started = Date.now();
          const tracker = runtimeFailureTracker(installer, id, permit.binding.agent.agentId,
            JSON.stringify([resolved.command, resolved.loginSource, resolved.env.HOME, installer.proxy.read().revision, permit.binding.agent.configRevision, model, effort]), resolved, permit.binding.sessionId);
          const held = tracker.blockedNativeResult(); if (held) return { ok: false, stdout: "", code: null, timedOut: false, ...held };
          try {
            const result = await session.launch(endpoint, prompt, turnArgs, { model, effort, cwd: options.ctx.cwd, signal: native.signal, assertCurrent, activity });
            if (!result.ok) return native.signal.aborted || result.errorCode === "interrupted" ? result : { ...result,
              runtimeFailure: tracker.failed(result.nativeFailureKind ?? classifyRuntimeFailure({ code: result.errorCode }), Date.now() - started, result.errorFirstLine, result.nativeRpc) };
            tracker.succeeded();
            if (!native.signal.aborted) successfulUse = installer.captureSuccessfulUse(id, resolved.command);
            return result;
          } catch (error) {
            return { ok: false, stdout: "", code: null, timedOut: false, runtimeFailure: tracker.failed(runtimeProxyFailure(error) ? "runtime_proxy" : "runtime_failed", Date.now() - started) };
          }
        }
        // Resolve at the actual physical launch, after context preparation; recheck the installed binary.
        let resolved;
        try {
          if (strict && !readAdmission) throw new Error("Controlled read admission is missing");
          resolved = readAdmission?.resolved ?? await installer.prepareBound(id, native.signal);
          if (readAdmission) installer.assertPreparedBoundCurrent(id, resolved);
          assertCurrent();
        }
        catch (error) { return { ok: false, stdout: "", code: null, timedOut: false,
          runtimeFailure: strict ? controlledReadFailure(installer, "claude") : runtimeFailureMessage({ ...installer.failureContext(id),
            kind: runtimeProxyFailure(error) ? "runtime_proxy" : "runtime_failed", elapsedMs: 0 }) }; }
        const recordSuccessfulUse = installer.captureSuccessfulUse(id, resolved.command);
        const stages = workspaceRunRuntimeStages(permit);
        try { stages?.setRuntime({ id, version: installer.list().options.find(row => row.runtimeId === id)?.version ?? null,
          loginSource: resolved.loginSource, model, effort }); } catch { /* Metadata is diagnostic only. */ }
        const tracker = runtimeFailureTracker(installer, id, permit.binding.agent.agentId,
          JSON.stringify([resolved.command, resolved.loginSource, resolved.env.HOME, resolved.proxyUrl, permit.binding.agent.configRevision, model, effort]), resolved, permit.binding.sessionId);
        const held = tracker.blocked();
        if (held) return { ok: false, stdout: "", code: null, timedOut: false, runtimeFailure: held };
        const started = Date.now();
        const signal = id === "claude" && turnArgs.signal ? AbortSignal.any([native.signal, turnArgs.signal]) : native.signal;
        const checkClaudeLogin = !strict && assertClaudeView && !claudeProbeStarted && canProbeWorkspaceClaudeAuth(resolved);
        let hostLoginUndetected = false;
        if (checkClaudeLogin) {
          claudeProbeStarted = true;
          try {
            assertClaudeView();
            hostLoginUndetected = await probeWorkspaceClaudeAuth(permit, installer, resolved, options.ctx.cwd, signal) === "undetected";
            assertClaudeView();
            assertCurrent();
          } catch {
            if (signal.aborted) return { ok: false, stdout: "", code: null, timedOut: false, errorCode: "interrupted" };
            return { ok: false, stdout: "", code: null, timedOut: false, runtimeFailure: tracker.failed("runtime_failed", Date.now() - started) };
          }
        }
        const baseEnv = id === "claude" ? claudeEnvironmentWithoutMcp(resolved.env) : resolved.env;
        const env: NodeJS.ProcessEnv = { ...baseEnv, ...endpoint.env,
          HARA_SUBPROCESS_ENV_ALLOW: [baseEnv.HARA_SUBPROCESS_ENV_ALLOW, WORKSPACE_MCP_TOKEN_ENV].filter(Boolean).join(",") };
        const serverName = "hara_workspace_" + createHash("sha256").update(permit.binding.sessionId).digest("hex").slice(0, 24);
        const args = registeredCliArgs({ id, permissionTier: workspaceRunPermissionTier(permit), prompt, cwd: options.ctx.cwd, model, effort,
          skipGitRepoCheck: workspaceRunHasManagedProject(permit) && !existsSync(join(options.ctx.cwd, ".git")),
          hostToolOverrides: id === "codex" && resolved.loginSource === "host" && resolved.env.HOME
            ? codexHostToolOverrides(resolved.env.HOME, resolved.env.CODEX_HOME, options.ctx.cwd, serverName) : [],
          mcp: { serverName, url: endpoint.url, timeoutMs: Number(options.timeoutMs) || 120_000 } });
        const policy = readAdmission?.policy ?? newWorkspaceNativePolicy(permit, id, resolved, installer);
        if (readAdmission) beginWorkspaceNativePolicy(permit, policy);
        const observer = createRuntimeStageProcessObserver(stages, id, signal,
          id === "claude" && process.platform === "darwin" && resolved.version === "2.1.336" && assertClaudeView
            ? { projectRoot: policy.workRoot, env, assertCurrent: assertClaudeView } : undefined,
          workspaceRunChatWork(permit));
        let seedRecord: string | undefined, seedSucceeded = false;
        try {
          if (hostSeed) seedRecord = hostSeed.ledger.begin(hostSeed.source, { runtimeId: "claude", method: "host-seed",
            sourceKey: hostSeed.sourceKey, tokens: hostSeed.tokens, requests: 0, summary: hostSeed.summary, historyBoundary: hostSeed.historyBoundary });
          if (checkClaudeLogin) {
            try {
              assertClaudeView();
              installer.assertPreparedBoundCurrent(id, resolved);
              assertCurrent();
            } catch {
              return { ok: false, stdout: "", code: null, timedOut: false, runtimeFailure: tracker.failed("runtime_failed", Date.now() - started) };
            }
          }
          if (signal.aborted) return { ok: false, stdout: "", code: null, timedOut: false, errorCode: "interrupted" };
          const launch = policy.wrap({ command: resolved.command, env, args });
          const firstMessage = id === "claude" ? claudeFirstMessage(prompt) : undefined;
          if (firstMessage) launch.env = claudeRuntimeEnvironment(launch.env, policy.tempRoot);
          if (readAdmission) assertCurrent();
          const result = await runExternalCommandCapture(launch, launch.args, {
            cwd: options.ctx.cwd, signal, waitForClose: true, governedDeadline: permit.binding.budget.mode === "interactive", failureKind: "runtime",
            stdinOnce: firstMessage?.frame,
            captureErrorFirstLine: id !== "claude", discardStderr: id === "claude", proxyUrl: resolved.proxyUrl,
            timeoutMs: Number(options.timeoutMs) || 120_000,
            maxOutputBytes: 2 * 1024 * 1024, onSpawn: observer.onSpawn,
            onStdout: chunk => { observer.onStdout(chunk); activity(); }, retainStdoutOnFailure: true,
          });

          // Codex may deliver a terminal error frame with a zero exit. Classify only the error frame,
          // never model prose, and discard all native output on this path.
          let eventFailure: string | undefined;
          const claude = firstMessage ? parseClaudeCliOutput(result.stdout, event => policy.observeNativeEvent(event), {
            firstMessageId: firstMessage.id, hostLoginUndetected, resetUnitsVerified: resolved.version === "2.1.336",
          }) : null;
          const claudeFailure = claude && !claude.ok && (result.code === 0 || result.code === 1) ? claude.failure : undefined;
          observer.finish(result.ok && (claude?.ok ?? true), result.errorCode, Boolean((claude?.text ?? result.stdout).trim()));
          if (id === "codex") for (const line of result.stdout.split(/\r?\n/u)) {
            try {
              const event = JSON.parse(line);
              if (event.item) observeWorkspaceNativeItem(permit, policy, event.item, "completed");
              if (event.type === "turn.completed") eventFailure = undefined;
              else if (event.type === "error" || event.type === "turn.failed") {
                eventFailure = JSON.stringify(event.error ?? event.message ?? {}).slice(0, 64 * 1024);
              }
            } catch { /* text-mode fixtures and older CLIs remain supported */ }
          }
          if (!result.ok || claude?.ok === false || eventFailure !== undefined) {
            if (signal.aborted || result.errorCode === "interrupted") return { ...result, ok: false, stdout: "", errorCode: "interrupted" };
            const kind = claudeFailure ? claudeRuntimeFailureKind(claudeFailure.reason)
              : classifyRuntimeFailure({ code: eventFailure !== undefined && result.errorCode === "runtime_failed" ? undefined : result.errorCode,
              stderr: eventFailure, timedOut: result.timedOut });
            if (claudeFailure) terminalClaudeFailure = { failure: claudeFailure, loginSource: resolved.loginSource,
              registrationHash: resolved.registrationHash };
            return { ...result, ok: false, stdout: "", runtimeFailure: tracker.failed(kind, Date.now() - started, result.errorFirstLine) };
          }
          tracker.succeeded(); seedSucceeded = true;
          if (result.ok && !native.signal.aborted && (claude?.ok ?? runtimeUseProtocolSucceeded(id, result.stdout))) successfulUse = recordSuccessfulUse;
          return { ...result, stdout: redactToolSubprocessOutput(claude?.text ?? result.stdout, env) };
        } finally { observer.finish(false); delete env[WORKSPACE_MCP_TOKEN_ENV]; await endWorkspaceNativePolicy(permit, policy); await policy.close();
          if (hostSeed && seedRecord) hostSeed.ledger.recordOutcome(seedRecord, seedSucceeded ? "completed" : "failed", { requests: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }); }
      },
    });
    try {
      attachWorkspaceRuntimeModel(permit, options, id, async args => {
        const result = await native.turn(args);
        return session?.needsNewSession ? { ...result, errorMsg: "Native context limit reached. Open a new session to continue.",
          errorMetadata: { code: "native_context_limit" } } : result;
      });
      const outcome = await runGovernedAgent(history, options, id, (provider, args) => provider.turn(args));
      if (terminalClaudeFailure && outcome.status === "error" && !native.signal.aborted
        && runtimeFailureKind(outcome.error) === claudeRuntimeFailureKind(terminalClaudeFailure.failure.reason))
        recordWorkspaceClaudeFailure(permit, terminalClaudeFailure);
      if (outcome.status === "completed" && !options.signal?.aborted && successfulUse) { assertCurrent(); successfulUse(); }
      return session?.needsNewSession && !options.signal?.aborted
        ? { status: "halted", stopReason: "native_context_limit", error: "Native context limit reached. Open a new session to continue." } : outcome;
    } finally {
      try { await native.close(history); }
      finally {
        await readAdmission?.close();
        if (session) { try { recordWorkspaceRuntimeUsage(permit, session.takeUsage()); } finally { await session.release(); } }
      }
    }
  } };
}
