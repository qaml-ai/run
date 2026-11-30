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

test("VoiceCallDO enforces credit balance admission and agent-scoped call isolation", { timeout: 60_000 }, async (t) => {
  let openaiCallsCount = 0;
  let elevenCallsCount = 0;
  const openaiAuthHeaders: string[] = [];
  const sockets: Duplex[] = [];

  const mockUpstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/v1/realtime/calls") {
        openaiCallsCount++;
        openaiAuthHeaders.push(String(req.headers.authorization ?? ""));
        res.writeHead(201, {
          "Content-Type": "application/sdp",
          Location: `https://api.openai.com/v1/realtime/calls/rtc_sec_${openaiCallsCount}`,
        });
        res.end("v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=answer\r\n");
        return;
      }
      if (req.method === "POST" && /^\/v1\/realtime\/calls\/rtc_sec_\d+\/hangup$/.test(url.pathname)) {
        res.writeHead(200);
        res.end("");
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/workspace/webhooks") {
        elevenCallsCount++;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ webhook_id: "wh_el_sec", webhook_secret: "whsec_sec_123" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/convai/tools") {
        elevenCallsCount++;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ id: "tool_sec" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/convai/agents/create") {
        elevenCallsCount++;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ agent_id: "el_agt_sec" }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/convai/conversation/get-signed-url") {
        elevenCallsCount++;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            signed_url: `wss://api.elevenlabs.io/v1/convai/conversation?conversation_id=conv_sec_${elevenCallsCount}`,
            conversation_id: `conv_sec_${elevenCallsCount}`,
          }),
        );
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
    mockUpstream.close();
  });
  const mockOrigin = `http://127.0.0.1:${(mockUpstream.address() as { port: number }).port}`;

  const dir = mkdtempSync(join(tmpdir(), "v2-voice-security-"));
  const config = join(dir, "wrangler.json");
  const admin = "fixture-voice-security-admin";
  writeFileSync(
    config,
    JSON.stringify({
      name: "v2-voice-security-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-03-01",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET: admin,
        VAULT_SECRET: "fixture-voice-sec-vault-32-bytes!!",
        DEFAULT_MODEL: "mock/default",
        OPENAI_API_KEY: "sk-test-openai-platform",
        ELEVENLABS_API_KEY: "sk-test-elevenlabs-platform",
        VOICE_OPENAI_BASE_URL: `${mockOrigin}/v1`,
        VOICE_ELEVENLABS_BASE_URL: mockOrigin,
        VOICE_PUBLIC_URL: "https://voice-sec.test",
        AGENT_PRICE_ELEVENLABS_AGENTS_MINUTE_USD: "0.08",
        AGENT_PRICE_ELEVENLABS_LLM_MINUTE_USD: "0.001",
        AGENT_PRICE_ELEVENLABS_GEMINI_3_1_LLM_MINUTE_USD: "0.012",
        AGENT_PRICE_ELEVENLABS_HAIKU_LLM_MINUTE_USD: "0.003",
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
  const origin = "https://voice-sec.test";

  const reqJson = async (path: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
    const res = await worker.fetch(`${origin}${path}`, {
      method: init?.method ?? "GET",
      headers: {
        ...(init?.headers ?? {}),
        ...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    return { status: res.status, data: text ? (JSON.parse(text) as Record<string, unknown>) : null };
  };

  await t.test("platform voice calls require positive credit balance while BYOK OpenAI calls bypass balance gate", async () => {
    const tenantRes = await reqJson("/v2/tenants", {
      method: "POST",
      headers: { "X-Admin-Key": admin },
      body: { name: "zero-balance-voice", initialCreditsUsd: 0 },
    });
    assert.equal(tenantRes.status, 201);
    const apiKey = tenantRes.data!.apiKey as string;
    const headers = { Authorization: `Bearer ${apiKey}` };

    const agtRes = await reqJson("/v2/agents/zero-bot", {
      method: "PUT",
      headers,
      body: { model: "mock/default" },
    });
    assert.equal(agtRes.status, 201);
    const agentId = agtRes.data!.id as string;

    // Platform OpenAI call rejected with 402 before any upstream request.
    const oaiDenied = await reqJson("/v2/voice/calls", {
      method: "POST",
      headers,
      body: {
        agent: agentId,
        provider: "openai",
        model: "gpt-realtime-2.1",
        voice: "alloy",
        subject: "u:zero",
        sdp: "v=0\r\ns=offer\r\n",
      },
    });
    assert.equal(oaiDenied.status, 402);
    assert.equal((oaiDenied.data!.error as { code: string }).code, "insufficient_credits");
    assert.equal(openaiCallsCount, 0, "platform OpenAI call must not reach upstream when balance is $0");

    // Platform ElevenLabs call rejected with 402 before any upstream request.
    const elDenied = await reqJson("/v2/voice/calls", {
      method: "POST",
      headers,
      body: {
        agent: agentId,
        provider: "elevenlabs",
        voice: "alloy",
        subject: "u:zero",
      },
    });
    assert.equal(elDenied.status, 402);
    assert.equal((elDenied.data!.error as { code: string }).code, "insufficient_credits");
    assert.equal(elevenCallsCount, 0, "platform ElevenLabs call must not reach upstream when balance is $0");

    // Adding a BYOK OpenAI key allows OpenAI voice calls even with $0 balance.
    const byokPut = await reqJson("/v2/providers/openai", {
      method: "PUT",
      headers,
      body: { apiKey: "sk-user-byok-openai" },
    });
    assert.equal(byokPut.status, 200);
    const byokCall = await reqJson("/v2/voice/calls", {
      method: "POST",
      headers,
      body: {
        agent: agentId,
        provider: "openai",
        model: "gpt-realtime-2.1",
        voice: "alloy",
        subject: "u:zero",
        sdp: "v=0\r\ns=offer\r\n",
      },
    });
    assert.equal(byokCall.status, 201, JSON.stringify(byokCall.data));
    assert.equal(openaiCallsCount, 1);
    const endByok = await reqJson(`/v2/voice/calls/${byokCall.data!.id}/end`, {
      method: "POST",
      headers,
      body: {},
    });
    assert.equal(endByok.status, 200);
  });

  await t.test("agent-scoped tokens cannot read, update, inject transcripts into, or end another agent's voice call", async () => {
    const tenantRes = await reqJson("/v2/tenants", {
      method: "POST",
      headers: { "X-Admin-Key": admin },
      body: { name: "agent-isolation-voice", initialCreditsUsd: 50 },
    });
    assert.equal(tenantRes.status, 201);
    const tenantHeaders = { Authorization: `Bearer ${tenantRes.data!.apiKey as string}` };

    const otherTenantRes = await reqJson("/v2/tenants", {
      method: "POST",
      headers: { "X-Admin-Key": admin },
      body: { name: "other-tenant-voice", initialCreditsUsd: 50 },
    });
    assert.equal(otherTenantRes.status, 201);
    const otherTenantHeaders = { Authorization: `Bearer ${otherTenantRes.data!.apiKey as string}` };
    const otherAgentRes = await reqJson("/v2/agents/other-bot", {
      method: "PUT",
      headers: otherTenantHeaders,
      body: { model: "mock/default" },
    });
    assert.equal(otherAgentRes.status, 201);
    const otherTenantAgentHeaders = { Authorization: `Bearer ${otherAgentRes.data!.agentToken as string}` };

    const agtARes = await reqJson("/v2/agents/agent-a", {
      method: "PUT",
      headers: tenantHeaders,
      body: { model: "mock/default" },
    });
    assert.equal(agtARes.status, 201);
    const agentAId = agtARes.data!.id as string;
    const tokenAHeaders = { Authorization: `Bearer ${agtARes.data!.agentToken as string}` };

    const agtBRes = await reqJson("/v2/agents/agent-b", {
      method: "PUT",
      headers: tenantHeaders,
      body: { model: "mock/default" },
    });
    assert.equal(agtBRes.status, 201);
    const tokenBHeaders = { Authorization: `Bearer ${agtBRes.data!.agentToken as string}` };

    // Agent-scoped tokens cannot set subject or override keyScope on POST /v2/voice/calls.
    const spoofSubjectRes = await reqJson("/v2/voice/calls", {
      method: "POST",
      headers: tokenAHeaders,
      body: {
        agent: agentAId,
        provider: "elevenlabs",
        voice: "alloy",
        subject: "spoofed:admin",
      },
    });
    assert.equal(spoofSubjectRes.status, 403);
    assert.equal((spoofSubjectRes.data!.error as { code: string }).code, "forbidden");

    const spoofScopeRes = await reqJson("/v2/voice/calls", {
      method: "POST",
      headers: tokenAHeaders,
      body: {
        agent: agentAId,
        provider: "openai",
        model: "gpt-realtime-2.1",
        voice: "alloy",
        keyScope: "other-org",
        sdp: "v=0\r\ns=offer\r\n",
      },
    });
    assert.equal(spoofScopeRes.status, 403);
    assert.equal((spoofScopeRes.data!.error as { code: string }).code, "forbidden");

    // Tenant token omitting subject still gets 400.
    const missingSubjectTenantRes = await reqJson("/v2/voice/calls", {
      method: "POST",
      headers: tenantHeaders,
      body: {
        agent: agentAId,
        provider: "elevenlabs",
        voice: "alloy",
      },
    });
    assert.equal(missingSubjectTenantRes.status, 400);

    // Create a live ElevenLabs call owned by agent A (omitting subject -> defaults to agent:<id>).
    const callRes = await reqJson("/v2/voice/calls", {
      method: "POST",
      headers: tokenAHeaders,
      body: {
        agent: agentAId,
        provider: "elevenlabs",
        voice: "alloy",
        speakers: { s1: "Alice" },
      },
    });
    assert.equal(callRes.status, 201, JSON.stringify(callRes.data));
    assert.equal(callRes.data!.subject, `agent:${agentAId}`);
    const callId = callRes.data!.id as string;

    // Agent B in the SAME tenant must be rejected with 403 on every voice call route.
    const bGet = await reqJson(`/v2/voice/calls/${callId}`, { headers: tokenBHeaders });
    assert.equal(bGet.status, 403);
    assert.equal((bGet.data!.error as { code: string }).code, "forbidden");

    const bPatch = await reqJson(`/v2/voice/calls/${callId}`, {
      method: "PATCH",
      headers: tokenBHeaders,
      body: { metadata: { hacked: true } },
    });
    assert.equal(bPatch.status, 403);
    assert.equal((bPatch.data!.error as { code: string }).code, "forbidden");

    const bTranscript = await reqJson(`/v2/voice/calls/${callId}/transcript`, {
      method: "POST",
      headers: tokenBHeaders,
      body: { speaker: "s1", text: "injected" },
    });
    assert.equal(bTranscript.status, 403);
    assert.equal((bTranscript.data!.error as { code: string }).code, "forbidden");

    const bEnd = await reqJson(`/v2/voice/calls/${callId}/end`, {
      method: "POST",
      headers: tokenBHeaders,
      body: { reason: "hijack" },
    });
    assert.equal(bEnd.status, 403);
    assert.equal((bEnd.data!.error as { code: string }).code, "forbidden");

    const bDelete = await reqJson(`/v2/voice/calls/${callId}`, {
      method: "DELETE",
      headers: tokenBHeaders,
    });
    assert.equal(bDelete.status, 403);
    assert.equal((bDelete.data!.error as { code: string }).code, "forbidden");

    // Cross-tenant agent token still receives 404 (no existence leak).
    const crossTenantGet = await reqJson(`/v2/voice/calls/${callId}`, { headers: otherTenantAgentHeaders });
    assert.equal(crossTenantGet.status, 404);

    // Owning agent A token can read, update, record transcripts, and end its own call.
    const aGet = await reqJson(`/v2/voice/calls/${callId}`, { headers: tokenAHeaders });
    assert.equal(aGet.status, 200);
    assert.deepEqual(aGet.data!.metadata, {});

    const aPatch = await reqJson(`/v2/voice/calls/${callId}`, {
      method: "PATCH",
      headers: tokenAHeaders,
      body: { metadata: { owner: "a" } },
    });
    assert.equal(aPatch.status, 200);
    assert.deepEqual(aPatch.data!.metadata, { owner: "a" });

    const aTranscript = await reqJson(`/v2/voice/calls/${callId}/transcript`, {
      method: "POST",
      headers: tokenAHeaders,
      body: { speaker: "s1", text: "legit utterance" },
    });
    assert.equal(aTranscript.status, 202);

    // Tenant API key still has full access to agent A's call.
    const tenantGet = await reqJson(`/v2/voice/calls/${callId}`, { headers: tenantHeaders });
    assert.equal(tenantGet.status, 200);
    assert.equal(tenantGet.data!.turns, 1);

    const aEnd = await reqJson(`/v2/voice/calls/${callId}/end`, {
      method: "POST",
      headers: tokenAHeaders,
      body: { reason: "done" },
    });
    assert.equal(aEnd.status, 200);
    assert.equal(aEnd.data!.state, "ending");
    assert.equal(aEnd.data!.reason, "done");
  });

  await t.test("agent-scoped tokens pin voice calls to agentRow.keyScope without escaping to platform or other scopes", async () => {
    const tenantRes = await reqJson("/v2/tenants", {
      method: "POST",
      headers: { "X-Admin-Key": admin },
      body: { name: "keyscope-voice", initialCreditsUsd: 50 },
    });
    assert.equal(tenantRes.status, 201);
    const tenantHeaders = { Authorization: `Bearer ${tenantRes.data!.apiKey as string}` };

    assert.equal(
      (
        await reqJson("/v2/key-scopes/org_a/providers/openai", {
          method: "PUT",
          headers: tenantHeaders,
          body: { apiKey: "sk-org-a-voice-key" },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await reqJson("/v2/key-scopes/org_b/providers/openai", {
          method: "PUT",
          headers: tenantHeaders,
          body: { apiKey: "sk-org-b-voice-key" },
        })
      ).status,
      200,
    );

    const agtScopedRes = await reqJson("/v2/agents/org-a-voice-bot", {
      method: "PUT",
      headers: tenantHeaders,
      body: { model: "mock/default", keyScope: "org_a" },
    });
    assert.equal(agtScopedRes.status, 201);
    const scopedAgentId = agtScopedRes.data!.id as string;
    const scopedTokenHeaders = { Authorization: `Bearer ${agtScopedRes.data!.agentToken as string}` };

    // Attempting to override keyScope to org_b is rejected with 403.
    const overrideRes = await reqJson("/v2/voice/calls", {
      method: "POST",
      headers: scopedTokenHeaders,
      body: {
        agent: scopedAgentId,
        provider: "openai",
        model: "gpt-realtime-2.1",
        voice: "alloy",
        keyScope: "org_b",
        sdp: "v=0\r\ns=offer\r\n",
      },
    });
    assert.equal(overrideRes.status, 403);
    assert.equal((overrideRes.data!.error as { code: string }).code, "forbidden");

    // Omitting keyScope automatically pins the voice call to org_a's OpenAI key (not platform or org_b).
    const beforeAuthLen = openaiAuthHeaders.length;
    const scopedCall = await reqJson("/v2/voice/calls", {
      method: "POST",
      headers: scopedTokenHeaders,
      body: {
        agent: scopedAgentId,
        provider: "openai",
        model: "gpt-realtime-2.1",
        voice: "alloy",
        sdp: "v=0\r\ns=offer\r\n",
      },
    });
    assert.equal(scopedCall.status, 201, JSON.stringify(scopedCall.data));
    assert.equal(openaiAuthHeaders.length, beforeAuthLen + 1);
    assert.equal(openaiAuthHeaders.at(-1), "Bearer sk-org-a-voice-key");
    assert.equal(
      (
        await reqJson(`/v2/voice/calls/${scopedCall.data!.id}/end`, {
          method: "POST",
          headers: scopedTokenHeaders,
          body: {},
        })
      ).status,
      200,
    );

    // An agent pinned to a scope with no OpenAI key MUST fail rather than falling back to platform key.
    const agtMissingRes = await reqJson("/v2/agents/org-missing-voice-bot", {
      method: "PUT",
      headers: tenantHeaders,
      body: { model: "mock/default", keyScope: "org_missing" },
    });
    assert.equal(agtMissingRes.status, 201);
    const missingTokenHeaders = { Authorization: `Bearer ${agtMissingRes.data!.agentToken as string}` };
    const missingCall = await reqJson("/v2/voice/calls", {
      method: "POST",
      headers: missingTokenHeaders,
      body: {
        agent: agtMissingRes.data!.id as string,
        provider: "openai",
        model: "gpt-realtime-2.1",
        voice: "alloy",
        sdp: "v=0\r\ns=offer\r\n",
      },
    });
    assert.equal(missingCall.status, 400);
    assert.equal((missingCall.data!.error as { code: string }).code, "realtime_unavailable");
  });
});
