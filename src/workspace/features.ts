import { createHash, randomUUID } from "node:crypto";
import { MAX_CHAT_SCHEDULES_PER_AGENT, MAX_CHAT_SCHEDULES_PER_WORKSPACE, MIN_CHAT_REPEAT_MS, type ChatScheduleTime } from "./chat-schedule.js";
import { readFileSync, copyFileSync, constants, lstatSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, join } from "node:path";
import { tmpdir } from "node:os";
import { WorkspaceJsonState, UUID, canonical, plain, text } from "./local-state.js";
import { sameWorkspaceResourceBinding, workspaceStateHome, type WorkspaceResourceBinding, type WorkspaceResourceStorage } from "./resource-context.js";
import { WorkspaceSkillLibrary, forkWorkspaceSkill, validateWorkspaceSkill, type WorkspaceSkillBundle } from "./skills.js";
import { parseCron, validDateTimestamp, validTz, type Schedule } from "../cron/schedule.js";
import { redactSensitiveText } from "../security/secrets.js";
import { WorkspaceInheritedSkills } from "./legacy-skills.js";
import { isScopedRunConnection, type ScopedRunConnection } from "./scoped-connections.js";
import { isAgentRuntimeId } from "../agent-runtime/bindings.js";
import { runtimeRequiresWorkspaceConnection } from "./run-binding.js";

export interface WorkspaceSchedule { id: string; name: string; schedule: Schedule; enabled: boolean; workspaceId: string; migrationId: string; source: string; definition: Record<string, unknown> }
export interface ChatScheduleAnchor { workspaceId: string; conversationId: string; messageId: string; agentId: string; channelId?: string;
  runtimeId: string; configRevision: number; agentEpoch: number; connection: ScopedRunConnection | null }
function validChatAnchor(value: unknown, workspaceId: string): value is ChatScheduleAnchor {
  return plain(value) && value.workspaceId === workspaceId && text(value.conversationId, 256) && typeof value.messageId === "string"
    && UUID.test(value.messageId) && text(value.agentId, 256)
    && (value.channelId === undefined || text(value.channelId, 256)) && text(value.runtimeId, 80)
    && Number.isSafeInteger(value.configRevision) && Number(value.configRevision) > 0
    && Number.isSafeInteger(value.agentEpoch) && Number(value.agentEpoch) > 0
    && (isScopedRunConnection(value.connection) || value.connection === null && isAgentRuntimeId(value.runtimeId)
      && !runtimeRequiresWorkspaceConnection(value.runtimeId));
}
export interface WorkspaceArchivePauseReceipt { id: string; agentId: string; createdAt: string; schedules: WorkspaceSchedule[] }
interface FeatureState { archivePauses: WorkspaceArchivePauseReceipt[]; resourceBinding: WorkspaceResourceBinding; revision: number; schedules: WorkspaceSchedule[]; disabledSkills: string[]; skills: WorkspaceSkillBundle[] }
const safe = (value: string) => redactSensitiveText(value).text;
export function validWorkspaceSchedule(value: any): value is Schedule {
  return plain(value) && (value.kind === "cron" && typeof value.expr === "string" && Boolean(parseCron(value.expr))
    || value.kind === "every" && Number.isSafeInteger(value.everyMs) && Number(value.everyMs) > 0 && typeof value.display === "string"
    || value.kind === "once" && typeof value.runAt === "number" && Number.isFinite(value.runAt) && typeof value.display === "string");
}
export class WorkspaceFeatures {
  private readonly state: WorkspaceJsonState<FeatureState>;
  private readonly library: WorkspaceSkillLibrary;
  private readonly inherited: WorkspaceInheritedSkills;
  constructor(private readonly storage: WorkspaceResourceStorage, private readonly project: string, private readonly workspaceId: string, libraryHome?: string) {
    this.library = new WorkspaceSkillLibrary(libraryHome ?? storage.run(() => workspaceStateHome()));
    this.inherited = new WorkspaceInheritedSkills(storage);
    this.state = new WorkspaceJsonState(storage, "workspace-features-v1.json", raw => {
      if (!plain(raw) || !sameWorkspaceResourceBinding(raw.resourceBinding as WorkspaceResourceBinding, this.state.binding()) || !Number.isSafeInteger(raw.revision) || Number(raw.revision) < 1
        || !Array.isArray(raw.schedules) || raw.schedules.length > 4096 || !Array.isArray(raw.disabledSkills) || raw.disabledSkills.some(id => !text(id))) throw new Error("Invalid workspace feature settings");
      for (const item of raw.schedules) if (!plain(item) || item.workspaceId !== workspaceId || !text(item.id) || !text(item.name, 256) || !validWorkspaceSchedule(item.schedule)
        || typeof item.enabled !== "boolean" || typeof item.migrationId !== "string" || typeof item.source !== "string" || !plain(item.definition)
        || item.source === "chat" && (!validChatAnchor(item.definition.anchor, workspaceId) || item.definition.agentId !== item.definition.anchor.agentId)) throw new Error("Invalid scoped schedule");
      const skills = raw.skills === undefined ? [] : Array.isArray(raw.skills) && raw.skills.length <= 128 ? raw.skills.map(validateWorkspaceSkill) : null;
      if (!skills || new Set(skills.map(row => row.id)).size !== skills.length) throw new Error("Invalid skill locks");
      const archivePauses = raw.archivePauses ?? [];
      if (!Array.isArray(archivePauses) || archivePauses.length > 4096 || new Set(archivePauses.map(row => row?.agentId)).size !== archivePauses.length)
        throw new Error("Invalid archive pause receipts");
      for (const receipt of archivePauses) {
        if (!plain(receipt) || typeof receipt.id !== "string" || !UUID.test(receipt.id) || !text(receipt.agentId)
          || typeof receipt.createdAt !== "string" || !Number.isFinite(Date.parse(receipt.createdAt)) || !Array.isArray(receipt.schedules)
          || !receipt.schedules.length || receipt.schedules.length > 4096 || new Set(receipt.schedules.map(row => row?.id)).size !== receipt.schedules.length)
          throw new Error("Invalid archive pause receipt");
        for (const row of receipt.schedules) if (!plain(row) || row.workspaceId !== workspaceId || !text(row.id) || !text(row.name, 256)
          || !validWorkspaceSchedule(row.schedule) || row.enabled !== true || typeof row.migrationId !== "string" || typeof row.source !== "string"
          || !plain(row.definition) || row.definition.agentId !== receipt.agentId
          || row.source === "chat" && (!validChatAnchor(row.definition.anchor, workspaceId) || row.definition.anchor.agentId !== receipt.agentId))
          throw new Error("Invalid archive pause schedule");
      }
      return { ...structuredClone(raw), skills, archivePauses: structuredClone(archivePauses) } as unknown as FeatureState;
    }, () => ({ resourceBinding: this.state.binding(), revision: 0, schedules: [], disabledSkills: [], skills: [], archivePauses: [] }));
  }
  list() {
    const value = this.state.read();
    const candidates = this.library.candidates(this.project), inherited = this.inherited.list(), skills = new Map(candidates.map(row => [row.id, row]));
    for (const row of inherited) skills.set(row.id, row);
    for (const row of value.skills) skills.set(row.id, row);
    return { revision: value.revision, workspaceId: this.workspaceId,
      archiveRecovery: value.archivePauses.map(row => ({ id: row.id, agentId: row.agentId, createdAt: row.createdAt, scheduleIds: row.schedules.map(schedule => schedule.id) })),
      schedules: value.schedules.map(row => this.scheduleView(row)),
      skills: [...skills.values()].map(row => ({ id: row.id, description: row.description, enabled: row.enabled, version: row.version, source: row.source,
        locked: value.skills.some(pin => pin.id === row.id) || inherited.some(pin => pin.id === row.id), availableVersion: candidates.find(candidate => candidate.id === row.id)?.version ?? row.version })) };
  }
  /** The same public projection for the already selected definition used by schedule_list. */
  scheduleView({ definition, ...row }: WorkspaceSchedule) {
    return { ...row, name: safe(row.name),
      ...(row.source === "chat" && validChatAnchor(definition.anchor, this.workspaceId) ? { anchor: {
        conversationId: definition.anchor.conversationId, messageId: definition.anchor.messageId, agentId: definition.anchor.agentId } } : {}),
      ...((row.source === "workspace" || row.source === "chat") && typeof definition.agentId === "string" ? { agentId: definition.agentId } : {}),
      ...((row.source === "workspace" || row.source === "chat") && typeof definition.task === "string" ? { task: safe(definition.task) } : {}),
      ...((row.source === "workspace" || row.source === "chat") && typeof definition.tz === "string" ? { tz: definition.tz } : {}) };
  }
  setScheduleEnabled(id: string, enabled: boolean, expected: number, restoredAgentEpoch?: number) {
    this.state.update(expected, current => { const row = current.schedules.find(row => row.id === id); if (!row) throw new Error("Scoped schedule unavailable");
      if (enabled && restoredAgentEpoch !== undefined && row.source === "chat" && validChatAnchor(row.definition.anchor, this.workspaceId))
        row.definition.anchor = { ...row.definition.anchor, agentEpoch: restoredAgentEpoch };
      row.enabled = enabled; current.archivePauses = this.withoutReviewedSchedule(current.archivePauses, id); return current; });
  }
  /** Deletion pauses durably before drain. User restoration never re-enables these schedules. */
  pauseAgentSchedules(agentId: string): number { return this.pauseAgentSchedulesWithReceipt(agentId).length; }
  pauseAgentSchedulesWithReceipt(agentId: string): WorkspaceSchedule[] {
    const before = this.state.read(), matches = before.schedules.filter(row => row.enabled && row.definition.agentId === agentId);
    if (before.archivePauses.some(row => row.agentId === agentId)) throw new Error("Review the retained archive pause receipt before retrying deletion");
    if (!matches.length) return [];
    const ids = new Set(matches.map(row => row.id));
    // The rollback receipt and paused bits share one atomic private-state commit. A crash cannot keep only the bits.
    this.state.update(before.revision, current => ({ ...current,
      archivePauses: [...current.archivePauses, { id: randomUUID(), agentId, createdAt: new Date().toISOString(), schedules: structuredClone(matches) }],
      schedules: current.schedules.map(row => ids.has(row.id) ? { ...row, enabled: false } : row) }));
    return matches;
  }
  /** C4 maintenance retries the exact durable pause; it never rolls back or enables work. */
  assertLifecycleSchedulesPaused(agentId: string, receipt: readonly WorkspaceSchedule[]) {
    const schedules = this.schedules();
    if (schedules.some(row => row.enabled && row.definition.agentId === agentId)) throw new Error("Agent schedules remain enabled");
    for (const original of receipt) {
      const current = schedules.find(row => row.id === original.id);
      if (!current || original.definition.agentId !== agentId || canonical(current) !== canonical({ ...original, enabled: false }))
        throw new Error("Lifecycle schedule receipt changed; preserved for review");
    }
  }
  pauseAgentSchedulesForLifecycle(agentId: string): WorkspaceSchedule[] {
    const retained = this.archivePauseReceipts().find(row => row.agentId === agentId);
    if (retained) { this.assertLifecycleSchedulesPaused(agentId, retained.schedules); return retained.schedules; }
    const paused = this.pauseAgentSchedulesWithReceipt(agentId); this.assertLifecycleSchedulesPaused(agentId, paused); return paused;
  }
  /** Only rollback a failed archive's exact pause receipt; preserve unrelated schedule changes. */
  restorePausedAgentSchedules(agentId: string, receipt: readonly WorkspaceSchedule[]): void {
    if (!receipt.length) return;
    const before = this.state.read(), ids = new Set(receipt.map(row => row.id));
    for (const original of receipt) {
      const current = before.schedules.find(row => row.id === original.id);
      if (!original.enabled || original.definition.agentId !== agentId || !current
        || JSON.stringify({ ...current, enabled: false }) !== JSON.stringify({ ...original, enabled: false }))
        throw new Error("Paused schedule changed; review before restoring its state");
    }
    this.state.update(before.revision, current => ({ ...current,
      archivePauses: this.withoutArchiveReceipt(current.archivePauses, agentId, receipt),
      schedules: current.schedules.map(row => ids.has(row.id) ? { ...row, enabled: true } : row) }));
  }
  /** Host-private recovery data; list() exposes only IDs, never the task bodies in these snapshots. */
  archivePauseReceipts(): WorkspaceArchivePauseReceipt[] { return structuredClone(this.state.read().archivePauses); }
  finishArchivePause(agentId: string, receipt: readonly WorkspaceSchedule[]) {
    if (!receipt.length) return;
    const before = this.state.read();
    this.state.update(before.revision, current => ({ ...current, archivePauses: this.withoutArchiveReceipt(current.archivePauses, agentId, receipt) }));
  }
  private withoutArchiveReceipt(receipts: WorkspaceArchivePauseReceipt[], agentId: string, schedules: readonly WorkspaceSchedule[]) {
    const found = receipts.find(row => row.agentId === agentId);
    if (!found || canonical(found.schedules) !== canonical(schedules)) throw new Error("Archive pause receipt changed; retained for review");
    return receipts.filter(row => row.id !== found.id);
  }
  private withoutReviewedSchedule(receipts: WorkspaceArchivePauseReceipt[], id: string) {
    return receipts.map(row => ({ ...row, schedules: row.schedules.filter(schedule => schedule.id !== id) })).filter(row => row.schedules.length);
  }
  schedules(): WorkspaceSchedule[] { return this.state.read().schedules; }
  saveSchedule(input: unknown, expected: number) {
    if (!plain(input) || !text(input.id) || !text(input.name, 256) || !validWorkspaceSchedule(input.schedule) || typeof input.enabled !== "boolean"
      || !text(input.task, 8000) || typeof input.agentId !== "string" || (input.tz !== undefined && (typeof input.tz !== "string" || !validTz(input.tz))) || redactSensitiveText(JSON.stringify(input)).redactions.length) throw new Error("Invalid scheduled task");
    this.state.update(expected, current => {
      const previous = current.schedules.find(row => row.id === input.id);
      if (previous && (!["workspace", "chat"].includes(previous.source) || previous.definition.agentId !== input.agentId)) throw new Error("Schedule owner cannot change");
      if (previous?.source === "chat") {
        const next = input.schedule as Schedule;
        if (next.kind === "every" && next.everyMs < MIN_CHAT_REPEAT_MS
          || next.kind === "once" && (!validDateTimestamp(next.runAt) || next.runAt <= Date.now())
          || next.kind === "cron" && !/^\d{1,2} \d{1,2} \* \* (?:\*|[0-6](?:,[0-6])*)$/.test(next.expr)) throw new Error("Invalid chat schedule timing");
      }

      const row: WorkspaceSchedule = { id: input.id as string, name: input.name as string, enabled: input.enabled as boolean, schedule: structuredClone(input.schedule) as Schedule,
        workspaceId: this.workspaceId, migrationId: previous?.migrationId ?? "", source: previous?.source ?? "workspace",
        definition: { ...(previous?.source === "chat" ? { anchor: previous.definition.anchor } : {}), task: input.task, agentId: input.agentId, ...(input.tz ? { tz: input.tz } : {}), mode: "print", createdAt: previous?.definition.createdAt ?? Date.now() } };
      return { ...current, ...(row.enabled ? { archivePauses: this.withoutReviewedSchedule(current.archivePauses, row.id) } : {}), schedules: [...current.schedules.filter(item => item.id !== row.id), row] };
    });
  }
  createChatSchedule(input: { title: string; task: string; agentId: string; time: ChatScheduleTime; anchor: ChatScheduleAnchor }) {
    if (!text(input.title, 256) || !text(input.task, 8000) || !text(input.agentId) || input.anchor.workspaceId !== this.workspaceId || input.anchor.agentId !== input.agentId
      || !validChatAnchor(input.anchor, this.workspaceId) || !validWorkspaceSchedule(input.time.schedule)
      || !validTz(input.time.tz)
      || redactSensitiveText(JSON.stringify(input)).redactions.length) throw new Error("Invalid chat schedule");
    const current = this.state.read();
    if (current.schedules.length >= MAX_CHAT_SCHEDULES_PER_WORKSPACE || current.schedules.filter(row => row.source === "chat" && row.definition.agentId === input.agentId).length >= MAX_CHAT_SCHEDULES_PER_AGENT)
      throw new Error("Chat schedule count limit reached");
    const id = randomUUID();
    this.state.update(current.revision, state => ({ ...state, schedules: [...state.schedules, { id, name: input.title, schedule: input.time.schedule, enabled: true,
      workspaceId: this.workspaceId, migrationId: "", source: "chat", definition: { task: input.task, agentId: input.agentId, tz: input.time.tz,
        mode: "print", createdAt: Date.now(), anchor: input.anchor } }] }));
    return id;
  }
  deleteSchedule(id: string, expected: number) { this.state.update(expected, current => ({ ...current, archivePauses: this.withoutReviewedSchedule(current.archivePauses, id), schedules: current.schedules.filter(row => row.id !== id) })); }
  removeMigration(ids: readonly string[]) {
    const current = this.state.read(); if (!current.schedules.some(row => ids.includes(row.migrationId))) return;
    this.state.update(current.revision, value => ({ ...value, schedules: value.schedules.filter(row => !ids.includes(row.migrationId)) }));
  }
  setSkillEnabled(id: string, enabled: boolean, expected: number, version?: string) {
    const state = this.state.read(), pinned = state.skills.find(row => row.id === id) ?? this.inherited.list().find(row => row.id === id), candidate = this.library.candidates(this.project).find(row => row.id === id);
    const selected = version !== undefined ? [pinned, candidate].find(row => row?.version === version) : pinned ?? candidate;
    if (!selected || state.revision !== expected) throw new Error("Scoped skill version unavailable; refresh before changing");
    if (enabled) this.library.preserve(selected);
    this.state.update(expected, current => ({ ...current, skills: [...current.skills.filter(row => row.id !== id), { ...selected, enabled }] }));
  }
  enabledSkills() { const current = this.state.read(), skills = new Map(this.inherited.list().map(row => [row.id, row])); for (const row of current.skills) skills.set(row.id, row); return [...skills.values()].filter(row => row.enabled && !current.disabledSkills.includes(row.id)); }
  assertSkill(id: string, version: string) { if (!this.enabledSkills().some(row => row.id === id && row.version === version)) throw new Error("Workspace skill lock changed"); }
  skillContent(id: string) { const row = this.state.read().skills.find(row => row.id === id) ?? this.inherited.list().find(row => row.id === id); if (!row) throw new Error("Pinned skill unavailable"); return { id, version: row.version, content: row.files["SKILL.md"] }; }
  forkSkill(id: string, content: unknown, expected: number) {
    if (typeof content !== "string" || content.length > 64000) throw new Error("Invalid private skill instructions");
    this.state.update(expected, current => { const row = current.skills.find(row => row.id === id) ?? this.inherited.list().find(row => row.id === id); if (!row) throw new Error("Pinned skill unavailable");
      return { ...current, skills: [...current.skills.filter(value => value.id !== id), forkWorkspaceSkill(row, content)] }; });
  }
  /** Trusted owner import only: an audited startup coordinator may call after backup/plan binding.
   * Never exposed to a model/RPC argument or used as a scheduler execution grant. */
  importLegacy(rows: WorkspaceSchedule[]) {
    const state = this.state.read(), scoped = rows.filter(row => row.workspaceId === this.workspaceId);
    if (new Set(scoped.map(row => row.id)).size !== scoped.length || new Set(scoped.map(row => row.migrationId)).size !== scoped.length) {
      throw new Error("Duplicate legacy schedule identity; original tasks preserved");
    }
    const fresh = scoped.filter(row => {
      const old = state.schedules.find(item => item.migrationId === row.migrationId);
      if (!old) return true;
      // enabled is the user's mutable choice. The reviewed definition (including its original
      // enabled flag/provenance) must still match; an ID alone is not an idempotency proof.
      const { enabled: _oldEnabled, ...oldSource } = old, { enabled: _enabled, ...source } = row;
      if (canonical(oldSource) !== canonical(source)) throw new Error("Legacy schedule source changed or imported task was edited; both versions preserved");
      return false;
    });
    if (fresh.some(row => state.schedules.some(old => old.id === row.id)) || new Set(fresh.map(row => row.id)).size !== fresh.length) throw new Error("Schedule ID collision; original tasks preserved");
    if (fresh.length) this.state.update(state.revision, current => ({ ...current, schedules: [...current.schedules, ...fresh] }));
    return fresh.length;
  }
}
export function planLegacySchedules(raw: unknown, personalWorkspaceId: string, source: string): { state: string; jobs: WorkspaceSchedule[] } {
  const rows = Array.isArray(raw) ? raw : plain(raw) && Array.isArray(raw.jobs) ? raw.jobs : null;
  if (!text(personalWorkspaceId) || !rows || rows.length > 4096) return { state: "invalid_source", jobs: [] };
  const jobs: WorkspaceSchedule[] = [], ids = new Set<string>();
  for (const row of rows) {
    if (!plain(row) || !text(row.id) || !text(row.name, 256) || !validWorkspaceSchedule(row.schedule) || typeof row.enabled !== "boolean") return { state: "invalid_source", jobs: [] };
    if (redactSensitiveText(JSON.stringify(row)).redactions.length) return { state: "requires_secret_cleanup", jobs: [] };
    const workspaceId = text(row.workspaceId) ? row.workspaceId : text(row.workspace) ? row.workspace : personalWorkspaceId;
    const identity = `${workspaceId}:${row.id}`; if (ids.has(identity)) return { state: "invalid_source", jobs: [] }; ids.add(identity);
    jobs.push({ id: row.id, name: row.name, schedule: structuredClone(row.schedule), enabled: row.enabled, workspaceId, source,
      migrationId: createHash("sha256").update(`${source}\0${row.id}`).digest("hex"), definition: structuredClone(row) });
  }
  return { state: "planned", jobs };
}
/** This slice permits fixture execution only. Real cutover still needs Jeff's separate approval. */
export function migrateLegacyScheduleFixture(input: { fixtureRoot: string; source: string; personalWorkspaceId: string; targets: Map<string, WorkspaceFeatures> }) {
  const root = realpathSync(input.fixtureRoot), path = realpathSync(input.source);
  const systemTemp = realpathSync(tmpdir());
  if (!isAbsolute(input.fixtureRoot) || !root.startsWith("/private/tmp/") && !root.startsWith(`${systemTemp}/`) || relative(root, path).startsWith("..") || lstatSync(input.source).isSymbolicLink()
    || process.platform !== "win32" && (lstatSync(root).mode & 0o077) !== 0) throw new Error("Only an explicitly owned fixture may run this migration");
  let plan; try { plan = planLegacySchedules(JSON.parse(readFileSync(path, "utf8")), input.personalWorkspaceId, path); } catch { return { state: "invalid_source", imported: 0 }; }
  if (plan.state !== "planned") return { state: plan.state, imported: 0 };
  if (plan.jobs.some(row => !input.targets.has(row.workspaceId))) return { state: "unmapped_workspace", imported: 0 };
  const backup = `${path}.before-workspace-migration`;
  try { copyFileSync(path, backup, constants.COPYFILE_EXCL); } catch (error: any) {
    if (error.code !== "EEXIST") throw error;
    if (lstatSync(backup).isSymbolicLink() || !readFileSync(backup).equals(readFileSync(path))) return { state: "source_changed_since_backup", imported: 0 };
  }
  let imported = 0;
  for (const target of input.targets.values()) imported += target.importLegacy(plan.jobs);
  const receipt = { state: "completed", imported, source: path, backup, jobs: plan.jobs.map(row => ({ id: row.id, workspaceId: row.workspaceId, migrationId: row.migrationId })) };
  writeFileSync(join(root, "schedule-migration-receipt.json"), JSON.stringify(receipt) + "\n", { mode: 0o600 }); return receipt;
}
