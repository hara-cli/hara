/** Provider-neutral conversation + provider interface (multi-provider core). */
import type { OrganizationExecutionPolicy } from "../org/roles.js";
import type {
  ProviderConnectionDescriptor,
  ProviderConnectionHealthSnapshot,
} from "./connection-health.js";

export type ToolUse = { id: string; name: string; input: any };
export type ToolResult = {
  id: string;
  name: string;
  content: string;
  isError?: boolean;
  /** Ephemeral, engine-owned snapshots for this model request only. Never persist in a transcript. */
  images?: ImageAttachment[];
};
export interface ResponsesReasoningItem {
  type: "reasoning";
  id: string;
  summary: Array<{ type: "summary_text"; text: string }>;
  content?: Array<{ type: "reasoning_text"; text: string }>;
  encrypted_content?: string | null;
  status?: "in_progress" | "completed" | "incomplete";
}

export const MAX_ASSISTANT_CONTINUATION_ITEMS = 64;
export const MAX_ASSISTANT_CONTINUATION_CHARS = 128_000;

/** Provider-owned state that must be returned unchanged beside a tool call on the next stateless request.
 * It is deliberately separate from visible assistant text: renderers never need private reasoning, while
 * Responses and DeepSeek Chat require it for correct multi-step tool execution. */
export type AssistantContinuation =
  | { type: "responses_reasoning"; items: ResponsesReasoningItem[] }
  | { type: "chat_reasoning"; text: string };
/** An image the user attached to a turn. Only the path rides in history (sessions stay small); the
 *  bytes are read + base64-encoded by each provider at request time. */
export type ImageAttachment = { path: string; mediaType: string };
/** Inline bytes cross the tool boundary, never a model/server-controlled local path or resource URI. */
export type ToolImageInput = { data: string | Uint8Array; mediaType: string };
/** Safe, display-only attachment metadata. Absolute local paths never cross back to a renderer. */
export type UserAttachmentView = {
  kind: "image" | "file" | "directory";
  name: string;
  mediaType?: string;
  byteSize?: number;
  strategy:
    | "native-image"
    | "vision-sidecar"
    | "inline-or-agent-tool"
    | "directory-inventory";
};

export type NeutralMsg =
  | {
      role: "user";
      content: string;
      /** Original renderer-safe text before @mentions, skills, and attachment context are expanded. */
      displayContent?: string;
      images?: ImageAttachment[];
      attachments?: UserAttachmentView[];
      imageDescription?: string;
    }
  | { role: "assistant"; text: string; toolUses: ToolUse[]; continuation?: AssistantContinuation }
  | { role: "tool"; results: ToolResult[] };

export type ToolSpec = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
};

/** Prompt metadata is additive: `system` remains the fully rendered string for provider and custom
 * provider compatibility, while built-in providers may use these deterministic boundaries for caching.
 * Parts must be ordered static → session → turn so a changing task suffix never invalidates the reusable
 * core/project prefix. */
export type SystemPromptStability = "static" | "session" | "turn";
export type SystemPromptSource = "core" | "runtime" | "channel" | "project" | "task" | "memory" | "role" | "skill";
export interface SystemPromptPart {
  id: string;
  stability: SystemPromptStability;
  source: SystemPromptSource;
  content: string;
  /** Short content identity for cache/debug telemetry. It never contains prompt text. */
  digest: string;
}

export interface TurnResult {
  text: string;
  toolUses: ToolUse[];
  stop: "end" | "tool_use" | "error";
  /** Opaque-to-the-UI provider state needed to continue this exact tool-call turn. */
  continuation?: AssistantContinuation;
  /** Host-native adapter fact after a successful terminal frame; never a replay permission. */
  nativeContinuation?: "available" | "unavailable";
  errorMsg?: string;
  /** Bounded, credential-free transport facts used by the central replay-safe retry policy. */
  errorMetadata?: ProviderErrorMetadata;
  /** Request transport token telemetry for context sizing and diagnostics only.
   * It is not billable cost, subscription credit usage, or remaining entitlement. */
  usage?: {
    input: number;
    output: number;
    /** Input tokens served from a provider cache. This remains transport telemetry, not a bill. */
    cachedInput?: number;
    /** Output tokens consumed by provider reasoning, when the endpoint reports the split. */
    reasoningOutput?: number;
  };
}

export interface ProviderErrorMetadata {
  /** Host native adapter only: the control RPC failed before any model input was submitted. */
  nativeControlFailure?: "codex_thread_start_failed" | "codex_resume_failed_history_preserved";
  status?: number;
  retryAfterMs?: number;
  code?: string;
}

export interface ProviderRetryEvent {
  provider: string;
  model: string;
  /** Attempt that failed; attempts are one-based. */
  attempt: number;
  nextAttempt: number;
  kind: "rate_limit" | "overloaded" | "timeout" | "transient";
  delayMs: number;
  elapsedMs: number;
  status?: number;
}

export interface AssistantPreviewDelta { nativeTurnId: string; itemId: string; text: string }

export interface TurnArgs {
  system: string;
  /** Optional structured boundaries for cache-aware providers. `system` is always authoritative; a
   * provider must fall back to it if these parts do not reproduce the same text exactly. */
  systemParts?: SystemPromptPart[];
  history: NeutralMsg[];
  tools: ToolSpec[];
  onText: (delta: string) => void;
  /** Draft-only local prose, separate from governed/canonical completion output. */
  onAssistantPreview?: (value: AssistantPreviewDelta) => void;
  /** Current, sanitized checklist from the native Kimi ACP session. Live view only. */
  onPublicPlan?: (plan: import("../workspace/live-plan.js").WorkspaceLivePlan) => void;
  /** Explicit provider-public summary fragments for ephemeral Host display. The receiver must redact before projection. */
  onPublicReasoningSummary?: (delta: string, knownSecrets: readonly string[]) => void;
  /** stream reasoning/thinking deltas (shown dimmed); optional, provider-dependent */
  onReasoning?: (delta: string) => void;
  /** Payload-free fact: the provider returned private reasoning, including an opaque block.
   * Used by quoted rounds to refuse a tool continuation they cannot safely retain. */
  onPrivateReasoning?: () => void;
  /** ANY stream activity (a content/reasoning/tool-call chunk arrived) — resets the stall watchdog even
   *  for chunks we don't render. Critical for reasoning models: they emit reasoning_content (possibly
   *  suppressed) for a long time before the first `content` token, and without this the watchdog would
   *  time out mid-thinking. Providers call it on every chunk; the loop keeps the connection considered
   *  alive. */
  onActivity?: () => void;
  /** One credential-free event before a replay-safe transport retry sleeps. */
  onRetry?: (event: ProviderRetryEvent) => void;
  /** abort the in-flight request (user interrupt) */
  signal?: AbortSignal;
  /** Company persona/policy snapshot expected by the caller. Organization-bound providers refresh Control
   * immediately before the network request and refuse to send when this version has changed. */
  organizationPolicyVersion?: number;
}

/** Opening bytes of the engine's per-request trailing context message (see `trailingTurnContext`). Cache-aware
 * providers use it to keep that changing block out of a cached prefix. */
export const TURN_CONTEXT_OPEN = "<system-reminder>\n# Engine turn context\n";

export interface ProviderExecutionSnapshot {
  organizationPolicyVersion?: number;
  /** Exact in-memory policy returned by the same authenticated Control response as the version above.
   * Callers must not reconstruct the authorization receipt by rereading a concurrently refreshed cache. */
  organizationPolicy?: OrganizationExecutionPolicy;
}

export interface Provider {
  id: string;
  model: string;
  /** Explicit native tool-media capability of this exact route. Missing/unknown never authorizes
   * media forwarding; the session may independently select its configured vision-first route. */
  readonly supportsToolImages?: boolean;
  /** This route keeps a trailing engine `<system-reminder>` user message valid and benefits from a
   * byte-stable system prompt (prefix caching). When true, the agent loop sends per-request state — clock,
   * accepted brief, checkpoint — as the last history message instead of a changing system suffix. Missing
   * or false keeps the single system prompt, so custom providers and test doubles see no contract change. */
  readonly trailingTurnContext?: boolean;
  /** Redacted runtime identity and capability snapshot for this exact account/model route. The internal
   * health key is never returned by settings APIs or written to a session transcript. */
  connection?: ProviderConnectionDescriptor;
  /** Process-local view used by route selection. It contains no endpoint, credential, or error body. */
  connectionHealth?: () => ProviderConnectionHealthSnapshot;
  /** Optional preflight for providers bound to a mutable external authorization boundary. Agent loops
   * call this before composing every model round so a freshly tightened organization policy can change
   * the advertised tool surface and approval floor before any prompt leaves the machine. Direct callers
   * remain protected by the provider's own turn() implementation. */
  prepareTurn?(history: NeutralMsg[], signal?: AbortSignal): Promise<ProviderExecutionSnapshot | void>;
  turn(args: TurnArgs): Promise<TurnResult>;
}
