import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket, type RawData } from "ws";
import { HARA_RUNTIME_VERSION } from "../version.js";
import { runtimeDistribution } from "../runtime-distribution.js";
import { detectInstalledRuntimes, type DetectionOptions } from "../workspace/runtime-detect.js";
import { runtimeRequiresWorkspaceConnection } from "../workspace/run-binding.js";
import { verifyComputerConnection, type ComputerConnection } from "./connection.js";
import { CollabDispatchVerifier, ComputerApprovalReplayFence } from "./dispatch-auth.js";
import { computerLocalAdmissionRefusal, computerLocalMaxTier, type ComputerLocalMaxTier } from "./local-authority.js";
import {
  COMPUTER_FRAME_BYTES, COMPUTER_HANDSHAKE_MS, COMPUTER_HEARTBEAT_MS,
  computerHello, computerInboundFrame, computerOutboundFrame, computerWsProofPayload,
  computerWsUrl, helloMetadata, p256Signature, readComputerPrivateKey, redactOutboundPayload,
  runtimeRows, type ComputerAuthState, type ComputerOutboundFrame, type ComputerRuntime,
} from "./protocol.js";
import {
  resolveEffectiveLocalTier,
  type ComputerApprovalPrompt,
  type ComputerTurnExecutor,
  type ComputerTurnProgressEvent,
} from "./turn-executor.js";
import {
  listWorkspaceFiles,
  readWorkspaceFile,
  WorkspaceFileError,
} from "./workspace-files.js";

const nativeIds = ["agy", "claude", "codex"] as const;
const MAX_TURN_HISTORY = 512;
const MAX_CONCURRENT_TURNS = 4;
const DEFAULT_PROGRESS_THROTTLE_MS = 250;
const DEFAULT_APPROVAL_TTL_MS = 120_000;
const MIN_APPROVAL_TTL_MS = 50;
const MAX_APPROVAL_TTL_MS = 300_000;

export type ComputerRuntimeAuthProbe = (
  runtimeId: ComputerRuntime["runtimeId"],
  detected: boolean,
) => Promise<{ authState: ComputerAuthState; authReason?: string } | null> | { authState: ComputerAuthState; authReason?: string } | null;

export interface ComputerRuntimeProbeOptions extends DetectionOptions {
  /** Optional strictly read-only auth-state classifier; never reads or exports secret contents. */
  probeAuth?: ComputerRuntimeAuthProbe;
}

/** Same fingerprinted, isolated --version discovery as the Step 1 installer.
 * No new source registration, model request, Keychain or login state mutation.
 * A detected installation is NOT authentication/readiness evidence unless
 * explicitly verified by a read-only probe. */
export async function probeComputerRuntimes(options: ComputerRuntimeProbeOptions): Promise<ComputerRuntime[]> {
  const { probeAuth, ...detectOptions } = options;
  const found = await detectInstalledRuntimes({
    ...detectOptions, runtimeIds: nativeIds, partial: { roundMs: 10_000 },
  });
  const rows: ComputerRuntime[] = [];
  for (const id of nativeIds) {
    const runtime = found.find(candidate => candidate.runtimeId === id);
    if (!runtime || runtimeRequiresWorkspaceConnection(id)) continue;
    const runtimeId = id === "claude" ? "claude-code" : id;
    const probed = probeAuth ? await probeAuth(runtimeId, true) : null;
    const authState: ComputerAuthState = probed?.authState ?? "unknown";
    const authReason = probed?.authReason ?? "Installed; login state unverified";
    rows.push({
      runtimeId,
      ready: authState === "ready",
      version: runtime.version,
      authMode: "host-login",
      models: [],
      authState,
      authReason,
    });
  }
  const piNeedsConn = runtimeRequiresWorkspaceConnection("pi");
  const piProbed = probeAuth ? await probeAuth("pi", true) : null;
  const piAuthState: ComputerAuthState = piProbed?.authState ?? (piNeedsConn ? "not_logged_in" : "unknown");
  const piAuthReason = piProbed?.authReason ?? (piNeedsConn ? "Requires Workspace model connection" : "Built-in runtime");
  rows.push({
    runtimeId: "pi",
    ready: piAuthState === "ready",
    version: runtimeDistribution.piSdkVersion,
    authMode: piNeedsConn ? "api-key" : "none",
    models: [],
    authState: piAuthState,
    authReason: piAuthReason,
  });
  return runtimeRows.parse(rows);
}

export function computerReconnectDelay(failures: number, random = Math.random): number {
  const base = Math.min(30_000, 1000 * 2 ** Math.min(5, Math.max(0, Math.floor(failures))));
  // +0–20% jitter, hard cap remains 30s.
  return Math.min(30_000, Math.round(base * (1 + Math.max(0, Math.min(1, random())) * 0.2)));
}

export type ComputerConnectorResult =
  | { state: "stopped" }
  | { state: "reconnect_required"; reason: "credential_rejected" | "device_revoked" | "connection_changed" }
  | { state: "failed"; reason: "protocol_rejected" | "exit_unconfirmed" | "server_closed" };

export interface ComputerConnectorOptions {
  connection: ComputerConnection;
  allowInsecureLoopback: boolean;
  /** Independent Computer domain, default hara-computer, never inferred from a JWT. */
  computerAudience?: string;
  detectRuntimes: (signal: AbortSignal) => Promise<ComputerRuntime[]>;
  /** Bind startup and later sends to the same private on-disk generation. */
  assertCurrent?: () => void;
  /** Local argv/lease-derived rejection ceiling, never a tool grant by itself. */
  requestedMaxTier?: ComputerLocalMaxTier;
  /** Optional controlled turn executor; requires requestedMaxTier + assertCurrent. */
  turnExecutor?: ComputerTurnExecutor;
  /** Canonical local workspace root for controlled read-only workspace.files.* access. */
  workspaceRoot?: string;
  onState?: (state: "connecting" | "online" | "retrying" | "dispatch_not_admitted") => void;
  environment?: NodeJS.ProcessEnv;
  /** Local test seams, never supplied by a cloud frame. */
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  dispatchFetch?: typeof fetch;
  handshakeMs?: number;
  heartbeatMs?: number;
  refreshMs?: number;
  progressThrottleMs?: number;
}

type SessionResult = ComputerConnectorResult | { state: "retry"; stable: boolean };
type TerminalTurnFrame = Extract<ComputerOutboundFrame, { type: "turn.completed" | "turn.failed" }>;

interface ActiveTurn {
  readonly turnRunId: string;
  readonly abort: AbortController;
  readonly startedAt: number;
  progressSeq: number;
  lastProgressAt: number;
  lastStage?: ComputerTurnProgressEvent["stage"];
  promise: Promise<void>;
}

interface PendingLocalApproval {
  readonly approvalId: string;
  readonly turnRunId: string;
  readonly expiresAtMs: number;
  readonly timer: ReturnType<typeof setTimeout>;
  verifyQueue: Promise<void>;
  queuedChecks: number;
  settled: boolean;
  readonly settle: (decision: "APPROVE" | "DECLINE") => void;
}

function frameText(data: RawData): string {
  const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (bytes.length > COMPUTER_FRAME_BYTES) throw new Error("COMPUTER_FRAME_TOO_LARGE");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function cleanBoundedLine(raw: string, maxLength: number, fallback: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function cleanErrorCode(raw: string): string {
  return /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : "COMPUTER_TURN_EXECUTION_FAILED";
}

/** A single outbound client, not a listener or remote shell. Without an
 * explicit local turnExecutor + requestedMaxTier + assertCurrent, all remote
 * turns fail closed with COMPUTER_EXECUTION_NOT_CONFIGURED. */
export class ComputerConnector {
  private running = false;
  private readonly approvalReplayFence = new ComputerApprovalReplayFence();
  private readonly completedTurns = new Map<string, TerminalTurnFrame>();
  private readonly requestedMaxTier: ComputerLocalMaxTier | undefined;
  private readonly assertLocalCurrent: (() => void) | undefined;
  private readonly turnExecutor: ComputerTurnExecutor | undefined;
  private readonly workspaceRoot: string | undefined;

  constructor(private readonly options: ComputerConnectorOptions) {
    const parsed = computerLocalMaxTier.optional().safeParse(options.requestedMaxTier);
    if (
      !parsed.success
      || (parsed.data !== undefined && typeof options.assertCurrent !== "function")
      || (options.turnExecutor !== undefined && (parsed.data === undefined || typeof options.assertCurrent !== "function"))
      || (options.workspaceRoot !== undefined && (options.turnExecutor === undefined || typeof options.assertCurrent !== "function"))
    ) {
      throw new Error("COMPUTER_ARGUMENTS_INVALID");
    }
    // Snapshot the local ceiling once for this connector generation.
    this.requestedMaxTier = parsed.data;
    this.assertLocalCurrent = options.assertCurrent;
    this.turnExecutor = options.turnExecutor;
    this.workspaceRoot = options.workspaceRoot;
  }

  private rememberTerminalTurn(turnRunId: string, frame: TerminalTurnFrame): void {
    if (this.completedTurns.has(turnRunId)) this.completedTurns.delete(turnRunId);
    else if (this.completedTurns.size >= MAX_TURN_HISTORY) {
      const oldest = this.completedTurns.keys().next().value;
      if (oldest !== undefined) this.completedTurns.delete(oldest);
    }
    this.completedTurns.set(turnRunId, frame);
  }

  private notice(state: Parameters<NonNullable<ComputerConnectorOptions["onState"]>>[0]): void {
    try { this.options.onState?.(state); } catch { /* display is not authority */ }
  }

  async run(signal: AbortSignal): Promise<ComputerConnectorResult> {
    if (this.running) throw new Error("COMPUTER_ALREADY_RUNNING");
    this.running = true;
    try {
      if (signal.aborted) return { state: "stopped" };
      let record: ComputerConnection;
      try { record = await verifyComputerConnection(this.options.connection, this.options.allowInsecureLoopback, this.options.computerAudience); }
      catch { return { state: "reconnect_required", reason: "credential_rejected" }; }
      const started = performance.now();
      let failures = 0;
      while (!signal.aborted) {
        if (record.expiresAt <= Date.now()) return { state: "reconnect_required", reason: "credential_rejected" };
        try { this.assertLocalCurrent?.(); } catch { return { state: "reconnect_required", reason: "connection_changed" }; }
        let runtimes: ComputerRuntime[];
        try { runtimes = runtimeRows.parse(await this.options.detectRuntimes(signal)); }
        catch { runtimes = []; }
        if (signal.aborted) return { state: "stopped" };
        try { this.assertLocalCurrent?.(); } catch { return { state: "reconnect_required", reason: "connection_changed" }; }
        if (record.expiresAt <= Date.now()) return { state: "reconnect_required", reason: "credential_rejected" };
        this.notice("connecting");
        const outcome = await this.session(record, runtimes, started, signal);
        if (outcome.state !== "retry") return outcome;
        if (signal.aborted) return { state: "stopped" };
        if (outcome.stable) failures = 0;
        const delay = Math.min(computerReconnectDelay(failures++, this.options.random), Math.max(1, record.expiresAt - Date.now()));
        this.notice("retrying");
        try {
          await (this.options.wait ?? ((ms, sig) => sleep(ms, undefined, { signal: sig })))(delay, signal);
        } catch {
          if (!signal.aborted) return { state: "failed", reason: "exit_unconfirmed" };
        }
      }
      return { state: "stopped" };
    } finally { this.running = false; }
  }

  private session(record: ComputerConnection, initialRuntimes: ComputerRuntime[], started: number,
    signal: AbortSignal): Promise<SessionResult> {
    return new Promise(resolve => {
      const key = readComputerPrivateKey(record.privateKeyPkcs8, record.publicKeySpki);
      const destination = computerWsUrl(record.collabOrigin, this.options.allowInsecureLoopback);
      let socket: WebSocket;
      try {
        socket = new WebSocket(destination, {
          maxPayload: COMPUTER_FRAME_BYTES, perMessageDeflate: false, followRedirects: false,
          handshakeTimeout: this.options.handshakeMs ?? COMPUTER_HANDSHAKE_MS,
          rejectUnauthorized: true,
        });
      } catch { resolve({ state: "retry", stable: false }); return; }
      const privateValues = [record.deviceCredential, record.privateKeyPkcs8];
      const redact = (value: unknown) => redactOutboundPayload(value, this.options.environment, privateValues);
      const sessionAbort = new AbortController();
      let stage: "challenge" | "welcome" | "online" | "closed" = "challenge";
      let terminal: SessionResult | null = null;
      let onlineAt: number | undefined;
      let handshake: ReturnType<typeof setTimeout> | undefined, expiry: ReturnType<typeof setTimeout> | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined, refresh: ReturnType<typeof setInterval> | undefined;
      let closer: ReturnType<typeof setTimeout> | undefined;
      let runtimes = initialRuntimes;
      let refreshInFlight: Promise<void> | undefined;
      let dispatchInFlight: Promise<void> | undefined;
      let dispatchTurnId: string | undefined;
      let dispatchVerifier: CollabDispatchVerifier | undefined;
      const activeTurns = new Map<string, ActiveTurn>();
      const pendingApprovals = new Map<string, PendingLocalApproval>();
      const auxiliaryTasks = new Set<Promise<void>>();
      let finishing = false;
      const progressThrottleMs = this.options.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS;
      const stoppedResult = () => ({ state: "stopped" as const });
      const retryResult = () => ({ state: "retry" as const, stable: onlineAt !== undefined && performance.now() - onlineAt >= COMPUTER_HEARTBEAT_MS });

      function current(): boolean {
        return !finishing && stage !== "closed" && !sessionAbort.signal.aborted && socket.readyState === WebSocket.OPEN;
      }

      const declinePendingApprovals = (turnRunId?: string) => {
        for (const [id, entry] of [...pendingApprovals.entries()]) {
          if (turnRunId !== undefined && entry.turnRunId !== turnRunId) continue;
          pendingApprovals.delete(id);
          clearTimeout(entry.timer);
          entry.settle("DECLINE");
        }
      };

      const abortAllActiveTurns = () => {
        declinePendingApprovals();
        for (const active of activeTurns.values()) {
          active.abort.abort();
        }
      };

      const finish = (result: SessionResult) => {
        if (finishing) return;
        finishing = true; stage = "closed";
        abortAllActiveTurns();
        sessionAbort.abort();
        clearTimeout(handshake); clearTimeout(expiry); clearTimeout(closer);
        clearInterval(heartbeat); clearInterval(refresh);
        signal.removeEventListener("abort", abort);
        // Drain all active turns, approval checks, and probes before releasing the session.
        const activePromises = [...activeTurns.values()].map(active => active.promise);
        void Promise.allSettled([refreshInFlight, dispatchInFlight, ...activePromises, ...auxiliaryTasks])
          .then(() => resolve(result));
      };
      const end = (result: SessionResult) => {
        if (finishing) return;
        terminal ??= result;
        abortAllActiveTurns();
        sessionAbort.abort();
        if (socket.readyState === WebSocket.CLOSED) { finish(terminal); return; }
        try { socket.terminate(); } catch { /* close event or terminal stop below */ }
        if (!closer) closer = setTimeout(() => finish({ state: "failed", reason: "exit_unconfirmed" }), 3000);
      };
      const abort = () => end(stoppedResult());
      const assertGeneration = () => {
        try { this.assertLocalCurrent?.(); }
        catch { end({ state: "reconnect_required", reason: "connection_changed" }); return false; }
        if (record.expiresAt <= Date.now()) { end({ state: "reconnect_required", reason: "credential_rejected" }); return false; }
        return true;
      };
      const send = (frame: unknown) => {
        if (!current() || !assertGeneration()) return;
        const bytes = JSON.stringify(frame);
        if (Buffer.byteLength(bytes, "utf8") > COMPUTER_FRAME_BYTES) throw new Error("COMPUTER_FRAME_TOO_LARGE");
        if (socket.bufferedAmount + Buffer.byteLength(bytes, "utf8") > COMPUTER_FRAME_BYTES) {
          end(retryResult()); return;
        }
        socket.send(bytes, error => { if (error && !finishing) end(retryResult()); });
      };
      const projectApplication = <T extends ComputerOutboundFrame>(frame: T): T => {
        const projected = computerOutboundFrame.parse(redact(frame));
        // Redaction is never permitted to retarget a correlated response.
        if ("turnRunId" in frame && (!("turnRunId" in projected) || projected.turnRunId !== frame.turnRunId)) {
          throw new Error("COMPUTER_OUTBOUND_INVALID");
        }
        if ("approvalId" in frame && (!("approvalId" in projected) || projected.approvalId !== frame.approvalId)) {
          throw new Error("COMPUTER_OUTBOUND_INVALID");
        }
        if ("requestId" in frame && (!("requestId" in projected) || projected.requestId !== frame.requestId)) {
          throw new Error("COMPUTER_OUTBOUND_INVALID");
        }
        return projected as T;
      };
      const sendApplication = (frame: ComputerOutboundFrame) => {
        const projected = projectApplication(frame);
        send(projected);
        return projected;
      };
      const beat = () => {
        try {
          sendApplication({
            protocolVersion: 1,
            type: "computer.heartbeat",
            activeTurnRunIds: [...activeTurns.keys()].slice(0, 128),
            uptimeMs: Math.max(0, Math.floor(performance.now() - started)),
          });
        } catch { end({ state: "failed", reason: "protocol_rejected" }); }
      };
      const refreshCapabilities = () => {
        if (refreshInFlight || !current() || !assertGeneration()) return;
        refreshInFlight = (async () => {
          try {
            const next = runtimeRows.parse(await this.options.detectRuntimes(sessionAbort.signal));
            if (!current() || !assertGeneration() || JSON.stringify(runtimes) === JSON.stringify(next)) return;
            sendApplication({ protocolVersion: 1, type: "computer.capabilities", detectedRuntimes: next, workspaceLabels: [] });
            runtimes = next;
          } catch { /* no stale/unverified expansion of capabilities */ }
        })().finally(() => { refreshInFlight = undefined; });
      };
      const trackAux = (promise: Promise<void>) => {
        auxiliaryTasks.add(promise);
        void promise.finally(() => auxiliaryTasks.delete(promise));
      };
      socket.on("error", (error: Error) => {
        if (finishing || terminal) return;
        const code = (error as NodeJS.ErrnoException).code;
        // Parser/size/UTF-8 errors are bad frames, not network outages.
        end(typeof code === "string" && code.startsWith("WS_ERR_")
          ? { state: "failed", reason: "protocol_rejected" } : retryResult());
      });
      socket.on("unexpected-response", (request, response) => {
        // An HTTP auth rejection is equivalent to a terminal handshake
        // rejection; never send credentials to a redirected URL.
        const denied = response.statusCode === 401 || response.statusCode === 403;
        terminal ??= denied ? { state: "reconnect_required", reason: "credential_rejected" } : retryResult();
        response.resume();
        end(terminal);
        request.destroy();
      });
      socket.once("open", () => {
        if (signal.aborted) { abort(); return; }
        if (!assertGeneration()) return;
        handshake = setTimeout(() => end(retryResult()), this.options.handshakeMs ?? COMPUTER_HANDSHAKE_MS);
        expiry = setTimeout(() => end({ state: "reconnect_required", reason: "credential_rejected" }), Math.max(1, record.expiresAt - Date.now()));
      });
      socket.on("message", (raw: RawData, binary: boolean) => {
        if (!current()) return;
        try {
          if (binary) throw new Error();
          const frame = computerInboundFrame.parse(JSON.parse(frameText(raw)));
          if (stage === "challenge" && frame.type === "computer.challenge") {
            const metadata = helloMetadata.parse(redact({
              clientVersion: HARA_RUNTIME_VERSION, label: record.label, platform: record.platform, detectedRuntimes: runtimes,
            }));
            const proofSignature = p256Signature(computerWsProofPayload(record.deviceId, record.realmId, frame.challengeNonce), key);
            stage = "welcome";
            send(computerHello.parse({ protocolVersion: 1, type: "computer.hello", ...metadata,
              deviceCredential: record.deviceCredential, proofSignature }));
          } else if (stage === "welcome" && frame.type === "computer.welcome") {
            // The signed computer_id is tied to this authenticated socket's
            // welcome identity, not any future frame-supplied identifier.
            dispatchVerifier = new CollabDispatchVerifier({
              collabOrigin: record.collabOrigin, region: record.region, realmId: record.realmId,
              computerId: frame.computerId, allowInsecureLoopback: this.options.allowInsecureLoopback,
            }, this.options.dispatchFetch, this.approvalReplayFence);
            stage = "online"; onlineAt = performance.now(); clearTimeout(handshake);
            this.notice("online");
            if (frame.pendingTurns.length && !this.turnExecutor) this.notice("dispatch_not_admitted");
            // Allow the server to settle the welcome transaction before
            // the first heartbeat; the wire interval is always 25 seconds.
            heartbeat = setInterval(beat, this.options.heartbeatMs ?? COMPUTER_HEARTBEAT_MS);
            refresh = setInterval(refreshCapabilities, this.options.refreshMs ?? 120_000);
          } else if (stage === "online" && frame.type === "turn.dispatch") {
            if (frame.realmId !== record.realmId || frame.audienceFloor.realmId !== record.realmId) throw new Error();
            if (!dispatchVerifier) throw new Error();
            const verifier = dispatchVerifier;
            const executor = this.turnExecutor;
            if (!executor) {
              this.notice("dispatch_not_admitted");
              // Only one bounded signature check per live session when unconfigured.
              if (dispatchInFlight) {
                if (frame.turnRunId === dispatchTurnId) return;
                sendApplication({ protocolVersion: 1, type: "turn.failed", turnRunId: frame.turnRunId,
                  errorCode: "COMPUTER_DISPATCH_BUSY", safeMessage: "Computer dispatch verification is busy." });
                return;
              }
              dispatchTurnId = frame.turnRunId;
              dispatchInFlight = (async () => {
                let verified = false;
                try { await verifier.verifyTurn(frame, sessionAbort.signal); verified = true; }
                catch { /* No signature error details, tokens, or remote content leave the device. */ }
                if (!current() || !assertGeneration()) return;
                const refusal = verified ? computerLocalAdmissionRefusal(this.requestedMaxTier, frame.permissionTier)
                  : { errorCode: "COMPUTER_DISPATCH_SIGNATURE_INVALID", safeMessage: "Computer dispatch signature was rejected." };
                sendApplication({ protocolVersion: 1, type: "turn.failed", turnRunId: frame.turnRunId, ...refusal });
              })().catch(() => end({ state: "failed", reason: "protocol_rejected" })).finally(() => {
                dispatchInFlight = undefined; dispatchTurnId = undefined;
              });
              return;
            }

            // Controlled execution path (explicit --workspace + --allow-remote-execution).
            if (activeTurns.has(frame.turnRunId)) {
              // Idempotent: in-flight turn already owns this turnRunId.
              return;
            }
            const cached = this.completedTurns.get(frame.turnRunId);
            if (cached) {
              trackAux((async () => {
                let verified = false;
                try { await verifier.verifyTurn(frame, sessionAbort.signal); verified = true; }
                catch { /* reject unverified replay */ }
                if (!current() || !assertGeneration()) return;
                if (!verified) {
                  sendApplication({ protocolVersion: 1, type: "turn.failed", turnRunId: frame.turnRunId,
                    errorCode: "COMPUTER_DISPATCH_SIGNATURE_INVALID", safeMessage: "Computer dispatch signature was rejected." });
                  return;
                }
                sendApplication(cached);
              })().catch(() => end({ state: "failed", reason: "protocol_rejected" })));
              return;
            }
            if (activeTurns.size >= MAX_CONCURRENT_TURNS) {
              sendApplication({ protocolVersion: 1, type: "turn.failed", turnRunId: frame.turnRunId,
                errorCode: "COMPUTER_DISPATCH_BUSY", safeMessage: "Computer is busy with active turns." });
              return;
            }

            const turnAbort = new AbortController();
            const active: ActiveTurn = {
              turnRunId: frame.turnRunId,
              abort: turnAbort,
              startedAt: performance.now(),
              progressSeq: 0,
              lastProgressAt: 0,
              promise: Promise.resolve(),
            };
            activeTurns.set(frame.turnRunId, active);

            const emitProgress = (event: ComputerTurnProgressEvent) => {
              if (!current() || turnAbort.signal.aborted) return;
              const now = performance.now();
              if (
                active.progressSeq > 0
                && event.stage !== "starting"
                && event.stage === active.lastStage
                && now - active.lastProgressAt < progressThrottleMs
              ) {
                return;
              }
              active.progressSeq += 1;
              active.lastProgressAt = now;
              active.lastStage = event.stage;
              try {
                sendApplication({
                  protocolVersion: 1,
                  type: "turn.progress",
                  turnRunId: frame.turnRunId,
                  seq: active.progressSeq,
                  stage: event.stage,
                  ...(event.toolKind ? { toolKind: event.toolKind } : {}),
                  summary: cleanBoundedLine(event.summary, 200, "Working"),
                  elapsedMs: Math.max(0, Math.floor(now - active.startedAt)),
                });
              } catch { /* redaction/frame guard failure must not leak raw data */ }
            };

            const requestApproval = (prompt: ComputerApprovalPrompt): Promise<"APPROVE" | "DECLINE"> => {
              if (!current() || turnAbort.signal.aborted || !assertGeneration()) {
                return Promise.resolve("DECLINE");
              }
              const approvalId = randomUUID();
              const ttlMs = Math.min(MAX_APPROVAL_TTL_MS, Math.max(MIN_APPROVAL_TTL_MS, Math.floor(prompt.ttlMs ?? DEFAULT_APPROVAL_TTL_MS)));
              const expiresAtMs = Date.now() + ttlMs;
              const expiresAt = new Date(expiresAtMs).toISOString();
              return new Promise<"APPROVE" | "DECLINE">(resolveApproval => {
                let entry: PendingLocalApproval;
                const settle = (decision: "APPROVE" | "DECLINE") => {
                  if (entry.settled) return;
                  entry.settled = true;
                  clearTimeout(entry.timer);
                  pendingApprovals.delete(approvalId);
                  resolveApproval(decision);
                };
                const timer = setTimeout(() => settle("DECLINE"), ttlMs);
                entry = {
                  approvalId,
                  turnRunId: frame.turnRunId,
                  expiresAtMs,
                  timer,
                  verifyQueue: Promise.resolve(),
                  queuedChecks: 0,
                  settled: false,
                  settle,
                };
                pendingApprovals.set(approvalId, entry);
                try {
                  sendApplication({
                    protocolVersion: 1,
                    type: "turn.approval_request",
                    approvalId,
                    turnRunId: frame.turnRunId,
                    kind: prompt.kind,
                    title: cleanBoundedLine(prompt.title, 160, "Approval required"),
                    safeSummary: cleanBoundedLine(prompt.safeSummary, 200, "Local action requires approval."),
                    ...(prompt.commandPreviewRedacted
                      ? { commandPreviewRedacted: cleanBoundedLine(prompt.commandPreviewRedacted, 200, "command") }
                      : {}),
                    requiredApproverPolicy: prompt.requiredApproverPolicy,
                    expiresAt,
                  });
                } catch {
                  settle("DECLINE");
                }
              });
            };

            active.promise = (async () => {
              let verified = false;
              try { await verifier.verifyTurn(frame, turnAbort.signal); verified = true; }
              catch { /* no verification detail leaves device */ }
              if (!current() || !assertGeneration()) return;
              if (!verified) {
                sendApplication({ protocolVersion: 1, type: "turn.failed", turnRunId: frame.turnRunId,
                  errorCode: "COMPUTER_DISPATCH_SIGNATURE_INVALID", safeMessage: "Computer dispatch signature was rejected." });
                return;
              }
              const maxTier = this.requestedMaxTier!;
              const effectiveTier = resolveEffectiveLocalTier(maxTier, frame.permissionTier);
              if (!effectiveTier) {
                const refusal: TerminalTurnFrame = projectApplication({
                  protocolVersion: 1,
                  type: "turn.failed",
                  turnRunId: frame.turnRunId,
                  errorCode: "COMPUTER_TIER_EXCEEDS_LOCAL_CAP",
                  safeMessage: "Requested permission tier exceeds the local ceiling.",
                });
                this.rememberTerminalTurn(frame.turnRunId, refusal);
                send(refusal);
                return;
              }

              let outcome;
              try {
                outcome = await executor.execute({
                  dispatch: frame,
                  effectiveTier,
                  maxTier,
                  signal: turnAbort.signal,
                  reportProgress: emitProgress,
                  requestApproval,
                });
              } catch {
                outcome = {
                  ok: false as const,
                  errorCode: turnAbort.signal.aborted ? "COMPUTER_TURN_CANCELLED" : "COMPUTER_TURN_EXECUTION_FAILED",
                  safeMessage: turnAbort.signal.aborted ? "Turn cancelled." : "Local workspace turn failed.",
                  ...(turnAbort.signal.aborted ? { cancelled: true } : {}),
                };
              } finally {
                declinePendingApprovals(frame.turnRunId);
              }

              const terminalFrame: TerminalTurnFrame = outcome.ok
                ? projectApplication({
                  protocolVersion: 1,
                  type: "turn.completed",
                  turnRunId: frame.turnRunId,
                  replyBody: outcome.replyBody.length > 8192 ? outcome.replyBody.slice(0, 8192) : outcome.replyBody,
                  receipt: outcome.receipt,
                })
                : projectApplication({
                  protocolVersion: 1,
                  type: "turn.failed",
                  turnRunId: frame.turnRunId,
                  errorCode: cleanErrorCode(outcome.errorCode),
                  safeMessage: cleanBoundedLine(outcome.safeMessage, 200, "Turn did not complete."),
                  ...(outcome.cancelled ? { cancelled: true } : {}),
                  ...(outcome.receipt ? { receipt: outcome.receipt } : {}),
                });
              this.rememberTerminalTurn(frame.turnRunId, terminalFrame);
              if (current() && assertGeneration()) {
                send(terminalFrame);
              }
            })().catch(() => end({ state: "failed", reason: "protocol_rejected" })).finally(() => {
              declinePendingApprovals(frame.turnRunId);
              activeTurns.delete(frame.turnRunId);
            });
          } else if (stage === "online" && frame.type === "turn.cancel") {
            const active = activeTurns.get(frame.turnRunId);
            if (!active) return; // Unknown or already completed turn: safely ignore.
            declinePendingApprovals(frame.turnRunId);
            active.abort.abort();
          } else if (stage === "online" && frame.type === "approval.resolved") {
            if (!this.turnExecutor || !dispatchVerifier) return;
            const pending = pendingApprovals.get(frame.approvalId);
            if (!pending || pending.settled || pending.queuedChecks >= 8 || pending.turnRunId !== frame.turnRunId || pending.expiresAtMs <= Date.now()) {
              // Fail closed: no matching live local pending barrier or bounded check queue full.
              return;
            }
            const verifier = dispatchVerifier;
            pending.queuedChecks += 1;
            const check = pending.verifyQueue.then(async () => {
              if (pending.settled || !pendingApprovals.has(pending.approvalId) || pending.expiresAtMs <= Date.now() || !current()) {
                return;
              }
              try {
                await verifier.verifyApproval(frame, { approvalId: pending.approvalId, turnRunId: pending.turnRunId }, sessionAbort.signal);
              } catch {
                return;
              }
              if (pending.settled || !pendingApprovals.has(pending.approvalId) || pending.expiresAtMs <= Date.now() || !current()) {
                return;
              }
              pending.settle(frame.decision);
            }).finally(() => {
              pending.queuedChecks = Math.max(0, pending.queuedChecks - 1);
            });
            pending.verifyQueue = check;
            trackAux(check);
          } else if (stage === "online" && (frame.type === "workspace.files.list" || frame.type === "workspace.files.read")) {
            if (frame.realmId !== record.realmId) throw new Error();
            if (!this.turnExecutor || !this.workspaceRoot || !this.assertLocalCurrent) {
              sendApplication({
                protocolVersion: 1,
                type: "workspace.files.error",
                requestId: frame.requestId,
                errorCode: "COMPUTER_EXECUTION_NOT_CONFIGURED",
                safeMessage: "Workspace file access is not enabled on this computer.",
              });
              return;
            }
            const assertLocal = this.assertLocalCurrent;
            try {
              if (frame.type === "workspace.files.list") {
                const listed = listWorkspaceFiles(this.workspaceRoot, frame.path, assertLocal);
                sendApplication({
                  protocolVersion: 1,
                  type: "workspace.files.list_result",
                  requestId: frame.requestId,
                  path: listed.path,
                  entries: [...listed.entries],
                  truncated: listed.truncated,
                });
              } else {
                const file = readWorkspaceFile(this.workspaceRoot, frame.path, frame.maxBytes, assertLocal);
                sendApplication({
                  protocolVersion: 1,
                  type: "workspace.files.read_result",
                  requestId: frame.requestId,
                  path: file.path,
                  content: file.content,
                  truncated: file.truncated,
                  sizeBytes: file.sizeBytes,
                });
              }
            } catch (error) {
              const code = error instanceof WorkspaceFileError ? error.code : "COMPUTER_WORKSPACE_PATH_INVALID";
              const safeMessage = error instanceof WorkspaceFileError
                ? error.safeMessage
                : "Requested workspace file operation failed.";
              sendApplication({
                protocolVersion: 1,
                type: "workspace.files.error",
                requestId: frame.requestId,
                errorCode: cleanErrorCode(code),
                safeMessage: cleanBoundedLine(safeMessage, 200, "Workspace file request failed."),
              });
            }
          } else throw new Error();
        } catch { end({ state: "failed", reason: "protocol_rejected" }); }
      });
      socket.once("close", (code: number) => {
        if (code === 4401) finish({ state: "reconnect_required", reason: "credential_rejected" });
        else if (code === 4403) finish({ state: "reconnect_required", reason: "device_revoked" });
        else if (terminal) finish(terminal);
        else if (signal.aborted) finish(stoppedResult());
        else if ([1001, 1005, 1006, 1011].includes(code)) finish(retryResult());
        else finish({ state: "failed", reason: code === 1000 ? "server_closed" : "protocol_rejected" });
      });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }
}
