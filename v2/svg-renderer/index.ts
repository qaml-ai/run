import { initWasm, Resvg } from "@resvg/resvg-wasm";
import wasm from "@resvg/resvg-wasm/index_bg.wasm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import { HttpBody, HttpEffect, HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import sans from "./fonts/NotoSans-Regular.ttf";
import bold from "./fonts/NotoSans-Bold.ttf";
import italic from "./fonts/NotoSans-Italic.ttf";
import boldItalic from "./fonts/NotoSans-BoldItalic.ttf";
import serif from "./fonts/NotoSerif-Regular.ttf";
import serifBold from "./fonts/NotoSerif-Bold.ttf";
import serifItalic from "./fonts/NotoSerif-Italic.ttf";
import mono from "./fonts/NotoSansMono-Regular.ttf";
import monoBold from "./fonts/NotoSansMono-Bold.ttf";
import math from "./fonts/NotoSansMath-Regular.ttf";
import symbols from "./fonts/NotoSansSymbols-Regular.ttf";
import symbols2 from "./fonts/NotoSansSymbols2-Regular.ttf";
import emoji from "./fonts/NotoEmoji.ttf";
import decorated from "./fonts/NotoDecorated-Subset.ttf";
import arabic from "./fonts/NotoSansArabic-Regular.ttf";
import hebrew from "./fonts/NotoSansHebrew-Regular.ttf";
import thai from "./fonts/NotoSansThai-Regular.ttf";
import {
  detectExtraScripts,
  type BundledExtraScriptId,
  type OnDemandScriptId,
} from "./fonts/coverage.ts";
import { OnDemandFontLoader, type OnDemandFontRequest, type OnDemandFontSpec } from "./on-demand-fonts.ts";
import { prepareSvg } from "./source.ts";
import { SVG_RENDER_LIMITS } from "./limits.ts";
import { escapeXml } from "./textbox.ts";

interface RendererEnv {
  FONT_BUCKET?: R2Bucket;
}

class RendererRequest extends Context.Service<RendererRequest, OnDemandFontRequest>()("svg-renderer/Request") {}

const renderPayload = Schema.Struct({ svg: Schema.String, files: Schema.optionalKey(Schema.Unknown) });
const errorBody = Schema.Struct({ error: Schema.String });
class SvgRenderError extends Schema.TaggedError<SvgRenderError>()("SvgRenderError", errorBody) {}
class SvgRequestTooLarge extends Schema.TaggedError<SvgRequestTooLarge>()("SvgRequestTooLarge", errorBody) {}

const SvgRendererApi = HttpApi.make("svg-renderer").add(HttpApiGroup.make("renderer").add(
  HttpApiEndpoint.post("render", "/render", {
    payload: renderPayload,
    success: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array({ contentType: "image/png" })),
    error: [
      errorBody.pipe(Schema.decodeTo(SvgRenderError, {
        decode: SchemaGetter.transform((body) => ({ _tag: "SvgRenderError" as const, ...body })),
        encode: SchemaGetter.transform(({ error }) => ({ error })),
      }), HttpApiSchema.status(400)),
      errorBody.pipe(Schema.decodeTo(SvgRequestTooLarge, {
        decode: SchemaGetter.transform((body) => ({ _tag: "SvgRequestTooLarge" as const, ...body })),
        encode: SchemaGetter.transform(({ error }) => ({ error })),
      }), HttpApiSchema.status(413)),
    ],
  }),
));

const NOTO_CJK_COMMIT = "f8d157532fbfaeda587e826d4cd5b21a49186f7c";
const ON_DEMAND_FONT_SPECS: Record<OnDemandScriptId, OnDemandFontSpec> = {
  "cjk-sc": {
    r2Key: "svg-fonts/NotoSansSC-Regular.otf",
    urls: [
      `https://cdn.jsdelivr.net/gh/notofonts/noto-cjk@${NOTO_CJK_COMMIT}/Sans/SubsetOTF/SC/NotoSansSC-Regular.otf`,
      `https://raw.githubusercontent.com/notofonts/noto-cjk/${NOTO_CJK_COMMIT}/Sans/SubsetOTF/SC/NotoSansSC-Regular.otf`,
    ],
  },
  "cjk-kr": {
    r2Key: "svg-fonts/NotoSansKR-Regular.otf",
    urls: [
      `https://cdn.jsdelivr.net/gh/notofonts/noto-cjk@${NOTO_CJK_COMMIT}/Sans/SubsetOTF/KR/NotoSansKR-Regular.otf`,
      `https://raw.githubusercontent.com/notofonts/noto-cjk/${NOTO_CJK_COMMIT}/Sans/SubsetOTF/KR/NotoSansKR-Regular.otf`,
    ],
  },
};

let initialization: Promise<void> | undefined;
const baseFontBuffers = [sans, bold, italic, boldItalic, serif, serifBold, serifItalic,
  mono, monoBold, math, symbols, symbols2, emoji].map(value => new Uint8Array(value));

const bundledExtraBuffers: Record<BundledExtraScriptId, Uint8Array<ArrayBuffer>> = {
  decorated: new Uint8Array(decorated),
  arabic: new Uint8Array(arabic),
  hebrew: new Uint8Array(hebrew),
  thai: new Uint8Array(thai),
};

// One loader per isolate: the font cache, the shared in-flight loads and the failure memo live for the isolate.
const onDemandFonts = new OnDemandFontLoader(ON_DEMAND_FONT_SPECS, { cache: () => caches.default });

const baseFontConfig = {
  loadSystemFonts: false,
  defaultFontFamily: "Noto Sans",
  sansSerifFamily: "Noto Sans",
  serifFamily: "Noto Serif",
  monospaceFamily: "Noto Sans Mono",
} as const;

const baseOptions = {
  font: { ...baseFontConfig, fontBuffers: baseFontBuffers },
};

function buildResvgOptions(extraBuffers: Uint8Array<ArrayBuffer>[]) {
  if (extraBuffers.length === 0) return baseOptions;
  return {
    font: { ...baseFontConfig, fontBuffers: [...baseFontBuffers, ...extraBuffers] },
  };
}

const renderSvg = Effect.fn("SvgRenderer.render")(function*(request: HttpServerRequest.HttpServerRequest) {
  if (Number(request.headers["content-length"]) > SVG_RENDER_LIMITS.bodyBytes) {
    return yield* new SvgRequestTooLarge({ error: "SVG request exceeds the byte budget" });
  }
  yield* Effect.promise(() => initialization ??= initWasm(wasm));

  const invalidInput = () => new SvgRenderError({ error: "Invalid SVG input" });
  const body = yield* request.json.pipe(Effect.mapError(invalidInput));
  if (body === null) return yield* invalidInput();
  const { svg, files } = yield* Schema.decodeUnknownEffect(renderPayload)(body).pipe(
    Effect.mapError(() => new SvgRenderError({ error: "Supply a non-empty SVG up to 1 MiB" })),
  );
  const fontRequest = yield* RendererRequest;
  const needed = detectExtraScripts(svg);
  const loadedOnDemandBuffers = new Map<OnDemandScriptId, Uint8Array<ArrayBuffer>>();
  const results = yield* Effect.forEach(needed.onDemand, id =>
    Effect.promise(() => onDemandFonts.acquire(id, fontRequest)).pipe(Effect.map(bytes => [id, bytes] as const)),
    { concurrency: "unbounded" },
  );
  for (const [id, bytes] of results) {
    if (bytes) loadedOnDemandBuffers.set(id, bytes);
  }
  const renderExtraBuffers = [...needed.bundled.map(id => bundledExtraBuffers[id]), ...loadedOnDemandBuffers.values()];

  let measurements = 0;
  const input = yield* Effect.try({
    try: () => prepareSvg(svg, files, (text, font, fontSize = 100) => {
      if (++measurements > SVG_RENDER_LIMITS.textMeasurements) throw new Error("SVG textbox layout exceeds the measurement budget");
      let measureOptions = baseOptions;
      if (renderExtraBuffers.length > 0) {
        const textNeeded = detectExtraScripts(text);
        if (textNeeded.bundled.length > 0 || textNeeded.onDemand.length > 0) {
          const textExtra: Uint8Array<ArrayBuffer>[] = textNeeded.bundled.map(id => bundledExtraBuffers[id]);
          for (const id of textNeeded.onDemand) {
            const buf = loadedOnDemandBuffers.get(id);
            if (buf) textExtra.push(buf);
          }
          measureOptions = buildResvgOptions(textExtra);
        }
      }
      const sample = new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">' +
        `<text${font} font-size="${fontSize}" xml:space="preserve">${escapeXml(text)}</text></svg>`, measureOptions);
      try {
        const box = sample.getBBox();
        if (!box) return;
        try {
          return { x: box.x, y: box.y, width: box.width, height: box.height };
        } finally {
          box.free();
        }
      } finally {
        sample.free();
      }
    }, new Set(loadedOnDemandBuffers.keys())),
    catch: error => new SvgRenderError({ error: error instanceof Error ? error.message : "Invalid SVG input" }),
  });

  const renderer = yield* Effect.try({
    try: () => new Resvg(input.svg, buildResvgOptions(renderExtraBuffers)),
    catch: () => new SvgRenderError({ error: "The SVG could not be parsed by the renderer" }),
  });
  try {
    const png = renderer.render();
    try {
      if (png.width !== input.width || png.height !== input.height) throw new Error("Unexpected SVG output dimensions");
      const headers: Record<string, string> = {
        "content-type": "image/png",
        "x-image-width": String(png.width),
        "x-image-height": String(png.height),
      };
      if (input.fallbackScripts.length > 0) {
        headers["x-fallback-scripts"] = input.fallbackScripts.join(",");
      }
      return HttpServerResponse.raw(new Uint8Array(png.asPng()), { headers });
    } finally {
      png.free();
    }
  } finally {
    renderer.free();
  }
});

const handlers = HttpApiBuilder.group(SvgRendererApi, "renderer", group =>
  group.handleRaw("render", ({ request }) => renderSvg(request)),
);
const routes = HttpApiBuilder.layer(SvgRendererApi).pipe(
  Layer.provide(handlers),
  Layer.provide(HttpServer.layerServices),
);
const { handler } = HttpRouter.toWebHandler(routes, {
  disableLogger: true,
  middleware: effect => effect.pipe(
    // This service has always accepted POST at any path.
    Effect.updateService(HttpServerRequest.HttpServerRequest, request => request.modify({ url: "/render" })),
    HttpEffect.withPreResponseHandler((_request, response) => {
      const body = response.body;
      // Keep the original Response.json headers, without a Worker-set content-length.
      return Effect.succeed(body._tag === "Uint8Array" && body.contentType === "application/json"
        ? HttpServerResponse.setBody(response, HttpBody.raw(body.text ?? body.body, { contentType: body.contentType }))
        : response);
    }),
  ),
});

export default {
  async fetch(request: Request, env?: RendererEnv, ctx?: ExecutionContext): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    return handler(request, Context.make(RendererRequest, {
      bucket: env?.FONT_BUCKET,
      waitUntil: ctx ? task => ctx.waitUntil(task) : undefined,
    }));
  },
};
