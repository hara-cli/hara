import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import { release, version as osVersion } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { lexicalSensitiveFileReason } from "../security/sensitive-files.js";
import { DARWIN_O_NOFOLLOW_ANY } from "../fs-read.js";

export type ControlledReadRuntime = "claude" | "gemini";
type LoginSource = "host" | "isolated";
type LoginMethod = "securityd" | "oauth-file";
interface ReviewedResource { path: string; sha256: string; executable?: "map" | "exec" }

/** Private Host composition must supply the exact bundle it reviewed. No renderer or model input. */
export interface ReviewedControlledReadProfile {
  runtimeId: ControlledReadRuntime;
  arch: string;
  osRelease: string;
  osVersion: string;
  command: string;
  version: string;
  fingerprint: string;
  loginSource: LoginSource;
  loginMethod: LoginMethod;
  /** The same native build keeps this exact OAuth file out of project instructions and tools. */
  oauthFileIsolationVerified?: true;
  resources: readonly ReviewedResource[];
  /** Digest of the reviewed ordered [path, SHA-256, mapping-or-exec mode] rows. */
  resourceManifestSha256: string;
  /** Both the plan flag and the Host-only settings override were verified for this Gemini build. */
  geminiPrivatePlanSettings?: true;
}

interface LaunchIdentity {
  command: string;
  realPath: string;
  version: string;
  fingerprint: string;
  loginSource: LoginSource;
  env: NodeJS.ProcessEnv;
}

export class ControlledReadScopeUnavailable extends Error {
  constructor() { super("Controlled runtime read scope could not be verified"); }
}
function refuse(): never { throw new ControlledReadScopeUnavailable(); }
const contains = (root: string, child: string) => {
  const tail = relative(root, child);
  return !isAbsolute(tail) && tail !== ".." && !tail.startsWith(".." + sep);
};
const sha = /^[a-f0-9]{64}$/u;
const stanza = (operation: string, paths: Iterable<string>, filter = "literal") =>
  "(" + operation + [...paths].map(path => " (" + filter + " " + JSON.stringify(path) + ")").join("") + ")";
const safeAbsolute = (path: string) => isAbsolute(path) && path === resolve(path) && !/[\x00-\x1f\x7f]/u.test(path);
const fileStamp = (info: BigIntStats) => [info.dev, info.ino, info.mode, info.uid, info.gid, info.nlink, info.size, info.mtimeNs, info.ctimeNs].join(":");
const manifestDigest = (resources: readonly ReviewedResource[]) => createHash("sha256").update(
  JSON.stringify(resources.map(row => [row.path, row.sha256, row.executable ?? null]))).digest("hex");

function directory(path: string): string {
  const info = lstatSync(path, { bigint: true });
  if (!info.isDirectory() || !safeAbsolute(path) || realpathSync.native(path) !== path) return refuse();
  return [info.dev, info.ino, info.uid, info.mode].join(":");
}

function regular(path: string, loginFile = false): BigIntStats {
  if (!safeAbsolute(path)) return refuse();
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.mode & (loginFile ? 0o077n : 0o022n)
    || process.getuid && info.uid !== 0n && info.uid !== BigInt(process.getuid())
    || realpathSync.native(path) !== path) return refuse();
  return info;
}

function verifyResource(path: string, expected: string, before: BigIntStats): void {
  if (!sha.test(expected) || before.size === 0n || before.size > 512n * 1024n * 1024n) return refuse();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | DARWIN_O_NOFOLLOW_ANY);
  try {
    const opened = fstatSync(fd, { bigint: true }), hash = createHash("sha256"), bytes = Buffer.alloc(128 * 1024);
    if (fileStamp(opened) !== fileStamp(before)) return refuse();
    let total = 0;
    while (total < Number(before.size)) {
      const count = readSync(fd, bytes, 0, Math.min(bytes.length, Number(before.size) - total), null);
      if (count === 0) return refuse();
      hash.update(bytes.subarray(0, count));
      total += count;
    }
    if (hash.digest("hex") !== expected || fileStamp(fstatSync(fd, { bigint: true })) !== fileStamp(before)
      || fileStamp(regular(path)) !== fileStamp(before)) return refuse();
  } finally { closeSync(fd); }
}

const alternateAuth = /^(?:ANTHROPIC_(?:API_KEY|AUTH_TOKEN|BASE_URL)|CLAUDE_CODE_(?:OAUTH_TOKEN(?:_FILE_DESCRIPTOR)?|USE_(?:BEDROCK|VERTEX|FOUNDRY))|GEMINI_API_KEY|GOOGLE_(?:API_KEY|APPLICATION_CREDENTIALS|GENAI_USE_VERTEXAI|GENAI_USE_GCA))$/iu;
const environmentKeys = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "LANG", "LC_ALL", "LC_CTYPE", "PATH",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "DISABLE_AUTOUPDATER", "HARA_UPDATE_CHECK", "HARA_WORKSPACE_MCP_TOKEN", "HARA_SUBPROCESS_ENV_ALLOW",
  "GEMINI_CLI_TRUSTED_FOLDERS_PATH", "GEMINI_CLI_TRUST_WORKSPACE", "GEMINI_CLI_SYSTEM_SETTINGS_PATH"];

export class ControlledReadScope {
  readonly digest: string;
  private readonly files = new Map<string, string>();
  private readonly directories = new Map<string, string>();
  private readonly executable: readonly string[];
  private readonly mapped: readonly string[];
  private readonly credentialFile?: string;
  private readonly credentialStamp?: string;

  constructor(readonly runtimeId: ControlledReadRuntime, readonly command: string, readonly workRoot: string,
    private readonly home: string, private readonly runtimeHome: string, private readonly loginMethod: LoginMethod,
    resources: readonly ReviewedResource[], blockedRoots: readonly string[], fingerprint: string) {
    const all = [{ path: command, sha256: fingerprint, executable: "exec" as const }, ...resources];
    this.executable = Object.freeze(all.filter(resource => resource.executable === "exec").map(resource => resource.path));
    this.mapped = Object.freeze(all.filter(resource => resource.executable === "exec" || resource.executable === "map").map(resource => resource.path));
    for (const resource of all) {
      const path = resource.path;
      if (this.files.has(path) || blockedRoots.some(root => contains(root, path)) || contains(runtimeHome, path)
        || lexicalSensitiveFileReason(path) || /^(?:agents|claude(?:\.local)?|gemini)\.md$/iu.test(path.slice(path.lastIndexOf(sep) + 1))
        || resource.executable !== undefined && resource.executable !== "exec" && resource.executable !== "map") refuse();
      const info = regular(path);
      if (resource.executable === "exec") accessSync(path, constants.X_OK);
      verifyResource(path, resource.sha256, info);
      this.files.set(path, fileStamp(info));
    }
    if (loginMethod === "oauth-file") {
      const path = join(runtimeHome, runtimeId === "claude" ? ".credentials.json" : "oauth_creds.json");
      const info = regular(path, true);
      if ((process.getuid && info.uid !== BigInt(process.getuid())) || contains(workRoot, path)) refuse();
      this.credentialFile = path;
      this.credentialStamp = fileStamp(info);
    }
    for (const path of [workRoot, home, runtimeHome, ...[...this.files.keys(), ...(this.credentialFile ? [this.credentialFile] : [])].map(dirname)]) {
      for (let next = path; !this.directories.has(next); next = dirname(next)) this.directories.set(next, directory(next));
    }
    this.digest = createHash("sha256").update(JSON.stringify([runtimeId, command, workRoot, home, runtimeHome, loginMethod,
      this.credentialStamp, [...this.files], [...this.directories], this.executable, this.mapped, all.map(row => row.sha256)])).digest("hex");
    Object.freeze(this);
  }

  assertCurrent(): void {
    try {
      for (const [path, stamp] of this.directories) if (directory(path) !== stamp) return refuse();
      for (const [path, stamp] of this.files) if (fileStamp(regular(path)) !== stamp) return refuse();
      if (this.credentialFile && fileStamp(regular(this.credentialFile, true)) !== this.credentialStamp) return refuse();
    } catch { return refuse(); }
  }

  wrapEnvironment(env: NodeJS.ProcessEnv, tempRoot: string, authProbe: boolean): NodeJS.ProcessEnv {
    if (env.HOME !== this.home || (env.USERPROFILE ?? this.home) !== this.home
      || (this.runtimeId === "claude" && (env.CLAUDE_CONFIG_DIR ?? join(this.home, ".claude")) !== this.runtimeHome)
      || Object.entries(env).some(([name, value]) => Boolean(value) && alternateAuth.test(name))) return refuse();
    const projected = Object.fromEntries(environmentKeys.flatMap(name => env[name] === undefined ? [] : [[name, env[name]]]));
    for (const name of ["GEMINI_CLI_TRUSTED_FOLDERS_PATH", "GEMINI_CLI_SYSTEM_SETTINGS_PATH"]) {
      const path = projected[name];
      if (path !== undefined && (!safeAbsolute(path) || dirname(path) !== tempRoot)) return refuse();
    }
    if (authProbe) {
      for (const name of Object.keys(projected)) if (/proxy$|^HARA_(?:WORKSPACE_MCP_TOKEN|SUBPROCESS_ENV_ALLOW)$/iu.test(name)) delete projected[name];
    }
    return projected;
  }

  seatbeltProfile(tempRoot: string, authProbe: boolean): string {
    // libignition opens "/" as an openat directory. The literal does not authorize any children.
    const data = ["/", ...this.files.keys(), "/dev/null", ...(this.credentialFile ? [this.credentialFile] : [])];
    return ["(version 1)", "(deny default)", "(allow process-fork)", stanza("allow process-exec", this.executable),
      stanza("allow file-map-executable", this.mapped), stanza("allow file-read-data", data),
      stanza("allow file-read-metadata", new Set([...data, ...this.directories.keys(), "/dev"])),
      stanza("allow file-read-metadata", [tempRoot], "subpath"),
      ...(!authProbe ? [stanza("allow file-read-data file-write*", [tempRoot], "subpath"), "(allow network-outbound)"] : []),
      ...(this.runtimeId === "gemini" ? [stanza("deny file-write*", [join(tempRoot, "gemini-settings.json")])] : []),
      '(allow file-write-data (literal "/dev/null"))', "(deny file-link)", "(allow sysctl-read)",
      "(allow process-info* (target self))", "(allow signal (target self))",
      ...(this.loginMethod === "securityd" ? [stanza("allow mach-lookup",
        ["com.apple.securityd", "com.apple.secd", "com.apple.securityd.xpc"], "global-name")] : []),
    ].join("\n");
  }
}

export function prepareControlledReadScope(input: {
  runtimeId: ControlledReadRuntime; profiles: readonly ReviewedControlledReadProfile[]; resolved: LaunchIdentity;
  accountHome: string; runtimeHome: string; workRoot: string; protectedStateRoots: readonly string[];
}): ControlledReadScope {
  try {
    const { runtimeId, resolved, workRoot } = input;
    const rows = input.profiles.filter(row => row.runtimeId === runtimeId && row.arch === process.arch
      && row.osRelease === release() && row.osVersion === osVersion() && row.command === resolved.realPath && row.version === resolved.version
      && row.fingerprint === resolved.fingerprint && row.loginSource === resolved.loginSource);
    const row = rows[0];
    if (process.platform !== "darwin" || rows.length !== 1 || !row || resolved.command !== resolved.realPath || !resolved.env.HOME
      || row.resources.length > 511 || row.resourceManifestSha256 !== manifestDigest(row.resources)
      || !["securityd", "oauth-file"].includes(row.loginMethod)
      || (row.loginMethod === "securityd" && (runtimeId !== "claude" || row.loginSource !== "host"))
      || (row.loginMethod === "oauth-file" && row.oauthFileIsolationVerified !== true)
      || (runtimeId === "gemini" && row.geminiPrivatePlanSettings !== true)
      || Object.entries(resolved.env).some(([name, value]) => Boolean(value) && alternateAuth.test(name))) return refuse();
    const home = realpathSync.native(resolved.env.HOME), runtimeHome = input.runtimeHome;
    const expectedHome = runtimeId === "claude" ? resolved.env.CLAUDE_CONFIG_DIR ?? join(home, ".claude") : join(home, ".gemini");
    if (home !== resolved.env.HOME || runtimeHome !== expectedHome || !contains(home, runtimeHome) || runtimeHome === home
      || contains(runtimeHome, workRoot) || contains(workRoot, runtimeHome)) return refuse();
    const blockedRoots = [workRoot, join(input.accountHome, "Library/Keychains"), join(home, "Library/Keychains"),
      join(input.accountHome, ".hara"), ...input.protectedStateRoots].map(root => resolve(root));
    return new ControlledReadScope(runtimeId, resolved.realPath, workRoot, home, runtimeHome, row.loginMethod, row.resources, blockedRoots, row.fingerprint);
  } catch { return refuse(); }
}
