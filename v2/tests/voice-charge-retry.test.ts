import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

function wsEncodeText(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  assert.ok(payload.length < 65536);
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x81;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
}

interface Inspect {
  alarm: number | null;
  chargeKeys: string[];
  responseKeys: string[];
  costUsd: number;
  state: string;
}

async function eventually<T>(read: () => Promise<T>, check: (value: T) => boolean, what: string, ms = 8_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: T;
  do {
    last = await read();
    if (check(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.fail(`${what}: ${JSON.stringify(last)}`);
}

test("VoiceCallDO keeps the charge key until TenantDO acknowledges, and the alarm retries it exactly once", { timeout: 60_000 }, async (t) => {
  let sidebandSocket: Duplex | null = null;
  const mockUpstream = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/v1/realtime/calls") {
        res.writeHead(201, { "Content-Type": "application/sdp", Location: "https://api.openai.com/v1/realtime/calls/rtc_retry_1" });
        res.end("v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=answer\r\n");
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/realtime/calls/rtc_retry_1/hangup") {
        res.writeHead(200);
        res.end("");
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
  });
  mockUpstream.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
    const key = req.headers["sec-websocket-key"];
    assert.ok(typeof key === "string");
    const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on("data", () => {});
    sidebandSocket = socket;
  });
  await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
  t.after(() => { sidebandSocket?.destroy(); mockUpstream.close(); });
  const mockOrigin = `http://127.0.0.1:${(mockUpstream.address() as { port: number }).port}`;

  const dir = mkdtempSync(join(tmpdir(), "v2-voice-charge-retry-"));
  const indexEntry = fileURLToPath(new URL("../worker/src/index.ts", import.meta.url));
  const wrapperPath = join(dir, "wrapper.ts");
  writeFileSync(wrapperPath, `
import app, { AgentDO, TenantDO as BaseTenantDO, VoiceCallDO as BaseVoiceCallDO } from ${JSON.stringify(indexEntry)};
export { AgentDO };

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
  voiceLedger(): Array<{ refId: string; amountUsd: number }> {
    return this.ctx.storage.sql
      .exec<{ ref_id: string; amount_usd: number }>("SELECT ref_id, amount_usd FROM credit_ledger WHERE ref_id LIKE 'voice_%' ORDER BY rowid")
      .toArray().map((row) => ({ refId: row.ref_id, amountUsd: row.amount_usd }));
  }
}

export class VoiceCallDO extends BaseVoiceCallDO {
  async inspect() {
    const row = await this.ctx.storage.get<{ call: { costUsd: number; state: string } }>("call");
    return {
      alarm: await this.ctx.storage.getAlarm(),
      chargeKeys: [...(await this.ctx.storage.list({ prefix: "charge:" })).keys()],
      responseKeys: [...(await this.ctx.storage.list({ prefix: "response:" })).keys()],
      costUsd: row?.call.costUsd ?? 0,
      state: row?.call.state ?? "",
    };
  }
  async runAlarm(): Promise<void> { await this.alarm(); }
}

export default {
  ...app,
  async fetch(request: Request, env: Record<string, any>, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const tenant = url.searchParams.get("tenant");
    const callId = url.searchParams.get("callId");
    if (url.pathname === "/_test/fail-settlements") {
      const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(tenant));
      await stub.failNextSettlements(Number(url.searchParams.get("count")));
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/_test/tenant") {
      const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(tenant));
      return Response.json({ attempts: await stub.settlementAttempts(), ledger: await stub.voiceLedger() });
    }
    if (url.pathname === "/_test/inspect") {
      const stub = env.VOICE_CALL_DO.get(env.VOICE_CALL_DO.idFromName(callId));
      return Response.json(await stub.inspect());
    }
    if (url.pathname === "/_test/alarm") {
      const stub = env.VOICE_CALL_DO.get(env.VOICE_CALL_DO.idFromName(callId));
      await stub.runAlarm();
      return Response.json(await stub.inspect());
    }
    return app.fetch(request, env, ctx);
  },
};
`);
  const config = join(dir, "wrangler.json");
  const admin = "fixture-voice-retry-admin";
  writeFileSync(config, JSON.stringify({
    name: "v2-voice-charge-retry-test",
    main: wrapperPath,
    compatibility_date: "2026-03-01",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: admin,
      VAULT_SECRET: "fixture-voice-vault-32-bytes-minimum",
      DEFAULT_MODEL: "mock/default",
      OPENAI_API_KEY: "sk-test-openai-platform",
      VOICE_OPENAI_BASE_URL: `${mockOrigin}/v1`,
      VOICE_PUBLIC_URL: "https://voice-retry.test",
    },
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
  const origin = "https://voice-retry.test";
  const json = async <T>(path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<T> => {
    const res = await worker.fetch(`${origin}${path}`, { signal: AbortSignal.timeout(10_000), ...init });
    assert.ok(res.status < 300, `${path}: ${res.status} ${await res.clone().text()}`);
    return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
  };

  const created = await json<{ tenantId: string; apiKey: string }>("/v2/tenants", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Admin-Key": admin },
    body: JSON.stringify({ name: "voice-retry", initialCreditsUsd: 50 }),
  });
  const { tenantId, apiKey } = created;
  const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  const agent = await json<{ id: string }>("/v2/agents/retry-bot", { method: "PUT", headers, body: JSON.stringify({ model: "mock/default" }) });
  const billing = () => json<{ balanceUsd: number }>("/v2/billing", { headers });
  const tenantState = () => json<{ attempts: number; ledger: Array<{ refId: string; amountUsd: number }> }>(`/_test/tenant?tenant=${tenantId}`);

  // The first settlement RPC of this call fails; the charge key must survive and the alarm must land it later.
  await json(`/_test/fail-settlements?tenant=${tenantId}&count=1`, { method: "POST" });
  const call = await json<{ id: string; state: string }>("/v2/voice/calls", {
    method: "POST",
    headers,
    body: JSON.stringify({ agent: agent.id, provider: "openai", model: "gpt-realtime-2.1", voice: "alloy", subject: "discord:user_retry", sdp: "v=0\r\ns=offer\r\n" }),
  });
  assert.equal(call.state, "live");
  const socket = await eventually(async () => sidebandSocket, (s) => s !== null, "sideband connected");
  const inspect = () => json<Inspect>(`/_test/inspect?callId=${call.id}`);
  const attemptsBefore = (await tenantState()).attempts;

  socket!.write(wsEncodeText(JSON.stringify({ type: "response.created", response: { id: "resp_1" } })));
  socket!.write(wsEncodeText(JSON.stringify({
    type: "response.done",
    response: {
      id: "resp_1",
      status: "completed",
      usage: {
        input_token_details: { text_tokens: 100, audio_tokens: 200, cached_tokens_details: { text_tokens: 0, audio_tokens: 0 } },
        output_token_details: { text_tokens: 50, audio_tokens: 400 },
      },
    },
  })));

  // 1. The RPC failed: the charge key stays, the response is not marked settled, nothing was debited.
  const afterFailure = await eventually(
    async () => ({ ...(await inspect()), attempts: (await tenantState()).attempts }),
    (s) => s.attempts > attemptsBefore && s.chargeKeys.length === 1,
    "charge persisted and one failed RPC made",
  );
  assert.deepEqual(afterFailure.chargeKeys, ["charge:resp_1"]);
  assert.deepEqual(afterFailure.responseKeys, []);
  assert.equal(afterFailure.costUsd, 0, "the call's own cost counter only moves once the tenant was debited");
  assert.equal(afterFailure.attempts - attemptsBefore, 1);
  assert.ok(afterFailure.alarm !== null, "a retry alarm is armed");
  assert.deepEqual((await tenantState()).ledger, []);
  assert.equal((await billing()).balanceUsd, 50);

  // 2. The alarm retries the same charge; TenantDO now acknowledges it: key cleared, response marked, debited once.
  const afterRetry = await json<Inspect>(`/_test/alarm?callId=${call.id}`);
  assert.deepEqual(afterRetry.chargeKeys, []);
  assert.deepEqual(afterRetry.responseKeys, ["response:resp_1"]);
  assert.ok(afterRetry.costUsd > 0, "the call now carries the settled cost");
  const settled = await tenantState();
  assert.equal(settled.attempts - attemptsBefore, 2);
  assert.deepEqual(settled.ledger.map((row) => row.refId), [`voice_realtime:${call.id}:resp_1`]);
  assert.equal(Number((-settled.ledger[0]!.amountUsd).toFixed(6)), afterRetry.costUsd);
  assert.equal(Number((50 - (await billing()).balanceUsd).toFixed(6)), afterRetry.costUsd);

  // 3. A second response.done for the same response id is a no-op: one charge, one ledger row.
  socket!.write(wsEncodeText(JSON.stringify({
    type: "response.done",
    response: { id: "resp_1", status: "completed", usage: {
      input_token_details: { text_tokens: 100, audio_tokens: 200, cached_tokens_details: { text_tokens: 0, audio_tokens: 0 } },
      output_token_details: { text_tokens: 50, audio_tokens: 400 },
    } },
  })));
  await eventually(inspect, (s) => s.chargeKeys.length === 0, "duplicate response.done processed");
  const again = await json<Inspect>(`/_test/alarm?callId=${call.id}`);
  assert.equal(again.costUsd, afterRetry.costUsd);
  assert.equal((await tenantState()).ledger.length, 1, "no double charge");
  assert.equal(Number((50 - (await billing()).balanceUsd).toFixed(6)), afterRetry.costUsd);

  await json(`/v2/voice/calls/${call.id}/end`, { method: "POST", headers, body: JSON.stringify({ reason: "requested" }) });
});
