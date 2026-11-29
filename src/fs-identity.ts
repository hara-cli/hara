export interface FileIdentity {
  readonly dev: number | bigint;
  readonly ino: number | bigint;
}

/** Keep safe legacy JSON numbers and preserve the entire native uint64 for larger file IDs. */
export type PersistentFileId = string | number;
export function isPersistentFileId(value: unknown): value is PersistentFileId {
  return typeof value === "number" ? Number.isSafeInteger(value) && value >= 0
    : typeof value === "string" && /^(?:0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= 0xffffffffffffffffn;
}

export function serializePersistentFileId(native: bigint): PersistentFileId {
  if (typeof native !== "bigint" || native < 0n || native > 0xffffffffffffffffn) {
    throw new Error("unsupported native file identity");
  }
  return native <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(native) : String(native);
}

/**
 * Correlate an already-open descriptor with a stat of the same bounded path. Node on Windows may report
 * a volume-derived `dev` for fstat and `0` for lstat/stat of that exact NTFS file. Its file id (`ino`) stays
 * stable, and the caller has already fixed the path/parent boundary, so requiring `dev` there rejects valid
 * files without adding an identity fence. POSIX retains the ordinary device + inode comparison.
 *
 * Do not use this to decide whether two arbitrary Windows paths are hard links across unrelated roots.
 */
export function sameOpenedFileIdentity(
  left: FileIdentity,
  right: FileIdentity,
  platform: string = process.platform,
): boolean {
  return left.ino === right.ino && (platform === "win32" || left.dev === right.dev);
}
