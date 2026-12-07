import { homedir } from "node:os";
import type { ComputerConnectionStore, ComputerRunLease } from "./connection.js";
import type { ComputerWorkspaceSelection } from "./workspace-binding.js";
import type { LocalWorkspaceHost } from "../workspace/local-host.js";
import type { ComputerLocalMaxTier } from "./local-authority.js";
import {
  createLocalHostTurnExecutor,
  mapHostLiveTraceToProgress,
  type ComputerTurnExecutor,
  type ComputerTurnProgressEvent,
} from "./turn-executor.js";

export interface PrepareComputerWorkspaceHostOptions {
  /** Must be explicitly opted in by local argv (--allow-remote-execution). */
  readonly allowRemoteExecution?: boolean;
  readonly maxTier?: ComputerLocalMaxTier;
  /** Trusted test-only seams for isolated synthetic Host tests; never from remote frames. */
  readonly providerFactory?: ConstructorParameters<typeof LocalWorkspaceHost>[1] extends { providerFactory?: infer P } ? P : never;
  readonly configureSynthetic?: boolean;
}

export interface RegisteredComputerRuntime {
  readonly runtimeId: "agy" | "claude" | "codex";
  readonly version: string;
  readonly fingerprint: string;
}

export interface PreparedComputerWorkspaceHost {
  assertCurrent(): void;
  close(): Promise<void>;
  /** Only defined when allowRemoteExecution=true with an explicit maxTier. */
  readonly turnExecutor?: ComputerTurnExecutor;
  /** Canonical local workspace root; only exposed when allowRemoteExecution=true. */
  readonly workspaceRoot?: string;
  /** Tier-1 native runtimes verified by SHA-256 and registered into this transient Host. */
  readonly registeredRuntimes?: readonly RegisteredComputerRuntime[];
}

/** Prepare a Host namespace for the local operator's explicit selection.
 * By default this does NOT confer an execution or folder-read grant and does
 * NOT expose a turnExecutor. Only when allowRemoteExecution=true with an
 * explicit maxTier is a bounded LocalHostTurnExecutor attached.
 * No credentials, previous conversations, runtime login source, inherited
 * configuration, or extra folder grants are imported. */
export async function prepareComputerWorkspaceHost(
  store: ComputerConnectionStore,
  selection: ComputerWorkspaceSelection,
  lease: ComputerRunLease,
  options: PrepareComputerWorkspaceHostOptions = {},
): Promise<PreparedComputerWorkspaceHost> {
  const state = store.openWorkspaceState(selection, lease);
  const traceListeners = new Set<(event: ComputerTurnProgressEvent) => void>();
  const changeListeners = new Set<() => void>();
  let host: LocalWorkspaceHost | undefined;
  try {
    const { LocalWorkspaceHost } = await import("../workspace/local-host.js");
    state.assertCurrent();
    const hostOptions: ConstructorParameters<typeof LocalWorkspaceHost>[1] = {
      ...(options.configureSynthetic ? {} : { mode: "workspace" as const }),
      interactiveApprovals: options.allowRemoteExecution === true,
      ...(options.allowRemoteExecution === true && options.maxTier && !options.configureSynthetic
        ? {
          hostHome: store.probeHome(),
          runtimeLoginHome: homedir(),
          runtimeInstallerOptions: {
            discovery: {
              home: homedir(),
              probeHome: store.probeHome(),
              path: process.env.PATH,
              runtimeIds: ["agy", "claude", "codex"] as const,
            },
          },
        }
        : {}),
      ...(options.providerFactory ? { providerFactory: options.providerFactory } : {}),
      onLiveTrace: (_clientId, frame) => {
        const mapped = mapHostLiveTraceToProgress(frame as { phase?: string; tool?: { name?: string; label?: string } | null });
        if (!mapped) return false;
        for (const listener of traceListeners) {
          try { listener(mapped); } catch { /* observer error never breaks host */ }
        }
        return true;
      },
      onChange: () => {
        for (const listener of changeListeners) {
          try { listener(); } catch { /* observer error never breaks host */ }
        }
      },
    };
    host = new LocalWorkspaceHost(state.root, hostOptions);
    await host.initialize();
    state.assertCurrent();
    if (host.list().workspaces.length !== 0) throw new Error();
  } catch {
    try {
      await host?.close();
      state.retire();
    } catch { throw new Error("COMPUTER_WORKSPACE_EXIT_UNCONFIRMED"); }
    throw new Error("COMPUTER_WORKSPACE_UNAVAILABLE");
  }
  let closing: Promise<void> | undefined;
  const prepared = host;
  const assertCurrent = () => {
    if (closing) throw new Error("COMPUTER_WORKSPACE_CHANGED");
    state.assertCurrent();
  };

  let initialWorkspace: { readonly workspaceId: string; readonly agentId: string } | undefined;
  let registeredRuntimes: readonly RegisteredComputerRuntime[] | undefined;

  if (options.allowRemoteExecution === true && options.maxTier && !options.configureSynthetic) {
    const clientId = "computer-connector";
    const TIER1_NATIVE_IDS = new Set<RegisteredComputerRuntime["runtimeId"]>(["agy", "claude", "codex"]);
    const SHA256_HEX = /^[a-f0-9]{64}$/i;
    try {
      assertCurrent();
      const existing = prepared.list();
      const created = prepared.createWorkspace("Computer Workspace", existing.revision, true);
      prepared.select(clientId, created.workspaceId, prepared.list().revision);
      prepared.setLiveTraceCapability(clientId, true);
      await prepared.detectRuntimes(created.workspaceId);
      assertCurrent();
      const snap = prepared.snapshot(created.workspaceId, created.selectedAgentId, clientId);
      const registered: RegisteredComputerRuntime[] = [];
      for (const opt of snap.runtimes.options) {
        if (
          !TIER1_NATIVE_IDS.has(opt.runtimeId as RegisteredComputerRuntime["runtimeId"])
          || opt.state !== "detected"
          || typeof opt.fingerprint !== "string"
          || !SHA256_HEX.test(opt.fingerprint)
          || typeof opt.version !== "string"
        ) {
          continue;
        }
        try {
          prepared.registerLocalRuntime(created.workspaceId, opt.runtimeId, opt.fingerprint, "host");
          registered.push({
            runtimeId: opt.runtimeId as RegisteredComputerRuntime["runtimeId"],
            version: opt.version,
            fingerprint: opt.fingerprint,
          });
        } catch {
          // Any binary drift or verification failure fails closed for that runtime.
        }
      }
      initialWorkspace = { workspaceId: created.workspaceId, agentId: created.selectedAgentId };
      registeredRuntimes = Object.freeze(registered);
    } catch {
      try {
        await prepared.close();
        state.retire();
      } catch { throw new Error("COMPUTER_WORKSPACE_EXIT_UNCONFIRMED"); }
      throw new Error("COMPUTER_WORKSPACE_UNAVAILABLE");
    }
  }

  const turnExecutor = options.allowRemoteExecution === true && options.maxTier
    ? createLocalHostTurnExecutor({
      host: prepared,
      maxTier: options.maxTier,
      assertCurrent,
      workspaceRoot: selection.path,
      ...(initialWorkspace ? { initialWorkspace } : {}),
      configureSynthetic: options.configureSynthetic,
      onHostTrace: listener => {
        traceListeners.add(listener);
        return () => { traceListeners.delete(listener); };
      },
      onHostChange: listener => {
        changeListeners.add(listener);
        return () => { changeListeners.delete(listener); };
      },
    })
    : undefined;
  return {
    assertCurrent,
    close: () => closing ??= (async () => {
      traceListeners.clear();
      changeListeners.clear();
      try {
        await prepared.close();
        state.retire();
      } catch { throw new Error("COMPUTER_WORKSPACE_EXIT_UNCONFIRMED"); }
    })(),
    ...(turnExecutor ? { turnExecutor, workspaceRoot: selection.path } : {}),
    ...(registeredRuntimes ? { registeredRuntimes } : {}),
  };
}
