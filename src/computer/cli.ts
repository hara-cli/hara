import { ComputerConnectionStore } from "./connection.js";
import { authorizeComputer } from "./authorize.js";
import { ComputerConnector, probeComputerRuntimes } from "./connector.js";
import { computerCredentialAudience, computerHttpOrigin, computerRegion, type ComputerPlatform } from "./protocol.js";
import { launchBrowserUrl } from "../tools/open-browser.js";

function usage() {
  console.log("hara computer connect [--account-origin <url>] [--label <name>]");
  console.log("hara computer start");
  console.log("Connect requires your explicit browser approval. Start establishes the C0 device connection; local task execution is not yet enabled.");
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
};

function platform(): ComputerPlatform {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  if (process.platform === "linux") return "linux";
  throw new Error("COMPUTER_PRIVATE_STORE_UNAVAILABLE");
}

function configuredComputerAudience(): string {
  return computerCredentialAudience(process.env.HARA_ACCOUNT_COMPUTER_AUDIENCE?.trim() || undefined, [
    process.env.HARA_ACCOUNT_AUTH_AUDIENCE?.trim(), process.env.HARA_ACCOUNT_DEVICE_AUDIENCE?.trim(),
    process.env.HARA_ACCOUNT_REALM_CONTEXT_AUDIENCE?.trim(),
  ]);
}

function connectOptions(args: string[]) {
  let accountOrigin: string | undefined, label = "Hara Computer";
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index], value = args[index + 1];
    if (!option || !value || value.startsWith("--") || seen.has(option)) throw new Error("COMPUTER_ARGUMENTS_INVALID");
    seen.add(option);
    if (option === "--account-origin") accountOrigin = value;
    else if (option === "--label") label = value;
    else throw new Error("COMPUTER_ARGUMENTS_INVALID");
  }
  const allowInsecureLoopback = process.env.HARA_ALLOW_INSECURE_LOOPBACK === "1";
  const explicitRegion = process.env.HARA_ACCOUNT_REGION;
  const origin = computerHttpOrigin(accountOrigin ?? process.env.HARA_ACCOUNT_ORIGIN
    ?? (allowInsecureLoopback ? "http://127.0.0.1:7200"
      : explicitRegion === "CN" ? "https://api.nanhara.tech" : "https://api.hara.run"), allowInsecureLoopback);
  const fixture = origin.startsWith("http:");
  const region = computerRegion.parse(explicitRegion ?? (fixture || origin === "https://api.nanhara.tech" ? "CN" : "GLOBAL"));
  if ((origin === "https://api.nanhara.tech" && region !== "CN") || (origin === "https://api.hara.run" && region !== "GLOBAL")) {
    throw new Error("COMPUTER_ORIGIN_INVALID");
  }
  const webOrigin = process.env.HARA_CLOUD_WEB_ORIGIN
    ?? (fixture ? "http://127.0.0.1:5174" : region === "CN" ? "https://nanhara.tech" : "https://hara.run");
  return { accountOrigin: origin, webOrigin, region, label, platform: platform(), allowInsecureLoopback,
    issuer: process.env.HARA_ACCOUNT_AUTH_ISSUER, audience: configuredComputerAudience() };
}

export async function mainComputerCli(args: string[]): Promise<void> {
  if (!args.length || args.includes("--help") || args.includes("-h")) { usage(); return; }
  const [command, ...rest] = args;
  if (command !== "connect" && command !== "start" || command === "start" && rest.length) {
    usage(); process.exitCode = 1; return;
  }
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let releaseLease: (() => void) | undefined;
  try {
    if (command === "connect") {
      const options = connectOptions(rest);
      const store = new ComputerConnectionStore();
      await authorizeComputer({
        ...options, store, signal: abort.signal,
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
    const store = new ComputerConnectionStore();
    const saved = store.snapshot();
    if (!saved) { console.error("No computer connection. Run hara computer connect first."); process.exitCode = 1; return; }
    releaseLease = store.acquireRunLease();
    const probeHome = store.probeHome();
    const connector = new ComputerConnector({
      connection: saved.record, allowInsecureLoopback: process.env.HARA_ALLOW_INSECURE_LOOPBACK === "1",
      computerAudience: configuredComputerAudience(),
      assertCurrent: () => store.assertCurrent(saved.text),
      detectRuntimes: signal => probeComputerRuntimes({ home: probeHome, probeHome, path: process.env.PATH, signal }),
      onState: state => {
        if (state === "online") console.log("Computer online.");
        else if (state === "retrying") console.log("Connection interrupted; retrying with backoff.");
        else if (state === "dispatch_not_admitted") console.log("Remote turn not admitted: local execution is not configured.");
      },
    });
    const result = await connector.run(abort.signal);
    if (result.state === "reconnect_required") {
      console.error("Computer authorization is no longer usable; run hara computer connect again.");
      process.exitCode = 1;
    } else if (result.state === "failed") {
      if (result.reason === "exit_unconfirmed") releaseLease = undefined; // an uncertain socket must not admit a successor
      console.error("Computer connection stopped: " + result.reason);
      process.exitCode = 1;
    }
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    console.error(abort.signal.aborted ? errors.COMPUTER_CANCELLED : errors[code] ?? "Computer operation failed safely; check the local configuration or reconnect.");
    if (!abort.signal.aborted) process.exitCode = 1;
  } finally {
    releaseLease?.();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}
