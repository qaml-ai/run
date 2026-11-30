import bidiModule, { type Bidi } from "bidi-js";

export type BundledExtraScriptId = "decorated" | "arabic" | "hebrew" | "thai";
export type OnDemandScriptId = "cjk-sc" | "cjk-kr";
export type ExtraScriptId = BundledExtraScriptId | OnDemandScriptId;

const createBidi = (typeof bidiModule === "function" ? bidiModule : bidiModule.default) as () => Bidi;
const bidi = createBidi();
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Single BMP proxy character for each UAX #9 bidi class so non-BMP codepoints (emoji, math, etc.)
// are passed as single UTF-16 code units to bidi-js (whose getEmbeddingLevels iterates UTF-16 units).
const BIDI_BMP_PROXY: Record<string, string> = {
  L: "A",
  R: "\u05d0",
  AL: "\u0627",
  EN: "0",
  ES: "+",
  ET: "$",
  AN: "\u0660",
  CS: ",",
  NSM: "\u0301",
  BN: "\u200b",
  B: "\n",
  S: "\t",
  WS: " ",
  ON: "\u2605",
  LRO: "\u202d",
  RLO: "\u202e",
  LRE: "\u202a",
  RLE: "\u202b",
  PDF: "\u202c",
  LRI: "\u2066",
  RLI: "\u2067",
  FSI: "\u2068",
  PDI: "\u2069",
};

type RangeList = ReadonlyArray<readonly [number, number]>;

// Unicode codepoint ranges covered by the 13 always-loaded base TTF fonts, merged and sorted.
// Excludes C0/C1 control characters (< 0x20 and 0x7f-0x9f).
const baseCoverage: RangeList = [
  [0x20, 0x7e], [0xa0, 0x377], [0x37a, 0x37f], [0x384, 0x38a], [0x38c, 0x38c], [0x38e, 0x3a1],
  [0x3a3, 0x3e1], [0x3f0, 0x52f], [0x1ab0, 0x1ac0], [0x1ac5, 0x1ac5], [0x1ac7, 0x1ace], [0x1c80, 0x1c88],
  [0x1d00, 0x1df9], [0x1dfb, 0x1f15], [0x1f18, 0x1f1d], [0x1f20, 0x1f45], [0x1f48, 0x1f4d], [0x1f50, 0x1f57],
  [0x1f59, 0x1f59], [0x1f5b, 0x1f5b], [0x1f5d, 0x1f5d], [0x1f5f, 0x1f7d], [0x1f80, 0x1fb4], [0x1fb6, 0x1fc4],
  [0x1fc6, 0x1fd3], [0x1fd6, 0x1fdb], [0x1fdd, 0x1fef], [0x1ff2, 0x1ff4], [0x1ff6, 0x1ffe], [0x2000, 0x2064],
  [0x2066, 0x2071], [0x2074, 0x208e], [0x2090, 0x209c], [0x20a0, 0x20bf], [0x20d0, 0x20f0], [0x2100, 0x218b],
  [0x2190, 0x2426], [0x2440, 0x244a], [0x2460, 0x2b73], [0x2b76, 0x2b95], [0x2b97, 0x2bff], [0x2c60, 0x2c7f],
  [0x2de0, 0x2e5d], [0x3030, 0x3030], [0x303d, 0x303d], [0x3297, 0x3297], [0x3299, 0x3299], [0x4dc0, 0x4dff],
  [0xa640, 0xa69f], [0xa700, 0xa7ca], [0xa7d0, 0xa7d1], [0xa7d3, 0xa7d3], [0xa7d5, 0xa7d9], [0xa7f2, 0xa7ff],
  [0xa92e, 0xa92e], [0xab30, 0xab6b], [0xfb00, 0xfb06], [0xfe00, 0xfe00], [0xfe0e, 0xfe0f], [0xfe20, 0xfe2f],
  [0xfeff, 0xfeff], [0xff5b, 0xff5b], [0xff5d, 0xff5d], [0xfff9, 0xfffd], [0x10140, 0x1018e], [0x10190, 0x1019c],
  [0x101a0, 0x101a0], [0x101d0, 0x101fd], [0x102e0, 0x102fb], [0x10780, 0x10785], [0x10787, 0x107b0], [0x107b2, 0x107ba],
  [0x10e60, 0x10e7e], [0x1d2e0, 0x1d2f3], [0x1d300, 0x1d356], [0x1d360, 0x1d378], [0x1d400, 0x1d454], [0x1d456, 0x1d49c],
  [0x1d49e, 0x1d49f], [0x1d4a2, 0x1d4a2], [0x1d4a5, 0x1d4a6], [0x1d4a9, 0x1d4ac], [0x1d4ae, 0x1d4b9], [0x1d4bb, 0x1d4bb],
  [0x1d4bd, 0x1d4c3], [0x1d4c5, 0x1d505], [0x1d507, 0x1d50a], [0x1d50d, 0x1d514], [0x1d516, 0x1d51c], [0x1d51e, 0x1d539],
  [0x1d53b, 0x1d53e], [0x1d540, 0x1d544], [0x1d546, 0x1d546], [0x1d54a, 0x1d550], [0x1d552, 0x1d6a5], [0x1d6a8, 0x1d7cb],
  [0x1d7ce, 0x1d7ff], [0x1df00, 0x1df1e], [0x1ee00, 0x1ee03], [0x1ee05, 0x1ee1f], [0x1ee21, 0x1ee22], [0x1ee24, 0x1ee24],
  [0x1ee27, 0x1ee27], [0x1ee29, 0x1ee32], [0x1ee34, 0x1ee37], [0x1ee39, 0x1ee39], [0x1ee3b, 0x1ee3b], [0x1ee42, 0x1ee42],
  [0x1ee47, 0x1ee47], [0x1ee49, 0x1ee49], [0x1ee4b, 0x1ee4b], [0x1ee4d, 0x1ee4f], [0x1ee51, 0x1ee52], [0x1ee54, 0x1ee54],
  [0x1ee57, 0x1ee57], [0x1ee59, 0x1ee59], [0x1ee5b, 0x1ee5b], [0x1ee5d, 0x1ee5d], [0x1ee5f, 0x1ee5f], [0x1ee61, 0x1ee62],
  [0x1ee64, 0x1ee64], [0x1ee67, 0x1ee6a], [0x1ee6c, 0x1ee72], [0x1ee74, 0x1ee77], [0x1ee79, 0x1ee7c], [0x1ee7e, 0x1ee7e],
  [0x1ee80, 0x1ee89], [0x1ee8b, 0x1ee9b], [0x1eea1, 0x1eea3], [0x1eea5, 0x1eea9], [0x1eeab, 0x1eebb], [0x1eef0, 0x1eef1],
  [0x1f000, 0x1f02b], [0x1f030, 0x1f093], [0x1f0a0, 0x1f0ae], [0x1f0b1, 0x1f0bf], [0x1f0c1, 0x1f0cf], [0x1f0d1, 0x1f0f5],
  [0x1f100, 0x1f10c], [0x1f110, 0x1f16c], [0x1f170, 0x1f1ac], [0x1f1e6, 0x1f1ff], [0x1f201, 0x1f202], [0x1f21a, 0x1f21a],
  [0x1f22f, 0x1f22f], [0x1f232, 0x1f23a], [0x1f250, 0x1f251], [0x1f300, 0x1f6d7], [0x1f6dc, 0x1f6ec], [0x1f6f0, 0x1f6fc],
  [0x1f700, 0x1f773], [0x1f780, 0x1f7d8], [0x1f7e0, 0x1f7eb], [0x1f7f0, 0x1f7f0], [0x1f800, 0x1f80b], [0x1f810, 0x1f847],
  [0x1f850, 0x1f859], [0x1f860, 0x1f887], [0x1f890, 0x1f8ad], [0x1f8b0, 0x1f8b1], [0x1f90c, 0x1fa53], [0x1fa60, 0x1fa6d],
  [0x1fa70, 0x1fa7c], [0x1fa80, 0x1fa88], [0x1fa90, 0x1fabd], [0x1fabf, 0x1fac5], [0x1face, 0x1fadb], [0x1fae0, 0x1fae8],
  [0x1faf0, 0x1faf8], [0x1fb00, 0x1fb92], [0x1fb94, 0x1fbca], [0x1fbf0, 0x1fbf9], [0xe0030, 0xe0039], [0xe0061, 0xe007a],
  [0xe007f, 0xe007f], [0xfe4e5, 0xfe4ee], [0xfe82c, 0xfe82c], [0xfe82e, 0xfe837],
];

// Bundled, lazily-appended small script & Discord decorated-name fonts (zero resvg cost unless present in SVG).
const bundledExtraRanges: ReadonlyArray<readonly [BundledExtraScriptId, RangeList]> = [
  ["decorated", [
    [0xf00, 0xf17], [0x10d0, 0x10ff], [0x115f, 0x1160], [0x3000, 0x301f], [0x3041, 0x3096], [0x3099, 0x30ff],
    [0x3164, 0x3164], [0x4e42, 0x4e42], [0x5f61, 0x5f61], [0xa490, 0xa4c6], [0xa9c0, 0xa9cd], [0xa9cf, 0xa9cf],
    [0xfe35, 0xfe44], [0xfe4f, 0xfe4f], [0xff61, 0xffa0], [0x1303f, 0x1303f], [0x13079, 0x13079], [0x13080, 0x13080],
    [0x13139, 0x1313a], [0x13199, 0x13199], [0x1319d, 0x1319f], [0x131a3, 0x131a3], [0x131a9, 0x131aa], [0x131b8, 0x131b8],
    [0x131fc, 0x131fc], [0x132f9, 0x132f9], [0x132fc, 0x132fc], [0x1334a, 0x1334a], [0x1336f, 0x1336f], [0x133f2, 0x133f2],
  ]],
  ["arabic", [
    [0x600, 0x6ff], [0x750, 0x77f], [0x870, 0x88e], [0x890, 0x891], [0x898, 0x8ff], [0xfb50, 0xfbc2],
    [0xfbd3, 0xfd8f], [0xfd92, 0xfdc7], [0xfdcf, 0xfdcf], [0xfdf0, 0xfdff], [0xfe70, 0xfe74], [0xfe76, 0xfefc],
    [0x10efd, 0x10eff],
  ]],
  ["hebrew", [
    [0x591, 0x5c7], [0x5d0, 0x5ea], [0x5ef, 0x5f4], [0xfb1d, 0xfb36], [0xfb38, 0xfb3c], [0xfb3e, 0xfb3e],
    [0xfb40, 0xfb41], [0xfb43, 0xfb44], [0xfb46, 0xfb4f],
  ]],
  ["thai", [
    [0xe01, 0xe3a], [0xe3f, 0xe5b],
  ]],
];

// Devanagari is deliberately NOT served: rustybuzz 0.7.0 (bundled by every published @resvg/resvg-wasm, including
// 2.7.0-alpha.2) places pre-base vowel signs on top of the next letter and can swallow spaces (किरण, निशा, दिव्या), with
// any Devanagari font. Until a resvg-wasm build with a newer rustybuzz ships, Devanagari text is substituted with "?"
// like any other uncovered script instead of drawing overlapping letters. fonts/NotoSansDevanagari-Regular.ttf stays
// in the repo so re-enabling is a matter of restoring the "devanagari" entry above and its import in index.ts.
export const devanagariRanges: RangeList = [
  [0x900, 0x97f], [0x1cd0, 0x1cf6], [0x1cf8, 0x1cf9], [0xa830, 0xa839], [0xa8e0, 0xa8ff], [0x11b00, 0x11b09],
];

// On-demand CJK fonts (fetched from R2 / CDN and cached in isolate memory only when needed).
// Excludes fullwidth ASCII (0xff01-0xff5e) so e.g. Ｗｉｄｅ keeps NFKC-normalizing to Wide without loading CJK.
const onDemandRanges: Record<OnDemandScriptId, RangeList> = {
  "cjk-sc": [
    [0x2e80, 0x2e99], [0x2e9b, 0x2ef3], [0x2f00, 0x2fd5], [0x2ff0, 0x2ffb], [0x3000, 0x303f], [0x3041, 0x3096],
    [0x3099, 0x30ff], [0x3105, 0x312f], [0x3190, 0x31bb], [0x31c0, 0x31e3], [0x31f0, 0x321e], [0x3220, 0x332b],
    [0x332d, 0x4db5], [0x4e00, 0x9fef], [0xf900, 0xf903], [0xf905, 0xf906], [0xf90b, 0xf90c], [0xf915, 0xf915],
    [0xf917, 0xf91a], [0xf921, 0xf921], [0xf92c, 0xf92d], [0xf92f, 0xf92f], [0xf931, 0xf935], [0xf937, 0xf93a],
    [0xf943, 0xf943], [0xf947, 0xf94a], [0xf94e, 0xf94e], [0xf952, 0xf953], [0xf95e, 0xf95e], [0xf962, 0xf967],
    [0xf96e, 0xf96e], [0xf972, 0xf972], [0xf974, 0xf974], [0xf976, 0xf976], [0xf979, 0xf97b], [0xf97e, 0xf980],
    [0xf984, 0xf985], [0xf98a, 0xf98c], [0xf98e, 0xf98e], [0xf993, 0xf993], [0xf995, 0xf995], [0xf998, 0xf998],
    [0xf9ae, 0xf9ae], [0xf9b3, 0xf9b3], [0xf9b7, 0xf9b7], [0xf9bb, 0xf9bb], [0xf9bd, 0xf9be], [0xf9c0, 0xf9c0],
    [0xf9c5, 0xf9c6], [0xf9d0, 0xf9d0], [0xf9d8, 0xf9d9], [0xf9dc, 0xf9e0], [0xf9e2, 0xf9e4], [0xf9e7, 0xf9e7],
    [0xf9e9, 0xf9e9], [0xf9f1, 0xf9f1], [0xf9f4, 0xf9f5], [0xf9fa, 0xf9fa], [0xf9fd, 0xf9fd], [0xf9ff, 0xf9ff],
    [0xfa02, 0xfa02], [0xfa05, 0xfa08], [0xfa0a, 0xfa0a], [0xfa0c, 0xfa0f], [0xfa11, 0xfa11], [0xfa13, 0xfa14],
    [0xfa18, 0xfa18], [0xfa1f, 0xfa21], [0xfa23, 0xfa24], [0xfa27, 0xfa29], [0xfa2f, 0xfa2f], [0xfa33, 0xfa35],
    [0xfa37, 0xfa38], [0xfa3a, 0xfa3a], [0xfa47, 0xfa47], [0xfa49, 0xfa49], [0xfa4b, 0xfa4b], [0xfa5d, 0xfa5e],
    [0xfe10, 0xfe19], [0xfe30, 0xfe52], [0xfe54, 0xfe66], [0xfe68, 0xfe6b], [0xff5f, 0xff9f], [0xffa1, 0xffbe],
    [0xffc2, 0xffc7], [0xffca, 0xffcf], [0xffd2, 0xffd7], [0xffda, 0xffdc], [0xffe0, 0xffe6], [0xffe8, 0xffee],
    [0x1f200, 0x1f200], [0x1f210, 0x1f219], [0x1f21b, 0x1f22e], [0x1f230, 0x1f231], [0x1f23b, 0x1f23b], [0x1f240, 0x1f248],
    [0x20087, 0x20087], [0x20089, 0x20089], [0x200cc, 0x200cc], [0x20164, 0x20164], [0x20628, 0x20628], [0x20676, 0x20676],
    [0x20cd0, 0x20cd0], [0x2139a, 0x2139a], [0x21413, 0x21413], [0x215d7, 0x215d7], [0x2298f, 0x2298f], [0x235cb, 0x235cb],
    [0x23c97, 0x23c98], [0x23e23, 0x23e23], [0x241fe, 0x241fe], [0x2420e, 0x2420e], [0x248e9, 0x248e9], [0x249db, 0x249db],
    [0x24a01, 0x24a01], [0x24a7d, 0x24a7d], [0x24ac9, 0x24ac9], [0x25532, 0x25532], [0x25562, 0x25562], [0x255a8, 0x255a8],
    [0x25ad7, 0x25ad7], [0x25ed7, 0x25ed7], [0x26221, 0x26221], [0x2648d, 0x2648d], [0x26676, 0x26676], [0x2677c, 0x2677c],
    [0x26951, 0x26951], [0x26b5c, 0x26b5c], [0x26c21, 0x26c21], [0x278b2, 0x278b2], [0x27eaf, 0x27eaf], [0x27fb7, 0x27fb7],
    [0x27ff9, 0x27ff9], [0x28408, 0x28408], [0x28678, 0x28678], [0x28695, 0x28695], [0x287e0, 0x287e0], [0x28b49, 0x28b49],
    [0x28c47, 0x28c47], [0x28c4f, 0x28c4f], [0x28c51, 0x28c51], [0x28c54, 0x28c54], [0x28e0f, 0x28e0f], [0x28e99, 0x28e99],
    [0x2967f, 0x2967f], [0x29810, 0x29810], [0x29f7e, 0x29f7e], [0x29f83, 0x29f83], [0x29f8c, 0x29f8c], [0x2a7dd, 0x2a7dd],
    [0x2a8fb, 0x2a8fb], [0x2a917, 0x2a917], [0x2aa30, 0x2aa30], [0x2aa36, 0x2aa36], [0x2aa58, 0x2aa58], [0x2afa2, 0x2afa2],
    [0x2b127, 0x2b128], [0x2b137, 0x2b138], [0x2b1ed, 0x2b1ed], [0x2b300, 0x2b300], [0x2b363, 0x2b363], [0x2b36f, 0x2b36f],
    [0x2b372, 0x2b372], [0x2b37d, 0x2b37d], [0x2b404, 0x2b404], [0x2b410, 0x2b410], [0x2b413, 0x2b413], [0x2b461, 0x2b461],
    [0x2b4e7, 0x2b4e7], [0x2b4ef, 0x2b4ef], [0x2b4f6, 0x2b4f6], [0x2b4f9, 0x2b4f9], [0x2b50d, 0x2b50e], [0x2b536, 0x2b536],
    [0x2b5ae, 0x2b5af], [0x2b5b3, 0x2b5b3], [0x2b5e7, 0x2b5e7], [0x2b5f4, 0x2b5f4], [0x2b61c, 0x2b61d], [0x2b626, 0x2b628],
    [0x2b62a, 0x2b62a], [0x2b62c, 0x2b62c], [0x2b695, 0x2b696], [0x2b6ad, 0x2b6ad], [0x2b6ed, 0x2b6ed], [0x2b7a9, 0x2b7a9],
    [0x2b7c5, 0x2b7c5], [0x2b7e6, 0x2b7e6], [0x2b7f9, 0x2b7f9], [0x2b7fc, 0x2b7fc], [0x2b806, 0x2b806], [0x2b80a, 0x2b80a],
    [0x2b81c, 0x2b81c], [0x2b8b8, 0x2b8b8], [0x2bac7, 0x2bac7], [0x2bb5f, 0x2bb5f], [0x2bb62, 0x2bb62], [0x2bb7c, 0x2bb7c],
    [0x2bb83, 0x2bb83], [0x2bc1b, 0x2bc1b], [0x2bd77, 0x2bd77], [0x2bd87, 0x2bd87], [0x2bdf7, 0x2bdf7], [0x2be29, 0x2be29],
    [0x2c029, 0x2c02a], [0x2c0a9, 0x2c0a9], [0x2c0ca, 0x2c0ca], [0x2c1d5, 0x2c1d5], [0x2c1d9, 0x2c1d9], [0x2c1f9, 0x2c1f9],
    [0x2c27c, 0x2c27c], [0x2c288, 0x2c288], [0x2c2a4, 0x2c2a4], [0x2c317, 0x2c317], [0x2c35b, 0x2c35b], [0x2c361, 0x2c361],
    [0x2c364, 0x2c364], [0x2c488, 0x2c488], [0x2c494, 0x2c494], [0x2c497, 0x2c497], [0x2c542, 0x2c542], [0x2c613, 0x2c613],
    [0x2c618, 0x2c618], [0x2c621, 0x2c621], [0x2c629, 0x2c629], [0x2c62b, 0x2c62d], [0x2c62f, 0x2c62f], [0x2c642, 0x2c642],
    [0x2c64a, 0x2c64b], [0x2c72c, 0x2c72c], [0x2c72f, 0x2c72f], [0x2c79f, 0x2c79f], [0x2c7c1, 0x2c7c1], [0x2c7fd, 0x2c7fd],
    [0x2c8d9, 0x2c8d9], [0x2c8de, 0x2c8de], [0x2c8e1, 0x2c8e1], [0x2c8f3, 0x2c8f3], [0x2c907, 0x2c907], [0x2c90a, 0x2c90a],
    [0x2c91d, 0x2c91d], [0x2ca02, 0x2ca02], [0x2ca0e, 0x2ca0e], [0x2ca7d, 0x2ca7d], [0x2caa9, 0x2caa9], [0x2cb29, 0x2cb29],
    [0x2cb2d, 0x2cb2e], [0x2cb31, 0x2cb31], [0x2cb38, 0x2cb39], [0x2cb3b, 0x2cb3b], [0x2cb3f, 0x2cb3f], [0x2cb41, 0x2cb41],
    [0x2cb4a, 0x2cb4a], [0x2cb4e, 0x2cb4e], [0x2cb5a, 0x2cb5b], [0x2cb64, 0x2cb64], [0x2cb69, 0x2cb69], [0x2cb6c, 0x2cb6c],
    [0x2cb6f, 0x2cb6f], [0x2cb73, 0x2cb73], [0x2cb76, 0x2cb76], [0x2cb78, 0x2cb78], [0x2cb7c, 0x2cb7c], [0x2cbb1, 0x2cbb1],
    [0x2cbbf, 0x2cbc0], [0x2cbce, 0x2cbce], [0x2cc56, 0x2cc56], [0x2cc5f, 0x2cc5f], [0x2ccf5, 0x2ccf6], [0x2ccfd, 0x2ccfd],
    [0x2ccff, 0x2ccff], [0x2cd02, 0x2cd03], [0x2cd0a, 0x2cd0a], [0x2cd8b, 0x2cd8b], [0x2cd8d, 0x2cd8d], [0x2cd8f, 0x2cd90],
    [0x2cd9f, 0x2cda0], [0x2cda8, 0x2cda8], [0x2cdad, 0x2cdae], [0x2cdd5, 0x2cdd5], [0x2ce18, 0x2ce18], [0x2ce1a, 0x2ce1a],
    [0x2ce23, 0x2ce23], [0x2ce26, 0x2ce26], [0x2ce2a, 0x2ce2a], [0x2ce7c, 0x2ce7c], [0x2ce88, 0x2ce88], [0x2ce93, 0x2ce93],
    [0x2d544, 0x2d544], [0x2f884, 0x2f884], [0x2f8b6, 0x2f8b6], [0x30edd, 0x30ede], [0x3106c, 0x3106c],
  ],
  "cjk-kr": [
    [0x1100, 0x115e], [0x1161, 0x11ff], [0x3131, 0x3163], [0x3165, 0x318e], [0xa960, 0xa97c], [0xac00, 0xd7a3],
    [0xd7b0, 0xd7c6], [0xd7cb, 0xd7fb],
  ],
};

const ON_DEMAND_IDS: readonly OnDemandScriptId[] = ["cjk-sc", "cjk-kr"];

function inRanges(point: number, ranges: RangeList): boolean {
  let low = 0, high = ranges.length;
  while (low < high) {
    const index = (low + high) >>> 1;
    const [first, last] = ranges[index]!;
    if (point < first) high = index;
    else if (point > last) low = index + 1;
    else return true;
  }
  return false;
}

function isPreservedFormat(point: number): boolean {
  return point === 0x09 || point === 0x0a || point === 0x0d ||
    point === 0x200c || point === 0x200d || point === 0xfe0e || point === 0xfe0f;
}

function classifyPoint(
  point: number,
  bundled: Set<BundledExtraScriptId>,
  onDemand: Set<OnDemandScriptId>,
): void {
  // Fast path: ASCII, Latin, Greek, and Cyrillic (< 0x591) are covered by base Noto Sans/Serif/Mono.
  if (point < 0x591 || inRanges(point, baseCoverage)) return;
  for (const [id, ranges] of bundledExtraRanges) {
    if (inRanges(point, ranges)) {
      bundled.add(id);
      return;
    }
  }
  for (const id of ON_DEMAND_IDS) {
    if (inRanges(point, onDemandRanges[id])) {
      onDemand.add(id);
      return;
    }
  }
}

/**
 * Detects which optional bundled or on-demand script fonts are needed by an SVG or text string.
 * Latin, Greek, Cyrillic, Math, Symbols, Symbols2, and Emoji return empty sets (zero overhead).
 */
export function detectExtraScripts(input: string): {
  bundled: BundledExtraScriptId[];
  onDemand: OnDemandScriptId[];
} {
  const bundled = new Set<BundledExtraScriptId>();
  const onDemand = new Set<OnDemandScriptId>();

  for (let i = 0; i < input.length; i++) {
    const point = input.codePointAt(i)!;
    if (point > 0xffff) i++;
    classifyPoint(point, bundled, onDemand);
  }

  // Also check XML numeric character references (e.g. &#x674E;, &#26446;, or with leading zeros &#x0000645;).
  if (input.includes("&#")) {
    for (const match of input.matchAll(/&#(?:x0*([0-9a-fA-F]{1,6})|0*(\d{1,7}));/g)) {
      const point = match[1] ? Number.parseInt(match[1], 16) : Number.parseInt(match[2]!, 10);
      if (Number.isInteger(point) && point >= 0x591 && point <= 0x10ffff) {
        classifyPoint(point, bundled, onDemand);
      }
    }
  }

  return { bundled: [...bundled], onDemand: [...onDemand] };
}

/**
 * Font "bucket" a codepoint is shaped with. resvg 2.6.2 shapes a whole text chunk with one fallback font at a time
 * and gives up (drawing .notdef boxes) when that font produces a different glyph count than the primary font did —
 * which happens whenever a run that needs a script font (Arabic joining, Indic conjuncts) or the math font (which
 * decomposes `ã` into two glyphs) shares a chunk with other text. Emoji also get their own bucket because
 * `NotoEmoji.ttf` ships 1.27em space/digit/`#`/`*` glyphs that widen any adjacent space or number when they share a
 * chunk with emoji. Splitting a line into one positioned chunk per (bidi level, bucket) keeps every chunk shapeable
 * by a single font in UAX #9 visual order.
 */
export type FontBucket = "base" | "math" | "emoji" | ExtraScriptId;

type RunBucket = FontBucket | "rtl";
type RawBucket = RunBucket | "space" | "attach";

function isNativeRtlBucket(bucket: RunBucket | "space" | undefined): bucket is "arabic" | "hebrew" | "rtl" {
  return bucket === "arabic" || bucket === "hebrew" || bucket === "rtl";
}

const mathAlphanumerics: RangeList = [[0x1d400, 0x1d7ff]];
// Exact codepoint ranges (>= 0x2000, excluding format/variation/combining marks) covered by bundled NotoEmoji.ttf.
// Derived from the font's cmap table so bucketing never varies across Node/workerd ICU Unicode versions and never
// misclassifies text symbols like U+2605 (★, drawn by NotoSansSymbols2) as emoji.
const notoEmojiRanges: RangeList = [
  [0x203c, 0x203c], [0x2049, 0x2049], [0x2122, 0x2122], [0x2139, 0x2139], [0x2194, 0x2199], [0x21a9, 0x21aa],
  [0x231a, 0x231b], [0x2328, 0x2328], [0x23cf, 0x23cf], [0x23e9, 0x23f3], [0x23f8, 0x23fa], [0x24c2, 0x24c2],
  [0x25aa, 0x25ab], [0x25b6, 0x25b6], [0x25c0, 0x25c0], [0x25fb, 0x25fe], [0x2600, 0x2604], [0x260e, 0x260e],
  [0x2611, 0x2611], [0x2614, 0x2615], [0x2618, 0x2618], [0x261d, 0x261d], [0x2620, 0x2620], [0x2622, 0x2623],
  [0x2626, 0x2626], [0x262a, 0x262a], [0x262e, 0x262f], [0x2638, 0x263a], [0x2640, 0x2640], [0x2642, 0x2642],
  [0x2648, 0x2653], [0x265f, 0x2660], [0x2663, 0x2663], [0x2665, 0x2666], [0x2668, 0x2668], [0x267b, 0x267b],
  [0x267e, 0x267f], [0x2692, 0x2697], [0x2699, 0x2699], [0x269b, 0x269c], [0x26a0, 0x26a1], [0x26a7, 0x26a7],
  [0x26aa, 0x26ab], [0x26b0, 0x26b1], [0x26bd, 0x26be], [0x26c4, 0x26c5], [0x26c8, 0x26c8], [0x26ce, 0x26cf],
  [0x26d1, 0x26d1], [0x26d3, 0x26d4], [0x26e9, 0x26ea], [0x26f0, 0x26f5], [0x26f7, 0x26fa], [0x26fd, 0x26fd],
  [0x2702, 0x2702], [0x2705, 0x2705], [0x2708, 0x270d], [0x270f, 0x270f], [0x2712, 0x2712], [0x2714, 0x2714],
  [0x2716, 0x2716], [0x271d, 0x271d], [0x2721, 0x2721], [0x2728, 0x2728], [0x2733, 0x2734], [0x2744, 0x2744],
  [0x2747, 0x2747], [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2763, 0x2764],
  [0x2795, 0x2797], [0x27a1, 0x27a1], [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2934, 0x2935], [0x2b05, 0x2b07],
  [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55], [0x3030, 0x3030], [0x303d, 0x303d], [0x3297, 0x3297],
  [0x3299, 0x3299], [0x1f004, 0x1f004], [0x1f0cf, 0x1f0cf], [0x1f170, 0x1f171], [0x1f17e, 0x1f17f], [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a], [0x1f1e6, 0x1f1ff], [0x1f201, 0x1f202], [0x1f21a, 0x1f21a], [0x1f22f, 0x1f22f], [0x1f232, 0x1f23a],
  [0x1f250, 0x1f251], [0x1f300, 0x1f321], [0x1f324, 0x1f393], [0x1f396, 0x1f397], [0x1f399, 0x1f39b], [0x1f39e, 0x1f3f0],
  [0x1f3f3, 0x1f3f5], [0x1f3f7, 0x1f4fd], [0x1f4ff, 0x1f53d], [0x1f549, 0x1f54e], [0x1f550, 0x1f567], [0x1f56f, 0x1f570],
  [0x1f573, 0x1f57a], [0x1f587, 0x1f587], [0x1f58a, 0x1f58d], [0x1f590, 0x1f590], [0x1f595, 0x1f596], [0x1f5a4, 0x1f5a5],
  [0x1f5a8, 0x1f5a8], [0x1f5b1, 0x1f5b2], [0x1f5bc, 0x1f5bc], [0x1f5c2, 0x1f5c4], [0x1f5d1, 0x1f5d3], [0x1f5dc, 0x1f5de],
  [0x1f5e1, 0x1f5e1], [0x1f5e3, 0x1f5e3], [0x1f5e8, 0x1f5e8], [0x1f5ef, 0x1f5ef], [0x1f5f3, 0x1f5f3], [0x1f5fa, 0x1f64f],
  [0x1f680, 0x1f6c5], [0x1f6cb, 0x1f6d2], [0x1f6d5, 0x1f6d7], [0x1f6dc, 0x1f6e5], [0x1f6e9, 0x1f6e9], [0x1f6eb, 0x1f6ec],
  [0x1f6f0, 0x1f6f0], [0x1f6f3, 0x1f6fc], [0x1f7e0, 0x1f7eb], [0x1f7f0, 0x1f7f0], [0x1f90c, 0x1f93a], [0x1f93c, 0x1f945],
  [0x1f947, 0x1f9ff], [0x1fa70, 0x1fa7c], [0x1fa80, 0x1fa88], [0x1fa90, 0x1fabd], [0x1fabf, 0x1fac5], [0x1face, 0x1fadb],
  [0x1fae0, 0x1fae8], [0x1faf0, 0x1faf8], [0xe0030, 0xe0039], [0xe0061, 0xe007a], [0xe007f, 0xe007f], [0xfe4e5, 0xfe4ee],
  [0xfe82c, 0xfe82c], [0xfe82e, 0xfe837],
];
const spaceRanges: RangeList = [
  [0x09, 0x0a], [0x0d, 0x0d], [0x20, 0x20], [0xa0, 0xa0],
];
const attachRanges: RangeList = [
  [0x300, 0x36f], [0x1ab0, 0x1aff], [0x2000, 0x200f], [0x20d0, 0x20ff],
  [0xfe00, 0xfe0f], [0xfe20, 0xfe2f], [0xfeff, 0xfeff], [0xe0100, 0xe01ef],
];
const markOrFormatRe = /[\p{M}\p{Cf}]/u;

function isRtlCoreBidiType(bidiType: string): boolean {
  return bidiType === "R" || bidiType === "AL" || bidiType === "NSM" || bidiType === "BN";
}

function isL1Resettable(bidiType: string): boolean {
  return (
    bidiType === "WS" ||
    bidiType === "FSI" ||
    bidiType === "LRI" ||
    bidiType === "RLI" ||
    bidiType === "PDI" ||
    bidiType === "BN" ||
    bidiType === "LRE" ||
    bidiType === "RLE" ||
    bidiType === "LRO" ||
    bidiType === "RLO" ||
    bidiType === "PDF"
  );
}

function rawFontBucket(character: string): RawBucket {
  const point = character.codePointAt(0)!;
  if (inRanges(point, spaceRanges)) return "space";
  if (inRanges(point, attachRanges)) return "attach";
  if (point < 0x590) return "base";
  if (inRanges(point, mathAlphanumerics)) return "math";
  for (const [id, ranges] of bundledExtraRanges) {
    if (inRanges(point, ranges)) return id;
  }
  for (const id of ON_DEMAND_IDS) {
    if (inRanges(point, onDemandRanges[id])) return id;
  }
  if (point >= 0x2000 && inRanges(point, notoEmojiRanges)) return "emoji";
  // Script-specific marks sit inside their script ranges above; any other mark or format control attaches.
  if (markOrFormatRe.test(character)) return "attach";
  // Strong RTL characters covered by base fonts (e.g. Arabic Mathematical Alphabetic Symbols U+1EE00+, bidi AL)
  // are shaped natively RTL by resvg, so isolate them from neutral/LTR base punctuation and keep logical order.
  const bidiType = bidi.getBidiCharTypeName(character);
  return bidiType === "R" || bidiType === "AL" ? "rtl" : "base";
}

export interface ParagraphBidiContext {
  readonly chars: readonly string[];
  readonly rawBuckets: readonly RawBucket[];
  readonly bidiTypes: readonly string[];
  readonly levels: Uint8Array;
  readonly mirrored: Map<number, string>;
  readonly hasRtl: boolean;
}

/**
 * Resolves UAX #9 bidi embedding levels and character classes once for a full paragraph (LTR paragraph base,
 * matching SVG default `direction: ltr`) so wrapped lines can be reordered per UAX #9 L1–L2 without losing
 * paragraph context across soft line breaks.
 */
export function analyzeParagraphBidi(paragraph: string): ParagraphBidiContext {
  const chars = Array.from(paragraph);
  const len = chars.length;
  const rawBuckets: RawBucket[] = new Array(len);
  const bidiTypes: string[] = new Array(len);
  const proxyChars: string[] = new Array(len);

  for (let i = 0; i < len; i++) {
    const ch = chars[i]!;
    const bucket = rawFontBucket(ch);
    rawBuckets[i] = bucket;
    let bidiType = bidi.getBidiCharTypeName(ch);
    // bidi-js ships Unicode 13 tables, so newer emoji (>= U+1F300, e.g. 🩷 🫶 🥹 🫠) default to `L` instead of `ON`.
    if (bucket === "emoji" && ch.codePointAt(0)! >= 0x1f300 && bidiType === "L") {
      bidiType = "ON";
    }
    bidiTypes[i] = bidiType;
    // 1-to-1 BMP proxy so astral codepoints (emoji, math) get their true bidi class instead of UTF-16 surrogate `L`.
    proxyChars[i] = ch.length === 1 ? ch : (BIDI_BMP_PROXY[bidiType] ?? "\u2605");
  }

  const proxy = proxyChars.join("");
  const levels = len > 0 ? bidi.getEmbeddingLevels(proxy, "ltr").levels : new Uint8Array(0);
  let hasRtl = false;
  for (let i = 0; i < levels.length; i++) {
    if (levels[i]! > 0) {
      hasRtl = true;
      break;
    }
  }
  const mirrored = hasRtl ? bidi.getMirroredCharactersMap(proxy, levels) : new Map<number, string>();
  return { chars, rawBuckets, bidiTypes, levels, mirrored, hasRtl };
}

/**
 * Reorders and splits one wrapped line slice `[start, end)` of a pre-analyzed paragraph into positioned chunks in
 * UAX #9 visual order (applying Rule L1 trailing-whitespace reset and Rule L2 reversal on the line).
 *
 * - ASCII spaces, digits `0-9`, `#`, and `*` stay out of `"emoji"` chunks so `NotoEmoji.ttf`'s 1.27em spaces and
 *   digits are never used for ordinary text.
 * - Adjacent Hebrew/Arabic/strong-RTL words separated by space at the same odd level stay in one RTL chunk; spaces
 *   at the boundary of an odd-level RTL chunk stay `"base"` so resvg does not place them on the wrong side.
 * - Leading/trailing neutral or weak punctuation (e.g. Arabic comma `،`) at the edge of an odd-level RTL run is
 *   split into its own adjacent run (keeping its script font) so resvg's per-chunk LTR base cannot flip it.
 * - Non-RTL chunks at odd levels (punctuation/spaces/brackets/emoji) have their grapheme clusters reversed and
 *   mirrored (UAX #9 L4) because resvg shapes chunks without strong RTL characters left-to-right.
 * - Single-bucket LTR lines come back as one run, so Latin-only layouts are unchanged.
 */
export function splitFontRunsSlice(ctx: ParagraphBidiContext, start: number, end: number): string[] {
  const len = end - start;
  if (len <= 0) return [];
  const { chars, rawBuckets, bidiTypes, mirrored } = ctx;

  // Apply UAX #9 Rule L1 (with §5.2 retained BN and X9 formatting controls) on this line slice, resetting S/B and
  // any resettable runs preceding them or at end of line to paragraph embedding level 0 when the paragraph has RTL.
  let lineLevels: Uint8Array;
  let maxLevel = 0;
  if (ctx.hasRtl) {
    lineLevels = new Uint8Array(ctx.levels.subarray(start, end));
    let resetting = true;
    for (let k = len - 1; k >= 0; k--) {
      const t = bidiTypes[start + k]!;
      if (t === "S" || t === "B") {
        lineLevels[k] = 0;
        resetting = true;
      } else if (resetting && isL1Resettable(t)) {
        lineLevels[k] = 0;
      } else {
        resetting = false;
      }
    }
    for (let k = 0; k < len; k++) {
      if (lineLevels[k]! > maxLevel) maxLevel = lineLevels[k]!;
    }
  } else {
    lineLevels = ctx.levels.subarray(start, end);
  }

  // Resolve attaching marks / format controls (VS16, ZWNJ, combining marks) to their base character's bucket in O(N).
  const buckets: Array<RunBucket | "space"> = new Array(len);
  let nextConcreteIdx = 0;
  for (let i = 0; i < len; i++) {
    const rb = rawBuckets[start + i]!;
    if (rb !== "attach") {
      buckets[i] = rb;
      continue;
    }
    if (i > 0 && buckets[i - 1] !== "space") {
      buckets[i] = buckets[i - 1]!;
    } else {
      if (nextConcreteIdx <= i) {
        nextConcreteIdx = i + 1;
        while (
          nextConcreteIdx < len &&
          (rawBuckets[start + nextConcreteIdx] === "attach" || rawBuckets[start + nextConcreteIdx] === "space")
        ) {
          nextConcreteIdx++;
        }
      }
      buckets[i] = nextConcreteIdx < len ? (rawBuckets[start + nextConcreteIdx] as RunBucket) : "base";
    }
  }

  // Resolve spaces: never attach to "emoji"; at odd levels resolve each contiguous same-level whitespace span
  // once in O(span) and only attach to a native-RTL bucket when flanked on both sides by the same native-RTL bucket
  // at the same level; at even levels attach to preceding non-emoji bucket (or base).
  const finalBuckets: RunBucket[] = new Array(len);
  for (let i = 0; i < len; i++) {
    const b = buckets[i]!;
    if (b !== "space") {
      finalBuckets[i] = b;
      continue;
    }
    const lvl = lineLevels[i]!;
    if (lvl % 2 === 1) {
      const spanStart = i;
      let spanEnd = i + 1;
      while (spanEnd < len && buckets[spanEnd] === "space" && lineLevels[spanEnd] === lvl) {
        spanEnd++;
      }
      const prevB = spanStart > 0 && lineLevels[spanStart - 1] === lvl ? buckets[spanStart - 1] : undefined;
      const nextB = spanEnd < len && lineLevels[spanEnd] === lvl ? buckets[spanEnd] : undefined;
      const resolved: RunBucket = prevB && prevB === nextB && isNativeRtlBucket(prevB) ? prevB : "base";
      for (let k = spanStart; k < spanEnd; k++) {
        finalBuckets[k] = resolved;
      }
      i = spanEnd - 1;
    } else {
      const prevB = i > 0 && lineLevels[i - 1] === lvl ? finalBuckets[i - 1] : undefined;
      finalBuckets[i] = prevB && prevB !== "emoji" ? prevB : "base";
    }
  }

  // Group into maximal logical runs of equal (level, bucket).
  const runs: Array<{ start: number; end: number; level: number; bucket: RunBucket; nativeRtl: boolean }> = [];
  for (let i = 0; i < len;) {
    const lvl = lineLevels[i]!;
    const bucket = finalBuckets[i]!;
    let j = i + 1;
    while (j < len && lineLevels[j] === lvl && finalBuckets[j] === bucket) j++;
    const runStart = start + i;
    const runEnd = start + j;
    if (lvl % 2 === 1 && isNativeRtlBucket(bucket)) {
      // Split leading/trailing neutral or weak chars (e.g. Arabic comma `،`) off odd-level RTL runs so resvg's
      // per-chunk LTR base cannot place edge punctuation on the wrong side of the word.
      let coreStart = runStart;
      while (coreStart < runEnd && !isRtlCoreBidiType(bidiTypes[coreStart]!)) coreStart++;
      let coreEnd = runEnd;
      while (coreEnd > coreStart && !isRtlCoreBidiType(bidiTypes[coreEnd - 1]!)) coreEnd--;
      if (coreStart === runEnd) {
        runs.push({ start: runStart, end: runEnd, level: lvl, bucket, nativeRtl: false });
      } else {
        if (coreStart > runStart) {
          runs.push({ start: runStart, end: coreStart, level: lvl, bucket, nativeRtl: false });
        }
        runs.push({ start: coreStart, end: coreEnd, level: lvl, bucket, nativeRtl: true });
        if (coreEnd < runEnd) {
          runs.push({ start: coreEnd, end: runEnd, level: lvl, bucket, nativeRtl: false });
        }
      }
    } else {
      runs.push({ start: runStart, end: runEnd, level: lvl, bucket, nativeRtl: false });
    }
    i = j;
  }

  if (maxLevel === 0) {
    return runs.map(run => chars.slice(run.start, run.end).join(""));
  }

  // UAX #9 L2: reverse contiguous sequences of runs with level >= lvl, from maxLevel down to 1.
  for (let lvl = maxLevel; lvl >= 1; lvl--) {
    for (let i = 0; i < runs.length;) {
      if (runs[i]!.level < lvl) {
        i++;
        continue;
      }
      let j = i;
      while (j < runs.length && runs[j]!.level >= lvl) j++;
      for (let a = i, b = j - 1; a < b; a++, b--) {
        const tmp = runs[a]!;
        runs[a] = runs[b]!;
        runs[b] = tmp;
      }
      i = j;
    }
  }

  return runs.map(run => {
    if (run.level % 2 === 0 || run.nativeRtl) {
      return chars.slice(run.start, run.end).join("");
    }
    // Non-RTL chunk at an odd level: reverse grapheme clusters and apply UAX #9 L4 character mirroring so
    // resvg (which lays out non-RTL chunks LTR) draws the glyphs in exact RTL visual order.
    const clusters: string[] = [];
    for (let k = run.start; k < run.end; k++) {
      const raw = chars[k]!;
      const ch = mirrored.get(k) ?? raw;
      if (clusters.length > 0 && rawBuckets[k] === "attach") {
        clusters[clusters.length - 1] += ch;
      } else {
        clusters.push(ch);
      }
    }
    return clusters.reverse().join("");
  });
}

/**
 * Splits one standalone line of text into positioned runs in UAX #9 visual order (LTR paragraph base).
 */
export function splitFontRuns(text: string): string[] {
  const ctx = analyzeParagraphBidi(text);
  return splitFontRunsSlice(ctx, 0, ctx.chars.length);
}

function recordOnDemandFallback(point: number, loadedOnDemand: ReadonlySet<OnDemandScriptId> | undefined, fallbackScripts: Set<OnDemandScriptId> | undefined): void {
  if (!fallbackScripts) return;
  for (const id of ON_DEMAND_IDS) {
    if (!loadedOnDemand?.has(id) && inRanges(point, onDemandRanges[id])) {
      fallbackScripts.add(id);
      return;
    }
  }
}

export function supportsCodepoint(character: string, loadedOnDemand?: ReadonlySet<OnDemandScriptId>): boolean {
  const point = character.codePointAt(0)!;
  if (isPreservedFormat(point)) return true;
  if (inRanges(point, baseCoverage)) return true;
  for (const [, ranges] of bundledExtraRanges) {
    if (inRanges(point, ranges)) return true;
  }
  if (loadedOnDemand && loadedOnDemand.size > 0) {
    for (const id of loadedOnDemand) {
      if (inRanges(point, onDemandRanges[id])) return true;
    }
  }
  return false;
}

/**
 * Ensures resvg 2.6.2 never stalls mid-run font fallback or emits tofu boxes for emoji/combining sequences:
 * 1. Normalizes to NFC first so decomposed combining accents (e.g. e + U+0301) render as precomposed glyphs.
 * 2. Drops emoji skin-tone modifiers (U+1F3FB–U+1F3FF), keycap combining marks (U+20E3), and tag
 *    characters (U+E0020–U+E007F) that render as empty boxes in resvg/NotoEmoji.
 * 3. Replaces ZWJ (U+200D) inside emoji sequences with ZWNJ (U+200C) (preserving Indic/Arabic ZWJ shaping)
 *    and inserts ZWNJ between adjacent Regional Indicators (U+1F1E6–U+1F1FF) so ZWJ emoji sequences and
 *    flags draw their component glyphs instead of tofu boxes.
 * 4. Replaces uncovered grapheme clusters with their NFKC compatibility decomposition (keeping supported
 *    chars and substituting any remaining unsupported grapheme cluster with a single "?") while preserving
 *    safe whitespace/joiner/variation characters and any bundled or loaded on-demand script fonts.
 *    If `fallbackScripts` is supplied, records any on-demand script IDs whose characters fell back to "?".
 * 5. Breaks f+f / f+i / f+l ligatures with U+200C (ZWNJ) so Noto Sans/Serif ligature shaping
 *    cannot stall glyph fallback for trailing math/emoji runs.
 */
export function normalizeMissingGlyphs(
  text: string,
  loadedOnDemand?: ReadonlySet<OnDemandScriptId>,
  fallbackScripts?: Set<OnDemandScriptId>,
): string {
  const preprocessed = text
    .normalize("NFC")
    .replace(/[\u{1F3FB}-\u{1F3FF}\u20E3\u{E0020}-\u{E007F}]/gu, "")
    .replace(/(?<=[\p{Extended_Pictographic}\uFE0F])\u200d|\u200d(?=[\p{Extended_Pictographic}\uFE0F])/gu, "\u200c")
    .replace(/([\u{1F1E6}-\u{1F1FF}])(?=[\u{1F1E6}-\u{1F1FF}])/gu, "$1\u200c");

  let safe = "";
  for (const { segment } of graphemeSegmenter.segment(preprocessed)) {
    const codepoints = Array.from(segment);
    if (codepoints.every(cp => supportsCodepoint(cp, loadedOnDemand))) {
      safe += segment;
      continue;
    }
    const anySupported = codepoints.some(cp => supportsCodepoint(cp, loadedOnDemand));
    if (!anySupported) {
      for (const cp of codepoints) {
        recordOnDemandFallback(cp.codePointAt(0)!, loadedOnDemand, fallbackScripts);
      }
      const normalized = segment.normalize("NFKC");
      if (normalized !== segment) {
        const parts = Array.from(normalized);
        if (parts.some(part => supportsCodepoint(part, loadedOnDemand))) {
          safe += parts.map(part => {
            if (supportsCodepoint(part, loadedOnDemand)) return part;
            recordOnDemandFallback(part.codePointAt(0)!, loadedOnDemand, fallbackScripts);
            return "?";
          }).join("");
          continue;
        }
      }
      // One "?" per unsupported grapheme cluster (e.g. Devanagari "अर्जुन" -> "???").
      safe += "?";
      continue;
    }
    // Mixed cluster (e.g. supported base + unsupported combining mark): keep supported parts, substitute unsupported.
    for (const cp of codepoints) {
      if (supportsCodepoint(cp, loadedOnDemand)) {
        safe += cp;
        continue;
      }
      recordOnDemandFallback(cp.codePointAt(0)!, loadedOnDemand, fallbackScripts);
      const normalized = cp.normalize("NFKC");
      if (normalized !== cp) {
        safe += Array.from(normalized, part => supportsCodepoint(part, loadedOnDemand) ? part : "?").join("");
      } else {
        safe += "?";
      }
    }
  }
  return safe.replace(/f(?=[fil])/g, "f\u200c");
}

export function orderedOnDemandScripts(scripts: ReadonlySet<OnDemandScriptId>): OnDemandScriptId[] {
  return ON_DEMAND_IDS.filter(id => scripts.has(id));
}
