import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LocalWorkspaceHost } from "../../dist/workspace/local-host.js";
import { workspaceStateHome } from "../../dist/workspace/resource-context.js";
import { MemoryCredentialVault } from "../../dist/workspace/credential-vault.js";

export function directory(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-onboarding-")));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

export function fixture(t, options = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hara-onboarding-host-")));
  const host = new LocalWorkspaceHost(root, { credentialVault: new MemoryCredentialVault(), ...options });
  const snapshot = host.createWorkspace("New", host.list().revision), id = snapshot.workspaceId;
  host.select("client", id, host.list().revision);
  t.after(async () => { await host.close(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  return {
    root, host, id, snapshot, agents: host.context(id).resources.agents,
    path: name => host.context(id).storage.run(() => join(workspaceStateHome(), ".hara", name)),
  };
}

export const row = (key, username = key, extra = {}) => ({
  draftKey: key, username, profile: { displayName: username }, instructions: "Scoped helper", runtimeId: "pi", permissionTier: "controlled", ...extra,
});

export const progress = value => Object.fromEntries(
  ["runId", "step", "engineChoice", "thirdPartySkipped", "dismissed", "completedAt"].map(key => [key, value[key]]),
);
