/** Shared secret redaction for anything that may leave the live model context (session JSON, public
 *  feedback, logs). Deliberately conservative: a false positive hides a value in a local transcript;
 *  a false negative leaves a credential on disk. */

export interface SecretRedaction {
  text: string;
  redactions: string[];
}

const DISCLOSURE_CREDENTIAL =
  /(?:api[ _-]?key|access[ _-]?token|auth(?:entication|orization)?[ _-]?token|session[ _-]?token|refresh[ _-]?token|bearer[ _-]?token|authorization(?: header)?|cookie|localstorage|sessionstorage|document\.cookie|password|passcode|client[ _-]?secret|app[ _-]?secret|private[ _-]?key|webhook(?:[ _-]?(?:url|secret))?|jwt|密钥|秘钥|令牌|口令|密码|凭据|授权头|认证信息|登录态|回调(?:地址|链接|密钥)?)/iu;
const DISCLOSURE_TRANSFER =
  /(?:\bpaste\b|\bprovide(?:\s+(?:it|that|this|the\s+value))?(?:\s+to\s+me)?\b|\bsend(?:\s+me)?\b|\bshare(?:\s+with\s+me)?\b|\bgive(?:\s+me)?\b|\breply\s+with\b|\bpost(?:\s+it)?\b|\btell\s+me\b|粘贴|提供(?:给我|一下)?|发送|发给|发来|分享|贴出|回复(?:给我)?|告诉我|提交(?:给我)?|给我)/iu;
const DISCLOSURE_CHAT_INPUT =
  /(?:(?:\b(?:enter|input|type|copy)\b|输入|复制).{0,48}(?:\b(?:here|chat|conversation|message)\b|这里|聊天|对话|消息|群里)|(?:\b(?:here|chat|conversation|message)\b|这里|聊天|对话|消息|群里).{0,48}(?:\b(?:enter|input|type|copy)\b|输入|复制))/iu;
const DISCLOSURE_TRUSTED_SURFACE =
  /(?:\b(?:hara\s+)?settings?\b|\bprovider\s+(?:configuration|settings?)\b|\benvironment\s+variable\b|\bkeychain\b|\bpassword\s+manager\b|\bcredential\s+store\b|\b(?:masked|secure)\s+(?:terminal\s+)?prompt\b|\b(?:login|sign[ -]?in)\s+(?:page|window)\b|设置(?:页|页面|界面)?|供应商配置|环境变量|钥匙串|密码管理器|凭据存储|(?:隐藏|遮罩|受保护的?)输入|终端提示|登录(?:页|页面|窗口)|受信任(?:页面|窗口|界面))/iu;
const DISCLOSURE_DIRECT_TO_REQUESTER =
  /(?:\b(?:send|give|tell|show)\s+me\b|\bprovide(?:\s+(?:it|that|this|the\s+value))?\s+to\s+me\b|\bshare(?:\s+(?:it|that|this|the\s+value))?\s+with\s+me\b|(?:粘贴|提供|发送|分享|回复|提交|告诉)(?:给我|给机器人)|发给我|发来|给我)/iu;
const BROWSER_SECRET_EXTRACTION =
  /(?:(?:\bf12\b|\bdevtools\b|\bconsole\b|开发者工具|控制台).{0,180}(?:localstorage|sessionstorage|document\.cookie|cookie|token|令牌)|(?:localstorage|sessionstorage|document\.cookie).{0,180}(?:\bcopy\b|复制|粘贴|paste))/iu;
const SHELL_CREDENTIAL_NAME =
  String.raw`(?:[A-Z][A-Z0-9_]*(?:_API_KEY|_ACCESS_TOKEN|_AUTH_TOKEN|_SESSION_TOKEN|_REFRESH_TOKEN|_TOKEN|_SECRET|_PASSWORD|_PASSWD|_PRIVATE_KEY|_WEBHOOK(?:_URL)?)|(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SESSION_TOKEN|REFRESH_TOKEN|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|WEBHOOK(?:_URL)?))`;
const SHELL_CREDENTIAL_PLACEHOLDER =
  String.raw`(?:paste|enter|replace)[-_ ]+(?:your[-_ ]+)?(?:api[-_ ]?key|access[-_ ]?token|secret|password|webhook)(?:[-_ ]+here)?`;
const UNSAFE_SHELL_CREDENTIAL_ENTRY = new RegExp(
  String.raw`(?:\b(?:echo|printf)\b[^\n\r]{0,480}(?:\$(?:\{${SHELL_CREDENTIAL_NAME}\}|${SHELL_CREDENTIAL_NAME})|\b${SHELL_CREDENTIAL_NAME}\b(?:\s*=|(?=[\s'"]{0,3}(?:>|$)))|\b${SHELL_CREDENTIAL_PLACEHOLDER}\b)|\bexport\s+${SHELL_CREDENTIAL_NAME}\b\s*=|\bsetx\s+${SHELL_CREDENTIAL_NAME}\b(?:\s|=)|\$env:${SHELL_CREDENTIAL_NAME}\b\s*=|\bSetEnvironmentVariable\s*\([^\n\r]{0,240}\b${SHELL_CREDENTIAL_NAME}\b)`,
  "iu",
);

/** Remove an explicitly prohibited disclosure phrase before looking for an affirmative request. This keeps
 * safe guidance such as “never paste your token; sign in in the browser” visible, while a later positive
 * clause (for example “but send it to me”) is still caught independently. */
function withoutNegatedDisclosureRequests(text: string): string {
  return text
    .replace(
      /\b(?:do\s+not|don't|does\s+not|doesn't|did\s+not|didn't|never|must\s+not|should\s+not|cannot|can't|will\s+not|won't|no\s+need\s+to)\b.{0,80}?(?:\bpaste\b|\bprovide\b|\bsend\b|\bshare\b|\bgive\b|\breply\s+with\b|\bpost\b|\btell\s+me\b|\benter\b|\binput\b|\bcopy\b).{0,100}/giu,
      "",
    )
    .replace(/(?:不要|请勿|禁止|不能|不可|无需|不需要|未|没有|不会).{0,80}?(?:粘贴|提供|发送|发给|发来|分享|贴出|回复|告诉我|提交|输入|复制).{0,100}/gu, "");
}

/** Shell command lines are a disclosure surface even when the model never says “send it to me”: values in
 * `echo`, `export`, `setx`, or inline PowerShell arguments are retained by shell/process history and copied
 * into the conversation transcript. A masked prompt or trusted Settings form is the safe enrollment path. */
function requestsShellCredentialEntry(text: string): boolean {
  // A warning and a later positive command often share one line ("never echo the old key; export the new
  // key"). Split explicit contrast/sequence conjunctions first, then remove only the delimited negated
  // command clause. Never let one safe prefix erase a later actionable credential command.
  const actionable = text
    .replace(/,\s*(?=(?:but|then|instead|use|run|execute)\b)/giu, "; ")
    .replace(/，\s*(?=(?:但|但是|然后|改为|请执行|执行|请运行|运行))/gu, "；")
    .replace(
      /\s+(?:(?:and\s+)?then|but|instead)\s+(?=(?:(?:run|execute|use)\s+)?(?:echo|printf|export|setx|\$env:|\bSetEnvironmentVariable\b|\[[^\]\r\n]*Environment\]))/giu,
      "; ",
    )
    .replace(
      /\s*(?:但(?:是)?|然后|改为|而是)\s*(?=(?:请)?(?:执行|运行|使用)?\s*(?:echo|printf|export|setx|\$env:|\bSetEnvironmentVariable\b|\[[^\]\r\n]*Environment\]))/gu,
      "；",
    )
    .replace(
      /\b(?:do\s+not|don't|never|must\s+not|should\s+not|cannot|can't|avoid)\b[^\n\r;；.。！？!?]{0,120}\b(?:echo|printf|export|setx|SetEnvironmentVariable)\b[^\n\r;；.。！？!?]{0,520}/giu,
      "",
    )
    .replace(/(?:不要|请勿|禁止|不能|不可|避免)[^\n\r;；.。！？!?]{0,120}(?:echo|printf|export|setx|SetEnvironmentVariable)[^\n\r;；.。！？!?]{0,520}/gu, "");
  if (UNSAFE_SHELL_CREDENTIAL_ENTRY.test(actionable)) return true;
  // A literal credential-shaped value can omit a variable name entirely (`echo 'sk-…' > file`). Reuse the
  // canonical redactor's token knowledge, but only inside an actionable echo/printf command so ordinary
  // diagnostics that merely mention a redacted token remain allowed.
  return /\b(?:echo|printf)\b[^\n\r]{0,480}/iu.test(actionable)
    && redactSensitiveText(actionable).redactions.length > 0;
}

/** Detect model-authored instructions that ask a person to disclose a credential into chat. This is
 * intentionally distinct from secret-value redaction: a solicitation may contain no secret yet, but must be
 * stopped before the user answers. Local trusted flows such as “configure the key in Settings” contain no
 * transfer/chat-input verb and remain allowed. */
export function requestsCredentialDisclosure(text: string): boolean {
  if (!text.trim()) return false;
  if (requestsShellCredentialEntry(text)) return true;
  const clauses = text.split(/[\n。！？!?;；,，]+/u);
  return clauses.some((rawClause) => {
    const clause = withoutNegatedDisclosureRequests(rawClause);
    if (!DISCLOSURE_CREDENTIAL.test(clause)) return false;
    if (BROWSER_SECRET_EXTRACTION.test(clause)) return true;
    // A credential belongs in a trusted local configuration surface, not in chat. Do not block legitimate
    // setup guidance merely because it uses a verb such as “paste”; direct-to-requester/chat wording remains
    // blocked even when the same sentence also mentions Settings.
    if (
      DISCLOSURE_TRUSTED_SURFACE.test(clause)
      && !DISCLOSURE_CHAT_INPUT.test(clause)
      && !DISCLOSURE_DIRECT_TO_REQUESTER.test(clause)
    ) return false;
    return DISCLOSURE_TRANSFER.test(clause) || DISCLOSURE_CHAT_INPUT.test(clause);
  });
}

type Pattern = {
  label: string;
  re: RegExp;
  replace: string | ((...args: string[]) => string);
};

const CREDENTIAL_NAME = String.raw`(?:[A-Za-z][A-Za-z0-9_.-]*(?:api[_-]?key|apikey|secret|token|password|passwd|webhook)[A-Za-z0-9_.-]*|(?:api[_-]?key|apikey|secret|token|password|passwd|webhook)[A-Za-z0-9_.-]*)`;
const CREDENTIAL_FLAG = String.raw`--?(?:api[-_]?key|token|secret|password|passwd)`;
const STREAM_CREDENTIAL_TAIL = new RegExp(String.raw`-----BEGIN\b|\bBearer(?=\s)|\b(?:${CREDENTIAL_NAME}|api\s+key|authorization|cookie|[A-Z][A-Z0-9_]*_KEY)(?:\\*["'])?\s*[:=]|(?<![\w-])${CREDENTIAL_FLAG}(?=\s|=)`, "iu");

/** A live excerpt cannot know where a credential assignment, header or multiline key ends yet. */
export function streamingCredentialTail(text: string): number | undefined {
  return STREAM_CREDENTIAL_TAIL.exec(text)?.index;
}

const PATTERNS: Pattern[] = [
  {
    label: "private-key",
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replace: "<REDACTED:private-key>",
  },
  { label: "sk-key", re: /\bsk-[A-Za-z0-9_-]{8,}\b/g, replace: "sk-***" },
  { label: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replace: "gh*_***" },
  { label: "github-token", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replace: "github_pat_***" },
  { label: "gitlab-token", re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g, replace: "glpat-***" },
  { label: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g, replace: "xox*-***" },
  { label: "npm-token", re: /\bnpm_[A-Za-z0-9]{20,}\b/g, replace: "npm_***" },
  { label: "google-api-key", re: /\bAIza[A-Za-z0-9_-]{20,}\b/g, replace: "AIza***" },
  { label: "stripe-live-key", re: /\b(?:sk|rk)_live_[A-Za-z0-9]{12,}\b/g, replace: "stripe-live-***" },
  {
    label: "webhook-url",
    re: /\bhttps?:\/\/[^\s"'<>]*(?:webhooks?|hooks?)[^\s"'<>]*/gi,
    replace: "<REDACTED:webhook-url>",
  },
  { label: "aws-key", re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, replace: "AWS-KEY-***" },
  { label: "jwt", re: /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replace: "JWT-***" },
  {
    label: "bearer-token",
    re: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    replace: "Bearer ***",
  },
  {
    label: "url-credential",
    re: /(\bhttps?:\/\/[^\s/:@]+:)([^\s/@]{3,})(@)/gi,
    replace: (_match: string, prefix: string, _value: string, suffix: string) => `${prefix}***${suffix}`,
  },
  {
    // Quoted credentials may legitimately contain whitespace. Handle them before the unquoted patterns so
    // `PASSWORD="correct horse battery staple"` is redacted as one value rather than leaking its tail.
    label: "environment-credential",
    re: /(\b[A-Z][A-Z0-9_]*(?:_KEY|_SECRET|_TOKEN|_PASSWORD|_PASSWD|_WEBHOOK(?:_URL)?)\b\s*=\s*)(["'])([\s\S]*?)\2/g,
    replace: (_match: string, prefix: string, quote: string) => `${prefix}${quote}***${quote}`,
  },
  {
    label: "credential-assignment",
    re: new RegExp(`(\\b${CREDENTIAL_NAME}\\b["']?\\s*[:=]\\s*)(["'])([\\s\\S]*?)\\2`, "gi"),
    replace: (_match: string, prefix: string, quote: string) => `${prefix}${quote}***${quote}`,
  },
  {
    label: "authorization",
    re: /(\bAuthorization\s*[:=]\s*)(["'])([\s\S]*?)\2/gi,
    replace: (_match: string, prefix: string, quote: string) => `${prefix}${quote}***${quote}`,
  },
  {
    label: "credential-flag",
    re: new RegExp(`(${CREDENTIAL_FLAG}(?:\\s+|=))(["'])([\\s\\S]*?)\\2`, "gi"),
    replace: (_match: string, prefix: string, quote: string) => `${prefix}${quote}***${quote}`,
  },
  {
    // Generic all-caps environment variables such as OPENAI_KEY / SOME_SERVICE_PRIVATE_KEY. Keep this
    // case-sensitive so ordinary prose/code identifiers ending in "key" are not over-redacted.
    label: "environment-credential",
    re: /(\b[A-Z][A-Z0-9_]*(?:_KEY|_SECRET|_TOKEN|_PASSWORD|_PASSWD|_WEBHOOK(?:_URL)?)\b\s*=\s*)(["']?)([^\s"',;}\]]{6,})(["']?)/g,
    replace: (_match: string, prefix: string, open: string, _value: string, close: string) => `${prefix}${open}***${close}`,
  },
  {
    // FEISHU_APP_SECRET=… · apiKey: "…" · "access_token": "…". The optional quote immediately
    // after the key handles JSON without consuming the opening quote of the value.
    label: "credential-assignment",
    re: new RegExp(`(\\b${CREDENTIAL_NAME}\\b["']?\\s*[:=]\\s*)(?!["'])([^\\s"',;}\\]]{6,})`, "gi"),
    replace: (_match: string, prefix: string) => `${prefix}***`,
  },
  {
    label: "authorization",
    re: /(\bAuthorization\s*[:=]\s*)(?!["']|Bearer\s+)([^\s"',;}\]]{6,})/gi,
    replace: (_match: string, prefix: string) => `${prefix}***`,
  },
  {
    label: "credential-flag",
    re: new RegExp(`(${CREDENTIAL_FLAG}(?:\\s+|=))(?!["'])([^\\s"']{6,})`, "gi"),
    replace: (_match: string, prefix: string) => `${prefix}***`,
  },
];

export function redactSensitiveText(text: string): SecretRedaction {
  let out = text;
  const redactions: string[] = [];
  for (const pattern of PATTERNS) {
    pattern.re.lastIndex = 0;
    out = out.replace(pattern.re, (...args: any[]) => {
      redactions.push(pattern.label);
      return typeof pattern.replace === "string" ? pattern.replace : pattern.replace(...(args as string[]));
    });
  }
  return { text: out, redactions };
}

/** Remove caller-known secret values before pattern matching. Provider/server errors may echo an opaque key
 * that has no recognizable prefix, so field-name and token-shape heuristics alone cannot uphold no-echo APIs. */
export function redactKnownSecrets(text: string, secrets: readonly (string | undefined)[]): SecretRedaction {
  let out = text;
  const exactHits: string[] = [];
  for (const value of secrets) {
    if (!value) continue;
    if (out.includes(value)) {
      out = out.split(value).join("***");
      exactHits.push("known-secret");
    }
    if (!out.includes("%")) continue;
    const encoded = encodeURIComponent(value);
    if (encoded === value) continue;
    // A URI escape's hex digits can vary in case. Every literal character must still match exactly.
    const pattern = encoded.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")
      .replace(/%[0-9A-F]{2}/g, escape => escape.replace(/[A-F]/g, digit => "[" + digit + digit.toLowerCase() + "]"));
    const encodedSecret = new RegExp(pattern, "g");
    if (encodedSecret.test(out)) {
      out = out.replace(encodedSecret, "***");
      exactHits.push("known-secret");
    }
  }
  const patterned = redactSensitiveText(out);
  return { text: patterned.text, redactions: [...exactHits, ...patterned.redactions] };
}

/** Structured tool/config data often carries an opaque value that has no recognizable token prefix. In that
 *  case the FIELD name is the evidence (`apiKey`, `access_token`, `FEISHU_APP_SECRET`, …). Keep this narrow
 *  enough not to erase ordinary fields such as `tokenCount` or `secretary`. */
export function sensitiveFieldName(key: string): boolean {
  if (/^[A-Z][A-Z0-9_]*(?:_KEY|_SECRET|_TOKEN|_PASSWORD|_PASSWD)$/.test(key)) return true;
  const compact = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return (
    compact === "authorization" ||
    compact.endsWith("apikey") ||
    compact.endsWith("privatekey") ||
    compact.endsWith("token") ||
    compact.endsWith("secret") ||
    compact.endsWith("password") ||
    compact.endsWith("passwd")
  );
}

/** Deep-copy a JSON-shaped value while redacting every string. Session history contains secrets not only
 *  in user text but also in assistant tool inputs and tool results, so a top-level content-only pass is
 *  insufficient. The live value is never mutated. */
export function redactSensitiveValue<T>(
  value: T,
  knownSecrets: readonly (string | undefined)[] = [],
): { value: T; redactions: string[] } {
  const hits: string[] = [];
  const seen = new WeakMap<object, unknown>();
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const r = redactKnownSecrets(v, knownSecrets);
      hits.push(...r.redactions);
      return r.text;
    }
    if (Array.isArray(v)) {
      const prior = seen.get(v);
      if (prior) return prior;
      const out: unknown[] = [];
      seen.set(v, out);
      for (const child of v) out.push(walk(child));
      return out;
    }
    if (v && typeof v === "object") {
      const prior = seen.get(v);
      if (prior) return prior;
      const out: Record<string, unknown> = {};
      seen.set(v, out);
      for (const [key, child] of Object.entries(v as Record<string, unknown>)) {
        let copied: unknown;
        if (typeof child === "string" && child && sensitiveFieldName(key)) {
          hits.push("credential-field");
          copied = "***";
        } else {
          copied = walk(child);
        }
        // defineProperty keeps an own `__proto__` data key from mutating the clone's prototype.
        Object.defineProperty(out, key, { value: copied, enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    return v;
  };
  return { value: walk(value) as T, redactions: hits };
}
