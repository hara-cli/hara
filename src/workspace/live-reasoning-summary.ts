import { redactKnownSecrets, streamingCredentialTail } from "../security/secrets.js";

export const WORKSPACE_PUBLIC_REASONING_CAPABILITY = "workspace.live-trace.reasoning-summary.v1";
const MAX_TEXT = 2_000;
export const MAX_LIVE_TEXT_INPUT = 8_192;
const MAX_KNOWN_SECRET_CHARS = 16_384;
export const stripLiveTextControls = (value: string) => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cf}]/gu, "");

export interface WorkspacePublicReasoningSummary { text: string; truncated: boolean }

/** An attempt-local display buffer. Publish only at a stable boundary, after inspecting the whole
 * bounded stream. Contextual credentials may span whitespace, so mask their entire uncertain tail. */
export class LiveReasoningSummary {
  private raw = "";
  private inputChars = 0;
  private overflow = false;
  private muted = false;
  private readonly known = new Set<string>();
  private secretChars = 0;
  private cached?: WorkspacePublicReasoningSummary;
  private dirty = false;

  constructor(private readonly accept?: (text: string) => boolean) {}

  push(delta: string, secrets: readonly string[]): void {
    if (this.muted || this.overflow || !delta) return;
    for (const secret of secrets) {
      if (secret.length > MAX_KNOWN_SECRET_CHARS) { this.mute(); return; }
      for (const value of [stripLiveTextControls(secret), JSON.stringify(secret).slice(1, -1)]) {
        if (!value || this.known.has(value)) continue;
        this.secretChars += value.length;
        if (this.secretChars > MAX_KNOWN_SECRET_CHARS) { this.mute(); return; }
        this.known.add(value);
      }
    }
    const remaining = MAX_LIVE_TEXT_INPUT - this.inputChars;
    this.overflow = delta.length > remaining;
    this.raw += stripLiveTextControls(delta.slice(0, remaining));
    this.inputChars += Math.min(remaining, delta.length);
    this.dirty = true;
  }

  snapshot(): WorkspacePublicReasoningSummary | undefined {
    if (this.dirty) {
      this.cached = this.project(false);
      this.dirty = false;
    }
    return this.cached;
  }

  finish(): void {
    this.cached = this.project(true);
    this.dirty = false;
  }

  private mute(): void {
    this.muted = true;
    this.raw = "";
    this.known.clear();
    this.cached = undefined;
    this.dirty = false;
  }

  private project(final: boolean): WorkspacePublicReasoningSummary | undefined {
    if (this.muted || !this.raw) return;
    const raw = this.raw;
    if (this.accept && !this.accept(raw)) { this.mute(); return; }
    const complete = final && !this.overflow;
    let end = complete ? raw.length : 0;
    if (!complete) {
      for (const match of raw.matchAll(/[\s。！？]/gu)) end = match.index! + match[0].length;
      // A CJK sentence delimiter can be part of a URL. Let the shared redactor see the entire URL.
      const unfinishedUrl = /\bhttps?:\/\/\S*$/iu.exec(raw);
      if (unfinishedUrl) end = Math.min(end, unfinishedUrl.index);
    }
    const credential = streamingCredentialTail(raw);
    const boundary = credential === undefined ? end : Math.min(end, credential);
    end = boundary;
    if (!complete) {
      for (const secret of this.known) {
        // A known credential can contain spaces or sentence marks. Withhold even its first character.
        for (let start = Math.max(0, raw.length - secret.length + 1); start < end; start++) {
          if (secret.startsWith(raw.slice(start))) { end = start; break; }
        }
      }
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const secret of this.known) {
        for (let start = raw.indexOf(secret); start !== -1 && start < end; start = raw.indexOf(secret, start + 1)) {
          if (start + secret.length > end) { end = start; changed = true; }
        }
      }
    }
    try {
      const safe = redactKnownSecrets(raw.slice(0, end), [...this.known].sort((a, b) => b.length - a.length)).text.trim();
      const text = credential !== undefined && credential <= boundary ? (safe + " ***").trim() : safe;
      const characters = Array.from(text);
      const truncated = this.overflow || characters.length > MAX_TEXT;
      if (!text && !truncated) return;
      return Object.freeze({ text: characters.slice(0, MAX_TEXT).join(""), truncated });
    } catch { return; }
  }
}
