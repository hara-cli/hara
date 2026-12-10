import { ComputerConnectionStore, verifyComputerConnection, type ComputerRunLease } from "./connection.js";
import { authorizeComputer } from "./authorize.js";
import { ComputerConnector, probeComputerRuntimes } from "./connector.js";
import { computerCredentialAudience, computerHttpOrigin, computerRegion, type ComputerPlatform } from "./protocol.js";
import { launchBrowserUrl } from "../tools/open-browser.js";
import { readComputerStatus } from "./status.js";
import { formatComputerDoctorHuman, runComputerDoctor } from "./doctor.js";
import { prepareComputerWorkspaceHost } from "./workspace-host.js";
import { parseComputerStartOptions } from "./local-authority.js";

function usage() {
  console.log("hara computer connect [--region CN|GLOBAL] [--account-origin <url>] [--label <name>]");
  console.log("hara computer start [--workspace <absolute-directory>] [--allow-remote-execution [--max-tier controlled|full-protected]]");
  console.log("hara computer status [--json]");
  console.log("hara computer doctor [--workspace <absolute-directory>] [--json]");
  console.log("hara computer disconnect");
  console.log("Connect requires your explicit browser approval. Start optionally selects an isolated local Workspace; remote task execution is not enabled.");
  console.log("The remote-execution switch records a requested local ceiling only, default controlled. It does not enable native tools or grant permission.");
  console.log("Status reports local metadata only. Disconnect removes local enrollment; revoke the device in the web console as well.");
}

const errors: Record<string, string> = {
  COMPUTER_ALREADY_RUNNING: "This computer already has a start lease. Stop the existing process; if it crashed, verify the stale private lease before removing it.",
  COMPUTER_ORIGIN_INVALID: "Use a credential-free HTTPS service origin, or explicitly enabled local loopback development.",
  COMPUTER_PRIVATE_STORE_UNAVAILABLE: "Private computer storage is unavailable. Check the explicit HARA_HOME and owner-only permissions. Windows requires a verified private ACL before enrollment.",
  COMPUTER_ACCOUNT_REQUEST_FAILED: "The Account request could not be confirmed. No write is retried. Start a new connect explicitly if needed.",
  COMPUTER_CREDENTIAL_INVALID: "The computer credential could not be verified. Run hara computer connect again.",
  COMPUTER_AUTH_EXPIRED: "The approval window expired. Run hara computer connect again.",
  COMPUTER_AUTH_STATE_CONFLICT: "The approval is no longer valid. Run hara computer connect again.",
  COMPUTER_CANCELLED: "The computer connection request was cancelled.",
  COMPUTER_WORKSPACE_INVALID: "Select an existing, canonical, locally owned project directory, not a home, system root, link, private state or credential directory.",
  COMPUTER_WORKSPACE_CHANGED: "The selected Workspace identity changed. Stop and explicitly select it again.",
  COMPUTER_WORKSPACE_UNAVAILABLE: "The isolated Workspace could not be prepared. No remote task was started.",
  COMPUTER_WORKSPACE_EXIT_UNCONFIRMED: "The isolated Workspace did not confirm cleanup. Its start lease is preserved.",
  COMPUTER_LEASE_CHANGED: "The computer lease changed. No replacement operation was started.",
  COMPUTER_CONNECTION_CHANGED: "Computer enrollment changed during the operation. Check the current local status.",
  COMPUTER_ARGUMENTS_INVALID: "Invalid computer command arguments. Run hara computer --help.",
};

function platform(): ComputerPlatform {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  if (process.platform === "linux") return "linux";
  throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE");
}

function configuredComputerAudience(env: NodeJS.ProcessEnv = process.env): string {
  return computerCredentialAudience(env.HARA_ACCOUNT_COMPUTER_AUDIENCE?.trim() || undefined, [
    env.HARA_ACCOUNT_AUTH_AUDIENCE?.trim(), env.HARA_ACCOUNT_DEVICE_AUDIENCE?.trim(),
    env.HARA_ACCOUNT_REALM_CONTEXT_AUDIENCE?.trim(),
  ]);
}

export function resolveComputerConnectOptions(args: readonly string[], env: NodeJS.ProcessEnv) {
  let accountOrigin: string | undefined, regionArgument: string | undefined, label = "Hara Computer";
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index], value = args[index + 1];
    if (!option || !value || value.startsWith("--") || seen.has(option)) throw new Error("COMPUTER_ARGUMENTS_INVALID");
    seen.add(option);
    if (option === "--account-origin") accountOrigin = value;
    else if (option === "--region") regionArgument = value;
    else if (option === "--label") label = value;
    else throw new Error("COMPUTER_ARGUMENTS_INVALID");
  }
  const allowInsecureLoopback = env.HARA_ALLOW_INSECURE_LOOPBACK === "1";
  const requestedRegion = regionArgument ?? env.HARA_ACCOUNT_REGION;
  const parsedRegion = requestedRegion === undefined ? undefined : computerRegion.safeParse(requestedRegion.toUpperCase());
  if (parsedRegion && !parsedRegion.success) throw new Error("COMPUTER_ARGUMENTS_INVALID");
  const explicitRegion = parsedRegion?.data;
  const origin = computerHttpOrigin(accountOrigin ?? env.HARA_ACCOUNT_ORIGIN
    ?? (allowInsecureLoopback ? "http://127.0.0.1:7200"
      : explicitRegion === "CN" ? "https://api.nanhara.tech" : "https://api.hara.run"), allowInsecureLoopback);
  // The legacy CN ingress alias remains available to old clients only.
  // Computer authorization pins its issuer to the selected Account origin.
  if (new URL(origin).hostname.replace(/\.$/, "") === "api.hara.nanhara.tech") {
    throw new Error("COMPUTER_ORIGIN_INVALID");
  }
  const fixture = origin.startsWith("http:");
  const region = computerRegion.parse(explicitRegion ?? (fixture || origin === "https://api.nanhara.tech" ? "CN" : "GLOBAL"));
  if ((origin === "https://api.nanhara.tech" && region !== "CN") || (origin === "https://api.hara.run" && region !== "GLOBAL")) {
    throw new Error("COMPUTER_ORIGIN_INVALID");
  }
  const webOrigin = env.HARA_CLOUD_WEB_ORIGIN
    ?? (fixture ? "http://127.0.0.1:5174" : region === "CN" ? "https://app.nanhara.tech" : "https://app.hara.run");
  return { accountOrigin: origin, webOrigin, region, label, allowInsecureLoopback,
    issuer: env.HARA_ACCOUNT_AUTH_ISSUER, audience: configuredComputerAudience(env) };
}

function parseDoctorOptions(args: string[]): { json: boolean; workspace?: string } {
  let json = false;
  let workspace: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") {
      if (json) throw new Error("COMPUTER_ARGUMENTS_INVALID");
      json = true;
    } else if (arg === "--workspace") {
      const value = args[index + 1];
      if (workspace !== undefined || !value || value.startsWith("--")) {
        throw new Error("COMPUTER_ARGUMENTS_INVALID");
      }
      workspace = value;
      index += 1;
    } else {
      throw new Error("COMPUTER_ARGUMENTS_INVALID");
    }
  }
  return { json, ...(workspace !== undefined ? { workspace } : {}) };
}

export async function mainComputerCli(args: string[]): Promise<void> {
  if (!args.length || args.includes("--help") || args.includes("-h")) { usage(); return; }
  const [command, ...rest] = args;
  const statusValid = command === "status" && (rest.length === 0 || (rest.length === 1 && rest[0] === "--json"));
  const disconnectValid = command === "disconnect" && rest.length === 0;
  if (!command || !["connect", "start", "status", "doctor", "disconnect"].includes(command)
    || (command === "status" && !statusValid)
    || (command === "disconnect" && !disconnectValid)) {
    usage(); process.exitCode = 1; return;
  }
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let releaseLease: ComputerRunLease | undefined;
  let workspace: Awaited<ReturnType<typeof prepareComputerWorkspaceHost>> | undefined;
  try {
    if (command === "status") {
      console.log(JSON.stringify(await readComputerStatus({
        store: ComputerConnectionStore.openExisting(), audience: configuredComputerAudience(),
        allowInsecureLoopback: process.env.HARA_ALLOW_INSECURE_LOOPBACK === "1", signal: abort.signal,
      }), null, 2));
      return;
    }
    if (command === "doctor") {
      const opts = parseDoctorOptions(rest);
      const report = await runComputerDoctor({
        store: ComputerConnectionStore.openExisting(),
        audience: configuredComputerAudience(),
        allowInsecureLoopback: process.env.HARA_ALLOW_INSECURE_LOOPBACK === "1",
        signal: abort.signal,
        workspace: opts.workspace,
      });
      console.log(opts.json ? JSON.stringify(report, null, 2) : formatComputerDoctorHuman(report));
      return;
    }
    if (command === "disconnect") {
      const store = ComputerConnectionStore.openExisting();
      const removed = store?.disconnect() ?? false;
      console.log(removed ? "Local computer enrollment removed." : "No local computer enrollment.");
      console.log("Revoke this computer in the web console as well. No remote revocation was requested.");
      return;
    }
    if (command === "connect") {
      const options = { ...resolveComputerConnectOptions(rest, process.env), platform: platform() };
      const store = new ComputerConnectionStore();
      releaseLease = store.acquireRunLease();
      await authorizeComputer({
        ...options, store, signal: abort.signal, assertLease: releaseLease.assertCurrent,
        showCode: display => {
          // Deliberate local UI: the short-lived code is shown once for
          // browser approval, never in the URL or the private state file.
          console.log("Open: " + display.verificationUrl);
          console.log("Computer code: " + display.code);
          console.log("Compare public key fingerprint: " + display.thumbprint);
          console.log("Waiting for approval in your browser (up to 5 minutes).");
        },
        openBrowser: (url, signal) => launchBrowserUrl(url, { signal }),
      });
      console.log("Computer connected. Run hara computer start to go online.");
      return;
    }
    const start = parseComputerStartOptions(rest);
    const store = ComputerConnectionStore.openExisting();
    const saved = store?.snapshot();
    if (!store || !saved) { console.error("No computer connection. Run hara computer connect first."); process.exitCode = 1; return; }
    const selection = start.workspace === undefined ? undefined : store.selectWorkspace(start.workspace);
    const lease = store.acquireRunLease(selection, start.requestedMaxTier);
    releaseLease = lease;
    const audience = configuredComputerAudience();
    const allowInsecureLoopback = process.env.HARA_ALLOW_INSECURE_LOOPBACK === "1";
    await verifyComputerConnection(saved.record, allowInsecureLoopback, audience);
    abort.signal.throwIfAborted();
    store.assertCurrent(saved.text);
    lease.assertCurrent();
    if (selection) {
      const allowRemoteExecution = start.requestedMaxTier !== undefined;
      workspace = await prepareComputerWorkspaceHost(store, selection, lease, {
        allowRemoteExecution,
        maxTier: start.requestedMaxTier,
      });
      abort.signal.throwIfAborted();
      if (allowRemoteExecution && start.requestedMaxTier) {
        console.log("Local Workspace selected with controlled remote execution (max tier: " + start.requestedMaxTier + ").");
        const regs = workspace.registeredRuntimes ?? [];
        const summary = regs.length > 0
          ? regs.map(r => `${r.runtimeId}@${r.version} (sha256:${r.fingerprint.slice(0, 12)})`).join(", ")
          : "pi (built-in only)";
        console.log("Verified local runtimes: " + summary);
      } else {
        console.log("Local Workspace selected. Remote execution remains disabled.");
      }
    }
    const probeHome = store.probeHome();
    const connector = new ComputerConnector({
      connection: saved.record, allowInsecureLoopback,
      computerAudience: audience,
      requestedMaxTier: start.requestedMaxTier,
      turnExecutor: workspace?.turnExecutor,
      workspaceRoot: workspace?.workspaceRoot,
      assertCurrent: () => { store.assertCurrent(saved.text); lease.assertCurrent(); workspace?.assertCurrent(); },
      detectRuntimes: signal => probeComputerRuntimes({ home: probeHome, probeHome, path: process.env.PATH, signal }),
      onState: state => {
        if (state === "online") console.log("Computer online.");
        else if (state === "retrying") console.log("Connection interrupted; retrying with backoff.");
        else if (state === "dispatch_not_admitted") console.log("Remote turn not admitted: local execution is not configured.");
      },
    });
    const result = await connector.run(abort.signal);
    if (result.state === "reconnect_required") {
      console.error(result.reason === "connection_changed"
        ? "Local enrollment or Workspace selection changed. Check computer status and explicitly select again."
        : "Computer authorization is no longer usable; run hara computer connect again.");
      process.exitCode = 1;
    } else if (result.state === "failed") {
      if (result.reason === "exit_unconfirmed") releaseLease = undefined; // an uncertain socket must not admit a successor
      console.error("Computer connection stopped: " + result.reason);
      process.exitCode = 1;
    }
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "COMPUTER_WORKSPACE_EXIT_UNCONFIRMED") releaseLease = undefined;
    console.error(abort.signal.aborted ? errors.COMPUTER_CANCELLED : errors[code] ?? "Computer operation failed safely; check the local configuration or reconnect.");
    if (!abort.signal.aborted) process.exitCode = 1;
  } finally {
    try { await workspace?.close(); }
    catch {
      releaseLease = undefined;
      console.error(errors.COMPUTER_WORKSPACE_EXIT_UNCONFIRMED);
      process.exitCode = 1;
    }
    releaseLease?.();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}
