import { agentBindings } from "./helpers/agent-bindings.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

// Binary payload whose standard base64 contains '+', '/', and '='
const BINARY_AUDIO_BYTES = new Uint8Array([0xfb, 0xff, 0xfe, 0xfd, 0x3e, 0x3f, 0x00, 0x01, 0x80, 0xff]);
const BINARY_AUDIO_STD_B64 = Buffer.from(BINARY_AUDIO_BYTES).toString("base64");
const BINARY_AUDIO_URL_B64 = BINARY_AUDIO_STD_B64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
assert.ok(BINARY_AUDIO_STD_B64.includes("+") && BINARY_AUDIO_STD_B64.includes("/") && BINARY_AUDIO_STD_B64.endsWith("="));

// Valid 1x1 PNG whose standard base64 contains '+', '/', and '='
const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_1X1_BYTES = new Uint8Array(Buffer.from(PNG_1X1_B64, "base64"));

// A distinct, valid PNG whose standard base64 contains '+', '/', and '='.
const GENERATED_IMAGE_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg+M/4HwAEAwIAR69hogAAAABJRU5ErkJggg==";
const GENERATED_IMAGE_BYTES = new Uint8Array(Buffer.from(GENERATED_IMAGE_B64, "base64"));
assert.ok(GENERATED_IMAGE_B64.includes("+") && GENERATED_IMAGE_B64.includes("/") && GENERATED_IMAGE_B64.endsWith("="));

const EDITED_IMAGE_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg+M/0HwAEBQIB84VH8gAAAABJRU5ErkJggg==";
const EDITED_IMAGE_BYTES = new Uint8Array(Buffer.from(EDITED_IMAGE_B64, "base64"));
const SVG_FIXTURE = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';

interface CapturedFormFile {
  field: string;
  name: string;
  type: string;
  bytes: Uint8Array;
}

interface CapturedRequest {
  method: string;
  path: string;
  contentType: string;
  json?: Record<string, unknown>;
  formFields?: Record<string, string[]>;
  formFiles?: CapturedFormFile[];
}

test("POST /v2/transcriptions and POST /v2/images harden OpenAI media handling", async (t) => {
  const captured: CapturedRequest[] = [];
  let nextTranscriptionResponse:
    | { status: number; body: unknown }
    | undefined;
  let nextImageResponse:
    | { status: number; body?: unknown; rawBody?: string; destroyMidBody?: boolean }
    | undefined;

  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBuf = Buffer.concat(chunks);
    const path = req.url ?? "";
    const contentType = String(req.headers["content-type"] ?? "");

    if (path === "/generated-asset.png" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(Buffer.from(GENERATED_IMAGE_BYTES));
      return;
    }
    if (path === "/generated-asset.svg" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "image/svg+xml" });
      res.end(SVG_FIXTURE);
      return;
    }

    const entry: CapturedRequest = { method: req.method ?? "GET", path, contentType };
    if (contentType.includes("multipart/form-data")) {
      const formReq = new Request(`http://127.0.0.1${path}`, {
        method: req.method,
        headers: { "content-type": contentType },
        body: rawBuf,
      });
      const form = await formReq.formData();
      const formFields: Record<string, string[]> = {};
      const formFiles: CapturedFormFile[] = [];
      for (const [key, value] of form.entries()) {
        if (typeof value === "string") {
          (formFields[key] ??= []).push(value);
        } else {
          formFiles.push({
            field: key,
            name: value.name,
            type: value.type,
            bytes: new Uint8Array(await value.arrayBuffer()),
          });
        }
      }
      entry.formFields = formFields;
      entry.formFiles = formFiles;
    } else if (rawBuf.length > 0 && contentType.includes("application/json")) {
      entry.json = JSON.parse(rawBuf.toString("utf8")) as Record<string, unknown>;
    }
    captured.push(entry);

    if (path === "/v1/audio/transcriptions") {
      const planned = nextTranscriptionResponse ?? {
        status: 200,
        body: { text: "hello world", languages: [{ code: "en" }], usage: { type: "duration", seconds: 30 } },
      };
      nextTranscriptionResponse = undefined;
      res.writeHead(planned.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(planned.body));
      return;
    }

    if (path === "/v1/audio/speech") {
      res.writeHead(200, { "Content-Type": "audio/mpeg" });
      res.end(BINARY_AUDIO_BYTES);
      return;
    }

    if (path === "/v1/images/generations") {
      const planned = nextImageResponse ?? {
        status: 200,
        body: { data: [{ b64_json: GENERATED_IMAGE_B64 }] },
      };
      nextImageResponse = undefined;
      res.writeHead(planned.status, { "Content-Type": "application/json" });
      if (planned.destroyMidBody) {
        res.flushHeaders();
        res.write('{"data":[{"b64_json":"');
        setTimeout(() => res.destroy(), 15);
        return;
      }
      res.end(planned.rawBody ?? JSON.stringify(planned.body));
      return;
    }

    if (path === "/v1/images/edits") {
      const planned = nextImageResponse ?? {
        status: 200,
        body: { data: [{ b64_json: EDITED_IMAGE_B64 }] },
      };
      nextImageResponse = undefined;
      res.writeHead(planned.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(planned.body));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Unhandled mock path: ${path}` } }));
  });

  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const port = (upstream.address() as { port: number }).port;
  const mockOrigin = `http://127.0.0.1:${port}`;
  const mockOpenAiBase = `${mockOrigin}/v1`;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-media-test-"));
  const config = join(dir, "wrangler.json");
  const adminKey = "fixture-media-admin";
  writeFileSync(
    config,
    JSON.stringify({
      name: "media-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET: adminKey,
        VAULT_SECRET: "fixture-media-vault-secret-32b!!",
        CAMELFS_URL: "http://127.0.0.1:1",
      },
      r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "media-test-bucket" }],
      ...agentBindings(),
    }),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const harness = createTestHarness({ workers: [{ configPath: config }] });
  t.after(() => harness.close());
  await harness.listen();
  const worker = harness.getWorker<{ MEDIA_BUCKET: R2Bucket }>();
  const origin = "https://media.test";
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;

  // Tenant WITH OpenAI credentials pointing at mock server
  const withKey = await CamelRun.createTenant({
    baseUrl: origin,
    adminKey,
    name: "media-with-key",
    initialCreditsUsd: 10,
    fetch: fetcher,
  });
  const clientWithKey = new CamelRun({ baseUrl: origin, apiKey: withKey.apiKey, fetch: fetcher });
  await clientWithKey.providers.set("openai", { apiKey: "sk-test-openai", baseUrl: mockOpenAiBase });

  // Tenant WITHOUT OpenAI credentials (tests mock fallback)
  const noKey = await CamelRun.createTenant({
    baseUrl: origin,
    adminKey,
    name: "media-no-key",
    initialCreditsUsd: 10,
    fetch: fetcher,
  });

  await t.test("SDK examples use the server defaults and return file metadata, bytes and costs", async () => {
    const start = captured.length;
    nextTranscriptionResponse = {
      status: 200,
      body: { text: "bonjour", languages: [{ code: "fr" }, { code: "en" }], usage: { type: "duration", seconds: 3.5 } },
    };
    const transcript = await clientWithKey.media.transcribe({ file: BINARY_AUDIO_BYTES, filename: "clip.wav" });
    assert.equal(transcript.text, "bonjour");
    assert.equal(transcript.language, "fr");
    assert.equal(transcript.model, "gpt-transcribe");
    assert.equal(transcript.durationSeconds, 3.5);
    assert.equal(transcript.costUsd, 0.0002625);
    assert.deepEqual(captured[start]?.formFields, { model: ["gpt-transcribe"], response_format: ["json"] });
    assert.deepEqual(captured[start]?.formFiles?.[0]?.bytes, BINARY_AUDIO_BYTES);

    const speech = await clientWithKey.media.speech({ input: "Welcome." });
    assert.equal(speech.contentType, "audio/mpeg");
    assert.deepEqual(speech.audio, BINARY_AUDIO_BYTES);
    assert.match(speech.id!, /^tts_/);
    assert.equal(speech.costUsd, 0);
    assert.deepEqual(captured[start + 1]?.json, {
      model: "gpt-4o-mini-tts", voice: "alloy", input: "Welcome.", response_format: "mp3",
    });

    const image = await clientWithKey.media.generateImage({ prompt: "A camel" });
    assert.deepEqual(captured[start + 2]?.json, { prompt: "A camel", size: "1024x1024", model: "gpt-image-2.5-flare" });
    assert.equal(image.url, `/v2/images/${image.id}`);
    assert.equal(image.sizeBytes, GENERATED_IMAGE_BYTES.length);
    assert.deepEqual((await clientWithKey.media.getImage(image.id)).data, GENERATED_IMAGE_BYTES);
    await clientWithKey.media.generateImage({ prompt: "Add a hat", images: [{ mediaId: image.id }] });
    const edit = captured[start + 3]!;
    assert.equal(edit.path, "/v1/images/edits");
    assert.deepEqual(edit.formFields, { prompt: ["Add a hat"], size: ["1024x1024"], model: ["gpt-image-2.5-flare"] });
    assert.equal(edit.formFiles?.[0]?.field, "image");
    assert.deepEqual(edit.formFiles?.[0]?.bytes, GENERATED_IMAGE_BYTES);
  });

  await t.test("POST /v2/transcriptions decodes standard base64, uses GPT-Transcribe JSON, language hints and reported duration for billing", async () => {
    const start = captured.length;
    nextTranscriptionResponse = {
      status: 200,
      body: { text: "Roll for initiative", languages: [{ code: "en" }], usage: { type: "duration", seconds: 30 }, duration: 31 },
    };
    const res = await worker.fetch(`${origin}/v2/transcriptions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        audioBase64: BINARY_AUDIO_STD_B64,
        contentType: "audio/webm",
        prompt: "role, roll",
        language: "en",
      }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const data = (await res.json()) as {
      id: string;
      text: string;
      language: string | null;
      durationSeconds: number;
      model: string;
      costUsd: number;
    };
    assert.ok(data.id.startsWith("aud_"));
    assert.equal(data.text, "Roll for initiative");
    assert.equal(data.language, "en");
    assert.equal(data.durationSeconds, 30);
    assert.equal(data.model, "gpt-transcribe");
    assert.equal(data.costUsd, 0.00225);

    assert.equal(captured.length, start + 1);
    const req = captured[start]!;
    assert.equal(req.path, "/v1/audio/transcriptions");
    assert.deepEqual(req.formFields?.model, ["gpt-transcribe"]);
    assert.deepEqual(req.formFields?.response_format, ["json"]);
    assert.deepEqual(req.formFields?.prompt, ["role, roll"]);
    assert.deepEqual(req.formFields?.["languages[]"], ["en"]);
    assert.equal(req.formFields?.language, undefined);
    assert.equal(req.formFields?.["timestamp_granularities[]"], undefined);
    assert.equal(req.formFiles?.length, 1);
    assert.equal(req.formFiles![0]!.field, "file");
    assert.equal(req.formFiles![0]!.name, "audio.webm");
    assert.equal(req.formFiles![0]!.type, "audio/webm");
    assert.deepEqual(req.formFiles![0]!.bytes, BINARY_AUDIO_BYTES);
  });

  await t.test("POST /v2/transcriptions decodes base64url and handles short/missing duration costs", async () => {
    const start = captured.length;
    nextTranscriptionResponse = {
      status: 200,
      body: { text: "short clip", languages: [], usage: { type: "duration", seconds: 0.2 } },
    };
    const res1 = await worker.fetch(`${origin}/v2/transcriptions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        audioBase64: BINARY_AUDIO_URL_B64,
        filename: "clip.ogg",
        language: "fr",
      }),
    });
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as { language: string | null; durationSeconds: number; costUsd: number };
    assert.equal(body1.language, "fr");
    assert.equal(body1.durationSeconds, 0.2);
    assert.equal(body1.costUsd, Number(((0.2 / 60) * 0.0045).toFixed(8)), "per minute of audio, no minimum charge");
    assert.deepEqual(captured[start]!.formFiles![0]!.bytes, BINARY_AUDIO_BYTES);
    assert.equal(captured[start]!.formFiles![0]!.name, "clip.ogg");
    assert.equal(captured[start]!.formFiles![0]!.type, "audio/ogg");

    // No duration reported: on the tenant's own key nothing is billed and nothing is made up
    nextTranscriptionResponse = {
      status: 200,
      body: { text: "no duration", usage: { type: "tokens", input_tokens: 45, output_tokens: 2 } },
    };
    const res2 = await worker.fetch(`${origin}/v2/transcriptions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ audioBase64: BINARY_AUDIO_STD_B64 }),
    });
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as { language: string | null; durationSeconds: number; costUsd: number };
    assert.equal(body2.language, null);
    assert.equal(body2.durationSeconds, null);
    assert.equal(body2.costUsd, 0);
  });

  await t.test("POST /v2/transcriptions keeps explicit Whisper multipart, verbose duration, language and price", async () => {
    const start = captured.length;
    nextTranscriptionResponse = {
      status: 200,
      body: { text: "multipart speech", language: "spanish", duration: 12, usage: { type: "duration", seconds: 13 } },
    };
    const form = new FormData();
    form.append("file", new File([BINARY_AUDIO_BYTES], "voice.mp3", { type: "audio/mpeg" }));
    form.append("model", "OpenAI/Whisper-1");
    form.append("prompt", "hola");
    form.append("language", "es");
    const serializedForm = new Response(form);
    const multipartBody = await serializedForm.arrayBuffer();
    const multipartContentType = serializedForm.headers.get("content-type")!;

    const res = await worker.fetch(`${origin}/v2/transcriptions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": multipartContentType,
      },
      body: multipartBody,
    });
    assert.equal(res.status, 200, await res.clone().text());
    const data = (await res.json()) as { text: string; language: string | null; durationSeconds: number; costUsd: number };
    assert.equal(data.text, "multipart speech");
    assert.equal(data.language, "spanish");
    assert.equal(data.durationSeconds, 12);
    assert.ok(Math.abs(data.costUsd - 0.0012) < 1e-9);

    const req = captured[start]!;
    assert.equal(req.path, "/v1/audio/transcriptions");
    assert.deepEqual(req.formFields?.model, ["whisper-1"]);
    assert.deepEqual(req.formFields?.response_format, ["verbose_json"]);
    assert.equal(req.formFields?.["languages[]"], undefined);
    assert.deepEqual(req.formFields?.prompt, ["hola"]);
    assert.deepEqual(req.formFields?.language, ["es"]);
    assert.equal(req.formFiles![0]!.name, "voice.mp3");
    assert.equal(req.formFiles![0]!.type, "audio/mpeg");
    assert.deepEqual(req.formFiles![0]!.bytes, BINARY_AUDIO_BYTES);
  });

  await t.test("BYOK preserves custom names and supports explicit legacy GPT file models with JSON", async () => {
    for (const [model, format] of [["tenant/Custom-STT", "verbose_json"], ["gpt-4o-mini-transcribe", "json"]] as const) {
      const result = await clientWithKey.media.transcribe({ audioBase64: BINARY_AUDIO_STD_B64, model, language: "en" });
      assert.equal(result.model, model);
      assert.equal(result.costUsd, 0);
      assert.deepEqual(captured.at(-1)?.formFields, { model: [model], response_format: [format], language: ["en"] });
    }
    await clientWithKey.media.speech({ input: "Hi", model: "tenant/Voice", voice: "Accent", format: "wav" });
    assert.deepEqual(captured.at(-1)?.json, { model: "tenant/Voice", voice: "Accent", input: "Hi", response_format: "wav" });
  });

  await t.test("file endpoints reject incompatible Realtime models and voices before BYOK egress", async () => {
    const start = captured.length;
    for (const [path, body] of [
      ["speech", { input: "Hi", model: "openai/gpt-realtime-2.1-mini" }],
      ["speech", { input: "Hi", model: "tts-1-hd", voice: "marin" }],
      ["transcriptions", { audioBase64: BINARY_AUDIO_STD_B64, model: "gpt-live-transcribe" }],
    ] as const) {
      const res = await worker.fetch(`${origin}/v2/${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${withKey.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, "invalid_request");
    }
    assert.equal(captured.length, start);
  });

  await t.test("POST /v2/transcriptions propagates upstream non-2xx errors instead of returning fake text", async () => {
    nextTranscriptionResponse = {
      status: 429,
      body: { error: { message: "Rate limit exceeded on GPT-Transcribe" } },
    };
    const res = await worker.fetch(`${origin}/v2/transcriptions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ audioBase64: BINARY_AUDIO_STD_B64 }),
    });
    assert.equal(res.status, 429);
    const err = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(err.error.code, "transcription_failed");
    assert.match(err.error.message, /Rate limit exceeded on GPT-Transcribe/);
  });

  await t.test("POST /v2/transcriptions: mock/* models are canned; no key is missing_provider_key", async () => {
    const before = captured.length;
    const mockModelRes = await worker.fetch(`${origin}/v2/transcriptions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        audioBase64: BINARY_AUDIO_STD_B64,
        model: "mock/whisper",
        language: "en",
      }),
    });
    assert.equal(mockModelRes.status, 200);
    const mockModelBody = (await mockModelRes.json()) as { text: string; language: string | null; durationSeconds: number; costUsd: number };
    assert.match(mockModelBody.text, /Transcribed audio\.wav \(10 bytes\)/);
    assert.equal(mockModelBody.language, "en");
    assert.equal(mockModelBody.durationSeconds, 0);
    assert.equal(mockModelBody.costUsd, 0);

    const noKeyRes = await worker.fetch(`${origin}/v2/transcriptions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${noKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ audioBase64: BINARY_AUDIO_STD_B64, prompt: "hint text" }),
    });
    assert.equal(noKeyRes.status, 503);
    assert.equal(((await noKeyRes.json()) as { error: { code: string } }).error.code, "missing_provider_key");
    assert.equal(captured.length, before, "neither calls upstream");
  });

  await t.test("BYOK media requests refuse retired OpenAI models before sending any audio or prompts", async () => {
    const start = captured.length;
    for (const [path, body] of [
      ["speech", { input: "Hello", model: "gpt-4o-audio-preview" }],
      ["transcriptions", { audioBase64: BINARY_AUDIO_STD_B64, model: "gpt-audio-mini-2025-10-06" }],
      ["images", { prompt: "a camel", model: "sora-2-pro" }],
      ["images", { prompt: "a camel", model: "openai/gpt-5-nano" }],
    ] as const) {
      const res = await worker.fetch(`${origin}/v2/${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${withKey.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400, body.model);
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, "model_retired");
    }
    assert.equal(captured.length, start);
  });

  await t.test("retired OpenAI images never reach the tenant's key for generation or edits", async () => {
    const start = captured.length;
    for (const model of [
      "gpt-image-1", "gpt-image-1-mini", "gpt-image-1.5", "gpt-image-1.5-2025-12-16",
      "chatgpt-image-latest", "dall-e-2", "dall-e-3", "openai/GPT-IMAGE-1",
    ]) {
      for (const images of [undefined, [{ data: PNG_1X1_B64, mediaType: "image/png" }]]) {
        const res = await worker.fetch(`${origin}/v2/images`, {
          method: "POST",
          headers: { authorization: `Bearer ${withKey.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ prompt: "a camel", model, images }),
        });
        assert.equal(res.status, 400, model);
        const { error } = await res.json() as { error: { code: string; message: string } };
        assert.equal(error.code, "image_model_unsupported");
        assert.match(error.message, /retired.*gpt-image-2\.5-flare/i);
      }
    }
    assert.equal(captured.length, start);
  });

  await t.test("POST /v2/images omits response_format for GPT Image, includes it for other models, and decodes standard base64 cleanly", async () => {
    const start = captured.length;
    const res = await worker.fetch(`${origin}/v2/images`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        prompt: "a camel at sunrise",
        model: "gpt-image-2.6-flare",
        size: "1024x1024",
        quality: "medium",
        background: "transparent",
      }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const data = (await res.json()) as {
      id: string;
      url: string;
      contentType: string;
      sizeBytes: number;
      costUsd: number;
    };
    assert.ok(data.id.startsWith("img_"));
    assert.equal(data.url, `/v2/images/${data.id}`);
    assert.equal(data.contentType, "image/png");
    assert.equal(data.sizeBytes, GENERATED_IMAGE_BYTES.byteLength);
    // This model is served as named on the tenant's key. It has no platform price, so camelRun bills nothing.
    assert.equal(data.costUsd, 0);

    // Verify exact decoded bytes stored in R2 (generated images remain public & immutable)
    const getRes = await worker.fetch(`${origin}/v2/images/${data.id}`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(getRes.headers.get("content-security-policy"), "sandbox");
    assert.equal(getRes.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(new Uint8Array(await getRes.arrayBuffer()), GENERATED_IMAGE_BYTES);

    const gptReq = captured[start]!;
    assert.equal(gptReq.path, "/v1/images/generations");
    assert.equal(gptReq.json?.model, "gpt-image-2.6-flare");
    assert.equal(gptReq.json?.quality, "medium");
    assert.equal(gptReq.json?.background, "transparent");
    assert.equal("response_format" in (gptReq.json ?? {}), false, "gpt-image-* must omit response_format");

    // A tenant's custom image model still receives response_format.
    const customRes = await worker.fetch(`${origin}/v2/images`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "a camel in watercolor", model: "tenant-image-model" }),
    });
    assert.equal(customRes.status, 200);
    const customReq = captured[start + 1]!;
    assert.equal(customReq.path, "/v1/images/generations");
    assert.equal(customReq.json?.model, "tenant-image-model");
    assert.equal(customReq.json?.response_format, "b64_json");

    // URL fallback when upstream returns { data: [{ url }] }
    nextImageResponse = {
      status: 200,
      body: { data: [{ url: `${mockOrigin}/generated-asset.png` }] },
    };
    const urlRes = await worker.fetch(`${origin}/v2/images`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "downloaded from url" }),
    });
    assert.equal(urlRes.status, 200);
    const urlData = (await urlRes.json()) as { id: string; sizeBytes: number };
    assert.equal(urlData.sizeBytes, GENERATED_IMAGE_BYTES.byteLength);
    const fetchedImg = await worker.fetch(`${origin}/v2/images/${urlData.id}`, {
      headers: { authorization: `Bearer ${withKey.apiKey}` },
    });
    assert.equal(fetchedImg.headers.get("content-type"), "image/png");
    assert.deepEqual(new Uint8Array(await fetchedImg.arrayBuffer()), GENERATED_IMAGE_BYTES);
  });

  await t.test("Image generation rejects non-raster and truncated provider output before storing it", async () => {
    const { MEDIA_BUCKET } = await worker.getEnv();
    const before = await MEDIA_BUCKET.list({ prefix: "images/" });
    for (const output of [
      { url: `${mockOrigin}/generated-asset.svg` },
      { b64_json: Buffer.from(SVG_FIXTURE).toString("base64") },
      { b64_json: Buffer.from(GENERATED_IMAGE_BYTES.subarray(0, 32)).toString("base64") },
    ]) {
      nextImageResponse = { status: 200, body: { data: [output], output_format: "png" } };
      const res = await worker.fetch(`${origin}/v2/images`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${withKey.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ prompt: "test provider response" }),
      });
      assert.equal(res.status, 502, await res.clone().text());
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, "image_generation_failed");
    }
    const after = await MEDIA_BUCKET.list({ prefix: "images/" });
    assert.deepEqual(after.objects.map(({ key }) => key), before.objects.map(({ key }) => key));
  });

  await t.test("Generated JPEG, WebP, and GIF are served with the MIME type of their bytes", async () => {
    const fixtures = {
      "image/jpeg": "/9j/4AAQSkZJRgABAQAAAAAAAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAHCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ADoDFU3/2Q==",
      "image/webp": "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=",
      "image/gif": "R0lGODlhAQABAPAAAP8AAAAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==",
    };
    for (const [mimeType, base64] of Object.entries(fixtures)) {
      nextImageResponse = { status: 200, body: { data: [{ b64_json: base64 }], output_format: "png" } };
      const res = await worker.fetch(`${origin}/v2/images`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${withKey.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ prompt: "test raster format" }),
      });
      assert.equal(res.status, 200, await res.clone().text());
      const result = (await res.json()) as { contentType: string; url: string };
      assert.equal(result.contentType, mimeType);
      const fetched = await worker.fetch(`${origin}${result.url}`);
      assert.equal(fetched.headers.get("content-type"), mimeType);
      assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), Buffer.from(base64, "base64"));
    }
  });

  await t.test("Public image routes reject legacy non-raster metadata", async () => {
    const { MEDIA_BUCKET } = await worker.getEnv();
    await MEDIA_BUCKET.put("images/img_legacy", SVG_FIXTURE, {
      httpMetadata: { contentType: "image/svg+xml" },
    });
    for (const route of ["images", "media"]) {
      const res = await worker.fetch(`${origin}/v2/${route}/img_legacy`);
      assert.equal(res.status, 404, await res.clone().text());
      assert.match(res.headers.get("content-type") ?? "", /^application\/json\b/);
    }
  });

  await t.test("POST /v2/images supports image editing via /images/edits FormData (1 and multiple images)", async () => {
    const start = captured.length;

    // Single reference image -> field name `image`
    const singleRes = await worker.fetch(`${origin}/v2/images`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        prompt: "add sunglasses",
        model: "gpt-image-2.6-flare",
        size: "1024x1024",
        quality: "high",
        background: "opaque",
        images: [{ data: PNG_1X1_B64, mediaType: "image/png" }],
      }),
    });
    assert.equal(singleRes.status, 200, await singleRes.clone().text());
    const singleData = (await singleRes.json()) as { id: string; sizeBytes: number; costUsd: number };
    assert.equal(singleData.sizeBytes, EDITED_IMAGE_BYTES.byteLength);
    assert.equal(singleData.costUsd, 0);

    const singleReq = captured[start]!;
    assert.equal(singleReq.path, "/v1/images/edits");
    assert.deepEqual(singleReq.formFields?.model, ["gpt-image-2.6-flare"]);
    assert.deepEqual(singleReq.formFields?.prompt, ["add sunglasses"]);
    assert.deepEqual(singleReq.formFields?.size, ["1024x1024"]);
    assert.deepEqual(singleReq.formFields?.quality, ["high"]);
    assert.deepEqual(singleReq.formFields?.background, ["opaque"]);
    assert.equal(singleReq.formFields?.response_format, undefined);
    assert.equal(singleReq.formFiles?.length, 1);
    assert.equal(singleReq.formFiles![0]!.field, "image");
    assert.equal(singleReq.formFiles![0]!.type, "image/png");
    assert.deepEqual(singleReq.formFiles![0]!.bytes, PNG_1X1_BYTES);

    // Multiple reference images -> field name `image[]`
    const multiRes = await worker.fetch(`${origin}/v2/images`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        prompt: "blend both scenes",
        images: [
          { data: PNG_1X1_B64, mediaType: "image/png" },
          { data: GENERATED_IMAGE_B64, mediaType: "image/webp" },
        ],
      }),
    });
    assert.equal(multiRes.status, 200, await multiRes.clone().text());
    const multiReq = captured[start + 1]!;
    assert.equal(multiReq.path, "/v1/images/edits");
    assert.equal(multiReq.formFiles?.length, 2);
    assert.equal(multiReq.formFiles![0]!.field, "image[]");
    assert.equal(multiReq.formFiles![1]!.field, "image[]");
    assert.equal(multiReq.formFiles![1]!.type, "image/webp");
    assert.deepEqual(multiReq.formFiles![0]!.bytes, PNG_1X1_BYTES);
    assert.deepEqual(multiReq.formFiles![1]!.bytes, GENERATED_IMAGE_BYTES);
  });

  await t.test("POST /v2/images validates reference images and propagates upstream errors", async () => {
    const before = captured.length;
    const tooMany = await worker.fetch(`${origin}/v2/images`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        prompt: "too many refs",
        images: Array.from({ length: 5 }, () => ({ data: PNG_1X1_B64 })),
      }),
    });
    assert.equal(tooMany.status, 400);

    const badMediaType = await worker.fetch(`${origin}/v2/images`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        prompt: "bad media type",
        images: [{ data: PNG_1X1_B64, mediaType: "application/pdf" }],
      }),
    });
    assert.equal(badMediaType.status, 400);
    assert.equal(captured.length, before, "validation failures must not call upstream");

    nextImageResponse = {
      status: 400,
      body: { error: { message: "Your request was rejected by the safety system." } },
    };
    const errRes = await worker.fetch(`${origin}/v2/images`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "rejected prompt" }),
    });
    assert.equal(errRes.status, 400);
    const errBody = (await errRes.json()) as { error: { code: string; message: string } };
    assert.equal(errBody.error.code, "image_generation_failed");
    assert.match(errBody.error.message, /rejected by the safety system/);
  });

  await t.test("POST /v2/images: mock/* models are canned; no key is missing_provider_key, never a placeholder", async () => {
    const before = captured.length;
    const mockModelRes = await worker.fetch(`${origin}/v2/images`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "mock image", model: "mock/image" }),
    });
    assert.equal(mockModelRes.status, 200);
    const mockData = (await mockModelRes.json()) as { id: string; sizeBytes: number; costUsd: number };
    assert.equal(mockData.sizeBytes, 67);
    assert.equal(mockData.costUsd, 0);

    const noKeyRes = await worker.fetch(`${origin}/v2/images`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${noKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "no key fallback" }),
    });
    assert.equal(noKeyRes.status, 503);
    assert.equal(((await noKeyRes.json()) as { error: { code: string } }).error.code, "missing_provider_key");
    assert.equal(captured.length, before, "neither calls upstream");
  });

  await t.test("POST /v2/media and DELETE /v2/media/:id upload once, enforce tenant isolation, and delete cleanly", async () => {
    // 1. Raw image/png upload
    const rawRes = await worker.fetch(`${origin}/v2/media`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "image/png",
      },
      body: PNG_1X1_BYTES,
    });
    assert.equal(rawRes.status, 200, await rawRes.clone().text());
    const rawMedia = (await rawRes.json()) as {
      id: string;
      url: string;
      expiresAt: string;
      contentType: string;
      width: number;
      height: number;
      sizeBytes: number;
    };
    assert.match(rawMedia.id, /^img_/);
    const signedUrl = new URL(rawMedia.url, origin);
    assert.equal(signedUrl.pathname, `/v2/images/${rawMedia.id}`);
    assert.match(signedUrl.searchParams.get("exp") ?? "", /^\d+$/);
    assert.match(signedUrl.searchParams.get("sig") ?? "", /^[0-9a-f]{64}$/);
    assert.ok(Date.parse(rawMedia.expiresAt) > Date.now());
    assert.equal(rawMedia.contentType, "image/png");
    assert.equal(rawMedia.width, 1);
    assert.equal(rawMedia.height, 1);
    assert.equal(rawMedia.sizeBytes, PNG_1X1_BYTES.byteLength);

    // Unauthenticated GET without signed params returns 401
    const unauthImg = await worker.fetch(`${origin}/v2/images/${rawMedia.id}`);
    assert.equal(unauthImg.status, 401);
    const unauthMedia = await worker.fetch(`${origin}/v2/media/${rawMedia.id}`);
    assert.equal(unauthMedia.status, 401);

    // Tampered or expired signed URL returns 401
    const tamperedSig = await worker.fetch(`${origin}/v2/images/${rawMedia.id}?exp=${signedUrl.searchParams.get("exp")}&sig=${"0".repeat(64)}`);
    assert.equal(tamperedSig.status, 401);
    const expiredSig = await worker.fetch(`${origin}/v2/images/${rawMedia.id}?exp=1&sig=${signedUrl.searchParams.get("sig")}`);
    assert.equal(expiredSig.status, 401);

    // Unauthenticated GET with returned short-lived signed URL succeeds with private Cache-Control
    const signedFetch = await worker.fetch(`${origin}${rawMedia.url}`);
    assert.equal(signedFetch.status, 200);
    assert.match(signedFetch.headers.get("cache-control") ?? "", /^private, max-age=\d+$/);
    assert.equal(signedFetch.headers.get("vary"), "Authorization");
    assert.equal(signedFetch.headers.get("content-security-policy"), "sandbox");
    assert.equal(signedFetch.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(new Uint8Array(await signedFetch.arrayBuffer()), PNG_1X1_BYTES);

    // Authenticated owner GET on bare /v2/images/:id and /v2/media/:id succeeds with private Cache-Control
    const fetched = await worker.fetch(`${origin}/v2/images/${rawMedia.id}`, {
      headers: { authorization: `Bearer ${withKey.apiKey}` },
    });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers.get("cache-control"), "private, max-age=3600");
    assert.equal(fetched.headers.get("vary"), "Authorization");
    assert.deepEqual(new Uint8Array(await fetched.arrayBuffer()), PNG_1X1_BYTES);

    const fetchedMediaRoute = await worker.fetch(`${origin}/v2/media/${rawMedia.id}`, {
      headers: { authorization: `Bearer ${withKey.apiKey}` },
    });
    assert.equal(fetchedMediaRoute.status, 200);
    assert.equal(fetchedMediaRoute.headers.get("content-security-policy"), "sandbox");
    assert.equal(fetchedMediaRoute.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(new Uint8Array(await fetchedMediaRoute.arrayBuffer()), PNG_1X1_BYTES);

    // Cross-tenant authenticated GET returns 404 media_not_found on bare or tampered URLs,
    // while a valid signed URL still succeeds even when a client attaches a different tenant's Bearer token.
    const crossGet = await worker.fetch(`${origin}/v2/images/${rawMedia.id}`, {
      headers: { authorization: `Bearer ${noKey.apiKey}` },
    });
    assert.equal(crossGet.status, 404);
    assert.equal(((await crossGet.json()) as { error: { code: string } }).error.code, "media_not_found");

    const crossGetTamperedSigned = await worker.fetch(
      `${origin}/v2/images/${rawMedia.id}?exp=${signedUrl.searchParams.get("exp")}&sig=${"0".repeat(64)}`,
      { headers: { authorization: `Bearer ${noKey.apiKey}` } },
    );
    assert.equal(crossGetTamperedSigned.status, 404);
    assert.equal(
      ((await crossGetTamperedSigned.json()) as { error: { code: string } }).error.code,
      "media_not_found",
    );

    const crossGetSigned = await worker.fetch(`${origin}${rawMedia.url}`, {
      headers: { authorization: `Bearer ${noKey.apiKey}` },
    });
    assert.equal(crossGetSigned.status, 200);
    assert.deepEqual(new Uint8Array(await crossGetSigned.arrayBuffer()), PNG_1X1_BYTES);

    // R5/R6: Scoped tenant keys (`media:read`, `repo:read`, `agents`, `mcp`) can read bare upload URLs;
    // agent-scoped tokens and unrelated narrow scopes (`billing:read`) are rejected on bare URLs (403)
    // to prevent tenant-wide media enumeration, and succeed with a valid signed URL.
    const mintMediaKey = async (name: string, scopes: string[]) => {
      const r = await worker.fetch(`${origin}/v2/tokens`, {
        method: "POST",
        headers: { authorization: `Bearer ${withKey.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ name, scopes }),
      });
      assert.equal(r.status, 201, await r.clone().text());
      return ((await r.json()) as { token: string }).token;
    };
    const agentRes = await worker.fetch(`${origin}/v2/agents/media-reader`, {
      method: "PUT",
      headers: { authorization: `Bearer ${withKey.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/default" }),
    });
    assert.equal(agentRes.status, 201, await agentRes.clone().text());
    const { agentToken } = (await agentRes.json()) as { agentToken: string };
    const mediaReadKey = await mintMediaKey("media-read", ["media:read"]);
    const repoReadKey = await mintMediaKey("repo-read", ["repo:read"]);
    const agentsKey = await mintMediaKey("agents-media", ["agents"]);
    const mcpKey = await mintMediaKey("mcp-media", ["mcp"]);
    const billingOnlyKey = await mintMediaKey("billing-only-media", ["billing:read"]);

    for (const [label, tok] of [
      ["media:read", mediaReadKey],
      ["repo:read", repoReadKey],
      ["agents", agentsKey],
      ["mcp", mcpKey],
    ] as const) {
      const resImg = await worker.fetch(`${origin}/v2/images/${rawMedia.id}`, {
        headers: { authorization: `Bearer ${tok}` },
      });
      assert.equal(resImg.status, 200, `${label} should read /v2/images/:id`);
      const resMed = await worker.fetch(`${origin}/v2/media/${rawMedia.id}`, {
        headers: { authorization: `Bearer ${tok}` },
      });
      assert.equal(resMed.status, 200, `${label} should read /v2/media/:id`);
    }

    // Agent-scoped tokens and narrow unrelated scopes are rejected on bare URLs
    for (const [label, tok] of [
      ["agent token", agentToken],
      ["billing:read", billingOnlyKey],
    ] as const) {
      const bareImg = await worker.fetch(`${origin}/v2/images/${rawMedia.id}`, {
        headers: { authorization: `Bearer ${tok}` },
      });
      assert.equal(bareImg.status, 403, `${label} must be rejected on bare /v2/images/:id`);
      const bareMedia = await worker.fetch(`${origin}/v2/media/${rawMedia.id}`, {
        headers: { authorization: `Bearer ${tok}` },
      });
      assert.equal(bareMedia.status, 403, `${label} must be rejected on bare /v2/media/:id`);
    }

    // Valid signed URL succeeds with agent token, narrow owner Bearer token, or external Bearer header
    const agentSigned = await worker.fetch(`${origin}${rawMedia.url}`, {
      headers: { authorization: `Bearer ${agentToken}` },
    });
    assert.equal(agentSigned.status, 200);
    const billingSigned = await worker.fetch(`${origin}${rawMedia.url}`, {
      headers: { authorization: `Bearer ${billingOnlyKey}` },
    });
    assert.equal(billingSigned.status, 200);
    const externalBearerSigned = await worker.fetch(`${origin}${rawMedia.url}`, {
      headers: { authorization: "Bearer unrelated_client_token" },
    });
    assert.equal(externalBearerSigned.status, 200);

    // 2. JSON base64 upload
    const jsonRes = await worker.fetch(`${origin}/v2/media`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${withKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ data: PNG_1X1_B64, contentType: "image/png" }),
    });
    assert.equal(jsonRes.status, 200, await jsonRes.clone().text());
    const jsonMedia = (await jsonRes.json()) as { id: string; width: number; height: number };
    assert.match(jsonMedia.id, /^img_/);
    assert.equal(jsonMedia.width, 1);
    assert.equal(jsonMedia.height, 1);

    // 3. Invalid content-type / corrupted bytes rejected with 400
    const badCt = await worker.fetch(`${origin}/v2/media`, {
      method: "POST",
      headers: { authorization: `Bearer ${withKey.apiKey}`, "content-type": "text/plain" },
      body: "not an image",
    });
    assert.equal(badCt.status, 400);

    const badImg = await worker.fetch(`${origin}/v2/media`, {
      method: "POST",
      headers: { authorization: `Bearer ${withKey.apiKey}`, "content-type": "image/png" },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    assert.equal(badImg.status, 400);

    // 4. Cross-tenant DELETE returns 404 media_not_found
    const crossDel = await worker.fetch(`${origin}/v2/media/${rawMedia.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${noKey.apiKey}` },
    });
    assert.equal(crossDel.status, 404);
    const crossBody = (await crossDel.json()) as { error: { code: string } };
    assert.equal(crossBody.error.code, "media_not_found");

    // 5. Owner DELETE succeeds and removes object from R2
    const delRes = await worker.fetch(`${origin}/v2/media/${rawMedia.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${withKey.apiKey}` },
    });
    assert.equal(delRes.status, 200, await delRes.clone().text());
    assert.deepEqual(await delRes.json(), { ok: true, id: rawMedia.id, deleted: true });

    const delAgain = await worker.fetch(`${origin}/v2/media/${rawMedia.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${withKey.apiKey}` },
    });
    assert.equal(delAgain.status, 404);

    const getAfterDel = await worker.fetch(`${origin}${rawMedia.url}`, {
      headers: { authorization: `Bearer ${withKey.apiKey}` },
    });
    assert.equal(getAfterDel.status, 404);
  });

  await t.test("POST /v2/images returns 502 (not 500) when reading upstream.json() aborts or truncates", async () => {
    for (const plan of [
      { status: 200, destroyMidBody: true },
      { status: 200, rawBody: "not valid json" },
    ]) {
      nextImageResponse = plan;
      const res = await worker.fetch(`${origin}/v2/images`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${withKey.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ prompt: "aborted upstream json" }),
      });
      assert.equal(res.status, 502, await res.clone().text());
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, "image_generation_failed");
    }
  });

  await t.test("GET /v2/usage counts image:resvg failures with responses=1, vmMs, kind=image, and error code in model key", async () => {
    // SVG_RENDERER is not bound in this harness, so POST /v2/images/render returns 503 svg_renderer_unavailable
    // and records a failed usage row in TenantDO via waitUntil.
    const renderRes = await worker.fetch(`${origin}/v2/images/render`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${noKey.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ svg: '<svg width="10" height="10"/>' }),
    });
    assert.equal(renderRes.status, 503);

    // Poll briefly for waitUntil to finish recording in TenantDO.
    let row: { model: string; kind: string; responses: number; vmMs: number; cost: number } | undefined;
    for (let attempt = 0; attempt < 20; attempt++) {
      const usageRes = await worker.fetch(`${origin}/v2/usage?days=7&by=agent`, {
        headers: { authorization: `Bearer ${noKey.apiKey}` },
      });
      assert.equal(usageRes.status, 200);
      const usage = (await usageRes.json()) as {
        days: Array<{ model: string; kind: string; responses: number; vmMs: number; cost: number }>;
        agents: unknown[];
        unattributed: { responses: number; vmMs: number };
      };
      row = usage.days.find(d => d.model === "image:resvg:failed:svg_renderer_unavailable");
      if (row) {
        assert.deepEqual(usage.agents, []);
        assert.equal(usage.unattributed.responses, usage.days.reduce((n, day) => n + day.responses, 0));
        assert.equal(usage.unattributed.vmMs, usage.days.reduce((n, day) => n + day.vmMs, 0));
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(row, "expected image:resvg:failed:svg_renderer_unavailable row in GET /v2/usage");
    assert.equal(row.kind, "image");
    assert.equal(row.responses, 1);
    assert.equal(row.cost, 0);
    assert.equal(typeof row.vmMs, "number");
    assert.ok(row.vmMs >= 0);
  });
});
