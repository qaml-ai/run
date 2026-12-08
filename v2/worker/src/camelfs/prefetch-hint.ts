/**
 * Last-boot prefetch hints. A workspace VM's daemon records the committed files its commands read first, in order
 * (camelfsd `firsttouch.go`), and returns that list with a command's result (`firstTouch`). The lineage keeps one
 * list per ref (`prefetch_hints`), and the next VM on that ref gets it at mount (`prefetchHint`), so its background
 * prefetch fetches those files before walking the tree.
 *
 * A hint only: it never changes what a read returns (every blob is still checked against its hash), and failing to
 * read or write it never fails a boot or a command. Bounded in paths and bytes; a newer boot's list goes first and
 * the older one's remaining paths follow, so a short boot (one `ls`) does not erase what an earlier boot imported.
 */

export const PREFETCH_HINT_MAX_PATHS = 4096;
/** The stored list's path text, in UTF-16 code units (well under SQLite's 2 MB row). */
export const PREFETCH_HINT_MAX_CHARS = 256 * 1024;
const MAX_PATH_CHARS = 4096;

/** The daemon's `firstTouch`, as workspace-relative paths (anything else dropped), each once, bounded. */
export function normalizeFirstTouch(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  let chars = 0;
  for (const p of raw) {
    if (typeof p !== "string" || p.length === 0 || p.length > MAX_PATH_CHARS) continue;
    if (p.startsWith("/") || p.includes("\0") || p.split("/").some((s) => s === "" || s === "." || s === "..")) continue;
    if (seen.has(p)) continue;
    if (out.length >= PREFETCH_HINT_MAX_PATHS || chars + p.length > PREFETCH_HINT_MAX_CHARS) break;
    seen.add(p);
    out.push(p);
    chars += p.length;
  }
  return out;
}

/** The newest boot's list first, then the earlier hint's paths it does not hold, within the bounds. */
export function mergePrefetchHint(newest: string[], previous: string[]): string[] {
  return normalizeFirstTouch([...newest, ...previous]);
}

export function parseStoredHint(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    return normalizeFirstTouch(JSON.parse(json));
  } catch {
    return [];
  }
}
