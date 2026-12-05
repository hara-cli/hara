// web_fetch — fetch an http(s) URL and return readable text (HTML reduced to text). Read-only.
// NOT sandboxed (network egress is in-process, not via bash) — so it carries an SSRF guard: private/
// loopback/link-local targets are refused, the verified DNS address is pinned to the actual socket on
// every redirect hop (DNS-rebinding safe), and the body is read under a hard byte ceiling.
import { registerTool } from "./registry.js";
import { observeWorkWebSearch } from "../workspace/chat-work.js";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { ProxyAgent, fetch as undiciFetch, request as undiciRequest } from "undici";
import { wrapUntrusted } from "../security/external-content.js";
import { loadConfig } from "../config.js";
import { renderHeadlessHtml } from "./headless-web.js";

const MAX = 60_000;
// HTML often expands far beyond its readable text (Next.js RSC payloads are a common example). Keep
// the input safety ceiling independent from the requested text output cap so we do not cut inside a
// script before reaching the visible body and then misreport hidden router/not-found data as content.
const MAX_HTML_INPUT_BYTES = 4 * 1024 * 1024;
const SEARCH_ATTEMPT_MS = 8_000;
const SEARCH_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124.0 Safari/537.36";
type SearchResult = { title: string; url: string; snippet: string };

function ipv6Words(input: string): number[] | null {
  let value = input.toLowerCase();
  const dotted = value.lastIndexOf(":") >= 0 ? value.slice(value.lastIndexOf(":") + 1) : "";
  if (dotted.includes(".")) {
    const octets = dotted.split(".").map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    value = `${value.slice(0, value.lastIndexOf(":") + 1)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (!part) return [];
    const pieces = part.split(":");
    if (pieces.some((piece) => !/^[0-9a-f]{1,4}$/.test(piece))) return null;
    return pieces.map((piece) => Number.parseInt(piece, 16));
  };
  const left = parse(halves[0]);
  const right = parse(halves[1] ?? "");
  if (!left || !right) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const zeros = 8 - left.length - right.length;
  return zeros > 0 ? [...left, ...Array<number>(zeros).fill(0), ...right] : null;
}

/** True for loopback / private / link-local / ULA / CGNAT addresses we must not let web_fetch reach. */
export function isPrivateIp(ip: string): boolean {
  const host = ip.replace(/^\[|\]$/g, "");
  if (isIP(host) === 4) {
    const p = host.split(".").map(Number);
    return (
      p[0] === 0 || p[0] === 10 || p[0] === 127 ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
      (p[0] === 169 && p[1] === 254) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 0 && p[2] === 0 && p[3] !== 9 && p[3] !== 10) ||
      (p[0] === 192 && p[1] === 0 && p[2] === 2) ||
      (p[0] === 192 && p[1] === 88 && p[2] === 99) ||
      (p[0] === 192 && p[1] === 168) ||
      (p[0] === 198 && (p[1] === 18 || p[1] === 19)) ||
      (p[0] === 198 && p[1] === 51 && p[2] === 100) ||
      (p[0] === 203 && p[1] === 0 && p[2] === 113) ||
      p[0] >= 224 // multicast + reserved/broadcast space is not a public unicast web destination
    );
  }
  const l = host.toLowerCase();
  const words = ipv6Words(l);
  if (!words) return false;
  if (words.every((word) => word === 0) || words.slice(0, 7).every((word) => word === 0) && words[7] === 1) return true;
  if ((words[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local (fe80..febf)
  if ((words[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((words[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local, still internal
  // IPv4-mapped/compatible spellings are normalized by URL to hexadecimal (for example
  // ::ffff:127.0.0.1 → ::ffff:7f00:1), so classify the embedded address from parsed words.
  const mapped = words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff;
  const compatible = words.slice(0, 6).every((word) => word === 0);
  if (mapped || compatible) {
    const v4 = `${words[6] >>> 8}.${words[6] & 0xff}.${words[7] >>> 8}.${words[7] & 0xff}`;
    return isPrivateIp(v4);
  }
  // Native public IPv6 is global-unicast 2000::/3. Also reject special-use ranges that sit inside it:
  // Teredo, benchmarking/ORCHID/documentation, and deprecated 6to4 transition addresses.
  if ((words[0] & 0xe000) !== 0x2000) return true;
  if (words[0] === 0x2002) return true; // 6to4 can tunnel an embedded non-public IPv4 target
  if (words[0] === 0x2001) {
    if (words[1] === 0x0000 || words[1] === 0x0002 || words[1] === 0x0db8) return true;
    if ((words[1] & 0xfff0) === 0x0010 || (words[1] & 0xfff0) === 0x0020) return true;
  }
  return words[0] === 0x3fff && (words[1] & 0xf000) === 0x0000; // 3fff::/20 documentation
}

/** Refuse to fetch a host that is (or resolves to) a private/internal address — defeats metadata-endpoint
 *  / localhost SSRF. Throws (caught by the caller) on a blocked or unresolvable host. */
export interface PinnedHost {
  address: string;
  family: 4 | 6;
}

/** Resolve once, reject the hostname if ANY answer is internal, then return the exact public address the
 * socket must use. Rejecting mixed public/private answers prevents round-robin records from becoming a
 * probabilistic bypass. The optional resolver keeps the policy directly testable. */
export async function resolvePublicHost(
  hostname: string,
  resolver: typeof lookup = lookup,
): Promise<PinnedHost> {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error(`refusing to fetch ${host} (private/loopback address)`);
    return { address: host, family: isIP(host) as 4 | 6 };
  }
  const addrs = await resolver(host, { all: true });
  if (!addrs.length) throw new Error(`could not resolve ${host}`);
  for (const a of addrs) {
    const family = isIP(a.address);
    if (!family || family !== a.family) throw new Error(`resolver returned an invalid address for ${host}`);
    if (isPrivateIp(a.address)) throw new Error(`refusing to fetch ${host} — resolves to a private/internal address (${a.address})`);
  }
  const chosen = addrs[0];
  return { address: chosen.address, family: chosen.family as 4 | 6 };
}

interface PinnedResponse {
  status: number;
  headers: Headers;
  body: IncomingMessage | Awaited<ReturnType<typeof undiciRequest>>["body"];
  release(discard?: boolean): Promise<void>;
}

export interface WebProxySelection {
  /** Internal-only: may include authentication and must never be logged or serialized. */
  uri: string;
  source: "hara-env" | "environment" | "config";
}

function nonBlank(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

function defaultPort(url: URL): string {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

/** Common NO_PROXY matching: exact host, domain suffix (`.example.com` / `*.example.com`), optional port,
 * and `*`. This decision always uses the original public hostname, never the later pinned IP. */
export function bypassesWebProxy(url: URL, noProxyValue: string | undefined): boolean {
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const port = defaultPort(url);
  for (const raw of noProxyValue?.split(/[\s,]+/u) ?? []) {
    let rule = raw.trim().toLowerCase();
    if (!rule) continue;
    if (rule === "*") return true;
    try {
      if (/^https?:\/\//u.test(rule)) {
        const parsed = new URL(rule);
        if (parsed.port && parsed.port !== port) continue;
        rule = parsed.hostname.toLowerCase();
      }
    } catch {
      continue;
    }
    let rulePort: string | undefined;
    if (rule.startsWith("[")) {
      const match = /^\[([^\]]+)\](?::(\d+))?$/u.exec(rule);
      if (!match) continue;
      rule = match[1];
      rulePort = match[2];
    } else {
      const match = /^([^:]+):(\d+)$/u.exec(rule);
      if (match) {
        rule = match[1];
        rulePort = match[2];
      }
    }
    if (rulePort && rulePort !== port) continue;
    rule = rule.replace(/\.$/u, "");
    const suffix = rule.startsWith("*.") ? rule.slice(2) : rule.startsWith(".") ? rule.slice(1) : "";
    if (suffix ? hostname === suffix || hostname.endsWith(`.${suffix}`) : hostname === rule) return true;
  }
  return false;
}

function normalizedProxyUri(value: string): string {
  try {
    const parsed = new URL(value);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      || !parsed.hostname
      || parsed.pathname !== "/"
      || parsed.search
      || parsed.hash
    ) {
      throw new Error("unsupported proxy URL");
    }
    return parsed.href;
  } catch {
    throw new Error("web proxy configuration is invalid; use an HTTP(S) proxy URL without a path, query, or fragment");
  }
}

/** Resolve one proxy without mutating Undici's global dispatcher. Standard lowercase variables take
 * precedence over uppercase, and HTTPS falls back to HTTP_PROXY as documented by EnvHttpProxyAgent. */
export function selectWebProxy(
  url: URL,
  configuredProxy: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): WebProxySelection | undefined {
  const noProxy = nonBlank(env.no_proxy) ?? nonBlank(env.NO_PROXY);
  if (bypassesWebProxy(url, noProxy)) return undefined;
  const haraProxy = nonBlank(env.HARA_WEB_PROXY);
  if (haraProxy) return { uri: normalizedProxyUri(haraProxy), source: "hara-env" };
  const protocolProxy = url.protocol === "https:"
    ? nonBlank(env.https_proxy) ?? nonBlank(env.HTTPS_PROXY) ?? nonBlank(env.http_proxy) ?? nonBlank(env.HTTP_PROXY)
    : nonBlank(env.http_proxy) ?? nonBlank(env.HTTP_PROXY);
  if (protocolProxy) return { uri: normalizedProxyUri(protocolProxy), source: "environment" };
  return configuredProxy ? { uri: normalizedProxyUri(configuredProxy), source: "config" } : undefined;
}

function webProxy(url: URL, cwd: string): WebProxySelection | undefined {
  return selectWebProxy(url, loadConfig({ cwd }).proxy);
}

function proxySafeError(error: unknown): Error {
  const candidate = error as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
  const code = typeof candidate?.code === "string"
    ? candidate.code
    : typeof candidate?.cause?.code === "string"
      ? candidate.cause.code
      : undefined;
  const suffix = code && /^[A-Z][A-Z0-9_]{1,40}$/u.test(code) ? ` (${code})` : "";
  const result = new Error(`proxy request failed${suffix}`);
  result.name = typeof candidate?.name === "string" && /^(?:Abort|Timeout)Error$/u.test(candidate.name)
    ? candidate.name
    : "Error";
  return result;
}

function safeNetworkError(error: unknown): string {
  const candidate = error as { name?: unknown; message?: unknown; code?: unknown; cause?: { code?: unknown } };
  if (candidate?.name === "AbortError" || candidate?.name === "TimeoutError") return "timed out (30s)";
  const rawCode = typeof candidate?.code === "string" ? candidate.code : candidate?.cause?.code;
  const code = typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{1,40}$/u.test(rawCode) ? ` [${rawCode}]` : "";
  const message = String(candidate?.message ?? "network request failed")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu, "$1[credentials]@")
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/\s+/gu, " ")
    .slice(0, 240);
  return `${message}${code}`;
}

function pinnedUrl(url: URL, pinned: PinnedHost): URL {
  const result = new URL(url.href);
  result.hostname = pinned.family === 6 ? `[${pinned.address}]` : pinned.address;
  result.username = "";
  result.password = "";
  return result;
}

function responseHeaders(values: Awaited<ReturnType<typeof undiciRequest>>["headers"]): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(values)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.append(name, String(value));
  }
  return headers;
}

/** One HTTP hop whose TCP socket is pinned to the address approved above. `Host` and TLS SNI retain the
 * original hostname, so virtual hosting/certificate checks work without a second DNS lookup. */
export async function requestPinned(
  url: URL,
  pinned: PinnedHost,
  signal: AbortSignal,
  proxy?: WebProxySelection,
): Promise<PinnedResponse> {
  if (proxy) {
    const servername = url.hostname.replace(/^\[|\]$/g, "");
    const agent = new ProxyAgent({
      uri: proxy.uri,
      proxyTunnel: true,
      ...(url.protocol === "https:" && !isIP(servername) ? { requestTls: { servername } } : {}),
    });
    try {
      const response = await undiciRequest(pinnedUrl(url, pinned), {
        dispatcher: agent,
        method: "GET",
        signal,
        headers: {
          host: url.host,
          "user-agent": "hara-cli",
          accept: "text/html,text/plain,application/json,*/*",
        },
      });
      let released = false;
      return {
        status: response.statusCode,
        headers: responseHeaders(response.headers),
        body: response.body,
        async release(discard = false) {
          if (released) return;
          released = true;
          if (discard) response.body.destroy();
          await agent.close();
        },
      };
    } catch (error) {
      await agent.destroy().catch(() => {});
      throw proxySafeError(error);
    }
  }
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      {
        protocol: url.protocol,
        hostname: pinned.address,
        family: pinned.family,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        signal,
        servername: url.hostname.replace(/^\[|\]$/g, ""),
        headers: {
          host: url.host,
          "user-agent": "hara-cli",
          accept: "text/html,text/plain,application/json,*/*",
        },
      },
      (body) => {
        const headers = new Headers();
        for (let i = 0; i < body.rawHeaders.length; i += 2) headers.append(body.rawHeaders[i], body.rawHeaders[i + 1]);
        resolve({
          status: body.statusCode ?? 0,
          headers,
          body,
          async release(discard = false) {
            if (discard) body.destroy();
          },
        });
      },
    );
    request.once("error", reject);
    request.end();
  });
}

/** Read a fetch Response body up to `maxBytes`, then stop (avoids materializing a huge / bomb body). */
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.length;
    }
    if (total >= maxBytes) {
      try {
        await reader.cancel();
      } catch {
        /* already closing */
      }
      break;
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readPinnedCapped(res: PinnedResponse["body"], maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const value of res) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const remaining = maxBytes - total;
    if (remaining <= 0) {
      res.destroy();
      break;
    }
    chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
    total += Math.min(chunk.length, remaining);
    if (chunk.length >= remaining) {
      res.destroy();
      break;
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Strip HTML to a readable-ish plain-text approximation (no dependency). */
export function htmlToText(html: string): string {
  return html
    // `$` alternatives make the reducer safe when the bounded network reader stops in the middle of
    // a head/script/style/comment. Hidden framework payloads must never become apparent page text.
    .replace(/<head\b[\s\S]*?(?:<\/head>|$)/gi, " ")
    .replace(/<script\b[\s\S]*?(?:<\/script>|$)/gi, " ")
    .replace(/<style\b[\s\S]*?(?:<\/style>|$)/gi, " ")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|header|footer|ul|ol|blockquote)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]*(?:>|$)/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Parse DuckDuckGo HTML results → [{title, url, snippet}]. Best-effort HTML scrape (no key, no dependency). */
export function parseSearchResults(html: string, limit: number): { title: string; url: string; snippet: string }[] {
  const strip = (s: string): string =>
    s
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#x27;|&#39;/g, "'")
      .replace(/\s+/g, " ")
      .trim();
  const snippets: string[] = [];
  const snipRe = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = snipRe.exec(html))) snippets.push(strip(m[1]));
  const out: { title: string; url: string; snippet: string }[] = [];
  const linkRe = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let i = 0;
  while ((m = linkRe.exec(html)) && out.length < limit) {
    let href = m[1].replace(/&amp;/g, "&");
    const uddg = /[?&]uddg=([^&]+)/.exec(href); // DuckDuckGo wraps results in a /l/?uddg=<real-url> redirect
    if (uddg) href = decodeURIComponent(uddg[1]);
    else if (href.startsWith("//")) href = "https:" + href;
    out.push({ title: strip(m[2]), url: href, snippet: snippets[i++] ?? "" });
  }
  return out;
}

/** Parse Baidu's server-rendered result headings. Baidu result links are redirects, which is fine:
 *  web_fetch follows redirects while re-running its SSRF check on every hop. This gives mainland users a
 *  keyless search path that does not depend on an overseas API being reachable. */
export function parseBaiduSearchResults(html: string, limit: number): { title: string; url: string; snippet: string }[] {
  const strip = (s: string): string =>
    s
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;|&#160;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&#x27;/gi, "'")
      .replace(/\s+/g, " ")
      .trim();
  const headings: { at: number; end: number; title: string; url: string }[] = [];
  const re = /<h3\b[^>]*>[\s\S]*?<a\b[^>]*href=(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h3>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && headings.length < limit) {
    const title = strip(m[3]);
    const url = (m[1] ?? m[2] ?? "").replace(/&amp;/g, "&");
    if (title && /^https?:\/\//i.test(url)) headings.push({ at: m.index, end: re.lastIndex, title, url });
  }
  return headings.map((h, i) => {
    // The abstract normally sits between this heading and the next result heading. Strip that bounded
    // slice and cap it; if Baidu changes class names the title/link still survive.
    const boundary = headings[i + 1]?.at ?? Math.min(html.length, h.end + 1800);
    const snippet = strip(html.slice(h.end, boundary)).slice(0, 240);
    return { title: h.title, url: h.url, snippet };
  });
}

/** Parse Bing's stable server-rendered result list (`cn.bing.com` is reachable in the mainland network
 *  where overseas agent-search APIs commonly fail). */
export function parseBingSearchResults(html: string, limit: number): SearchResult[] {
  const strip = (s: string): string =>
    s
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;|&#160;/gi, " ")
      .replace(/&ensp;|&#8194;/gi, " ")
      .replace(/&emsp;|&#8195;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&#x27;/gi, "'")
      .replace(/\s+/g, " ")
      .trim();
  const out: SearchResult[] = [];
  const blockRe = /<li\b[^>]*class=(?:"[^"]*\bb_algo\b[^"]*"|'[^']*\bb_algo\b[^']*')[^>]*>([\s\S]*?)<\/li>/gi;
  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(html)) && out.length < limit) {
    const link = /<h2\b[^>]*>[\s\S]*?<a\b[^>]*href=(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/i.exec(block[1]);
    if (!link) continue;
    const url = (link[1] ?? link[2] ?? "").replace(/&amp;/g, "&");
    const title = strip(link[3]);
    if (!title || !/^https?:\/\//i.test(url)) continue;
    const paragraph = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(block[1]);
    out.push({ title, url, snippet: strip(paragraph?.[1] ?? "").slice(0, 240) });
  }
  return out;
}

/** Best-effort parser for Google's classic HTML result shape. Google often serves a redirect/challenge
 *  shell in mainland environments, so this is a fallback, not the sole search path. */
export function parseGoogleSearchResults(html: string, limit: number): SearchResult[] {
  const strip = (s: string): string =>
    s
      .replace(/<[^>]+>/g, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&#x27;/gi, "'")
      .replace(/\s+/g, " ")
      .trim();
  const out: SearchResult[] = [];
  const linkRe = /<a\b[^>]*href=(?:"([^"]+)"|'([^']+)')[^>]*>[\s\S]{0,1600}?<h3\b[^>]*>([\s\S]*?)<\/h3>[\s\S]*?<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) && out.length < limit) {
    let url = (m[1] ?? m[2] ?? "").replace(/&amp;/g, "&");
    if (url.startsWith("/url?")) {
      try {
        url = new URL(url, "https://www.google.com").searchParams.get("q") ?? "";
      } catch {
        url = "";
      }
    }
    const title = strip(m[3]);
    if (!title || !/^https?:\/\//i.test(url) || /(?:^|\.)google\.[^/]+\//i.test(url)) continue;
    out.push({ title, url, snippet: "" });
  }
  return out;
}

/** Detect the common HTML shell returned by SPAs (root element + scripts/loading text, no readable body).
 *  web_fetch intentionally does not execute arbitrary page JavaScript, so surfacing the limitation is
 *  better than returning a misleading successful "(empty body)". */
export function looksLikeJsRenderedShell(html: string, readable: string): boolean {
  if (readable.trim().length >= 180) return false;
  const hasRoot = /<(?:div|main)\b[^>]*(?:id=["'](?:root|app|__next)["']|data-reactroot)/i.test(html);
  const scripts = (html.match(/<script\b/gi) ?? []).length;
  const shellText = /(?:enable javascript|javascript is required|loading[.…]*|正在加载|请启用\s*javascript)/i.test(readable || html);
  return (hasRoot && scripts > 0) || (scripts >= 2 && readable.trim().length < 40) || shellText;
}

function interrupted(label: string): Error {
  const error = new Error(`${label} interrupted by agent run deadline or cancellation`);
  error.name = "AbortError";
  return error;
}

const searchProxyAgents = new Map<string, ProxyAgent>();

function searchProxyAgent(uri: string): ProxyAgent {
  let agent = searchProxyAgents.get(uri);
  if (!agent) {
    agent = new ProxyAgent({ uri, proxyTunnel: true });
    searchProxyAgents.set(uri, agent);
  }
  return agent;
}

async function searchFetch(
  url: string,
  init: RequestInit,
  parentSignal: AbortSignal | undefined,
  cwd: string,
): Promise<Response> {
  if (parentSignal?.aborted) throw interrupted("web search");
  const attemptSignal = AbortSignal.timeout(SEARCH_ATTEMPT_MS);
  const signal = parentSignal ? AbortSignal.any([parentSignal, attemptSignal]) : attemptSignal;
  const proxy = webProxy(new URL(url), cwd);
  if (!proxy) return fetch(url, { ...init, signal });
  try {
    const response = await undiciFetch(url, {
      ...(init as Parameters<typeof undiciFetch>[1]),
      dispatcher: searchProxyAgent(proxy.uri),
      signal,
    });
    return response as unknown as Response;
  } catch (error) {
    throw proxySafeError(error);
  }
}

async function firstSuccessfulSearch(
  attempts: { name: string; run: () => Promise<SearchResult[]> }[],
  failures: string[],
  signal?: AbortSignal,
): Promise<SearchResult[] | null> {
  // Try one provider at a time. Search terms can be sensitive; a successful request must not be mirrored
  // to unrelated providers merely to save a few seconds, and sequential fallback also avoids leaving
  // losing requests running after the tool has already returned.
  for (const attempt of attempts) {
    if (signal?.aborted) throw interrupted("web search");
    try {
      const results = await attempt.run();
      if (signal?.aborted) throw interrupted("web search");
      if (results.length) return results;
      failures.push(`${attempt.name} no results`);
    } catch (e: any) {
      if (signal?.aborted) throw interrupted("web search");
      const reason = e?.name === "TimeoutError" || e?.name === "AbortError" ? "timeout" : (e?.message ?? String(e));
      failures.push(`${attempt.name} ${reason}`);
    }
  }
  return null;
}

registerTool({
  name: "web_search",
  description:
    "Search the web and return the top results (title, URL, snippet). Use it to FIND information or pages you " +
    "don't already have a URL for, then `web_fetch` a result to read it. Read-only. Reliable with a Tavily key " +
    "(env HARA_SEARCH_API_KEY); otherwise a best-effort keyless fallback that may be rate-limited.",
  input_schema: {
    type: "object",
    properties: {
      query: { type: "string" },
      limit: { type: "number", description: "max results (default 6, max 10)" },
    },
    required: ["query"],
  },
  kind: "read",
  concurrencySafe: true,
  visibility: "deferred",
  async run(input, ctx) {
    if (ctx.signal?.aborted) throw interrupted("web search");
    const q = String(input.query ?? "").trim();
    if (!q) return "(empty query)";
    observeWorkWebSearch(q);
    const limit = Math.min(Math.max(1, Number(input.limit) || 6), 10);
    const fmt = (rs: SearchResult[]): string =>
      rs.map((r, n) => `${n + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`).join("\n\n");
    const failures: string[] = [];
    // Prefer the explicitly configured agent-search API. Only disclose the query to another provider if
    // that request fails or returns no results; without a key, start with mainland-accessible Bing CN.
    const key = process.env.HARA_SEARCH_API_KEY || process.env.TAVILY_API_KEY;
    const primaryAttempts: { name: string; run: () => Promise<SearchResult[]> }[] = [];
    if (key) {
      primaryAttempts.push({
        name: "Tavily",
        run: async () => {
        const res = await searchFetch("https://api.tavily.com/search", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ api_key: key, query: q, max_results: limit }),
        }, ctx.signal, ctx.cwd);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const j = (await res.json()) as { results?: { title?: string; url?: string; content?: string }[] };
          return (j.results ?? []).map((x) => ({ title: String(x.title ?? x.url ?? ""), url: String(x.url ?? ""), snippet: String(x.content ?? "").slice(0, 200) }));
        },
      });
    }
    primaryAttempts.push({
      name: "Bing CN",
      run: async () => {
        const res = await searchFetch(`https://cn.bing.com/search?q=${encodeURIComponent(q)}&count=${limit}&setlang=zh-Hans`, {
          method: "GET",
          redirect: "follow",
          headers: { "user-agent": SEARCH_UA, accept: "text/html" },
        }, ctx.signal, ctx.cwd);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return parseBingSearchResults(await res.text(), limit);
      },
    });
    const primary = await firstSuccessfulSearch(primaryAttempts, failures, ctx.signal);
    if (primary) {
      observeWorkWebSearch(q, primary);
      return wrapUntrusted(fmt(primary), `web_search: ${q}`);
    }

    // Secondary sources are ordered fallbacks. Google is included where reachable, but is never the sole
    // path because mainland networks commonly receive a challenge or JavaScript shell.
    const secondary = await firstSuccessfulSearch(
      [
        {
          name: "Baidu",
          run: async () => {
            const res = await searchFetch(`https://www.baidu.com/s?wd=${encodeURIComponent(q)}&rn=${limit}`, {
              method: "GET",
              redirect: "follow",
              headers: { "user-agent": SEARCH_UA, accept: "text/html" },
            }, ctx.signal, ctx.cwd);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return parseBaiduSearchResults(await res.text(), limit);
          },
        },
        {
          name: "Google",
          run: async () => {
            const res = await searchFetch(`https://www.google.com/search?q=${encodeURIComponent(q)}&num=${limit}&hl=zh-CN`, {
              method: "GET",
              redirect: "follow",
              headers: { "user-agent": SEARCH_UA, accept: "text/html" },
            }, ctx.signal, ctx.cwd);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return parseGoogleSearchResults(await res.text(), limit);
          },
        },
        {
          name: "DuckDuckGo",
          run: async () => {
            const res = await searchFetch("https://html.duckduckgo.com/html/", {
              method: "POST",
              redirect: "follow",
              headers: { "user-agent": SEARCH_UA, "content-type": "application/x-www-form-urlencoded", accept: "text/html" },
              body: `q=${encodeURIComponent(q)}`,
            }, ctx.signal, ctx.cwd);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return parseSearchResults(await res.text(), limit);
          },
        },
      ],
      failures,
      ctx.signal,
    );
    if (secondary) {
      observeWorkWebSearch(q, secondary);
      return wrapUntrusted(fmt(secondary), `web_search: ${q}`);
    }
    return `Search failed across available providers (${failures.join("; ")}). Check connectivity/proxy, configure HARA_SEARCH_API_KEY, or web_fetch a known URL.`;
  },
});

registerTool({
  name: "web_fetch",
  description:
    "Fetch an http(s) URL and return its text content (HTML is reduced to readable text). Ordinary fetches are read-only. " +
    "For an SPA shell, retry with render=true to use an installed Chromium-family browser in a fresh isolated profile; " +
    "rendering executes page JavaScript and therefore requires the computer-use approval boundary. Not sandboxed.",
  input_schema: {
    type: "object",
    properties: {
      url: { type: "string", description: "http:// or https:// URL" },
      max_chars: { type: "number", description: "cap on returned text (default 60000)" },
      render: { type: "boolean", description: "render JavaScript in an isolated headless browser (approval required; use for SPA shells)" },
    },
    required: ["url"],
  },
  kind: "read",
  classify(input) {
    return input?.render
      ? { effect: "read", concurrencySafe: false, approvalKind: "computer" }
      : { effect: "read", concurrencySafe: true };
  },
  visibility: "deferred",
  async run(input, ctx) {
    if (ctx.signal?.aborted) throw interrupted("web fetch");
    if (input.render !== undefined && typeof input.render !== "boolean") {
      return "Error: web_fetch `render` must be true or false.";
    }
    let url: URL;
    try {
      url = new URL(input.url);
    } catch {
      return "Error: invalid URL.";
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return "Error: only http/https URLs are supported.";
    if (url.username || url.password) return "Error: URL-embedded credentials are not supported.";
    const cap = Math.min(Math.max(1000, input.max_chars ?? MAX), 200_000);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30_000);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, ctrl.signal]) : ctrl.signal;
    try {
      // Follow redirects manually so the SSRF guard runs on EVERY hop (a public URL can 30x to 169.254…).
      let current = url;
      let res: PinnedResponse;
      for (let hop = 0; ; hop++) {
        if (ctx.signal?.aborted) throw interrupted("web fetch");
        const pinned = await resolvePublicHost(current.hostname);
        if (ctx.signal?.aborted) throw interrupted("web fetch");
        res = await requestPinned(current, pinned, signal, webProxy(current, ctx.cwd));
        const loc = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
        if (!loc || hop >= 5) break;
        const next = new URL(loc, current);
        if (next.protocol !== "http:" && next.protocol !== "https:") {
          await res.release(true);
          return "Error: redirect to a non-http(s) URL was blocked.";
        }
        if (next.username || next.password) {
          await res.release(true);
          return "Error: redirect with URL-embedded credentials was blocked.";
        }
        // We never consume redirect bodies. Destroy the socket before following the next pinned hop so a
        // server cannot accumulate idle response streams across a redirect chain.
        await res.release(true);
        if (ctx.signal?.aborted) throw interrupted("web fetch");
        current = next;
      }
      const ct = res.headers.get("content-type") ?? "";
      let raw: string;
      let bodyRead = false;
      try {
        raw = await readPinnedCapped(res.body, /html/i.test(ct) ? MAX_HTML_INPUT_BYTES : cap * 4);
        bodyRead = true;
      } finally {
        await res.release(!bodyRead);
      }
      if (ctx.signal?.aborted) throw interrupted("web fetch");
      let text = /html/i.test(ct) ? htmlToText(raw) : raw;
      if (text.length > cap) text = text.slice(0, cap) + `\n…[truncated ${text.length - cap} chars]`;
      if (/html/i.test(ct) && looksLikeJsRenderedShell(raw, text)) {
        if (input.render === true) {
          const rendered = await renderHeadlessHtml(current, async (target) => {
            const approved = await resolvePublicHost(target.hostname);
            const proxy = webProxy(target, ctx.cwd);
            return { ...approved, ...(proxy ? { proxyUri: proxy.uri } : {}) };
          }, signal);
          if (ctx.signal?.aborted) throw interrupted("web fetch");
          if (rendered.html) {
            let renderedText = htmlToText(rendered.html);
            if (renderedText.length > cap) {
              renderedText = renderedText.slice(0, cap) + `\n…[truncated ${renderedText.length - cap} chars]`;
            }
            if (renderedText && !looksLikeJsRenderedShell(rendered.html, renderedText)) {
              return `# ${current.href} (rendered in isolated headless browser)\n\n${wrapUntrusted(renderedText, current.href)}`;
            }
          }
          const reason = rendered.error === "browser-unavailable"
            ? "No installed Chromium-family browser was found. Install Chrome/Chromium/Edge or set HARA_BROWSER_PATH to its executable."
            : rendered.error === "timed-out"
              ? "The isolated browser did not finish within 25 seconds."
              : rendered.error === "output-too-large"
                ? "The rendered DOM exceeded the 4 MiB safety ceiling."
                : "The isolated browser finished without usable rendered text.";
          return (
            `Error: web_fetch could not verify the rendered page at ${current.origin}: ${reason} ` +
            "Do not retry web_fetch with parameter variations; use open_browser for the real system browser, " +
            "then computer screenshot/find/click for visual or interaction verification.\n\n" +
            wrapUntrusted(text || "(empty SPA shell)", current.href)
          );
        }
        const hint =
          "Do not retry web_fetch for visual/UI verification. Use open_browser for the real system browser, then " +
          "computer screenshot/find/click when configured; use an authenticated API/connector only when the task is data retrieval.";
        return (
          `Error: web_fetch received only a JavaScript SPA shell at ${current.origin}. ${hint}\n\n` +
          wrapUntrusted(text || "(empty SPA shell)", current.href)
        );
      }
      return `# ${current.href} (HTTP ${res.status})\n\n${wrapUntrusted(text || "(empty body)", current.href)}`;
    } catch (e: any) {
      if (ctx.signal?.aborted) throw interrupted("web fetch");
      const display = new URL(url.href);
      display.username = "";
      display.password = "";
      return `Error fetching ${display.href}: ${safeNetworkError(e)}`;
    } finally {
      clearTimeout(timer);
    }
  },
});
