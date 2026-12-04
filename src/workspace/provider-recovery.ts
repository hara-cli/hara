import { classifyError, providerFailureCopy, type ErrKind } from "../agent/failover.js";
import { projectRuntimeFailureMessage, runtimeFailureKind } from "../agent-runtime/failure-envelope.js";
import { coreText } from "../i18n/messages.js";
import { providerErrorMetadata } from "../providers/retry.js";
import type { Provider, ProviderErrorMetadata } from "../providers/types.js";
import { isWorkspaceAgentId } from "./agent-binding.js";
import { channelSessionId } from "./channel-session.js";
import { sameWorkspaceResourceBinding, type WorkspaceResourceBinding, type WorkspaceResourceStorage } from "./resource-context.js";
import { canonical, exact, plain, positive, UUID, WorkspaceJsonState } from "./local-state.js";
import { workspaceProviderBillingKind } from "./provider-outcome.js";
import { createHash } from "node:crypto";
import { freezeWorkspaceRunBinding, type WorkspaceRunBinding } from "./run-binding.js";
import { isScopedRunConnection, type ScopedRunConnection } from "./scoped-connections.js";

export const WORKSPACE_PROVIDER_FAILURES = ["connection_model_unavailable", "connection_auth_required", "connection_quota_exhausted", "connection_region_unavailable"] as const;
export type WorkspaceProviderFailure = typeof WORKSPACE_PROVIDER_FAILURES[number];
const BILLING_REJECTION = "400 workspace_provider_subscription_or_billing";
function subscriptionOrBillingFailure(message: string, status?: number, code?: string): boolean {
  return status === 400 && (message === BILLING_REJECTION || workspaceProviderBillingKind(message, status, code) !== undefined);
}

export function workspaceProviderFailure(message: string, metadata?: ProviderErrorMetadata): WorkspaceProviderFailure | null {
  // Native diagnostics have their own recovery UX. Never infer connection/model/account
  // failures from their JSON fields (or from a historical hint appended to that JSON).
  if (runtimeFailureKind(message) !== undefined || subscriptionOrBillingFailure(message, metadata?.status, metadata?.code)) return null;
  if (metadata?.status === 404) return "connection_model_unavailable";
  const kind = classifyError(message, metadata?.status, metadata?.code);
  if (kind === "quota_exhausted") return "connection_quota_exhausted";
  if (kind === "region_unavailable") return "connection_region_unavailable";
  if (kind === "auth") return "connection_auth_required";
  if (/^(?:MODEL_NOT_FOUND|UNSUPPORTED_MODEL|MODEL_NOT_SUPPORTED)$/i.test(metadata?.code ?? "")
    || /(?:model.{0,60}(?:does not support|not supported|not found|unsupported)|not support.{0,30}(?:agent|coding) plan)/i.test(message)) return "connection_model_unavailable";
  return null;
}
function legacyProviderError(reason: string | undefined) {
  const match = /^\[[^\]\r\n]{1,40} error\]\s+(.*)$/s.exec(reason ?? "");
  if (!match) return undefined;
  // Older checkpoints append Hara recovery hints; only the provider's part is evidence.
  const message = match[1]!.split(" — ", 1)[0]!;
  const status = /^(\d{3})\b/.exec(message);
  return { message, status: status ? Number(status[1]) : undefined };
}

/** Older conversations retain only the engine's provider-error prefix. Do not classify arbitrary chat/tool prose. */
export function legacyWorkspaceProviderFailure(reason: string | undefined): WorkspaceProviderFailure | null {
  const error = legacyProviderError(reason);
  return error ? workspaceProviderFailure(error.message, { status: error.status }) : null;
}

export function workspaceProviderSubscriptionOrBillingRejection(reason: string | undefined): boolean {
  const error = legacyProviderError(reason);
  return error ? subscriptionOrBillingFailure(error.message, error.status) : false;
}

export function workspaceProviderLegacyHttpError(reason: string | undefined): boolean {
  const status = legacyProviderError(reason)?.status;
  return status !== undefined && status >= 400 && status < 600;
}

const RECOVERY_COPY_KIND = new Map<string, ErrKind | "model_unavailable">([
  ["connection_model_unavailable", "model_unavailable"],
  ["connection_auth_required", "auth"],
  ["connection_quota_exhausted", "quota_exhausted"],
  ["connection_region_unavailable", "region_unavailable"],
]);

/** A display projection only. The checkpoint and scoped recovery record remain the admission evidence. */
export function workspaceProviderBlockReason(reason: string | undefined, admissionReason: string | null, subscriptionOrBilling = false,
  admissionReasonRuntime?: string): string | null {
  if (reason && runtimeFailureKind(reason) !== undefined && !workspaceProviderLegacyHttpError(reason))
    return projectRuntimeFailureMessage(reason, admissionReasonRuntime);
  if (subscriptionOrBilling) return coreText("core.provider.subscription_or_billing");
  const error = legacyProviderError(reason);
  if (!error) return reason ?? null;
  const kind = RECOVERY_COPY_KIND.get(admissionReason ?? "")
    ?? RECOVERY_COPY_KIND.get(workspaceProviderFailure(error.message, { status: error.status }) ?? "")
    ?? classifyError(error.message, error.status);
  return providerFailureCopy(kind);
}
export class WorkspaceProviderAdmissionError extends Error {
  constructor(readonly reason: WorkspaceProviderFailure | "connection_recovery_unavailable") {
    super(`Workspace continuation refused (${reason}); repair the connection and explicitly start a new task. The original task is retained; no new model call`);
  }
}
interface FailureState {
  schemaVersion: 1; revision: number; resourceBinding: WorkspaceResourceBinding; agentId: string; channelId?: string;
  runId: string | null; reason: WorkspaceProviderFailure | null; route?: string; completionConnection?: ScopedRunConnection;
}
/** Separate, scoped recovery evidence leaves the existing conversation/RunBinding schema unchanged.
 * Each session (private chat, or one channel per Agent) keeps its own evidence, so a later failure in
 * another session never overwrites it. Private-chat files keep their original name and fields. */
export class WorkspaceProviderRecovery {
  private readonly state: WorkspaceJsonState<FailureState>;
  private readonly replacement?: WorkspaceJsonState<FailureState>;
  constructor(storage: WorkspaceResourceStorage, agentId: string, channelId?: string, binding?: Readonly<WorkspaceRunBinding>) {
    if (!isWorkspaceAgentId(agentId)) throw new Error("Invalid provider recovery owner");
    const sessionId = channelId ? channelSessionId(channelId, agentId) : agentId.slice(3);
    this.state = this.openState(storage, `provider-recovery-${sessionId}.json`, agentId, channelId);
    if (!channelId && binding) {
      const route = createHash("sha256").update(canonical(freezeWorkspaceRunBinding(binding))).digest("hex");
      this.replacement = this.openState(storage, `provider-route-${sessionId}-${route.slice(0, 24)}.json`, agentId, undefined, { runId: binding.runId, route });
    }
  }
  private openState(storage: WorkspaceResourceStorage, file: string, agentId: string, channelId?: string, replacement?: { runId: string; route: string }) {
    const fields = ["schemaVersion", "revision", "resourceBinding", "agentId", ...(channelId ? ["channelId"] : []), "runId", "reason", ...(replacement ? ["route", "completionConnection"] : [])];
    const state: WorkspaceJsonState<FailureState> = new WorkspaceJsonState<FailureState>(storage, file, value => {
      if (!plain(value) || !exact(value, fields)
        || value.schemaVersion !== 1 || !positive(value.revision) || value.agentId !== agentId || (channelId && value.channelId !== channelId)
        || !sameWorkspaceResourceBinding(value.resourceBinding as WorkspaceResourceBinding, state.binding())
        || typeof value.runId !== "string" || !UUID.test(value.runId) || (replacement && (value.runId !== replacement.runId
          || value.route !== replacement.route || !isScopedRunConnection(value.completionConnection)))
        || !(replacement && value.reason === null) && !WORKSPACE_PROVIDER_FAILURES.includes(value.reason as WorkspaceProviderFailure)) {
        throw new WorkspaceProviderAdmissionError("connection_recovery_unavailable");
      }
      return structuredClone(value) as unknown as FailureState;
    }, () => ({ schemaVersion: 1, revision: 0, resourceBinding: state.binding(), agentId, ...(channelId ? { channelId } : {}),
      runId: null, reason: null, ...replacement }));
    return state;
  }
  /** This record can only affect the replacement binding. If publishing the conversation fails,
   * the original binding still reads its original failure across a restart. */
  prepareReplacement(runId: string, completionConnection: ScopedRunConnection): void {
    const state = this.replacement, before = state?.read();
    if (!state || before?.runId !== runId) throw new WorkspaceProviderAdmissionError("connection_recovery_unavailable");
    if (before.reason) throw new WorkspaceProviderAdmissionError(before.reason);
    if (before.revision === 0) state.update(0, value => ({ ...value, completionConnection }));
    else if (canonical(before.completionConnection) !== canonical(completionConnection)) throw new WorkspaceProviderAdmissionError("connection_recovery_unavailable");
  }
  completionConnection(): Readonly<ScopedRunConnection> | undefined { return this.replacement?.read().completionConnection; }
  private recoveryState() {
    return this.replacement && this.replacement.read().revision > 0 ? this.replacement : this.state;
  }
  reason(runId: string): WorkspaceProviderFailure | null {
    const value = this.recoveryState().read(); return value.runId === runId ? value.reason : null;
  }
  observe(provider: Provider, runId: string): Provider {
    const record = (message: string, metadata?: ProviderErrorMetadata) => {
      const reason = workspaceProviderFailure(message, metadata); if (!reason) return;
      const state = this.recoveryState(), before = state.read();
      state.update(before.revision, value => ({ ...value, runId, reason }));
    };
    return {
      id: provider.id, model: provider.model, supportsToolImages: provider.supportsToolImages, trailingTurnContext: provider.trailingTurnContext,
      connection: provider.connection,
      ...(provider.prepareTurn ? { prepareTurn: provider.prepareTurn.bind(provider) } : {}),
      ...(provider.connectionHealth ? { connectionHealth: provider.connectionHealth.bind(provider) } : {}),
      async turn(args) {
        try {
          const result = await provider.turn(args);
          if (result.stop === "error" && !args.signal?.aborted) {
            record(result.errorMsg ?? "", result.errorMetadata);
          }
          return result;
        } catch (error) {
          if (!args.signal?.aborted) record(error instanceof Error ? error.message : "", providerErrorMetadata(error));
          throw error;
        }
      },
    };
  }
}
