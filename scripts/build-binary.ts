import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
// Pi is the only preinstalled Agent runtime. Optional CLIs are approved/downloaded/verified at runtime.
// bun scripts/build-binary.ts [outfile] [bun-target] [entrypoint] [pi-only|desktop-sidecar]
const outfile = process.argv[2] || "dist/bin/hara";
const requested = process.argv[3] || (process.arch === "x64" ? `bun-${process.platform === "win32" ? "windows" : process.platform}-x64-baseline` : undefined);
const target = requested && /^bun-(?:darwin|linux|windows)-x64$/.test(requested) ? `${requested}-baseline` : requested;
const entrypoint = process.argv[4] || "dist/cli.js";
const mode = process.argv[5] || "pi-only";
if (!["pi-only", "desktop-sidecar"].includes(mode)) throw new Error("Only Pi-only standalone/sidecar packaging is supported");
const version = JSON.parse(await Bun.file("package.json").text()).version as string;
const thirdPartyNotices = await Bun.file("THIRD_PARTY_NOTICES.md").text();
const pi = JSON.parse(await Bun.file("node_modules/@earendil-works/pi-coding-agent/package.json").text());
if (pi.name !== "@earendil-works/pi-coding-agent" || pi.version !== "1.5.0") throw new Error("Bundled Pi SDK must be exactly 1.5.0");
// Include only an explicitly prebuilt worker that matches the Host protocol and package digest.
let windowsVaultSha: string | undefined;
let workspaceSearchWorker: { data: string; sha256: string } | undefined;
const darwinArch = target === "bun-darwin-arm64" ? "arm64" : target === "bun-darwin-x64-baseline" ? "x86_64"
  : !target && process.platform === "darwin" && process.arch === "arm64" ? "arm64" : undefined;
if (process.platform === "darwin" && darwinArch) {
  const temp = fs.mkdtempSync(path.join(tmpdir(), "hara-build-search-"));
  const binary = path.join(temp, "scanner");
  const env = { PATH: "/usr/bin:/bin", ...(process.env.DEVELOPER_DIR ? { DEVELOPER_DIR: process.env.DEVELOPER_DIR } : {}) };
  try {
    execFileSync("/usr/bin/clang", ["-arch", darwinArch, "-mmacosx-version-min=13.3", "-Wall", "-Wextra", "-Werror", "-O2",
      "native/workspace-search/main.c", "-o", binary], { env });
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", binary], { env });
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", binary], { env });
    const data = fs.readFileSync(binary);
    // Embed the signed helper bytes so there is no side-by-side executable search or mutable path.
    workspaceSearchWorker = { data: data.toString("base64"), sha256: createHash("sha256").update(data).digest("hex") };
    console.log(`Workspace search scanner SHA-256: ${workspaceSearchWorker.sha256}`);
  } finally {
    if (fs.existsSync(binary)) fs.unlinkSync(binary);
    fs.rmdirSync(temp);
  }
}
const windowsTarget = target?.startsWith("bun-windows-") || (!target && process.platform === "win32");
const vaultRoot = "dist/native/win32-x64";
if (windowsTarget && fs.existsSync(`${vaultRoot}/manifest.json`)) {
  if (target && !/^bun-windows-x64(?:-baseline)?$/.test(target) || !target && process.arch !== "x64") throw new Error("Windows credential worker requires an x64 target");
  const manifest = JSON.parse(fs.readFileSync(`${vaultRoot}/manifest.json`, "utf8"));
  const binary = fs.readFileSync(`${vaultRoot}/hara-credential-worker.exe`);
  const digest = createHash("sha256").update(binary).digest("hex");
  if (manifest.protocolVersion !== 2 || manifest.target !== "x86_64-pc-windows-msvc" || manifest.sha256 !== digest) throw new Error("Invalid Windows credential worker bundle");
  windowsVaultSha = digest;
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  fs.copyFileSync(`${vaultRoot}/hara-credential-worker.exe`, path.join(path.dirname(outfile), "hara-credential-worker.exe"));
}
const result = await Bun.build({
  entrypoints: [entrypoint],
  // @ts-expect-error Bun's native compile API is ahead of the bundled TypeScript declarations.
  compile: { outfile, ...(target ? { target } : {}), autoloadBunfig: false, autoloadDotenv: false,
    autoloadPackageJson: false, autoloadTsconfig: false },
  define: { "__HARA_WINDOWS_DESKTOP_SIDECAR__": JSON.stringify(windowsTarget && mode === "desktop-sidecar"),
    "__HARA_WINDOWS_VAULT_SHA256__": windowsVaultSha ? JSON.stringify(windowsVaultSha) : "undefined",
    "__HARA_WORKSPACE_SEARCH_WORKER__": workspaceSearchWorker ? JSON.stringify(workspaceSearchWorker) : "undefined",
    "process.env.HARA_BUILD_VERSION": JSON.stringify(version),
    "__HARA_BUNDLED_PI_SDK_VERSION__": JSON.stringify(pi.version),
    "__HARA_BUNDLED_THIRD_PARTY_NOTICES__": JSON.stringify(thirdPartyNotices) },
  plugins: [{ name: "stub-react-devtools", setup(build) {
    build.onResolve({ filter: /^react-devtools-core$/ }, args => ({ path: args.path, namespace: "stub-devtools" }));
    build.onLoad({ filter: /.*/, namespace: "stub-devtools" }, () => ({ contents: "export default {}; export const connectToDevTools = () => {};", loader: "js" }));
  } }],
});
if (!result.success) { for (const log of result.logs) console.error(log); process.exit(1); }
console.log(`✓ built ${outfile}${target ? ` (${target})` : ""} [pi-only]`);
