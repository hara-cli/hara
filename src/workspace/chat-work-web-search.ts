import { stripVTControlCharacters } from "node:util";
import { redactKnownSecrets } from "../security/secrets.js";
import { exact, plain } from "./local-state.js";
import type { RuntimeStageReport } from "./runtime-stage-events.js";
import { WORKSPACE_CHAT_WORK_HIDDEN } from "./chat-work-commands.js";

export const WORKSPACE_LIVE_WEB_SEARCH_CAPABILITY = "workspace.live-trace.web-search.v1";
export const WORKSPACE_CHAT_WORK_WEB_SEARCH_CAPABILITY = "workspace.chat-work.web-search.v1";

export const MAX_WEB_SEARCH_STEPS = 16;
export const MAX_WEB_SOURCES_PER_STEP = 8;
export const MAX_WEB_SOURCES_PER_ATTEMPT = 32;
export const MAX_WEB_URL_CHARS = 512;
export const MAX_WEB_DOMAIN_CHARS = 128;
export const MAX_WEB_TITLE_CHARS = 120;
export const MAX_WEB_QUERY_CHARS = 80;
const MAX_RAW_URL_CHARS = 2048;
const MAX_RAW_TEXT_CHARS = 4096;

const CONTROL = /[\p{Cc}\p{Cf}\p{Cs}]/gu;
const RAW_ESC = /[\x1b\x90\x9b\x9d]/u;

const CREDENTIAL_PARAM_NAME =
  /^(?:x-amz-[a-z0-9-]+|x-goog-[a-z0-9-]+|signature|sig|se|sv|sp|sr|st|spr|ske|skt|skv|skoid|sktid|access[-_]?token|id[-_]?token|refresh[-_]?token|jwt|assertion|ticket|api[-_]?key|apikey|token|key|secret|client[-_]?secret|pass(?:word|wd)?|pwd|auth(?:orization)?|code|session(?:[-_]?id)?|cookie|credentials?|private[-_]?key|webhook[-_]?secret|bearer)$/iu;

const CREDENTIAL_VALUE_PATTERN =
  /(?:\b(?:sk[-_][A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|A(?:KIA|SIA)[0-9A-Z]{16})\b|\bBearer\s+[A-Za-z0-9._~+/=-]{8,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|(?:^|[\s"'&;?])(?:api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|password|passwd|secret|token|authorization)\s*[:=]\s*[^\s"'&;]{4,})/iu;

export interface WorkWebSource {
  url: string;
  domain: string;
  title: string;
}

export interface WorkWebSearchStep {
  seq: number;
  query: string;
  sources: WorkWebSource[];
  hiddenSources?: number;
  truncated?: true;
}

export type SanitizeWebSourceResult =
  | { ok: true; source: WorkWebSource }
  | { ok: false; hidden: boolean };

const codePoints = (value: string) => Array.from(value);

function cleanSingleLine(raw: string, maxRaw = MAX_RAW_TEXT_CHARS): string | undefined {
  if (typeof raw !== "string" || raw.length > maxRaw) return;
  const stripped = stripVTControlCharacters(raw);
  if (RAW_ESC.test(stripped)) return;
  return stripped.replace(CONTROL, " ").replace(/\s+/gu, " ").trim();
}

function hasSecret(value: string, knownSecrets: readonly (string | undefined)[]): boolean {
  const nfkc = value.normalize("NFKC");
  for (const candidate of [value, nfkc]) {
    if (CREDENTIAL_VALUE_PATTERN.test(candidate)) return true;
    if (redactKnownSecrets(candidate, knownSecrets).redactions.length > 0) return true;
  }
  return false;
}

function isBlockedIpv4(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true; // multicast / reserved
  return false;
}

export function isBlockedWebHost(rawHostname: string): boolean {
  if (!rawHostname || rawHostname.length > MAX_WEB_DOMAIN_CHARS || /[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(rawHostname)) return true;
  const unbracketed = rawHostname.startsWith("[") && rawHostname.endsWith("]")
    ? rawHostname.slice(1, -1)
    : rawHostname;
  const host = unbracketed.toLowerCase().replace(/\.+$/u, "");
  if (!host) return true;

  // IPv6 literals
  if (host.includes(":")) {
    if (host === "::" || host === "::1") return true;
    // IPv4-mapped IPv6: dotted (::ffff:127.0.0.1) or hex (::ffff:7f00:1 as normalized by WHATWG URL)
    const mappedDotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
    if (mappedDotted) {
      return isBlockedIpv4(Number(mappedDotted[1]), Number(mappedDotted[2]), Number(mappedDotted[3]), Number(mappedDotted[4]));
    }
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(host);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1]!, 16), lo = parseInt(mappedHex[2]!, 16);
      return isBlockedIpv4((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
    }
    const firstGroup = host.split(":", 1)[0] || "0";
    if (/^[0-9a-f]{1,4}$/u.test(firstGroup)) {
      const val = parseInt(firstGroup, 16);
      if ((val & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
      if ((val & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((val & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    }
    return false;
  }

  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;

  // IPv4 dotted-quad
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (ipv4) {
    return isBlockedIpv4(Number(ipv4[1]), Number(ipv4[2]), Number(ipv4[3]), Number(ipv4[4]));
  }

  // Must have at least one dot and not be purely numeric
  if (!host.includes(".") || /^\d+$/u.test(host)) return true;
  return false;
}

function decodeStrict(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/**
 * Sanitize a search query for live-trace and chat-work display.
 * Any suspected credential or secret replaces the entire query with WORKSPACE_CHAT_WORK_HIDDEN.
 */
export function sanitizeWebQuery(raw: unknown, knownSecrets: readonly (string | undefined)[] = []): string | undefined {
  if (typeof raw !== "string") return undefined;
  const line = cleanSingleLine(raw);
  if (!line) return undefined;
  if (hasSecret(raw, knownSecrets) || hasSecret(line, knownSecrets)) return WORKSPACE_CHAT_WORK_HIDDEN;
  const chars = codePoints(line);
  return chars.length <= MAX_WEB_QUERY_CHARS
    ? line
    : chars.slice(0, MAX_WEB_QUERY_CHARS - 1).join("").trimEnd() + "…";
}

/**
 * Validate and sanitize a web citation source (domain + title + https URL only).
 * Policy (hara:1.2 M3): if ANY part of the URL carries a suspected credential or signing
 * parameter, DROP the entire source (hidden: true) rather than rewriting or stripping params.
 */
export function sanitizeWebSource(
  rawUrl: unknown,
  rawTitle: unknown,
  knownSecrets: readonly (string | undefined)[] = [],
): SanitizeWebSourceResult {
  if (typeof rawUrl !== "string") return { ok: false, hidden: false };
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_RAW_URL_CHARS || /[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(trimmed)) {
    return { ok: false, hidden: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, hidden: false };
  }
  if (parsed.protocol !== "https:") return { ok: false, hidden: false };
  if (parsed.username || parsed.password) return { ok: false, hidden: true };

  const domain = parsed.hostname.toLowerCase();
  if (isBlockedWebHost(domain)) return { ok: false, hidden: false };

  // Decode and inspect pathname & hash for embedded credentials
  const decodedPath = decodeStrict(parsed.pathname);
  const decodedHash = decodeStrict(parsed.hash);
  if (decodedPath === undefined || decodedHash === undefined) return { ok: false, hidden: true };
  if (hasSecret(parsed.pathname, knownSecrets) || hasSecret(decodedPath, knownSecrets)
    || hasSecret(parsed.hash, knownSecrets) || hasSecret(decodedHash, knownSecrets)) {
    return { ok: false, hidden: true };
  }

  // Inspect query parameters: drop entire source on signing/credential param names or secret values
  const paramNames: string[] = [];
  for (const [rawKey, rawVal] of parsed.searchParams.entries()) {
    const keyLower = rawKey.toLowerCase();
    paramNames.push(keyLower);
    if (CREDENTIAL_PARAM_NAME.test(keyLower)) return { ok: false, hidden: true };
    const decodedVal = decodeStrict(rawVal);
    if (decodedVal === undefined) return { ok: false, hidden: true };
    if (hasSecret(rawVal, knownSecrets) || hasSecret(decodedVal, knownSecrets)) {
      return { ok: false, hidden: true };
    }
  }
  // `expires` paired with signing/auth params (e.g., S3 v2 / custom signed URLs)
  if (paramNames.includes("expires") && paramNames.some(k => /(?:sig|sign|token|key|auth|policy|awsaccesskeyid)/iu.test(k))) {
    return { ok: false, hidden: true };
  }

  const normalizedUrl = parsed.toString();
  if (normalizedUrl.length > MAX_WEB_URL_CHARS) return { ok: false, hidden: false };

  const cleanTitle = typeof rawTitle === "string" ? cleanSingleLine(rawTitle) : undefined;
  let title = domain;
  if (cleanTitle && !hasSecret(cleanTitle, knownSecrets)) {
    const chars = codePoints(cleanTitle);
    title = chars.length <= MAX_WEB_TITLE_CHARS
      ? cleanTitle
      : chars.slice(0, MAX_WEB_TITLE_CHARS - 1).join("").trimEnd() + "…";
  }

  return { ok: true, source: { url: normalizedUrl, domain, title } };
}

export function isWorkWebSource(value: unknown): value is WorkWebSource {
  if (!plain(value) || !exact(value, ["url", "domain", "title"])) return false;
  if (typeof value.url !== "string" || typeof value.domain !== "string" || typeof value.title !== "string") return false;
  if (!value.url || value.url.length > MAX_WEB_URL_CHARS || !value.domain || value.domain.length > MAX_WEB_DOMAIN_CHARS) return false;
  if (!value.title || codePoints(value.title).length > MAX_WEB_TITLE_CHARS || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value.title)) return false;
  const checked = sanitizeWebSource(value.url, value.title);
  return checked.ok && checked.source.url === value.url && checked.source.domain === value.domain;
}

export function isWorkWebSearchStep(value: unknown): value is WorkWebSearchStep {
  if (!plain(value)) return false;
  const optional = ["hiddenSources", "truncated"].filter(key => Object.hasOwn(value, key));
  if (!exact(value, ["seq", "query", "sources", ...optional])) return false;
  if (typeof value.seq !== "number" || !Number.isSafeInteger(value.seq) || value.seq <= 0 || value.seq > 1_000_000) return false;
  if (typeof value.query !== "string" || !value.query) return false;
  if (value.query !== WORKSPACE_CHAT_WORK_HIDDEN && (codePoints(value.query).length > MAX_WEB_QUERY_CHARS || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value.query))) {
    return false;
  }
  if (!Array.isArray(value.sources) || value.sources.length > MAX_WEB_SOURCES_PER_STEP) return false;
  const seen = new Set<string>();
  for (const row of value.sources) {
    if (!isWorkWebSource(row) || seen.has(row.url)) return false;
    seen.add(row.url);
  }
  if (Object.hasOwn(value, "hiddenSources")) {
    if (typeof value.hiddenSources !== "number" || !Number.isSafeInteger(value.hiddenSources)
      || value.hiddenSources <= 0 || value.hiddenSources > 1000) return false;
  }
  if (Object.hasOwn(value, "truncated") && value.truncated !== true) return false;
  return true;
}

export function isWorkWebSearchList(value: unknown): value is WorkWebSearchStep[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_WEB_SEARCH_STEPS) return false;
  let totalSources = 0;
  let previousSeq = 0;
  for (const step of value) {
    if (!isWorkWebSearchStep(step) || step.seq <= previousSeq) return false;
    previousSeq = step.seq;
    totalSources += step.sources.length;
    if (totalSources > MAX_WEB_SOURCES_PER_ATTEMPT) return false;
  }
  return true;
}

/** Verify that a persisted web search step corresponds to an observed web_search tool_call in the report. */
export function workWebSearchEndsInReport(step: WorkWebSearchStep, report: RuntimeStageReport): boolean {
  const starts = report.events.filter(
    event => event.kind === "tool_call" && event.phase === "start" && event.toolName === "web_search" && event.seq === step.seq,
  );
  return starts.length === 1;
}

/**
 * Bounded, attempt-local collector for web search steps and structured citation sources.
 * Never fetches URLs, never retains snippets/HTML, and never flows back into model context.
 */
export class WorkWebSearchCollector {
  private readonly steps: WorkWebSearchStep[] = [];
  private readonly bySeq = new Map<number, WorkWebSearchStep>();
  private totalSources = 0;
  private closed = false;

  constructor(private readonly knownSecrets: readonly (string | undefined)[] = []) {}

  recordStart(seq: number, rawQuery: unknown): void {
    if (this.closed || !Number.isSafeInteger(seq) || seq <= 0 || this.bySeq.has(seq)) return;
    if (this.steps.length >= MAX_WEB_SEARCH_STEPS) return;
    const query = sanitizeWebQuery(rawQuery, this.knownSecrets);
    if (!query) return;
    const step: WorkWebSearchStep = { seq, query, sources: [] };
    this.steps.push(step);
    this.bySeq.set(seq, step);
  }

  recordSources(seq: number, rawSources: ReadonlyArray<{ url?: unknown; title?: unknown }>): void {
    if (this.closed || !Array.isArray(rawSources) || rawSources.length === 0) return;
    const step = this.bySeq.get(seq);
    if (!step) return;
    const seen = new Set(step.sources.map(s => s.url));
    let hidden = step.hiddenSources ?? 0;
    let truncated = step.truncated === true;
    for (const entry of rawSources) {
      if (!entry || typeof entry !== "object") continue;
      const checked = sanitizeWebSource(entry.url, entry.title, this.knownSecrets);
      if (!checked.ok) {
        if (checked.hidden) hidden = Math.min(1000, hidden + 1);
        continue;
      }
      if (seen.has(checked.source.url)) continue;
      if (step.sources.length >= MAX_WEB_SOURCES_PER_STEP || this.totalSources >= MAX_WEB_SOURCES_PER_ATTEMPT) {
        truncated = true;
        continue;
      }
      seen.add(checked.source.url);
      step.sources.push(checked.source);
      this.totalSources++;
    }
    if (hidden > 0) step.hiddenSources = hidden;
    if (truncated) step.truncated = true;
  }

  snapshot(): readonly WorkWebSearchStep[] | undefined {
    if (!this.steps.length) return undefined;
    return Object.freeze(
      this.steps.map(step => Object.freeze({
        seq: step.seq,
        query: step.query,
        sources: Object.freeze(step.sources.map(src => Object.freeze({ ...src }))) as unknown as WorkWebSource[],
        ...(step.hiddenSources ? { hiddenSources: step.hiddenSources } : {}),
        ...(step.truncated ? { truncated: true as const } : {}),
      })),
    );
  }

  finish(): WorkWebSearchStep[] | undefined {
    this.closed = true;
    if (!this.steps.length) return undefined;
    return this.steps.map(step => ({
      seq: step.seq,
      query: step.query,
      sources: step.sources.map(src => ({ ...src })),
      ...(step.hiddenSources ? { hiddenSources: step.hiddenSources } : {}),
      ...(step.truncated ? { truncated: true as const } : {}),
    }));
  }

  discard(): void {
    this.closed = true;
    this.steps.length = 0;
    this.bySeq.clear();
    this.totalSources = 0;
  }
}
