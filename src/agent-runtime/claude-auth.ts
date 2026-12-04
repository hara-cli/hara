import type { WorkspaceRuntimeInstaller } from "../workspace/runtime-install.js";
import { withWorkspaceClaudeAuthProbe, type WorkspaceRunPermit } from "../workspace/execution.js";
import { runExternalCommandCapture } from "../external-sessions/process.js";
import { claudeRestrictedSettingsArgs, claudeRuntimeEnvironment, parseClaudeObject } from "./claude-cli.js";
import { createRuntimeExecutionPolicy, type RuntimeExecutionPolicyInput } from "./execution-policy.js";
import { WORKSPACE_MCP_TOKEN_ENV } from "./registered-cli-mcp.js";
import { workspaceRuntimePolicyInput } from "./workspace-native-policy.js";

type Prepared = Awaited<ReturnType<WorkspaceRuntimeInstaller["prepareBound"]>>;
const VERIFIED_STATUS_VERSION = "2.1.336";
export type ClaudeAuthVisibility = "configured" | "undetected" | "unknown";
export function canProbeWorkspaceClaudeAuth(prepared: Prepared): boolean {
  return process.platform === "darwin" && prepared.version === VERIFIED_STATUS_VERSION && prepared.loginSource === "host";
}

export function claudeAuthVisibility(stdout: string, code: number | null): ClaudeAuthVisibility {
  if (Buffer.byteLength(stdout) > 16 * 1024) return "unknown";
  const result = parseClaudeObject(stdout);
  if (code === 0 && result?.loggedIn === true) return "configured";
  if (code === 1 && result?.loggedIn === false) return "undetected";
  return "unknown";
}

export function claudeEnvironmentWithoutMcp(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...source };
  for (const name of Object.keys(env)) if (name.toUpperCase() === WORKSPACE_MCP_TOKEN_ENV) delete env[name];
  const allow = (env.HARA_SUBPROCESS_ENV_ALLOW ?? "").split(",").filter(key => key.trim().toUpperCase() !== WORKSPACE_MCP_TOKEN_ENV).join(",");
  if (allow) env.HARA_SUBPROCESS_ENV_ALLOW = allow;
  else delete env.HARA_SUBPROCESS_ENV_ALLOW;
  return env;
}

export async function probeWorkspaceClaudeAuth(permit: WorkspaceRunPermit, installer: WorkspaceRuntimeInstaller,
  prepared: Prepared, cwd: string, signal: AbortSignal, controlledInput?: RuntimeExecutionPolicyInput): Promise<ClaudeAuthVisibility> {
  // The fixed argv and the status schema have been checked against this supported CLI.
  if (!canProbeWorkspaceClaudeAuth(prepared)) return "unknown";
  const env = claudeEnvironmentWithoutMcp(prepared.env);
  const policy = createRuntimeExecutionPolicy(controlledInput ?? workspaceRuntimePolicyInput(permit, "claude", prepared, "attempt", installer), { claudeAuthProbe: true });
  return withWorkspaceClaudeAuthProbe(permit, policy, async () => {
    const launch = policy.wrap({ command: prepared.command, env, args: [...claudeRestrictedSettingsArgs(), "auth", "status", "--json"] });
    launch.env = claudeRuntimeEnvironment(launch.env, policy.tempRoot);
    const result = await runExternalCommandCapture(launch, launch.args, {
      cwd, signal, waitForClose: true, discardStderr: true, retainStdoutOnFailure: true, timeoutMs: 5000, maxOutputBytes: 16 * 1024,
    });
    if (result.errorCode === "runtime_process_ownership_failed" || result.errorCode === "runtime_process_cleanup_unverified")
      throw new Error("Claude login query process exit could not be verified");
    return claudeAuthVisibility(result.stdout, result.code);
  });
}
