import { z } from "zod";
import type { ComputerDispatchFrame } from "./protocol.js";

export const computerLocalMaxTier = z.enum(["controlled", "full-protected"]);
export type ComputerLocalMaxTier = z.infer<typeof computerLocalMaxTier>;

export type ComputerStartOptions = Readonly<{
  workspace?: string;
  /** The requested local ceiling is NOT an execution grant. */
  requestedMaxTier?: ComputerLocalMaxTier;
}>;

/** Only explicit local argv can request a ceiling. No environment, saved
 * enrollment, server frame, approval or default workspace can supply it. */
export function parseComputerStartOptions(args: readonly string[]): ComputerStartOptions {
  let workspace: string | undefined;
  let allow = false;
  let maxTier: ComputerLocalMaxTier | undefined;
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (seen.has(flag)) throw new Error("COMPUTER_ARGUMENTS_INVALID");
    seen.add(flag);
    if (flag === "--allow-remote-execution") {
      allow = true;
      continue;
    }
    if (flag !== "--workspace" && flag !== "--max-tier") throw new Error("COMPUTER_ARGUMENTS_INVALID");
    const value = args[++i];
    if (!value || value.startsWith("-")) throw new Error("COMPUTER_ARGUMENTS_INVALID");
    if (flag === "--workspace") workspace = value;
    else {
      const parsed = computerLocalMaxTier.safeParse(value);
      if (!parsed.success) throw new Error("COMPUTER_ARGUMENTS_INVALID");
      maxTier = parsed.data;
    }
  }
  if ((allow && workspace === undefined) || (maxTier !== undefined && !allow)) {
    throw new Error("COMPUTER_ARGUMENTS_INVALID");
  }
  return Object.freeze({
    ...(workspace === undefined ? {} : { workspace }),
    ...(allow ? { requestedMaxTier: maxTier ?? "controlled" } : {}),
  });
}

/** Reject-only policy. Checking a tier constrains an independently defined
 * capability; it cannot create that capability or permit native execution.
 * The caller must authenticate the dispatch and recheck local identity first.
 */
export function computerLocalAdmissionRefusal(
  requestedMaxTier: ComputerLocalMaxTier | undefined,
  tier: ComputerDispatchFrame["permissionTier"],
): Readonly<{ errorCode: "COMPUTER_TIER_EXCEEDS_LOCAL_CAP" | "COMPUTER_EXECUTION_NOT_CONFIGURED"; safeMessage: string }> {
  if (requestedMaxTier === "controlled" && tier === "FULL_PROTECTED") {
    return { errorCode: "COMPUTER_TIER_EXCEEDS_LOCAL_CAP", safeMessage: "Requested permission tier exceeds the local ceiling." };
  }
  // There is no approved finite execution capability in this slice, even if
  // both the signature and the ceiling would otherwise permit the request.
  return { errorCode: "COMPUTER_EXECUTION_NOT_CONFIGURED", safeMessage: "Local execution is not configured for this computer." };
}
