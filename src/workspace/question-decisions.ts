import { exact, messageBody, plain } from "./local-state.js";
import { redactSensitiveText } from "../security/secrets.js";
import type { NeutralMsg } from "../providers/types.js";

export const WORKSPACE_QUESTION_DECISIONS_CAPABILITY = "workspace.question-decisions.v1";
export const WORKSPACE_READ_ONLY_RELEASE_CAPABILITY = "workspace.read-only-release.v1";

/** Match additional phrases only for interactive Workspace requests with retained read-only recovery. */
export function requestsRecoveryContinuation(text: string, mode: "prefix" | "standalone" = "prefix"): boolean {
  const value = text.trim().toLocaleLowerCase();
  if (!value) return false;
  const standalone = value.replace(/[\s\p{P}]+$/u, "");
  if (standalone === "/continue" || /^\/continue(?:\s|$)/u.test(value)) return true;
  const english = /^(?:please[,\s]+)?(?:continue|resume|go\s+on|keep\s+going)(?:\s+(?:the\s+)?(?:(?:current|original|previous)\s+)?task)?(?:[,\s]+please)?$/u;
  const chinese = /^(?:(?:[请請](?:你|您|[帮幫]我)?|麻[烦煩](?:你|您)?)\s*)?(?:[继繼][续續](?:\s*(?:原任[务務]|做|[处處]理|[执執]行))?|接[着著](?:\s*做)?|重新[执執]行|[现現]在去[执執]行任[务務])(?:\s*(?:一下|下去))?(?:\s*[吧呀啊])?$/u;
  if (english.test(standalone) || chinese.test(standalone)) return true;
  // A card requires a whole-phrase match so a substantive answer can lift the restriction.
  if (mode === "standalone") return false;
  return /^(?:please[,\s]+)?(?:continue|resume|go\s+on|keep\s+going)(?:[\s,.:;!?，。：；！？]|$)/u.test(value)
    || /^(?:[请請]\s*)?(?:[继繼][续續](?:[处處]理)?|接[着著]做?|重新[执執]行|[现現]在去[执執]行任[务務])(?:[\s,.:;!?，。：；！？]|$)/u.test(value);
}
const RECOVERY_TEXT = {
  retry: "Try the failed read once more. If it still fails, explain what remains missing.",
  retry_all: "Try each of the failed reads once more. Explain any material that is still missing.",
  change_approach: "Use another admitted approach. Explain what remains missing.",
  check_outcome: "Use only read-only evidence to find out whether the prior action took effect. Do not repeat it. Say if the outcome remains unknown.",
  skip_step: "Skip the failed step, keep the results already obtained, and explain what remains missing. Do not repeat the failed action.",
  stop: "Stop this task and keep the results already obtained.",
} as const;
export type WorkspaceToolRecoveryAction = keyof typeof RECOVERY_TEXT;
export type WorkspaceQuestionDecision =
  | { kind: "tool_problem"; action: WorkspaceToolRecoveryAction }
  | { kind: "continue_with_assumption"; assumption: string };

export function parseWorkspaceQuestionDecision(value: unknown): WorkspaceQuestionDecision {
  if (plain(value) && value.kind === "tool_problem" && exact(value, ["kind", "action"])
    && typeof value.action === "string" && Object.hasOwn(RECOVERY_TEXT, value.action)) {
    return { kind: "tool_problem", action: value.action as WorkspaceToolRecoveryAction };
  }
  if (plain(value) && value.kind === "continue_with_assumption" && exact(value, ["kind", "assumption"])
    && messageBody(value.assumption, 500)) {
    return { kind: "continue_with_assumption", assumption: redactSensitiveText(value.assumption).text.trim() };
  }
  throw new Error("Invalid Workspace question decision");
}

export function workspaceQuestionDecisionMessage(decision: WorkspaceQuestionDecision): string {
  return decision.kind === "tool_problem" ? RECOVERY_TEXT[decision.action]
    : `Continue using this assumption from the user. State the assumption and do not treat it as permission: ${decision.assumption}`;
}

export function workspaceToolRecoveryChoices(
  failures: readonly { retryable: boolean; outcome: "failed" | "unknown"; attempts: number | null }[],
  unresolvedOutcome = false,
) {
  if (!failures.length && !unresolvedOutcome) return undefined;
  const actions: WorkspaceToolRecoveryAction[] = ["change_approach"];
  if (unresolvedOutcome || failures.some(row => row.outcome === "unknown")) actions.splice(0, 1, "check_outcome");
  else if (failures.every(row => row.retryable && row.attempts !== null && row.attempts < 3)) {
    if (failures.length === 1) actions.unshift("retry");
    else actions.push("retry_all");
  }
  actions.push("skip_step", "stop");
  return actions.map((action, index) => ({ action, recommended: index === 0 }));
}

export interface WorkspaceQuestionCheck {
  source: "workspace_context_lookup" | "workspace_memory_search";
  query: null;
  result: "resolved" | "ambiguous" | "missing" | "unavailable";
}

/** Project only observations from the current turn's closed tool results. Model arguments,
 * memory snippets and arbitrary failure strings are unnecessary to explain the check. */
export function workspaceQuestionChecks(history: readonly NeutralMsg[]): WorkspaceQuestionCheck[] {
  const checked: WorkspaceQuestionCheck[] = [];
  for (let index = history.length - 1; index >= 0 && checked.length < 4; index--) {
    const row = history[index]!;
    if (row.role === "user") break;
    if (row.role !== "tool") continue;
    for (const entry of [...row.results].reverse()) {
      if (entry.isError || entry.content.length > 16_384
        || entry.name !== "workspace_context_lookup" && entry.name !== "workspace_memory_search") continue;
      try {
        const value: unknown = JSON.parse(entry.content);
        if (!plain(value) || value.historicalContextOnly !== true || !Array.isArray(value.hits)) continue;
        const status = entry.name === "workspace_memory_search" ? value.hits.length ? "resolved" : "missing" : value.status;
        if (status !== "resolved" && status !== "ambiguous" && status !== "missing" && status !== "unavailable") continue;
        checked.unshift({ source: entry.name, query: null, result: status });
        if (checked.length === 4) break;
      } catch { /* An unreadable result carries no usable evidence. */ }
    }
  }
  return checked;
}
