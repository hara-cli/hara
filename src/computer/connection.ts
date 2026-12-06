import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createLocalJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import {
  assertPrivateStateDirectory, writePrivateStateFileSync, writePrivateStateBytesOnceSync, removePrivateStateFile,
  type PrivateStateFileBinding, type PrivateStateFileSnapshot,
} from "../security/private-state.js";
import { effectiveHomeDir } from "../runtime.js";
import { base64url, computerCredentialAudience, computerHttpOrigin, computerPlatform, computerRegion, hashHex, readComputerPrivateKey, sha256, uuid } from "./protocol.js";
import { assertComputerWorkspaceCurrent, computerWorkspaceSelection, selectComputerWorkspace,
  type ComputerWorkspaceSelection } from "./workspace-binding.js";
import { computerLocalMaxTier, type ComputerLocalMaxTier } from "./local-authority.js";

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
    || !Number.isSafeInteger(info.dev) || !Number.isSafeInteger(info.ino)
    || realpathSync.native(folder) !== folder) throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE");
  return info;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function connectionHome(home: string): string {
  // chmod's synthetic Windows mode is not a protective ACL.
  if (process.platform === "win32" || !isAbsolute(home) || home.length > 4096 || home.includes("\0")) {
    throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE");
  }
  const requested = resolve(home);
  return join(realpathSync.native(dirname(requested)), basename(requested));
}

const leaseSchema = z.object({
  pid: z.number().int().positive().safe(), nonce: uuid,
  workspace: computerWorkspaceSelection.optional(),
  requestedMaxTier: computerLocalMaxTier.optional(),
}).strict().refine(lease => lease.requestedMaxTier === undefined || lease.workspace !== undefined);
export type ComputerRunLease = (() => void) & { assertCurrent(): void };
export type ComputerLeaseStatus = Readonly<{
  lease: "absent" | "present_unverified";
  workspace: "none" | "selected" | "changed";
  requestedMaxTier?: ComputerLocalMaxTier;
}>;

/** Private state is selected by the local CLI, never by Cloud data. Keep the
 * exact HARA_HOME namespace; no import of existing profile/config/credentials. */
export class ComputerConnectionStore {
  private readonly binding: PrivateStateFileBinding;
  private readonly root: string;
  private readonly rootIdentity: { dev: number; ino: number };
  private readonly directory: string;
  private readonly leases = new WeakMap<ComputerRunLease, ComputerWorkspaceSelection | null>();

  constructor(home = process.env.HARA_HOME ?? join(effectiveHomeDir(), ".hara"), create = true) {
    try {
      const root = connectionHome(home);
      if (create) try { mkdirSync(root, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const rootIdentity = assertOwnerDirectory(root);
      this.root = root;
      this.rootIdentity = { dev: rootIdentity.dev, ino: rootIdentity.ino };
      this.directory = join(root, "computer");
      if (create) try { mkdirSync(this.directory, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const directory = assertOwnerDirectory(this.directory);
      this.binding = {
        directory: { path: this.directory, dev: directory.dev, ino: directory.ino },
        path: join(this.directory, "connection.json"),
      };
      this.assertDirectory();
    } catch { throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE"); }
  }

  /** Status/disconnect must not create or tighten a namespace merely to
   * discover whether it exists. Malformed or inaccessible is not absent. */
  static openExisting(home = process.env.HARA_HOME ?? join(effectiveHomeDir(), ".hara")): ComputerConnectionStore | null {
    try {
      const root = connectionHome(home);
      try { assertOwnerDirectory(root); assertOwnerDirectory(join(root, "computer")); }
      catch (error) { if (missing(error)) return null; throw error; }
      return new ComputerConnectionStore(root, false);
    } catch (error) {
      if (missing(error)) return null;
      throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE");
    }
  }

  private assertDirectory(): void {
    const root = assertOwnerDirectory(this.root);
    if (root.dev !== this.rootIdentity.dev || root.ino !== this.rootIdentity.ino) throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE");
    assertOwnerDirectory(this.directory);
    assertPrivateStateDirectory(this.binding.directory);
  }

  // Strictly observational, including when permissions drift. Unlike the
  // migrating private-state reader this never repairs a file's mode.
  private readOwnedFile(path: string, limit: number): PrivateStateFileSnapshot<bigint> | null {
    this.assertDirectory();
    let before;
    try { before = lstatSync(path, { bigint: true }); }
    catch (error) { if (missing(error)) { this.assertDirectory(); return null; } throw error; }
    const valid = (info: typeof before) => info.isFile() && !info.isSymbolicLink()
      && info.uid === BigInt(process.getuid!()) && info.nlink === 1n
      && (info.mode & 0o777n) === 0o600n && info.size <= BigInt(limit);
    const same = (info: typeof before) => valid(info) && info.dev === before.dev && info.ino === before.ino
      && info.size === before.size && info.mtimeNs === before.mtimeNs && info.ctimeNs === before.ctimeNs;
    if (!valid(before)) throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!same(fstatSync(fd, { bigint: true }))) throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE");
      const bytes = Buffer.alloc(limit + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (count === 0) break;
        offset += count;
      }
      if (BigInt(offset) !== before.size || !same(fstatSync(fd, { bigint: true }))
        || !same(lstatSync(path, { bigint: true }))) throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE");
      this.assertDirectory();
      return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset)),
        dev: before.dev, ino: before.ino, mode: 0o600, nlink: 1, size: offset,
        mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs, mtimeNs: before.mtimeNs, ctimeNs: before.ctimeNs };
    } finally { closeSync(fd); }
  }

  /** Keep CAS bytes private; an expired connection can be replaced only after
   * a new explicit browser approval. Unexpected or malformed data fails closed. */
  snapshot(): { text: string; record: ComputerConnection } | null {
    try {
      const saved = this.readOwnedFile(this.binding.path, 32_768);
      if (!saved) return null;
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

  selectWorkspace(path: string): ComputerWorkspaceSelection {
    this.assertDirectory();
    return selectComputerWorkspace(path, this.root);
  }

  assertWorkspaceCurrent(selection: ComputerWorkspaceSelection): void {
    this.assertDirectory();
    assertComputerWorkspaceCurrent(selection, this.root);
  }

  leaseStatus(): ComputerLeaseStatus {
    try {
      const existing = this.readOwnedFile(join(this.directory, "start.lock"), 8192);
      if (!existing) return { lease: "absent", workspace: "none" };
      const lease = leaseSchema.parse(JSON.parse(existing.text));
      let workspace: ComputerLeaseStatus["workspace"] = "none";
      if (lease.workspace) {
        try { this.assertWorkspaceCurrent(lease.workspace); workspace = "selected"; }
        catch { workspace = "changed"; }
      }
      // A private lease also survives a crash or uncertain exit. Its
      // presence is never evidence that the computer is online.
      return { lease: "present_unverified", workspace,
        ...(lease.requestedMaxTier === undefined ? {} : { requestedMaxTier: lease.requestedMaxTier }) };
    } catch { throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE"); }
  }

  acquireRunLease(workspace?: ComputerWorkspaceSelection, requestedMaxTier?: ComputerLocalMaxTier): ComputerRunLease {
    const path = join(this.directory, "start.lock");
    const parsed = leaseSchema.safeParse({ pid: process.pid, nonce: randomUUID(),
      ...(workspace ? { workspace } : {}), ...(requestedMaxTier === undefined ? {} : { requestedMaxTier }) });
    if (!parsed.success) throw new Error("COMPUTER_ARGUMENTS_INVALID");
    const text = JSON.stringify(parsed.data);
    if (workspace) this.assertWorkspaceCurrent(workspace);
    try {
      this.assertDirectory();
      writePrivateStateBytesOnceSync({ directory: this.binding.directory, path }, Buffer.from(text), {
        assertCurrent: () => this.assertDirectory(),
      });
      const own = this.readOwnedFile(path, 8192);
      if (!own || own.text !== text) throw new Error();
      const assertCurrent = () => {
        const current = this.readOwnedFile(path, 8192);
        if (!current || current.text !== own.text || current.dev !== own.dev || current.ino !== own.ino
          || current.ctimeNs !== own.ctimeNs || current.mtimeNs !== own.mtimeNs) {
          throw new Error("COMPUTER_LEASE_CHANGED");
        }
        if (workspace) this.assertWorkspaceCurrent(workspace);
      };
      const release = () => {
        this.leases.delete(lease);
        try {
          this.assertDirectory();
          removePrivateStateFile(path, own, this.binding.directory);
        } catch { /* preserve an uncertain or replaced lock, never remove a successor */ }
      };
      const lease = Object.assign(release, { assertCurrent });
      this.leases.set(lease, workspace ?? null);
      return lease;
    } catch { throw new Error("COMPUTER_ALREADY_RUNNING"); }
  }

  /** Delete only the exact local Computer credential/config file. No network
   * revocation, legacy imports, profile cleanup, or removal of other state. */
  disconnect(): boolean {
    const lease = this.acquireRunLease();
    let removalStarted = false, removalConfirmed = false;
    try {
      const existing = this.readOwnedFile(this.binding.path, 32_768);
      if (!existing) return false;
      lease.assertCurrent();
      removalStarted = true;
      removePrivateStateFile(this.binding.path, existing, this.binding.directory);
      if (this.readOwnedFile(this.binding.path, 32_768)) throw new Error();
      removalConfirmed = true;
      return true;
    } catch { throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE"); }
    finally { if (!removalStarted || removalConfirmed) lease(); }
  }

  /** A private, per-start Host namespace, never the selected project or its
   * HOME. Retire only after the isolated Host has confirmed close. */
  openWorkspaceState(selection: ComputerWorkspaceSelection, lease: ComputerRunLease): {
    root: string; assertCurrent(): void; retire(): void;
  } {
    if (this.leases.get(lease) !== selection) throw new Error("COMPUTER_WORKSPACE_INVALID");
    this.assertWorkspaceCurrent(selection);
    lease.assertCurrent();
    const root = mkdtempSync(join(this.directory, "workspace-session-"));
    const identity = assertOwnerDirectory(root);
    const assertIdentity = () => {
      this.assertDirectory();
      const current = assertOwnerDirectory(root);
      if (current.dev !== identity.dev || current.ino !== identity.ino) throw new Error("COMPUTER_WORKSPACE_CHANGED");
    };
    return {
      root,
      assertCurrent: () => { assertIdentity(); lease.assertCurrent(); this.assertWorkspaceCurrent(selection); },
      retire: () => { assertIdentity(); rmSync(root, { recursive: true }); },
    };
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
