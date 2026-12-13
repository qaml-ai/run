type Fields = Record<string, unknown>;
const utf8 = new TextEncoder();

export function jsonBytes(value: unknown, fallback = ""): number {
  return utf8.encode(JSON.stringify(value) ?? fallback).byteLength;
}

// The caller supplies a cut within the string. Don't split a UTF-16 pair.
export function headOf(text: string, units: number): string {
  const code = text.charCodeAt(units - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? units - 1 : units);
}

/** Keep the first field on ties. Account replies consider nonempty arrays before scalars. */
export function largestField(fields: Fields, keys = Object.keys(fields), fallback = "") {
  let largest: string | undefined;
  let size = -1;
  for (const key of keys) {
    const bytes = jsonBytes(fields[key], fallback);
    if (bytes > size) {
      largest = key;
      size = bytes;
    }
  }
  return largest;
}

/** Rebuild after each reduction so the budget includes notes and the repaired cursor. */
export function replyParts(reply: Fields, keys: readonly string[], options: {
  reserved?: ReadonlySet<string>;
  strictNotes?: boolean;
  restHint?: string;
  sanitizeError?: (error: unknown) => unknown;
} = {}) {
  const head: Fields = {};
  const body: Fields = {};
  for (const key of keys) if (reply[key] !== undefined) head[key] = reply[key];
  if (options.sanitizeError && head.error !== undefined) head.error = options.sanitizeError(head.error);
  for (const [key, value] of Object.entries(reply)) {
    if (!(options.reserved?.has(key) ?? (key in head)) && value !== undefined) body[key] = value;
  }
  const prior = head.truncated;
  const notes: Record<string, string> =
    options.strictNotes && (!prior || typeof prior !== "object" || Array.isArray(prior))
      ? {} : { ...(prior as Record<string, string> | undefined) };
  const original: Record<string, number> = {};
  const assemble = (...sections: Fields[]) => {
    const out: Fields = {};
    for (const key of keys) {
      if (key === "truncated") {
        if (Object.keys(notes).length) out.truncated = notes;
      } else if (key === "hint" && "restHint" in options) {
        const hint = head.hint ?? (Object.keys(notes).length ? options.restHint : undefined);
        if (hint !== undefined) out.hint = hint;
      } else if (head[key] !== undefined) {
        out[key] = head[key];
      }
    }
    return sections.length ? Object.assign(out, ...sections) as Fields : Object.assign(out, body);
  };
  return { head, body, notes, original, assemble };
}
