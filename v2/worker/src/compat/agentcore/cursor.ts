/**
 * Pagination tokens for the AgentCore facade. Pure (no bindings), so the round trip is unit-tested.
 *
 * Keyset cursors hold the sort key of the last row returned, tagged with the listing they belong to. Every cursor the
 * store emits decodes again: numbers only need to be finite (the values come from SQLite integers), strings are
 * UTF-8 safe. Offset tokens serve listings that are small by construction (memories, one top-K result).
 */
const utf8 = new TextEncoder();

function b64(s: string): string {
  let bin = "";
  for (const b of utf8.encode(s)) bin += String.fromCharCode(b);
  return btoa(bin);
}

function unb64(s: string): string {
  const bin = atob(s);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

export type Pos = Array<string | number>;

export function encodeCursor(kind: string, pos: Pos): string {
  return b64(JSON.stringify({ k: kind, p: pos }));
}

/** The position in `token`, null when there is no token; throws `invalid_token` for anything else. */
export function decodeCursor(kind: string, token: string | undefined, shape: Array<"s" | "n">): Pos | null {
  if (!token) return null;
  try {
    const parsed = JSON.parse(unb64(token)) as { k?: unknown; p?: unknown };
    if (parsed.k === kind && Array.isArray(parsed.p) && parsed.p.length === shape.length &&
        parsed.p.every((v, i) => (shape[i] === "n" ? typeof v === "number" && Number.isFinite(v) : typeof v === "string" && v.length <= 1024))) {
      return parsed.p as Pos;
    }
  } catch {
    // fall through
  }
  throw new Error("invalid_token");
}

export function encodeOffset(offset: number): string {
  return btoa(JSON.stringify({ o: offset }));
}

export function decodeToken(token: string | undefined | null): number {
  if (!token) return 0;
  try {
    const parsed = JSON.parse(atob(token)) as { o?: unknown };
    if (typeof parsed.o === "number" && Number.isSafeInteger(parsed.o) && parsed.o >= 0) return parsed.o;
  } catch {
    // fall through
  }
  throw new Error("invalid_token");
}
