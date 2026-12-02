// Agent list search by key prefix, ignoring case (V2-L27).

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * An agent key as `agents_index.agent_key_lc` stores it: lowercased (Unicode, not locale-dependent). A lone surrogate
 * becomes U+FFFD first, as it does on its way into SQLite's UTF-8, so a stored key and a searched prefix fold alike.
 */
export function foldAgentKey(key: string): string {
  return key.replace(LONE_SURROGATE, "�").toLowerCase();
}

/**
 * The smallest string greater than every string that starts with `prefix`, or null when there is none (the prefix is
 * all U+10FFFF). Strings starting with `prefix` are exactly those in [prefix, end): the last code point goes up by
 * one, skipping the surrogate range. Code point order is UTF-8 byte order, which SQLite's binary collation compares.
 */
export function prefixRangeEnd(prefix: string): string | null {
  const points = [...prefix.replace(LONE_SURROGATE, "�")].map(ch => ch.codePointAt(0)!);
  while (points.length) {
    const last = points.pop()!;
    if (last < 0x10ffff) {
      points.push(last + 1 === 0xd800 ? 0xe000 : last + 1);
      return String.fromCodePoint(...points);
    }
  }
  return null;
}
