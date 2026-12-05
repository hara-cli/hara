import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { redactKnownSecrets } from "../security/secrets.js";
import { lexicalSensitiveFileReason } from "../security/sensitive-files.js";
import { nativeCodexId } from "./codex-thread.js";
import { workspaceFileLinkPathComponents } from "./file-link-source.js";
import { isFolderCredentialFile } from "./folder-model-safety.js";
import { plain } from "./local-state.js";
import { workspaceProjectIdentityCurrent, type WorkspaceProjectIdentity } from "./run-binding.js";
import { MAX_RUNTIME_STAGE_EVENTS, type RuntimeStageRecorder, type RuntimeStageReport } from "./runtime-stage-events.js";
import type { WorkCommandRun } from "./chat-work.js";

export const WORKSPACE_CHAT_WORK_HIDDEN = "\u2063HIDDEN\u2063";
const MAX_COMMAND_INPUT = 8192;
const CONTROL = /[\p{Cc}\p{Cf}\p{Cs}]/gu;
const BAD_SHELL_SYNTAX = /[\r\n\0\x60$~*?[\]<>|;&\\]/u;
const LITERAL_COMMAND = /^[A-Za-z][A-Za-z0-9_-]{0,63}(?: [\p{L}\p{N}_.\/-]+)*$/u;
export const CREDENTIAL_ARGUMENT_PATTERN = /(?:^|[\s"'])(?:--(?:password|passwd|token|api-key|secret)(?:=|\s+)\S|-[pP][^\s"']+|Authorization\s*[:=]|(?:[A-Z][A-Z0-9_]*_)?(?:PASSWORD|PASSWD|TOKEN|SECRET|API_KEY)=)|https?:\/\/[^\s/:@]+:[^\s/@]+@/iu;
const CREDENTIAL_ARGUMENT = CREDENTIAL_ARGUMENT_PATTERN;
const LS_FLAGS = new Set(["-a", "-l", "-al", "-la", "-lh", "-h", "-1"]);
const GIT_STATUS_FLAGS = new Set(["--short", "--porcelain", "--branch", "-s", "-b", "-sb"]);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export type SavedWorkCommand = { card: WorkCommandRun; directoryKey: string };
export type SavedWorkCommands = { root: string; rows: SavedWorkCommand[] };

export function workCommandEndsInReport(command: WorkCommandRun, report: RuntimeStageReport): boolean {
  if (report.runtime.id !== "codex" || report.state !== "completed") return false;
  const events = report.events.filter(event => event.kind === "tool_call" && event.toolName === "bash"
    && event.source === "native_event" && event.call === command.startSeq);
  return events.length === 2 && events[0]!.phase === "start" && events[0]!.seq === command.startSeq
    && events[1]!.phase === "end" && events[1]!.outcome === (command.exit === 0 ? "completed" : "error");
}

/** An explicit instruction is the whole admitted user message. It confers no tool permission. */
export function workCommandRequest(message: string | undefined): string | undefined {
  if (!message || message.length > MAX_COMMAND_INPUT || /[\r\n\u2028\u2029]/u.test(message)) return;
  const match = /^(?:執行|执行|Run) \x60([^\x60]+)\x60$/u.exec(message);
  return match && LITERAL_COMMAND.test(match[1]!) ? match[1] : undefined;
}

function scopedEntry(project: WorkspaceProjectIdentity, cwd: string, path: string) {
  if (!path || path === "." || isAbsolute(path) || !workspaceFileLinkPathComponents(path)) return;
  const target = join(cwd, ...path.split("/")), rel = relative(project.root, target).split(sep).join("/");
  if (!workspaceFileLinkPathComponents(rel) || isFolderCredentialFile(rel) || lexicalSensitiveFileReason(rel)) return;
  const protectedTarget = lexicalSensitiveFileReason(target);
  if (protectedTarget && protectedTarget !== "private Hara state") return;
  try {
    const root = lstatSync(project.root, { bigint: true }), entry = lstatSync(target, { bigint: true });
    if (entry.isSymbolicLink() || entry.dev !== root.dev || realpathSync.native(target) !== target) return;
    if (entry.isDirectory() || entry.isFile() && entry.nlink === 1n) return entry;
  } catch { /* A stale or ambiguous path has no display authority. */ }
}

export function workCommandDirectory(project: WorkspaceProjectIdentity, cwd: string) {
  if (!isAbsolute(cwd) || !workspaceProjectIdentityCurrent(project)) return;
  const rel = relative(project.root, cwd).split(sep).join("/");
  if (cwd === project.root) return { dir: ".", directoryKey: hash([cwd, String(project.ino)]) };
  if (!rel || isAbsolute(rel) || join(project.root, ...rel.split("/")) !== cwd) return;
  const entry = scopedEntry(project, project.root, rel);
  if (entry?.isDirectory()) return { dir: rel, directoryKey: hash([cwd, String(entry.ino)]) };
}

function safeArguments(command: string, project: WorkspaceProjectIdentity, cwd: string): boolean {
  if (!LITERAL_COMMAND.test(command)) return false;
  const [program, ...args] = command.split(" ");
  if (args.length > 32) return false;
  if (!args.length) return true;
  if (program === "ls") return args.every(arg => LS_FLAGS.has(arg) || !arg.startsWith("-") && !!scopedEntry(project, cwd, arg));
  if (program === "git") return args[0] === "status" && args.slice(1).every(arg => GIT_STATUS_FLAGS.has(arg));
  return program === "npm" && args[0] === "test" && (args.length === 1 || args[1] === "--" && args.length > 2
    && args.slice(2).every(arg => !arg.startsWith("-") && !!scopedEntry(project, cwd, arg)));
}

interface CommandPresentation {
  cmd: string;
  dir: string;
  copyable: boolean;
  requested: boolean;
  directoryKey: string;
}

export function presentWorkCommand(project: WorkspaceProjectIdentity, cwd: string, raw: string, source: string,
  requested: string | undefined, secrets: readonly (string | undefined)[]): CommandPresentation | undefined {
  if (raw.length > MAX_COMMAND_INPUT) return;
  const directory = workCommandDirectory(project, cwd);
  if (!directory || redactKnownSecrets(directory.dir, secrets).redactions.length) return;
  // Both local App Server captures project a login-shell wrapper in this exact form. Only the
  // plain single word or single-quoted body is recognized. Further shell syntax is rejected below.
  const wrapper = source === "unifiedExecStartup" ? /^\/bin\/zsh -lc (?:'([^']+)'|([A-Za-z][A-Za-z0-9_-]*))$/u.exec(raw) : null;
  const body = wrapper ? (wrapper[1] ?? wrapper[2]!) : raw;
  if (/[\r\n\0\u2028\u2029]/u.test(body)) return;
  const stripped = stripVTControlCharacters(body);
  if (/[\x1b\x90\x9b\x9d]/u.test(stripped)) return;
  const text = stripped.replace(CONTROL, "");
  if (BAD_SHELL_SYNTAX.test(text) || BAD_SHELL_SYNTAX.test(text.normalize("NFKC"))) return;
  const secret = [body, text, text.normalize("NFKC")].some(value =>
    CREDENTIAL_ARGUMENT.test(value) || redactKnownSecrets(value, secrets).redactions.length > 0);
  if (secret) return { ...directory, cmd: WORKSPACE_CHAT_WORK_HIDDEN, copyable: false, requested: false };
  if (!safeArguments(text, project, cwd)) return;
  const points = Array.from(text);
  const cmd = points.length <= 200 ? text : points.slice(0, 199).join("").trimEnd() + "…";
  return { ...directory, cmd, copyable: body === cmd, requested: body === text && text === requested && directory.dir === "." };
}

type CommandSpan = NonNullable<ReturnType<RuntimeStageRecorder["beginNativeCommand"]>>;
interface PendingCommand {
  identity: string;
  stage?: CommandSpan;
  presentation?: CommandPresentation;
  exit?: number;
  invalid?: boolean;
}

/** One Codex thread/turn and one Host attempt. Neither transport output field is read here. */
export class CodexWorkCommandObserver {
  private readonly commands = new Map<string, PendingCommand>();
  private incomplete = false;
  constructor(private readonly stages: RuntimeStageRecorder,
    private readonly present?: (cwd: string, command: string, source: string) => CommandPresentation | undefined) {}

  observe(method: "item/started" | "item/completed", item: Record<string, unknown>): void {
    if (item.type !== "commandExecution") return;
    const { id, command, cwd, status, source, exitCode } = item;
    if (source === "unifiedExecInteraction" || source === "userShell") return;
    if (!nativeCodexId(id) || typeof command !== "string" || command.length > MAX_COMMAND_INPUT ||
      typeof cwd !== "string" || cwd.length > 4096 || (source !== "agent" && source !== "unifiedExecStartup")) {
      this.incomplete = true;
      return;
    }
    const attributed = item.pluginId != null || item.scriptPath != null;
    const identity = hash([command, cwd, source, attributed]), current = this.commands.get(id);
    if (method === "item/started") {
      if (current && current.identity === identity && status === "inProgress" && exitCode === null) return;
      if (current || this.commands.size >= MAX_RUNTIME_STAGE_EVENTS || status !== "inProgress" || exitCode !== null) {
        if (current) current.invalid = true;
        this.incomplete = true;
        return;
      }
      const stage = this.stages.beginNativeCommand();
      const presentation = source === "unifiedExecStartup" && !attributed
        ? this.present?.(cwd, command, source) : undefined;
      this.commands.set(id, { identity, stage, presentation });
      return;
    }
    if (current?.identity === identity && status === "declined" && current.exit === undefined) {
      current.stage?.end(null);
      current.invalid = true;
      return;
    }
    const exit = typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 0x7fff_ffff
      && status === (exitCode === 0 ? "completed" : "failed") ? exitCode : undefined;
    if (current?.identity === identity && exit !== undefined && current.exit === exit) return;
    if (!current || current.identity !== identity || current.invalid || current.exit !== undefined || exit === undefined) {
      if (current) current.invalid = true;
      this.incomplete = true;
      return;
    }
    const endSeq = current.stage?.end(exit === 0 ? "completed" : "error", exit === 0 ? null : "runtime_failed");
    current.exit = exit;
    if (!endSeq) {
      this.incomplete = true;
      current.presentation = undefined;
    } else if (current.presentation && this.present?.(cwd, command, source)?.directoryKey !== current.presentation.directoryKey) {
      current.presentation = undefined;
    }
  }

  finish(completed: boolean): SavedWorkCommand[] {
    const observations = [...this.commands.values()].reverse();
    this.commands.clear();
    for (const entry of observations) if (entry.exit === undefined) entry.stage?.end(null);
    if (!completed) return [];
    const last = this.incomplete || observations.some(row => !row.invalid && row.exit === undefined)
      ? undefined : observations.find(row => !row.invalid);
    const laterSuccess = new Set<string>(), requested: SavedWorkCommand[] = [];
    let finalFailure: SavedWorkCommand | undefined;
    for (const row of observations) {
      const { exit, presentation, stage } = row;
      if (row.invalid || !presentation || !stage || exit === undefined) continue;
      const key = row.identity + presentation.directoryKey;
      if (exit === 0) laterSuccess.add(key);
      else if (laterSuccess.has(key)) continue;
      const { cmd, dir, copyable, directoryKey } = presentation;
      const candidate: SavedWorkCommand = { directoryKey, card: { startSeq: stage.startSeq, cmd, dir, copyable, end: "exit", exit, show: true } };
      if (row === last && exit !== 0) finalFailure = candidate;
      else if (presentation.requested) requested.push(candidate);
    }
    return [...(finalFailure ? [finalFailure] : []), ...requested.reverse().slice(0, finalFailure ? 2 : 3)]
      .sort((a, b) => a.card.startSeq - b.card.startSeq);
  }
}
