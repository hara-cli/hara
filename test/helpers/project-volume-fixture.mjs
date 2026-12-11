import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

export const fixtureVolume = "apfs:ab2717b1-4174-4f83-857b-bec74b293a05";

/** All real file operations use the test's private directories. Stub only the OS volume lookup. */
export function simulateStartupVolume(t, directory, probe) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const stat = fs.lstatSync;
  const realpathNative = fs.realpathSync.native;
  const implementation = childProcess.execFileSync;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  const devices = new Map();
  const statMock = t.mock.method(fs, "lstatSync", (name, options) => {
    const observed = stat(name === "/System/Volumes/Data" ? directory : name, options);
    if (options?.bigint && devices.has(name)) observed.dev = devices.get(name);
    return observed;
  });
  const realpathMock = t.mock.method(fs.realpathSync, "native", (name, options) =>
    name === "/System/Volumes/Data" ? "/System/Volumes/Data" : realpathNative(name, options));
  const diskutilMock = t.mock.method(childProcess, "execFileSync", (command, args, options) => {
    if (command !== "/usr/sbin/diskutil") return implementation(command, args, options);
    probe?.();
    return `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
      <key>MountPoint</key><string>/System/Volumes/Data</string>
      <key>FilesystemType</key><string>apfs</string>
      <key>VolumeUUID</key><string>${fixtureVolume.slice(5).toUpperCase()}</string>
      </dict></plist>`;
  });
  syncBuiltinESMExports();
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    statMock.mock.restore();
    realpathMock.mock.restore();
    diskutilMock.mock.restore();
    syncBuiltinESMExports();
  });
  return devices;
}
