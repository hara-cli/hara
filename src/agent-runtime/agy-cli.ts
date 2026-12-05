import type { RunOpts, RunOutcome } from "../agent/loop.js";
import type { NeutralMsg } from "../providers/types.js";
import type { TaskRuntimeBinding } from "./bindings.js";
import type { GovernedAgentRuntimeDriver } from "./registry.js";
import { assertWorkspaceRunAdmission, workspaceRunChatWork, workspaceRunRuntimeStages, workspaceReadScheduleStatus } from "../workspace/execution.js";
import type { WorkspaceRuntimeInstaller } from "../workspace/runtime-install.js";
import type { WorkspaceRuntimeModels } from "../workspace/runtime-models.js";
import { classifyRuntimeFailure, runtimeFailureMessage } from "./failure-diagnostics.js";
import { runtimeFailureTracker } from "./failure-tracker.js";
import { createRuntimeStageProcessObserver } from "./stage-observer.js";
import { runtimeProxyFailure } from "../security/runtime-proxy.js";
import { redactToolSubprocessOutput } from "../security/subprocess-env.js";
import { newWorkspaceNativePolicy } from "./workspace-native-policy.js";
import { AGY_ACP_ARGS, hasAgyAtReference, runAgyAcpTurn } from "./agy-acp.js";

function latestUserPrompt(history: NeutralMsg[], options: RunOpts): string {
  const fromTask = options.taskIntake?.task.objective?.trim();
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg?.role !== "user") continue;
    if (typeof msg.content === "string" && msg.content.trim()) return msg.content.trim();
    if (Array.isArray(msg.content)) {
      const text = msg.content
        .map((part: any) => (part?.type === "text" && typeof part.text === "string" ? part.text : ""))
        .join("\n")
        .trim();
      if (text) return text;
    }
  }
  return fromTask || "";
}

/**
 * Governed macOS Antigravity (`agy acp`) general-colleague driver (Slice 2).
 *
 * Enforces macOS-only Seatbelt protection via `newWorkspaceNativePolicy`, strips SSH session
 * env vars so `agy` stays on the host login store, never passes credential-bearing MCP servers
 * over ACP, routes native permission requests through Hara observation/policy, and drains the
 * full subprocess tree on completion, cancellation, or timeout.
 */
export function agyCliDriver(installer: WorkspaceRuntimeInstaller, models?: WorkspaceRuntimeModels): GovernedAgentRuntimeDriver {
  return {
    id: "agy",
    async run(history: NeutralMsg[], options: RunOpts, binding: Readonly<TaskRuntimeBinding>): Promise<RunOutcome> {
      const permit = options.workspaceRun;
      if (!permit || permit.binding.agent.runtimeId !== "agy" || permit.binding.agent.taskId !== binding.taskId) {
        return { status: "error", error: "Antigravity Runtime requires its exact Workspace run permit" };
      }
      const assertCurrent = () => assertWorkspaceRunAdmission(permit, options, "agy");
      assertCurrent();
      if (options.signal?.aborted) return { status: "error", error: "Antigravity Runtime execution cancelled" };
      const scheduleStatus = workspaceReadScheduleStatus(permit);
      if (scheduleStatus !== undefined) {
        history.push({ role: "assistant", text: scheduleStatus, toolUses: [] });
        return { status: "completed" };
      }
      if (process.platform !== "darwin") {
        return { status: "error", error: "Agent Runtime 'agy' is only supported on macOS in this release" };
      }

      const resolved = installer.resolveBound("agy");
      const diagnostic = (
        kind: Parameters<typeof runtimeFailureMessage>[0]["kind"],
        admissionReason?: Parameters<typeof runtimeFailureMessage>[0]["admissionReason"],
      ) => ({
        status: "error" as const,
        error: runtimeFailureMessage({ ...installer.failureContext("agy", resolved), kind, ...(admissionReason ? { admissionReason } : {}), elapsedMs: 0 }),
      });
      if (resolved.loginSource !== "host") return diagnostic("runtime_auth_required");

      const prompt = latestUserPrompt(history, options);
      if (!prompt) return { status: "error", error: "Antigravity Runtime requires a non-empty user prompt" };
      if (hasAgyAtReference(prompt)) return diagnostic("runtime_permission_denied", "prompt_reference_refused");

      const chosen = models ? await models.launchSelection("agy", prompt) : null;
      assertCurrent();
      const selectedModel = chosen?.modelId && chosen.modelId !== "default" ? chosen.modelId : null;
      const reportedModel = chosen?.modelId ?? null;

      const tracker = runtimeFailureTracker(
        installer,
        "agy",
        permit.binding.agent.agentId,
        JSON.stringify([resolved.command, resolved.env.HOME, installer.proxy.read().revision, permit.binding.agent.configRevision, reportedModel]),
        resolved,
        permit.binding.sessionId,
      );
      const held = tracker.blocked();
      if (held) return { status: "error", error: held };

      const version = installer.list().options.find((row) => row.runtimeId === "agy")?.version ?? null;
      try {
        workspaceRunRuntimeStages(permit)?.setRuntime({
          id: "agy",
          version,
          loginSource: "host",
          model: reportedModel,
          effort: null,
        });
      } catch {
        // diagnostic metadata only
      }

      const signal = options.signal ?? new AbortController().signal;
      const observer = createRuntimeStageProcessObserver(workspaceRunRuntimeStages(permit), "agy", signal, undefined, workspaceRunChatWork(permit));
      const started = Date.now();
      let policy: ReturnType<typeof newWorkspaceNativePolicy> | undefined;

      try {
        assertCurrent();
        const current = installer.resolveBound("agy");
        assertCurrent();
        if (current.loginSource !== "host") return diagnostic("runtime_auth_required");

        policy = newWorkspaceNativePolicy(permit, "agy", current, installer);
        const env: NodeJS.ProcessEnv = { ...current.env, TMPDIR: policy.tempRoot };
        delete env.SSH_CLIENT;
        delete env.SSH_CONNECTION;
        delete env.SSH_TTY;

        const launch = policy.wrap({
          command: current.command,
          args: AGY_ACP_ARGS,
          env,
        });

        const turnTimeoutMs = Math.max(1000, permit.binding.budget.timeoutMs || 600_000);
        const firstEventTimeoutMs = Math.min(turnTimeoutMs, 180_000);

        const res = await runAgyAcpTurn({
          launch,
          cwd: options.ctx.cwd,
          authorizedRoots: [policy.workRoot],
          prompt,
          tier: policy.tier,
          model: selectedModel,
          mcpServers: [],
          signal,
          firstEventTimeoutMs,
          turnTimeoutMs,
          onSpawn: observer.onSpawn,
          onVerifiedUpdate: (update) => observer.onVerifiedAgyUpdate(update),
          onPermissionRequest: (req) => {
            const isCommand = /^(?:run_command|shell|bash|exec|terminal)$/i.test(req.toolName);
            policy?.observeNativeEvent({
              type: isCommand ? "command" : "file",
              status: "started",
              ...(req.paths[0] ? { path: req.paths[0] } : {}),
              operation: req.toolName,
            });
            return policy?.tier === "full-protected" && Boolean(req.allowOnceOptionId);
          },
          assertCurrent,
        });

        observer.finish(res.ok, res.errorCode);
        if (!res.ok) {
          if (signal.aborted || res.errorCode === "interrupted") {
            return { status: "error", error: "Antigravity Runtime execution cancelled" };
          }
          const kind = classifyRuntimeFailure({ code: res.errorCode, timedOut: res.timedOut });
          const message = tracker.failed(kind, Date.now() - started, res.errorFirstLine, undefined, res.admissionReason);
          return { status: "error", error: message };
        }

        assertCurrent();
        policy.collectWorkspaceEvidence();
        const safeText = redactToolSubprocessOutput(res.text, env).trim();
        if (!safeText) {
          const message = tracker.failed("runtime_failed", Date.now() - started);
          return { status: "error", error: message };
        }
        history.push({ role: "assistant", text: safeText, toolUses: [] });
        tracker.succeeded();
        return { status: "completed" };
      } catch (error) {
        if (signal.aborted) return { status: "error", error: "Antigravity Runtime execution cancelled" };
        const kind = runtimeProxyFailure(error)
          ? "runtime_proxy"
          : classifyRuntimeFailure({ code: error instanceof Error ? error.message : undefined });
        const message = tracker.failed(kind, Date.now() - started);
        return { status: "error", error: message };
      } finally {
        observer.finish(false);
        await policy?.close();
      }
    },
  };
}
