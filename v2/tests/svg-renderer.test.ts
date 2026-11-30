import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { analyzeParagraphBidi, detectExtraScripts, normalizeMissingGlyphs, splitFontRuns, splitFontRunsSlice } from "../svg-renderer/fonts/coverage.ts";
import { prepareSvg } from "../svg-renderer/source.ts";
import { splitBreakOpportunities } from "../svg-renderer/textbox.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWP4z8Dwn4EBAAj+Af/KOtJRAAAAAElFTkSuQmCC";

test("bounds SVG dimensions and resolves only named raster inputs", () => {
  const input = prepareSvg('<svg viewBox="0 0 20 10"><image href="photo"/><text font-family="Sans">&lt;card&gt;</text></svg>', {
    photo: { data: png },
  });
  assert.equal(input.width, 20);
  assert.equal(input.height, 10);
  assert.match(input.svg, /data:image\/png;base64,/);
  assert.match(input.svg, /font-family="Noto Sans">&lt;card&gt;/);
  assert.throws(() => prepareSvg('<svg width="3000" height="2000"/>', undefined), /4 megapixels/);
  assert.throws(() => prepareSvg('<svg width="2" height="2"><image href="https://example.invalid/x.png"/></svg>', undefined), /name an image/);
  assert.throws(() => prepareSvg('<svg width="2" height="2"><image href="data:image/png;base64,abc"/></svg>', undefined), /name an image/);
  assert.throws(() => prepareSvg('<svg width="2" height="2"><use href="file:///tmp/fixture"/></svg>', undefined), /external resource/);
  assert.throws(() => prepareSvg('<!DOCTYPE svg><svg width="2" height="2"/>', undefined), /document declaration/);
});

test("normalizes font aliases in CSS (including font shorthand) and handles missing glyphs & ligatures safely", () => {
  const input = prepareSvg(
    '<svg width="20" height="10">' +
      '<style>.copy { font-family: "Serif", Sans, serif; } .sh { font: bold 24px Serif; } .sh2 { font: italic 16px/1.4 Mono, monospace; }</style>' +
      '<text style="font-family: Mono, monospace">𝑱𝒐𝒌𝒆𝒓 Ⓡⓘⓣⓐ Ｗｉｄｅ</text>' +
      '<text style="font: 700 18px/1.2 Serif">Hello</text>' +
    "</svg>",
    undefined,
  );
  assert.match(input.svg, /font-family: &quot;Noto Serif&quot;, Noto Sans, serif/);
  assert.match(input.svg, /font: bold 24px Noto Serif/);
  assert.match(input.svg, /font: italic 16px\/1\.4 Noto Sans Mono, monospace/);
  assert.match(input.svg, /font-family: Noto Sans Mono, monospace/);
  assert.match(input.svg, /font: 700 18px\/1\.2 Noto Serif/);
  assert.match(input.svg, /𝑱𝒐𝒌𝒆𝒓 Ⓡⓘⓣⓐ Wide/);

  // Ligature breaking for resvg 2.6.2 fallback bug + Symbols2 + script/decorated coverage + unloaded fallback.
  assert.equal(normalizeMissingGlyphs("Staff 🎉"), "Staf\u200cf 🎉");
  assert.equal(normalizeMissingGlyphs("Officer 𝑱𝒐𝒌𝒆𝒓 🎉"), "Of\u200cf\u200cicer 𝑱𝒐𝒌𝒆𝒓 🎉");
  assert.equal(normalizeMissingGlyphs("★ ☆ ♡ ♛ ✓ ✗ ✿ ❀"), "★ ☆ ♡ ♛ ✓ ✗ ✿ ❀");
  assert.equal(normalizeMissingGlyphs("東京 🎉"), "?? 🎉");
  assert.equal(normalizeMissingGlyphs("東京 🎉", new Set(["cjk-sc"])), "東京 🎉");
  assert.equal(normalizeMissingGlyphs("李小龙", new Set(["cjk-sc"])), "李小龙");
  assert.equal(normalizeMissingGlyphs("김철수", new Set(["cjk-kr"])), "김철수");
  assert.equal(normalizeMissingGlyphs("محمد علي"), "محمد علي");
  assert.equal(normalizeMissingGlyphs("अर्जुन शर्मा"), "??? ??", "Devanagari is substituted with one ? per grapheme cluster until resvg-wasm ships a newer rustybuzz");
  assert.equal(normalizeMissingGlyphs("अर्जुन"), "???");
  assert.equal(normalizeMissingGlyphs("किरण"), "???");
  assert.equal(normalizeMissingGlyphs("दिव्या"), "??");
  assert.equal(normalizeMissingGlyphs("שלום · สวัสดี"), "שלום · สวัสดี");
  assert.equal(normalizeMissingGlyphs("꧁Luna꧂ · Shadowツ"), "꧁Luna꧂ · Shadowツ");
  assert.equal(normalizeMissingGlyphs("꧁ ꧂ ツ 彡 乂 ღ ꒰ ꒱ 𓆩 𓆪 ｡ ㅤ ༄"), "꧁ ꧂ ツ 彡 乂 ღ ꒰ ꒱ 𓆩 𓆪 ｡ ㅤ ༄");
  assert.equal(normalizeMissingGlyphs("አማርኛ 🎉"), "???? 🎉");

  // Extra script detection keeps Latin/emoji/fullwidth overhead at zero and routes decorated names locally.
  assert.deepEqual(detectExtraScripts("Maria da Conceição 𝑱𝒐𝒌𝒆𝒓 Ｗｉｄｅ 🎉"), { bundled: [], onDemand: [] });
  assert.deepEqual(detectExtraScripts("꧁Luna꧂ Shadowツ ꧁ ꧂ ツ 彡 乂 ღ ꒰ ꒱ 𓆩 𓆪 ｡ ㅤ ༄"), { bundled: ["decorated"], onDemand: [] });
  assert.deepEqual(detectExtraScripts("محمد علي"), { bundled: ["arabic"], onDemand: [] });
  assert.deepEqual(detectExtraScripts("अर्जुन शर्मा"), { bundled: [], onDemand: [] });
  assert.deepEqual(detectExtraScripts("שלום สวัสดี"), { bundled: ["hebrew", "thai"], onDemand: [] });
  assert.deepEqual(detectExtraScripts("李小龙"), { bundled: [], onDemand: ["cjk-sc"] });
  assert.deepEqual(detectExtraScripts("&#x674E;&#x5C0F;&#x9F99;"), { bundled: [], onDemand: ["cjk-sc"] });
  assert.deepEqual(detectExtraScripts("&#x0000645;"), { bundled: ["arabic"], onDemand: [] }, "hex reference with leading zeros");
  assert.deepEqual(detectExtraScripts("&#01605;"), { bundled: ["arabic"], onDemand: [] }, "decimal reference with leading zeros");
  assert.deepEqual(detectExtraScripts("&#x0;&#00;"), { bundled: [], onDemand: [] });

  // Break opportunities inside tokens without spaces: between CJK characters (with kinsoku), at Thai word boundaries.
  assert.deepEqual(splitBreakOpportunities("東京タワーに行きました。"), ["東", "京", "タ", "ワー", "に", "行", "き", "ま", "し", "た。"]);
  assert.deepEqual(splitBreakOpportunities("「東京」、大阪"), ["「東", "京」、", "大", "阪"]);
  assert.deepEqual(splitBreakOpportunities("สวัสดีครับผมชื่อสมชาย"), ["สวัสดี", "ครับ", "ผม", "ชื่อ", "สมชาย"]);
  assert.deepEqual(splitBreakOpportunities("Conceição"), ["Conceição"]);
  assert.deepEqual(splitBreakOpportunities("김철수님,"), ["김", "철", "수", "님,"]);
  assert.deepEqual(detectExtraScripts("김철수"), { bundled: [], onDemand: ["cjk-kr"] });

  // Flags, emoji ZWJ sequences, skin tones, keycaps, tag sequences, and decomposed combining accents.
  assert.equal(normalizeMissingGlyphs("Ana 🇧🇷"), "Ana 🇧\u200c🇷");
  assert.equal(normalizeMissingGlyphs("🇧🇷 Ana"), "🇧\u200c🇷 Ana");
  assert.equal(normalizeMissingGlyphs("Lucas 👍🏽"), "Lucas 👍");
  assert.equal(normalizeMissingGlyphs("Família 👨‍👩‍👧"), "Família 👨\u200c👩\u200c👧");
  assert.equal(normalizeMissingGlyphs("João ❤️‍🔥"), "João ❤️\u200c🔥");
  assert.equal(normalizeMissingGlyphs("Bia 🏳️‍🌈"), "Bia 🏳️\u200c🌈");
  assert.equal(normalizeMissingGlyphs("Jose\u0301"), "José");
  assert.equal(normalizeMissingGlyphs("1️⃣"), "1\uFE0F");
  assert.equal(normalizeMissingGlyphs("🏴󠁧󠁢󠁥󠁮󠁧󠁿"), "🏴");

  // Font runs: UAX #9 visual order (LTR base) split by bidi level & font bucket; spaces/digits/#/asterisk stay out of
  // emoji chunks (except keycap emoji sequences); single-bucket LTR lines stay whole so Latin layouts are untouched.
  assert.deepEqual(splitFontRuns("Welcome, محمد علي!"), ["Welcome, ", "محمد علي", "!"]);
  assert.deepEqual(splitFontRuns(normalizeMissingGlyphs("अर्जुन शर्मा 🎉")), ["??? ?? ", "🎉"], "Devanagari is one ? per grapheme cluster and emoji is its own chunk");
  assert.deepEqual(splitFontRuns("فاطمة ★"), ["فاطمة", " ★"]);
  assert.deepEqual(splitFontRuns("Conceição 𝑱𝒐𝒌𝒆𝒓"), ["Conceição ", "𝑱𝒐𝒌𝒆𝒓"]);
  assert.deepEqual(splitFontRuns("Ana 🇧\u200c🇷 محمد"), ["Ana ", "🇧\u200c🇷", " ", "محمد"]);
  assert.deepEqual(splitFontRuns("꧁Luna꧂ · Shadowツ"), ["꧁", "Luna", "꧂ ", "· Shadow", "ツ"]);
  assert.deepEqual(splitFontRuns("李小龙 · 김철수"), ["李小龙 ", "· ", "김철수"]);
  assert.deepEqual(splitFontRuns(" محمد"), [" ", "محمد"]);
  assert.deepEqual(splitFontRuns("Maria da Conceição Gonçalves · Staf\u200cf 🎉 ★ 𝑨"), ["Maria da Conceição Gonçalves · Staf\u200cf ", "🎉", " ★ ", "𝑨"]);
  assert.deepEqual(splitFontRuns("Staf\u200cf 🎉 ✓ Ⓡⓘⓣⓐ"), ["Staf\u200cf ", "🎉", " ✓ Ⓡⓘⓣⓐ"]);
  assert.deepEqual(splitFontRuns("Maria da Conceição"), ["Maria da Conceição"]);
  assert.deepEqual(splitFontRuns(""), []);

  // Round-5 UAX #9 RTL bidi cases: two Hebrew/Arabic runs across punctuation/symbols/emoji reverse visually,
  // numbers in RTL stay LTR inside the reversed stretch (on the left), and paired brackets mirror at odd levels.
  assert.deepEqual(splitFontRuns("שלום. מה נשמע"), ["מה נשמע", " .", "שלום"]);
  assert.deepEqual(splitFontRuns("שלום, מה שלומך?"), ["מה שלומך", " ,", "שלום", "?"]);
  assert.deepEqual(splitFontRuns("محمد ★ علي"), ["علي", " ★ ", "محمد"]);
  assert.deepEqual(splitFontRuns("Welcome, محمد2009!"), ["Welcome, ", "2009", "محمد", "!"]);
  assert.deepEqual(splitFontRuns("שלום 42"), ["42", " ", "שלום"]);
  assert.deepEqual(splitFontRuns("שרה כהן-לוי"), ["לוי", "-", "שרה כהן"]);
  assert.deepEqual(splitFontRuns("مرحبا. كيف حالك"), ["كيف حالك", " .", "مرحبا"]);
  assert.deepEqual(splitFontRuns("سارة 2"), ["2", " ", "سارة"]);
  assert.deepEqual(splitFontRuns("محمد 🔥 علي"), ["علي", " ", "🔥", " ", "محمد"]);
  assert.deepEqual(splitFontRuns("שלום (עולם)"), ["(", "עולם", ") ", "שלום"]);
  assert.deepEqual(splitFontRuns("שלום 42 עולם"), ["עולם", " ", "42", " ", "שלום"]);

  // Arabic Mathematical Alphabetic Symbols (U+1EE00+, bidi class AL) sit in base fonts (NotoSansMath)
  // and are shaped natively RTL by resvg, so they must stay in logical order (not double-reversed) while
  // adjacent neutral punctuation/brackets/numbers still reverse and mirror as non-RTL odd-level chunks.
  assert.deepEqual(splitFontRuns("𞸀𞸁"), ["𞸀𞸁"]);
  assert.deepEqual(splitFontRuns("𞸀 𞸁"), ["𞸀 𞸁"]);
  assert.deepEqual(splitFontRuns("𞸀. 𞸁"), ["𞸁", " .", "𞸀"]);
  assert.deepEqual(splitFontRuns("𞸀 (𞸁)"), ["(", "𞸁", ") ", "𞸀"]);
  assert.deepEqual(splitFontRuns("𞸀 42"), ["42", " ", "𞸀"]);
  assert.deepEqual(splitFontRuns("Welcome, 𞸀𞸁!"), ["Welcome, ", "𞸀𞸁", "!"]);

  // Long RTL whitespace spans resolve in O(N) time (no quadratic per-space neighbor scanning).
  const rtlSpaces500 = "א" + " ".repeat(500) + "א";
  assert.deepEqual(splitFontRuns(rtlSpaces500), [rtlSpaces500]);
  assert.deepEqual(splitFontRuns("א" + " ".repeat(500) + "42"), ["42", " ".repeat(500), "א"]);
  const rtlSpaces5000 = "א" + " ".repeat(5000) + "א";
  const rtlSpaceStart = performance.now();
  assert.deepEqual(splitFontRuns(rtlSpaces5000), [rtlSpaces5000]);
  const rtlSpaceElapsedMs = performance.now() - rtlSpaceStart;
  assert.ok(rtlSpaceElapsedMs < 250, `expected linear-time RTL whitespace resolution, took ${rtlSpaceElapsedMs.toFixed(1)}ms`);

  // Newer Unicode 14/15 emoji (>= U+1F300) default to `L` in Unicode 13 bidi-js, so they must be treated as `ON`
  // between RTL words/numbers rather than splitting the RTL run.
  assert.deepEqual(splitFontRuns("محمد 🩷 علي"), ["علي", " ", "🩷", " ", "محمد"]);
  assert.deepEqual(splitFontRuns("שלום 🫶 עולם"), ["עולם", " ", "🫶", " ", "שלום"]);
  assert.deepEqual(splitFontRuns("محمد 🫠 2"), ["2", " ", "🫠", " ", "محمد"]);

  // Edge neutral/weak punctuation on odd-level Arabic/Hebrew runs (e.g. Arabic comma `،`) splits off into its own
  // adjacent run so resvg's per-chunk LTR base does not place it on the wrong side, while interior `،` stays whole.
  assert.deepEqual(splitFontRuns("محمد، 2024"), ["2024", " ", "،", "محمد"]);
  assert.deepEqual(splitFontRuns("مرحبا، 🔥 أهلا"), ["أهلا", " ", "🔥", " ", "،", "مرحبا"]);
  assert.deepEqual(splitFontRuns("نعم، ★ لا"), ["لا", " ★ ", "،", "نعم"]);
  assert.deepEqual(splitFontRuns("محمد، علي"), ["محمد، علي"]);

  // UAX #9 L1 + §5.2: trailing BN (e.g. ZWNJ) and retained X9 formatting controls (e.g. PDF) do not interrupt
  // resetting preceding trailing spaces to the paragraph level when wrapping before a following RTL word.
  const zwnjWrapCtx = analyzeParagraphBidi("X א  \u200c ב");
  assert.deepEqual(splitFontRunsSlice(zwnjWrapCtx, 0, zwnjWrapCtx.chars.length - 1), ["X ", "א", "  \u200c "]);
  const x9WrapCtx = analyzeParagraphBidi("X \u202bא  \u202c ב");
  assert.deepEqual(splitFontRunsSlice(x9WrapCtx, 0, x9WrapCtx.chars.length - 1), ["X ", "\u202b", "א", "  \u202c "]);

  // Emoji chunk isolation: spaces, digits 0-9, #, and * stay in the base font (never 1.27em NotoEmoji);
  // keycap sequences have U+20E3 stripped by normalizeMissingGlyphs before splitFontRuns runs.
  assert.deepEqual(splitFontRuns("🌸 さくら"), ["🌸", " ", "さくら"]);
  assert.deepEqual(splitFontRuns("🎉 محمد"), ["🎉", " ", "محمد"]);
  assert.deepEqual(splitFontRuns("🇧\u200c🇷 ꧁Luna꧂"), ["🇧\u200c🇷", " ", "꧁", "Luna", "꧂"]);
  assert.deepEqual(splitFontRuns("שלום 99 🔥"), ["99", " ", "שלום", " ", "🔥"]);
  assert.deepEqual(splitFontRuns("99 🔥"), ["99 ", "🔥"]);
  assert.deepEqual(splitFontRuns("#1 *2 🔥"), ["#1 *2 ", "🔥"]);
  assert.deepEqual(splitFontRuns(normalizeMissingGlyphs("1️⃣ #️⃣ *️⃣")), ["1\uFE0F #\uFE0F *\uFE0F"]);

  // fallbackScripts reports only transient on-demand CJK scripts whose characters drew as "?".
  assert.deepEqual(prepareSvg('<svg width="100" height="40"><text x="0" y="20">東京</text></svg>', undefined).fallbackScripts, ["cjk-sc"]);
  assert.deepEqual(prepareSvg('<svg width="100" height="40"><text x="0" y="20">東京 김철수</text></svg>', undefined).fallbackScripts, ["cjk-sc", "cjk-kr"]);
  assert.deepEqual(prepareSvg('<svg width="100" height="40"><text x="0" y="20">東京</text></svg>', undefined, undefined, new Set(["cjk-sc"])).fallbackScripts, []);
  assert.deepEqual(prepareSvg('<svg width="100" height="40"><text x="0" y="20">अर्जुन शर्मा</text></svg>', undefined).fallbackScripts, []);
});

test("textbox inherits styles, locks layout style, passes through visual attributes, centers consistently, and formats helpful errors", () => {
  const seenFonts: string[] = [];
  const mockMeasure = (text: string, font: string, fontSize = 100) => {
    seenFonts.push(`${font}@${fontSize}`);
    const scale = fontSize / 100;
    const isTall = /[Ágjpq|]/.test(text);
    return {
      x: 0,
      y: isTall ? -90 * scale : -55 * scale,
      width: Math.max(1, text.length * 50 * scale),
      height: (isTall ? 115 : 55) * scale,
    };
  };

  // Inherited styles from <g>, visual attributes pass-through, and locked style declarations.
  const prepared = prepareSvg(
    '<svg width="640" height="120">' +
      '<style>text { font-size: 40px; text-anchor: middle; } .accent { fill: #123456; }</style>' +
      '<g font-family="Serif" font-weight="bold" text-anchor="middle">' +
        '<textbox id="hdr" class="accent" x="20" y="20" width="400" height="52" font-size="24" ' +
          'stroke="#000" stroke-width="1" opacity="0.9" transform="rotate(0)" filter="url(#glow)" ' +
          'text-decoration="underline" paint-order="stroke" style="mix-blend-mode:multiply; font-size:99px">Hello</textbox>' +
      "</g>" +
    "</svg>",
    undefined,
    mockMeasure,
  );
  assert.ok(seenFonts.some(f => f.includes('font-family="Noto Serif"') && f.includes('font-weight="bold"')));
  assert.match(prepared.svg, /id="hdr"/);
  assert.match(prepared.svg, /class="accent"/);
  assert.match(prepared.svg, /stroke="#000"/);
  assert.match(prepared.svg, /stroke-width="1"/);
  assert.match(prepared.svg, /opacity="0\.9"/);
  assert.match(prepared.svg, /transform="rotate\(0\)"/);
  assert.match(prepared.svg, /filter="url\(#glow\)"/);
  assert.match(prepared.svg, /text-decoration="underline"/);
  assert.match(prepared.svg, /paint-order="stroke"/);
  assert.match(prepared.svg, /fill="#123456"/);
  assert.match(
    prepared.svg,
    /style="mix-blend-mode:multiply;font-size:24px;font-family:Noto Serif;font-weight:bold;font-style:normal;text-anchor:start;letter-spacing:normal;dominant-baseline:auto;alignment-baseline:auto;word-spacing:0;writing-mode:horizontal-tb;baseline-shift:0;direction:ltr;unicode-bidi:normal;fill:#123456"/,
  );
  assert.match(
    prepared.svg,
    /<tspan x="[^"]+" y="[^"]+" style="font-size:24px;font-family:Noto Serif;font-weight:bold;font-style:normal;text-anchor:start;letter-spacing:normal;dominant-baseline:auto;alignment-baseline:auto;word-spacing:0;writing-mode:horizontal-tb;baseline-shift:0;direction:ltr;unicode-bidi:normal">Hello<\/tspan>/,
  );

  // CSS/inherited font-size is used as starting size when <textbox> omits explicit font-size,
  // including when <style> appears after <textbox>.
  const cssSize = prepareSvg(
    '<svg width="400" height="160">' +
      '<textbox class="value" x="20" y="20" width="300" height="52">Hello</textbox>' +
      '<g font-size="26"><textbox x="20" y="90" width="300" height="52">Inherited</textbox></g>' +
      "<style>.value { font-size: 28px; font-weight: bold; }</style>" +
    "</svg>",
    undefined,
    mockMeasure,
  );
  assert.match(cssSize.svg, /font-size:28px;font-family:Noto Sans;font-weight:bold/);
  assert.match(cssSize.svg, /font-size:26px;font-family:Noto Sans;font-weight:normal/);

  // Explicit literal newlines inside <textbox> produce distinct lines.
  const multiline = prepareSvg(
    '<svg width="400" height="120"><textbox x="10" y="10" width="300" height="100" font-size="20">Line 1\nLine 2</textbox></svg>',
    undefined,
    mockMeasure,
  );
  const lineTexts = [...multiline.svg.matchAll(/<tspan [^>]+>([^<]+)<\/tspan>/g)].map(m => m[1]);
  assert.deepEqual(lineTexts, ["Line 1", "Line 2"]);

  // A line that mixes font buckets is emitted as one positioned <tspan> per run; the advance of each run comes
  // from an underline measurement, so the next run starts at x + advance.
  const mixedRuns = prepareSvg(
    '<svg width="700" height="80"><textbox x="10" y="10" width="680" height="60" font-size="20">Welcome, محمد علي!</textbox></svg>',
    undefined,
    (text, font, fontSize = 100) => {
      const box = mockMeasure(text, font, fontSize)!;
      // Underline measurement reports the advance: ink width plus a trailing side bearing of 10 units per 100px.
      return font.includes('text-decoration="underline"') ? { ...box, x: 0, width: box.width + 10 * (fontSize / 100) } : box;
    },
  );
  const mixedSpans = [...mixedRuns.svg.matchAll(/<tspan x="([^"]+)" y="([^"]+)"[^>]*>([^<]+)<\/tspan>/g)].map(m => ({ x: Number(m[1]), y: m[2], text: m[3] }));
  assert.deepEqual(mixedSpans.map(span => span.text), ["Welcome, ", "محمد علي", "!"]);
  assert.equal(new Set(mixedSpans.map(span => span.y)).size, 1, "all runs of a line share one baseline");
  assert.ok(Math.abs(mixedSpans[1]!.x - mixedSpans[0]!.x - ("Welcome, ".length * 50 + 10) * 0.2) < 1e-6, `second run starts after the first run's advance: ${JSON.stringify(mixedSpans)}`);
  assert.ok(Math.abs(mixedSpans[2]!.x - mixedSpans[1]!.x - ("محمد علي".length * 50 + 10) * 0.2) < 1e-6, `third run starts after the second run's advance: ${JSON.stringify(mixedSpans)}`);
  assert.match(mixedRuns.svg, /^<svg[^>]*><text [^>]*>(<tspan [^>]*>[^<]*<\/tspan>){3}<\/text><\/svg>$/, "a single-line textbox is still one <text> element");

  // RTL bidi chunk ordering in <textbox>: `سارة 2`, `שלום. מה נשמע`, and `Welcome, محمد2009!` place chunks in
  // UAX #9 visual order (increasing x from left to right).
  const rtlNum = prepareSvg(
    '<svg width="400" height="80"><textbox x="10" y="10" width="380" height="60" font-size="20">سارة 2</textbox></svg>',
    undefined,
    mockMeasure,
  );
  const rtlNumSpans = [...rtlNum.svg.matchAll(/<tspan x="([^"]+)"[^>]*>([^<]+)<\/tspan>/g)].map(m => ({ x: Number(m[1]), text: m[2] }));
  assert.deepEqual(rtlNumSpans.map(s => s.text), ["2", " ", "سارة"]);
  assert.ok(rtlNumSpans[0]!.x < rtlNumSpans[1]!.x && rtlNumSpans[1]!.x < rtlNumSpans[2]!.x, `2 must be to the left of سارة: ${JSON.stringify(rtlNumSpans)}`);

  const rtlDot = prepareSvg(
    '<svg width="500" height="80"><textbox x="10" y="10" width="480" height="60" font-size="20">שלום. מה נשמע</textbox></svg>',
    undefined,
    mockMeasure,
  );
  const rtlDotSpans = [...rtlDot.svg.matchAll(/<tspan x="([^"]+)"[^>]*>([^<]+)<\/tspan>/g)].map(m => ({ x: Number(m[1]), text: m[2] }));
  assert.deepEqual(rtlDotSpans.map(s => s.text), ["מה נשמע", " .", "שלום"]);
  assert.ok(rtlDotSpans[0]!.x < rtlDotSpans[1]!.x && rtlDotSpans[1]!.x < rtlDotSpans[2]!.x);

  // Wrapped RTL paragraphs resolve bidi levels once per paragraph (UAX #9 L1-L2 per wrapped line) so punctuation
  // (`,` / `?` / `،`) at a wrapped line break lands at the visual left end of the RTL line.
  const wrappedHebrewComma = prepareSvg(
    '<svg width="200" height="140"><textbox x="10" y="10" width="90" height="120" font-size="20" min-font-size="20">שלום, מה נשמע</textbox></svg>',
    undefined,
    mockMeasure,
  );
  const whcSpans = [...wrappedHebrewComma.svg.matchAll(/<tspan x="([^"]+)" y="([^"]+)"[^>]*>([^<]+)<\/tspan>/g)]
    .map(m => ({ x: Number(m[1]), y: m[2]!, text: m[3]! }));
  const whcLine1 = whcSpans.filter(s => s.y === whcSpans[0]!.y && s.text.trim().length > 0);
  assert.deepEqual(whcLine1.map(s => s.text), [",", "שלום"]);
  assert.ok(whcLine1[0]!.x < whcLine1[1]!.x, `comma must sit at the visual left end of wrapped RTL line 1: ${JSON.stringify(whcLine1)}`);

  const wrappedHebrewQ = prepareSvg(
    '<svg width="200" height="140"><textbox x="10" y="10" width="90" height="120" font-size="20" min-font-size="20">שלום? מה נשמע</textbox></svg>',
    undefined,
    mockMeasure,
  );
  const whqSpans = [...wrappedHebrewQ.svg.matchAll(/<tspan x="([^"]+)" y="([^"]+)"[^>]*>([^<]+)<\/tspan>/g)]
    .map(m => ({ x: Number(m[1]), y: m[2]!, text: m[3]! }));
  const whqLine1 = whqSpans.filter(s => s.y === whqSpans[0]!.y && s.text.trim().length > 0);
  assert.deepEqual(whqLine1.map(s => s.text), ["?", "שלום"]);
  assert.ok(whqLine1[0]!.x < whqLine1[1]!.x, `question mark must sit at the visual left end of wrapped RTL line 1: ${JSON.stringify(whqLine1)}`);

  const wrappedArabicComma = prepareSvg(
    '<svg width="200" height="140"><textbox x="10" y="10" width="100" height="120" font-size="20" min-font-size="20">مرحبا، كيف حالك</textbox></svg>',
    undefined,
    mockMeasure,
  );
  const wacSpans = [...wrappedArabicComma.svg.matchAll(/<tspan x="([^"]+)" y="([^"]+)"[^>]*>([^<]+)<\/tspan>/g)]
    .map(m => ({ x: Number(m[1]), y: m[2]!, text: m[3]! }));
  const wacLine1 = wacSpans.filter(s => s.y === wacSpans[0]!.y && s.text.trim().length > 0);
  assert.deepEqual(wacLine1.map(s => s.text), ["،", "مرحبا"]);
  assert.ok(wacLine1[0]!.x < wacLine1[1]!.x, `Arabic comma must sit at the visual left end of wrapped RTL line 1: ${JSON.stringify(wacLine1)}`);

  // Multi-paragraph RTL/LTR cache keys must not collide when an LTR line's text matches an RTL slice coordinate.
  const cacheCollision = prepareSvg(
    '<svg width="400" height="120"><textbox x="10" y="10" width="300" height="100" font-size="20">א.ב\n0:0:3</textbox></svg>',
    undefined,
    mockMeasure,
  );
  const ccSpans = [...cacheCollision.svg.matchAll(/<tspan x="([^"]+)" y="([^"]+)"[^>]*>([^<]+)<\/tspan>/g)]
    .map(m => ({ x: Number(m[1]), y: m[2]!, text: m[3]! }));
  const ccYs = [...new Set(ccSpans.map(s => s.y))];
  assert.equal(ccYs.length, 2, `expected 2 lines for "א.ב\\n0:0:3", got ${JSON.stringify(ccSpans)}`);
  assert.deepEqual(ccSpans.filter(s => s.y === ccYs[0]).map(s => s.text), ["ב", ".", "א"]);
  assert.deepEqual(ccSpans.filter(s => s.y === ccYs[1]).map(s => s.text), ["0:0:3"]);

  // Wrapping "X א  \u200c ב" right before `ב` resets trailing spaces + ZWNJ cleanly to level 0 after `א`
  // instead of shifting the trailing spaces between `X` and `א`.
  const zwnjWrapped = prepareSvg(
    '<svg width="200" height="140"><textbox x="10" y="10" width="76" height="120" font-size="20" min-font-size="20">X א  \u200c ב</textbox></svg>',
    undefined,
    mockMeasure,
  );
  const zwSpans = [...zwnjWrapped.svg.matchAll(/<tspan x="([^"]+)" y="([^"]+)"[^>]*>([^<]+)<\/tspan>/g)]
    .map(m => ({ x: Number(m[1]), y: m[2]!, text: m[3]! }));
  const zwYs = [...new Set(zwSpans.map(s => s.y))];
  assert.equal(zwYs.length, 2, `expected 2 lines when wrapping before ב, got ${JSON.stringify(zwSpans)}`);
  const zwLine1 = zwSpans.filter(s => s.y === zwYs[0]);
  assert.deepEqual(zwLine1.map(s => s.text), ["X ", "א", "  \u200c "]);
  assert.ok(zwLine1[0]!.x < zwLine1[1]!.x && zwLine1[1]!.x < zwLine1[2]!.x, `trailing spaces must stay after א: ${JSON.stringify(zwLine1)}`);
  assert.deepEqual(zwSpans.filter(s => s.y === zwYs[1]).map(s => s.text), ["ב"]);

  // letter-spacing preserves one gap between adjacent chunks (for both px and em) without adding trailing overhang.
  const lsPx = prepareSvg(
    '<svg width="700" height="80"><textbox x="10" y="10" width="680" height="60" font-size="20" letter-spacing="6px">Welcome, محمد علي!</textbox></svg>',
    undefined,
    mockMeasure,
  );
  const lsPxSpans = [...lsPx.svg.matchAll(/<tspan x="([^"]+)"[^>]*>([^<]+)<\/tspan>/g)].map(m => ({ x: Number(m[1]), text: m[2] }));
  assert.deepEqual(lsPxSpans.map(s => s.text), ["Welcome, ", "محمد علي", "!"]);
  assert.ok(Math.abs((lsPxSpans[1]!.x - lsPxSpans[0]!.x) - ("Welcome, ".length * 50 * 0.2 + 6)) < 1e-6, `px letter-spacing preserved at chunk 0->1: ${JSON.stringify(lsPxSpans)}`);
  assert.ok(Math.abs((lsPxSpans[2]!.x - lsPxSpans[1]!.x) - ("محمد علي".length * 50 * 0.2 + 6)) < 1e-6, `px letter-spacing preserved at chunk 1->2: ${JSON.stringify(lsPxSpans)}`);

  const lsEm = prepareSvg(
    '<svg width="700" height="80"><textbox x="10" y="10" width="680" height="60" font-size="20" letter-spacing="0.25em">99 🔥</textbox></svg>',
    undefined,
    mockMeasure,
  );
  const lsEmSpans = [...lsEm.svg.matchAll(/<tspan x="([^"]+)"[^>]*>([^<]+)<\/tspan>/g)].map(m => ({ x: Number(m[1]), text: m[2] }));
  assert.deepEqual(lsEmSpans.map(s => s.text), ["99 ", "🔥"]);
  assert.ok(Math.abs((lsEmSpans[1]!.x - lsEmSpans[0]!.x) - ("99 ".length * 50 * 0.2 + 5)) < 1e-6, `0.25em at 20px = 5px gap between chunks: ${JSON.stringify(lsEmSpans)}`);
  // Right-aligned check verifies no trailing letter-spacing overhang after the last chunk.
  const lsEnd = prepareSvg(
    '<svg width="700" height="80"><textbox x="10" y="10" width="680" height="60" font-size="20" align="end" letter-spacing="10px">99 🔥</textbox></svg>',
    undefined,
    mockMeasure,
  );
  const lsEndSpans = [...lsEnd.svg.matchAll(/<tspan x="([^"]+)"[^>]*>([^<]+)<\/tspan>/g)].map(m => ({ x: Number(m[1]), text: m[2] }));
  const expectedRightEdge = lsEndSpans[1]!.x + "🔥".length * 50 * 0.2;
  assert.ok(Math.abs(expectedRightEdge - 690) < 1e-6, `last chunk ends flush at x+width without trailing overhang: rightEdge=${expectedRightEdge}`);

  // A single-bucket line is one tspan, exactly as before.
  const singleRun = prepareSvg(
    '<svg width="700" height="80"><textbox x="10" y="10" width="680" height="60" font-size="20">Maria da Conceição</textbox></svg>',
    undefined,
    mockMeasure,
  );
  assert.equal([...singleRun.svg.matchAll(/<tspan /g)].length, 1);

  // Text without spaces wraps: a Chinese sentence breaks between characters and a Thai one at word boundaries, so
  // neither shrinks onto a single line.
  const cjkWrap = prepareSvg(
    '<svg width="400" height="200"><textbox x="10" y="10" width="120" height="180" font-size="20">北京市朝阳区建国路八十八号欢迎来到我们的服务器</textbox></svg>',
    undefined,
    mockMeasure,
    new Set(["cjk-sc"]),
  );
  const cjkLines = [...cjkWrap.svg.matchAll(/<tspan [^>]+>([^<]+)<\/tspan>/g)].map(m => m[1]!);
  assert.ok(cjkLines.length >= 3, `expected the CJK sentence to wrap onto several lines, got ${JSON.stringify(cjkLines)}`);
  assert.equal(cjkLines.join(""), "北京市朝阳区建国路八十八号欢迎来到我们的服务器");
  assert.match(cjkWrap.svg, /font-size="20"/, "wrapping keeps the full font size instead of shrinking to one line");
  const thaiWrap = prepareSvg(
    '<svg width="400" height="200"><textbox x="10" y="10" width="150" height="180" font-size="20">สวัสดีครับยินดีต้อนรับสู่เซิร์ฟเวอร์ของเรา</textbox></svg>',
    undefined,
    mockMeasure,
  );
  const thaiLines = [...thaiWrap.svg.matchAll(/<tspan [^>]+>([^<]+)<\/tspan>/g)].map(m => m[1]!);
  assert.ok(thaiLines.length >= 2, `expected the Thai sentence to wrap, got ${JSON.stringify(thaiLines)}`);
  assert.equal(thaiLines.join(""), "สวัสดีครับยินดีต้อนรับสู่เซิร์ฟเวอร์ของเรา");
  const thaiWords = splitBreakOpportunities("สวัสดีครับยินดีต้อนรับสู่เซิร์ฟเวอร์ของเรา");
  for (const line of thaiLines) assert.ok(thaiWords.some(word => line.startsWith(word)), `line "${line}" starts at a word boundary`);

  // An own style="baseline-shift:…;direction:rtl;unicode-bidi:bidi-override" is dropped and locked declarations win.
  const shifted = prepareSvg(
    '<svg width="400" height="80"><textbox x="10" y="10" width="300" height="60" font-size="20" style="baseline-shift:10px;direction:rtl;unicode-bidi:bidi-override;opacity:0.5">Shift</textbox></svg>',
    undefined,
    mockMeasure,
  );
  assert.doesNotMatch(shifted.svg, /baseline-shift:10px/);
  assert.doesNotMatch(shifted.svg, /direction:rtl/);
  assert.doesNotMatch(shifted.svg, /unicode-bidi:bidi-override/);
  assert.match(shifted.svg, /opacity:0\.5;[^"]*baseline-shift:0;direction:ltr;unicode-bidi:normal/);

  // Measurement-budget error identifies the offending textbox by index, id, and coordinates.
  let calls = 0;
  assert.throws(
    () =>
      prepareSvg(
        '<svg width="400" height="160">' +
          '<textbox x="10" y="10" width="200" height="40" font-size="16">Ok</textbox>' +
          '<textbox id="dense-box" x="10" y="70" width="200" height="40" font-size="16">Trigger budget</textbox>' +
        "</svg>",
        undefined,
        (text, font, fontSize) => {
          if (++calls > 2) throw new Error("SVG textbox layout exceeds the measurement budget");
          return mockMeasure(text, font, fontSize);
        },
      ),
    /measurement budget at textbox \(#2, id="dense-box", x=10, y=70, 200x40\) for "Trigger budget"/,
  );

  // Consistent vertical centering: "ana" and "Ágata Jüngling" in identical boxes get the EXACT same baseline y.
  const row = prepareSvg(
    '<svg width="700" height="100">' +
      '<textbox x="10" y="20" width="300" height="52" font-size="24">ana</textbox>' +
      '<textbox x="350" y="20" width="300" height="52" font-size="24">Ágata Jüngling</textbox>' +
    "</svg>",
    undefined,
    mockMeasure,
  );
  const ys = [...row.svg.matchAll(/<tspan x="[^"]+" y="([^"]+)"/g)].map(m => m[1]);
  assert.equal(ys.length, 2);
  assert.equal(ys[0], ys[1], `Expected identical baseline y for "ana" and "Ágata Jüngling", got ${ys[0]} vs ${ys[1]}`);

  // Informative error message with box coordinates, dimensions, and text preview.
  assert.throws(
    () => prepareSvg('<svg width="100" height="100"><textbox x="15" y="25" width="10" height="10" font-size="20">SuperLongOverflowingName</textbox></svg>', undefined, mockMeasure),
    /Textbox at \(x=15, y=25, 10x10\) for "SuperLongOverflowingName" is too small to fit its text/,
  );
});

test("the renderer Worker draws text, inherits styles, renders italic/symbols/emoji cleanly, and handles large paragraphs", async (t) => {
  const sharp = createRequire(new URL("../../package.json", import.meta.url))("sharp");
  const worker = await unstable_startWorker({
    config: fileURLToPath(new URL("../svg-renderer/wrangler.jsonc", import.meta.url)),
    dev: { logLevel: "none" },
  });
  t.after(() => worker.dispose());
  const url = await worker.url;

  const renderPng = async (svg: string, files?: Record<string, { data: string }>) => {
    const response = await worker.fetch(url, { method: "POST", body: JSON.stringify({ svg, files }) });
    if (!response.ok) assert.fail(`Render failed (${response.status}): ${await response.text()}`);
    return { response, buffer: Buffer.from(await response.arrayBuffer()) };
  };

  const assertAllInkInsideBoxes = async (pngBuf: Buffer, boxes: Array<[number, number, number, number]>) => {
    const { data, info } = await sharp(pngBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const ink = Array<number>(boxes.length).fill(0);
    for (let y = 0; y < info.height; y++) {
      for (let x = 0; x < info.width; x++) {
        if (data[(y * info.width + x) * 4 + 3] === 0) continue;
        const index = boxes.findIndex(([left, top, width, height]) => x >= left && x < left + width && y >= top && y < top + height);
        if (index < 0) assert.fail(`Text escaped its box at ${x},${y}`);
        ink[index]!++;
      }
    }
    assert.ok(ink.every(pixels => pixels > 25), `all boxes should contain visible text, ink=${JSON.stringify(ink)}`);
  };

  // Counts resvg .notdef "tofu" boxes: connected ink components that are hollow rectangles (inked corners and
  // border, empty interior). Hangul ㅁ and CJK 口 are hollow rectangles too, so keep them out of counted samples.
  const countTofuBoxes = async (pngBuf: Buffer) => {
    const { data, info } = await sharp(pngBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const { width, height } = info;
    const inked = (x: number, y: number) => x >= 0 && y >= 0 && x < width && y < height && data[(y * width + x) * 4 + 3]! > 40;
    const inkedNear = (cx: number, cy: number, r: number) => {
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) if (inked(cx + dx, cy + dy)) return true;
      return false;
    };
    const seen = new Uint8Array(width * height);
    let boxes = 0;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      if (seen[y * width + x] || !inked(x, y)) continue;
      const stack: Array<[number, number]> = [[x, y]];
      seen[y * width + x] = 1;
      let minX = x, maxX = x, minY = y, maxY = y;
      while (stack.length) {
        const [cx, cy] = stack.pop()!;
        minX = Math.min(minX, cx); maxX = Math.max(maxX, cx); minY = Math.min(minY, cy); maxY = Math.max(maxY, cy);
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          const nx = cx + dx, ny = cy + dy;
          if (inked(nx, ny) && !seen[ny * width + nx]) { seen[ny * width + nx] = 1; stack.push([nx, ny]); }
        }
      }
      const w = maxX - minX + 1, h = maxY - minY + 1;
      if (w < 5 || h < 8) continue;
      const t = Math.max(1, Math.round(h / 12)) + 1;
      if (!inkedNear(minX, minY, t) || !inkedNear(maxX, minY, t) || !inkedNear(minX, maxY, t) || !inkedNear(maxX, maxY, t)) continue;
      let inner = 0, innerInk = 0;
      for (let yy = minY + t + 1; yy <= maxY - t - 1; yy++) for (let xx = minX + t + 1; xx <= maxX - t - 1; xx++) { inner++; if (inked(xx, yy)) innerInk++; }
      if (inner < 4 || innerInk / inner > 0.05) continue;
      const rowInk = (yy: number) => { let c = 0; for (let xx = minX; xx <= maxX; xx++) if (inked(xx, yy) || inked(xx, yy + 1) || inked(xx, yy - 1)) c++; return c / w; };
      const colInk = (xx: number) => { let c = 0; for (let yy = minY; yy <= maxY; yy++) if (inked(xx, yy) || inked(xx + 1, yy) || inked(xx - 1, yy)) c++; return c / h; };
      if (rowInk(minY) < 0.8 || rowInk(maxY) < 0.8 || colInk(minX) < 0.8 || colInk(maxX) < 0.8) continue;
      boxes++;
    }
    return boxes;
  };

  await t.test("draws text, embeds named raster inputs, and fits all spec textbox cases", async () => {
    const photo = await sharp({ create: { width: 12, height: 12, channels: 3, background: "#ff0000" } }).png().toBuffer();
    const { response, buffer: out } = await renderPng(
      '<svg width="200" height="100"><rect width="200" height="100" fill="white"/><image href="photo" x="2" y="2" width="12" height="12"/><text x="20" y="60" font-family="Sans" font-size="24">Camel AI</text></svg>',
      { photo: { data: photo.toString("base64") } },
    );
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(response.headers.get("x-image-width"), "200");
    assert.equal(response.headers.get("x-image-height"), "100");
    const photoPixel = await sharp(out).extract({ left: 4, top: 4, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    assert.deepEqual([...photoPixel], [255, 0, 0]);
    const textPixels: Uint8Array = await sharp(out).extract({ left: 20, top: 30, width: 150, height: 35 }).removeAlpha().raw().toBuffer();
    assert.ok(textPixels.some(channel => channel < 60), "the bundled font should draw visible text");

    const { buffer: rich } = await renderPng(
      '<svg width="1200" height="410"><textbox x="30" y="25" width="1110" height="52" font-family="Sans" font-weight="bold" font-size="32">Maria da Conceição Gonçalves de Albuquerque e Silva Pereira Bragança</textbox><textbox x="30" y="90" width="420" height="44" font-family="Mono" font-size="32" align="end">VA-2026-000.000.142-RP / RG 98.765.432-1</textbox><textbox x="30" y="155" width="170" height="44" font-size="32" align="middle" valign="top">Não-binário</textbox><textbox x="30" y="215" width="340" height="44" font-size="32" valign="bottom">São José dos Campos do Rio Pardo de Minas, 20 de novembro de 2026</textbox><textbox x="30" y="275" width="120" height="52" font-size="32">ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmno</textbox><textbox x="30" y="340" width="340" height="44" font-family="Serif, serif" font-style="italic" font-size="32">𝑱𝒐𝒌𝒆𝒓 Ⓡⓘⓣⓐ 🙂</textbox><textbox width="5" height="5"/></svg>',
    );
    await assertAllInkInsideBoxes(rich, [
      [30, 25, 1110, 52],
      [30, 90, 420, 44],
      [30, 155, 170, 44],
      [30, 215, 340, 44],
      [30, 275, 120, 52],
      [30, 340, 340, 44],
    ]);
  });

  await t.test("inherited <g> font/weight/anchor/letter-spacing and <style> rules never let <textbox> overflow its box", async () => {
    const { buffer } = await renderPng(
      '<svg xmlns="http://www.w3.org/2000/svg" width="660" height="300">' +
        "<style>text { font-size: 40px; text-anchor: middle; }</style>" +
        '<g font-family="Serif" font-weight="bold">' +
          '<textbox x="20" y="20" width="600" height="52" font-size="32">Maria da Conceição Gonçalves de Albuquerque e Silva</textbox>' +
        "</g>" +
        '<g text-anchor="middle">' +
          '<textbox x="20" y="90" width="300" height="52" font-size="28">Centered Parent Anchor</textbox>' +
        "</g>" +
        '<g letter-spacing="4">' +
          '<textbox x="20" y="160" width="260" height="52" font-size="28">WIDE LETTER SPACING TEXT</textbox>' +
        "</g>" +
        '<textbox x="20" y="230" width="260" height="44" font-size="24">CSS text{font-size:40px} blocked</textbox>' +
      "</svg>",
    );
    await assertAllInkInsideBoxes(buffer, [
      [20, 20, 600, 52],
      [20, 90, 300, 52],
      [20, 160, 260, 52],
      [20, 230, 260, 44],
    ]);
  });

  await t.test("CSS targeting tspan/* and unlocked baseline/spacing/writing-mode properties cannot push <textbox> text out of box", async () => {
    // Repro 1: tspan{font-size:40px} and *{font-size:40px}
    const { buffer: tspanCss } = await renderPng(
      '<svg xmlns="http://www.w3.org/2000/svg" width="340" height="140">' +
        "<style>tspan { font-size: 40px; letter-spacing: 8px; } * { font-size: 40px; }</style>" +
        '<textbox x="20" y="20" width="260" height="44" font-size="24">CSS tspan{font-size:40px} blocked</textbox>' +
        '<textbox x="20" y="80" width="260" height="44">Inherited wildcard shrinks to fit</textbox>' +
      "</svg>",
    );
    await assertAllInkInsideBoxes(tspanCss, [
      [20, 20, 260, 44],
      [20, 80, 260, 44],
    ]);

    // Repro 2: .value with dominant-baseline:hanging, alignment-baseline:hanging, word-spacing, writing-mode
    const { buffer: baselineCss } = await renderPng(
      '<svg xmlns="http://www.w3.org/2000/svg" width="380" height="160">' +
        "<style>" +
          ".value { font-size: 28px; font-weight: bold; dominant-baseline: hanging; alignment-baseline: hanging; word-spacing: 24px; writing-mode: tb; }" +
          ".vert { writing-mode: vertical-rl; word-spacing: 30px; }" +
        "</style>" +
        '<textbox class="value" x="20" y="20" width="320" height="52">R$ 12.450,00</textbox>' +
        '<textbox class="vert" x="20" y="90" width="320" height="52" font-size="24">Two Words Stay Horizontal</textbox>' +
      "</svg>",
    );
    await assertAllInkInsideBoxes(baselineCss, [
      [20, 20, 320, 52],
      [20, 90, 320, 52],
    ]);

    // Verify .value actually rendered at 28px bold (substantially more ink than 16px normal)
    const { buffer: default16 } = await renderPng(
      '<svg xmlns="http://www.w3.org/2000/svg" width="380" height="80">' +
        '<textbox x="20" y="20" width="320" height="52">R$ 12.450,00</textbox>' +
      "</svg>",
    );
    const { buffer: css28 } = await renderPng(
      '<svg xmlns="http://www.w3.org/2000/svg" width="380" height="80">' +
        "<style>.value { font-size: 28px; font-weight: bold; }</style>" +
        '<textbox class="value" x="20" y="20" width="320" height="52">R$ 12.450,00</textbox>' +
      "</svg>",
    );
    const countInk = async (buf: Buffer) => {
      const { data } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      let ink = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) ink++;
      return ink;
    };
    const ink16 = await countInk(default16);
    const ink28 = await countInk(css28);
    assert.ok(ink28 > ink16 * 1.8, `Expected CSS .value 28px bold (${ink28}px) to render much larger than 16px default (${ink16}px)`);
  });

  await t.test("flags, emoji sequences, skin tones, and decomposed accents render without tofu boxes", async () => {
    const renderLine = (text: string) =>
      renderPng(`<svg width="480" height="80"><text x="10" y="55" font-family="Sans" font-size="32">${text}</text></svg>`);

    // 1. Decomposed accent (e + U+0301) renders identically to NFC precomposed José
    const [decomposed, precomposed] = await Promise.all([renderLine("Jose\u0301"), renderLine("José")]);
    assert.equal(Buffer.compare(decomposed.buffer, precomposed.buffer), 0, "Decomposed Jose\\u0301 must match NFC José");

    // 2. Skin tone modifier renders identically to base emoji (no trailing tofu box)
    const [skinTone, baseEmoji] = await Promise.all([renderLine("Lucas 👍🏽"), renderLine("Lucas 👍")]);
    assert.equal(Buffer.compare(skinTone.buffer, baseEmoji.buffer), 0, "Skin-tone emoji must render cleanly without box");

    // 3. Flags & ZWJ emoji sequences render distinct component glyphs (not identical tofu boxes)
    const distinctPairs: Array<[string, string, string]> = [
      ["trailing flag BR vs US", "Ana 🇧🇷", "Ana 🇺🇸"],
      ["leading flag BR vs US", "🇧🇷 Ana", "🇺🇸 Ana"],
      ["ZWJ family vs fire", "Família 👨‍👩‍👧", "Família 🔥🔥🔥"],
      ["ZWJ heart-fire vs plain heart", "João ❤️‍🔥", "João ❤️"],
      ["ZWJ rainbow flag vs white flag", "Bia 🏳️‍🌈", "Bia 🏳️"],
    ];
    for (const [label, a, b] of distinctPairs) {
      const [imgA, imgB] = await Promise.all([renderLine(a), renderLine(b)]);
      assert.notEqual(
        Buffer.compare(imgA.buffer, imgB.buffer),
        0,
        `${label}: "${a}" and "${b}" rendered identically (likely tofu boxes)`,
      );
    }

    // 4. All repro strings inside <textbox> fit strictly inside their boxes (and multiline \n breaks cleanly)
    const { buffer: reproBoxes } = await renderPng(
      '<svg width="420" height="360">' +
        '<textbox x="20" y="10" width="380" height="40" font-size="24">Ana 🇧🇷</textbox>' +
        '<textbox x="20" y="60" width="380" height="40" font-size="24">🇧🇷 Ana</textbox>' +
        '<textbox x="20" y="110" width="380" height="40" font-size="24">Lucas 👍🏽 · Jose\u0301</textbox>' +
        '<textbox x="20" y="160" width="380" height="40" font-size="24">Família 👨‍👩‍👧</textbox>' +
        '<textbox x="20" y="210" width="380" height="40" font-size="24">João ❤️‍🔥 · Bia 🏳️‍🌈</textbox>' +
        '<textbox x="20" y="260" width="380" height="80" font-size="22">First Line\nSecond Line</textbox>' +
      "</svg>",
    );
    await assertAllInkInsideBoxes(reproBoxes, [
      [20, 10, 380, 40],
      [20, 60, 380, 40],
      [20, 110, 380, 40],
      [20, 160, 380, 40],
      [20, 210, 380, 40],
      [20, 260, 380, 80],
    ]);
  });

  await t.test("font fallback does not stall mid-line after ff/fi/fl ligatures, Symbols 2, or uncovered scripts", async () => {
    const pairs: Array<[string, string, string]> = [
      ["ff ligature + emoji", "Staff 🎉", "Staff 🌙"],
      ["ffi ligature + math + emoji", "Officer 𝑱𝒐𝒌𝒆𝒓 🎉", "Officer 𝑱𝒐𝒌𝒆𝒓 🌙"],
      ["Symbols 2 check + math", "✓ 𝑱𝒐𝒌𝒆𝒓", "✓ 𝑨𝑩𝑪𝑫𝑬"],
      ["Symbols 2 heart + emoji", "♡ Luna 🌙", "♡ Luna 🎉"],
      ["CJK + trailing emoji", "東京 🎉", "東京 🌙"],
      ["uncovered Ethiopic + trailing emoji", "አማርኛ 🎉", "አማርኛ 🌙"],
      ["Symbols 2 distinct glyphs", "★ ☆ ♡ ♛ ✓ ✗ ✿ ❀", "❀ ✿ ✗ ✓ ♛ ♡ ☆ ★"],
    ];
    for (const [label, a, b] of pairs) {
      const renderLine = (text: string) => renderPng(
        `<svg width="400" height="70"><text x="10" y="50" font-family="Sans" font-size="32">${text}</text></svg>`,
      );
      const [imgA, imgB] = await Promise.all([renderLine(a), renderLine(b)]);
      assert.notEqual(
        Buffer.compare(imgA.buffer, imgB.buffer),
        0,
        `${label}: "${a}" and "${b}" rendered identically (likely fallback tofu boxes)`,
      );
    }
  });

  await t.test("non-Latin scripts (CJK, Hangul, Arabic, Hebrew, Thai) and Discord decorated names render real glyphs instead of ?; Devanagari is ? for now", async () => {
    const renderLine = (text: string) => renderPng(
      `<svg width="560" height="80"><text x="10" y="56" font-family="Sans" font-size="32">${text}</text></svg>`,
    );

    // Every sample must render visibly different from its '?' fallback string.
    const notQuestionMarkCases: Array<[string, string, string]> = [
      ["CJK Chinese name", "李小龙", "???"],
      ["CJK Japanese city", "東京", "??"],
      ["Korean Hangul name", "김철수", "???"],
      ["Arabic name", "محمد علي", "???? ???"],
      ["Hebrew greeting", "שלום", "????"],
      ["Thai greeting", "สวัสดี", "??????"],
      ["Decorated Javanese name", "꧁Luna꧂", "?Luna?"],
      ["Decorated Katakana name", "Shadowツ", "Shadow?"],
      ["Discord decorated symbols", "꧁ ꧂ ツ 彡 乂 ღ ꒰ ꒱ 𓆩 𓆪 ｡ ༄", "? ? ? ? ? ? ? ? ? ? ? ?"],
    ];
    for (const [label, realText, fallbackText] of notQuestionMarkCases) {
      const [realImg, qImg] = await Promise.all([renderLine(realText), renderLine(fallbackText)]);
      assert.notEqual(
        Buffer.compare(realImg.buffer, qImg.buffer),
        0,
        `${label}: "${realText}" rendered identically to "${fallbackText}"`,
      );
    }

    // Devanagari draws as one "?" per grapheme cluster (rustybuzz 0.7.0 misplaces its vowel signs), never as overlapping letters or boxes.
    for (const [name, fallback] of [["अर्जुन", "???"], ["किरण", "???"], ["अर्जुन शर्मा", "??? ??"], ["दिव्या", "??"]] as const) {
      const [realImg, qImg] = await Promise.all([renderLine(name), renderLine(fallback)]);
      assert.equal(Buffer.compare(realImg.buffer, qImg.buffer), 0, `Devanagari "${name}" should render as "${fallback}"`);
      assert.equal(realImg.response.headers.get("x-fallback-scripts"), null, "Devanagari is not a transient on-demand fallback script");
    }

    // Distinct same-length strings in each script must produce distinct PNGs (proving real glyphs, not identical tofu boxes).
    const distinctScriptPairs: Array<[string, string, string]> = [
      ["CJK distinct names", "李小龙", "张伟明"],
      ["Hangul distinct names", "김철수", "박영희"],
      ["Arabic distinct names", "محمد علي", "أحمد حسن"],
      ["Decorated distinct ornaments", "꧁Luna꧂", "𓆩Luna𓆪"],
      ["Decorated distinct pairs", "꒰Luna꒱", "༄Lunaღ"],
    ];
    for (const [label, a, b] of distinctScriptPairs) {
      const [imgA, imgB] = await Promise.all([renderLine(a), renderLine(b)]);
      assert.notEqual(
        Buffer.compare(imgA.buffer, imgB.buffer),
        0,
        `${label}: "${a}" and "${b}" rendered identically (likely tofu boxes)`,
      );
    }

    // All target names inside <textbox> fit strictly inside their bounding boxes (including bold).
    const { buffer: scriptBoxes } = await renderPng(
      '<svg width="460" height="360">' +
        '<textbox x="20" y="10" width="420" height="44" font-size="28" font-weight="bold">李小龙 · 김철수</textbox>' +
        '<textbox x="20" y="68" width="420" height="44" font-size="28" font-weight="bold">محمد علي</textbox>' +
        '<textbox x="20" y="126" width="420" height="44" font-size="28" font-weight="bold">अर्जुन शर्मा</textbox>' +
        '<textbox x="20" y="184" width="420" height="44" font-size="28" font-weight="bold">꧁Luna꧂ · Shadowツ</textbox>' +
        '<textbox x="20" y="242" width="420" height="44" font-size="24">꧁ ꧂ ツ 彡 乂 ღ ꒰ ꒱ 𓆩 𓆪 ｡ ㅤ ༄</textbox>' +
        '<textbox x="20" y="300" width="420" height="44" font-size="26">שלום · สวัสดี</textbox>' +
      "</svg>",
    );
    await assertAllInkInsideBoxes(scriptBoxes, [
      [20, 10, 420, 44],
      [20, 68, 420, 44],
      [20, 126, 420, 44],
      [20, 184, 420, 44],
      [20, 242, 420, 44],
      [20, 300, 420, 44],
    ]);
  });

  await t.test("textbox lines mixing Arabic, Devanagari, math letters or symbols with other text draw zero empty boxes", async () => {
    // The detector must see the boxes resvg draws when a single chunk mixes scripts (plain <text> is not split).
    const { buffer: control } = await renderPng(
      '<svg width="640" height="80"><text x="20" y="56" font-family="Sans" font-size="32">Welcome, محمد علي!</text></svg>',
    );
    assert.ok(await countTofuBoxes(control) >= 5, "control: an unsplit mixed chunk shows .notdef boxes in resvg 2.6.2");

    const lines = [
      "Welcome, محمد علي!",
      "अर्जुन शर्मा 🎉",
      "فاطمة ★",
      "Ana 🇧🇷 محمد",
      "Conceição 𝑱𝒐𝒌𝒆𝒓",
      "Officer 𝑱𝒐𝒌𝒆𝒓 · محمد Ali 123 · (علي)",
      "꧁Luna꧂ · Shadowツ · שלום · สวัสดี",
    ];
    const variants = ["", ' align="middle"', ' align="end" font-weight="bold"', ' letter-spacing="2" font-family="Serif"'];
    for (const line of lines) {
      for (const variant of variants) {
        const { buffer } = await renderPng(
          `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="80"><textbox x="20" y="14" width="600" height="52" font-size="32"${variant}>${line}</textbox></svg>`,
        );
        assert.equal(await countTofuBoxes(buffer), 0, `"${line}"${variant} drew an empty box`);
        await assertAllInkInsideBoxes(buffer, [[20, 14, 600, 52]]);
      }
    }

    // Wrapped mixed lines: every line is split and positioned on its own, and the paragraph still fits its box.
    const { buffer: wrapped } = await renderPng(
      '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="200"><textbox x="20" y="20" width="380" height="160" font-size="26">Welcome, محمد علي! Bem-vinda, Conceição 𝑱𝒐𝒌𝒆𝒓 e فاطمة ★</textbox></svg>',
    );
    assert.equal(await countTofuBoxes(wrapped), 0);
    await assertAllInkInsideBoxes(wrapped, [[20, 20, 380, 160]]);
  });

  await t.test("CJK and Thai sentences wrap instead of shrinking, baseline-shift CSS stays in the box, and zero-padded character references load their font", async () => {
    const inkHeight = async (pngBuf: Buffer) => {
      const { data, info } = await sharp(pngBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      let top = Infinity, bottom = -Infinity;
      for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
        if (data[(y * info.width + x) * 4 + 3]! > 0) { top = Math.min(top, y); bottom = Math.max(bottom, y); }
      }
      return bottom - top + 1;
    };
    const sentences = [
      ["Chinese", "北京市朝阳区建国路八十八号，欢迎来到我们的服务器。请阅读规则并遵守。"],
      ["Japanese", "東京タワーに行きました。とても楽しかったです。また行きたいです。"],
      ["Thai", "สวัสดีครับยินดีต้อนรับสู่เซิร์ฟเวอร์ของเรากรุณาอ่านกฎและปฏิบัติตาม"],
    ] as const;
    for (const [label, sentence] of sentences) {
      const { buffer } = await renderPng(
        `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="200"><textbox x="20" y="20" width="380" height="160" font-size="28">${sentence}</textbox></svg>`,
      );
      await assertAllInkInsideBoxes(buffer, [[20, 20, 380, 160]]);
      assert.ok(await inkHeight(buffer) > 28 * 1.8, `${label}: expected at least two lines of 28px text, not one shrunken line`);
    }

    const { buffer: shifted } = await renderPng(
      '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100">' +
        "<style>tspan { baseline-shift: 12px; } .v { baseline-shift: sub; }</style>" +
        '<textbox class="v" x="20" y="20" width="360" height="40" font-size="28" style="baseline-shift:10px">Shifted baseline</textbox>' +
      "</svg>",
    );
    await assertAllInkInsideBoxes(shifted, [[20, 20, 360, 40]]);

    const { buffer: zeroPadded } = await renderPng(
      '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="80"><textbox x="20" y="14" width="600" height="52" font-size="32">Welcome, &#x0000645;&#x0000644;&#01603;!</textbox></svg>',
    );
    assert.equal(await countTofuBoxes(zeroPadded), 0, "zero-padded Arabic references must load the Arabic font");
    await assertAllInkInsideBoxes(zeroPadded, [[20, 14, 600, 52]]);
  });

  await t.test("NotoSerif-Italic renders visually distinct from NotoSerif-Regular", async () => {
    const [{ buffer: regular }, { buffer: italic }] = await Promise.all([
      renderPng('<svg width="240" height="80"><text x="10" y="55" font-family="Serif" font-style="normal" font-size="40">Hello</text></svg>'),
      renderPng('<svg width="240" height="80"><text x="10" y="55" font-family="Serif" font-style="italic" font-size="40">Hello</text></svg>'),
    ]);
    assert.notEqual(Buffer.compare(regular, italic), 0, "Serif italic must differ pixel-wise from Serif regular");
  });

  await t.test("measurement budget comfortably handles three 264-character paragraphs in one SVG", async () => {
    const para = "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in repreh.";
    assert.equal(para.length, 264);
    const { buffer } = await renderPng(
      '<svg width="640" height="500">' +
        `<textbox x="20" y="20" width="600" height="140" font-size="18">${para}</textbox>` +
        `<textbox x="20" y="180" width="600" height="140" font-size="18">${para}</textbox>` +
        `<textbox x="20" y="340" width="600" height="140" font-size="18">${para}</textbox>` +
      "</svg>",
    );
    await assertAllInkInsideBoxes(buffer, [
      [20, 20, 600, 140],
      [20, 180, 600, 140],
      [20, 340, 600, 140],
    ]);
  });

  await t.test("RTL bidi word order, emoji space/digit widths, and letter-spacing across chunks render accurately in <textbox>", async () => {
    const inkStats = async (pngBuf: Buffer) => {
      const { data, info } = await sharp(pngBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      let minX = info.width, maxX = -1, leftInk = 0, rightInk = 0;
      for (let y = 0; y < info.height; y++) {
        for (let x = 0; x < info.width; x++) {
          if (data[(y * info.width + x) * 4 + 3]! > 20) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
          }
        }
      }
      const mid = (minX + maxX) / 2;
      for (let y = 0; y < info.height; y++) {
        for (let x = 0; x < info.width; x++) {
          if (data[(y * info.width + x) * 4 + 3]! > 20) {
            if (x < mid) leftInk++;
            else rightInk++;
          }
        }
      }
      return { minX, maxX, width: maxX >= minX ? maxX - minX + 1 : 0, leftInk, rightInk };
    };

    // All round-5 RTL/bidi examples plus preserved mixed/LTR/RTL strings render with zero tofu boxes inside their box.
    const bidiSamples = [
      "שלום. מה נשמע",
      "שלום, מה שלומך?",
      "محمد ★ علي",
      "Welcome, محمد2009!",
      "שלום 42",
      "שרה כהן-לוי",
      "مرحبا. كيف حالك",
      "سارة 2",
      "محمد 🔥 علي",
      "Welcome, محمد علي!",
      "Ana 🇧🇷 محمد",
      "فاطمة ★",
      "שלום (עולם)",
      "שלום 42 עולם",
      "محمد 🩷 علي",
      "שלום 🫶 עולם",
      "محمد 🫠 2",
      "محمد، 2024",
      "مرحبا، 🔥 أهلا",
      "نعم، ★ لا",
      "محمد، علي",
    ];
    for (const sample of bidiSamples) {
      const { buffer } = await renderPng(
        `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="80"><textbox x="20" y="14" width="600" height="52" font-size="32">${sample}</textbox></svg>`,
      );
      assert.equal(await countTofuBoxes(buffer), 0, `bidi sample "${sample}" drew a tofu box`);
      await assertAllInkInsideBoxes(buffer, [[20, 14, 600, 52]]);
    }

    // Pixel-level RTL ordering check: in "ששש. י", the wide first word "ששש" must appear on the RIGHT and narrow "י"
    // on the LEFT (more ink on right half); in "י. ששש" the reverse holds (more ink on left half).
    const [{ buffer: hebrewDotA }, { buffer: hebrewDotB }] = await Promise.all([
      renderPng('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="80"><textbox x="10" y="10" width="300" height="60" font-size="40">ששש. י</textbox></svg>'),
      renderPng('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="80"><textbox x="10" y="10" width="300" height="60" font-size="40">י. ששש</textbox></svg>'),
    ]);
    const [hebrewDotAStats, hebrewDotBStats] = await Promise.all([inkStats(hebrewDotA), inkStats(hebrewDotB)]);
    assert.ok(
      hebrewDotAStats.rightInk > hebrewDotAStats.leftInk * 1.4,
      `expected "ששש. י" to place wide "ששש" on the right and narrow "י" on the left: ${JSON.stringify(hebrewDotAStats)}`,
    );
    assert.ok(
      hebrewDotBStats.leftInk > hebrewDotBStats.rightInk * 1.4,
      `expected "י. ששש" to place wide "ששש" on the left and narrow "י" on the right: ${JSON.stringify(hebrewDotBStats)}`,
    );

    // Pixel-level RTL number check: in "سارة 2", "2" belongs on the LEFT of "سارة" (matching "2 سارة"),
    // and in "شسشس 1", the wider Arabic word sits on the right half.
    const [{ buffer: sara2 }, { buffer: twoSara }, { buffer: arabicNum }] = await Promise.all([
      renderPng('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="80"><textbox x="10" y="10" width="300" height="60" font-size="40">سارة 2</textbox></svg>'),
      renderPng('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="80"><textbox x="10" y="10" width="300" height="60" font-size="40">2 سارة</textbox></svg>'),
      renderPng('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="80"><textbox x="10" y="10" width="300" height="60" font-size="40">شسشس 1</textbox></svg>'),
    ]);
    assert.equal(Buffer.compare(sara2, twoSara), 0, 'expected "سارة 2" to render identically to "2 سارة" (2 on the left)');
    const arabicNumStats = await inkStats(arabicNum);
    assert.ok(
      arabicNumStats.rightInk > arabicNumStats.leftInk * 1.2,
      `expected "شسشس 1" to place narrow "1" on the left and wide "شسشس" on the right: ${JSON.stringify(arabicNumStats)}`,
    );

    // Pixel-level RTL check for Arabic Mathematical Alphabetic Symbols (U+1EE00 narrow alef + U+1EE01 wide beh):
    // logical "𞸀𞸁" must be shaped RTL once by resvg (wide 𞸁 on the LEFT, narrow 𞸀 on the RIGHT), never double-reversed.
    const glyphSegments = async (pngBuf: Buffer) => {
      const { data, info } = await sharp(pngBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const colInk = new Array<number>(info.width).fill(0);
      for (let y = 0; y < info.height; y++) {
        for (let x = 0; x < info.width; x++) {
          if (data[(y * info.width + x) * 4 + 3]! > 20) colInk[x]!++;
        }
      }
      const segs: Array<{ x: number; width: number }> = [];
      let start = -1;
      for (let x = 0; x < info.width; x++) {
        if (colInk[x]! > 0 && start < 0) start = x;
        else if (colInk[x]! === 0 && start >= 0) {
          segs.push({ x: start, width: x - start });
          start = -1;
        }
      }
      if (start >= 0) segs.push({ x: start, width: info.width - start });
      return segs;
    };
    const [{ buffer: mathRtlAB }, { buffer: mathRtlBA }] = await Promise.all([
      renderPng('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="80"><textbox x="10" y="10" width="300" height="60" font-size="40">𞸀𞸁</textbox></svg>'),
      renderPng('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="80"><textbox x="10" y="10" width="300" height="60" font-size="40">𞸁𞸀</textbox></svg>'),
    ]);
    assert.equal(await countTofuBoxes(mathRtlAB), 0);
    assert.equal(await countTofuBoxes(mathRtlBA), 0);
    await assertAllInkInsideBoxes(mathRtlAB, [[10, 10, 300, 60]]);
    await assertAllInkInsideBoxes(mathRtlBA, [[10, 10, 300, 60]]);
    const [mathRtlABSegs, mathRtlBASegs] = await Promise.all([glyphSegments(mathRtlAB), glyphSegments(mathRtlBA)]);
    assert.equal(mathRtlABSegs.length, 2, `expected 2 glyphs for "𞸀𞸁", got ${JSON.stringify(mathRtlABSegs)}`);
    assert.equal(mathRtlBASegs.length, 2, `expected 2 glyphs for "𞸁𞸀", got ${JSON.stringify(mathRtlBASegs)}`);
    assert.ok(
      mathRtlABSegs[0]!.width > mathRtlABSegs[1]!.width * 3,
      `expected "𞸀𞸁" to draw wide 𞸁 on the left and narrow 𞸀 on the right: ${JSON.stringify(mathRtlABSegs)}`,
    );
    assert.ok(
      mathRtlBASegs[1]!.width > mathRtlBASegs[0]!.width * 3,
      `expected "𞸁𞸀" to draw narrow 𞸀 on the left and wide 𞸁 on the right: ${JSON.stringify(mathRtlBASegs)}`,
    );

    // Pixel-level check for Arabic comma at the edge of an odd-level Arabic run ("محمد، 2024"):
    // `،` must sit between `2024` and `محمد` (not at the far right edge of `محمد`).
    const { buffer: arabicCommaNum } = await renderPng(
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="80"><textbox x="10" y="10" width="300" height="60" font-size="40">محمد، 2024</textbox></svg>',
    );
    const acnSegs = await glyphSegments(arabicCommaNum);
    // Rightmost glyph segment is the wide Arabic word `محمد` (~88px), NOT the narrow 6px comma `،`.
    assert.ok(
      acnSegs.length >= 3 && acnSegs.at(-1)!.width > 40,
      `expected "محمد، 2024" to place wide محمد at the far right (not trailing comma): ${JSON.stringify(acnSegs)}`,
    );

    // Wrapped RTL paragraph renders cleanly inside its box with zero tofu boxes.
    const { buffer: wrappedRtl } = await renderPng(
      '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160">' +
        '<textbox x="20" y="16" width="160" height="120" font-size="28" min-font-size="24">مرحبا، كيف حالك</textbox>' +
      "</svg>",
    );
    assert.equal(await countTofuBoxes(wrappedRtl), 0);
    await assertAllInkInsideBoxes(wrappedRtl, [[20, 16, 160, 120]]);

    // Emoji spacing regression: spaces and digits next to emoji must use Noto Sans (~0.26em space, ~0.57em digit),
    // NOT NotoEmoji.ttf's 1.27em glyphs.
    const { buffer: numFire } = await renderPng(
      '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="80"><textbox x="10" y="10" width="380" height="60" font-size="40">99 🔥</textbox></svg>',
    );
    const numFireStats = await inkStats(numFire);
    // Previously 99 🔥 was 4 × 50.8px ≈ 198px ink width in NotoEmoji; with Noto Sans digits+space it is ~103px.
    assert.ok(numFireStats.width < 130, `expected "99 🔥" to avoid 1.27em NotoEmoji digits/space, got width=${numFireStats.width}`);

    const { buffer: flowerSakura } = await renderPng(
      '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="80"><textbox x="10" y="10" width="380" height="60" font-size="40">🌸 さくら</textbox></svg>',
    );
    const flowerSakuraStats = await inkStats(flowerSakura);
    // Previously 🌸 さくら was ~220px ink width (with 50.8px NotoEmoji space); with Noto Sans space it is ~175px.
    assert.ok(flowerSakuraStats.width < 195, `expected "🌸 さくら" to avoid 1.27em NotoEmoji space, got width=${flowerSakuraStats.width}`);

    for (const emojiSample of ["🎉 محمد", "🇧🇷 ꧁Luna꧂", "שלום 99 🔥", "1️⃣ #️⃣ *️⃣"]) {
      const { buffer } = await renderPng(
        `<svg xmlns="http://www.w3.org/2000/svg" width="460" height="80"><textbox x="10" y="10" width="440" height="60" font-size="32">${emojiSample}</textbox></svg>`,
      );
      assert.equal(await countTofuBoxes(buffer), 0, `"${emojiSample}" drew a tofu box`);
      await assertAllInkInsideBoxes(buffer, [[10, 10, 440, 60]]);
    }

    // letter-spacing across chunk boundaries preserves the gap between chunks without overflowing the box.
    const [{ buffer: lsOff }, { buffer: lsOn }] = await Promise.all([
      renderPng('<svg xmlns="http://www.w3.org/2000/svg" width="460" height="80"><textbox x="10" y="10" width="440" height="60" font-size="32">99 🔥</textbox></svg>'),
      renderPng('<svg xmlns="http://www.w3.org/2000/svg" width="460" height="80"><textbox x="10" y="10" width="440" height="60" font-size="32" letter-spacing="10px">99 🔥</textbox></svg>'),
    ]);
    const [offStats, onStats] = await Promise.all([inkStats(lsOff), inkStats(lsOn)]);
    // 3 inter-glyph gaps ("9"->"9", "9"->" ", " "->"🔥") × 10px = 30px wider (previously only 20px, dropping the chunk boundary gap).
    assert.ok(
      onStats.width - offStats.width >= 26,
      `expected letter-spacing="10px" on "99 🔥" to widen by ~30px across the chunk boundary, got ${onStats.width - offStats.width}px`,
    );
    await assertAllInkInsideBoxes(lsOn, [[10, 10, 440, 60]]);
  });

  await t.test("too-small textbox returns 400 with position, dimensions, and text preview", async () => {
    const res = await worker.fetch(url, {
      method: "POST",
      body: JSON.stringify({
        svg: '<svg width="100" height="100"><textbox x="12" y="34" width="10" height="10" font-size="24">Overflowing Card Title</textbox></svg>',
      }),
    });
    assert.equal(res.status, 400);
    const body = await res.json() as { error: string };
    assert.match(body.error, /x=12, y=34, 10x10/);
    assert.match(body.error, /Overflowing Card Title/);
  });
});
