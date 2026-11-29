import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";

const SYSTEM_DATA = "/System/Volumes/Data";
const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const volumeId = new RegExp("^apfs:" + uuid + "$");
let dataVolume: { dev: bigint; ino: bigint; id: string } | undefined;
let retry: { dev: bigint; ino: bigint; after: number } | undefined;

export function isProjectVolumeId(value: unknown): value is string {
  return typeof value === "string" && value.length === 41 && volumeId.test(value);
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
      const plist = execFileSync("/usr/sbin/diskutil", ["info", "-plist", SYSTEM_DATA], {
        encoding: "utf8", timeout: 1500, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
        stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/usr/bin:/usr/sbin:/bin:/sbin", LC_ALL: "C" },
      });
      const after = lstatSync(SYSTEM_DATA, { bigint: true });
      if (!after.isDirectory() || after.dev !== dev || after.ino !== before.ino
        || !/<key>MountPoint<\/key>\s*<string>\/System\/Volumes\/Data<\/string>/.test(plist)
        || !/<key>FilesystemType<\/key>\s*<string>apfs<\/string>/.test(plist)) return undefined;
      const match = new RegExp("<key>VolumeUUID</key>\\s*<string>(" + uuid + ")</string>", "gi");
      const found = [...plist.matchAll(match)];
      if (found.length !== 1) return undefined;
      dataVolume = { dev, ino: before.ino, id: "apfs:" + found[0]![1]!.toLowerCase() };
      return dataVolume.id;
    } finally {
      // A temporary failure blocks this observation and briefly coalesces repeated probes.
      retry = dataVolume ? undefined : { dev, ino: before.ino, after: performance.now() + 1000 };
    }
  } catch { return undefined; }
}
