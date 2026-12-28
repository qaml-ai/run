import { agentBindings } from "./helpers/agent-bindings.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const MP3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x21, 0xff, 0xfb, 0x90, 0x64]);
const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const SAMPLE_AUDIO_B64 = Buffer.from(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])).toString("base64");

test("POST /v2/speech is billed per character on the platform key and surfaces upstream and settlement failures", { timeout: 60_000 }, async (t) => {
  let nextSpeech: { status: number; body: Buffer | string; contentType?: string } | undefined;
  const requests: Array<Record<string, unknown>> = [];
  let upstreamCalls = 0;
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/v1/audio/speech") {
      upstreamCalls++;
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      const planned = nextSpeech ?? { status: 200, body: Buffer.from(MP3_BYTES), contentType: "audio/mpeg" };
      nextSpeech = undefined;
      res.writeHead(planned.status, planned.contentType ? { "Content-Type": planned.contentType } : {});
      res.end(planned.body);
      return;
    }
    if (pathname === "/v1/audio/transcriptions") {
      upstreamCalls++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: "transcribed hello", languages: [{ code: "en" }], usage: { type: "duration", seconds: 30 } }));
      return;
    }
    if (pathname === "/v1/images/generations") {
      upstreamCalls++;
      res.writeHead(200, { "Content-Type": "application/json" });
      // Billed per token from the reported usage: 20 text tokens in, 1,000 image tokens out ($0.0301).
      res.end(JSON.stringify({ data: [{ b64_json: PNG_1X1_B64 }], usage: { input_tokens: 20, output_tokens: 1000, input_tokens_details: { text_tokens: 20, image_tokens: 0 } } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const mockOrigin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-speech-billing-"));
  const indexEntry = fileURLToPath(new URL("../worker/src/index.ts", import.meta.url));
  const wrapperPath = join(dir, "wrapper.ts");
  writeFileSync(wrapperPath, `
import app, { AgentDO, VoiceCallDO, TenantDO as BaseTenantDO } from ${JSON.stringify(indexEntry)};
export { AgentDO, VoiceCallDO };
export class TenantDO extends BaseTenantDO {
  private failures = 0;
  private attempts = 0;
  failNextSettlements(count: number): void { this.failures = count; }
  settlementAttempts(): number { return this.attempts; }
  override async settleUsage(input: Parameters<BaseTenantDO["settleUsage"]>[0]) {
    this.attempts++;
    if (this.failures > 0) { this.failures--; throw new Error("Synthetic TenantDO settlement failure"); }
    return super.settleUsage(input);
  }
}
export default {
  ...app,
  async fetch(request: Request, env: Record<string, any>, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/_test/fail-settlements") {
      const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(url.searchParams.get("tenant")));
      await stub.failNextSettlements(Number(url.searchParams.get("count")));
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/_test/attempts") {
      const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(url.searchParams.get("tenant")));
      return Response.json(await stub.settlementAttempts());
    }
    return app.fetch(request, env, ctx);
  },
};
`);
  const config = join(dir, "wrangler.json");
  const adminKey = "fixture-speech-admin";
  writeFileSync(config, JSON.stringify({
    name: "speech-billing-test",
    main: wrapperPath,
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: adminKey,
      VAULT_SECRET: "fixture-speech-vault-secret-32b!!",
      OPENAI_API_KEY: "sk-platform-openai-fixture",
      MEDIA_OPENAI_BASE_URL: `${mockOrigin}/v1`,
    },
    r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "speech-test-bucket" }],
    ...agentBindings(),
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const origin = "https://speech.test";

  const createTenantRes = await worker.fetch(`${origin}/v2/tenants`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Admin-Key": adminKey },
    body: JSON.stringify({ name: "speech-tenant", initialCreditsUsd: 10 }),
  });
  assert.equal(createTenantRes.status, 201);
  const { tenantId, apiKey } = (await createTenantRes.json()) as { tenantId: string; apiKey: string };
  const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  const speech = (body: Record<string, unknown>) =>
    worker.fetch(`${origin}/v2/speech`, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  const billing = async () => {
    const res = await worker.fetch(`${origin}/v2/billing`, { headers });
    assert.equal(res.status, 200);
    return (await res.json()) as {
      balanceUsd: number;
      usage: Array<{ model: string; runsCount: number; inputTokens: number; costUsd: number }>;
      recent: Array<{ refId: string; amountUsd: number; note: string | null }>;
    };
  };
  const attempts = async () => (await (await worker.fetch(`${origin}/_test/attempts?tenant=${tenantId}`)).json()) as number;

  await t.test("a successful synthesis is charged once, per input character", async () => {
    const input = "Welcome to camelRun, the settled edition.";
    const res = await speech({ input });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("content-type"), "audio/mpeg");
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), MP3_BYTES);
    const mediaId = res.headers.get("x-media-id");
    assert.ok(mediaId?.startsWith("tts_"));
    const expectedCost = Number(((input.length * 15) / 1_000_000).toFixed(8));
    assert.equal(Number(res.headers.get("x-cost-usd")), expectedCost);
    assert.deepEqual(requests.at(-1), { model: "gpt-4o-mini-tts", voice: "alloy", input, response_format: "mp3" });

    const state = await billing();
    assert.equal(Number((10 - state.balanceUsd).toFixed(8)), expectedCost);
    const rows = state.recent.filter((row) => row.refId === `tts:${mediaId}`);
    assert.equal(rows.length, 1);
    assert.equal(Number((-rows[0]!.amountUsd).toFixed(8)), expectedCost);
    assert.equal(rows[0]!.note, "POST /v2/speech");
    const usage = state.usage.find((row) => row.model === "gpt-4o-mini-tts");
    assert.ok(usage);
    assert.equal(usage.inputTokens, input.length);
  });

  await t.test("a prefixed speech model preserves its pricing, voice and WAV format", async () => {
    const before = await billing();
    const input = "The chosen voice.";
    nextSpeech = { status: 200, body: Buffer.from("RIFF"), contentType: "audio/wav" };
    const res = await speech({ input, voice: "nova", model: "OpenAI/TTS-1-HD", format: "wav" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("content-type"), "audio/wav");
    assert.equal(await res.text(), "RIFF");
    assert.deepEqual(requests.at(-1), { model: "tts-1-hd", voice: "nova", input, response_format: "wav" });
    const after = await billing();
    assert.equal(Number((before.balanceUsd - after.balanceUsd).toFixed(8)), input.length * 30 / 1e6);
    assert.equal(after.usage.find((row) => row.model === "tts-1-hd")?.inputTokens, input.length);
  });

  await t.test("PCM stays raw, and empty audio or a JSON success is never stored or billed as speech", async () => {
    const pcm = Buffer.from([0, 100, 1, 0]);
    nextSpeech = { status: 200, body: pcm };
    const res = await speech({ input: "Hi", format: "pcm", voice: "coral" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "audio/pcm");
    assert.equal(requests.at(-1)?.response_format, "pcm");
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), pcm);
    const before = await billing();
    for (const planned of [{ body: "", contentType: "audio/mpeg" }, { body: "{}", contentType: "application/json" }]) {
      nextSpeech = { status: 200, ...planned };
      const failed = await speech({ input: "Hi" });
      assert.equal(failed.status, 502);
      assert.equal(((await failed.json()) as { error: { code: string } }).error.code, "speech_failed");
    }
    assert.deepEqual(await billing(), before);
  });

  await t.test("an upstream failure is a 502, never silence, and is not billed", async () => {
    const before = await billing();
    nextSpeech = { status: 500, body: JSON.stringify({ error: { message: "synthetic tts outage" } }), contentType: "application/json" };
    const res = await speech({ input: "this will fail" });
    assert.equal(res.status, 502);
    const body = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, "speech_failed");
    assert.match(body.error.message, /synthetic tts outage/);
    assert.deepEqual(await billing(), before);
  });

  await t.test("one TenantDO failure is retried inline and still bills exactly once", async () => {
    const before = await billing();
    const attemptsBefore = await attempts();
    assert.equal((await worker.fetch(`${origin}/_test/fail-settlements?tenant=${tenantId}&count=1`, { method: "POST" })).status, 204);
    const input = "retry me";
    const res = await speech({ input });
    assert.equal(res.status, 200, await res.clone().text());
    const mediaId = res.headers.get("x-media-id");
    assert.equal((await attempts()) - attemptsBefore, 2);
    const after = await billing();
    assert.equal(after.recent.filter((row) => row.refId === `tts:${mediaId}`).length, 1);
    assert.equal(Number((before.balanceUsd - after.balanceUsd).toFixed(8)), Math.max(0.0001, (input.length * 15) / 1_000_000));
  });

  await t.test("when TenantDO never acknowledges, the request fails with settlement_failed instead of giving the audio away", async () => {
    const before = await billing();
    assert.equal((await worker.fetch(`${origin}/_test/fail-settlements?tenant=${tenantId}&count=10`, { method: "POST" })).status, 204);
    const res = await speech({ input: "never settled" });
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "settlement_failed");
    assert.equal((await worker.fetch(`${origin}/_test/fail-settlements?tenant=${tenantId}&count=0`, { method: "POST" })).status, 204);
    assert.deepEqual(await billing(), before);
  });

  await t.test("two TenantDO failures use all three inline attempts and still bill exactly once", async () => {
    const before = await billing();
    const attemptsBefore = await attempts();
    assert.equal((await worker.fetch(`${origin}/_test/fail-settlements?tenant=${tenantId}&count=2`, { method: "POST" })).status, 204);
    const input = "settled on the third try";
    const res = await speech({ input });
    assert.equal(res.status, 200, await res.clone().text());
    const mediaId = res.headers.get("x-media-id");
    assert.equal((await attempts()) - attemptsBefore, 3);
    const after = await billing();
    assert.equal(after.recent.filter((row) => row.refId === `tts:${mediaId}`).length, 1);
    assert.equal(Number((before.balanceUsd - after.balanceUsd).toFixed(8)), Math.max(0.0001, (input.length * 15) / 1_000_000));
  });

  await t.test("a mock model returns a silent clip and is not billed", async () => {
    const before = await billing();
    const res = await speech({ input: "mock", model: "mock/tts", format: "wav" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "audio/wav");
    assert.equal(res.headers.get("x-cost-usd"), "0");
    assert.ok((await res.arrayBuffer()).byteLength > 44);
    assert.deepEqual(await billing(), before);
  });

  await t.test("platform-key media endpoints gate $0 balance with 402; BYOK bypasses gate and settles at $0 platform cost", async () => {
    const zeroTenantRes = await worker.fetch(`${origin}/v2/tenants`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Key": adminKey },
      body: JSON.stringify({ name: "zero-media-tenant", initialCreditsUsd: 0 }),
    });
    assert.equal(zeroTenantRes.status, 201);
    const zeroTenant = (await zeroTenantRes.json()) as { tenantId: string; apiKey: string };
    const zeroHeaders = { Authorization: `Bearer ${zeroTenant.apiKey}`, "Content-Type": "application/json" };

    // 1. $0 tenant on platform key is refused with 402 before any upstream media call
    const callsBeforeGate = upstreamCalls;
    for (const [path, payload] of [
      ["/v2/speech", { input: "blocked speech" }],
      ["/v2/transcriptions", { audioBase64: SAMPLE_AUDIO_B64, contentType: "audio/wav" }],
      ["/v2/images", { prompt: "blocked image" }],
    ] as const) {
      const res = await worker.fetch(`${origin}${path}`, {
        method: "POST",
        headers: zeroHeaders,
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 402, `expected 402 for ${path}, got ${res.status}`);
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, "insufficient_credits");
    }
    assert.equal(upstreamCalls, callsBeforeGate, "balance gate must block before any upstream media call");

    // 2. Configure BYOK OpenAI key on the same $0 tenant: all three media endpoints succeed and debit $0
    const setByok = await worker.fetch(`${origin}/v2/providers/openai`, {
      method: "PUT",
      headers: zeroHeaders,
      body: JSON.stringify({ apiKey: "sk-user-byok-media", baseUrl: `${mockOrigin}/v1` }),
    });
    assert.equal(setByok.status, 200);

    const byokSpeech = await worker.fetch(`${origin}/v2/speech`, {
      method: "POST",
      headers: zeroHeaders,
      body: JSON.stringify({ input: "byok speech" }),
    });
    assert.equal(byokSpeech.status, 200, await byokSpeech.clone().text());
    assert.equal(byokSpeech.headers.get("x-cost-usd"), "0");

    const byokTr = await worker.fetch(`${origin}/v2/transcriptions`, {
      method: "POST",
      headers: zeroHeaders,
      body: JSON.stringify({ audioBase64: SAMPLE_AUDIO_B64, contentType: "audio/wav" }),
    });
    assert.equal(byokTr.status, 200, await byokTr.clone().text());
    const byokTrBody = (await byokTr.json()) as { id: string; text: string; costUsd: number };
    assert.equal(byokTrBody.text, "transcribed hello");
    assert.equal(byokTrBody.costUsd, 0.00225);

    const byokImg = await worker.fetch(`${origin}/v2/images`, {
      method: "POST",
      headers: zeroHeaders,
      body: JSON.stringify({ prompt: "byok image" }),
    });
    assert.equal(byokImg.status, 200, await byokImg.clone().text());
    const byokImgBody = (await byokImg.json()) as { id: string; costUsd: number };
    assert.equal(byokImgBody.costUsd, 0.0301);

    const zeroBillingRes = await worker.fetch(`${origin}/v2/billing`, { headers: zeroHeaders });
    assert.equal(zeroBillingRes.status, 200);
    const zeroBilling = (await zeroBillingRes.json()) as {
      balanceUsd: number;
      recent: Array<{ refId: string; amountUsd: number }>;
    };
    assert.equal(zeroBilling.balanceUsd, 0, "BYOK media calls must not debit platform balance");
    for (const refId of [`tr:${byokTrBody.id}`, `img:${byokImgBody.id}`]) {
      const row = zeroBilling.recent.find((r) => r.refId === refId);
      assert.ok(row, `expected BYOK settlement ledger row for ${refId}`);
      assert.equal(row.amountUsd, 0, `expected $0 platform ledger charge for BYOK ${refId}`);
    }

    // 3. Funded tenant on platform key IS billed for transcription and image generation
    const beforeFunded = await billing();
    const platTr = await worker.fetch(`${origin}/v2/transcriptions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ audioBase64: SAMPLE_AUDIO_B64, contentType: "audio/wav" }),
    });
    assert.equal(platTr.status, 200, await platTr.clone().text());
    const transcript = await platTr.json() as { id: string; model: string; costUsd: number; durationSeconds: number };
    assert.equal(transcript.model, "gpt-transcribe");
    assert.equal(transcript.costUsd, 0.00225);
    assert.equal(transcript.durationSeconds, 30);
    const platImg = await worker.fetch(`${origin}/v2/images`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "platform image" }),
    });
    assert.equal(platImg.status, 200, await platImg.clone().text());
    const afterFunded = await billing();
    assert.equal(afterFunded.recent.filter((row) => row.refId === `tr:${transcript.id}`).length, 1);
    assert.equal(afterFunded.recent.find((row) => row.refId === `tr:${transcript.id}`)?.amountUsd, -0.00225);
    assert.equal(
      Number((beforeFunded.balanceUsd - afterFunded.balanceUsd).toFixed(8)),
      0.03235,
      "platform transcription ($0.00225) + image ($0.0301 from its tokens) must debit balanceUsd",
    );
  });
});
