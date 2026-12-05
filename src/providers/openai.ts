import OpenAI from "openai";
import type { Provider, NeutralMsg, ToolUse, TurnArgs, TurnResult } from "./types.js";
import { imageToBase64 } from "../images.js";
import { readToolImageToBase64, TOOL_IMAGE_UNAVAILABLE_NOTE, TOOL_IMAGE_UNSUPPORTED_NOTE } from "../tools/tool-images.js";
import { classifyVision } from "../vision.js";
import { safeModelNetworkFailureMessage } from "../network/model-fetch.js";
import { safeProviderErrorMessage } from "./errors.js";
import { providerErrorMetadata } from "./retry.js";
import { reasoningParams, type Effort, type ReasoningStyle } from "./reasoning.js";
import { applyReasoningParams, reasoningRouteKey, sendWithReasoningFallback } from "./reasoning-fallback.js";
import { resolvePlatform } from "./registry.js";

/** Assemble streamed tool-call fragments into tool uses. CRITICAL: non-empty arguments that don't parse
 *  mean the model was cut off MID tool-call (almost always the output-length limit on a big write_file /
 *  bash). Silently substituting `{}` makes the model loop forever — it calls write_file with no path, bash
 *  with `command: undefined` (`/bin/sh: undefined: command not found`), sees the failure, and retries,
 *  never realizing its OUTPUT was truncated. So we surface it as an actionable error instead. Exported for
 *  tests. */
export function assembleToolCalls(
  entries: { id: string; name: string; args: string }[],
  finish?: string,
): { toolUses: ToolUse[]; error?: string } {
  let truncated = false;
  const toolUses: ToolUse[] = entries
    .filter((t) => t.id && t.name)
    .map((t) => {
      let input: any = {};
      const raw = (t.args || "").trim();
      if (raw) {
        try {
          input = JSON.parse(raw);
        } catch {
          truncated = true;
        }
      }
      return { id: t.id, name: t.name, input };
    });
  if (truncated) {
    const why = finish === "length" ? "the model hit its output-length limit mid tool-call" : "the model emitted malformed tool-call arguments";
    return { toolUses: [], error: `Tool call dropped — ${why}, so its arguments were incomplete. For a large file, write it in smaller parts (several write_file/edit calls) rather than one giant call.` };
  }
  return { toolUses };
}

// Re-exported for callers that still import it from here (the reasoning-family check now lives in reasoning.ts).
export { isReasoningModel } from "./reasoning.js";

/** Build OpenAI chat-completions messages from neutral history. */
export function toOpenAI(system: string, history: NeutralMsg[], reasoningStyle: ReasoningStyle = "none", supportsToolImages = true): any[] {
  const msgs: any[] = [{ role: "system", content: system }];
  for (const m of history) {
    if (m.role === "user") {
      if (m.images?.length) {
        // multimodal content parts: text + image_url data URLs (Qwen-VL / GLM-4V / OpenAI vision)
        const parts: any[] = [];
        if (m.content) parts.push({ type: "text", text: m.content });
        for (const img of m.images) {
          const data = imageToBase64(img.path);
          if (data) parts.push({ type: "image_url", image_url: { url: `data:${img.mediaType};base64,${data}` } });
        }
        msgs.push({ role: "user", content: parts.length ? parts : m.content });
      } else {
        msgs.push({ role: "user", content: m.content });
      }
    } else if (m.role === "assistant") {
      const tool_calls = m.toolUses.map((tu) => ({
        id: tu.id,
        type: "function",
        function: { name: tu.name, arguments: JSON.stringify(tu.input ?? {}) },
      }));
      // Some OpenAI-compatible providers (observed with DeepSeek) reject a historical assistant
      // message whose content is null unless it also contains tool_calls. Empty model turns can exist in
      // older persisted sessions, so omit that no-op history entry instead of serializing an invalid row.
      // Keep content:null for real tool-call turns: that is the canonical Chat Completions shape.
      if (!m.text.trim() && tool_calls.length === 0) continue;
      msgs.push({
        role: "assistant",
        // DeepSeek's thinking-mode passback contract expects the original assistant content. Pure tool-call
        // turns use an empty string on that wire; null has been rejected by compatible gateways in practice.
        content: m.text.trim() ? m.text : reasoningStyle === "deepseek" ? "" : null,
        ...(tool_calls.length && m.continuation?.type === "chat_reasoning" && m.continuation.text
          ? { reasoning_content: m.continuation.text }
          : {}),
        ...(tool_calls.length ? { tool_calls } : {}),
      });
    } else {
      const imageParts: any[] = [];
      for (const r of m.results) {
        let content = r.isError ? `ERROR: ${r.content}` : r.content;
        for (const image of r.images ?? []) {
          const data = supportsToolImages ? readToolImageToBase64(image) : null;
          if (data) {
            imageParts.push(
              { type: "text", text: `Image observation from tool ${r.name} (call ${r.id}):` },
              { type: "image_url", image_url: { url: `data:${image.mediaType};base64,${data}` } },
            );
          } else content += `\n${supportsToolImages ? TOOL_IMAGE_UNAVAILABLE_NOTE : TOOL_IMAGE_UNSUPPORTED_NOTE}`;
        }
        msgs.push({
          role: "tool",
          tool_call_id: r.id,
          content,
        });
      }
      // Chat Completions tool messages accept text only. Complete the whole tool-result batch before
      // adding native pixels as a user observation, preserving every tool_call_id relationship.
      if (imageParts.length) msgs.push({ role: "user", content: imageParts });
    }
  }
  return msgs;
}

/** OpenAI-compatible provider (works with OpenAI, Qwen/DashScope, GLM, Kimi, …). */
export function createOpenAIProvider(opts: {
  apiKey: string;
  model: string;
  baseURL?: string;
  label?: string;
  reasoningEffort?: Effort;
  /** Internal transport override for a capability-preserving fallback (currently DeepSeek Responses
   * `off` → Chat with thinking.disabled). Normal callers should let the registry choose. */
  reasoningStyle?: ReasoningStyle;
  /** The thinking level was chosen by the engine, not by a user or rule, so an endpoint that rejects the
   * field may be retried without it. Absent (the default) keeps an explicit choice failing visibly. */
  reasoningAdvisory?: boolean;
  /** Local OpenAI-compatible endpoints may intentionally use auth:none. The SDK still requires a
   * constructor value, so explicitly remove its generated Authorization header at the final header layer. */
  omitAuthorization?: boolean;
  fetch?: typeof fetch;
  /** Explicit session capability decision. Applies to ephemeral tool media; user attachments retain
   * the existing upstream vision-first handling. Unknown native capabilities fail closed by default. */
  supportsImages?: boolean;
  /** Host-owned bounded acceptance lanes may require a smaller output ceiling. */
  maxOutputTokens?: number;
  /** Host-only Workspace boundary: suppress the SDK's ambient account metadata/secrets/logging. */
  workspaceScoped?: boolean;
}): Provider {
  if (opts.maxOutputTokens !== undefined && (!Number.isSafeInteger(opts.maxOutputTokens) || opts.maxOutputTokens < 1 || opts.maxOutputTokens > 32000)) throw new Error("Invalid OpenAI output limit");
  const client = new OpenAI({
    apiKey: opts.apiKey,
    // Hara owns retry safety/backoff above every provider. SDK-local retries cannot know whether another
    // adapter already emitted activity and make cancellation/attempt telemetry inconsistent.
    maxRetries: 0,
    ...(opts.workspaceScoped ? { organization: null, project: null, adminAPIKey: null, webhookSecret: null, logLevel: "off" as const } : {}),
    ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
    ...(opts.omitAuthorization ? { defaultHeaders: { Authorization: null } } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  const supportsToolImages = opts.supportsImages ?? classifyVision(opts.label ?? "openai", opts.model) === "vision";
  return {
    id: opts.label ?? "openai",
    model: opts.model,
    supportsToolImages,
    trailingTurnContext: true,
    async turn({ system, history, tools, onText, onReasoning, onPrivateReasoning, onActivity, signal }: TurnArgs): Promise<TurnResult> {
      const oaiTools = tools.map((t) => ({
        type: "function" as const,
        function: { name: t.name, description: t.description, parameters: t.input_schema },
      }));
      const caps = resolvePlatform(opts.label, opts.baseURL, undefined, opts.model);
      const style = opts.reasoningStyle ?? caps.reasoning;
      const params: any = {
        model: opts.model,
        messages: toOpenAI(system, history, style, supportsToolImages),
        max_tokens: opts.maxOutputTokens ?? 32000, // preserve the normal route; bounded lanes explicitly opt in
        stream: true,
        stream_options: { include_usage: true },
      };
      if (oaiTools.length) params.tools = oaiTools;
      // Reasoning: the registry says HOW this platform expresses the thinking dial (DashScope →
      // enable_thinking, OpenAI reasoning models → reasoning_effort, …); the applier turns hara's dial
      // into the params to merge. UNSET → {} (model default, zero impact). One data-driven line replaces
      // the old per-platform if/else — a new platform is a registry row, not code here. A strict endpoint
      // that rejects an explicit selection fails visibly; silently removing the field could re-enable an
      // expensive provider default and would violate the user's latency/cost choice.
      const reasoningRoute = reasoningRouteKey(opts.label, opts.baseURL, opts.model, style);
      const reasoningKeys = applyReasoningParams(
        params,
        reasoningParams(style, opts.reasoningEffort, opts.model),
        reasoningRoute,
      );

      // Stream: emit text deltas live; accumulate tool-call args by index; grab usage from the tail chunk.
      let text = "";
      const acc = new Map<number, { id: string; name: string; args: string }>();
      let reasoning = "";
      let finish: string | undefined;
      let usage: NonNullable<TurnResult["usage"]> = { input: 0, output: 0 };
      try {
        const stream = await sendWithReasoningFallback(
          reasoningRoute,
          params,
          reasoningKeys,
          (body) => client.chat.completions.create(body as typeof params, { signal }),
          { allowRemoval: opts.reasoningAdvisory === true },
        );
        for await (const chunk of stream as any) {
          onActivity?.(); // ANY chunk (reasoning, tool-args, content, even a keep-alive) → the model is alive
          const choice = chunk.choices?.[0];
          const delta = choice?.delta;
          if (delta?.content) {
            text += delta.content;
            onText(delta.content);
          }
          const rc = (delta as any)?.reasoning_content ?? (delta as any)?.reasoning; // GLM-5 / DeepSeek
          if (typeof rc === "string") {
            reasoning += rc;
            if (rc.length) onPrivateReasoning?.();
          }
          // reasoningEffort="off" + a stream-reasoning model: server can't be silenced, so we just
          // don't surface it. Anything else (incl. undefined) shows the reasoning live.
          if (rc && opts.reasoningEffort !== "off") onReasoning?.(rc);
          if (delta?.tool_calls) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              const cur = acc.get(idx) ?? { id: "", name: "", args: "" };
              if (tc.id) cur.id = tc.id;
              if (tc.function?.name) cur.name = tc.function.name;
              if (tc.function?.arguments) cur.args += tc.function.arguments;
              acc.set(idx, cur);
            }
          }
          if (choice?.finish_reason) finish = choice.finish_reason;
          if (chunk.usage) {
            const cachedInput = chunk.usage.prompt_tokens_details?.cached_tokens;
            const reasoningOutput = chunk.usage.completion_tokens_details?.reasoning_tokens;
            usage = {
              input: chunk.usage.prompt_tokens ?? 0,
              output: chunk.usage.completion_tokens ?? 0,
              ...(Number.isFinite(cachedInput) && cachedInput >= 0 ? { cachedInput } : {}),
              ...(Number.isFinite(reasoningOutput) && reasoningOutput >= 0 ? { reasoningOutput } : {}),
            };
          }
        }
      } catch (e: any) {
        if (signal?.aborted) return { text: "", toolUses: [], stop: "error", errorMsg: "interrupted" };
        const networkFailure = safeModelNetworkFailureMessage(e);
        const errorMetadata = providerErrorMetadata(e);
        return {
          text: "",
          toolUses: [],
          stop: "error",
          errorMsg: networkFailure ?? safeProviderErrorMessage(e, [opts.apiKey]),
          ...(errorMetadata ? { errorMetadata } : {}),
        };
      }

      const { toolUses, error: argsError } = assembleToolCalls([...acc.values()], finish);
      if (argsError) return { text, toolUses: [], stop: "error", errorMsg: argsError, usage };
      const stop = finish === "tool_calls" || toolUses.length ? "tool_use" : "end";
      return {
        text,
        toolUses,
        stop,
        usage,
        ...(toolUses.length && reasoning && style === "deepseek"
          ? { continuation: { type: "chat_reasoning" as const, text: reasoning } }
          : {}),
      };
    },
  };
}
