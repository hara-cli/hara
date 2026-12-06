import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { z } from "zod";
import { ComputerConnectionStore, computerPublicJwk, verifyComputerConnection, type ComputerConnection } from "./connection.js";
import {
  computerAuthorizationProofPayload, computerCredentialAudience, computerHttpOrigin, computerPlatform, computerRegion,
  p256Signature, redactOutboundPayload, sha256, uuid, type ComputerPlatform, type ComputerRegion,
} from "./protocol.js";

const MAX_HTTP_BYTES = 64 * 1024;
const challengeSchema = z.object({
  challengeId: uuid, userCode: z.string().regex(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/),
  verifyPath: z.literal("/connect-computer"), expiresAt: z.number().int().safe().positive(),
}).strict();
const statusSchema = z.object({ challengeId: uuid,
  state: z.enum(["pending", "approved", "consumed", "expired", "cancelled"]) }).strict();
const exchangeSchema = z.object({
  deviceCredential: z.string().min(20).max(16_384), deviceId: uuid, realmId: uuid, accountRegion: computerRegion,
  expiresInSeconds: z.number().int().min(60).max(3600), tokenType: z.literal("Bearer"), collabOrigin: z.string().max(2048),
}).strict();

const safeErrors = new Set(["COMPUTER_AUTH_CODE_INVALID", "COMPUTER_AUTH_EXPIRED", "COMPUTER_AUTH_THUMBPRINT_MISMATCH",
  "COMPUTER_AUTH_REALM_FORBIDDEN", "COMPUTER_AUTH_NOT_APPROVED", "COMPUTER_AUTH_SECRET_INVALID", "COMPUTER_AUTH_STATE_CONFLICT"]);

export interface ComputerAuthorizationOptions {
  store: ComputerConnectionStore;
  accountOrigin: string;
  webOrigin: string;
  region: ComputerRegion;
  audience: string;
  /** Production issuer is pinned to the configured Account origin or this
   * explicit value. Only isolated loopback fixtures may infer a signed issuer. */
  issuer?: string;
  allowInsecureLoopback: boolean;
  label: string;
  platform: ComputerPlatform;
  signal: AbortSignal;
  showCode: (display: { code: string; verificationUrl: string; thumbprint: string; expiresAt: number }) => void;
  openBrowser: (url: string, signal: AbortSignal) => Promise<void>;
  /** CLI-owned exclusion against a simultaneous start/disconnect. */
  assertLease?: () => void;
  fetchImplementation?: typeof fetch;
  pollDelayMs?: number;
}

async function jsonHttp(fetcher: typeof fetch, url: URL, signal: AbortSignal, body?: Record<string, unknown>,
  idem?: string, timeoutMs = 10_000): Promise<unknown> {
  let response: Response;
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(10_000, timeoutMs)))]);
  try {
    response = await fetcher(url, {
      method: body ? "POST" : "GET", redirect: "error", signal: requestSignal,
      headers: { Accept: "application/json", "Cache-Control": "no-store",
        ...(body ? { "Content-Type": "application/json" } : {}), ...(idem ? { "Idempotency-Key": idem } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error();
    let size = 0;
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        size += item.value.byteLength;
        if (size > MAX_HTTP_BYTES) throw new Error();
        chunks.push(item.value);
      }
    } finally { await reader.cancel().catch(() => undefined); }
    requestSignal.throwIfAborted();
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!response.ok) {
      const code = (data as { error?: { code?: unknown } })?.error?.code;
      if (typeof code === "string" && safeErrors.has(code)) throw new Error(code);
      throw new Error();
    }
    return data;
  } catch (error) {
    if (signal.aborted) throw new Error("COMPUTER_CANCELLED");
    if (error instanceof Error && safeErrors.has(error.message)) throw new Error(error.message);
    throw new Error("COMPUTER_ACCOUNT_REQUEST_FAILED");
  }
}

/** Explicit local user action. No auto-login, no retry on an uncertain create
 * or exchange, and no code/credential in the browser URL. */
export async function authorizeComputer(options: ComputerAuthorizationOptions): Promise<ComputerConnection> {
  const audience = computerCredentialAudience(options.audience);
  const account = computerHttpOrigin(options.accountOrigin, options.allowInsecureLoopback);
  const web = computerHttpOrigin(options.webOrigin, options.allowInsecureLoopback);
  const local = account.startsWith("http:");
  if ((local && !["localhost", "127.0.0.1"].includes(new URL(web).hostname))
    || (!local && !web.startsWith("https:"))) throw new Error("COMPUTER_ORIGIN_INVALID");
  const region = computerRegion.parse(options.region), platform = computerPlatform.parse(options.platform);
  const label = z.string().min(1).max(120).refine(v => v.trim() === v && !/[\u0000-\u001f\u007f]/u.test(v)).parse(redactOutboundPayload(options.label));
  options.assertLease?.();
  const previous = options.store.snapshot()?.text ?? null;
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicKeySpki = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const publicKeyThumbprint = sha256(publicKeySpki);
  const privateKeyPkcs8 = pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
  const pollSecret = randomBytes(32).toString("base64url");
  const pollSecretHash = sha256(pollSecret);
  const proof = (action: "create" | "status" | "exchange", id: string, secret: string) =>
    p256Signature(computerAuthorizationProofPayload(action, region, id, secret, publicKeyThumbprint), pair.privateKey);
  const fetcher = options.fetchImplementation ?? fetch;
  const post = (route: string, body: Record<string, unknown>, idem?: string, timeout?: number) => {
    options.assertLease?.();
    return jsonHttp(fetcher, new URL("/v1/computer-authorizations" + route, account), options.signal, body, idem, timeout);
  };
  const started = performance.now();
  const challenge = challengeSchema.parse(await post("", {
    label, platform, publicKeySpki, pollSecretHash, proofSignature: proof("create", "new", pollSecretHash),
  }, randomUUID()));
  const remaining = () => Math.min(300_000 - (performance.now() - started), challenge.expiresAt - Date.now());
  if (remaining() <= 0 || challenge.expiresAt > Date.now() + 305_000) throw new Error("COMPUTER_AUTH_EXPIRED");
  options.assertLease?.();
  const verificationUrl = new URL(challenge.verifyPath, web).toString();
  options.showCode({ code: challenge.userCode, verificationUrl, thumbprint: publicKeyThumbprint, expiresAt: challenge.expiresAt });
  try { await options.openBrowser(verificationUrl, options.signal); } catch {
    if (options.signal.aborted) throw new Error("COMPUTER_CANCELLED");
    // The verification URL was already printed for explicit manual opening.
  }
  for (;;) {
    if (remaining() <= 0) throw new Error("COMPUTER_AUTH_EXPIRED");
    const result = statusSchema.parse(await post("/status", {
      challengeId: challenge.challengeId, pollSecret, proofSignature: proof("status", challenge.challengeId, pollSecret),
    }, undefined, remaining()));
    if (remaining() <= 0) throw new Error("COMPUTER_AUTH_EXPIRED");
    if (result.challengeId !== challenge.challengeId) throw new Error("COMPUTER_AUTH_STATE_CONFLICT");
    if (result.state === "approved") break;
    if (result.state !== "pending") throw new Error(result.state === "expired" ? "COMPUTER_AUTH_EXPIRED" : "COMPUTER_AUTH_STATE_CONFLICT");
    await sleep(Math.min(Math.max(10, options.pollDelayMs ?? 2000), remaining()), undefined, { signal: options.signal });
  }
  const exchange = exchangeSchema.parse(await post("/exchange", {
    challengeId: challenge.challengeId, pollSecret, proofSignature: proof("exchange", challenge.challengeId, pollSecret),
  }, randomUUID(), remaining()));
  if (remaining() <= 0 || exchange.accountRegion !== region) throw new Error("COMPUTER_AUTH_STATE_CONFLICT");

  // The Account's own JWKS endpoint is pinned to the explicit trusted origin.
  // Never follow JWT-controlled jku/x5u URLs or a redirect.
  const rawJwks = await jsonHttp(fetcher, new URL("/.well-known/jwks.json", account), options.signal);
  const header = decodeProtectedHeader(exchange.deviceCredential);
  const keySet = z.object({ keys: z.array(z.unknown()).min(1).max(32) }).strict().parse(rawJwks);
  const matching = keySet.keys.filter((key): key is Record<string, unknown> =>
    typeof key === "object" && key !== null && !Array.isArray(key) && (key as Record<string, unknown>).kid === header.kid);
  if (matching.length !== 1 || header.alg !== "ES256" || header.jku || header.x5u) throw new Error("COMPUTER_CREDENTIAL_INVALID");
  const verificationKey = computerPublicJwk.parse(matching[0]);
  const unverified = decodeJwt(exchange.deviceCredential);
  // In C0 loopback, an explicitly selected fixture Account can have a
  // synthetic HTTPS issuer. Its signature and audience are still verified.
  const issuer = options.issuer ?? (local ? unverified.iss : account);
  if (typeof issuer !== "string" || !Number.isSafeInteger(unverified.exp)
    || !Number.isSafeInteger(unverified.iat) || unverified.exp! - unverified.iat! !== exchange.expiresInSeconds) {
    throw new Error("COMPUTER_CREDENTIAL_INVALID");
  }
  const connection = await verifyComputerConnection({
    schemaVersion: 1, accountOrigin: account, collabOrigin: exchange.collabOrigin,
    region, deviceId: exchange.deviceId, realmId: exchange.realmId, label, platform,
    deviceCredential: exchange.deviceCredential, expiresAt: unverified.exp! * 1000,
    publicKeySpki, publicKeyThumbprint, privateKeyPkcs8, issuer, audience, verificationKey,
  }, options.allowInsecureLoopback, audience);
  options.signal.throwIfAborted();
  options.assertLease?.();
  options.store.save(connection, previous);
  return connection;
}
