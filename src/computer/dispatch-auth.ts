// The Collab signature is a transport admission check, NOT authority to use
// local files, providers, tools, or permissions. C0 has no execution bridge.
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify, type JWK } from "jose";
import { z } from "zod";
import { base64url, computerHttpOrigin, computerInboundFrame, computerRegion, recentMessagesDigest, sha256, uuid, type ComputerRegion } from "./protocol.js";

const JWKS_PATH = "/.well-known/hara-collab-jwks.json";
const MAX_JWKS_BYTES = 64 * 1024;
const MAX_JWKS_AGE_MS = 300_000;
const SIGNED_WINDOW_SECONDS = 300;
const kid = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const publicJwk = z.object({
  kty: z.literal("EC"), crv: z.literal("P-256"), alg: z.literal("ES256"), use: z.literal("sig"),
  kid, x: base64url(43, 43), y: base64url(43, 43),
}).strict();
const jwksSchema = z.object({
  keys: z.array(publicJwk).min(1).max(32)
    .refine(keys => new Set(keys.map(key => key.kid)).size === keys.length),
}).strict();
const signedHeader = z.object({
  alg: z.literal("ES256"), typ: z.enum(["hara-audience-floor+jwt", "hara-approval-decision+jwt"]), kid,
}).strict();

export interface CollabDispatchBinding {
  readonly collabOrigin: string;
  readonly region: ComputerRegion;
  readonly realmId: string;
  /** The authenticated websocket's computer.welcome identity, never a frame suggestion. */
  readonly computerId: string;
  readonly allowInsecureLoopback: boolean;
}

export interface PendingComputerApproval {
  readonly approvalId: string;
  readonly turnRunId: string;
}

const pendingApproval = z.object({ approvalId: uuid, turnRunId: uuid }).strict();
const invalid = () => new Error("COMPUTER_DISPATCH_SIGNATURE_INVALID");

/** One-shot verification fence for the life of the connector, including
 * reconnects. A future execution bridge must also atomically consume the
 * local Host's durable pending approval, not infer one from this signature. */
export class ComputerApprovalReplayFence {
  private readonly consumed = new Set<string>();

  consume(approvalId: string, expiresAtSeconds: number): void {
    const now = Math.floor(Date.now() / 1000);
    // No age-based re-admission of a re-signed consumed ID. If this local
    // fence fills up, fail closed instead of forgetting past consumption.
    if (expiresAtSeconds <= now || this.consumed.has(approvalId) || this.consumed.size >= 4096) throw invalid();
    this.consumed.add(approvalId);
  }
}

export class CollabDispatchVerifier {
  private readonly binding: Readonly<CollabDispatchBinding>;
  private readonly url: URL;
  private cached?: { keys: JWK[]; fetchedAt: number };
  private fetchInFlight?: Promise<JWK[]>;

  constructor(binding: CollabDispatchBinding,
    private readonly fetcher: typeof fetch = fetch,
    private readonly replayFence = new ComputerApprovalReplayFence(),
  ) {
    const origin = computerHttpOrigin(binding.collabOrigin, binding.allowInsecureLoopback);
    if (origin !== binding.collabOrigin) throw invalid();
    this.binding = Object.freeze({ ...binding, collabOrigin: origin,
      region: computerRegion.parse(binding.region), realmId: uuid.parse(binding.realmId), computerId: uuid.parse(binding.computerId) });
    this.url = new URL(JWKS_PATH, origin);
  }

  private async fetchKeys(signal: AbortSignal): Promise<JWK[]> {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    // No credentials or frame-derived URL. The endpoint is fixed by the
    // already-enrolled Collab origin; redirects (and redirected responses) fail.
    const response = await this.fetcher(this.url.href, {
      method: "GET", redirect: "error", credentials: "omit",
      headers: { Accept: "application/json", "Cache-Control": "no-cache" },
      signal: bounded,
    });
    if (!response.ok || response.redirected || (response.url && response.url !== this.url.href)) {
      await response.body?.cancel().catch(() => undefined);
      throw invalid();
    }
    const reader = response.body?.getReader();
    if (!reader) throw invalid();
    let size = 0;
    const chunks: Uint8Array[] = [];
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > MAX_JWKS_BYTES) throw invalid();
        chunks.push(next.value);
      }
    } finally { await reader.cancel().catch(() => undefined); }
    bounded.throwIfAborted();
    return jwksSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))).keys;
  }

  private async keySet(keyId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const prior = this.cached;
    if (prior && performance.now() - prior.fetchedAt < MAX_JWKS_AGE_MS && prior.keys.some(key => key.kid === keyId)) {
      return createLocalJWKSet({ keys: prior.keys });
    }
    // Unknown kid may be key rotation. Fetch from the same pin once and
    // share an in-flight GET; never follow an embedded JWK/jku/x5u.
    if (!this.fetchInFlight) this.fetchInFlight = this.fetchKeys(signal).then(keys => {
      this.cached = { keys, fetchedAt: performance.now() };
      return keys;
    }).finally(() => { this.fetchInFlight = undefined; });
    const keys = await this.fetchInFlight;
    signal.throwIfAborted();
    if (!keys.some(key => key.kid === keyId)) throw invalid();
    return createLocalJWKSet({ keys });
  }

  private async verify(token: string, typ: "hara-audience-floor+jwt" | "hara-approval-decision+jwt",
    audience: "hara-computer-turn" | "hara-computer-approval",
    expected: Readonly<Record<string, string>>, signal: AbortSignal): Promise<number> {
    const header = signedHeader.parse(decodeProtectedHeader(token));
    if (header.typ !== typ) throw invalid();
    const keys = await this.keySet(header.kid, signal);
    const verified = await jwtVerify(token, keys, {
      algorithms: ["ES256"], typ, audience, issuer: this.binding.collabOrigin,
      requiredClaims: ["iss", "aud", "iat", "exp", ...Object.keys(expected)],
    });
    signal.throwIfAborted();
    const claims = verified.payload, now = Math.floor(Date.now() / 1000);
    if (claims.iss !== this.binding.collabOrigin || claims.aud !== audience
      || !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)
      || claims.iat! > now || claims.exp! <= now || claims.exp! - claims.iat! !== SIGNED_WINDOW_SECONDS
      || Object.keys(claims).length !== Object.keys(expected).length + 4
      || Object.entries(expected).some(([name, value]) => claims[name] !== value)) throw invalid();
    return claims.exp!;
  }

  async verifyTurn(value: unknown, signal: AbortSignal): Promise<void> {
    try {
      const frame = computerInboundFrame.parse(value);
      if (frame.type !== "turn.dispatch" || frame.realmId !== this.binding.realmId
        || frame.audienceFloor.realmId !== this.binding.realmId) throw invalid();
      const principalIds = [...new Set(frame.audienceFloor.principalIds)].sort();
      if (!principalIds.length || principalIds.length !== frame.audienceFloor.principalIds.length) throw invalid();
      const attachedPaths = frame.attachedPaths ?? [];
      // Hash the exact ordered, unique relative paths. Reject control
      // characters (including the hash separator) before joining; do not
      // normalize, sort or deduplicate signed input in the verifier.
      if (new Set(attachedPaths).size !== attachedPaths.length || attachedPaths.some(path =>
        path !== path.trim() || /[\u0000-\u001f\u007f-\u009f\\]/u.test(path) || /^[A-Za-z]:/u.test(path)
        || path.split("/").some(segment => !segment || segment === "." || segment === ".."))) throw invalid();
      await this.verify(frame.audienceFloor.signedToken, "hara-audience-floor+jwt", "hara-computer-turn", {
        sub: frame.agentId, jti: frame.turnRunId, hara_region: this.binding.region,
        realm_id: this.binding.realmId, channel_id: frame.channelId, channel_kind: frame.channelKind,
        computer_id: this.binding.computerId, actor_principal_id: frame.actorPrincipalId,
        permission_tier: frame.permissionTier, audience_principals_sha256: sha256(principalIds.join("\n")),
        // verify() requires the exact claim set, so the empty/omitted case
        // also rejects any unexpected attached_paths_sha256 / recent_messages_sha256 claims.
        ...(attachedPaths.length ? { attached_paths_sha256: sha256(attachedPaths.join("\n")) } : {}),
        ...(frame.recentMessages.length ? { recent_messages_sha256: recentMessagesDigest(frame.recentMessages) } : {}),
      }, signal);
    } catch { throw invalid(); }
  }

  /** Only a caller already holding the local pending identity may verify an
   * approval. C0 passes no pending identity and does not call this path. */
  async verifyApproval(value: unknown, pending: PendingComputerApproval | null, signal: AbortSignal): Promise<void> {
    try {
      const local = pendingApproval.parse(pending);
      const frame = computerInboundFrame.parse(value);
      if (frame.type !== "approval.resolved" || frame.approvalId !== local.approvalId || frame.turnRunId !== local.turnRunId) {
        throw invalid();
      }
      const expiry = await this.verify(frame.signature, "hara-approval-decision+jwt", "hara-computer-approval", {
        sub: frame.decidedByPrincipalId, jti: local.approvalId, hara_region: this.binding.region,
        realm_id: this.binding.realmId, computer_id: this.binding.computerId,
        turn_run_id: local.turnRunId, approval_id: local.approvalId,
        decision: frame.decision, decided_at: frame.decidedAt,
      }, signal);
      signal.throwIfAborted();
      this.replayFence.consume(local.approvalId, expiry);
    } catch { throw invalid(); }
  }
}
