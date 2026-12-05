// A-slice local-only contract. No production capability is advertised by this module.
import { randomBytes } from "node:crypto";

export const FILE_PREVIEW_CAPABILITY = "workspace.file-preview.v1";
export const PREVIEW_FORMATS = ["md", "csv"] as const;
export type PreviewFormat = typeof PREVIEW_FORMATS[number];
export const PREVIEW_LIMITS = Object.freeze({ md: 1_000_000, csv: 5_000_000 });
export const PREVIEW_RESULT_BYTES = Object.freeze({ md: 8 * 1024 * 1024, csv: 1024 * 1024 });
export const PREVIEW_OPERATION_MS = 3_000;
export const PREVIEW_POLL_MS = 2_000;
export const PREVIEW_REFERENCE_MS = 300_000;
export const PREVIEW_LEASE_MS = 300_000;
export const PREVIEW_TICKET_MS = 30_000;

type IdKind = "prf" | "prv" | "prt";
export type PreviewId<K extends IdKind = IdKind, F extends PreviewFormat = PreviewFormat> = `${K}1_${F}_${string}`;
export function isPreviewId<K extends IdKind>(value: unknown, kind: K, format?: PreviewFormat): value is PreviewId<K> {
  return typeof value === "string" && value.length === kind.length + (value.includes("_csv_") ? 6 : 5) + 32
    && new RegExp(`^${kind}1_${format ?? "(?:md|csv)"}_[a-f0-9]{32}$`, "u").test(value);
}
export function newPreviewId<K extends IdKind, F extends PreviewFormat>(kind: K, format: F): PreviewId<K, F> {
  return `${kind}1_${format}_${randomBytes(16).toString("hex")}`;
}
export function previewFormat(value: unknown): value is PreviewFormat { return value === "md" || value === "csv"; }
export function plain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
export function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
export type PreviewRequest = { op: "start"; referenceId: PreviewId<"prf"> } | { op: "close"; previewId: PreviewId<"prv"> };
export function parsePreviewRequest(value: unknown): PreviewRequest | undefined {
  if (!plain(value)) return;
  if (value.op === "start" && exact(value, ["op", "referenceId"]) && isPreviewId(value.referenceId, "prf"))
    return { op: "start", referenceId: value.referenceId };
  if (value.op === "close" && exact(value, ["op", "previewId"]) && isPreviewId(value.previewId, "prv"))
    return { op: "close", previewId: value.previewId };
}
export type PreviewRef = Readonly<{ referenceId: PreviewId<"prf">; format: PreviewFormat; name: string; bytes: number }>;
export type PreviewCell = { kind: "text"; display: string; clipped?: true };
export type PreviewContent =
  | { kind: "md"; presentation: "plain"; complete: true; text: string }
  | { kind: "csv"; rows: PreviewCell[][]; shownRows: number; shownColumns: number; totalRows?: number; moreRows: boolean | "unknown"; moreColumns: boolean | "unknown" };

// Fixed failure vocabulary for the future paired native transport. Never attach a
// path, exception, parser message or worker output to a failure result.
export type PreviewFailureReason = "not_authorized" | "unavailable" | "missing" | "changed" | "unsupported"
  | "too_large" | "invalid_format" | "budget_exceeded" | "busy" | "timeout" | "cancelled";
export type PreviewResult = { state: "ready"; previewId: PreviewId<"prv">; content: PreviewContent }
  | { state: PreviewFailureReason };

// Rollout remains empty until native P2, helper packaging and per-format review are complete.
export const ADVERTISED_PREVIEW_FORMATS: readonly PreviewFormat[] = Object.freeze([]);
export function negotiatedPreviewFormats(capabilities: unknown, formats: unknown, nativeBinding: boolean,
  reviewed: readonly PreviewFormat[] = ADVERTISED_PREVIEW_FORMATS): readonly PreviewFormat[] {
  if (!nativeBinding || !Array.isArray(capabilities) || !capabilities.includes(FILE_PREVIEW_CAPABILITY)
    || !Array.isArray(formats) || formats.length > 32) return [];
  // A newer Desk may advertise formats unknown to this Core. Ignore bounded
  // unfamiliar names, but reject malformed advertisements and never widen
  // the intersection with the independently reviewed local formats.
  for (const format of formats) {
    if (typeof format !== "string" || !format.length || format.length > 64 || /[\p{Cc}\p{Cf}]/u.test(format)) return [];
  }
  return PREVIEW_FORMATS.filter(format => reviewed.includes(format) && formats.includes(format));
}
export function projectPreviewRef<T extends object>(card: T, ref: PreviewRef, negotiated: readonly PreviewFormat[]): T | (T & { preview: PreviewRef }) {
  return negotiated.includes(ref.format) ? { ...card, preview: ref } : card;
}

const unsafeText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
const wellFormed = (text: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text);
const boundedText = (value: unknown, cap: number): value is string =>
  typeof value === "string" && value.length <= cap && wellFormed(value)
    && Buffer.byteLength(value, "utf8") <= cap && !unsafeText.test(value);
const count = (value: unknown, min: number, max: number): value is number =>
  Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max;

/** Worker output is untrusted. Canonical roundtrip rejects duplicate JSON keys, alternate framing
 * and unknown fields; the broker must reserialize this typed value, not forward the worker bytes.
 * Desk port must repeat the same validation before actual UI delivery. */
export function decodePreviewOutput(bytes: Uint8Array, format: PreviewFormat): PreviewContent | undefined {
  if (!previewFormat(format) || !bytes.length || bytes.length > PREVIEW_RESULT_BYTES[format]) return;
  try {
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const value: unknown = JSON.parse(raw);
    if (!plain(value) || value.kind !== format) return;
    if (format === "md") {
      if (!exact(value, ["kind", "presentation", "complete", "text"]) || value.presentation !== "plain"
        || value.complete !== true || !boundedText(value.text, PREVIEW_LIMITS.md)) return;
      const result = { kind: "md", presentation: "plain", complete: true, text: value.text } as const;
      return JSON.stringify(result) === raw ? result : undefined;
    }
    if (!exact(value, ["kind", "rows", "shownRows", "shownColumns", "totalRows", "moreRows", "moreColumns"])
      || !Array.isArray(value.rows) || value.rows.length > 200 || !count(value.shownRows, 0, 200)
      || !count(value.shownColumns, 0, 50) || !count(value.totalRows, 0, PREVIEW_LIMITS.csv)
      || value.shownRows !== value.rows.length || value.shownRows !== Math.min(value.totalRows, 200)
      || value.moreRows !== (value.totalRows > 200) || typeof value.moreColumns !== "boolean") return;
    const rows: PreviewCell[][] = [];
    let maxColumns = 0;
    for (const row of value.rows) {
      if (!Array.isArray(row) || row.length < 1 || row.length > 50) return;
      const resultRow: PreviewCell[] = [];
      for (const cell of row) {
        if (!plain(cell) || cell.kind !== "text" || !boundedText(cell.display, 4096)) return;
        const clipped = Object.hasOwn(cell, "clipped");
        if (!exact(cell, clipped ? ["kind", "display", "clipped"] : ["kind", "display"]) || clipped && cell.clipped !== true) return;
        resultRow.push(clipped ? { kind: "text", display: cell.display, clipped: true } : { kind: "text", display: cell.display });
      }
      maxColumns = Math.max(maxColumns, row.length);
      rows.push(resultRow);
    }
    if (maxColumns !== value.shownColumns || value.totalRows === 0 && value.moreColumns) return;
    const result = { kind: "csv", rows, shownRows: value.shownRows, shownColumns: value.shownColumns,
      totalRows: value.totalRows, moreRows: value.moreRows, moreColumns: value.moreColumns } as const;
    return JSON.stringify(result) === raw ? result : undefined;
  } catch { return; }
}

/** Display-only transformation. Raw text remains data for the explicit copy action, never markup. */
export function visiblePreviewText(text: string): string {
  // Cf includes supplementary tag characters. Preserve the prior explicit
  // treatment of reserved U+2065, and escape whole code points rather than
  // leaking a partial UTF-16 surrogate. No normalization of the raw text.
  return text.replace(/[\p{Cf}\u2065]/gu, c => {
    const code = c.codePointAt(0)!;
    return code <= 0xffff ? `\\u${code.toString(16).padStart(4, "0")}` : `\\u{${code.toString(16)}}`;
  });
}
