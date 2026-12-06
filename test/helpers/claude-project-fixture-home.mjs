// Claude's synthetic project index uses the full absolute project path with
// slashes replaced by hyphens. Keep these test-only roots valid independently
// of the caller's TMPDIR (for example a private folder named run.123).
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function claudeProjectFixtureHome(prefix) {
  const base = realpathSync.native(tmpdir());
  const validSlug = path => /^-[a-z0-9_-]+$/iu.test(path.replaceAll("/", "-"));
  // Only the Darwin note-folder fixtures use this helper. /private/tmp is the
  // real canonical system temp root; mkdtemp creates a unique private directory.
  const selected = validSlug(base) ? base : realpathSync.native("/private/tmp");
  if (!validSlug(selected)) throw new Error("No valid synthetic Claude project fixture root");
  return realpathSync.native(mkdtempSync(join(selected, prefix)));
}
