/**
 * Hosted MCP tools for voice calls, media/audio/images/SVG, presets, and
 * stateless utilities (v2/worker/src/hosted-mcp-media.ts), tested end-to-end
 * against the real Worker, TenantDO, AgentDO, VoiceCallDO, R2 MEDIA_BUCKET,
 * and mock upstream providers.
 */
import { agentBindings } from "./helpers/agent-bindings.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { boundMediaJsonReply, MAX_MEDIA_REPLY_BYTES } from "../worker/src/lib/media-mcp-reply.ts";
import { MCP_ACCEPT, parseMcpToolResult, parseSseOrJson } from "./helpers/mcp-client.ts";

const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_1X1_BYTES = new Uint8Array(Buffer.from(PNG_1X1_B64, "base64"));
const SAMPLE_AUDIO_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]);
const SAMPLE_AUDIO_B64 = Buffer.from(SAMPLE_AUDIO_BYTES).toString("base64");
const MP3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x21, 0xff, 0xfb, 0x90, 0x64]);

describe("boundMediaJsonReply unit bounds", () => {
  it("places head/pagination keys before arrays and keeps valid JSON under 40 KB", () => {
    const emoji = "\uD83D\uDE80";
    const bigText = `${emoji.repeat(25_000)}`;
    const bounded = boundMediaJsonReply({
      calls: [{ id: "vc_1", extra: "x" }, { id: "vc_2", extra: "y" }],
      text: bigText,
      cursor: "0",
      nextCursor: "2",
      total: 100,
      count: 2,
      action: "list",
    });
    const keys = Object.keys(bounded);
    assert.ok(keys.indexOf("action") < keys.indexOf("calls"));
    assert.ok(keys.indexOf("cursor") < keys.indexOf("calls"));
    assert.ok(keys.indexOf("nextCursor") < keys.indexOf("calls"));
    assert.ok(keys.indexOf("truncated") < keys.indexOf("calls"));
    const jsonText = JSON.stringify(bounded);
    assert.ok(Buffer.byteLength(jsonText, "utf8") <= MAX_MEDIA_REPLY_BYTES);
    assert.deepEqual(JSON.parse(jsonText).nextCursor, "2");
    assert.ok(typeof bounded.text === "string" && !/[\uD800-\uDBFF]$/.test(bounded.text.slice(0, -1)));
    assert.ok((bounded.truncated as Record<string, string>).text);
  });

  it("halves arrays and drops oversized single items safely", () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ index: i, pad: "a".repeat(600) }));
    const bounded = boundMediaJsonReply({ action: "list", limit: 100, count: 100, items: many });
    assert.ok(Buffer.byteLength(JSON.stringify(bounded), "utf8") <= MAX_MEDIA_REPLY_BYTES);
    assert.ok(Array.isArray(bounded.items) && bounded.items.length < 100 && bounded.items.length >= 1);
    assert.match((bounded.truncated as Record<string, string>).items, /kept first/);

    const singleHuge = boundMediaJsonReply({ action: "get", payload: { huge: "z".repeat(50_000) } });
    assert.ok(Buffer.byteLength(JSON.stringify(singleHuge), "utf8") <= MAX_MEDIA_REPLY_BYTES);
    assert.equal(singleHuge.payload, undefined);
    assert.match((singleHuge.truncated as Record<string, string>).payload, /omitted/);
  });
});

describe("Hosted MCP voice calls, media, presets, and stateless utilities", () => {
  it("exposes all 6 tools, executes every action with REST billing/scope/OAuth parity, and bounds replies", { timeout: 120_000 }, async (t) => {
    let nextTranscriptText = "hello from a file";
    let openaiVoiceCounter = 0;
    let elevenCounter = 0;

    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const rawBuf = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "POST" && url.pathname === "/v1/audio/transcriptions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ text: nextTranscriptText, languages: [{ code: "en" }], usage: { type: "duration", seconds: 15 } }));
        nextTranscriptText = "hello from a file";
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/audio/speech") {
        res.writeHead(200, { "Content-Type": "audio/mpeg" });
        res.end(Buffer.from(MP3_BYTES));
        return;
      }
      if (req.method === "POST" && (url.pathname === "/v1/images/generations" || url.pathname === "/v1/images/edits")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          data: [{ b64_json: PNG_1X1_B64 }],
          usage: { input_tokens: 100, output_tokens: 200, input_tokens_details: { text_tokens: 100 } },
        }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/moderations") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "modr_123",
          model: "omni-moderation-latest",
          results: [{ flagged: false, categories: { violence: false }, category_scores: { violence: 0.001 } }],
        }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/shared-voices") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          voices: [{
            voice_id: "el_v_1",
            name: "Aria",
            description: "Warm narrator",
            preview_url: "https://cdn.example.com/aria.mp3",
            category: "narration",
            public_owner_id: "owner_1",
            accent: "american",
          }],
        }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/realtime/calls") {
        openaiVoiceCounter++;
        res.writeHead(201, {
          "Content-Type": "application/sdp",
          Location: `https://api.openai.com/v1/realtime/calls/rtc_mcp_${openaiVoiceCounter}`,
        });
        res.end("v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=answer\r\n");
        return;
      }
      if (req.method === "POST" && /^\/v1\/realtime\/calls\/rtc_mcp_\d+\/hangup$/.test(url.pathname)) {
        res.writeHead(200);
        res.end("");
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/workspace/webhooks") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ webhook_id: "wh_mcp_el", webhook_secret: "whsec_mcp_el" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/convai/tools") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "tool_mcp_el" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/convai/agents/create") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ agent_id: "el_agt_mcp" }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/convai/conversation/get-signed-url") {
        elevenCounter++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          signed_url: `wss://api.elevenlabs.io/v1/convai/conversation?conversation_id=conv_mcp_${elevenCounter}`,
          conversation_id: `conv_mcp_${elevenCounter}`,
        }));
        return;
      }

      res.writeHead(404);
      res.end(rawBuf.length ? "not found" : "not found");
    });
    const openSockets = new Set<Duplex>();
    upstream.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
      const key = req.headers["sec-websocket-key"];
      if (typeof key !== "string") {
        socket.destroy();
        return;
      }
      const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      openSockets.add(socket);
      socket.on("close", () => openSockets.delete(socket));
      socket.on("error", () => openSockets.delete(socket));
      socket.resume();
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      for (const s of openSockets) s.destroy();
      upstream.closeAllConnections();
      upstream.close();
    });
    const mockOrigin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

    const dir = mkdtempSync(join(tmpdir(), "camelrun-hosted-mcp-media-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const adminKey = "test-admin-secret-mcp-media";
    const origin = "https://mcp-media.test";
    const configPath = join(dir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "mcp-media-test",
      main: fileURLToPath(new URL("./fixtures/mcp-media-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET: adminKey,
        VAULT_SECRET: "test-vault-secret-mcp-media-32b!!",
        DEFAULT_MODEL: "mock/default",
        CAMELFS_URL: "http://127.0.0.1:9",
        OPENAI_API_KEY: "sk-test-openai-platform",
        ELEVENLABS_API_KEY: "sk-test-elevenlabs-platform",
        MEDIA_OPENAI_BASE_URL: `${mockOrigin}/v1`,
        VOICE_OPENAI_BASE_URL: `${mockOrigin}/v1`,
        VOICE_ELEVENLABS_BASE_URL: mockOrigin,
        VOICE_PUBLIC_URL: origin,
        AGENT_PRICE_ELEVENLABS_AGENTS_MINUTE_USD: "0.08",
        AGENT_PRICE_ELEVENLABS_LLM_MINUTE_USD: "0.001",
        AGENT_PRICE_ELEVENLABS_GEMINI_3_1_LLM_MINUTE_USD: "0.012",
        AGENT_PRICE_ELEVENLABS_HAIKU_LLM_MINUTE_USD: "0.003",
      },
      r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "mcp-media-test-bucket" }],
      services: [{ binding: "SVG_RENDERER", service: "mcp-media-test", entrypoint: "FakeSvgRenderer" }],
      ...agentBindings(),
    }));

    const worker = await unstable_startWorker({ config: configPath, dev: { persist: false, logLevel: "none" } });
    t.after(() => worker.dispose());
    const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;

    const funded = await CamelRun.createTenant({ baseUrl: origin, adminKey, name: "mcp-media-funded", initialCreditsUsd: 10, fetch: fetcher });
    const other = await CamelRun.createTenant({ baseUrl: origin, adminKey, name: "mcp-media-other", initialCreditsUsd: 5, fetch: fetcher });
    const broke = await CamelRun.createTenant({ baseUrl: origin, adminKey, name: "mcp-media-broke", initialCreditsUsd: 0, fetch: fetcher });

    let rpcId = 1;
    async function rpc(method: string, params: Record<string, unknown>, authToken = funded.apiKey) {
      const res = await worker.fetch(`${origin}/v2/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
          accept: MCP_ACCEPT,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
      });
      const text = await res.text();
      return { status: res.status, json: parseSseOrJson(text) };
    }

    async function call(name: string, args: Record<string, unknown>, authToken = funded.apiKey) {
      const res = await rpc("tools/call", { name, arguments: args }, authToken);
      assert.equal(res.status, 200, `${name} HTTP ${res.status}: ${JSON.stringify(res.json)}`);
      return parseMcpToolResult(res.json);
    }

    async function mintKey(name: string, scopes: string[], ownerKey = funded.apiKey): Promise<string> {
      const r = await worker.fetch(`${origin}/v2/tokens`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerKey}`, "content-type": "application/json" },
        body: JSON.stringify({ name, scopes }),
      });
      assert.equal(r.status, 201, await r.clone().text());
      return ((await r.json()) as { token: string }).token;
    }

    // Seed an OAuth access token + grant in MEDIA_BUCKET via test fixture helper
    const oauthAccessToken = `aro_${"a".repeat(32)}`;
    const oauthHash = createHash("sha256").update(oauthAccessToken).digest("hex");
    const grantId = "grant_mcp_media_1";
    const now = Date.now();
    const putR2 = async (key: string, val: unknown) => {
      const r = await worker.fetch(`${origin}/__test_r2/${encodeURIComponent(key)}`, {
        method: "PUT",
        body: JSON.stringify(val),
      });
      assert.equal(r.status, 200);
    };
    await putR2(`oauth/grants/${funded.tenantId}/${grantId}.json`, {
      grantId,
      tenantId: funded.tenantId,
      clientId: "mcp_client_1",
      clientName: "Test Client",
      clientKind: "other",
      scope: "agents mcp",
      email: "user@example.com",
      login: "user",
      provider: "github",
      resource: `${origin}/v2/mcp`,
      createdAt: now,
      usedAt: null,
      revokedAt: null,
    });
    await putR2(`oauth/tokens/${oauthHash}.json`, {
      kind: "access",
      tokenHash: oauthHash,
      tenantId: funded.tenantId,
      grantId,
      clientId: "mcp_client_1",
      clientKind: "other",
      scope: "agents mcp",
      resource: `${origin}/v2/mcp`,
      createdAt: now,
      expiresAt: now + 3600_000,
      usedAt: null,
      revokedAt: null,
    });

    // Create a test agent for voice calls
    const putAgent = await worker.fetch(`${origin}/v2/agents/voice-bot`, {
      method: "PUT",
      headers: { authorization: `Bearer ${funded.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/default" }),
    });
    assert.equal(putAgent.status, 201);
    const voiceAgent = (await putAgent.json()) as { id: string; key: string };

    // 1. tools/list checks (API key + OAuth)
    for (const tok of [funded.apiKey, oauthAccessToken]) {
      const listRes = await rpc("tools/list", {}, tok);
      assert.equal(listRes.status, 200);
      const tools = listRes.json.result.tools as Array<{
        name: string;
        annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
        inputSchema: { properties: Record<string, any> };
      }>;
      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      assert.equal(byName.get("voice_calls_read")?.annotations?.readOnlyHint, true);
      assert.equal(byName.get("voice_calls_read")?.annotations?.destructiveHint, false);
      assert.equal(byName.get("voice_calls_write")?.annotations?.readOnlyHint, false);
      assert.equal(byName.get("voice_calls_write")?.annotations?.destructiveHint, true);
      assert.equal(byName.get("media_read")?.annotations?.readOnlyHint, true);
      assert.equal(byName.get("media_read")?.annotations?.destructiveHint, false);
      assert.equal(byName.get("media_write")?.annotations?.readOnlyHint, false);
      assert.equal(byName.get("media_write")?.annotations?.destructiveHint, true);
      const mediaFields = byName.get("media_write")!.inputSchema.properties;
      assert.match(mediaFields.model.description, /gpt-transcribe for files/);
      assert.match(mediaFields.model.description, /gpt-4o-mini-tts for speech .*January 6, 2027/);
      assert.match(mediaFields.model.description, /gpt-image-2\.5-flare for images/);
      assert.match(mediaFields.language.description, /without timestamps or speaker labels/);
      assert.equal(byName.get("utilities_read")?.annotations?.readOnlyHint, true);
      assert.equal(byName.get("utilities_read")?.annotations?.destructiveHint, false);
      assert.equal(byName.get("utilities_run")?.annotations?.readOnlyHint, false);
      assert.equal(byName.get("utilities_run")?.annotations?.destructiveHint, false);
      // Verify utilities_run tool schema does not accept secret headers
      assert.match(byName.get("utilities_run")!.inputSchema.properties.model.description, /Default cloudflare\/clef-2/);
      const toolSchema = byName.get("utilities_run")!.inputSchema.properties.tools.items;
      assert.equal(toolSchema.properties.headers, undefined);
    }

    // 2. Voice calls lifecycle + confirm + isolation + pagination
    const vc1 = await call("voice_calls_write", {
      action: "create",
      agent: voiceAgent.key, // tests key resolution too
      provider: "elevenlabs",
      subject: "caller-1",
    });
    assert.equal(vc1.isError, false, vc1.text);
    assert.match(vc1.json.id, /^vc_/);
    assert.ok(vc1.json.connect?.signedUrl);

    const oldVoice = await call("voice_calls_write", {
      action: "create", agent: voiceAgent.id, provider: "openai", subject: "retired", model: "gpt-4o-realtime-preview", sdp: "v=0\r\n",
    });
    assert.equal(oldVoice.isError, true);
    assert.match(oldVoice.text, /realtime_model/);
    assert.equal(openaiVoiceCounter, 0);

    const vc2 = await call("voice_calls_write", {
      action: "create",
      agent: voiceAgent.id,
      provider: "openai",
      subject: "caller-2",
      sdp: "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=offer\r\n",
    });
    assert.equal(vc2.isError, false, vc2.text);
    assert.equal(vc2.json.model, "gpt-realtime-2.1");
    assert.ok(vc2.json.connect?.sdpAnswer);

    // List with cursor pagination & head key order
    const listPage1 = await call("voice_calls_read", { action: "list", limit: 1 });
    assert.equal(listPage1.isError, false, listPage1.text);
    assert.equal(listPage1.json.count, 1);
    assert.equal(listPage1.json.nextCursor, "1");
    const lKeys = Object.keys(listPage1.json);
    assert.ok(lKeys.indexOf("nextCursor") < lKeys.indexOf("calls"));

    const listPage2 = await call("voice_calls_read", { action: "list", limit: 1, cursor: listPage1.json.nextCursor });
    assert.equal(listPage2.isError, false, listPage2.text);
    assert.equal(listPage2.json.count, 1);
    assert.equal(listPage2.json.nextCursor, undefined);
    assert.notEqual(listPage1.json.calls[0].id, listPage2.json.calls[0].id);

    const badCursor = await call("voice_calls_read", { action: "list", cursor: "bad" });
    assert.equal(badCursor.isError, true);
    assert.match(badCursor.text, /invalid_cursor/);

    const gotVc1 = await call("voice_calls_read", { action: "get", id: vc1.json.id });
    assert.equal(gotVc1.isError, false);
    assert.equal(gotVc1.json.id, vc1.json.id);

    const updVc1 = await call("voice_calls_write", {
      action: "update",
      id: vc1.json.id,
      speakers: { spk_1: "Alice" },
      metadata: { ticket: "T-1" },
    });
    assert.equal(updVc1.isError, false, updVc1.text);
    assert.equal(updVc1.json.speakers.spk_1, "Alice");

    const trVc1 = await call("voice_calls_write", {
      action: "transcript",
      id: vc1.json.id,
      speaker: "spk_1",
      text: "Hello from MCP",
      seconds: 2,
    });
    assert.equal(trVc1.isError, false, trVc1.text);
    assert.equal(typeof trVc1.json.seq, "number");
    assert.ok(trVc1.json.seq >= 1);

    // End without confirm: true must fail
    const endUnconfirmed = await call("voice_calls_write", { action: "end", id: vc1.json.id });
    assert.equal(endUnconfirmed.isError, true);
    assert.match(endUnconfirmed.text, /confirmation_required/);

    const endConfirmed = await call("voice_calls_write", { action: "end", id: vc1.json.id, reason: "done", confirm: true });
    assert.equal(endConfirmed.isError, false, endConfirmed.text);
    assert.equal(endConfirmed.json.state, "ending");

    const endVc2 = await call("voice_calls_write", { action: "end", id: vc2.json.id, confirm: true });
    assert.equal(endVc2.isError, false, endVc2.text);
    assert.equal(endVc2.json.state, "ended");

    const endedList = await call("voice_calls_read", { action: "list", state: "ended" });
    assert.equal(endedList.isError, false);
    assert.ok(endedList.json.calls.some((c: any) => c.id === vc2.json.id));

    // Cross-tenant voice isolation
    const foreignVoice = await call("voice_calls_read", { action: "get", id: vc1.json.id }, other.apiKey);
    assert.equal(foreignVoice.isError, true);
    assert.match(foreignVoice.text, /voice_call_not_found/);

    // 3. Media actions (voices, upload, get, moderate, generate+edit, speech, transcribe, render_svg, delete)
    const builtinVoices = await call("media_read", { action: "search_voices", provider: "openai", limit: 3 });
    assert.equal(builtinVoices.isError, false, builtinVoices.text);
    assert.equal(builtinVoices.json.count, 3);
    assert.equal(builtinVoices.json.nextCursor, "3");

    const elVoices = await call("media_read", { action: "search_voices", provider: "elevenlabs", q: "aria" });
    assert.equal(elVoices.isError, false, elVoices.text);
    assert.equal(elVoices.json.voices[0].id, "el_v_1");

    const uploaded = await call("media_write", { action: "upload_media", data: PNG_1X1_B64, contentType: "image/png" });
    assert.equal(uploaded.isError, false, uploaded.text);
    assert.match(uploaded.json.mediaId, /^img_/);
    assert.ok(String(uploaded.json.url).includes("sig="));
    assert.equal(uploaded.json.data, undefined);
    const dlUploaded = await worker.fetch(uploaded.json.url);
    assert.equal(dlUploaded.status, 200);
    assert.deepEqual(new Uint8Array(await dlUploaded.arrayBuffer()), PNG_1X1_BYTES);

    const mediaMeta = await call("media_read", { action: "get_media", id: uploaded.json.mediaId });
    assert.equal(mediaMeta.isError, false, mediaMeta.text);
    assert.equal(mediaMeta.json.mediaId, uploaded.json.mediaId);
    assert.ok(String(mediaMeta.json.url).includes("sig="));

    const foreignMediaMeta = await call("media_read", { action: "get_media", id: uploaded.json.mediaId }, other.apiKey);
    assert.equal(foreignMediaMeta.isError, true);
    assert.match(foreignMediaMeta.text, /media_not_found/);

    const modById = await call("media_read", { action: "moderate_image", mediaId: uploaded.json.mediaId });
    assert.equal(modById.isError, false, modById.text);
    assert.equal(modById.json.flagged, false);

    const modInline = await call("media_read", { action: "moderate_image", data: PNG_1X1_B64, contentType: "image/png" });
    assert.equal(modInline.isError, false, modInline.text);
    assert.equal(modInline.json.id, "modr_123");

    const retiredImage = await call("media_write", { action: "generate_image", model: "gpt-image-1.5", prompt: "draw a camel" });
    assert.equal(retiredImage.isError, true);
    assert.match(retiredImage.text, /image_model_unsupported/);
    assert.match(retiredImage.text, /gpt-image-2\.5-flare/);

    const genImg = await call("media_write", {
      action: "generate_image",
      prompt: "draw a camel",
      images: [{ mediaId: uploaded.json.mediaId }],
    });
    assert.equal(genImg.isError, false, genImg.text);
    assert.match(genImg.json.mediaId, /^img_/);
    assert.equal(genImg.json.b64_json, undefined);
    assert.equal(genImg.json.data, undefined);

    const speechRes = await call("media_write", { action: "speech", input: "Hello camelRun", voice: "alloy", format: "mp3" });
    assert.equal(speechRes.isError, false, speechRes.text);
    assert.equal(speechRes.json.model, "gpt-4o-mini-tts");
    assert.equal(speechRes.json.voice, "alloy");
    assert.equal(speechRes.json.contentType, "audio/mpeg");
    assert.match(speechRes.json.mediaId, /^tts_/);
    assert.ok(String(speechRes.json.path).startsWith(`/v2/media/${speechRes.json.mediaId}?`));
    assert.equal(speechRes.json.audioBase64, undefined);
    // Unauth bare /v2/media/tts_* fails 401; signed URL downloads MP3
    assert.equal((await worker.fetch(`${origin}/v2/media/${speechRes.json.mediaId}`)).status, 401);
    const dlSpeech = await worker.fetch(speechRes.json.url);
    assert.equal(dlSpeech.status, 200);
    assert.deepEqual(new Uint8Array(await dlSpeech.arrayBuffer()), MP3_BYTES);

    const speechMeta = await call("media_read", { action: "get_media", id: speechRes.json.mediaId });
    assert.equal(speechMeta.isError, false, speechMeta.text);
    assert.equal(speechMeta.json.mediaId, speechRes.json.mediaId);

    const trInline = await call("media_write", {
      action: "transcribe",
      audioBase64: SAMPLE_AUDIO_B64,
      filename: "sample.wav",
    });
    assert.equal(trInline.isError, false, trInline.text);
    assert.equal(trInline.json.text, "hello from a file");

    const trById = await call("media_write", { action: "transcribe", mediaId: speechRes.json.mediaId });
    assert.equal(trById.isError, false, trById.text);
    assert.equal(trById.json.text, "hello from a file");
    for (const result of [trInline, trById]) {
      assert.equal(result.json.model, "gpt-transcribe");
      assert.equal(result.json.language, "en");
      assert.equal(result.json.durationSeconds, 15);
      assert.equal(result.json.costUsd, 0.001125);
    }
    const realtime = await call("media_write", { action: "speech", input: "Hi", model: "gpt-realtime-2.1-mini" });
    assert.equal(realtime.isError, true);
    assert.match(realtime.text, /voice\/calls/);

    const renderedSvg = await call("media_write", {
      action: "render_svg",
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1" data-fallback="1"/>',
    });
    assert.equal(renderedSvg.isError, false, renderedSvg.text);
    assert.match(renderedSvg.json.mediaId, /^img_/);
    assert.equal(renderedSvg.json.data, undefined);
    assert.deepEqual(renderedSvg.json.fallbackScripts, ["arabic"]);
    const dlRendered = await worker.fetch(renderedSvg.json.url);
    assert.equal(dlRendered.status, 200);
    assert.deepEqual(new Uint8Array(await dlRendered.arrayBuffer()), PNG_1X1_BYTES);

    // delete_media: confirm check + cross-tenant + deletes both img_* and tts_*
    const delNoConfirm = await call("media_write", { action: "delete_media", id: uploaded.json.mediaId });
    assert.equal(delNoConfirm.isError, true);
    assert.match(delNoConfirm.text, /confirmation_required/);

    const delForeign = await call("media_write", { action: "delete_media", id: uploaded.json.mediaId, confirm: true }, other.apiKey);
    assert.equal(delForeign.isError, true);
    assert.match(delForeign.text, /media_not_found/);

    const delImg = await call("media_write", { action: "delete_media", id: uploaded.json.mediaId, confirm: true });
    assert.equal(delImg.isError, false, delImg.text);
    assert.equal(delImg.json.deleted, true);

    const delSpeech = await call("media_write", { action: "delete_media", id: speechRes.json.mediaId, confirm: true });
    assert.equal(delSpeech.isError, false, delSpeech.text);
    assert.equal(delSpeech.json.deleted, true);

    // 4. Utilities (presets, translate_dockerfile, run_stateless, classify_decision)
    const presets1 = await call("utilities_read", { action: "list_presets", limit: 1 });
    assert.equal(presets1.isError, false, presets1.text);
    assert.equal(presets1.json.count, 1);
    assert.equal(presets1.json.nextCursor, "1");
    assert.equal(presets1.json.presets[0].instructions, undefined);

    const presets2 = await call("utilities_read", { action: "list_presets", limit: 1, cursor: "1", detail: true });
    assert.equal(presets2.isError, false);
    assert.equal(presets2.json.count, 1);
    assert.ok(typeof presets2.json.presets[0].instructions === "string");

    const onePreset = await call("utilities_read", { action: "get_preset", scope: "camelrun", name: "coder" });
    assert.equal(onePreset.isError, false);
    assert.equal(onePreset.json.slug, "camelrun/coder");

    const missingPreset = await call("utilities_read", { action: "get_preset", slug: "camelrun/nope" });
    assert.equal(missingPreset.isError, true);
    assert.match(missingPreset.text, /preset_not_found/);

    const translated = await call("utilities_read", {
      action: "translate_dockerfile",
      dockerfile: "FROM python:3.12-slim\nRUN apt-get update && apt-get install -y graphviz && pip install requests==2.32.3\nENV APP_MODE=test\nEXPOSE 8080\n",
    });
    assert.equal(translated.isError, false, translated.text);
    assert.deepEqual(translated.json.sandbox?.packages, { system: ["graphviz"], pip: ["requests==2.32.3"] });
    assert.ok(Array.isArray(translated.json.ignored));

    const statelessOk = await call("utilities_run", {
      action: "run_stateless",
      model: "mock/default",
      input: "Say hello",
      outputSchema: { type: "object", properties: { greeting: { type: "string" } }, required: ["greeting"], additionalProperties: false },
    });
    assert.equal(statelessOk.isError, false, statelessOk.text);
    assert.equal(statelessOk.json.status, "completed");
    assert.ok(statelessOk.json.output && typeof statelessOk.json.output.greeting === "string");

    const statelessQueueOk = await call("utilities_run", {
      action: "run_stateless",
      model: "mock/default",
      input: "hi",
      admission: "queue",
    });
    assert.equal(statelessQueueOk.isError, false, statelessQueueOk.text);
    assert.equal(statelessQueueOk.json.status, "completed");
    assert.match(String(statelessQueueOk.json.text ?? ""), /hi/);

    const owner = new CamelRun({ baseUrl: origin, apiKey: funded.apiKey, fetch: fetcher });
    t.after(() => owner.close());
    const originalLimit = (await owner.me()).busyAgents.limit;
    const setLimit = async (concurrencyLimit: number) => {
      const res = await worker.fetch(`${origin}/v2/admin/ops/account`, {
        method: "PATCH",
        headers: { "X-Admin-Key": adminKey, "X-Ops-Viewer": "ops@camelai.com", "Content-Type": "application/json" },
        body: JSON.stringify({ tenantId: funded.tenantId, concurrencyLimit }),
      });
      assert.equal(res.status, 200, await res.text());
    };
    const waitForBusy = async (queued: number) => {
      const deadline = Date.now() + 3_000;
      for (;;) {
        const busy = (await owner.me()).busyAgents;
        assert.equal(busy.limit, 1);
        if (busy.active === 1 && busy.queued === queued) return;
        assert.ok(Date.now() < deadline, `expected one active and ${queued} queued, saw ${JSON.stringify(busy)}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    await setLimit(1);
    try {
      const slow = call("utilities_run", { action: "run_stateless", model: "mock/default", input: "[DELAY:600] sat-holder" });
      await waitForBusy(0);
      let queuedDone = false;
      const pending = call("utilities_run", {
        action: "run_stateless", model: "mock/default", input: "sat-ok", admission: "queue",
      }).finally(() => { queuedDone = true; });
      await waitForBusy(1);
      assert.equal(queuedDone, false);
      const [holder, follower] = await Promise.all([slow, pending]);
      assert.equal(holder.isError, false, holder.text);
      assert.equal(holder.json.status, "completed");
      assert.equal(follower.isError, false, follower.text);
      assert.equal(follower.json.status, "completed");
      assert.match(follower.json.text, /sat-ok/);
    } finally {
      await setLimit(originalLimit);
    }

    const statelessBadQueue = await call("utilities_run", {
      action: "run_stateless",
      model: "mock/default",
      input: "hi",
      admission: "bogus",
    });
    assert.equal(statelessBadQueue.isError, true);
    assert.match(statelessBadQueue.text, /admission/);

    const statelessSpendZero = await call("utilities_run", {
      action: "run_stateless",
      model: "mock/default",
      input: "hi",
      spendLimitUsd: 0,
    });
    assert.equal(statelessSpendZero.isError, true);
    assert.match(statelessSpendZero.text, /402 \(spend_limit_exceeded\)/);

    const statelessSecretRejected = await call("utilities_run", {
      action: "run_stateless",
      model: "mock/default",
      input: "hi",
      tools: [{ name: "t", url: "https://example.com/hook", headers: { Authorization: "Bearer secret" } }],
    });
    assert.equal(statelessSecretRejected.isError, true);

    const decLegacy = await call("utilities_run", {
      action: "classify_decision",
      model: "mock/default",
      input: "I want a refund",
      choices: ["billing", "support"],
    });
    assert.equal(decLegacy.isError, false, decLegacy.text);
    assert.ok(["billing", "support"].includes(decLegacy.json.choice));

    const decStructured = await call("utilities_run", {
      action: "classify_decision",
      model: "mock/default",
      state: "Customer asked about invoice",
      questions: { q1: { type: "noul", instructions: "Is this billing?" } },
    });
    assert.equal(decStructured.isError, false, decStructured.text);
    assert.ok(decStructured.json.answers?.q1);

    const decBatch = await call("utilities_run", {
      action: "classify_decision",
      model: "mock/default",
      items: [{ state: "Item 1", questions: { q1: { type: "noul", instructions: "Pass?" } } }],
    });
    assert.equal(decBatch.isError, false, decBatch.text);
    assert.equal(decBatch.json.results?.length, 1);

    // 5. Funding guards ($0 balance on platform models/calls -> 402 insufficient_credits)
    const brokeAgentPut = await worker.fetch(`${origin}/v2/agents/broke-bot`, {
      method: "PUT",
      headers: { authorization: `Bearer ${broke.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/default" }),
    });
    assert.equal(brokeAgentPut.status, 201);
    const brokeAgent = (await brokeAgentPut.json()) as { id: string };

    for (const [toolName, toolArgs] of [
      ["voice_calls_write", { action: "create", agent: brokeAgent.id, provider: "elevenlabs", subject: "s" }],
      ["media_write", { action: "speech", input: "hello" }],
      ["media_write", { action: "transcribe", audioBase64: SAMPLE_AUDIO_B64 }],
      ["media_write", { action: "generate_image", prompt: "camel" }],
      ["utilities_run", { action: "run_stateless", model: "azure/gpt-6-luna", input: "hello" }],
      ["utilities_run", { action: "classify_decision", model: "openai/gpt-4o-mini", input: "hi", choices: ["a", "b"] }],
    ] as const) {
      const denied = await call(toolName, toolArgs as Record<string, unknown>, broke.apiKey);
      assert.equal(denied.isError, true, `$0 balance should fail on ${toolName}`);
      assert.match(denied.text, /402 \(insufficient_credits\)/, `${toolName}: ${denied.text}`);
    }

    // 6. E2E bounded reply (>50 KB response from transcribe + run_stateless -> valid JSON <= 40 KB)
    nextTranscriptText = "W".repeat(55_000);
    const bigTr = await call("media_write", { action: "transcribe", audioBase64: SAMPLE_AUDIO_B64 });
    assert.equal(bigTr.isError, false, bigTr.text);
    assert.ok(Buffer.byteLength(bigTr.text, "utf8") <= MAX_MEDIA_REPLY_BYTES);
    assert.ok(bigTr.json.truncated?.text);

    // 7. Scoped API key & OAuth parity matrix
    const agentsOnlyKey = await mintKey("agents-only", ["agents"]);
    const mcpOnlyKey = await mintKey("mcp-only", ["mcp"]);
    const voiceReadKey = await mintKey("mcp-voice-read", ["mcp", "voice:read"]);
    const agentWriteOnlyKey = await mintKey("mcp-agent-write", ["mcp", "agent:write"]);
    const agentRunOnlyKey = await mintKey("mcp-agent-run", ["mcp", "agent:run"]);

    // Allowed with narrow scopes matching REST
    assert.equal((await call("voice_calls_read", { action: "list" }, voiceReadKey)).isError, false);
    assert.equal((await call("voice_calls_read", { action: "list" }, agentsOnlyKey)).isError, false);
    assert.equal((await call("media_read", { action: "get_media", id: genImg.json.mediaId }, mcpOnlyKey)).isError, false);
    assert.equal((await call("utilities_read", { action: "list_presets" }, agentsOnlyKey)).isError, false);
    assert.equal((await call("utilities_read", { action: "translate_dockerfile", dockerfile: "FROM alpine:3.20" }, agentWriteOnlyKey)).isError, false);
    assert.equal((await call("utilities_run", { action: "classify_decision", model: "mock/default", input: "hi", choices: ["a", "b"] }, agentRunOnlyKey)).isError, false);

    // Denied when lacking REST scope
    for (const [tok, toolName, toolArgs] of [
      [mcpOnlyKey, "voice_calls_read", { action: "list" }],
      [mcpOnlyKey, "voice_calls_write", { action: "create", agent: voiceAgent.id, provider: "elevenlabs", subject: "s" }],
      [mcpOnlyKey, "media_read", { action: "search_voices", provider: "openai" }],
      [mcpOnlyKey, "media_read", { action: "moderate_image", data: PNG_1X1_B64 }],
      [mcpOnlyKey, "media_write", { action: "speech", input: "hi" }],
      [agentsOnlyKey, "media_write", { action: "upload_media", data: PNG_1X1_B64 }],
      [agentWriteOnlyKey, "utilities_read", { action: "list_presets" }],
      [mcpOnlyKey, "utilities_run", { action: "run_stateless", model: "mock/default", input: "hi" }],
    ] as const) {
      const res = await call(toolName, toolArgs as Record<string, unknown>, tok);
      assert.equal(res.isError, true, `${toolName} should deny narrow key`);
      assert.match(res.text, /403 \(forbidden\)|Missing required scope/i);
    }

    // OAuth token (aro_...) allowed across all 6 tools
    assert.equal((await call("voice_calls_read", { action: "list" }, oauthAccessToken)).isError, false);
    assert.equal((await call("media_read", { action: "search_voices", provider: "openai" }, oauthAccessToken)).isError, false);
    assert.equal((await call("utilities_read", { action: "get_preset", slug: "camelrun/coder" }, oauthAccessToken)).isError, false);
    assert.equal((await call("utilities_run", { action: "run_stateless", model: "mock/default", input: "oauth ok" }, oauthAccessToken)).isError, false);
    const oauthVc = await call("voice_calls_write", {
      action: "create",
      agent: voiceAgent.id,
      provider: "elevenlabs",
      subject: "oauth-user",
    }, oauthAccessToken);
    assert.equal(oauthVc.isError, false, oauthVc.text);
    assert.equal((await call("voice_calls_write", { action: "end", id: oauthVc.json.id }, oauthAccessToken)).isError, true);
    assert.equal((await call("voice_calls_write", { action: "end", id: oauthVc.json.id, confirm: true }, oauthAccessToken)).isError, false);
    const oauthUpload = await call("media_write", { action: "upload_media", data: PNG_1X1_B64, contentType: "image/png" }, oauthAccessToken);
    assert.equal(oauthUpload.isError, false, oauthUpload.text);
    assert.equal((await call("media_write", { action: "delete_media", id: oauthUpload.json.mediaId }, oauthAccessToken)).isError, true);
    assert.equal((await call("media_write", { action: "delete_media", id: oauthUpload.json.mediaId, confirm: true }, oauthAccessToken)).isError, false);
  });
});
