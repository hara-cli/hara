import { classifyError, providerFailureCopy, type ErrKind } from "../agent/failover.js";
import { runtimeFailureKind } from "../agent-runtime/failure-envelope.js";
import { coreText } from "../i18n/messages.js";
import { providerErrorMetadata } from "../providers/retry.js";
import type { Provider, ProviderErrorMetadata } from "../providers/types.js";
import { isWorkspaceAgentId } from "./agent-binding.js";
import { channelSessionId } from "./channel-session.js";
import { sameWorkspaceResourceBinding, type WorkspaceResourceBinding, type WorkspaceResourceStorage } from "./resource-context.js";
import { exact, plain, positive, UUID, WorkspaceJsonState } from "./local-state.js";

export const WORKSPACE_PROVIDER_FAILURES = ["connection_model_unavailable", "connection_auth_required", "connection_quota_exhausted", "connection_region_unavailable"] as const;
export type WorkspaceProviderFailure = typeof WORKSPACE_PROVIDER_FAILURES[number];
const BILLING_REJECTION = "400 workspace_provider_subscription_or_billing";
const BILLING_MESSAGES = [
  /^(?:(?:your|the) )?(?:(?:account )?(?:has )?no (?:active|valid) (?:coding\s*plan\s+)?subscription|(?:coding\s*plan\s+)?subscription (?:has expired|expired|is (?:inactive|invalid|expired)))(?=$|[.,:; (])/iu,
  /^(?:(?:your|the) )?(?:account is in arrears|account balance is insufficient|insufficient account balance|billing (?:is )?(?:inactive|disabled)|billing hard limit reached)(?=$|[.,:; (])/iu,
  /^(?:[帳账賬][號号戶户])?(?:沒有|没有|無|无)有效的?\s*(?:coding\s*plan\s*)?[訂订][閱阅](?=$|[，。；：,.(（])/iu,
  /^(?:coding\s*plan\s*)?[訂订][閱阅](?:已)?(?:過期|过期|無效|无效|失效)(?=$|[，。；：,.(（])/iu,
  /^(?:[帳账賬][號号戶户])?(?:已?欠[費费]|[餘余][額额]不足)(?=$|[，。；：,.(（])/u,
];

function subscriptionOrBillingFailure(message: string, status?: number): boolean {
  if (status !== 400 || runtimeFailureKind(message) !== undefined) return false;
  const text = message.replace(/^(?:400\s+)+/u, "").trim();
  return message === BILLING_REJECTION || BILLING_MESSAGES.some(pattern => pattern.test(text));
}

export function workspaceProviderFailure(message: string, metadata?: ProviderErrorMetadata): WorkspaceProviderFailure | null {
  // Native diagnostics have their own recovery UX. Never infer connection/model/account
  // failures from their JSON fields (or from a historical hint appended to that JSON).
  if (runtimeFailureKind(message) !== undefined || subscriptionOrBillingFailure(message, metadata?.status)) return null;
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

const RECOVERY_COPY_KIND = new Map<string, ErrKind | "model_unavailable">([
  ["connection_model_unavailable", "model_unavailable"],
  ["connection_auth_required", "auth"],
  ["connection_quota_exhausted", "quota_exhausted"],
  ["connection_region_unavailable", "region_unavailable"],
]);

/** A display projection only. The checkpoint and scoped recovery record remain the admission evidence. */
export function workspaceProviderBlockReason(reason: string | undefined, admissionReason: string | null, subscriptionOrBilling = false): string | null {
  if (runtimeFailureKind(reason) !== undefined) return reason ?? null;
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
  runId: string | null; reason: WorkspaceProviderFailure | null;
}
/** Separate, scoped recovery evidence leaves the existing conversation/RunBinding schema unchanged.
 * Each session (private chat, or one channel per Agent) keeps its own evidence, so a later failure in
 * another session never overwrites it. Private-chat files keep their original name and fields. */
export class WorkspaceProviderRecovery {
  private readonly state: WorkspaceJsonState<FailureState>;
  constructor(storage: WorkspaceResourceStorage, agentId: string, channelId?: string) {
    if (!isWorkspaceAgentId(agentId)) throw new Error("Invalid provider recovery owner");
    const sessionId = channelId ? channelSessionId(channelId, agentId) : agentId.slice(3);
    const fields = ["schemaVersion", "revision", "resourceBinding", "agentId", ...(channelId ? ["channelId"] : []), "runId", "reason"];
    this.state = new WorkspaceJsonState(storage, `provider-recovery-${sessionId}.json`, value => {
      if (!plain(value) || !exact(value, fields)
        || value.schemaVersion !== 1 || !positive(value.revision) || value.agentId !== agentId || (channelId && value.channelId !== channelId)
        || !sameWorkspaceResourceBinding(value.resourceBinding as WorkspaceResourceBinding, this.state.binding())
        || typeof value.runId !== "string" || !UUID.test(value.runId) || !WORKSPACE_PROVIDER_FAILURES.includes(value.reason as WorkspaceProviderFailure)) {
        throw new WorkspaceProviderAdmissionError("connection_recovery_unavailable");
      }
      return structuredClone(value) as unknown as FailureState;
    }, () => ({ schemaVersion: 1, revision: 0, resourceBinding: this.state.binding(), agentId, ...(channelId ? { channelId } : {}), runId: null, reason: null }));
  }
  reason(runId: string): WorkspaceProviderFailure | null {
    const value = this.state.read(); return value.runId === runId ? value.reason : null;
  }
  observe(provider: Provider, runId: string): Provider {
    const record = (message: string, metadata?: ProviderErrorMetadata) => {
      const reason = workspaceProviderFailure(message, metadata); if (!reason) return;
      const before = this.state.read();
      this.state.update(before.revision, value => ({ ...value, runId, reason }));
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
            const message = result.errorMsg ?? "";
            record(message, result.errorMetadata);
            // Keep the cause and status while discarding provider-supplied account/request IDs, links and prose.
            if (subscriptionOrBillingFailure(message, result.errorMetadata?.status)) return { ...result, errorMsg: BILLING_REJECTION };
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
