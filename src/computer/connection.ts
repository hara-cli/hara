import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createLocalJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import {
  assertPrivateStateDirectory, ensurePrivateStateSubdirectory,
  readPrivateStateFileSnapshotSync, writePrivateStateFileSync, writePrivateStateBytesOnceSync, removePrivateStateFile,
  type PrivateStateFileBinding,
} from "../security/private-state.js";
import { effectiveHomeDir } from "../runtime.js";
import { base64url, computerCredentialAudience, computerHttpOrigin, computerPlatform, computerRegion, hashHex, readComputerPrivateKey, sha256, uuid } from "./protocol.js";

const signingJwk = z.object({
  kty: z.literal("EC"), crv: z.literal("P-256"), x: base64url(43, 43), y: base64url(43, 43),
  kid: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/), alg: z.literal("ES256").optional(),
  use: z.literal("sig").optional(),
}).strict();

const connectionSchema = z.object({
  schemaVersion: z.literal(1),
  region: computerRegion, deviceId: uuid, realmId: uuid,
  accountOrigin: z.string().max(2048), collabOrigin: z.string().max(2048),
  issuer: z.string().max(2048), audience: z.string().min(1).max(160),
  verificationKey: signingJwk,
  deviceCredential: z.string().min(20).max(16_384), expiresAt: z.number().int().safe().positive(),
  publicKeySpki: base64url(80, 2048), publicKeyThumbprint: hashHex, privateKeyPkcs8: base64url(80, 512),
  label: z.string().min(1).max(120).refine(value => !/[\u0000-\u001f\u007f]/u.test(value)),
  platform: computerPlatform,
}).strict();

export type ComputerConnection = z.infer<typeof connectionSchema>;
export const computerPublicJwk = signingJwk;

function trustedIssuer(value: string, accountOrigin: string, allowInsecureLoopback: boolean): string {
  const url = new URL(value);
  const local = allowInsecureLoopback && url.protocol === "http:" && url.origin === accountOrigin
    && ["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname === "/";
  if ((url.protocol !== "https:" && !local) || url.username || url.password || url.search || url.hash) {
    throw new Error("COMPUTER_CREDENTIAL_INVALID");
  }
  return value;
}

export async function verifyComputerConnection(value: unknown, allowInsecureLoopback: boolean, expectedAudience?: string): Promise<ComputerConnection> {
  try {
    const record = connectionSchema.parse(value);
    const accountOrigin = computerHttpOrigin(record.accountOrigin, allowInsecureLoopback);
    const collabOrigin = computerHttpOrigin(record.collabOrigin, allowInsecureLoopback);
    if (accountOrigin !== record.accountOrigin || collabOrigin !== record.collabOrigin
      || (accountOrigin.startsWith("https:") && !collabOrigin.startsWith("https:"))
      || (accountOrigin.startsWith("http:") && !["localhost", "127.0.0.1"].includes(new URL(collabOrigin).hostname))) {
      throw new Error();
    }
    const audience = computerCredentialAudience(expectedAudience);
    if (record.audience !== audience) throw new Error();
    trustedIssuer(record.issuer, accountOrigin, allowInsecureLoopback);
    readComputerPrivateKey(record.privateKeyPkcs8, record.publicKeySpki);
    const identity = await jwtVerify(record.deviceCredential, createLocalJWKSet({ keys: [record.verificationKey] }), {
      issuer: record.issuer, audience, algorithms: ["ES256"], typ: "JWT",
      requiredClaims: ["iss", "aud", "sub", "iat", "exp", "jti", "account_id", "device_id", "realm_id",
        "hara_region", "device_kind", "credential_version", "device_platform", "device_public_key_spki",
        "device_key_sha256", "token_use"],
    });
    const claims = identity.payload;
    if (identity.protectedHeader.kid !== record.verificationKey.kid || identity.protectedHeader.alg !== "ES256"
      || identity.protectedHeader.typ !== "JWT" || Object.keys(identity.protectedHeader).length !== 3
      || claims.aud !== audience || !uuid.safeParse(claims.jti).success || claims.sub !== claims.account_id
      || typeof claims.account_id !== "string" || !claims.account_id || claims.account_id.length > 160 || /\s/u.test(claims.account_id)
      || claims.hara_region !== record.region
      || claims.device_kind !== "computer" || claims.token_use !== "computer"
      || claims.realm_id !== record.realmId || claims.device_id !== record.deviceId
      || claims.device_platform !== record.platform
      || claims.device_public_key_spki !== record.publicKeySpki
      || claims.device_key_sha256 !== record.publicKeyThumbprint
      || sha256(record.publicKeySpki) !== record.publicKeyThumbprint
      || !Number.isSafeInteger(claims.credential_version) || Number(claims.credential_version) < 1
      || !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)
      || claims.iat! > Math.floor(Date.now() / 1000)
      || claims.exp! - claims.iat! < 60 || claims.exp! - claims.iat! > 3600
      || claims.exp! * 1000 !== record.expiresAt) throw new Error();
    return Object.freeze(record);
  } catch {
    // Never expose a JWT, key, destination, local path or jose exception text.
    throw new Error("COMPUTER_CREDENTIAL_INVALID");
  }
}

function assertOwnerDirectory(folder: string) {
  const info = lstatSync(folder);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700
    || realpathSync.native(folder) !== folder) throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE");
  return info;
}

function assertOwnerFile(filename: string) {
  const info = lstatSync(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.uid !== process.getuid?.()
    || (info.mode & 0o777) !== 0o600 || info.size > 32_768) throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE");
  return info;
}

/** Private state is selected by the local CLI, never by Cloud data. Keep the
 * exact HARA_HOME namespace; no import of existing profile/config/credentials. */
export class ComputerConnectionStore {
  private readonly binding: PrivateStateFileBinding;
  private readonly root: string;
  private readonly rootIdentity: { dev: number; ino: number };
  private readonly directory: string;

  constructor(home = process.env.HARA_HOME ?? join(effectiveHomeDir(), ".hara")) {
    // chmod's synthetic Windows mode is not a protective ACL. Do not put a
    // device private key in a Windows file until its private ACL is verified.
    if (process.platform === "win32" || !isAbsolute(home) || home.length > 4096 || home.includes("\0")) {
      throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE");
    }
    try {
      const requested = resolve(home);
      const root = join(realpathSync.native(dirname(requested)), basename(requested));
      try { mkdirSync(root, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const rootIdentity = assertOwnerDirectory(root);
      this.root = root;
      this.rootIdentity = { dev: rootIdentity.dev, ino: rootIdentity.ino };
      this.directory = join(root, "computer");
      try { mkdirSync(this.directory, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      assertOwnerDirectory(this.directory);
      this.binding = {
        directory: ensurePrivateStateSubdirectory(root, ["computer"]),
        path: join(this.directory, "connection.json"),
      };
      this.assertDirectory();
    } catch { throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE"); }
  }

  private assertDirectory(): void {
    const root = assertOwnerDirectory(this.root);
    if (root.dev !== this.rootIdentity.dev || root.ino !== this.rootIdentity.ino) throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE");
    assertPrivateStateDirectory(this.binding.directory);
  }

  /** Keep CAS bytes private; an expired connection can be replaced only after
   * a new explicit browser approval. Unexpected or malformed data fails closed. */
  snapshot(): { text: string; record: ComputerConnection } | null {
    try {
      this.assertDirectory();
      let before;
      try { before = assertOwnerFile(this.binding.path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
      const saved = readPrivateStateFileSnapshotSync(this.binding.path, 32_768);
      const after = assertOwnerFile(this.binding.path);
      this.assertDirectory();
      if (!saved || before.dev !== after.dev || before.ino !== after.ino || before.dev !== saved.dev || before.ino !== saved.ino
        || before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs) throw new Error();
      return { text: saved.text, record: connectionSchema.parse(JSON.parse(saved.text)) };
    } catch { throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE"); }
  }

  save(connection: ComputerConnection, previous: string | null): void {
    try {
      this.assertDirectory();
      if ((this.snapshot()?.text ?? null) !== previous) throw new Error();
      const text = JSON.stringify(connectionSchema.parse(connection));
      writePrivateStateFileSync(this.binding, text, {
        ...(previous === null ? { expectedMissing: true } : { expectedText: previous }),
        assertCurrent: () => this.assertDirectory(),
      });
      if (this.snapshot()?.text !== text) throw new Error();
    } catch { throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE"); }
  }

  assertCurrent(text: string): void {
    if (this.snapshot()?.text !== text) throw new Error("COMPUTER_CONNECTION_CHANGED");
  }

  acquireRunLease(): () => void {
    const path = join(this.directory, "start.lock");
    const text = JSON.stringify({ pid: process.pid, nonce: randomUUID() });
    try {
      this.assertDirectory();
      writePrivateStateBytesOnceSync({ directory: this.binding.directory, path }, Buffer.from(text), {
        assertCurrent: () => this.assertDirectory(),
      });
      assertOwnerFile(path);
      const own = readPrivateStateFileSnapshotSync(path, 1024);
      if (!own || own.text !== text) throw new Error();
      return () => {
        try {
          this.assertDirectory();
          removePrivateStateFile(path, own, this.binding.directory);
        } catch { /* preserve an uncertain or replaced lock, never remove a successor */ }
      };
    } catch { throw new Error("COMPUTER_ALREADY_RUNNING"); }
  }

  probeHome(): string {
    this.assertDirectory();
    const folder = join(this.directory, "probe-home");
    try { mkdirSync(folder, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    assertOwnerDirectory(folder);
    this.assertDirectory();
    return folder;
  }
}
