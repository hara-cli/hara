import { randomUUID } from "node:crypto";
import type { LocalWorkspaceApproval, LocalWorkspaceHost } from "../workspace/local-host.js";
import type { AgentRuntimeId } from "../agent-runtime/bindings.js";
import type { RuntimePermissionTier } from "../agent-runtime/execution-policy.js";
import type { ComputerLocalMaxTier } from "./local-authority.js";
import type { ComputerDispatchFrame, ComputerOutboundFrame } from "./protocol.js";
import { readWorkspaceFile, validateAttachedPaths, WorkspaceFileError } from "./workspace-files.js";

export type ComputerTurnReceipt = Extract<ComputerOutboundFrame, { type: "turn.completed" }>["receipt"];

export interface ComputerTurnProgressEvent {
  readonly stage: "starting" | "thinking" | "tool" | "verifying";
  readonly toolKind?: "read" | "write" | "search" | "command" | "verify" | "generic";
  readonly summary: string;
}

export interface ComputerApprovalPrompt {
  readonly kind: "TOOL_EXECUTION" | "CREATE_AGENT" | "SCOPE_CHANGE";
  readonly title: string;
  readonly safeSummary: string;
  readonly commandPreviewRedacted?: string;
  readonly requiredApproverPolicy: "COMPUTER_OWNER" | "REALM_ADMIN";
  /** Approval wait timeout in ms (bounded 50..300_000, default 120_000). */
  readonly ttlMs?: number;
}

export type ComputerTurnOutcome =
  | { readonly ok: true; readonly replyBody: string; readonly receipt: ComputerTurnReceipt }
  | {
    readonly ok: false;
    readonly errorCode: string;
    readonly safeMessage: string;
    readonly cancelled?: boolean;
    readonly receipt?: ComputerTurnReceipt;
  };

export interface ComputerTurnExecutionContext {
  readonly dispatch: ComputerDispatchFrame;
  readonly effectiveTier: RuntimePermissionTier;
  readonly maxTier: ComputerLocalMaxTier;
  readonly signal: AbortSignal;
  readonly reportProgress: (event: ComputerTurnProgressEvent) => void;
  readonly requestApproval: (prompt: ComputerApprovalPrompt) => Promise<"APPROVE" | "DECLINE">;
}

export interface ComputerTurnExecutor {
  execute(context: ComputerTurnExecutionContext): Promise<ComputerTurnOutcome>;
}

/**
 * Intersection of local operator ceiling and remote dispatch permission tier.
 * Never escalates above maxTier; returns null when the remote request exceeds
 * the local cap (caller must fail closed with COMPUTER_TIER_EXCEEDS_LOCAL_CAP).
 */
export function resolveEffectiveLocalTier(
  maxTier: ComputerLocalMaxTier,
  requested: ComputerDispatchFrame["permissionTier"],
): RuntimePermissionTier | null {
  if (maxTier === "controlled" && requested === "FULL_PROTECTED") return null;
  if (requested === "FULL_PROTECTED" && maxTier === "full-protected") return "full-protected";
  return "controlled";
}

export function resolveHostRuntimeId(runtimeId: ComputerDispatchFrame["runtimeId"]): AgentRuntimeId {
  return runtimeId === "claude-code" ? "claude" : runtimeId;
}

const MAX_ATTACHMENT_INLINE_BYTES = 16_384;
const MAX_TOTAL_ATTACHMENT_INLINE_BYTES = 32_768;

/**
 * Safely assembles verified channel recentMessages (group chat / DM history)
 * and read-only attachedPaths content into a bounded, source-labelled prompt
 * with clear untrusted-data boundaries to resist prompt injection.
 */
export function buildControlledTurnPrompt(input: Readonly<{
  dispatch: ComputerDispatchFrame;
  validatedAttachedPaths: readonly string[];
  workspaceRoot?: string;
  assertCurrent: () => void;
}>): string {
  const sections: string[] = [];

  if (input.dispatch.recentMessages.length > 0) {
    const historyLines = input.dispatch.recentMessages.map(message =>
      `[${message.createdAt}] [${message.authorKind}: ${message.authorName}]: ${message.body}`,
    );
    sections.push(
      "<channel_context source=\"verified_collab_history\" trust=\"conversation_data\">\n"
      + historyLines.join("\n")
      + "\n</channel_context>",
    );
  }

  if (input.validatedAttachedPaths.length > 0) {
    sections.push(`[Attached workspace files: ${input.validatedAttachedPaths.join(", ")}]`);
    if (input.workspaceRoot) {
      let remaining = MAX_TOTAL_ATTACHMENT_INLINE_BYTES;
      for (const relPath of input.validatedAttachedPaths) {
        if (remaining <= 0) break;
        const cap = Math.min(MAX_ATTACHMENT_INLINE_BYTES, remaining);
        const file = readWorkspaceFile(input.workspaceRoot, relPath, cap, input.assertCurrent);
        remaining -= Buffer.byteLength(file.content, "utf8");
        const truncatedAttr = file.truncated ? " truncated=\"true\"" : "";
        sections.push(
          `<attached_workspace_file path="${relPath}"${truncatedAttr}>\n`
          + file.content
          + "\n</attached_workspace_file>",
        );
      }
    }
  }

  if (sections.length === 0) {
    return input.dispatch.prompt;
  }

  return `${sections.join("\n\n")}\n\n<current_request>\n${input.dispatch.prompt}\n</current_request>`;
}

function toToolKind(name: string): ComputerTurnProgressEvent["toolKind"] {
  const lower = name.toLowerCase();
  if (lower.includes("read") || lower.includes("list") || lower.includes("stat")) return "read";
  if (lower.includes("write") || lower.includes("edit") || lower.includes("patch")) return "write";
  if (lower.includes("search") || lower.includes("grep") || lower.includes("glob") || lower.includes("web")) return "search";
  if (lower.includes("cmd") || lower.includes("shell") || lower.includes("exec") || lower.includes("bash") || lower.includes("command")) return "command";
  if (lower.includes("verify") || lower.includes("test") || lower.includes("check")) return "verify";
  return "generic";
}

function safeLine(raw: string, maxLength: number): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
  if (!cleaned) return "Working";
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function safeReplyBody(raw: string): string {
  if (raw.length <= 8192) return raw;
  return raw.slice(0, 8192);
}

function sanitizeToolNames(names: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const name of names) {
    if (/^[A-Za-z0-9_.:-]{1,80}$/.test(name)) unique.add(name);
    if (unique.size >= 64) break;
  }
  return [...unique];
}

export interface LocalHostTurnExecutorOptions {
  readonly host: LocalWorkspaceHost;
  readonly maxTier: ComputerLocalMaxTier;
  readonly assertCurrent: () => void;
  readonly workspaceRoot?: string;
  /** Optional pre-created isolated workspace (with verified Tier-1 local runtimes registered). */
  readonly initialWorkspace?: Readonly<{ workspaceId: string; agentId: string }>;
  /** Optional synthetic setup for isolated integration tests only; never from remote frames. */
  readonly configureSynthetic?: boolean;
  /** Optional listener registration hooks bridged from LocalWorkspaceHost options. */
  readonly onHostTrace?: (listener: (event: ComputerTurnProgressEvent) => void) => () => void;
  readonly onHostChange?: (listener: () => void) => () => void;
}

/**
 * Controlled execution adapter backed by an already-prepared, isolated
 * LocalWorkspaceHost. Enforces effectiveTier <= maxTier, rechecks local
 * workspace/lease identity before and after execution, bridges Host approval
 * cards to remote turn.approval_request, and drains Host cancellation on abort.
 */
export function createLocalHostTurnExecutor(options: LocalHostTurnExecutorOptions): ComputerTurnExecutor {
  const clientId = "computer-connector";
  let workspaceId: string | undefined = options.initialWorkspace?.workspaceId;
  let mainAgentId: string | undefined = options.initialWorkspace?.agentId;
  let executionQueue: Promise<void> = Promise.resolve();

  function ensureWorkspace(): { workspaceId: string; agentId: string } {
    options.assertCurrent();
    if (workspaceId && mainAgentId) return { workspaceId, agentId: mainAgentId };
    const existing = options.host.list();
    const created = options.host.createWorkspace("Computer Workspace", existing.revision, true);
    workspaceId = created.workspaceId;
    mainAgentId = created.selectedAgentId;
    if (options.configureSynthetic) {
      options.host.configureSynthetic(workspaceId, 0);
    }
    options.host.select(clientId, workspaceId, options.host.list().revision);
    options.host.setLiveTraceCapability(clientId, true);
    return { workspaceId, agentId: mainAgentId };
  }

  async function runSingle(context: ComputerTurnExecutionContext): Promise<ComputerTurnOutcome> {
    const startedAt = performance.now();
    const { dispatch, effectiveTier, signal } = context;
    if (signal.aborted) {
      return { ok: false, errorCode: "COMPUTER_TURN_CANCELLED", safeMessage: "Turn cancelled.", cancelled: true };
    }
    try {
      options.assertCurrent();
    } catch {
      return { ok: false, errorCode: "COMPUTER_WORKSPACE_CHANGED", safeMessage: "Local workspace identity changed." };
    }

    let validatedAttachedPaths: readonly string[] = [];
    if (dispatch.attachedPaths && dispatch.attachedPaths.length > 0) {
      if (!options.workspaceRoot) {
        return {
          ok: false,
          errorCode: "COMPUTER_ATTACHMENT_INVALID",
          safeMessage: "Workspace attachments require a bound local workspace.",
        };
      }
      try {
        validatedAttachedPaths = validateAttachedPaths(options.workspaceRoot, dispatch.attachedPaths, options.assertCurrent);
      } catch (error) {
        if (error instanceof WorkspaceFileError && error.code === "COMPUTER_WORKSPACE_CHANGED") {
          return { ok: false, errorCode: "COMPUTER_WORKSPACE_CHANGED", safeMessage: "Local workspace identity changed." };
        }
        return {
          ok: false,
          errorCode: "COMPUTER_ATTACHMENT_INVALID",
          safeMessage: "One or more attached workspace paths are invalid or forbidden.",
        };
      }
    }

    let effectivePrompt: string;
    try {
      effectivePrompt = buildControlledTurnPrompt({
        dispatch,
        validatedAttachedPaths,
        workspaceRoot: options.workspaceRoot,
        assertCurrent: options.assertCurrent,
      });
    } catch (error) {
      if (error instanceof WorkspaceFileError && error.code === "COMPUTER_WORKSPACE_CHANGED") {
        return { ok: false, errorCode: "COMPUTER_WORKSPACE_CHANGED", safeMessage: "Local workspace identity changed." };
      }
      return {
        ok: false,
        errorCode: "COMPUTER_ATTACHMENT_INVALID",
        safeMessage: "One or more attached workspace files could not be read safely.",
      };
    }

    const { workspaceId: wsId, agentId } = ensureWorkspace();
    const hostRuntimeId = resolveHostRuntimeId(dispatch.runtimeId);

    // Align agent runtime and strictly enforce effectiveTier <= maxTier.
    const beforeSnapshot = options.host.snapshot(wsId, agentId, clientId);
    const agent = beforeSnapshot.agents.find(row => row.agentId === agentId);
    if (!agent) {
      return { ok: false, errorCode: "COMPUTER_WORKSPACE_UNAVAILABLE", safeMessage: "Local workspace agent is unavailable." };
    }
    let configRevision = agent.configRevision;
    let agentEpoch = agent.agentEpoch;
    if (agent.runtime.id !== hostRuntimeId) {
      try {
        const updated = options.host.setAgentRuntime(wsId, agentId, hostRuntimeId, configRevision, agentEpoch);
        configRevision = updated.configRevision;
        agentEpoch = updated.agentEpoch;
      } catch {
        return { ok: false, errorCode: "COMPUTER_RUNTIME_UNAVAILABLE", safeMessage: "Requested runtime is unavailable on this computer." };
      }
    }
    if (agent.permissionTier !== effectiveTier) {
      try {
        const updated = options.host.setAgentPermissionTier(wsId, agentId, effectiveTier, configRevision, agentEpoch);
        configRevision = updated.configRevision;
        agentEpoch = updated.agentEpoch;
      } catch {
        return { ok: false, errorCode: "COMPUTER_TIER_UNAVAILABLE", safeMessage: "Requested permission tier is unavailable on this computer." };
      }
    }

    const historyBeforeCount = beforeSnapshot.conversation.history.length;
    context.reportProgress({ stage: "starting", summary: "Starting turn on local computer" });

    const seenApprovals = new Set<string>();
    const approvalWork: Promise<void>[] = [];
    const pumpApprovals = () => {
      if (signal.aborted) return;
      let snap;
      try { snap = options.host.snapshot(wsId, agentId, clientId); } catch { return; }
      for (const card of snap.approvals) {
        if (seenApprovals.has(card.id)) continue;
        seenApprovals.add(card.id);
        const approvalPromise = (async () => {
          const prompt = mapHostApprovalToPrompt(card);
          const decision = await context.requestApproval(prompt);
          try {
            options.host.answerApproval(clientId, wsId, card.id, decision === "APPROVE");
          } catch { /* card already settled or dismissed */ }
        })();
        approvalWork.push(approvalPromise);
      }
    };

    const unsubTrace = options.onHostTrace?.(event => {
      if (!signal.aborted) context.reportProgress(event);
    });
    const unsubChange = options.onHostChange?.(() => {
      pumpApprovals();
    });

    let runId: string | undefined;
    const onAbort = () => {
      if (runId) {
        try { options.host.cancel(wsId, agentId, runId, clientId); } catch { /* already settled */ }
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      const started = await options.host.start(clientId, wsId, agentId, effectivePrompt, randomUUID());
      runId = started.runId;
      if (signal.aborted) {
        try { options.host.cancel(wsId, agentId, runId, clientId); } catch { /* already settled */ }
      }
      pumpApprovals();
      await options.host.wait(runId);
      await Promise.allSettled(approvalWork);
    } catch {
      await Promise.allSettled(approvalWork);
      if (signal.aborted) {
        return { ok: false, errorCode: "COMPUTER_TURN_CANCELLED", safeMessage: "Turn cancelled.", cancelled: true };
      }
      return { ok: false, errorCode: "COMPUTER_TURN_EXECUTION_FAILED", safeMessage: "Local workspace turn failed." };
    } finally {
      signal.removeEventListener("abort", onAbort);
      unsubTrace?.();
      unsubChange?.();
    }

    try {
      options.assertCurrent();
    } catch {
      return { ok: false, errorCode: "COMPUTER_WORKSPACE_CHANGED", safeMessage: "Local workspace identity changed." };
    }

    const after = options.host.snapshot(wsId, agentId, clientId);
    const newEntries = after.conversation.history.slice(historyBeforeCount);
    const toolNames = newEntries.flatMap(entry =>
      entry.role === "tool" ? entry.results.map(result => result.name) : [],
    );
    const usage = after.conversation.runUsage ?? after.conversation.usage;
    const receipt: ComputerTurnReceipt = {
      engine: dispatch.runtimeId,
      model: safeLine(dispatch.model, 160),
      durationMs: Math.max(0, Math.floor(performance.now() - startedAt)),
      modelCalls: Math.max(0, Math.floor(usage?.modelCalls ?? 0)),
      toolCalls: Math.max(0, Math.floor(usage?.toolCalls ?? toolNames.length)),
      verifiedTools: sanitizeToolNames(toolNames),
      outcome: after.conversation.state === "completed" ? "completed" : "needs_input",
    };

    if (signal.aborted || after.conversation.state === "cancelled") {
      return {
        ok: false,
        errorCode: "COMPUTER_TURN_CANCELLED",
        safeMessage: "Turn cancelled.",
        cancelled: true,
        receipt,
      };
    }

    const assistantEntry = [...newEntries].reverse().find(entry => entry.role === "assistant" && typeof entry.text === "string" && entry.text.trim().length > 0);
    if (after.conversation.state === "completed") {
      return {
        ok: true,
        replyBody: safeReplyBody(assistantEntry && assistantEntry.role === "assistant" ? assistantEntry.text : ""),
        receipt,
      };
    }

    return {
      ok: false,
      errorCode: "COMPUTER_TURN_EXECUTION_FAILED",
      safeMessage: safeLine(after.conversation.blockReason || "Turn did not complete.", 200),
      receipt,
    };
  }

  return {
    execute(context: ComputerTurnExecutionContext): Promise<ComputerTurnOutcome> {
      // Serialize turns on the isolated LocalWorkspaceHost to avoid cross-turn
      // conversation interleaving on the single workspace main agent.
      const run = executionQueue.then(() => runSingle(context), () => runSingle(context));
      executionQueue = run.then(() => undefined, () => undefined);
      return run;
    },
  };
}

export function mapHostLiveTraceToProgress(frame: {
  readonly phase?: string;
  readonly tool?: { readonly name?: string; readonly label?: string } | null;
  readonly status?: string;
}): ComputerTurnProgressEvent | null {
  if (frame.tool?.name) {
    return {
      stage: "tool",
      toolKind: toToolKind(frame.tool.name),
      summary: safeLine(frame.tool.label || `Running ${frame.tool.name}`, 200),
    };
  }
  if (frame.phase === "verifying") {
    return { stage: "verifying", summary: "Verifying local result" };
  }
  if (frame.phase === "thinking" || frame.phase === "running") {
    return { stage: "thinking", summary: "Thinking on local computer" };
  }
  return null;
}

function mapHostApprovalToPrompt(card: LocalWorkspaceApproval): ComputerApprovalPrompt {
  const draft = card.draft as Record<string, unknown>;
  if (card.kind === "agent_create") {
    const label = typeof draft.displayName === "string" ? draft.displayName : typeof draft.username === "string" ? draft.username : "colleague";
    return {
      kind: "CREATE_AGENT",
      title: safeLine(`Approve colleague ${label}`, 160),
      safeSummary: safeLine(`Create local workspace colleague ${label}`, 200),
      requiredApproverPolicy: "REALM_ADMIN",
    };
  }
  if (card.kind === "extension_call") {
    const toolName = typeof draft.toolName === "string" ? draft.toolName : "tool";
    const action = typeof draft.action === "string" ? draft.action : "exec";
    const target = typeof draft.target === "string" ? draft.target : "";
    return {
      kind: "TOOL_EXECUTION",
      title: safeLine(`Approve tool ${toolName}`, 160),
      safeSummary: safeLine(`Run ${action} via ${toolName}`, 200),
      ...(target ? { commandPreviewRedacted: safeLine(`${action} ${target}`, 200) } : {}),
      requiredApproverPolicy: "COMPUTER_OWNER",
    };
  }
  return {
    kind: "SCOPE_CHANGE",
    title: safeLine(`Approve workspace ${card.kind}`, 160),
    safeSummary: safeLine(`Local workspace requested ${card.kind}`, 200),
    requiredApproverPolicy: "COMPUTER_OWNER",
  };
}
