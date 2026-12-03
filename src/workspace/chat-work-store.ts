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
    ...(Object.hasOwn(value, "changeSet") ? ["changeSet"] : [])])
    || !workUuid(value.runId) || !positive(value.agentEpoch) || !plain(value.reply) || !exact(value.reply, ["historyIndex", "digest"])
    || typeof value.reply.historyIndex !== "number" || !Number.isSafeInteger(value.reply.historyIndex)
    || value.reply.historyIndex < 0 || value.reply.historyIndex >= 4000 || !workDigest(value.reply.digest)
    || !Array.isArray(value.tools) || value.tools.length > 256) return false;
  const tools = [];
  for (const row of value.tools) {
    if (!plain(row) || !exact(row, ["endSeq", ...(Object.hasOwn(row, "file") ? ["file"] : []), ...(Object.hasOwn(row, "query") ? ["query"] : [])])
      || row.file !== undefined && !isWorkFileLinkProof(row.file)) return false;
    tools.push({ endSeq: row.endSeq, ...(row.file ? { ref: row.file.ref } : {}), ...(row.query !== undefined ? { query: row.query } : {}) });
  }
  return isConversationWorkV1({ version: 1, attemptId: value.attemptId, tools, ...(value.changeSet !== undefined ? { changeSet: value.changeSet } : {}) });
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

  save(card: SavedConversationWork, history: readonly NeutralMsg[]): void {
    if (!parseCard(card) || !matchesReply(card, history) || !card.tools.length && !card.changeSet) return;
    const state = this.state.read();
    const cards = state.cards.filter(row => row.attemptId !== card.attemptId && matchesReply(row, history)).slice(-(MAX_SAVED_CARDS - 1));
    cards.push(card);
    let available = MAX_CONVERSATION_WORK_BYTES - 4096;
    let start = cards.length;
    while (start > 0) {
      available -= Buffer.byteLength(JSON.stringify(cards[start - 1])) + 1;
      if (available < 0) break;
      start--;
    }
    this.state.update(state.revision, current => ({ ...current, cards: cards.slice(start) }));
  }

  removeGrant(grantId: string): void {
    const current = this.state.read();
    if (!current.cards.some(card => card.tools.some(tool => tool.file?.ref.root === grantId))) return;
    const cards = current.cards.map(card => ({ ...card, tools: card.tools.filter(tool => tool.file?.ref.root !== grantId) }))
      .filter(card => card.tools.length || card.changeSet);
    this.state.update(current.revision, value => ({ ...value, cards }));
  }

  clear(): void { this.state.remove(); }
}
