import { createHash } from "node:crypto";
import type { NeutralMsg } from "../providers/types.js";
import { exact, plain } from "./local-state.js";

const MAX_MESSAGE_CHARS = 64 * 1024;
const MAX_CANDIDATES = 24;
const SHA256 = /^[a-f0-9]{64}$/u;
const COMPONENT = /^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_. -]*$/u;

export interface WorkspaceFileLinkMessageRef { historyIndex: number; digest: string }
/** Constructed by the Host only. Native registered links carry the saved reply's digest. */
export interface WorkspaceWorkCardLinkRef { attemptId: string; kind: "tool"; index: number; digest: string }
export type WorkspaceFileLinkSource = WorkspaceFileLinkMessageRef | WorkspaceWorkCardLinkRef;
export interface WorkspaceFileLinkCandidate {
  path: string;
  line: number;
  /** UTF-16 offsets in the exact persisted text. */
  start: number;
  end: number;
}

export function workspaceFileLinkPathComponents(path: string): string[] | undefined {
  if (!path || path.length > 512) return;
  const components = (path.startsWith("/") ? path.slice(1) : path).split("/");
  if (components.length > 32 || components.some(part => !COMPONENT.test(part) || /[. ]$/u.test(part))) return;
  return components;
}

function savedAssistantText(history: readonly NeutralMsg[], index: number): string | undefined {
  if (!Number.isSafeInteger(index) || index < 0) return;
  const message = history[index];
  if (message?.role === "assistant" && message.toolUses.length === 0 && message.text && message.text.length <= MAX_MESSAGE_CHARS) return message.text;
}

const messageDigest = (body: string) => createHash("sha256").update(JSON.stringify(body)).digest("hex");

export function workspaceFileLinkMessageRef(history: readonly NeutralMsg[], historyIndex: number): WorkspaceFileLinkMessageRef | undefined {
  const body = savedAssistantText(history, historyIndex);
  if (body !== undefined) return { historyIndex, digest: messageDigest(body) };
}

/** Only parse the saved row selected by the Host. HTML, links and ambiguous Markdown fall back to literal text. */
export function workspaceSavedFileLinkCandidates(history: readonly NeutralMsg[], source: unknown): WorkspaceFileLinkCandidate[] {
  if (!plain(source) || !exact(source, ["historyIndex", "digest"]) || typeof source.historyIndex !== "number"
    || typeof source.digest !== "string" || !SHA256.test(source.digest)) return [];
  const body = savedAssistantText(history, source.historyIndex);
  if (body === undefined || messageDigest(body) !== source.digest) return [];

  const candidates: WorkspaceFileLinkCandidate[] = [];
  let fence: string | undefined;
  const collect = (token: string, start: number) => {
    if (candidates.length >= MAX_CANDIDATES) return;
    const match = /^(.+):([1-9][0-9]{0,5}|1000000)$/u.exec(token);
    if (match && workspaceFileLinkPathComponents(match[1]!)) {
      candidates.push({ path: match[1]!, line: Number(match[2]), start, end: start + token.length });
    }
  };

  for (const row of body.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/gu)) {
    const line = row[1]!;
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (delimiter && delimiter[1]![0] === fence[0] && delimiter[1]!.length >= fence.length && !delimiter[2]!.trim()) fence = undefined;
      continue;
    }
    if (delimiter) {
      if (delimiter[1]![0] === "`" && delimiter[2]!.includes("`")) return [];
      fence = delimiter[1]!;
      continue;
    }
    // Plain text and complete single-backtick spans only. A multiline link, an unclosed
    // code span or a container with a nested fence must never donate an apparent path.
    if (/[<>\[\]\\]/u.test(line) || /``|~~~/u.test(line)) return [];
    if (/^(?: {4}| {0,3}\t)/u.test(line)) continue;
    const fragments = line.split("`");
    if (fragments.length % 2 === 0) return [];
    let start = row.index!;
    for (const [index, fragment] of fragments.entries()) {
      if (index % 2 === 1) collect(fragment, start);
      else for (const token of fragment.matchAll(/[^\s，。；！？、]+/gu)) {
        const value = token[0].replace(/[.,;!?]+$/u, "");
        const wrapped = value.startsWith("(") && value.endsWith(")");
        collect(wrapped ? value.slice(1, -1) : value, start + token.index! + Number(wrapped));
      }
      start += fragment.length + 1;
    }
  }
  return candidates;
}
