import type { TaskExecution, TaskExecutionStatus } from "../session/task.js";
import type { Todo } from "../tools/todo.js";
import type { RunProgressEvent } from "../agent/loop.js";
import { projectRuntimeFailureMessage } from "../agent-runtime/failure-envelope.js";

export const TASK_LIFECYCLE_EVENT_VERSION = 1;

export type TaskLifecycleState = TaskExecutionStatus | "waiting";
export type TaskLifecyclePhase =
  | "restored"
  | "starting"
  | "thinking"
  | "responding"
  | "tool"
  | "approval"
  | "checkpoint"
  | "steering"
  | "stopping"
  | "finished";

export interface TaskLifecycleActivity {
  state?: TaskLifecycleState;
  phase: TaskLifecyclePhase;
  detail?: string;
  approval?: {
    id: string;
    question: string;
    allowAlways?: boolean;
  };
  progress?: RunProgressEvent;
}

export interface TaskLifecycleCursor {
  /** Identifies one ordered `hara serve` event stream. A server restart creates a new stream. */
  streamId: string;
  /** Monotonically increasing within `streamId`, across every session carried by that stream. */
  sequence: number;
}

export interface TaskLifecycleEvent {
  version: typeof TASK_LIFECYCLE_EVENT_VERSION;
  streamId: string;
  sequence: number;
  sessionId: string;
  taskId: string;
  turnId: string;
  objective: string;
  state: TaskLifecycleState;
  /** Durable task status. It remains `running` while the runtime state is temporarily `waiting`. */
  taskStatus: TaskExecutionStatus;
  phase: TaskLifecyclePhase;
  at: string;
  updatedAt: string;
  lastOutcome?: TaskExecution["lastOutcome"];
  brief?: {
    intent: NonNullable<TaskExecution["brief"]>["intent"];
    goal: string;
  };
  checkpoint: {
    done: number;
    total: number;
    current?: string;
    owner?: string;
    blockedStep?: string;
    blockReason?: string;
    nextStep?: string;
    artifacts?: string[];
    facts?: Record<string, string | number | boolean>;
    capabilities?: Record<string, { state: "available" | "unavailable" | "blocked" | "unknown"; detail?: string }>;
    completion?: {
      state: "verified" | "awaiting_user";
      evidence: string[];
      waitingFor?: string;
      dependency?: {
        kind: "missing_secret" | "missing_authority" | "physical_action" | "material_choice" | "external_state" | "destructive_confirmation";
        detail: string;
        evidence: string[];
        options?: string[];
        capability?: string;
        manualAction?: {
          command?: string;
          verifyCommand?: string;
          resumePhrase?: string;
          hints?: Array<{ term: string; detail: string }>;
        };
      };
    };
  };
  detail?: string;
  approval?: {
    id: string;
    question: string;
    allowAlways?: boolean;
  };
  /** Credential-free Engine watchdog counters. Desktop/Mobile never infer progress from terminal prose. */
  progress?: RunProgressEvent;
}

function bounded(value: string | undefined, max: number): string | undefined {
  const normalized = value?.replace(/\s+/g, " ").trim();
  return normalized ? normalized.slice(0, max) : undefined;
}

/** Build the single task-state shape consumed by Desktop, IDE clients, and the companion. Conversation
 * streaming remains separate; this event is the authoritative execution/status plane. */
export function taskLifecycleEvent(
  sessionId: string,
  task: TaskExecution,
  todos: Todo[] = [],
  activity: TaskLifecycleActivity,
  cursor: TaskLifecycleCursor,
  at = new Date().toISOString(),
): TaskLifecycleEvent {
  const streamId = cursor.streamId.trim();
  if (!streamId || streamId.length > 128) {
    throw new Error("task lifecycle streamId must contain 1-128 characters");
  }
  if (!Number.isSafeInteger(cursor.sequence) || cursor.sequence <= 0) {
    throw new Error("task lifecycle sequence must be a positive safe integer");
  }
  const current = todos.find((todo) => todo.status === "in_progress")
    ?? todos.find((todo) => todo.status === "pending");
  const persisted = task.checkpoint;
  const detail = bounded(activity.detail, 500);
  const approval = activity.approval
    ? {
        id: activity.approval.id,
        question: bounded(activity.approval.question, 4_000) ?? "Approval required",
        ...(activity.approval.allowAlways === true ? { allowAlways: true } : {}),
      }
    : undefined;
  // Runtime phases may only refine an actively running task. Once durable state reaches a terminal or
  // resumable boundary, a late notification cannot visually resurrect it as running/waiting.
  const state = task.status === "running"
    ? (activity.state ?? task.status)
    : task.status;
  const progress = activity.progress ?? task.progress;
  return {
    version: TASK_LIFECYCLE_EVENT_VERSION,
    streamId,
    sequence: cursor.sequence,
    sessionId,
    taskId: task.id,
    turnId: task.turnId,
    objective: task.objective,
    state,
    taskStatus: task.status,
    phase: activity.phase,
    at,
    updatedAt: task.updatedAt,
    ...(task.lastOutcome ? { lastOutcome: task.lastOutcome } : {}),
    ...(task.brief ? { brief: { intent: task.brief.intent, goal: task.brief.goal } } : {}),
    checkpoint: {
      done: todos.filter((todo) => todo.status === "done").length,
      total: todos.length,
      ...(current
        ? { current: bounded(current.activeForm || current.text, 300) }
        : persisted?.currentStep
          ? { current: bounded(persisted.currentStep, 300) }
          : {}),
      ...(current?.owner ? { owner: bounded(current.owner, 120) } : {}),
      ...(persisted?.blockedStep ? { blockedStep: bounded(persisted.blockedStep, 300) } : {}),
      ...(persisted?.blockReason ? { blockReason: bounded(projectRuntimeFailureMessage(persisted.blockReason), 500) } : {}),
      ...(persisted?.nextStep ? { nextStep: bounded(persisted.nextStep, 300) } : {}),
      ...(persisted?.artifacts.length ? { artifacts: persisted.artifacts.map((item) => item.slice(0, 1_000)) } : {}),
      ...(persisted && Object.keys(persisted.facts).length
        ? { facts: Object.fromEntries(Object.entries(persisted.facts).map(([key, fact]) => [key, fact.value])) }
        : {}),
      ...(persisted && Object.keys(persisted.capabilities).length
        ? {
            capabilities: Object.fromEntries(Object.entries(persisted.capabilities).map(([name, capability]) => [
              name,
              {
                state: capability.state,
                ...(capability.detail ? { detail: bounded(capability.detail, 500) } : {}),
              },
            ])),
          }
        : {}),
      ...(persisted?.completion
        ? {
            completion: {
              state: persisted.completion.state,
              evidence: persisted.completion.evidence.map((item) => item.slice(0, 1_000)),
              ...(persisted.completion.waitingFor
                ? { waitingFor: bounded(persisted.completion.waitingFor, 500) }
                : {}),
              ...(persisted.completion.dependency
                ? {
                    dependency: {
                      kind: persisted.completion.dependency.kind,
                      detail: bounded(persisted.completion.dependency.detail, 500)!,
                      evidence: persisted.completion.dependency.evidence.map((item) => item.slice(0, 1_000)),
                      ...(persisted.completion.dependency.options?.length
                        ? {
                            options: persisted.completion.dependency.options
                              .map((item) => bounded(item, 300))
                              .filter((item): item is string => !!item)
                              .slice(0, 8),
                          }
                        : {}),
                      ...(persisted.completion.dependency.capability
                        ? { capability: persisted.completion.dependency.capability }
                        : {}),
                      ...(persisted.completion.dependency.manualAction
                        ? { manualAction: structuredClone(persisted.completion.dependency.manualAction) }
                        : {}),
                    },
                  }
                : {}),
            },
          }
        : {}),
    },
    ...(detail ? { detail } : {}),
    ...(approval ? { approval } : {}),
    ...(progress ? { progress: structuredClone(progress) } : {}),
  };
}
