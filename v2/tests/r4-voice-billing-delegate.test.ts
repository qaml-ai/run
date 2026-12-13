import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { registerHooks } from "node:module";
import type { Duplex } from "node:stream";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import type { AgentConfig, Env } from "../worker/src/types.ts";
import { FakeToolRuntime } from "./helpers/fake-tool-api.ts";

const fakeApi = () => new FakeToolRuntime().api();

interface InspectState {
  alarm: number | null;
  state: string;
  reason: string | null;
  startedAt: number | null;
  endedAt: number | null;
  expiresAt: number;
  audioSeconds: number;
  costUsd: number;
  hangupAttempts: number;
  hasSideband: boolean;
  elevenDeadlineSettled: boolean;
  elevenSettledDuration: number | null;
}

test("VoiceCallDO R4 fixes: OpenAI watchdog alarm, hangup retries, and ElevenLabs deadline + reconciliation", { timeout: 60_000 }, async (t) => {
  let oaiSeq = 0;
  let elSeq = 0;
  const sockets: Duplex[] = [];
  const hangupCounts = new Map<string, number>();
  const hangupFailBudget = new Map<string, number>();
  const conversationResponses = new Map<string, { statusCode?: number; body?: Record<string, unknown> }>();
  const elevenWebhookSecret = "whsec_r4_eleven_secret";

  const mockUpstream = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/v1/realtime/calls") {
        const id = `rtc_r4_${++oaiSeq}`;
        res.writeHead(201, {
          "Content-Type": "application/sdp",
          Location: `https://api.openai.com/v1/realtime/calls/${id}`,
        });
        res.end("v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=answer\r\n");
        return;
      }
      const hangupMatch = /^\/v1\/realtime\/calls\/(rtc_r4_\d+)\/hangup$/.exec(url.pathname);
      if (req.method === "POST" && hangupMatch) {
        const callId = hangupMatch[1]!;
        hangupCounts.set(callId, (hangupCounts.get(callId) ?? 0) + 1);
        const remainingFails = hangupFailBudget.get(callId) ?? 0;
        if (remainingFails > 0) {
          hangupFailBudget.set(callId, remainingFails - 1);
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.end("upstream overloaded");
          return;
        }
        res.writeHead(200);
        res.end("");
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/workspace/webhooks") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ webhook_id: "wh_r4_1", webhook_secret: elevenWebhookSecret }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/convai/tools") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ id: "tool_r4" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/convai/agents/create") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ agent_id: "el_agt_r4" }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/convai/conversation/get-signed-url") {
        const convId = `conv_r4_${++elSeq}`;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            signed_url: `wss://api.elevenlabs.io/v1/convai/conversation?conversation_id=${convId}`,
            conversation_id: convId,
          }),
        );
        return;
      }
      const convMatch = /^\/v1\/convai\/conversations\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && convMatch) {
        const convId = decodeURIComponent(convMatch[1]!);
        const scripted = conversationResponses.get(convId);
        if (!scripted || (scripted.statusCode && scripted.statusCode >= 400)) {
          res.writeHead(scripted?.statusCode ?? 500);
          res.end("conversation unavailable");
          return;
        }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(scripted.body ?? {}));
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
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on("data", () => {});
    sockets.push(socket);
  });

  await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const s of sockets) s.destroy();
    mockUpstream.closeAllConnections();
    mockUpstream.close();
  });
  const mockOrigin = `http://127.0.0.1:${(mockUpstream.address() as { port: number }).port}`;

  const dir = mkdtempSync(join(tmpdir(), "v2-r4-voice-"));
  const indexEntry = fileURLToPath(new URL("../worker/src/index.ts", import.meta.url));
  const voiceDoEntry = fileURLToPath(new URL("../worker/src/voice-call-do.ts", import.meta.url));
  const wrapperPath = join(dir, "wrapper.ts");
  writeFileSync(
    wrapperPath,
    `
import app, { AgentDO, TenantDO as BaseTenantDO, VoiceCallDO as BaseVoiceCallDO } from ${JSON.stringify(indexEntry)};
import {
  OPENAI_WATCHDOG_MS,
  MAX_HANGUP_ATTEMPTS,
  ELEVENLABS_MAX_DURATION_MS,
  ELEVENLABS_POLL_RETRY_MS,
  ELEVENLABS_MAX_POLL_WINDOW_MS,
} from ${JSON.stringify(voiceDoEntry)};
export { AgentDO };

export class TenantDO extends BaseTenantDO {
  voiceLedger(): Array<{ refId: string; amountUsd: number }> {
    return this.ctx.storage.sql
      .exec<{ ref_id: string; amount_usd: number }>("SELECT ref_id, amount_usd FROM credit_ledger WHERE ref_id LIKE 'voice_%' ORDER BY rowid")
      .toArray()
      .map((row) => ({ refId: row.ref_id, amountUsd: row.amount_usd }));
  }
}

export class VoiceCallDO extends BaseVoiceCallDO {
  async inspect() {
    const row = await this.ctx.storage.get<any>("call");
    return {
      alarm: await this.ctx.storage.getAlarm(),
      state: row?.call?.state ?? "",
      reason: row?.call?.reason ?? null,
      startedAt: row?.call?.startedAt ?? null,
      endedAt: row?.call?.endedAt ?? null,
      expiresAt: row?.call?.expiresAt ?? 0,
      audioSeconds: row?.call?.audioSeconds ?? 0,
      costUsd: row?.call?.costUsd ?? 0,
      hangupAttempts: row?.hangupAttempts ?? 0,
      hasSideband: Boolean((this as any).sideband),
      elevenDeadlineSettled: Boolean(row?.elevenDeadlineSettled),
      elevenSettledDuration: row?.elevenSettledDuration ?? null,
    };
  }
  async simulateEviction() {
    // Drop in-memory sideband without emitting a WebSocket close event, matching a DO restart/eviction.
    (this as any).sideband = undefined;
  }
  async backdate(patch: {
    shiftMs?: number;
    startedAt?: number;
    endedAt?: number | null;
    expiresAt?: number;
    elevenPollAt?: number | null;
  }) {
    const row = await this.ctx.storage.get<any>("call");
    if (!row) return;
    if (patch.shiftMs) {
      if (row.call.startedAt != null) row.call.startedAt -= patch.shiftMs;
      if (row.call.endedAt != null) row.call.endedAt -= patch.shiftMs;
      if (row.createdAt != null) row.createdAt -= patch.shiftMs;
      row.call.expiresAt -= patch.shiftMs;
      if (row.endingStartedAt != null) row.endingStartedAt -= patch.shiftMs;
      if (row.elevenPollAt != null) row.elevenPollAt -= patch.shiftMs;
    }
    if (patch.startedAt !== undefined) row.call.startedAt = patch.startedAt;
    if (patch.endedAt !== undefined) row.call.endedAt = patch.endedAt;
    if (patch.expiresAt !== undefined) row.call.expiresAt = patch.expiresAt;
    if (patch.elevenPollAt === null) row.elevenPollAt = undefined;
    else if (patch.elevenPollAt !== undefined) row.elevenPollAt = patch.elevenPollAt;
    await this.ctx.storage.put("call", row);
  }
  async runAlarm() {
    await this.alarm();
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Record<string, any>, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const callId = url.searchParams.get("callId");
    const tenant = url.searchParams.get("tenant");
    if (url.pathname === "/_test/constants") {
      return Response.json({
        OPENAI_WATCHDOG_MS,
        MAX_HANGUP_ATTEMPTS,
        ELEVENLABS_MAX_DURATION_MS,
        ELEVENLABS_POLL_RETRY_MS,
        ELEVENLABS_MAX_POLL_WINDOW_MS,
      });
    }
    if (url.pathname === "/_test/inspect") {
      const stub = env.VOICE_CALL_DO.get(env.VOICE_CALL_DO.idFromName(callId));
      return Response.json(await stub.inspect());
    }
    if (url.pathname === "/_test/evict") {
      const stub = env.VOICE_CALL_DO.get(env.VOICE_CALL_DO.idFromName(callId));
      await stub.simulateEviction();
      return Response.json(await stub.inspect());
    }
    if (url.pathname === "/_test/backdate") {
      const stub = env.VOICE_CALL_DO.get(env.VOICE_CALL_DO.idFromName(callId));
      await stub.backdate(await request.json());
      return Response.json(await stub.inspect());
    }
    if (url.pathname === "/_test/alarm") {
      const stub = env.VOICE_CALL_DO.get(env.VOICE_CALL_DO.idFromName(callId));
      await stub.runAlarm();
      return Response.json(await stub.inspect());
    }
    if (url.pathname === "/_test/ledger") {
      const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(tenant));
      return Response.json({ ledger: await stub.voiceLedger() });
    }
    return app.fetch(request, env, ctx);
  },
};
`,
  );

  const config = join(dir, "wrangler.json");
  const admin = "fixture-r4-voice-admin";
  writeFileSync(
    config,
    JSON.stringify({
      name: "v2-r4-voice-test",
      main: wrapperPath,
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET: admin,
        VAULT_SECRET: "fixture-r4-vault-32-bytes-minimum!",
        DEFAULT_MODEL: "mock/default",
        OPENAI_API_KEY: "sk-test-openai-platform",
        ELEVENLABS_API_KEY: "sk-test-elevenlabs-platform",
        VOICE_OPENAI_BASE_URL: `${mockOrigin}/v1`,
        VOICE_ELEVENLABS_BASE_URL: mockOrigin,
        VOICE_PUBLIC_URL: "https://voice-r4.test",
        AGENT_PRICE_ELEVENLABS_AGENTS_MINUTE_USD: "0.08",
        AGENT_PRICE_ELEVENLABS_LLM_MINUTE_USD: "0.001",
        AGENT_PRICE_ELEVENLABS_GEMINI_3_1_LLM_MINUTE_USD: "0.012",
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
    }),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const origin = "https://voice-r4.test";

  const json = async <T>(path: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown }): Promise<T> => {
    const res = await worker.fetch(`${origin}${path}`, {
      method: init?.method ?? "GET",
      headers: {
        ...(init?.headers ?? {}),
        ...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    assert.ok(res.status < 300, `${path}: ${res.status} ${await res.clone().text()}`);
    return (await res.json()) as T;
  };

  const constants = await json<{
    OPENAI_WATCHDOG_MS: number;
    MAX_HANGUP_ATTEMPTS: number;
    ELEVENLABS_MAX_DURATION_MS: number;
    ELEVENLABS_POLL_RETRY_MS: number;
    ELEVENLABS_MAX_POLL_WINDOW_MS: number;
  }>("/_test/constants");
  assert.equal(constants.OPENAI_WATCHDOG_MS, 30_000);
  assert.equal(constants.ELEVENLABS_MAX_DURATION_MS, 1_800_000);

  const tenant = await json<{ tenantId: string; apiKey: string }>("/v2/tenants", {
    method: "POST",
    headers: { "X-Admin-Key": admin },
    body: { name: "r4-voice", initialCreditsUsd: 50 },
  });
  const headers = { Authorization: `Bearer ${tenant.apiKey}` };
  const agent = await json<{ id: string }>("/v2/agents/r4-bot", {
    method: "PUT",
    headers,
    body: { model: "mock/default" },
  });

  // ---- Finding 2: Live OpenAI Realtime call arms a 30s watchdog alarm and hangs up after DO eviction ----
  await t.test("F2: live OpenAI call schedules ~30s watchdog alarm and hangs up after DO eviction", async () => {
    const beforeCreate = Date.now();
    const call = await json<{ id: string; state: string; expiresAt: number }>("/v2/voice/calls", {
      method: "POST",
      headers,
      body: {
        agent: agent.id,
        provider: "openai",
        model: "gpt-realtime-2.1",
        voice: "alloy",
        subject: "u:watchdog",
        maxMinutes: 720, // 12 hours
        sdp: "v=0\r\ns=offer\r\n",
      },
    });
    assert.equal(call.state, "live");
    const inspected = await json<InspectState>(`/_test/inspect?callId=${call.id}`);
    assert.ok(inspected.alarm !== null, "watchdog alarm must be set for live OpenAI calls");
    assert.ok(
      inspected.alarm <= beforeCreate + constants.OPENAI_WATCHDOG_MS + 5_000,
      `Expected watchdog alarm within ~30s, got ${inspected.alarm - beforeCreate}ms (expiresAt is 12h away)`,
    );
    assert.equal(inspected.hasSideband, true);

    // Simulate DO restart/eviction losing the in-memory sideband WebSocket
    await json(`/_test/evict?callId=${call.id}`, { method: "POST" });
    const afterAlarm = await json<InspectState>(`/_test/alarm?callId=${call.id}`, { method: "POST" });
    assert.equal(afterAlarm.state, "ended");
    assert.equal(afterAlarm.reason, "error");
    assert.equal(hangupCounts.get("rtc_r4_1"), 1);
  });

  // ---- Finding 3: sweep() retries transient OpenAI /hangup 5xx instead of swallowing & force-ending ----
  await t.test("F3: sweep() keeps state=ending on transient OpenAI /hangup 5xx, retries until success, and bounds permanent failures", async () => {
    // Call 2: fail first 2 hangup attempts with 503, succeed on attempt 3
    hangupFailBudget.set("rtc_r4_2", 2);
    const call = await json<{ id: string; state: string }>("/v2/voice/calls", {
      method: "POST",
      headers,
      body: {
        agent: agent.id,
        provider: "openai",
        model: "gpt-realtime-2.1",
        voice: "alloy",
        subject: "u:retry-hangup",
        sdp: "v=0\r\ns=offer\r\n",
      },
    });
    assert.equal(call.state, "live");

    // Expire the call so sweep() triggers hangup with providerClosed = false
    await json(`/_test/backdate?callId=${call.id}`, {
      method: "POST",
      body: { expiresAt: Date.now() - 1_000 },
    });

    // Attempt 1 fails 503 -> MUST stay "ending", sideband still attached, alarm armed for retry
    const attempt1 = await json<InspectState>(`/_test/alarm?callId=${call.id}`, { method: "POST" });
    assert.equal(attempt1.state, "ending");
    assert.equal(attempt1.hangupAttempts, 1);
    assert.equal(attempt1.hasSideband, true, "sideband must remain open while OpenAI hangup has not succeeded");
    assert.ok(attempt1.alarm !== null, "retry alarm must be armed");
    assert.equal(hangupCounts.get("rtc_r4_2"), 1);

    // Attempt 2 fails 503 -> STILL "ending"
    const attempt2 = await json<InspectState>(`/_test/alarm?callId=${call.id}`, { method: "POST" });
    assert.equal(attempt2.state, "ending");
    assert.equal(attempt2.hangupAttempts, 2);
    assert.equal(attempt2.hasSideband, true);
    assert.equal(hangupCounts.get("rtc_r4_2"), 2);

    // Attempt 3 succeeds 200 -> transitions cleanly to "ended" and closes sideband
    const attempt3 = await json<InspectState>(`/_test/alarm?callId=${call.id}`, { method: "POST" });
    assert.equal(attempt3.state, "ended");
    assert.equal(attempt3.reason, "max_duration");
    assert.equal(attempt3.hasSideband, false);
    assert.equal(hangupCounts.get("rtc_r4_2"), 3);

    // Call 3: permanent 503 failures MUST eventually force-finish once MAX_HANGUP_ATTEMPTS is reached
    hangupFailBudget.set("rtc_r4_3", 99);
    const call3 = await json<{ id: string }>("/v2/voice/calls", {
      method: "POST",
      headers,
      body: {
        agent: agent.id,
        provider: "openai",
        model: "gpt-realtime-2.1",
        voice: "alloy",
        subject: "u:retry-bound",
        sdp: "v=0\r\ns=offer\r\n",
      },
    });
    await json(`/_test/backdate?callId=${call3.id}`, {
      method: "POST",
      body: { expiresAt: Date.now() - 1_000 },
    });
    let state3: InspectState | undefined;
    for (let i = 0; i < constants.MAX_HANGUP_ATTEMPTS; i++) {
      state3 = await json<InspectState>(`/_test/alarm?callId=${call3.id}`, { method: "POST" });
      assert.equal(state3.state, "ending", `attempt ${i + 1} should still be ending`);
    }
    // Next alarm sees attempts >= MAX_HANGUP_ATTEMPTS and force-finishes
    state3 = await json<InspectState>(`/_test/alarm?callId=${call3.id}`, { method: "POST" });
    assert.equal(state3.state, "ended");
    assert.equal(state3.hasSideband, false);
    assert.equal(hangupCounts.get("rtc_r4_3"), constants.MAX_HANGUP_ATTEMPTS + 1);
  });

  // ---- R5: Sideband WS close/error does NOT bypass OpenAI /hangup retries ----
  await t.test("R5: OpenAI sideband close + /hangup 503 keeps state=ending with retry alarm armed", async () => {
    hangupFailBudget.set("rtc_r4_4", 2);
    const call = await json<{ id: string; state: string }>("/v2/voice/calls", {
      method: "POST",
      headers,
      body: {
        agent: agent.id,
        provider: "openai",
        model: "gpt-realtime-2.1",
        voice: "alloy",
        subject: "u:sideband-close-retry",
        sdp: "v=0\r\ns=offer\r\n",
      },
    });
    assert.equal(call.state, "live");
    const sidebandSocket = sockets.at(-1);
    assert.ok(sidebandSocket, "expected upstream sideband socket");

    // Abruptly close the sideband socket while /hangup returns 503
    sidebandSocket.destroy();

    // Wait briefly for the async close handler to run its first /hangup attempt
    let afterClose: InspectState | undefined;
    const waitUntil = Date.now() + 5_000;
    while (Date.now() < waitUntil) {
      afterClose = await json<InspectState>(`/_test/inspect?callId=${call.id}`);
      if (afterClose.state === "ending" && afterClose.hangupAttempts >= 1) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(afterClose);
    assert.equal(afterClose.state, "ending", "sideband close + /hangup 503 must stay ending, not force-finish");
    assert.equal(afterClose.hangupAttempts, 1);
    assert.ok(afterClose.alarm !== null, "retry alarm must remain armed after sideband close + /hangup failure");
    assert.equal(hangupCounts.get("rtc_r4_4"), 1);

    // Retry attempt 2 still gets 503 -> stays ending
    const retry2 = await json<InspectState>(`/_test/alarm?callId=${call.id}`, { method: "POST" });
    assert.equal(retry2.state, "ending");
    assert.equal(retry2.hangupAttempts, 2);
    assert.equal(hangupCounts.get("rtc_r4_4"), 2);

    // Retry attempt 3 succeeds 200 -> transitions cleanly to ended
    const retry3 = await json<InspectState>(`/_test/alarm?callId=${call.id}`, { method: "POST" });
    assert.equal(retry3.state, "ended");
    assert.equal(retry3.reason, "error");
    assert.equal(hangupCounts.get("rtc_r4_4"), 3);
  });

  // ---- Finding 4 + R5: ElevenLabs endedAt fallback, active-status polling + cap, BYOK keyScope agent, and late post-call +/- reconciliation ----
  await t.test("F4+R5: ElevenLabs uses endedAt on /end fallback, polls active calls up to cap, reconciles +/- deltas, and works on BYOK keyScope agents", async () => {
    // Part A: Client ends a 60s call via /end -> settles at endedAt + GRACE_MS for 60s (NOT 1800s!)
    const el1 = await json<{ id: string; state: string; connect: { conversationId: string } }>("/v2/voice/calls", {
      method: "POST",
      headers,
      body: {
        agent: agent.id,
        provider: "elevenlabs",
        voice: "alloy",
        subject: "u:el-short-end",
      },
    });
    const conv1 = el1.connect.conversationId;
    await json(`/v2/voice/calls/${el1.id}/end`, {
      method: "POST",
      headers,
      body: { reason: "requested" },
    });
    const afterEnd1 = await json<InspectState>(`/_test/inspect?callId=${el1.id}`);
    assert.equal(afterEnd1.state, "ending");
    assert.ok(afterEnd1.startedAt !== null);
    assert.ok(afterEnd1.endedAt !== null);
    // Ended call deadline MUST be endedAt + GRACE_MS (15m), NOT startedAt + 45m
    assert.ok(
      afterEnd1.alarm !== null &&
        afterEnd1.alarm >= afterEnd1.endedAt + 900_000 - 1_000 &&
        afterEnd1.alarm < afterEnd1.startedAt + constants.ELEVENLABS_MAX_DURATION_MS + 900_000,
      `Expected alarm around endedAt + 15m, got delta ${(afterEnd1.alarm ?? 0) - afterEnd1.endedAt}ms`,
    );

    // Simulate a 60s call (startedAt = endedAt - 60s), shifted 20m into the past so deadline passes
    const nowMs = Date.now();
    await json(`/_test/backdate?callId=${el1.id}`, {
      method: "POST",
      body: {
        startedAt: nowMs - 21 * 60_000,
        endedAt: nowMs - 20 * 60_000,
      },
    });
    conversationResponses.set(conv1, { statusCode: 200, body: { status: "in-progress" } });
    const whileInProgress = await json<InspectState>(`/_test/alarm?callId=${el1.id}`, { method: "POST" });
    assert.equal(whileInProgress.state, "ending", "must NOT finalize while ElevenLabs status is in-progress");
    assert.ok(
      whileInProgress.alarm !== null && whileInProgress.alarm >= Date.now() + constants.ELEVENLABS_POLL_RETRY_MS - 5_000,
      "must reschedule poll alarm",
    );

    // Clear poll delay & report status="processing" -> still must NOT finalize
    await json(`/_test/backdate?callId=${el1.id}`, {
      method: "POST",
      body: { elevenPollAt: Date.now() - 1_000 },
    });
    conversationResponses.set(conv1, { statusCode: 200, body: { status: "processing" } });
    const whileProcessing = await json<InspectState>(`/_test/alarm?callId=${el1.id}`, { method: "POST" });
    assert.equal(whileProcessing.state, "ending", "must NOT finalize while ElevenLabs status is processing");

    // Conversation API fails (500) -> elapsed fallback MUST bill ~60s from endedAt, NOT 1800s!
    await json(`/_test/backdate?callId=${el1.id}`, {
      method: "POST",
      body: { elevenPollAt: Date.now() - 1_000 },
    });
    conversationResponses.set(conv1, { statusCode: 500 });
    const settledFallback = await json<InspectState>(`/_test/alarm?callId=${el1.id}`, { method: "POST" });
    assert.equal(settledFallback.state, "ended");
    assert.equal(settledFallback.audioSeconds, 60, "elapsed fallback must use endedAt (60s), not 1800s");
    assert.equal(settledFallback.elevenDeadlineSettled, true);
    assert.ok(settledFallback.costUsd > 0 && settledFallback.costUsd < 0.25, `Expected ~60s cost, got ${settledFallback.costUsd}`);

    // Part A2: Un-ended call settles at 1800s when lookup fails, then late webhook reports 60s -> idempotent refund credit
    const elRefund = await json<{ id: string; state: string; connect: { conversationId: string } }>("/v2/voice/calls", {
      method: "POST",
      headers,
      body: {
        agent: agent.id,
        provider: "elevenlabs",
        voice: "alloy",
        subject: "u:el-refund",
      },
    });
    const convRefund = elRefund.connect.conversationId;
    // Let call expire naturally without /end, then clear endedAt to simulate missing endedAt / un-ended max fallback
    await json(`/v2/voice/calls/${elRefund.id}/end`, {
      method: "POST",
      headers,
      body: { reason: "max_duration" },
    });
    await json(`/_test/backdate?callId=${elRefund.id}`, {
      method: "POST",
      body: { shiftMs: 46 * 60_000, endedAt: null },
    });
    conversationResponses.set(convRefund, { statusCode: 500 });
    const overbilled = await json<InspectState>(`/_test/alarm?callId=${elRefund.id}`, { method: "POST" });
    assert.equal(overbilled.state, "ended");
    assert.equal(overbilled.audioSeconds, 1800, "un-ended call still caps at 1800s");
    assert.equal(overbilled.elevenDeadlineSettled, true);
    const overbilledCost = overbilled.costUsd;
    assert.ok(overbilledCost > 2);

    // Late authoritative post_call_transcription arrives with 60s -> idempotent refund credit
    const refundPayload = JSON.stringify({
      type: "post_call_transcription",
      data: {
        agent_id: "el_agt_r4",
        conversation_id: convRefund,
        metadata: { call_duration_secs: 60, termination_reason: "Client disconnected" },
      },
    });
    const tsRef = Math.floor(Date.now() / 1000);
    const sigRef = createHmac("sha256", elevenWebhookSecret).update(`${tsRef}.`).update(refundPayload).digest("hex");
    const refPost = await worker.fetch(`${origin}/v2/voice/providers/elevenlabs/post-call`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "ElevenLabs-Signature": `t=${tsRef},v0=${sigRef}` },
      body: refundPayload,
    });
    assert.equal(refPost.status, 200);
    const afterRefund = await json<InspectState>(`/_test/inspect?callId=${elRefund.id}`);
    assert.equal(afterRefund.audioSeconds, 60);
    assert.equal(afterRefund.elevenDeadlineSettled, false);
    assert.ok(
      Math.abs(afterRefund.costUsd - overbilledCost / 30) < 0.0002,
      `Expected refunded cost ~${overbilledCost / 30}, got ${afterRefund.costUsd}`,
    );
    const ledgerRef = await json<{ ledger: Array<{ refId: string; amountUsd: number }> }>(
      `/_test/ledger?tenant=${tenant.tenantId}`,
    );
    const refundRows = ledgerRef.ledger.filter((r) => r.refId.startsWith(`voice_elevenlabs:${elRefund.id}`));
    assert.deepEqual(
      refundRows.map((r) => r.refId),
      [`voice_elevenlabs:${elRefund.id}`, `voice_elevenlabs:${elRefund.id}:refund`],
    );
    assert.ok(refundRows[1]!.amountUsd > 0, "refund credit must be positive");

    // Duplicate webhook replay must NOT double-refund
    const dupRefPost = await worker.fetch(`${origin}/v2/voice/providers/elevenlabs/post-call`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "ElevenLabs-Signature": `t=${tsRef},v0=${sigRef}` },
      body: refundPayload,
    });
    assert.equal(dupRefPost.status, 200);
    const ledgerRef2 = await json<{ ledger: Array<{ refId: string; amountUsd: number }> }>(
      `/_test/ledger?tenant=${tenant.tenantId}`,
    );
    assert.equal(
      ledgerRef2.ledger.filter((r) => r.refId.startsWith(`voice_elevenlabs:${elRefund.id}`)).length,
      2,
      "duplicate refund webhook must be idempotent",
    );

    // Part B: Deadline-settled call with smaller duration (60s) receives late authoritative post_call_transcription (660s)
    const el2 = await json<{ id: string; state: string; connect: { conversationId: string } }>("/v2/voice/calls", {
      method: "POST",
      headers,
      body: {
        agent: agent.id,
        provider: "elevenlabs",
        voice: "alloy",
        subject: "u:el-reconcile",
        spendLimitUsd: 0.01,
      },
    });
    const conv2 = el2.connect.conversationId;
    await json(`/v2/voice/calls/${el2.id}/end`, {
      method: "POST",
      headers,
      body: { reason: "budget" },
    });
    await json(`/_test/backdate?callId=${el2.id}`, {
      method: "POST",
      body: { shiftMs: 46 * 60_000 },
    });
    // Provider transiently reports 60s at deadline
    conversationResponses.set(conv2, {
      statusCode: 200,
      body: { status: "done", metadata: { call_duration_secs: 60 } },
    });
    const deadlineSettled2 = await json<InspectState>(`/_test/alarm?callId=${el2.id}`, { method: "POST" });
    assert.equal(deadlineSettled2.state, "ended");
    assert.equal(deadlineSettled2.audioSeconds, 60);
    assert.equal(deadlineSettled2.elevenDeadlineSettled, true);
    const initialCost = deadlineSettled2.costUsd;
    assert.ok(initialCost > 0);

    // Late authoritative post_call_transcription arrives with 660s (600s delta)
    const postPayload = JSON.stringify({
      type: "post_call_transcription",
      data: {
        agent_id: "el_agt_r4",
        conversation_id: conv2,
        metadata: { call_duration_secs: 660, termination_reason: "Client disconnected" },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", elevenWebhookSecret).update(`${ts}.`).update(postPayload).digest("hex");
    const postRes = await worker.fetch(`${origin}/v2/voice/providers/elevenlabs/post-call`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "ElevenLabs-Signature": `t=${ts},v0=${sig}` },
      body: postPayload,
    });
    assert.equal(postRes.status, 200);

    const reconciled2 = await json<InspectState>(`/_test/inspect?callId=${el2.id}`);
    assert.equal(reconciled2.audioSeconds, 660);
    assert.equal(reconciled2.elevenDeadlineSettled, false);
    // Cost for 660s should be 11x the cost for 60s
    assert.ok(
      Math.abs(reconciled2.costUsd - initialCost * 11) < 0.0001,
      `Expected reconciled cost ~${initialCost * 11}, got ${reconciled2.costUsd}`,
    );

    const ledger1 = await json<{ ledger: Array<{ refId: string; amountUsd: number }> }>(
      `/_test/ledger?tenant=${tenant.tenantId}`,
    );
    const el2Rows = ledger1.ledger.filter((r) => r.refId.startsWith(`voice_elevenlabs:${el2.id}`));
    assert.deepEqual(
      el2Rows.map((r) => r.refId),
      [`voice_elevenlabs:${el2.id}`, `voice_elevenlabs:${el2.id}:reconcile`],
    );

    // Re-delivering the same post_call_transcription webhook MUST be idempotent (no duplicate charge)
    const dupRes = await worker.fetch(`${origin}/v2/voice/providers/elevenlabs/post-call`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "ElevenLabs-Signature": `t=${ts},v0=${sig}` },
      body: postPayload,
    });
    assert.equal(dupRes.status, 200);
    const ledger2 = await json<{ ledger: Array<{ refId: string; amountUsd: number }> }>(
      `/_test/ledger?tenant=${tenant.tenantId}`,
    );
    assert.equal(
      ledger2.ledger.filter((r) => r.refId.startsWith(`voice_elevenlabs:${el2.id}`)).length,
      2,
      "duplicate post_call_transcription must not double-bill",
    );

    // Part C (R5): ElevenLabs call succeeds on an agent configured with a BYOK LLM keyScope
    const byokAgent = await json<{ id: string }>("/v2/agents/r5-byok-bot", {
      method: "PUT",
      headers,
      body: { model: "mock/default", keyScope: "org-byok-llm" },
    });
    const elByok = await json<{ id: string; state: string; connect: { conversationId: string } }>("/v2/voice/calls", {
      method: "POST",
      headers,
      body: {
        agent: byokAgent.id,
        provider: "elevenlabs",
        voice: "alloy",
        subject: "u:el-byok-agent",
      },
    });
    assert.equal(elByok.state, "live");
    await json(`/v2/voice/calls/${elByok.id}/end`, {
      method: "POST",
      headers,
      body: { reason: "requested" },
    });
    await json(`/_test/backdate?callId=${elByok.id}`, {
      method: "POST",
      body: { shiftMs: 20 * 60_000 },
    });
    conversationResponses.set(elByok.connect.conversationId, {
      statusCode: 200,
      body: { status: "done", metadata: { call_duration_secs: 45 } },
    });
    const byokSettled = await json<InspectState>(`/_test/alarm?callId=${elByok.id}`, { method: "POST" });
    assert.equal(byokSettled.state, "ended");
    assert.equal(byokSettled.audioSeconds, 45, "conversation() lookup must succeed on keyScope-configured agents");

    // Part D (R5): Stuck ElevenLabs status="in-progress" stops polling after ELEVENLABS_MAX_POLL_WINDOW_MS and settles
    const elStuck = await json<{ id: string; state: string; connect: { conversationId: string } }>("/v2/voice/calls", {
      method: "POST",
      headers,
      body: {
        agent: agent.id,
        provider: "elevenlabs",
        voice: "alloy",
        subject: "u:el-stuck-poll",
      },
    });
    await json(`/v2/voice/calls/${elStuck.id}/end`, {
      method: "POST",
      headers,
      body: { reason: "requested" },
    });
    // Backdate past base deadline + ELEVENLABS_MAX_POLL_WINDOW_MS (e.g. 3 hours).
    // One clock read, so the call is exactly 30s long (two reads can straddle a millisecond: 30.001s).
    const stuckNowMs = Date.now();
    await json(`/_test/backdate?callId=${elStuck.id}`, {
      method: "POST",
      body: {
        startedAt: stuckNowMs - 3 * 60 * 60_000 - 30_000,
        endedAt: stuckNowMs - 3 * 60 * 60_000,
      },
    });
    conversationResponses.set(elStuck.connect.conversationId, {
      statusCode: 200,
      body: { status: "in-progress" },
    });
    const stuckSettled = await json<InspectState>(`/_test/alarm?callId=${elStuck.id}`, { method: "POST" });
    assert.equal(stuckSettled.state, "ended", "stuck active-status polling must cap and finalize to avoid slot leak");
    assert.equal(stuckSettled.audioSeconds, 30);
  });
});

// ---- Finding 5: Delegated child agents inherit parent or definition keyScope ----
test("F5: delegates keep the parent keyScope and use the definition scope only when the parent is unscoped", async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
        return {
          url: `data:text/javascript,${encodeURIComponent(`
            export class WorkflowEntrypoint {} export class DurableObject {
              constructor(ctx, env) { this.ctx = ctx; this.env = env; }
            }
            export class WorkerEntrypoint {
              constructor(ctx, env) { this.ctx = ctx; this.env = env; }
            }
            export class RpcTarget {}
          `)}`,
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { createCamelRunDelegateExtension } = await import("../worker/src/pi/extensions.ts");

  const runScopes: Array<string | null | undefined> = [];
  const initCalls: Array<Record<string, unknown>> = [];
  const indexWrites: Array<{ keyScope?: string | null }> = [];

  const definitions = new Map<string, { slug: string; config: Record<string, unknown> }>([
    ["def-with-scope", { slug: "def-with-scope", config: { model: "anthropic/claude-sonnet-4", keyScope: "org_def" } }],
    ["def-no-scope", { slug: "def-no-scope", config: { model: "anthropic/claude-sonnet-4" } }],
  ]);

  const tenantStub = {
    async getDefinition(slug: string) {
      return definitions.get(slug) ?? null;
    },
    async resolveAgent() {
      return null;
    },
    async upsertAgentIndex(entry: { keyScope?: string | null }) {
      indexWrites.push(entry);
    },
  };

  const agentStub = {
    async initAgent(incoming: Record<string, unknown>) {
      initCalls.push(incoming);
      return { config: incoming, created: true };
    },
    async startRun(input: { keyScope?: string | null }) {
      runScopes.push(input.keyScope);
      return { id: "run_child_1", status: "completed", text: "done", output: null, filesChanged: [] };
    },
    async startDelegatedRun(input: { keyScope?: string | null }) {
      runScopes.push(input.keyScope);
      return { id: "run_child_1", status: "completed", text: "done", output: null, filesChanged: [] };
    },
  };

  const env = {
    VAULT_SECRET: "r4-delegate-vault-secret-32-bytes!",
    TENANT_DO: {
      idFromName: (name: string) => name,
      get: () => tenantStub,
    },
    AGENT_DO: {
      idFromName: (name: string) => name,
      get: () => agentStub,
    },
  } as unknown as Env;

  const makeConfig = (keyScope: string | null): AgentConfig => ({
    id: "agt_parent01",
    tenantId: "tnt_01",
    key: "parent-agent",
    model: "openai/gpt-5",
    keyScope,
    instructions: "Parent instructions",
    builtins: ["delegate", "files"],
    tools: [],
    mcpServers: [],
    queue: { mode: "each", windowMs: 0 },
    repoId: null,
    lineage: null,
    branch: "refs/heads/main",
    spendLimitUsd: 10,
    idleTtlSeconds: 300,
    dreaming: { enabled: false, idleSeconds: 3600 },
    createdAt: 1,
    updatedAt: 1,
  });

  // 1. Parent with keyScope="org_parent", no definition -> inherits "org_parent"
  const extScoped = createCamelRunDelegateExtension({ env, config: makeConfig("org_parent") });
  assert.ok(extScoped.tools);
  const delegateScoped = extScoped.tools.find((t) => t.name === "delegate")!;
  await delegateScoped.execute({ prompt: "work 1", key: "child-inherit" }, fakeApi(), {} as never);
  assert.equal(initCalls.at(-1)?.keyScope, "org_parent");
  assert.equal(indexWrites.at(-1)?.keyScope, "org_parent");

  // 2. Scoped keys are looked up by exact ID. Switching to org_def would grant a different set of credentials.
  await delegateScoped.execute({ prompt: "work 2", key: "child-def-override", definition: "def-with-scope" }, fakeApi(), {} as never);
  assert.equal(initCalls.at(-1)?.keyScope, "org_parent");
  assert.equal(indexWrites.at(-1)?.keyScope, "org_parent");
  assert.equal(runScopes.at(-1), "org_parent");

  // 3. Parent with keyScope="org_parent", definition omits keyScope -> inherits "org_parent"
  await delegateScoped.execute({ prompt: "work 3", key: "child-def-inherit", definition: "def-no-scope" }, fakeApi(), {} as never);
  assert.equal(initCalls.at(-1)?.keyScope, "org_parent");
  assert.equal(indexWrites.at(-1)?.keyScope, "org_parent");

  // 4. Parent with keyScope=null, no definition -> keyScope is null
  const extUnscoped = createCamelRunDelegateExtension({ env, config: makeConfig(null) });
  assert.ok(extUnscoped.tools);
  const delegateUnscoped = extUnscoped.tools.find((t) => t.name === "delegate")!;
  await delegateUnscoped.execute({ prompt: "work 4", key: "child-null" }, fakeApi(), {} as never);
  assert.equal(initCalls.at(-1)?.keyScope, null);
  assert.equal(indexWrites.at(-1)?.keyScope, null);
  assert.equal(runScopes.at(-1) ?? null, null);

  // 5. With no parent scope, a definition can confine the child to its own scope.
  await delegateUnscoped.execute({ prompt: "work 5", key: "child-def-only", definition: "def-with-scope" }, fakeApi(), {} as never);
  assert.equal(initCalls.at(-1)?.keyScope, "org_def");
  assert.equal(indexWrites.at(-1)?.keyScope, "org_def");
  assert.equal(runScopes.at(-1), "org_def");
});
