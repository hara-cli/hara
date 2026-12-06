import type { ComputerConnectionStore, ComputerRunLease } from "./connection.js";
import type { ComputerWorkspaceSelection } from "./workspace-binding.js";
import type { LocalWorkspaceHost } from "../workspace/local-host.js";

/** Prepare a Host namespace for the local operator's explicit selection.
 * This deliberately does not confer an execution or folder-read grant.
 * Neither the Host nor the selected directory is exposed to the connector.
 * No credentials, previous conversations, runtime login source, inherited
 * configuration, or native execution capability are imported. */
export async function prepareComputerWorkspaceHost(store: ComputerConnectionStore, selection: ComputerWorkspaceSelection,
  lease: ComputerRunLease): Promise<{ assertCurrent(): void; close(): Promise<void> }> {
  const state = store.openWorkspaceState(selection, lease);
  let host: LocalWorkspaceHost | undefined;
  try {
    const { LocalWorkspaceHost } = await import("../workspace/local-host.js");
    state.assertCurrent();
    host = new LocalWorkspaceHost(state.root, { mode: "workspace", interactiveApprovals: false });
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
  return {
    assertCurrent: () => {
      if (closing) throw new Error("COMPUTER_WORKSPACE_CHANGED");
      state.assertCurrent();
    },
    close: () => closing ??= (async () => {
      try {
        await prepared.close();
        state.retire();
      } catch { throw new Error("COMPUTER_WORKSPACE_EXIT_UNCONFIRMED"); }
    })(),
  };
}
