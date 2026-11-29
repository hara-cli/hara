import { posix, win32 } from "node:path";

export class WorkspaceFolderReadAccessDenied extends Error {
  readonly code = "HARA_FOLDER_AUTHORIZATION_REQUIRED";
  constructor(message = "Workspace file path is outside the granted safe project. I don’t have permission to read that folder. To read it, I need authorization for that folder.") {
    super(message);
  }
}

const WINDOWS_ABSOLUTE = /^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i;
const POSIX_ABSOLUTE = /^\/(?!\/)/;
const CLAUSE_BREAK = /[.,;!?，。；！？\r\n]|\band\s+(?:then|also)\b|\b(?:and|but)\s+(?=(?:(?:independently|separately)\s+)?(?:find|look up|search|read|check|consult|use)\b)|\b(?:separately|also)\b|另外|另查|另行/iu;
const READ_REQUEST = /\b(?:read|review|inspect|scan|check|search|summari[sz]e|look (?:at|in|through))\b|讀|读|查看|檢視|检视|掃描|扫描|整理|核對|核对/iu;
const CONTENT_LINK = /^(?:inside\b|in (?:it|there|that (?:folder|directory))\b|it contains\b|裡面|里面|內有|内有|其中)/iu;
const EXCLUSION = /\b(?:leave\b.*\balone|don['’]t|do not|ignore|skip)\b|別|别|不要|不用|無須|无需|略過|略过/iu;
const FOLDER_WITHDRAWAL = /\b(?:(?:do not|don['’]t|stop)\s+(?:read(?:ing)?|open(?:ing)?|inspect(?:ing)?|us(?:e|ing)|access(?:ing)?)|ignore|forget|skip)\s+(?:it|(?:that|this|the)\s+(?:folder|directory|path))\b|(?:不要|不用|別|别|停止|忽略|略過|略过)(?:再)?(?:讀取|读取|讀|读|查看|開啟|打开|存取|访问)?(?:這個|这个|那個|那个|該|该)?(?:資料夾|文件夹|目錄|目录|路徑|路径)/iu;
const OTHER_MEMORY_SOURCE = /\b(?:workspace|hara|shared|private)\s+(?:memory|memories|notes)\b|(?:工作區|工作区|工作空間|工作空间|共享|私人)(?:的)?(?:記憶|记忆|筆記|笔记)/giu;
const ENGLISH_MEMORY_EXCLUSION = /^\s*(?:(?:please|you|this time)\s+)*(?:skip|ignore|(?:(?:don['’]t|do not)\s+(?:(?:need|have) to\s+)?|no need to\s+)(?:search|read|consult|check|use|refer to|look (?:in|at|through))(?:\s+(?:in|through))?)(?:\s+(?:both|either|the))*\s*$/iu;
const CHINESE_MEMORY_EXCLUSION = /^\s*(?:請|请|這次|这次|本次)*(?:略過|略过|忽略|(?:別|别|不要|不用|無須|无需|不必)(?:去)?(?:查找|搜尋|搜索|讀取|读取|查看|檢視|检视|使用|參考|参考|查|讀|读))\s*$/u;
const COORDINATED_MEMORY_SOURCES = /^\s*(?:(?:and|or|nor)(?:\s+the)?\b|或|和|以及|及|與|与)\s*$/iu;
const REPLACEMENT_BREAK = /[.;!?。；！？\r\n]|(?:\b(?:and|but)\s+(?:(?:then|still|also)\s+)?|,\s*(?:then|still|also)\s+)(?=(?:instead|only|just|use|search|check|consult|read|open|inspect)\b)|[，,]\s*(?:再|仍要|還要|还要|並且?|并且?|也)(?=讀|读|查看|檢視|检视|從|从)/iu;
const QUOTED_TEXT = /"[^"\r\n]*"|(?<![\p{L}\p{N}])'[^'\r\n]*'(?![\p{L}\p{N}])|“[^”\r\n]*”|‘[^’\r\n]*’|「[^」\r\n]*」|『[^』\r\n]*』|\x60[^\x60\r\n]*\x60/gu;
const EMPHASIS = /(\*{1,3}|_{1,3})(\S(?:[^\r\n]*?\S)?)\1/gu;
const PREVIOUS_FOLDER = /\b(?:that|this|the|original|same)\s+(?:(?:original|same)\s+)?(?:folder|directory|path)\b|(?:原(?:來|来)?的?|該|该|這個|这个|那個|那个)(?:資料夾|文件夹|目錄|目录|路徑|路径)/iu;
const FOLDER_AS_SOURCE = /\b(?:from|inside|in|through|within|read|review|open|inspect|scan|check|search)\s*$|(?:從|从|在|讀取|读取|讀|读|查看|檢視|检视|掃描|扫描|打開|打开|開啟|开启)\s*$/iu;
const FRONTED_FOLDER_SOURCE = /(?:^|[，,:：])\s*(?:(?:please|then|next|now|still|instead)(?:\s*,\s*|\s+)|(?:請|请|還是|还是|然後|然后|接著|接着|再|仍|改)\s*)*(?:from|inside|in|through|within|從|从|在)\s*$/iu;
const READ_AFTER_SOURCE = /^\s*(?:[，,:：]\s*)?(?:(?:please\s+)?(?:read|review|inspect|scan|check|search|open|look)\b|(?:請|请)?(?:讀|读|查看|檢視|检视|掃描|扫描|整理|核對|核对|開啟|开启|打開|打开))/iu;
const CURRENT_MESSAGE_ATTACHMENT = /\battached\s+to\s+(?:this|my)\s+message\b|(?:本|此|這|这)(?:則|则|條|条|封)?(?:訊息|信息|消息)(?:裡|里|中)?(?:的附件|(?:所)?附(?:上|帶|带)?的)/iu;
const PURPOSE_CLAUSE = /\bto\s+(?:verify|check|confirm|see|compare|find|learn|determine|know)\b|\b(?:and|then)\s+(?:compare|cross-check)\b|\b(?:against|for comparison with|so\s+(?:that|we|I))\b|以便|用來|用来|為了|为了|[，,]\s*(?:並|并|再)(?:與|与|和|跟)(?=[^。；]*(?:比對|比对|比較|比较|核對|核对))/iu;
const MEMORY_AS_SOURCE = /\b(?:from|in|inside|within|via|through|using|use|search|read|check|consult)\s+(?:the\s+)?$|(?:來源|来源|從|从|在|使用|用|尋找|寻找|搜尋|搜索|讀取|读取|查|讀|读|查看)\s*$/iu;
const MEMORY_SOURCE_FRAMING = /^\s*(?:(?:please|actually)(?:,\s*|\s+))*based\s+(?:solely\s+)?on\s+(?:only\s+)?$|^\s*(?:(?:這次|这次|本次|請|请|只|僅|仅)\s*)*(?:根據|根据|基於|基于)\s*$/iu;
const MEMORY_FRAME_END = /^\s*(?:(?:alone|only|exclusively)\b\s*|(?:就好|即可)\s*)?(?:[，,:：]|$)/iu;
const MEMORY_SOURCE_COMPLEMENT = /^\s*(?:作為|作为|為|为)(?:(?:唯一|主要|優先|优先)\s*)?(?:依據|依据|來源|来源|[準准](?=\s*(?:[，,:：]|$)))/u;
const ENGLISH_MEMORY_ACTION = /^(?:(?:actually|please|instead|just|only)(?:\s*,\s*|\s+)|no,\s*)*(?:use|search|read|check|consult|look (?:in|through))(?:\s+(?:only|the))*$/iu;
const INSTEAD_OF_FOLDER = /^instead(?:\s+of\s+(?:reading\s+)?(?:it|(?:that|this|the)\s+(?:folder|directory|path)))?$/iu;
const ALL_REQUESTED_TOPICS = /^for\s+(?:both(?:\s+(?:of\s+)?(?:the\s+|those\s+|these\s+)?(?:topics|items|questions))?|all\s+(?:(?:the|those|these)\s+)?(?:topics|items|questions))(?:\s+(instead))?$/iu;
const CHINESE_MEMORY_SWITCH = /^(?:(?:其實|其实|還是|还是|那就|這次|这次|請|请)\s*[，,]?\s*)*(?:只)?(?:改(?:用|查|看|讀|读)|換成|换成|只用|只查)$/u;
const CHINESE_SWITCH_SCOPE = /^(?:(?:查|搜尋|搜索|找|回答|處理|处理)(?:(?:這|这|那)?[兩两][項项]|(?:這|这|那)[些幾几](?:主題|主题|項目|项目)|全部))?(?:就好|即可|就行)?$/u;

function replacesFolderWithMemory(clause: string): boolean {
  const [source] = clause.matchAll(OTHER_MEMORY_SOURCE);
  if (!source) return false;
  const before = clause.slice(0, source.index).trim();
  const after = clause.slice(source.index + source[0].length).trim();
  if (CHINESE_MEMORY_SWITCH.test(before)) return CHINESE_SWITCH_SCOPE.test(after);
  if (!ENGLISH_MEMORY_ACTION.test(before)) return false;
  if (INSTEAD_OF_FOLDER.test(after)) return true;
  const allTopics = after.match(ALL_REQUESTED_TOPICS);
  return Boolean(allTopics?.[1] || ((!after || allTopics) && /\b(?:instead|just|only)\b/iu.test(before)));
}

function continuesFolderRead(clause: string): boolean {
  const folder = clause.match(PREVIOUS_FOLDER);
  if (folder?.index === undefined || EXCLUSION.test(clause)) return false;
  const beforeFolder = clause.slice(0, folder.index);
  if (!FOLDER_AS_SOURCE.test(beforeFolder) || explicitlyUsesMemory(beforeFolder)) return false;
  // A memory source can follow the object being read. A memory-related
  // purpose or a named export file does not change the source of the read.
  const [afterFolder] = clause.slice(folder.index + folder[0].length).split(PURPOSE_CLAUSE);
  if (!READ_REQUEST.test(beforeFolder) && !/\b(?:open|still\s+(?:need|want))\b/iu.test(beforeFolder)
    && !(FRONTED_FOLDER_SOURCE.test(beforeFolder) && READ_AFTER_SOURCE.test(afterFolder)
      && !CURRENT_MESSAGE_ATTACHMENT.test(afterFolder))) return false;
  return !explicitlyUsesMemory(afterFolder);
}

function explicitlyUsesMemory(text: string): boolean {
  for (const source of text.matchAll(OTHER_MEMORY_SOURCE)) {
    const prefix = text.slice(0, source.index);
    const suffix = text.slice(source.index + source[0].length);
    if (MEMORY_AS_SOURCE.test(prefix)) return true;
    if (MEMORY_SOURCE_FRAMING.test(prefix) && MEMORY_FRAME_END.test(suffix)) return true;
    if (/[以把將将]\s*$/u.test(prefix) && MEMORY_SOURCE_COMPLEMENT.test(suffix)) return true;
  }
  return false;
}

function preserveSourceName(quoted: string): string {
  const name = quoted.slice(1, -1).replace(EMPHASIS, "$2").trim();
  // An exact source label may be quoted. Other quoted text is literal and
  // must not contribute new source instructions or clause boundaries.
  return name.match(OTHER_MEMORY_SOURCE)?.[0] === name || name.match(PREVIOUS_FOLDER)?.[0] === name ? ` ${name} ` : " ";
}

function outsideFolder(message: string, roots: readonly string[]) {
  const paths: { path: string; start: number; end: number }[] = [];
  // A URI may include CJK punctuation. A run-on sentence only ends it when the
  // punctuation introduces an explicit read instruction with a path label.
  const references = /[a-z][a-z0-9+.-]*:\/\/(?:(?![。；！？](?:請|请)?(?:讀取|读取|閱讀|阅读|查看|檢視|检视|掃描|扫描|整理|核對|核对)[：:])\S)+|\x60([^\x60\r\n]+)\x60|"([^"\r\n]+)"|'([^'\r\n]+)'|「([^」\r\n]+)」|『([^』\r\n]+)』|“([^”\r\n]+)”|‘([^’\r\n]+)’|(?:^|[\s(（[【,:;!?，。；：！？、])((?:[a-z]:[\\/]|\\\\|\/(?!\/))[^\s\x60"'<>|,:;!?()[\]{}，。；：！？、）】「」『』“”‘’]*)/giu;
  for (const match of message.matchAll(references)) {
    const bare = match[8];
    // A bare path can end a sentence. Quoted paths preserve punctuation verbatim.
    const path = bare ? bare.replace(/(?<=[^./\\])\.+$/u, "") : match.slice(1, 8).find(Boolean);
    if (!path || (!WINDOWS_ABSOLUTE.test(path) && !POSIX_ABSOLUTE.test(path))) continue;
    // An unquoted /word can be a Hara command or a flag.
    if (bare && path.startsWith("/") && !path.slice(1).includes("/")) continue;
    if (paths.length) return;
    const start = match.index + (bare ? match[0].length - bare.length : 0);
    paths.push({ path, start, end: start + (bare ? path.length : match[0].length) });
  }
  const [reference] = paths;
  if (!reference) return;
  const { path } = reference;
  const absolute = WINDOWS_ABSOLUTE.test(path) ? WINDOWS_ABSOLUTE : POSIX_ABSOLUTE;
  const pathsForPlatform = absolute === WINDOWS_ABSOLUTE ? win32 : posix;
  const inScope = roots.some(root => {
    if (!absolute.test(root)) return false;
    const tail = pathsForPlatform.relative(root, path);
    return !pathsForPlatform.isAbsolute(tail) && tail !== ".." && !tail.startsWith(".." + pathsForPlatform.sep);
  });
  if (!inScope) return reference;
}

/** Provenance only: return the one unambiguous path in the actual user message. */
export function workspaceFolderPathMentioned(message: string): string | undefined {
  return outsideFolder(message, [])?.path;
}

/** Lexical only. This check neither accesses the path nor grants access. */
export function workspaceFolderOutsideRoots(message: string, roots: readonly string[]): boolean {
  return Boolean(outsideFolder(message, roots));
}

const topicTerms = (text: string) => text.normalize("NFKC").toLowerCase()
  .match(/[a-z0-9][a-z0-9_-]{2,}|\p{Script=Han}{2,}/gu) ?? [];
const GENERIC_TOPICS = new Set(["and", "the", "for", "with", "from", "about", "read", "file", "files", "folder",
  "directory", "project", "work", "memory", "notes", "note", "資料夾", "文件夹", "工作目錄", "工作目录",
  "記憶", "记忆", "筆記", "笔记", "資料", "资料"]);

/** Recognize an explicit read request for a folder outside the admitted roots. A memory result
 * gets a folder hint only when its query can be attributed to that same folder. */
export function workspaceFolderReadRequest(message: string, roots: readonly string[]): {
  matchesMemoryQuery?: (query: string) => boolean;
} | undefined {
  const reference = outsideFolder(message, roots);
  if (!reference) return;
  const before = message.slice(0, reference.start).split(CLAUSE_BREAK);
  const afterPath = message.slice(reference.end);
  const [after, following = "", ...remaining] = afterPath.split(CLAUSE_BREAK);
  const direct = (before.pop() ?? "") + " " + after;
  const linked = CONTENT_LINK.test(following.trimStart()) ? following : "";
  if (EXCLUSION.test(direct) || EXCLUSION.test(linked) || (!READ_REQUEST.test(direct) && !linked)) return;
  // Keep words such as "separately" when checking for a replacement. They
  // qualify the memory request without taking back the folder request.
  // An explicit instruction to finish work from the original folder takes
  // precedence over an earlier change of source for some topics.
  let withdrawn = false;
  const unquoted = afterPath.replace(QUOTED_TEXT, preserveSourceName).replace(EMPHASIS, "$2");
  for (const [index, clause] of unquoted.split(REPLACEMENT_BREAK).entries()) {
    if (FOLDER_WITHDRAWAL.test(clause) || (index > 0 && replacesFolderWithMemory(clause))) withdrawn = true;
    else if (index > 0 && continuesFolderRead(clause)) withdrawn = false;
  }
  if (withdrawn) return;
  // A separate memory source does not cancel the folder request. It does leave the source
  // of each memory query unclear, even when the words match the folder topics.
  if ([...before, linked ? "" : following, ...remaining].some(clause => {
    const sources = [...clause.matchAll(OTHER_MEMORY_SOURCE)];
    if (!sources.length) return false;
    const prefix = clause.slice(0, sources[0].index);
    if (!ENGLISH_MEMORY_EXCLUSION.test(prefix) && !CHINESE_MEMORY_EXCLUSION.test(prefix)) return true;
    // A single exclusion can cover a list of sources. Any intervening request
    // or uncertain linkage leaves the ordinary lookup gate in charge.
    return sources.slice(1).some((source, index) => {
      const previous = sources[index];
      return !COORDINATED_MEMORY_SOURCES.test(clause.slice(previous.index + previous[0].length, source.index));
    });
  })) return {};
  const scope = (direct + " " + linked).normalize("NFKC").toLowerCase();
  const scopedTerms = new Set(topicTerms(scope));
  return { matchesMemoryQuery(query) {
    if (query.trim() === reference.path) return true;
    const terms = topicTerms(query).filter(term => !GENERIC_TOPICS.has(term));
    return terms.length > 0 && terms.every(term => scopedTerms.has(term) || (/\p{Script=Han}/u.test(term) && scope.includes(term)));
  } };
}
