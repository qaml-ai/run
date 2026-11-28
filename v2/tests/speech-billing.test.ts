import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const MP3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x21, 0xff, 0xfb, 0x90, 0x64]);

test("POST /v2/speech is billed per character on the platform key and surfaces upstream and settlement failures", { timeout: 60_000 }, async (t) => {
  let nextSpeech: { status: number; body: Buffer | string; contentType: string } | undefined;
  const requests: Array<Record<string, unknown>> = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (new URL(req.url ?? "/", "http://127.0.0.1").pathname !== "/v1/audio/speech") {
      res.writeHead(404);
      res.end();
      return;
    }
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
    const planned = nextSpeech ?? { status: 200, body: Buffer.from(MP3_BYTES), contentType: "audio/mpeg" };
    nextSpeech = undefined;
    res.writeHead(planned.status, { "Content-Type": planned.contentType });
    res.end(planned.body);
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
    compatibility_date: "2026-03-01",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: adminKey,
      VAULT_SECRET: "fixture-speech-vault-secret-32b!!",
      OPENAI_API_KEY: "sk-platform-openai-fixture",
      MEDIA_OPENAI_BASE_URL: `${mockOrigin}/v1`,
    },
    r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "speech-test-bucket" }],
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
      ],
    },
    migrations: [
      { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
      { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
    ],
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
    const res = await speech({ input, voice: "alloy" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("content-type"), "audio/mpeg");
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), MP3_BYTES);
    const mediaId = res.headers.get("x-media-id");
    assert.ok(mediaId?.startsWith("tts_"));
    const expectedCost = Number(((input.length * 15) / 1_000_000).toFixed(8));
    assert.equal(Number(res.headers.get("x-cost-usd")), expectedCost);
    assert.equal(requests.at(-1)?.model, "gpt-4o-mini-tts");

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

  await t.test("a mock model returns a silent clip and is not billed", async () => {
    const before = await billing();
    const res = await speech({ input: "mock", model: "mock/tts", format: "wav" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "audio/wav");
    assert.equal(res.headers.get("x-cost-usd"), "0");
    assert.ok((await res.arrayBuffer()).byteLength > 44);
    assert.deepEqual(await billing(), before);
  });
});
