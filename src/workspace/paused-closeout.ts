import { WORKSPACE_PAUSE_REASONS, type WorkspacePausedCloseoutDetails, type WorkspacePauseReason } from "../agent/task-closeout.js";
import { exact, plain, positive, text, UUID, WorkspaceJsonState } from "./local-state.js";
import { sameWorkspaceResourceBinding, type WorkspaceResourceBinding, type WorkspaceResourceStorage } from "./resource-context.js";

export const WORKSPACE_PAUSED_CLOSEOUT_CAPABILITY = "workspace.paused-closeout.v1";
type Action = "continue" | "review" | "reply" | "new_chat" | "retry_load";
type PauseReceipt = WorkspacePausedCloseoutDetails & { runId: string; attemptId: string };
interface State { revision: number; resourceBinding: WorkspaceResourceBinding; sessionId: string; closeout: PauseReceipt | null }
const isLines = (value: unknown) => Array.isArray(value) && value.length <= 4 && value.every(line => text(line, 500));
const actions: Partial<RecordByReason> = {
  repeat_loop: ["review"],
  no_progress: [null, "continue", "review"],
  strategy_stall: [null, "continue", "review"],
  unattended_token_budget: [null, "continue", "review"],
  native_prose_only: ["reply", "continue"],
  native_context_limit: ["new_chat"],
  native_resume_timeout: ["retry_load", "new_chat"],
};
type RecordByReason = { [Reason in WorkspacePauseReason]: [Action | null, ...Action[]] };

export class WorkspacePausedCloseoutStore {
  private readonly state: WorkspaceJsonState<State>;
  constructor(storage: WorkspaceResourceStorage, sessionId: string) {
    if (!UUID.test(sessionId)) throw new Error("Invalid Workspace paused closeout session");
    this.state = new WorkspaceJsonState(storage, `paused-closeout-${sessionId}.json`, value => {
      const closeout = plain(value) ? value.closeout : undefined;
      if (!plain(value) || !exact(value, ["revision", "resourceBinding", "sessionId", "closeout"])
        || !positive(value.revision) || value.sessionId !== sessionId
        || !sameWorkspaceResourceBinding(value.resourceBinding as WorkspaceResourceBinding, this.state.binding())
        || !plain(closeout) || !exact(closeout, ["runId", "attemptId", "reason", "done", "artifacts", "remaining"])
        || typeof closeout.runId !== "string" || !UUID.test(closeout.runId)
        || typeof closeout.attemptId !== "string" || !UUID.test(closeout.attemptId)
        || !(WORKSPACE_PAUSE_REASONS as readonly unknown[]).includes(closeout.reason)
        || !isLines(closeout.done) || !isLines(closeout.artifacts) || !isLines(closeout.remaining))
        throw new Error("Invalid Workspace paused closeout");
      return value as unknown as State;
    }, () => ({ revision: 0, resourceBinding: this.state.binding(), sessionId, closeout: null }));
  }
  record(closeout: PauseReceipt): void {
    const previous = this.state.read();
    this.state.update(previous.revision, value => ({ ...value, closeout }));
  }
  view(runId: string, attemptId: string, canResume: boolean) {
    const { closeout } = this.state.read();
    if (!closeout || closeout.runId !== runId || closeout.attemptId !== attemptId) return;
    const [primary, ...secondary] = actions[closeout.reason] ?? ["continue", "review"];
    const allowed = (action: Action | null) => action !== "continue" && action !== "retry_load" || canResume;
    return { ...closeout, primaryAction: allowed(primary) ? primary : null, secondaryActions: secondary.filter(allowed) };
  }
}
