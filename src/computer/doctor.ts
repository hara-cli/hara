import { accessSync, constants, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import type { ComputerConnectionStore } from "./connection.js";
import { redactOutboundPayload, type ComputerRuntime } from "./protocol.js";
import { readComputerStatus, type ComputerStatus } from "./status.js";
import { selectComputerWorkspace } from "./workspace-binding.js";

export interface ComputerDoctorReport {
  readonly overall: "healthy" | "needs_attention";
  readonly connectionState: ComputerStatus["connectionState"];
  readonly credential: ComputerStatus["credential"];
  readonly deviceId: string | null;
  readonly realmId: string | null;
  readonly region: "CN" | "GLOBAL" | null;
  readonly lease: ComputerStatus["lease"];
  readonly seatbelt: "available" | "unavailable" | "not_applicable";
  readonly workspace: {
    readonly status: "valid" | "invalid" | "not_specified";
    readonly reason: string;
  };
  readonly runtimes: ComputerStatus["runtimes"];
  readonly remediation: readonly string[];
}

export interface RunComputerDoctorInput {
  readonly store: ComputerConnectionStore | null;
  readonly audience: string;
  readonly allowInsecureLoopback: boolean;
  readonly signal: AbortSignal;
  readonly workspace?: string;
  readonly detectRuntimes?: (signal: AbortSignal) => Promise<ComputerRuntime[]>;
  readonly platform?: NodeJS.Platform;
  readonly checkSeatbelt?: () => boolean;
}

function defaultCheckSeatbelt(): boolean {
  try {
    accessSync("/usr/bin/sandbox-exec", constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Strictly read-only computer diagnostics. Never modifies credentials, Keychain,
 * ~/.hara, or starts any server. Output never contains JWTs, private keys, raw
 * HOME paths, or PIDs.
 */
export async function runComputerDoctor(input: RunComputerDoctorInput): Promise<ComputerDoctorReport> {
  const status = await readComputerStatus({
    store: input.store,
    audience: input.audience,
    allowInsecureLoopback: input.allowInsecureLoopback,
    signal: input.signal,
    detectRuntimes: input.detectRuntimes,
  });

  const currentPlatform = input.platform ?? process.platform;
  const seatbelt: ComputerDoctorReport["seatbelt"] = currentPlatform === "darwin"
    ? ((input.checkSeatbelt ?? defaultCheckSeatbelt)() ? "available" : "unavailable")
    : "not_applicable";

  let workspaceReport: ComputerDoctorReport["workspace"] = {
    status: "not_specified",
    reason: "No --workspace argument provided.",
  };
  if (input.workspace !== undefined) {
    try {
      if (input.store) input.store.selectWorkspace(input.workspace);
      else selectComputerWorkspace(input.workspace, realpathSync.native(tmpdir()));
      workspaceReport = {
        status: "valid",
        reason: "Selected project directory passes local workspace safety checks.",
      };
    } catch {
      workspaceReport = {
        status: "invalid",
        reason: "Select an existing, canonical, locally owned project directory (not home, system root, symlink, or private state directory).",
      };
    }
  }

  const remediation: string[] = [];
  if (status.connectionState !== "configured_offline") {
    remediation.push(status.nextStep);
  }
  if (seatbelt === "unavailable") {
    remediation.push("macOS Seatbelt sandbox-exec is unavailable; protected local execution cannot run.");
  }
  if (workspaceReport.status === "invalid") {
    remediation.push("Pass a valid local project directory with --workspace <absolute-directory>.");
  }
  const hasDetectedRuntime = status.runtimes.some(row => row.state === "detected");
  if (!hasDetectedRuntime) {
    remediation.push("Install or configure at least one supported engine (Pi, Claude Code, Codex, or agy).");
  }

  const overall: ComputerDoctorReport["overall"] =
    status.connectionState === "configured_offline"
    && seatbelt !== "unavailable"
    && workspaceReport.status !== "invalid"
    && hasDetectedRuntime
      ? "healthy"
      : "needs_attention";

  const snapshot = input.store?.snapshot() ?? null;
  const privateValues = snapshot
    ? [snapshot.record.deviceCredential, snapshot.record.privateKeyPkcs8]
    : [];

  const rawReport: ComputerDoctorReport = {
    overall,
    connectionState: status.connectionState,
    credential: status.credential,
    deviceId: status.deviceId,
    realmId: status.realmId,
    region: status.region,
    lease: status.lease,
    seatbelt,
    workspace: workspaceReport,
    runtimes: status.runtimes,
    remediation,
  };

  return redactOutboundPayload(rawReport, process.env, privateValues) as ComputerDoctorReport;
}

export function formatComputerDoctorHuman(report: ComputerDoctorReport): string {
  const lines = [
    `Hara Computer Doctor: ${report.overall === "healthy" ? "HEALTHY" : "NEEDS ATTENTION"}`,
    `Connection: ${report.connectionState} (credential: ${report.credential}, lease: ${report.lease})`,
    `Sandbox (Seatbelt): ${report.seatbelt}`,
    `Workspace: ${report.workspace.status} — ${report.workspace.reason}`,
    "Runtimes:",
    ...report.runtimes.map(row =>
      `  - ${row.runtimeId}: ${row.state} (version: ${row.version ?? "unknown"}, auth: ${row.authState} — ${row.authReason})`,
    ),
  ];
  if (report.remediation.length > 0) {
    lines.push("Next steps:");
    for (const step of report.remediation) {
      lines.push(`  - ${step}`);
    }
  }
  return lines.join("\n");
}
