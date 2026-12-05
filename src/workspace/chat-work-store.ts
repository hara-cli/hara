import type { NeutralMsg } from "../providers/types.js";
import { isWorkspaceAgentId } from "./agent-binding.js";
import { isConversationWorkV1, isWorkFileLinkProof, workDigest, workUuid, type CapturedWork } from "./chat-work.js";
import { workspaceFileLinkMessageRef, type WorkspaceFileLinkMessageRef } from "./file-link-source.js";
import { exact, plain, positive, WorkspaceJsonState } from "./local-state.js";
import { sameWorkspaceResourceBinding, type WorkspaceResourceBinding, type WorkspaceResourceStorage } from "./resource-context.js";

const MAX_CONVERSATION_WORK_BYTES = 16 * 1024 * 1024;
const MAX_SAVED_CARDS = 512;
export interface SavedConversationWork extends CapturedWork {
  attemptId: string;
  runId: string;
  agentEpoch: number;
  reply: WorkspaceFileLinkMessageRef;
  contentGrantIds?: string[];
}
interface WorkArchive {
  revision: number;
  generation: WorkspaceResourceBinding;
  agentId: string;
  sessionId: string;
  cards: SavedConversationWork[];
}

function matchesReply(card: SavedConversationWork, history: readonly NeutralMsg[]): boolean {
  return workspaceFileLinkMessageRef(history, card.reply.historyIndex)?.digest === card.reply.digest;
}
function parseCard(value: unknown): value is SavedConversationWork {
  if (!plain(value) || !exact(value, ["attemptId", "runId", "agentEpoch", "reply", "tools",
    ...(Object.hasOwn(value, "contentGrantIds") ? ["contentGrantIds"] : []),
    ...(Object.hasOwn(value, "commandWork") ? ["commandWork"] : []),
    ...(Object.hasOwn(value, "webSearches") ? ["webSearches"] : []),
    ...(Object.hasOwn(value, "webCitationMarkers") ? ["webCitationMarkers"] : []),
    ...(Object.hasOwn(value, "changeSet") ? ["changeSet"] : [])])
    || !workUuid(value.runId) || !positive(value.agentEpoch) || !plain(value.reply) || !exact(value.reply, ["historyIndex", "digest"])
    || typeof value.reply.historyIndex !== "number" || !Number.isSafeInteger(value.reply.historyIndex)
    || value.reply.historyIndex < 0 || value.reply.historyIndex >= 4000 || !workDigest(value.reply.digest)
    || !Array.isArray(value.tools) || value.tools.length > 256
    || value.contentGrantIds !== undefined && (value.changeSet === undefined || !Array.isArray(value.contentGrantIds)
      || value.contentGrantIds.length > 24 || !value.contentGrantIds.every(workUuid)
      || new Set(value.contentGrantIds).size !== value.contentGrantIds.length)) return false;
  const tools = [];
  for (const row of value.tools) {
    if (!plain(row) || !exact(row, ["endSeq", ...(Object.hasOwn(row, "file") ? ["file"] : []), ...(Object.hasOwn(row, "query") ? ["query"] : [])])
      || row.file !== undefined && !isWorkFileLinkProof(row.file)) return false;
    tools.push({ endSeq: row.endSeq, ...(row.file ? { ref: row.file.ref } : {}), ...(row.query !== undefined ? { query: row.query } : {}) });
  }
  const commands = [];
  if (Object.hasOwn(value, "commandWork")) {
    const work = value.commandWork;
    if (!plain(work) || !exact(work, ["root", "rows"]) || !workDigest(work.root)
      || !Array.isArray(work.rows) || work.rows.length < 1 || work.rows.length > 3) return false;
    for (const row of work.rows) {
      if (!plain(row) || !exact(row, ["card", "directoryKey"]) || !workDigest(row.directoryKey)) return false;
      commands.push(row.card);
    }
  }
  return isConversationWorkV1({ version: 1, attemptId: value.attemptId, tools, ...(commands.length ? { commands } : {}),
    ...(value.webSearches !== undefined ? { webSearches: value.webSearches } : {}),
    ...(value.webCitationMarkers !== undefined ? { webCitationMarkers: value.webCitationMarkers } : {}),
    ...(value.changeSet !== undefined ? { changeSet: value.changeSet } : {}) });
}

const hasDetails = (card: SavedConversationWork) => card.tools.length > 0 || !!card.changeSet || !!card.commandWork || !!card.webSearches?.length;

export function chatWorkChangeSetForGrants(card: SavedConversationWork, grants: ReadonlySet<string>) {
  if (card.contentGrantIds?.every(id => grants.has(id))) return card.changeSet;
}

function withoutRevokedGrants(card: SavedConversationWork, grants: ReadonlySet<string>): SavedConversationWork {
  let retained = card;
  if (card.changeSet && !chatWorkChangeSetForGrants(card, grants)) {
    const { changeSet: _changeSet, contentGrantIds: _grantIds, ...rest } = card;
    retained = rest;
  }
  if (!card.tools.some(tool => tool.file && !grants.has(tool.file.ref.root))) return retained;
  const tools = card.tools.flatMap(tool => {
    if (!tool.file || grants.has(tool.file.ref.root)) return [tool];
    return tool.query ? [{ endSeq: tool.endSeq, query: tool.query }] : [];
  });
  return { ...retained, tools };
}

/** This archive is outside NeutralMsg/history and diagnostics. An older Core can still read the conversation. */
export class WorkspaceChatWorkStore {
  private readonly state: WorkspaceJsonState<WorkArchive>;

  constructor(storage: WorkspaceResourceStorage, agentId: string, sessionId: string) {
    if (!isWorkspaceAgentId(agentId) || sessionId !== agentId.slice(3)) throw new Error("Invalid local chat work owner");
    this.state = new WorkspaceJsonState<WorkArchive>(storage, `conversation-work-${sessionId}.json`, value => {
      if (!plain(value) || !exact(value, ["revision", "generation", "agentId", "sessionId", "cards"]) || !positive(value.revision)
        || value.agentId !== agentId || value.sessionId !== sessionId
        || !sameWorkspaceResourceBinding(value.generation as WorkspaceResourceBinding, this.state.binding())
        || !Array.isArray(value.cards) || value.cards.length > MAX_SAVED_CARDS || !value.cards.every(parseCard)
        || new Set(value.cards.map(row => row.attemptId)).size !== value.cards.length) throw new Error("Invalid local chat work archive");
      return value as unknown as WorkArchive;
    }, () => ({ revision: 0, generation: this.state.binding(), agentId, sessionId, cards: [] }), MAX_CONVERSATION_WORK_BYTES);
  }

  read(attemptId: string, history: readonly NeutralMsg[]): SavedConversationWork | undefined {
    const card = this.state.read().cards.find(row => row.attemptId === attemptId);
    return card && matchesReply(card, history) ? card : undefined;
  }

  save(card: SavedConversationWork, history: readonly NeutralMsg[], currentGrantIds: readonly string[]): void {
    if (!parseCard(card) || !matchesReply(card, history) || !hasDetails(card)) return;
    const state = this.state.read();
    const grants = new Set(currentGrantIds);
    const cards = [...state.cards.filter(row => row.attemptId !== card.attemptId && matchesReply(row, history)), card]
      .map(row => withoutRevokedGrants(row, grants))
      .filter(hasDetails).slice(-MAX_SAVED_CARDS);
    let available = MAX_CONVERSATION_WORK_BYTES - 4096;
    let start = cards.length;
    while (start > 0) {
      available -= Buffer.byteLength(JSON.stringify(cards[start - 1])) + 1;
      if (available < 0) break;
      start--;
    }
    this.state.update(state.revision, current => ({ ...current, cards: cards.slice(start) }));
  }

  pruneRevokedGrants(currentGrantIds: readonly string[]): void {
    const current = this.state.read();
    const grants = new Set(currentGrantIds);
    const cards = current.cards.map(card => withoutRevokedGrants(card, grants)).filter(hasDetails);
    if (cards.length === current.cards.length && cards.every((card, index) => card === current.cards[index])) return;
    this.state.update(current.revision, value => ({ ...value, cards }));
  }

  clear(): void { this.state.remove(); }
}
