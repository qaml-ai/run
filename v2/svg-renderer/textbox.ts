import { analyzeParagraphBidi, splitFontRunsSlice } from "./fonts/coverage.ts";

export type Box = { x: number; y: number; width: number; height: number };
export type MeasureText = (text: string, font: string, fontSize?: number) => Box | undefined;
/** Ink bounds of a laid-out line; `runs` is set only when the line is drawn as several positioned font runs. */
type LineBox = Box & { runs?: Array<{ text: string; offset: number }> };
export interface InheritedStyle {
  "font-family"?: string;
  "font-weight"?: string;
  "font-style"?: string;
  "font-size"?: string;
  "letter-spacing"?: string;
  fill?: string;
}

const referenceSize = 100;
const margin = 0.98;
const metricSample = "Ágjpq|";

// Line-break opportunities inside a token with no spaces: between any two CJK characters (Han, kana, Hangul,
// bopomofo, CJK punctuation and fullwidth forms), except before closing punctuation / small kana / the prolonged
// sound mark and after opening brackets (the common kinsoku rules), and at Thai word boundaries from Intl.Segmenter.
const cjkCharacter = /[\u2e80-\u2fff\u3000-\u303f\u3041-\u30ff\u3105-\u312f\u3131-\u318e\u3190-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua960-\ua97f\uac00-\ud7ff\uf900-\ufaff\ufe30-\ufe4f\uff01-\uffef\u{20000}-\u{3ffff}]/u;
const noBreakBefore = /[\u3001-\u3002\u3005\u3009\u300b\u300d\u300f\u3011\u3015\u3017\u3019\u301b-\u301c\u301f\u3041\u3043\u3045\u3047\u3049\u3063\u3083\u3085\u3087\u308e\u309d-\u309e\u30a1\u30a3\u30a5\u30a7\u30a9\u30c3\u30e3\u30e5\u30e7\u30ee\u30fc-\u30fe\uff01\uff09\uff0c\uff0e\uff1a-\uff1b\uff1f\uff3d\uff5d\uff60\uff63-\uff64]/u;
const noBreakAfter = /[\u3008\u300a\u300c\u300e\u3010\u3014\u3016\u3018\u301a\u301d\uff08\uff3b\uff5b\uff5f\uff62]/u;
const thaiCharacter = /[\u0e00-\u0e7f]/u;
let thaiSegmenter: Intl.Segmenter | undefined | null;

function splitCjk(token: string): string[] {
  const units: string[] = [];
  let current = "";
  let previous = "";
  for (const character of token) {
    if (current && cjkCharacter.test(previous) && cjkCharacter.test(character) &&
        !noBreakBefore.test(character) && !noBreakAfter.test(previous)) {
      units.push(current);
      current = "";
    }
    current += character;
    previous = character;
  }
  if (current) units.push(current);
  return units;
}

function splitThaiWords(token: string): string[] {
  if (thaiSegmenter === undefined) {
    thaiSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("th", { granularity: "word" }) : null;
  }
  if (!thaiSegmenter) return [token];
  return Array.from(thaiSegmenter.segment(token), ({ segment }) => segment);
}

/** Splits a space-delimited token at the script-internal break opportunities above; Latin tokens come back whole. */
export function splitBreakOpportunities(token: string): string[] {
  const pieces = thaiCharacter.test(token) ? splitThaiWords(token) : [token];
  return cjkCharacter.test(token) ? pieces.flatMap(splitCjk) : pieces;
}

const PASS_THROUGH_VISUAL_ATTRS = [
  "id",
  "class",
  "stroke",
  "stroke-width",
  "stroke-linejoin",
  "stroke-linecap",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "opacity",
  "fill-opacity",
  "stroke-opacity",
  "transform",
  "filter",
  "text-decoration",
  "paint-order",
  "clip-path",
  "mask",
  "visibility",
] as const;

const LOCKED_STYLE_PROPS = new Set([
  "font",
  "font-family",
  "font-weight",
  "font-style",
  "font-size",
  "line-height",
  "text-anchor",
  "letter-spacing",
  "dominant-baseline",
  "alignment-baseline",
  "word-spacing",
  "writing-mode",
  "baseline-shift",
  "direction",
  "unicode-bidi",
  "fill",
]);

export const escapeXml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function cleanPreview(text: string): string {
  const normalized = text.replaceAll("\u200c", "").replace(/\s+/g, " ").trim();
  return normalized.length > 32 ? `${normalized.slice(0, 32)}…` : normalized;
}

export function extractFontShorthand(value: string): Partial<InheritedStyle> & { "font-size"?: string } {
  const result: Partial<InheritedStyle> & { "font-size"?: string } = {};
  const cleaned = value.replace(/\s*!important\s*$/i, "").trim();
  const sizeMatch = cleaned.match(
    /(?:^|\s)((?:\d+(?:\.\d+)?|\.\d+)(?:px|pt|em|rem|ex|ch|vw|vh|vmin|vmax|%|cm|mm|in|pc)|xx-small|x-small|small|medium|large|x-large|xx-large|smaller|larger)(?:\s*\/\s*(?:normal|(?:\d+(?:\.\d+)?|\.\d+)(?:px|pt|em|rem|%|cm|mm|in|pc)?))?\s+(.+)$/i,
  );
  if (!sizeMatch) return result;
  const prefix = cleaned.slice(0, sizeMatch.index ?? 0).trim();
  const sizeToken = sizeMatch[1]!.trim();
  const familyToken = sizeMatch[2]!.trim();
  if (sizeToken) result["font-size"] = sizeToken;
  if (familyToken) result["font-family"] = familyToken;
  if (prefix) {
    for (const token of prefix.split(/\s+/)) {
      const lower = token.toLowerCase();
      if (lower === "italic" || lower === "oblique") {
        result["font-style"] = lower;
      } else if (lower === "bold" || lower === "bolder" || lower === "lighter" || /^(?:100|200|300|400|500|600|700|800|900)$/.test(lower)) {
        result["font-weight"] = lower;
      }
    }
  }
  return result;
}

export function parseStyleDeclarations(style: string | undefined): Array<[string, string]> {
  if (!style) return [];
  const declarations: Array<[string, string]> = [];
  let start = 0;
  let quote: string | null = null;
  for (let i = 0; i <= style.length; i++) {
    const ch = style[i];
    if (quote) {
      if (ch === quote && style[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ";" || i === style.length) {
      const segment = style.slice(start, i).trim();
      start = i + 1;
      if (!segment) continue;
      const colon = segment.indexOf(":");
      if (colon <= 0) continue;
      const prop = segment.slice(0, colon).trim().toLowerCase();
      const val = segment.slice(colon + 1).trim();
      if (prop && val) declarations.push([prop, val]);
    }
  }
  return declarations;
}

export function extractInheritedFromDeclarations(declarations: Array<[string, string]>): InheritedStyle {
  const out: InheritedStyle = {};
  for (const [prop, rawVal] of declarations) {
    const val = rawVal.replace(/\s*!important\s*$/i, "").trim();
    if (!val) continue;
    if (prop === "font") {
      const parsed = extractFontShorthand(val);
      if (parsed["font-family"]) out["font-family"] = parsed["font-family"];
      if (parsed["font-weight"]) out["font-weight"] = parsed["font-weight"];
      if (parsed["font-style"]) out["font-style"] = parsed["font-style"];
      if (parsed["font-size"]) out["font-size"] = parsed["font-size"];
    } else if (
      prop === "font-family" ||
      prop === "font-weight" ||
      prop === "font-style" ||
      prop === "font-size" ||
      prop === "letter-spacing" ||
      prop === "fill"
    ) {
      out[prop] = val;
    }
  }
  return out;
}

const setting = (attributes: Record<string, string>, name: string, preview: string, fallback?: number) => {
  const raw = attributes[name];
  if (raw === undefined && fallback !== undefined) return fallback;
  if (raw === undefined || !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:px)?$/.test(raw)) {
    throw new Error(`Textbox for "${preview}" needs a finite ${name}`);
  }
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value)) throw new Error(`Textbox for "${preview}" needs a finite ${name}`);
  return value;
};

const FIXED_LETTER_SPACING_UNITS: Record<string, number> = {
  "": 1,
  px: 1,
  pt: 96 / 72,
  pc: 16,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
};

interface ParsedLetterSpacing {
  value: number;
  unit: string;
  fixed: boolean;
}

function parseLetterSpacing(raw: string | undefined): ParsedLetterSpacing | undefined {
  if (!raw) return undefined;
  const match = raw.trim().match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(px|pt|pc|in|cm|mm|em)?$/i);
  if (!match) return undefined;
  const value = Number.parseFloat(match[1]!);
  if (!Number.isFinite(value) || value === 0) return undefined;
  const unit = (match[2] ?? "").toLowerCase();
  return { value, unit, fixed: unit !== "em" };
}

function letterSpacingGap(parsed: ParsedLetterSpacing | undefined, size: number): number {
  if (!parsed) return 0;
  if (parsed.unit === "em") return parsed.value * size;
  return parsed.value * (FIXED_LETTER_SPACING_UNITS[parsed.unit] ?? 0);
}

function parseNumericFontSize(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/\s*!important\s*$/i, "").trim();
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:px)?$/i.test(cleaned)) return undefined;
  const value = Number.parseFloat(cleaned);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

export function renderTextbox(
  attributes: Record<string, string>,
  text: string,
  measure: MeasureText,
  inherited?: InheritedStyle,
  boxIndex?: number,
): string {
  const preview = cleanPreview(text);
  const x = setting(attributes, "x", preview, 0);
  const y = setting(attributes, "y", preview, 0);
  const width = setting(attributes, "width", preview);
  const height = setting(attributes, "height", preview);
  const ownDecls = parseStyleDeclarations(attributes.style);
  const ownStyleInherited = extractInheritedFromDeclarations(ownDecls);

  const fallbackFontSize =
    parseNumericFontSize(ownStyleInherited["font-size"]) ??
    parseNumericFontSize(inherited?.["font-size"]) ??
    16;

  const maximum = setting(attributes, "font-size", preview, fallbackFontSize);
  const floor = Math.min(8, maximum);
  const minimum = Math.max(floor, setting(attributes, "min-font-size", preview, maximum * 0.6));
  const lineHeight = setting(attributes, "line-height", preview, 1.2);
  const align = attributes.align ?? "start";
  const valign = attributes.valign ?? "middle";
  if (width <= 0 || height <= 0 || maximum <= 0 || minimum > maximum || lineHeight <= 0 ||
      !["start", "middle", "end"].includes(align) || !["top", "middle", "bottom"].includes(valign)) {
    throw new Error(
      `Invalid textbox at (x=${x}, y=${y}, ${width}x${height}) for "${preview}": invalid dimensions, font sizes, line height or alignment`,
    );
  }
  if (!text.trim()) return "";

  const boxRefParts = [
    ...(boxIndex !== undefined ? [`#${boxIndex}`] : []),
    ...(attributes.id ? [`id="${attributes.id}"`] : []),
    `x=${x}, y=${y}, ${width}x${height}`,
  ];
  const boxLabel = `textbox (${boxRefParts.join(", ")})`;
  const safeMeasure: MeasureText = (value, font, fontSize) => {
    try {
      return measure(value, font, fontSize);
    } catch (err) {
      if (err instanceof Error && err.message.includes("measurement budget")) {
        throw new Error(`SVG textbox layout exceeds the measurement budget at ${boxLabel} for "${preview}"`);
      }
      throw err;
    }
  };

  const fontFamily = ownStyleInherited["font-family"] ?? attributes["font-family"] ?? inherited?.["font-family"] ?? "Noto Sans";
  const fontWeight = ownStyleInherited["font-weight"] ?? attributes["font-weight"] ?? inherited?.["font-weight"] ?? "normal";
  const fontStyle = ownStyleInherited["font-style"] ?? attributes["font-style"] ?? inherited?.["font-style"] ?? "normal";
  const letterSpacingRaw = ownStyleInherited["letter-spacing"] ?? attributes["letter-spacing"] ?? inherited?.["letter-spacing"];
  const hasLetterSpacing = letterSpacingRaw !== undefined && letterSpacingRaw.trim() !== "" && letterSpacingRaw.trim().toLowerCase() !== "normal";
  const letterSpacing = hasLetterSpacing ? letterSpacingRaw!.trim() : undefined;
  const fill = ownStyleInherited.fill ?? attributes.fill ?? inherited?.fill;

  const baseFontAttrs = ` font-family="${escapeXml(fontFamily)}" font-weight="${escapeXml(fontWeight)}" font-style="${escapeXml(fontStyle)}"`;
  const measureFontAttrs = letterSpacing !== undefined
    ? `${baseFontAttrs} letter-spacing="${escapeXml(letterSpacing)}"`
    : baseFontAttrs;

  // Non-zero fixed-unit letter-spacing (px, pt, etc.) does not scale linearly with font-size, so measure directly at candidate size.
  const parsedLetterSpacing = parseLetterSpacing(letterSpacing);
  const fixedPxLetterSpacing = parsedLetterSpacing?.fixed === true;

  const cached = new Map<string, LineBox>();
  const empty: Box = { x: 0, y: 0, width: 0, height: 0 };

  // Advance width (pen movement, including trailing spaces) of a run, as opposed to its ink bounds: the underline
  // resvg draws for `text-decoration` spans exactly the run's advance, so its bounding box measures it with the same
  // shaping and fonts that draw the text.
  // Runs recur across the prefixes the wrap bisection measures (only the last run of a prefix grows), so their ink
  // and advance measurements are cached by run text (and size, when letter-spacing forces exact-size measuring).
  const runInkCache = new Map<string, Box>();
  const runAdvanceCache = new Map<string, number>();
  const runInkOf = (value: string, size: number): Box => {
    const key = `${size}\0${value}`;
    let box = runInkCache.get(key);
    if (!box) {
      box = safeMeasure(value, measureFontAttrs, size) ?? empty;
      runInkCache.set(key, box);
    }
    return box;
  };
  const advanceOf = (value: string, size: number): number => {
    const key = `${size}\0${value}`;
    let advance = runAdvanceCache.get(key);
    if (advance === undefined) {
      const box = safeMeasure(value, `${measureFontAttrs} text-decoration="underline"`, size);
      advance = box ? Math.max(0, box.x + box.width) : 0;
      runAdvanceCache.set(key, advance);
    }
    return advance;
  };

  interface TextUnit {
    text: string;
    start: number;
    end: number;
  }
  interface WrappedLine {
    text: string;
    paragraphIndex: number;
    start: number;
    end: number;
  }

  const paragraphs = text.replace(/\r\n?/g, "\n").split("\n");
  const hasExplicitBreaks = paragraphs.length > 1;
  // Resolve UAX #9 bidi levels once per paragraph before line wrapping so soft breaks preserve paragraph bidi context.
  const paragraphBidi = paragraphs.map(analyzeParagraphBidi);
  const toUnits = (tokens: string[], baseOffset = 0): TextUnit[] => {
    let cursor = baseOffset;
    return tokens.map(token => {
      const len = Array.from(token).length;
      const unit: TextUnit = { text: token, start: cursor, end: cursor + len };
      cursor += len;
      return unit;
    });
  };
  const tokenize = (segment: string): TextUnit[] =>
    segment.length === 0
      ? []
      : toUnits((segment.match(/[^\s\-/,]*[\s\-/,]+|[^\s\-/,]+$/gu) ?? [segment]).flatMap(splitBreakOpportunities));
  const paragraphTokens = paragraphs.map(tokenize);

  // Ink bounds of one line. A line whose characters need more than one font bucket or bidi level is measured run by
  // run in visual order and placed at explicit offsets (see splitFontRunsSlice), because resvg 2.6.2 draws .notdef boxes
  // when a single chunk mixes scripts; a single-bucket LTR line is measured whole, exactly as before.
  const measureLine = (line: WrappedLine, size: number): LineBox => {
    const runs = splitFontRunsSlice(paragraphBidi[line.paragraphIndex]!, line.start, line.end);
    if (runs.length <= 1 && (runs.length === 0 || runs[0] === line.text)) {
      return safeMeasure(line.text, measureFontAttrs, size) ?? empty;
    }
    const inks = runs.map(run => runInkOf(run, size));
    const offsets: number[] = [];
    // resvg applies letter-spacing only between glyphs within a chunk, so preserve one gap between adjacent chunks
    // on the same line without adding trailing overhang after the last chunk.
    const interChunkGap = letterSpacingGap(parsedLetterSpacing, size);
    let pen = 0;
    for (let index = 0; index < runs.length; index++) {
      offsets.push(pen);
      if (index < runs.length - 1) pen += advanceOf(runs[index]!, size) + interChunkGap;
    }
    const placed = runs.map((value, index) => ({ text: value, offset: offsets[index]! }));
    const inked = inks.map((ink, index) => ({ ink, offset: offsets[index]! })).filter(({ ink }) => ink.width > 0 || ink.height > 0);
    if (inked.length === 0) return { ...empty, runs: placed };
    const left = Math.min(...inked.map(({ ink, offset }) => offset + ink.x));
    const right = Math.max(...inked.map(({ ink, offset }) => offset + ink.x + ink.width));
    const top = Math.min(...inked.map(({ ink }) => ink.y));
    const bottom = Math.max(...inked.map(({ ink }) => ink.y + ink.height));
    return { x: left, y: top, width: right - left, height: bottom - top, runs: placed };
  };

  const scaleLineBox = (box: LineBox, scale: number): LineBox => ({
    x: box.x * scale,
    y: box.y * scale,
    width: box.width * scale,
    height: box.height * scale,
    ...(box.runs ? { runs: box.runs.map(run => ({ text: run.text, offset: run.offset * scale })) } : {}),
  });

  const lineCacheKey = (line: WrappedLine): string =>
    paragraphBidi[line.paragraphIndex]!.hasRtl
      ? `rtl:${line.paragraphIndex}:${line.start}:${line.end}`
      : `ltr:${line.text}`;

  const boundsAt = (line: WrappedLine, size: number): LineBox => {
    const baseKey = lineCacheKey(line);
    if (fixedPxLetterSpacing) {
      const rounded = Math.round(size * 100) / 100;
      const key = `${rounded}\0${baseKey}`;
      let box = cached.get(key);
      if (!box) {
        box = measureLine(line, rounded);
        cached.set(key, box);
      }
      return box;
    }
    let box = cached.get(baseKey);
    if (!box) {
      box = measureLine(line, referenceSize);
      cached.set(baseKey, box);
    }
    return scaleLineBox(box, size / referenceSize);
  };

  const fits = (line: WrappedLine, size: number) => boundsAt(line, size).width <= width * margin;

  // Greedy wrap: each line takes the most units that fit. The count is found by bisection over the prefix length
  // (width grows with every unit, so "fits" is monotone), which measures O(log n) prefixes per line instead of one per
  // unit; that keeps CJK and Thai text, where every character is a break opportunity, inside the measurement budget.
  function wrap(size: number, paragraphIndex: number, units: TextUnit[]) {
    const lines: WrappedLine[] = [];
    const sliceLine = (from: number, to: number): WrappedLine => ({
      text: units.slice(from, to).map(unit => unit.text).join(""),
      paragraphIndex,
      start: units[from]!.start,
      end: units[to - 1]!.end,
    });
    let start = 0;
    while (start < units.length) {
      if (!fits(sliceLine(start, start + 1), size)) return;
      let low = 1;
      let high = units.length - start;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (fits(sliceLine(start, start + middle), size)) low = middle;
        else high = middle - 1;
      }
      lines.push(sliceLine(start, start + low));
      start += low;
    }
    return lines;
  }

  function wrapParagraphs(size: number, groupedUnits: TextUnit[][]) {
    const lines: WrappedLine[] = [];
    for (let paragraphIndex = 0; paragraphIndex < groupedUnits.length; paragraphIndex++) {
      const units = groupedUnits[paragraphIndex]!;
      if (units.length === 0) {
        lines.push({ text: "", paragraphIndex, start: 0, end: 0 });
        continue;
      }
      const wrappedPara = wrap(size, paragraphIndex, units);
      if (!wrappedPara) return;
      lines.push(...wrappedPara);
    }
    return lines;
  }

  function layout(lines: WrappedLine[], size: number) {
    const boxes = lines.map((line, index) => {
      if (!line.text.trim()) {
        return { line: line.text, index, x: 0, width: 0, top: index * size * lineHeight, height: 0, runs: undefined };
      }
      const box = boundsAt(line, size);
      return { line: line.text, index, x: box.x, width: box.width, top: box.y + index * size * lineHeight, height: box.height, runs: box.runs };
    });
    const nonEmpty = boxes.filter(box => box.line.trim().length > 0);
    const measured = nonEmpty.length > 0 ? nonEmpty : boxes;
    const top = Math.min(...measured.map(box => box.top));
    const bottom = Math.max(...measured.map(box => box.top + box.height));
    if (bottom - top > height * margin) return;
    return { boxes, top, height: bottom - top, size };
  }

  function wrapped(groupedUnits: TextUnit[][], low: number, high: number) {
    const at = (size: number) => {
      const lines = wrapParagraphs(size, groupedUnits);
      return lines && layout(lines, size);
    };
    let best = at(low);
    if (!best) return;
    const largest = at(high);
    if (largest) return largest;
    while (high - low > 0.25) {
      const middle = (low + high) / 2;
      const next = at(middle);
      if (next) {
        best = next;
        low = middle;
      } else high = middle;
    }
    return best;
  }

  let result: ReturnType<typeof layout>;
  if (hasExplicitBreaks) {
    result = wrapped(paragraphTokens, minimum, maximum);
  } else if (fixedPxLetterSpacing) {
    const singleUnit: TextUnit = { text: paragraphs[0]!, start: 0, end: paragraphBidi[0]!.chars.length };
    result = wrapped([[singleUnit]], minimum, maximum) ?? wrapped(paragraphTokens, minimum, maximum);
  } else {
    const fullLine: WrappedLine = { text: paragraphs[0]!, paragraphIndex: 0, start: 0, end: paragraphBidi[0]!.chars.length };
    const full = boundsAt(fullLine, referenceSize);
    const single = Math.min(maximum, width * margin * referenceSize / (full.width || 1),
      height * margin * referenceSize / (full.height || 1));
    result = single >= minimum ? layout([fullLine], single) : wrapped(paragraphTokens, minimum, maximum);
  }
  if (!result && floor < minimum) result = wrapped(paragraphTokens, floor, minimum);
  if (!result) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const brokenParagraphs = paragraphTokens.map((units, paragraphIndex) =>
      units.flatMap(unit => fits({ ...unit, paragraphIndex }, floor) ? [unit]
        : toUnits(Array.from(segmenter.segment(unit.text), ({ segment }) => segment), unit.start)),
    );
    const lines = wrapParagraphs(floor, brokenParagraphs);
    result = lines && layout(lines, floor);
  }
  if (!result) {
    throw new Error(`Textbox at (x=${x}, y=${y}, ${width}x${height}) for "${preview}" is too small to fit its text`);
  }

  const { boxes, size } = result;
  const valignFactor = valign === "top" ? 0 : valign === "bottom" ? 1 : 0.5;
  const metricRef = safeMeasure(metricSample, baseFontAttrs, referenceSize);
  let top: number;
  if (metricRef && metricRef.height > 0) {
    const scale = size / referenceSize;
    const metricTop = metricRef.y * scale;
    const metricBottom = (metricRef.y + metricRef.height) * scale;
    const blockMetricHeight = (metricBottom - metricTop) + (boxes.length - 1) * size * lineHeight;
    const idealTop = y - metricTop + (height - blockMetricHeight) * valignFactor;
    const minTop = y - result.top;
    const maxTop = y + height - (result.top + result.height);
    top = Math.min(maxTop, Math.max(minTop, idealTop));
  } else {
    top = y - result.top + (height - result.height) * valignFactor;
  }

  const extraAttrs = PASS_THROUGH_VISUAL_ATTRS.flatMap(name =>
    attributes[name] === undefined ? [] : [` ${name}="${escapeXml(attributes[name]!)}"`],
  ).join("");

  const preservedStyleDecls = ownDecls
    .filter(([prop]) => !LOCKED_STYLE_PROPS.has(prop))
    .map(([prop, val]) => `${prop}:${val}`);

  const lockedLayoutDecls = [
    `font-size:${size}px`,
    `font-family:${fontFamily}`,
    `font-weight:${fontWeight}`,
    `font-style:${fontStyle}`,
    "text-anchor:start",
    `letter-spacing:${letterSpacing ?? "normal"}`,
    "dominant-baseline:auto",
    "alignment-baseline:auto",
    "word-spacing:0",
    "writing-mode:horizontal-tb",
    "baseline-shift:0",
    "direction:ltr",
    "unicode-bidi:normal",
  ];
  const tspanLockedStyle = lockedLayoutDecls.join(";");
  const mergedStyle = [
    ...preservedStyleDecls,
    ...lockedLayoutDecls,
    ...(fill !== undefined ? [`fill:${fill}`] : []),
  ].join(";");
  const fillAttr = fill === undefined ? "" : ` fill="${escapeXml(fill)}"`;

  return `<text${measureFontAttrs}${fillAttr} font-size="${size}" text-anchor="start"${extraAttrs} style="${escapeXml(mergedStyle)}" xml:space="preserve">` +
    boxes.filter(box => box.line.trim().length > 0).map(box => {
      const left = x - box.x + (width - box.width) * (align === "start" ? 0 : align === "end" ? 1 : 0.5);
      const lineY = top + box.index * size * lineHeight;
      // One absolutely positioned chunk per font run: each starts a new text chunk in SVG, so resvg shapes it on
      // its own and the mixed-script fallback failure (.notdef boxes) cannot occur. Single-run lines stay one tspan.
      const chunks = box.runs ?? [{ text: box.line, offset: 0 }];
      return chunks.map(chunk =>
        `<tspan x="${left + chunk.offset}" y="${lineY}" style="${escapeXml(tspanLockedStyle)}">${escapeXml(chunk.text)}</tspan>`,
      ).join("");
    }).join("") + "</text>";
}
