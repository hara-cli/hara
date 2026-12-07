import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { redactKnownSecrets, sensitiveFieldName } from "../security/secrets.js";

export const COMPUTER_FRAME_BYTES = 262_144;
export const COMPUTER_HANDSHAKE_MS = 10_000;
export const COMPUTER_HEARTBEAT_MS = 25_000;
export const COMPUTER_RUNTIME_IDS = ["agy", "claude-code", "codex", "pi"] as const;
export const computerRegion = z.enum(["CN", "GLOBAL"]);
export const computerPlatform = z.enum(["macos", "windows", "linux"]);
export const uuid = z.string().uuid();
export const hashHex = z.string().regex(/^[a-f0-9]{64}$/);
export const base64url = (min: number, max: number) => z.string().min(min).max(max).regex(/^[A-Za-z0-9_-]+$/).refine(
  value => Buffer.from(value, "base64url").toString("base64url") === value,
);
const short = z.string().min(1).max(160).refine(value => !/[\u0000-\u001f\u007f]/u.test(value));
const safeInt = z.number().int().safe().nonnegative();
const hdr = { protocolVersion: z.literal(1) };
const nonce = base64url(43, 43).refine(value => Buffer.from(value, "base64url").length === 32);
const principal = z.string().min(1).max(128).regex(/^[^\s\u0000-\u001f]+$/u);
export const computerAuthState = z.enum(["not_installed", "needs_confirmation", "not_logged_in", "unknown", "ready"]);
export type ComputerAuthState = z.infer<typeof computerAuthState>;
export const runtimeRow = z.object({
  runtimeId: z.enum(COMPUTER_RUNTIME_IDS),
  ready: z.boolean(),
  version: short,
  authMode: z.enum(["host-login", "api-key", "none"]),
  models: z.array(short).max(64),
  authState: computerAuthState.optional(),
  authReason: short.optional(),
}).strict();
export const runtimeRows = z.array(runtimeRow).max(4).refine(rows => new Set(rows.map(row => row.runtimeId)).size === rows.length);
export type ComputerRuntime = z.infer<typeof runtimeRow>;
const receipt = z.object({
  engine: z.enum(COMPUTER_RUNTIME_IDS), model: short, durationMs: safeInt, modelCalls: safeInt,
  toolCalls: safeInt, verifiedTools: z.array(z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/)).max(64),
  outcome: z.enum(["completed", "needs_input"]),
}).strict();
const summary = z.string().min(1).max(200).refine(value => !/[\u0000-\u001f\u007f]/u.test(value));

export const recentMessageRow = z.object({
  messageId: uuid,
  authorKind: z.enum(["HUMAN", "AGENT"]),
  authorName: z.string().min(1).max(64).refine(value => !/[\u0000-\u001f\u007f]/u.test(value)),
  body: z.string().min(1).max(2000).refine(value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)),
  createdAt: z.string().datetime(),
}).strict();
export type ComputerRecentMessage = z.infer<typeof recentMessageRow>;
export const recentMessagesList = z.array(recentMessageRow).max(20).refine(
  rows => rows.reduce((sum, row) => sum + row.authorName.length + row.body.length, 0) <= 16_384,
);

export const helloMetadata = z.object({ clientVersion: short, label: short, platform: computerPlatform, detectedRuntimes: runtimeRows }).strict();
export const computerHello = z.object({
  ...hdr, type: z.literal("computer.hello"), deviceCredential: z.string().min(20).max(16_384),
  proofSignature: base64url(64, 256), ...helloMetadata.shape,
}).strict();

export const computerOutboundFrame = z.discriminatedUnion("type", [
  z.object({ ...hdr, type: z.literal("computer.capabilities"), detectedRuntimes: runtimeRows,
    workspaceLabels: z.array(short.refine(value => !/[\\/]/u.test(value))).max(64) }).strict(),
  z.object({ ...hdr, type: z.literal("computer.heartbeat"), activeTurnRunIds: z.array(uuid).max(128), uptimeMs: safeInt }).strict(),
  z.object({ ...hdr, type: z.literal("turn.progress"), turnRunId: uuid, seq: safeInt.positive().max(2_147_483_647),
    stage: z.enum(["starting", "thinking", "tool", "verifying"]),
    toolKind: z.enum(["read", "write", "search", "command", "verify", "generic"]).optional(),
    summary, elapsedMs: safeInt }).strict(),
  z.object({ ...hdr, type: z.literal("turn.approval_request"), approvalId: uuid, turnRunId: uuid,
    kind: z.enum(["TOOL_EXECUTION", "CREATE_AGENT", "SCOPE_CHANGE"]), title: short, safeSummary: summary,
    commandPreviewRedacted: summary.optional(), requiredApproverPolicy: z.enum(["COMPUTER_OWNER", "REALM_ADMIN"]),
    expiresAt: z.string().datetime() }).strict(),
  z.object({ ...hdr, type: z.literal("turn.completed"), turnRunId: uuid,
    replyBody: z.string().max(8192), receipt }).strict(),
  z.object({ ...hdr, type: z.literal("turn.failed"), turnRunId: uuid,
    errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/), safeMessage: summary,
    cancelled: z.boolean().optional(), receipt: receipt.optional() }).strict(),
  z.object({ ...hdr, type: z.literal("workspace.files.list_result"), requestId: uuid,
    entries: z.array(z.object({
      relativePath: z.string().min(1).max(260),
      kind: z.enum(["file", "dir"]),
      sizeBytes: safeInt,
      modifiedAtMs: safeInt,
    }).strict()).max(200) }).strict(),
  z.object({ ...hdr, type: z.literal("workspace.files.read_result"), requestId: uuid,
    relativePath: z.string().min(1).max(260),
    content: z.string().max(65_536),
    truncated: z.boolean(),
    sizeBytes: safeInt }).strict(),
  z.object({ ...hdr, type: z.literal("workspace.files.error"), requestId: uuid,
    errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/),
    safeMessage: summary }).strict(),
]);
export type ComputerOutboundFrame = z.infer<typeof computerOutboundFrame>;

// C0 recognizes the closed control envelope, but remote text / recent history
// is never passed to any tool or model. The only admissible result for an
// unbound dispatch is a safe failure. Future execution needs a separate
// authenticated local Workspace/agent/audience binding and Host admission.
export const computerInboundFrame = z.discriminatedUnion("type", [
  z.object({ ...hdr, type: z.literal("computer.challenge"), challengeNonce: nonce, serverTimeMs: safeInt }).strict(),
  z.object({ ...hdr, type: z.literal("computer.welcome"), computerId: uuid,
    heartbeatIntervalMs: z.literal(COMPUTER_HEARTBEAT_MS), pendingTurns: z.array(z.unknown()).max(128) }).strict(),
  z.object({ ...hdr, type: z.literal("turn.dispatch"), turnRunId: uuid, realmId: uuid, channelId: uuid,
    channelKind: z.enum(["PUBLIC", "PRIVATE", "DM"]), threadRootId: uuid.optional(), triggerMessageId: uuid,
    agentId: uuid, runtimeId: z.enum(COMPUTER_RUNTIME_IDS), model: short,
    permissionTier: z.enum(["READ_ONLY", "CONTROLLED", "FULL_PROTECTED"]), actorPrincipalId: principal,
    audienceFloor: z.object({ realmId: uuid, principalIds: z.array(principal).min(1).max(128)
      .refine(ids => new Set(ids).size === ids.length), signedToken: z.string().min(1).max(16_384) }).strict(),
    prompt: z.string().max(8192), recentMessages: recentMessagesList,
    attachedPaths: z.array(z.string().min(1).max(260)).max(8).optional() }).strict(),
  z.object({ ...hdr, type: z.literal("turn.cancel"), turnRunId: uuid, requestedByPrincipalId: principal }).strict(),
  z.object({ ...hdr, type: z.literal("approval.resolved"), approvalId: uuid, turnRunId: uuid,
    decision: z.enum(["APPROVE", "DECLINE"]), decidedByPrincipalId: principal,
    decidedAt: z.string().datetime(), signature: z.string().min(1).max(16_384) }).strict(),
  z.object({ ...hdr, type: z.literal("workspace.files.list"), requestId: uuid, realmId: uuid,
    relativePath: z.string().max(260).optional(), maxEntries: safeInt.min(1).max(200).optional() }).strict(),
  z.object({ ...hdr, type: z.literal("workspace.files.read"), requestId: uuid, realmId: uuid,
    relativePath: z.string().min(1).max(260), maxBytes: safeInt.min(1).max(65_536).optional() }).strict(),
]);

export type ComputerInboundFrame = z.infer<typeof computerInboundFrame>;
export type ComputerDispatchFrame = Extract<ComputerInboundFrame, { type: "turn.dispatch" }>;
export type ComputerApprovalFrame = Extract<ComputerInboundFrame, { type: "approval.resolved" }>;

export const DEFAULT_COMPUTER_AUDIENCE = "hara-computer";
export function computerCredentialAudience(value: string = DEFAULT_COMPUTER_AUDIENCE, otherAudiences: readonly (string | undefined)[] = []): string {
  if (typeof value !== "string" || !value || value.length > 160 || /\s/u.test(value)
    || ["hara-account", "hara-relay", ...otherAudiences].includes(value)) {
    throw new Error("COMPUTER_CREDENTIAL_INVALID");
  }
  return value;
}

export type ComputerRegion = z.infer<typeof computerRegion>;
export type ComputerPlatform = z.infer<typeof computerPlatform>;

export const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

export function recentMessagesDigest(messages: readonly ComputerRecentMessage[]): string {
  return sha256(
    messages
      .map(message => [message.messageId, message.authorKind, message.authorName, message.body, message.createdAt].join("\u001f"))
      .join("\n"),
  );
}

export function computerAuthorizationProofPayload(action: "create" | "status" | "exchange", region: ComputerRegion,
  challengeId: string, secret: string, publicKeyThumbprint: string): Buffer {
  return Buffer.from(["hara-computer-auth-v1", action, region, challengeId, sha256(secret), publicKeyThumbprint].join("\n"), "utf8");
}
export function computerWsProofPayload(deviceId: string, realmId: string, challengeNonce: string): Buffer {
  return Buffer.from(["hara-computer-ws-v1", deviceId, realmId, challengeNonce].join("\n"), "utf8");
}
export function p256Signature(payload: Buffer, privateKey: KeyObject): string {
  return sign("sha256", payload, { key: privateKey, dsaEncoding: "der" }).toString("base64url");
}
export function readComputerPrivateKey(pkcs8: string, spki: string): KeyObject {
  const privateBytes = Buffer.from(base64url(80, 512).parse(pkcs8), "base64url");
  const key = createPrivateKey({ key: privateBytes, type: "pkcs8", format: "der" });
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1"
    || createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64url") !== spki) {
    throw new Error("COMPUTER_PRIVATE_KEY_INVALID");
  }
  return key;
}

/** No userinfo, query, fragment or path in a configured service origin. */
export function computerHttpOrigin(raw: string, allowInsecureLoopback: boolean): string {
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/"
    || (url.protocol !== "https:" && !(allowInsecureLoopback && url.protocol === "http:"
      && ["localhost", "127.0.0.1"].includes(url.hostname)))) throw new Error("COMPUTER_ORIGIN_INVALID");
  return url.origin;
}
export function computerWsUrl(raw: string, allowInsecureLoopback: boolean): URL {
  const url = new URL(computerHttpOrigin(raw, allowInsecureLoopback));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/v1/computers/ws";
  return url;
}

/**
 * All *application* frames pass this projection before serialization. Protocol
 * credentials and PoP signatures are separately constructed only for hello, at
 * the pinned Collab origin, never mixed into arbitrary application payloads.
 */
export function redactOutboundPayload(value: unknown, environment: NodeJS.ProcessEnv = process.env,
  knownSecrets: readonly string[] = []): unknown {
  // Non-sensitive tiny env literals (e.g. 1, en) are not secrets; match complete
  // field values rather than corrupting protocol identifiers or numeric versions.
  const shortValues = new Set<string>();
  const secrets = new Set(knownSecrets.filter(Boolean));
  for (const [name, raw] of Object.entries(environment)) {
    if (!raw) continue;
    if (sensitiveFieldName(name) || /(?:TOKEN|KEY|SECRET|PASSW|CREDENTIAL|COOKIE|AUTH)/i.test(name) || raw.length >= 4) secrets.add(raw);
    else shortValues.add(raw);
  }
  // If a free-text field contains a local absolute path, drop the whole field;
  // an unquoted/space-containing path must not escape as a partially masked path.
  const localPath = /(?:file:\/\/|~[\\/]|\$\{?HOME\}?[/\\]|(?:^|[\s"'(=:\[\]])\/(?!\/)[^\s/]|(?:^|[\s"'(=:\[\]])[a-zA-Z]:[\\/]|\\\\[^\s\\])/u;
  let nodes = 0;
  const seen = new WeakSet<object>();
  function walk(input: unknown, depth: number): unknown {
    if (++nodes > 8192 || depth > 16) throw new Error("COMPUTER_OUTBOUND_INVALID");
    if (typeof input === "string") {
      if (Buffer.byteLength(input, "utf8") > COMPUTER_FRAME_BYTES) throw new Error("COMPUTER_OUTBOUND_INVALID");
      if (shortValues.has(input)) return "***";
      const normalized = input.normalize("NFKC");
      let decoded = normalized;
      try { decoded = decodeURIComponent(normalized); } catch { /* literal malformed escapes */ }
      if (localPath.test(normalized) || localPath.test(decoded)) return "[redacted local path]";
      // The common rules cover AWS and provider API keys. Add the known
      // Alibaba Cloud access-key ID family at this outbound boundary too.
      const scrub = (text: string) => redactKnownSecrets(text, [...secrets]).text
        .replace(/\bLTAI[A-Za-z0-9]{12,36}\b/g, "ALIYUN-KEY-***");
      const redacted = scrub(input);
      const normalizedRedaction = scrub(normalized);
      return normalizedRedaction !== normalized ? normalizedRedaction : redacted;
    }
    if (input === null || typeof input === "boolean" || (typeof input === "number" && Number.isFinite(input))) return input;
    if (!input || typeof input !== "object" || seen.has(input)) throw new Error("COMPUTER_OUTBOUND_INVALID");
    seen.add(input);
    if (Array.isArray(input)) return input.map(child => walk(child, depth + 1));
    if (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) throw new Error("COMPUTER_OUTBOUND_INVALID");
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, child] of Object.entries(input)) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(key)) throw new Error("COMPUTER_OUTBOUND_INVALID");
      result[key] = sensitiveFieldName(key) ? "***" : walk(child, depth + 1);
    }
    return result;
  }
  return walk(value, 0);
}
