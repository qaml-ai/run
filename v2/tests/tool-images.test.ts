import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import type { CamelFsClient } from "../worker/src/camelfs.ts";
import { createCamelRunRepoExtension } from "../worker/src/pi/extensions.ts";
import { awaitWithRenderDeadline, normalizeSvgRasterInput, recordSvgRenderUsage, renderSvg, resolveRenderFiles } from "../worker/src/svg-render.ts";
import { toolImageContent, toolImageKey, type ToolImageRef } from "../worker/src/tool-images.ts";
import { ApiError, type Env } from "../worker/src/types.ts";

test("toolImageContent detects image blocks and toolImageKey scopes R2 paths by tenant", () => {
  const ordinary = { content: [{ type: "text", text: "hello" }], info: 1 };
  assert.equal(toolImageContent(ordinary), undefined);

  const image = { type: "image", data: "abc", mimeType: "image/png" };
  const mixed = { content: [{ type: "text", text: "ok" }, image] };
  assert.deepEqual(toolImageContent(mixed), mixed.content);

  const ref: ToolImageRef = {
    digest: "deadbeef",
    contentType: "image/png",
    size: 42,
    width: 2,
    height: 1,
  };
  assert.equal(toolImageKey("t1", ref), "t1/tool-images/deadbeef");
});

test("normalizeSvgRasterInput and resolveRenderFiles auto-convert WebP and GIF inputs to PNG via IMAGES binding", async () => {
  const webpBuf = await sharp({ create: { width: 8, height: 6, channels: 3, background: "blue" } }).webp().toBuffer();
  const gifBuf = await sharp({ create: { width: 6, height: 4, channels: 3, background: "green" } }).gif().toBuffer();
  const convertedPng = await sharp({ create: { width: 8, height: 6, channels: 3, background: "blue" } }).png().toBuffer();

  let conversions = 0;
  const mockImages = {
    input: () => ({
      output: async (opts: { format: string; anim?: boolean }) => {
        conversions++;
        assert.equal(opts.format, "image/png");
        assert.equal(opts.anim, false);
        return { response: () => new Response(new Uint8Array(convertedPng)) };
      },
    }),
  } as unknown as ImagesBinding;

  const normWebp = await normalizeSvgRasterInput({ IMAGES: mockImages }, webpBuf);
  assert.equal(normWebp.contentType, "image/png");
  assert.equal(normWebp.width, 8);
  assert.equal(normWebp.height, 6);

  const normGif = await normalizeSvgRasterInput({ IMAGES: mockImages }, gifBuf);
  assert.equal(normGif.contentType, "image/png");
  assert.equal(conversions, 2);

  // resolveRenderFiles converts both inline WebP and R2-stored GIF to PNG base64.
  const bucket = {
    get: async (key: string) => key === "images/img_gif1" ? {
      size: gifBuf.length,
      customMetadata: { tenantId: "t1" },
      arrayBuffer: async () => gifBuf.buffer.slice(gifBuf.byteOffset, gifBuf.byteOffset + gifBuf.byteLength),
    } : null,
  } as unknown as R2Bucket;
  const resolved = await resolveRenderFiles(
    { MEDIA_BUCKET: bucket, IMAGES: mockImages } as unknown as Env,
    "t1",
    {
      avatar: { data: webpBuf.toString("base64") },
      badge: "img_gif1",
    },
  );
  assert.equal(resolved?.avatar?.data, convertedPng.toString("base64"));
  assert.equal(resolved?.badge?.data, convertedPng.toString("base64"));
  assert.equal(conversions, 4);

  // Damaged WebP/GIF that causes IMAGES binding to throw returns 422 invalid_image (not 500).
  const throwingImages = {
    input: () => ({
      output: async () => {
        throw new Error("ERROR 9404: unable to decode image");
      },
    }),
  } as unknown as ImagesBinding;
  await assert.rejects(
    () => normalizeSvgRasterInput({ IMAGES: throwingImages }, webpBuf),
    (err: unknown) => err instanceof ApiError && err.status === 422 && err.code === "invalid_image",
  );
});

test("recordSvgRenderUsage logs image:resvg with responseCount=1, skipLedger=true, $0 cost, and error code in model key", async () => {
  const calls: Array<Record<string, unknown>> = [];
  await recordSvgRenderUsage(
    {
      async settleUsage(input) {
        calls.push(input);
      },
    },
    42.7,
    "POST /v2/images/render",
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.model, "image:resvg");
  assert.equal(calls[0]!.costUsd, 0);
  assert.equal(calls[0]!.responseCount, 1);
  assert.equal(calls[0]!.vmMs, 43);
  assert.equal(calls[0]!.skipLedger, true);
  assert.equal(calls[0]!.note, "POST /v2/images/render");

  // A failed render counts 1 on `image:resvg:failed:<code>` and emits a structured svg_render_failed warning.
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message: string) => { warnings.push(message); };
  try {
    await recordSvgRenderUsage(
      { async settleUsage(input) { calls.push(input); } },
      12,
      "tool:render_image",
      { ok: false, code: "invalid_svg" },
    );
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.model, "image:resvg:failed:invalid_svg");
  assert.equal(calls[1]!.responseCount, 1);
  assert.equal(calls[1]!.note, "tool:render_image failed: invalid_svg");
  assert.equal(calls[1]!.costUsd, 0);
  assert.equal(calls[1]!.skipLedger, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /"event":"svg_render_failed"/);
  assert.match(warnings[0]!, /"code":"invalid_svg"/);

  // A TenantDO failure is logged as usage_metering_failed, never thrown ($0 metering never fails a render).
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (message: string) => { logged.push(message); };
  try {
    await recordSvgRenderUsage({ async settleUsage() { throw new Error("tenant unavailable"); } }, 5);
  } finally {
    console.error = originalError;
  }
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /usage_metering_failed/);
  assert.match(logged[0]!, /tenant unavailable/);
});

test("renderSvg maps 413 to render_too_large, propagates fallbackScripts, aborts on timeout, and shares deadline with file resolution", async () => {
  const pngBuf = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
  const webpBuf = await sharp({ create: { width: 4, height: 4, channels: 3, background: "blue" } }).webp().toBuffer();

  // 1. Renderer HTTP 413 maps to 413 render_too_large (not invalid_svg).
  const renderer413 = {
    fetch: async () => Response.json({ error: "SVG request exceeds the byte budget" }, { status: 413 }),
  } as unknown as Fetcher;
  await assert.rejects(
    () => renderSvg({ SVG_RENDERER: renderer413 } as unknown as Env, '<svg width="2" height="2"/>'),
    (err: unknown) => err instanceof ApiError && err.status === 413 && err.code === "render_too_large",
  );

  // 2. X-Fallback-Scripts header from renderer propagates as fallbackScripts (and is omitted when absent).
  const rendererWithFallback = {
    fetch: async () => new Response(new Uint8Array(pngBuf), {
      headers: {
        "content-type": "image/png",
        "x-image-width": "2",
        "x-image-height": "2",
        "x-fallback-scripts": "cjk-sc,cjk-kr",
      },
    }),
  } as unknown as Fetcher;
  const withFallback = await renderSvg({ SVG_RENDERER: rendererWithFallback } as unknown as Env, '<svg width="2" height="2"/>');
  assert.deepEqual(withFallback.fallbackScripts, ["cjk-sc", "cjk-kr"]);

  const rendererNoFallback = {
    fetch: async () => new Response(new Uint8Array(pngBuf), {
      headers: { "content-type": "image/png", "x-image-width": "2", "x-image-height": "2" },
    }),
  } as unknown as Fetcher;
  const withoutFallback = await renderSvg({ SVG_RENDERER: rendererNoFallback } as unknown as Env, '<svg width="2" height="2"/>');
  assert.equal("fallbackScripts" in withoutFallback, false);

  // 3. Timeout passes and aborts AbortSignal on renderer.fetch so the renderer does not keep working after 504.
  let seenSignal: AbortSignal | undefined;
  const hangingRenderer = {
    fetch: (_input: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      });
    },
  } as unknown as Fetcher;
  await assert.rejects(
    () => renderSvg(
      { SVG_RENDERER: hangingRenderer } as unknown as Env,
      '<svg width="2" height="2"/>',
      undefined,
      { deadlineAt: Date.now() + 40, timeoutMs: 40 },
    ),
    (err: unknown) => err instanceof ApiError && err.status === 504 && err.code === "svg_render_timeout",
  );
  assert.ok(seenSignal, "renderer.fetch must receive an AbortSignal");
  assert.equal(seenSignal.aborted, true, "AbortSignal must be aborted when the render deadline expires");

  // 4. Shared end-to-end deadline bounds hanging R2 reads and WebP conversions in resolveRenderFiles.
  const hangingBucket = {
    get: () => new Promise<R2ObjectBody | null>(() => {}),
  } as unknown as R2Bucket;
  await assert.rejects(
    () => resolveRenderFiles(
      { MEDIA_BUCKET: hangingBucket } as unknown as Env,
      "t1",
      { photo: "img_slow123" },
      { deadlineAt: Date.now() + 40, timeoutMs: 40 },
    ),
    (err: unknown) => err instanceof ApiError && err.status === 504 && err.code === "svg_render_timeout",
  );

  const hangingImages = {
    input: () => ({ output: () => new Promise(() => {}) }),
  } as unknown as ImagesBinding;
  await assert.rejects(
    () => resolveRenderFiles(
      { IMAGES: hangingImages } as unknown as Env,
      "t1",
      { photo: { data: webpBuf.toString("base64") } },
      { deadlineAt: Date.now() + 40, timeoutMs: 40 },
    ),
    (err: unknown) => err instanceof ApiError && err.status === 504 && err.code === "svg_render_timeout",
  );
});

test("render_image enforces the end-to-end render deadline on hanging cfs.read() repo reads", async () => {
  const usageCalls: Array<Record<string, unknown>> = [];
  let rendererCalled = false;
  let writeCalled = false;
  let rejectLateRead!: (error: Error) => void;
  let readCalls = 0;

  const mockCfs = {
    read: () => {
      readCalls++;
      if (readCalls === 1) {
        return new Promise<never>(() => {});
      }
      return new Promise<never>((_resolve, reject) => {
        rejectLateRead = reject;
      });
    },
    write: async () => {
      writeCalled = true;
      throw new Error("cfs.write must not be called after a read timeout");
    },
  } as unknown as CamelFsClient;

  const mockEnv = {
    SVG_RENDERER: {
      fetch: async () => {
        rendererCalled = true;
        throw new Error("SVG_RENDERER must not be called after a read timeout");
      },
    },
    TENANT_DO: {
      idFromName: (name: string) => name,
      get: () => ({
        async settleUsage(input: Record<string, unknown>) {
          usageCalls.push(input);
        },
      }),
    },
  } as unknown as Env;

  const ext = createCamelRunRepoExtension({
    env: mockEnv,
    tenantId: "t1",
    agentId: "a1",
    ensureRepo: async () => ({ repoId: "r1", lineage: "lin_1", branch: "main" }),
    client: mockCfs,
    renderTimeoutMs: 40,
  });
  const renderImageTool = ext.tools?.find(t => t.name === "render_image");
  assert.ok(renderImageTool, "render_image tool must be registered");

  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const startedAt = Date.now();
    await assert.rejects(
      () => renderImageTool.execute(
        {
          svg: '<svg width="2" height="2"><image href="photo"/></svg>',
          path: "out.png",
          files: { photo: "assets/photo.png" },
        },
        {} as never,
        {} as never,
      ),
      (err: unknown) => err instanceof ApiError && err.status === 504 && err.code === "svg_render_timeout",
    );
    assert.ok(Date.now() - startedAt < 500, "render_image must fail promptly at the deadline");
    assert.equal(rendererCalled, false);
    assert.equal(writeCalled, false);

    // Late rejection from an abandoned cfs.read() after timeout must not cause an unhandled rejection.
    await assert.rejects(
      () => renderImageTool.execute(
        {
          svg: '<svg width="2" height="2"><image href="photo"/></svg>',
          path: "out.png",
          files: { photo: "assets/photo.png" },
        },
        {} as never,
        {} as never,
      ),
      (err: unknown) => err instanceof ApiError && err.status === 504 && err.code === "svg_render_timeout",
    );
    rejectLateRead(new Error("late cfs error after timeout"));
    await new Promise(resolve => setTimeout(resolve, 10));

    // Already-expired deadline must still attach a rejection handler to the passed promise before throwing.
    await assert.rejects(
      () => awaitWithRenderDeadline(Promise.reject(new Error("already failed")), { deadlineAt: Date.now() - 10, timeoutMs: 40 }),
      (err: unknown) => err instanceof ApiError && err.status === 504 && err.code === "svg_render_timeout",
    );
    await new Promise(resolve => setTimeout(resolve, 10));
  } finally {
    console.warn = originalWarn;
  }

  assert.ok(
    usageCalls.some(call => call.model === "image:resvg:failed:svg_render_timeout"),
    `expected svg_render_timeout usage to be recorded, got ${JSON.stringify(usageCalls)}`,
  );
});
