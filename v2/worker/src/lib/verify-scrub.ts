/**
 * Pure Web-API helpers for scrubbing `verify.env` values out of verification output, commands, and events.
 * Kept import-free so `lib/redact.ts` (reachable from browser/ingress bundles via `lib/reliable.ts`)
 * never pulls in `lib/run-verify.ts` or `node:crypto` via `lib/sandbox-env.ts`.
 *
 * All scanners are linear-time string/index passes (no backtracking regexes) that emit replacement spans
 * `[start, end)` on the input text and merge strictly overlapping spans so longer values and encoded forms
 * win over shorter substrings.
 */

/**
 * `verify.env` values shorter than this (including empty strings) are not scrubbed from recorded output,
 * so 1-3 character flags (e.g. `"1"`, `"0"`, `"yes"`, `"dev"`) do not mangle output text.
 */
export const VERIFY_SCRUB_MIN_LENGTH = 4;
const VERIFY_SCRUB_REPLACEMENT = "***";
const UTF8 = new TextEncoder();

interface Span {
  start: number;
  end: number;
}

export interface VerifyScrubber {
  readonly isEmpty: boolean;
  scrub(text: string): string;
}

function toBase64Bytes(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function bytesToHexLower(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function bytesToOctalContiguous(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(8).padStart(3, "0");
  }
  return out;
}

function bytesToOctalSpaced(bytes: Uint8Array): string {
  const parts: string[] = new Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    parts[i] = bytes[i]!.toString(8).padStart(3, "0");
  }
  return parts.join(" ");
}

function reverseCodePoints(text: string): string {
  return [...text].reverse().join("");
}

function reverseBytes(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[i] = bytes[bytes.length - 1 - i]!;
  }
  return out;
}

function isHexCode(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isOctalCode(c: number): boolean {
  return c >= 48 && c <= 55;
}

function isAsciiWs(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;
}

function isBase64Code(c: number): boolean {
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 43 || // +
    c === 47 || // /
    c === 61 || // =
    c === 45 || // -
    c === 95 // _
  );
}

function isAlnumCode(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function hexCharLower(c: number): string {
  return c >= 65 && c <= 70 ? String.fromCharCode(c + 32) : String.fromCharCode(c);
}

function isOctalByteAt(text: string, idx: number): boolean {
  const c0 = text.charCodeAt(idx);
  const c1 = text.charCodeAt(idx + 1);
  const c2 = text.charCodeAt(idx + 2);
  return c0 >= 48 && c0 <= 51 && isOctalCode(c1) && isOctalCode(c2);
}

function sortLongestFirst(set: Set<string>): string[] {
  return [...set].sort((a, b) => b.length - a.length);
}

function addBase64Variants(target: Set<string>, bytes: Uint8Array, includeReversed: boolean): void {
  const b64 = toBase64Bytes(bytes);
  const b64NoPad = b64.replace(/=+$/, "");
  const b64Url = b64.replace(/\+/g, "-").replace(/\//g, "_");
  const b64UrlNoPad = b64Url.replace(/=+$/, "");
  for (const v of [b64, b64NoPad, b64Url, b64UrlNoPad]) {
    if (v.length >= VERIFY_SCRUB_MIN_LENGTH) {
      target.add(v);
      if (includeReversed) target.add(reverseCodePoints(v));
    }
  }
}

/**
 * Collects unique contiguous scrubbing needles for every `verify.env` value of length >= VERIFY_SCRUB_MIN_LENGTH,
 * covering exact, reversed, shell-escaped (inner `shQuote`), JSON-escaped, URL-encoded, UTF-8 base64/base64url
 * (padded/unpadded and reversed), contiguous hex (lower/upper and reversed), and contiguous octal forms.
 * Sorted longest-first so longer values and encoded forms are replaced before shorter substrings.
 */
export function verifyEnvScrubNeedles(env?: Record<string, string>): string[] {
  if (!env) return [];
  const needles = new Set<string>();
  const add = (s: string) => {
    if (s.length >= VERIFY_SCRUB_MIN_LENGTH) needles.add(s);
  };
  for (const raw of Object.values(env)) {
    if (typeof raw !== "string" || raw.length < VERIFY_SCRUB_MIN_LENGTH) continue;
    add(raw);
    // Inner form of shQuote(raw): matches both `shQuote(raw)` (`'...'` -> `'***'`) and bash `set -x` (`export 'K=...'`).
    add(raw.replace(/'/g, `'\\''`));
    add(JSON.stringify(raw).slice(1, -1));
    try {
      const urlEncoded = encodeURIComponent(raw);
      add(urlEncoded);
      const urlLower = urlEncoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      if (urlLower !== urlEncoded) add(urlLower);
    } catch {
      // Unpaired UTF-16 surrogates throw URIError; the other forms still apply.
    }
    const reversed = reverseCodePoints(raw);
    if (reversed !== raw) {
      add(reversed);
      add(reversed.replace(/'/g, `'\\''`));
      add(JSON.stringify(reversed).slice(1, -1));
    }

    const bytes = UTF8.encode(raw);
    addBase64Variants(needles, bytes, true);
    const hexLower = bytesToHexLower(bytes);
    add(hexLower);
    add(hexLower.toUpperCase());
    const hexCharRev = reverseCodePoints(hexLower);
    add(hexCharRev);
    add(hexCharRev.toUpperCase());
    add(bytesToOctalContiguous(bytes));

    if (reversed !== raw) {
      const revBytes = UTF8.encode(reversed);
      addBase64Variants(needles, revBytes, false);
      const revHex = bytesToHexLower(revBytes);
      add(revHex);
      add(revHex.toUpperCase());
      add(bytesToOctalContiguous(revBytes));
    }
  }
  return sortLongestFirst(needles);
}

export function scrubWithNeedles(text: string, needles: readonly string[]): string {
  if (!text || !needles.length) return text;
  let out = text;
  for (const needle of needles) {
    if (out.includes(needle)) out = out.replaceAll(needle, VERIFY_SCRUB_REPLACEMENT);
  }
  return out;
}

interface HexDumpByte {
  start: number;
  end: number;
}

interface ParsedHexDumpLine {
  bytes: HexDumpByte[];
  hex: string;
  /** Start offset in `text` of the 1:1 ASCII column (`xxd` / `hexdump -C`), or -1 when absent (`od -tx1`). */
  asciiStart: number;
}

function parseHexDumpLine(text: string, lineStart: number, lineEnd: number): ParsedHexDumpLine | null {
  let p = lineStart;
  while (p < lineEnd && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) p++;
  const offsetStart = p;
  while (p < lineEnd && isHexCode(text.charCodeAt(p))) p++;
  const offsetLen = p - offsetStart;
  if (offsetLen < 6 || offsetLen > 16 || p >= lineEnd) return null;

  const isXxd = text.charCodeAt(p) === 58; // ':'
  if (isXxd) {
    p++;
    if (p >= lineEnd || (text.charCodeAt(p) !== 32 && text.charCodeAt(p) !== 9)) return null;
    while (p < lineEnd && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) p++;

    const bytes: HexDumpByte[] = [];
    let hex = "";
    let afterHex = p;
    while (p < lineEnd) {
      const tokStart = p;
      while (p < lineEnd && isHexCode(text.charCodeAt(p))) p++;
      const tokLen = p - tokStart;
      if (tokLen < 2 || tokLen > 8 || (tokLen & 1) !== 0) {
        p = tokStart;
        break;
      }
      // Must end at space or end of line so non-hex tokens (e.g. `abcdXYZ`) aren't misread.
      if (p < lineEnd && text.charCodeAt(p) !== 32 && text.charCodeAt(p) !== 9) {
        p = tokStart;
        break;
      }
      for (let i = tokStart; i < p; i += 2) {
        bytes.push({ start: i, end: i + 2 });
        hex += hexCharLower(text.charCodeAt(i)) + hexCharLower(text.charCodeAt(i + 1));
      }
      afterHex = p;
      // Two or more spaces mark the start of the xxd ASCII column.
      if (p + 1 < lineEnd && text.charCodeAt(p) === 32 && text.charCodeAt(p + 1) === 32) break;
      if (p < lineEnd && text.charCodeAt(p) === 32) p++;
      else break;
    }
    if (bytes.length === 0) return null;

    if (afterHex === lineEnd) return { bytes, hex, asciiStart: -1 };
    // Pure trailing whitespace without an ASCII column.
    let allSpaces = true;
    for (let i = afterHex; i < lineEnd; i++) {
      if (text.charCodeAt(i) !== 32 && text.charCodeAt(i) !== 9) {
        allSpaces = false;
        break;
      }
    }
    if (allSpaces) return { bytes, hex, asciiStart: -1 };

    // In `xxd`, the ASCII column has exactly `bytes.length` chars at the end of the line, preceded by >= 2 spaces.
    const asciiStart = lineEnd - bytes.length;
    if (asciiStart < afterHex + 2) return null;
    for (let i = afterHex; i < asciiStart; i++) {
      if (text.charCodeAt(i) !== 32) return null;
    }
    return { bytes, hex, asciiStart };
  }

  // `hexdump -C` (offset + 2 spaces + 2-hex bytes + `  |ASCII|`) or `od -tx1` (offset + space + 2-hex bytes).
  if (text.charCodeAt(p) !== 32 && text.charCodeAt(p) !== 9) return null;
  while (p < lineEnd && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) p++;

  const bytes: HexDumpByte[] = [];
  let hex = "";
  let afterHex = p;
  while (p < lineEnd) {
    if (p + 1 < lineEnd && isHexCode(text.charCodeAt(p)) && isHexCode(text.charCodeAt(p + 1))) {
      const nextPos = p + 2;
      if (nextPos === lineEnd || text.charCodeAt(nextPos) === 32 || text.charCodeAt(nextPos) === 9) {
        bytes.push({ start: p, end: nextPos });
        hex += hexCharLower(text.charCodeAt(p)) + hexCharLower(text.charCodeAt(p + 1));
        afterHex = nextPos;
        p = nextPos;
        // Advance across 1 or 2 spaces (`hexdump -C` puts 2 spaces between byte 7 and byte 8), stopping before `|`.
        let spaces = 0;
        while (p < lineEnd && text.charCodeAt(p) === 32) {
          spaces++;
          p++;
        }
        if (spaces === 0 || p >= lineEnd || text.charCodeAt(p) === 124 /* '|' */) break;
        if (spaces > 2) break;
        continue;
      }
    }
    break;
  }
  if (bytes.length === 0) return null;

  // Check remainder after the last hex byte.
  let q = afterHex;
  while (q < lineEnd && (text.charCodeAt(q) === 32 || text.charCodeAt(q) === 9)) q++;
  if (q === lineEnd) return { bytes, hex, asciiStart: -1 };

  // `hexdump -C` ASCII column: `|...bytes.length chars...|` followed only by optional whitespace.
  if (q >= afterHex + 2 && text.charCodeAt(q) === 124 /* '|' */) {
    const asciiStart = q + 1;
    const closePipe = asciiStart + bytes.length;
    if (closePipe < lineEnd && text.charCodeAt(closePipe) === 124 /* '|' */) {
      let trailingWs = true;
      for (let i = closePipe + 1; i < lineEnd; i++) {
        if (text.charCodeAt(i) !== 32 && text.charCodeAt(i) !== 9) {
          trailingWs = false;
          break;
        }
      }
      if (trailingWs) return { bytes, hex, asciiStart };
    }
  }
  return null;
}

function collectLiteralSpans(text: string, needles: readonly string[], spans: Span[]): void {
  for (const needle of needles) {
    let pos = 0;
    while ((pos = text.indexOf(needle, pos)) !== -1) {
      spans.push({ start: pos, end: pos + needle.length });
      pos += needle.length;
    }
  }
}

function collectBase64Spans(text: string, needles: readonly string[], spans: Span[]): void {
  if (!needles.length) return;
  const chars: string[] = [];
  const origIdx: number[] = [];
  let hasB64 = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (isBase64Code(c)) {
      chars.push(text[i]!);
      origIdx.push(i);
      hasB64 = true;
    } else if (!isAsciiWs(c)) {
      chars.push("\0");
      origIdx.push(i);
    }
  }
  if (!hasB64) return;
  const compact = chars.join("");
  for (const needle of needles) {
    let pos = 0;
    while ((pos = compact.indexOf(needle, pos)) !== -1) {
      spans.push({ start: origIdx[pos]!, end: origIdx[pos + needle.length - 1]! + 1 });
      pos += needle.length;
    }
  }
}

function collectHexStreamSpans(text: string, needles: readonly string[], spans: Span[]): void {
  if (!needles.length) return;
  const chars: string[] = [];
  const spanStart: number[] = [];
  const spanEnd: number[] = [];
  let hexCount = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    // Recognize `0xHH` / `0XHH` (not preceded by a hex char) and `\xHH` / `\XHH` prefixes.
    if (
      (c === 48 /* '0' */ && (i === 0 || !isHexCode(text.charCodeAt(i - 1)))) ||
      c === 92 /* '\\' */
    ) {
      const next = i + 1 < len ? text.charCodeAt(i + 1) : 0;
      if (
        (next === 120 /* 'x' */ || next === 88 /* 'X' */) &&
        i + 3 < len &&
        isHexCode(text.charCodeAt(i + 2)) &&
        isHexCode(text.charCodeAt(i + 3))
      ) {
        chars.push(hexCharLower(text.charCodeAt(i + 2)));
        spanStart.push(i);
        spanEnd.push(i + 3);
        hexCount++;
        i += 2; // Loop increments to i + 3 (the second hex digit of the byte).
        continue;
      }
    }
    if (isHexCode(c)) {
      chars.push(hexCharLower(c));
      spanStart.push(i);
      spanEnd.push(i + 1);
      hexCount++;
    } else if (isAsciiWs(c) || c === 58 /* ':' */ || c === 45 /* '-' */ || c === 44 /* ',' */) {
      // Allowed separator between hex bytes / groups.
    } else {
      chars.push("\0");
      spanStart.push(i);
      spanEnd.push(i + 1);
    }
  }
  if (hexCount < VERIFY_SCRUB_MIN_LENGTH * 2) return;
  const stream = chars.join("");
  for (const needle of needles) {
    let pos = 0;
    while ((pos = stream.indexOf(needle, pos)) !== -1) {
      spans.push({ start: spanStart[pos]!, end: spanEnd[pos + needle.length - 1]! });
      pos += needle.length;
    }
  }
}

function collectStructuredHexDumpSpans(text: string, needles: readonly string[], spans: Span[]): void {
  if (!needles.length) return;
  const runLines: ParsedHexDumpLine[] = [];

  const flushRun = () => {
    if (runLines.length === 0) return;
    let totalBytes = 0;
    for (const l of runLines) totalBytes += l.bytes.length;
    if (totalBytes >= VERIFY_SCRUB_MIN_LENGTH) {
      const lineIdxOfByte = new Int32Array(totalBytes);
      const byteIdxInLine = new Int32Array(totalBytes);
      let dumpHex = "";
      let b = 0;
      for (let li = 0; li < runLines.length; li++) {
        const l = runLines[li]!;
        dumpHex += l.hex;
        for (let bi = 0; bi < l.bytes.length; bi++) {
          lineIdxOfByte[b] = li;
          byteIdxInLine[b] = bi;
          b++;
        }
      }
      for (const needle of needles) {
        let pos = 0;
        while ((pos = dumpHex.indexOf(needle, pos)) !== -1) {
          if ((pos & 1) !== 0) {
            pos += 1;
            continue;
          }
          const startByte = pos >> 1;
          const endByte = (pos + needle.length) >> 1;
          let cur = startByte;
          while (cur < endByte) {
            const li = lineIdxOfByte[cur]!;
            const firstInLine = byteIdxInLine[cur]!;
            let lastInLine = firstInLine;
            cur++;
            while (cur < endByte && lineIdxOfByte[cur] === li) {
              lastInLine = byteIdxInLine[cur]!;
              cur++;
            }
            const line = runLines[li]!;
            spans.push({ start: line.bytes[firstInLine]!.start, end: line.bytes[lastInLine]!.end });
            if (line.asciiStart !== -1) {
              spans.push({ start: line.asciiStart + firstInLine, end: line.asciiStart + lastInLine + 1 });
            }
          }
          pos += needle.length;
        }
      }
    }
    runLines.length = 0;
  };

  let lineStart = 0;
  const len = text.length;
  while (lineStart <= len) {
    const nl = text.indexOf("\n", lineStart);
    const rawEnd = nl === -1 ? len : nl;
    const lineEnd = rawEnd > lineStart && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const parsed = lineEnd > lineStart ? parseHexDumpLine(text, lineStart, lineEnd) : null;
    if (parsed) {
      runLines.push(parsed);
    } else {
      flushRun();
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  flushRun();
}

interface OctalToken {
  oct: string;
  start: number;
  end: number;
  lineIdx: number;
  lineHasOffset: boolean;
}

function collectOctalSpans(text: string, needles: readonly string[], spans: Span[]): void {
  if (!needles.length) return;
  const run: OctalToken[] = [];

  const flushRun = () => {
    if (run.length >= VERIFY_SCRUB_MIN_LENGTH) {
      const runStr = run.map((t) => t.oct).join(" ");
      for (const needle of needles) {
        const needleBytes = (needle.length + 1) >> 2;
        let pos = 0;
        while ((pos = runStr.indexOf(needle, pos)) !== -1) {
          if ((pos & 3) !== 0) {
            pos += 1;
            continue;
          }
          const startTok = pos >> 2;
          const endTok = startTok + needleBytes;
          // If any line after the first in this match had a line offset (e.g. `od -b`), emit per-line spans so
          // offsets remain intact; otherwise emit one span across the entire matched octal sequence.
          let hasIntermediateOffset = false;
          const firstLine = run[startTok]!.lineIdx;
          for (let k = startTok + 1; k < endTok; k++) {
            if (run[k]!.lineIdx !== firstLine && run[k]!.lineHasOffset) {
              hasIntermediateOffset = true;
              break;
            }
          }
          if (!hasIntermediateOffset) {
            spans.push({ start: run[startTok]!.start, end: run[endTok - 1]!.end });
          } else {
            let k = startTok;
            while (k < endTok) {
              const li = run[k]!.lineIdx;
              const segStart = run[k]!.start;
              let segEnd = run[k]!.end;
              k++;
              while (k < endTok && run[k]!.lineIdx === li) {
                segEnd = run[k]!.end;
                k++;
              }
              spans.push({ start: segStart, end: segEnd });
            }
          }
          pos += needle.length;
        }
      }
    }
    run.length = 0;
  };

  let lineStart = 0;
  let lineIdx = 0;
  const len = text.length;
  while (lineStart <= len) {
    const nl = text.indexOf("\n", lineStart);
    const rawEnd = nl === -1 ? len : nl;
    const lineEnd = rawEnd > lineStart && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    let p = lineStart;
    while (p < lineEnd && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) p++;

    // Detect `od -b` / `od -to1` address offset at the start of a line (6..16 octal digits).
    let lineHasOffset = false;
    const offStart = p;
    while (p < lineEnd && isOctalCode(text.charCodeAt(p))) p++;
    const offLen = p - offStart;
    if (offLen >= 6 && offLen <= 16) {
      let wsEnd = p;
      while (wsEnd < lineEnd && (text.charCodeAt(wsEnd) === 32 || text.charCodeAt(wsEnd) === 9)) wsEnd++;
      if (wsEnd === lineEnd) {
        // Trailing byte-count offset line (e.g. `0000035`) terminates the dump.
        flushRun();
        if (nl === -1) break;
        lineStart = nl + 1;
        lineIdx++;
        continue;
      }
      if (
        wsEnd > p &&
        wsEnd + 3 <= lineEnd &&
        isOctalByteAt(text, wsEnd) &&
        (wsEnd + 3 === lineEnd || !isAlnumCode(text.charCodeAt(wsEnd + 3)))
      ) {
        lineHasOffset = true;
        p = wsEnd;
      } else {
        p = offStart;
      }
    } else {
      p = offStart;
    }

    while (p < lineEnd) {
      const c = text.charCodeAt(p);
      if (c === 32 || c === 9 || c === 58 /* ':' */ || c === 45 /* '-' */ || c === 44 /* ',' */) {
        p++;
        continue;
      }
      if (
        c === 92 /* '\\' */ &&
        p + 4 <= lineEnd &&
        isOctalByteAt(text, p + 1) &&
        (p + 4 === lineEnd || !isAlnumCode(text.charCodeAt(p + 4)))
      ) {
        run.push({ oct: text.slice(p + 1, p + 4), start: p, end: p + 4, lineIdx, lineHasOffset });
        p += 4;
        continue;
      }
      if (isAlnumCode(c)) {
        const tokStart = p;
        while (p < lineEnd && isAlnumCode(text.charCodeAt(p))) p++;
        if (p - tokStart === 3 && isOctalByteAt(text, tokStart)) {
          run.push({ oct: text.slice(tokStart, p), start: tokStart, end: p, lineIdx, lineHasOffset });
        } else {
          flushRun();
        }
        continue;
      }
      flushRun();
      p++;
    }

    if (nl === -1) break;
    lineStart = nl + 1;
    lineIdx++;
  }
  flushRun();
}

function applySpans(text: string, spans: Span[]): string {
  if (spans.length === 0) return text;
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Span[] = [];
  for (const s of spans) {
    if (s.end <= s.start) continue;
    const prev = merged[merged.length - 1];
    if (prev && s.start < prev.end) {
      if (s.end > prev.end) prev.end = s.end;
    } else {
      merged.push({ start: s.start, end: s.end });
    }
  }
  if (merged.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (const s of merged) {
    out += text.slice(cursor, s.start) + VERIFY_SCRUB_REPLACEMENT;
    cursor = s.end;
  }
  out += text.slice(cursor);
  return out;
}

const EMPTY_SCRUBBER: VerifyScrubber = {
  isEmpty: true,
  scrub: (text: string) => text,
};

/**
 * Compiles a reusable scrubber for `env` covering exact, shell-escaped, JSON-escaped, URL-encoded,
 * reversed, base64/base64url (padded, unpadded, reversed, and whitespace/line-wrapped), hex (contiguous,
 * separated, upper/lower/mixed, reversed, `od -tx1`, `xxd`, `hexdump -C`), and octal (`od -b`, `od -An -to1`,
 * separated and contiguous) forms of every `verify.env` value of length >= VERIFY_SCRUB_MIN_LENGTH.
 */
export function createVerifyScrubber(env?: Record<string, string>): VerifyScrubber {
  if (!env) return EMPTY_SCRUBBER;
  const literalSet = new Set<string>();
  const b64Set = new Set<string>();
  const hexSet = new Set<string>();
  const dumpHexSet = new Set<string>();
  const octSet = new Set<string>();

  const addLiteral = (s: string) => {
    if (s.length >= VERIFY_SCRUB_MIN_LENGTH) literalSet.add(s);
  };

  for (const raw of Object.values(env)) {
    if (typeof raw !== "string" || raw.length < VERIFY_SCRUB_MIN_LENGTH) continue;
    addLiteral(raw);
    addLiteral(raw.replace(/'/g, `'\\''`));
    addLiteral(JSON.stringify(raw).slice(1, -1));
    try {
      const urlEncoded = encodeURIComponent(raw);
      addLiteral(urlEncoded);
      const urlLower = urlEncoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      if (urlLower !== urlEncoded) addLiteral(urlLower);
    } catch {
      // Unpaired UTF-16 surrogates throw URIError; the other forms still apply.
    }

    const reversed = reverseCodePoints(raw);
    if (reversed !== raw) {
      addLiteral(reversed);
      addLiteral(reversed.replace(/'/g, `'\\''`));
      addLiteral(JSON.stringify(reversed).slice(1, -1));
    }

    const bytes = UTF8.encode(raw);
    addBase64Variants(b64Set, bytes, true);

    const hexLower = bytesToHexLower(bytes);
    hexSet.add(hexLower);
    dumpHexSet.add(hexLower);
    hexSet.add(reverseCodePoints(hexLower));

    const byteRev = reverseBytes(bytes);
    const byteRevHex = bytesToHexLower(byteRev);
    hexSet.add(byteRevHex);
    dumpHexSet.add(byteRevHex);

    addLiteral(bytesToOctalContiguous(bytes));
    octSet.add(bytesToOctalSpaced(bytes));
    octSet.add(bytesToOctalSpaced(byteRev));

    if (reversed !== raw) {
      const revBytes = UTF8.encode(reversed);
      addBase64Variants(b64Set, revBytes, false);
      const revHex = bytesToHexLower(revBytes);
      hexSet.add(revHex);
      dumpHexSet.add(revHex);
      addLiteral(bytesToOctalContiguous(revBytes));
      octSet.add(bytesToOctalSpaced(revBytes));
    }
  }

  if (literalSet.size === 0) return EMPTY_SCRUBBER;

  const literalNeedles = sortLongestFirst(literalSet);
  const b64Needles = sortLongestFirst(b64Set);
  const hexNeedles = sortLongestFirst(hexSet);
  const dumpHexNeedles = sortLongestFirst(dumpHexSet);
  const octNeedles = sortLongestFirst(octSet);

  return {
    isEmpty: false,
    scrub(text: string): string {
      if (!text) return text;
      const spans: Span[] = [];
      collectLiteralSpans(text, literalNeedles, spans);
      collectBase64Spans(text, b64Needles, spans);
      collectStructuredHexDumpSpans(text, dumpHexNeedles, spans);
      collectHexStreamSpans(text, hexNeedles, spans);
      collectOctalSpans(text, octNeedles, spans);
      return applySpans(text, spans);
    },
  };
}

/** Replaces every known `verify.env` value (length >= VERIFY_SCRUB_MIN_LENGTH) and common encoded forms with `"***"`. */
export function scrubVerifyOutput(text: string, env?: Record<string, string>): string {
  if (!text || !env) return text;
  return createVerifyScrubber(env).scrub(text);
}

export interface ScrubbableVerification {
  command?: unknown;
  stdout?: unknown;
  stderr?: unknown;
  error?: unknown;
}

/** Scrubs `verify.env` values from a `RunVerification`-shaped record using a compiled scrubber without mutating the input. */
export function scrubRunVerificationWith<T extends ScrubbableVerification>(verification: T, scrubber: VerifyScrubber): T {
  if (scrubber.isEmpty) return verification;
  const command = typeof verification.command === "string" ? scrubber.scrub(verification.command) : verification.command;
  const stdout = typeof verification.stdout === "string" ? scrubber.scrub(verification.stdout) : verification.stdout;
  const stderr = typeof verification.stderr === "string" ? scrubber.scrub(verification.stderr) : verification.stderr;
  const errObj =
    verification.error && typeof verification.error === "object" && !Array.isArray(verification.error)
      ? (verification.error as Record<string, unknown>)
      : null;
  const errorMessage = errObj && typeof errObj.message === "string" ? scrubber.scrub(errObj.message) : errObj?.message;
  const errorChanged = errObj !== null && errorMessage !== errObj.message;
  if (
    command === verification.command &&
    stdout === verification.stdout &&
    stderr === verification.stderr &&
    !errorChanged
  ) {
    return verification;
  }
  return {
    ...verification,
    ...(command !== verification.command ? { command } : {}),
    ...(stdout !== verification.stdout ? { stdout } : {}),
    ...(stderr !== verification.stderr ? { stderr } : {}),
    ...(errorChanged ? { error: { ...errObj, message: errorMessage } } : {}),
  };
}

/** Scrubs `verify.env` values from a `RunVerification`-shaped record without mutating the input. */
export function scrubRunVerification<T extends ScrubbableVerification>(verification: T, env?: Record<string, string>): T {
  return scrubRunVerificationWith(verification, createVerifyScrubber(env));
}
