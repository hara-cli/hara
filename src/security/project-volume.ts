import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname } from "node:path";

const SYSTEM_DATA = "/System/Volumes/Data";
const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const volumeId = new RegExp("^apfs:" + uuid + "$");
let dataVolume: { dev: bigint; ino: bigint; id: string } | undefined;
let retry: { dev: bigint; ino: bigint; after: number } | undefined;

export function isProjectVolumeId(value: unknown): value is string {
  return typeof value === "string" && value.length === 41 && volumeId.test(value);
}

function observeApfsVolume(mount: string, dev: bigint, ino: bigint): string | undefined {
  const plist = execFileSync("/usr/sbin/diskutil", ["info", "-plist", mount], {
    encoding: "utf8", timeout: 1500, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
    stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/usr/bin:/usr/sbin:/bin:/sbin", LC_ALL: "C" },
  });
  const after = lstatSync(mount, { bigint: true });
  if (!after.isDirectory() || after.isSymbolicLink() || after.dev !== dev || after.ino !== ino
    || realpathSync.native(mount) !== mount) return undefined;
  const paths = [...plist.matchAll(/<key>MountPoint<\/key>\s*<string>([^<]*)<\/string>/g)];
  const types = [...plist.matchAll(/<key>FilesystemType<\/key>\s*<string>([^<]*)<\/string>/g)];
  const xmlPath = mount.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  if (paths.length !== 1 || paths[0]![1] !== xmlPath || types.length !== 1 || types[0]![1] !== "apfs") return undefined;
  const match = new RegExp("<key>VolumeUUID</key>\\s*<string>(" + uuid + ")</string>", "gi");
  const ids = [...plist.matchAll(match)];
  return ids.length === 1 ? "apfs:" + ids[0]![1]!.toLowerCase() : undefined;
}

export function startupProjectVolumeId(): string | undefined {
  if (process.platform !== "darwin") return undefined;
  try { return projectVolumeId(lstatSync(SYSTEM_DATA, { bigint: true }).dev); }
  catch { return undefined; }
}

/** A registered mounted folder must prove the actual local APFS mount afresh. Do not
 * memoize removable-volume observations: the next mount can reuse the same device id. */
export function mountedProjectVolumeId(mount: string, dev: bigint): string | undefined {
  if (process.platform !== "darwin" || dirname(mount) !== "/Volumes" || mount !== "/Volumes/" + basename(mount)) return undefined;
  try {
    const before = lstatSync(mount, { bigint: true });
    if (!before.isDirectory() || before.isSymbolicLink() || before.dev !== dev || realpathSync.native(mount) !== mount
      || lstatSync(dirname(mount), { bigint: true }).dev === dev) return undefined;
    return observeApfsVolume(mount, dev, before.ino);
  } catch { return undefined; }
}

/** The startup Data volume stays mounted for this boot. Do not cache identities of removable
 * volumes by st_dev: another mount could reuse that device number while the Host is running. */
export function projectVolumeId(dev: bigint): string | undefined {
  if (process.platform !== "darwin") return undefined;
  try {
    const before = lstatSync(SYSTEM_DATA, { bigint: true });
    if (!before.isDirectory() || before.isSymbolicLink() || dev !== before.dev) return undefined;
    if (dataVolume?.dev === dev && dataVolume.ino === before.ino) return dataVolume.id;
    if (retry?.dev === dev && retry.ino === before.ino && performance.now() < retry.after) return undefined;
    dataVolume = undefined;
    try {
      const id = observeApfsVolume(SYSTEM_DATA, dev, before.ino);
      if (id) dataVolume = { dev, ino: before.ino, id };
      return id;
    } finally {
      // A temporary failure blocks this observation and briefly coalesces repeated probes.
      retry = dataVolume ? undefined : { dev, ino: before.ino, after: performance.now() + 1000 };
    }
  } catch { return undefined; }
}
