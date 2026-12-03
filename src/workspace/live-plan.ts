import { LiveReasoningSummary } from "./live-reasoning-summary.js";

export const WORKSPACE_LIVE_PLAN_CAPABILITY = "workspace.live-trace.plan.v1";
const MAX_ENTRIES = 32;
const MAX_INPUT = 8_192;
const MAX_TEXT = 2_000;
const statusValues = ["pending", "in_progress", "completed"] as const;
type PlanStatus = typeof statusValues[number];
const isPlanStatus = (value: unknown): value is PlanStatus => statusValues.some(status => status === value);

export interface WorkspaceLivePlan {
  entries: readonly Readonly<{ text: string; status: PlanStatus }>[];
  truncated: boolean;
}

/** ACP plan updates contain complete labels. Bound the entire update before projecting any text. */
export function projectKimiLivePlan(value: unknown, knownSecrets: readonly string[]): WorkspaceLivePlan | undefined {
  if (!Array.isArray(value)) return;
  let remainingInput = MAX_INPUT, remainingText = MAX_TEXT, truncated = value.length > MAX_ENTRIES;
  const entries: WorkspaceLivePlan["entries"][number][] = [];
  for (const entry of value.slice(0, MAX_ENTRIES)) {
    if (!entry || !isPlanStatus(entry.status) || !["high", "medium", "low"].includes(entry.priority)
      || typeof entry.content !== "string") return;
    const input = entry.content.slice(0, remainingInput);
    remainingInput -= input.length;
    const clipped = input.length < entry.content.length;
    const summary = new LiveReasoningSummary();
    summary.push(input, knownSecrets);
    if (!clipped) summary.finish();
    const safe = summary.snapshot(), characters = Array.from(safe?.text ?? "");
    const text = characters.slice(0, remainingText).join("");
    truncated ||= clipped || safe?.truncated === true || characters.length > remainingText;
    remainingText -= Math.min(characters.length, remainingText);
    entries.push(Object.freeze({ text, status: entry.status }));
  }
  return Object.freeze({ entries: Object.freeze(entries), truncated });
}
