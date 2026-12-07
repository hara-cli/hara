import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerConnectionStore, verifyComputerConnection, type ComputerLeaseStatus } from "./connection.js";
import { probeComputerRuntimes } from "./connector.js";
import { COMPUTER_RUNTIME_IDS, redactOutboundPayload, runtimeRows, type ComputerAuthState, type ComputerRuntime } from "./protocol.js";

export type ComputerStatus = {
  deviceId: string | null;
  realmId: string | null;
  region: "CN" | "GLOBAL" | null;
  credential: "missing" | "verified" | "unverified";
  connectionState: "never_configured" | "configured_offline" | "credential_unusable";
  nextStep: string;
  lease: ComputerLeaseStatus["lease"];
  workspace: ComputerLeaseStatus["workspace"];
  requestedMaxTier?: ComputerLeaseStatus["requestedMaxTier"];
  online: "unverified";
  execution: "not_enabled";
  runtimes: {
    runtimeId: typeof COMPUTER_RUNTIME_IDS[number];
    state: "detected" | "unverified";
    version: string | null;
    authentication: "unverified";
    authState: ComputerAuthState;
    authReason: string;
  }[];
};

/** A temporary HOME for the existing version-only discovery. Never use the
 * operator's Hara data, selected project, native login directory or browser. */
export async function detectComputerStatusRuntimes(signal: AbortSignal): Promise<ComputerRuntime[]> {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "hara-computer-status-"));
  const identity = lstatSync(root, { bigint: true });
  try {
    return await probeComputerRuntimes({ home: root, probeHome: root, path: process.env.PATH, signal });
  } finally {
    const current = lstatSync(root, { bigint: true });
    if (!current.isSymbolicLink() && current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino
      && current.birthtimeNs === identity.birthtimeNs && realpathSync.native(root) === root) rmSync(root, { recursive: true });
  }
}

/** An offline projection. Does not send a status request or expose the
 * credential, label, issuer, path, token timestamps or key material. */
export async function readComputerStatus(input: {
  store: ComputerConnectionStore | null;
  audience: string;
  allowInsecureLoopback: boolean;
  signal: AbortSignal;
  detectRuntimes?: (signal: AbortSignal) => Promise<ComputerRuntime[]>;
}): Promise<ComputerStatus> {
  const snapshot = input.store?.snapshot() ?? null;
  const record = snapshot?.record;
  let credential: ComputerStatus["credential"] = record ? "unverified" : "missing";
  if (record) {
    try { await verifyComputerConnection(record, input.allowInsecureLoopback, input.audience); credential = "verified"; }
    catch { /* Stored metadata does not establish a presently usable credential. */ }
  }
  let detected: ComputerRuntime[] = [];
  try {
    detected = runtimeRows.parse(await (input.detectRuntimes ?? detectComputerStatusRuntimes)(input.signal));
  } catch { /* Missing, timed out and failed probes are not verified absence. */ }
  input.signal.throwIfAborted();
  if (snapshot) input.store!.assertCurrent(snapshot.text);
  else if (input.store?.snapshot()) throw new Error("COMPUTER_CONNECTION_CHANGED");
  if (record && record.expiresAt <= Date.now()) credential = "unverified";
  const lease = input.store?.leaseStatus() ?? { lease: "absent" as const, workspace: "none" as const };
  const connectionState: ComputerStatus["connectionState"] = !record
    ? "never_configured"
    : credential === "verified"
      ? "configured_offline"
      : "credential_unusable";
  const nextStep = connectionState === "never_configured"
    ? "Run hara computer connect to enroll this computer."
    : connectionState === "configured_offline"
      ? "Run hara computer start to connect to your cloud workspace."
      : "Credential expired, revoked, or unusable. Run hara computer connect to re-enroll.";
  const privateValues = record ? [record.deviceCredential, record.privateKeyPkcs8] : [];
  return {
    deviceId: record?.deviceId ?? null,
    realmId: record?.realmId ?? null,
    region: record?.region ?? null,
    credential,
    connectionState,
    nextStep,
    ...lease,
    online: "unverified",
    execution: "not_enabled",
    runtimes: COMPUTER_RUNTIME_IDS.map(runtimeId => {
      const row = detected.find(candidate => candidate.runtimeId === runtimeId);
      // Do not show the native command's arbitrary version banner or any
      // credential substring. A non-canonical version is simply unknown.
      const version = row && redactOutboundPayload(row.version, process.env, privateValues);
      const authState: ComputerAuthState = row
        ? (row.authState ?? (row.ready ? "ready" : "unknown"))
        : "not_installed";
      const rawReason = row?.authReason
        ?? (authState === "not_installed"
          ? "CLI binary not detected on this computer"
          : authState === "ready"
            ? "Verified ready"
            : "Installed; login state unverified");
      const safeReason = redactOutboundPayload(rawReason, process.env, privateValues);
      return {
        runtimeId,
        state: row ? "detected" : "unverified",
        authentication: "unverified",
        authState,
        authReason: typeof safeReason === "string" ? safeReason.slice(0, 160) : "Status unverified",
        version: typeof version === "string" && /^v?\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version) ? version : null,
      };
    }),
  };
}
