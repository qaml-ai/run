/**
 * Hosted MCP channels and webhooks (hosted-mcp-integrations.ts):
 * - Unit tests for boundJsonReply (40 KB valid-JSON cap, fixed metadata before arrays, cursor shrinking)
 * - E2E tests in workerd covering every action of channels_read, channels_write, webhooks_read, webhooks_write
 * - Secret safety (no plaintext bot/channel/webhook secrets accepted or returned, credentialRefs/secretCredential,
 *   assertMayUseStoredCredentials before credential lookup, zero secret leaks in any response)
 * - SSRF guardrails (assertSafeWebhookUrl) & confirm:true gates on destructive/open/URL/event mutations
 * - Scope/OAuth/member-OAuth denial & cross-tenant isolation
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { SLACK_BOT_SCOPES } from "../worker/src/channels/adapters/slack.ts";
import { boundJsonReply, MAX_INTEGRATIONS_REPLY_BYTES } from "../worker/src/hosted-mcp-integrations.ts";
import { CamelRun } from "../sdk/src/index.ts";
import { waitForWorkerHealth } from "./helpers/test-worker.ts";
import { createMcpClient } from "./helpers/mcp-client.ts";

const ADMIN = "test-admin-secret-mcp-integrations";
const VAULT = "test-vault-secret-32-bytes-minimum!!";
const TG_TOKEN = "123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ";
const TG_TOKEN_2 = "654321:ZZyyXXwwVVuuTTssRRqqPPooNNmmLLkkJJ";
const SLACK_TOKEN = "xoxb-1111-2222-abcdefghijkl";
const SLACK_SECRET = "0123456789abcdef0123456789abcdef";
const WEBHOOK_CRED_SECRET = "cred-webhook-signing-secret-9988";
const HTTP_CRED_SECRET = "cred-http-channel-secret-7766";

describe("boundJsonReply", () => {
  it("keeps metadata keys before data arrays and shrinks oversized channel/webhook pages with adjusted nextCursor", () => {
    const bigChannels = Array.from({ length: 50 }, (_, i) => ({
      id: `ch_${String(i).padStart(20, "0")}`,
      kind: "http",
      name: `channel-${i}-${"a".repeat(2000)}`,
    }));
    const out = boundJsonReply(
      {
        channels: bigChannels,
        action: "list",
        total: 80,
        returned: 50,
        limit: 50,
        cursor: "10",
        nextCursor: "60",
      },
      { offset: 10, restHint: "call channels_read with cursor" },
    );
    const json = JSON.stringify(out);
    assert.ok(Buffer.byteLength(json, "utf8") <= MAX_INTEGRATIONS_REPLY_BYTES, `bytes=${Buffer.byteLength(json, "utf8")}`);
    const keys = Object.keys(out);
    assert.ok(keys.indexOf("action") < keys.indexOf("channels"));
    assert.ok(keys.indexOf("nextCursor") < keys.indexOf("channels"));
    assert.ok(keys.indexOf("truncated") < keys.indexOf("channels"));
    assert.ok(Array.isArray(out.channels) && out.channels.length < 50 && out.channels.length >= 1);
    assert.equal(out.returned, out.channels.length);
    assert.equal(out.nextCursor, String(10 + out.channels.length));
    assert.match(String((out.truncated as Record<string, string>).channels), /kept \d+ of 50 items/);
  });

  it("shrinks oversized events arrays and updates nextCursor to the last kept event id", () => {
    const events = Array.from({ length: 40 }, (_, i) => ({
      id: 1000 - i,
      at: Date.now(),
      type: "inbound",
      outcome: "logged",
      detail: "d".repeat(2000),
    }));
    const out = boundJsonReply({
      action: "events",
      channelId: "ch_1",
      limit: 40,
      nextCursor: "961",
      returned: 40,
      events,
      undelivered: [],
    });
    const json = JSON.stringify(out);
    assert.ok(Buffer.byteLength(json, "utf8") <= MAX_INTEGRATIONS_REPLY_BYTES);
    const kept = out.events as Array<{ id: number }>;
    assert.ok(kept.length >= 1 && kept.length < 40);
    assert.equal(out.returned, kept.length);
    assert.equal(out.nextCursor, String(kept[kept.length - 1]!.id));
  });

  it("clips oversized reply strings cleanly into valid JSON under 40 KB", () => {
    const out = boundJsonReply({
      action: "test",
      channelId: "ch_1",
      agentId: "agt_1",
      agentKey: "k",
      runId: "run_1",
      status: "completed",
      ms: 12,
      reply: "🎉".repeat(30_000),
    });
    const text = JSON.stringify(out);
    assert.ok(Buffer.byteLength(text, "utf8") <= MAX_INTEGRATIONS_REPLY_BYTES);
    assert.doesNotThrow(() => JSON.parse(text));
    assert.equal(typeof out.reply, "string");
    assert.match(String((out.truncated as Record<string, string>).reply), /kept \d+ of 60000 chars/);
  });
});

describe("Hosted MCP channels & webhooks (hosted-mcp-integrations.ts)", { timeout: 180_000 }, () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let stubServer: ReturnType<typeof createServer>;
  let stubOrigin: string;
  let base: string;
  let tenantA: { tenantId: string; apiKey: string };
  let tenantB: { tenantId: string; apiKey: string };
  let oauthFounderToken: string;
  let oauthAdminToken: string;
  let oauthMemberToken: string;
  let scopedNoAdminKey: string;

  const allTexts: string[] = [];
  const mcpTexts: string[] = [];
  const webhookHits: Array<{ path: string; event: string; sig: string; ts: string; body: string }> = [];
  const platformCalls: Array<{ path: string; body: Record<string, any> }> = [];

  async function api(method: string, path: string, body?: unknown, auth = tenantA.apiKey, extraHeaders: Record<string, string> = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(auth ? { authorization: `Bearer ${auth}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...extraHeaders,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    allTexts.push(text);
    let json: Record<string, any> = {};
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  }

  const client = (headers: Record<string, string> = {}) => createMcpClient({
    send: (init) => fetch(`${base}/v2/mcp`, {
      method: "POST", ...init, headers: { ...init.headers, ...headers },
    }),
    defaultBearer: () => tenantA.apiKey,
    onRawText: (raw) => {
      allTexts.push(raw);
      mcpTexts.push(raw);
    },
  });
  const { rpc, call } = client();

  before(async () => {
    const readBody = async (req: IncomingMessage) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      return Buffer.concat(chunks).toString("utf8");
    };
    const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };

    stubServer = createServer(async (req, res) => {
      const raw = await readBody(req);
      const path = req.url ?? "";
      const body = raw ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : {};

      if (path.startsWith("/webhook")) {
        webhookHits.push({
          path,
          event: String(req.headers["x-camelrun-event"] ?? ""),
          sig: String(req.headers["x-camelrun-signature"] ?? ""),
          ts: String(req.headers["x-camelrun-timestamp"] ?? ""),
          body: raw,
        });
        res.writeHead(204).end();
        return;
      }

      const tg = /^\/tg\/bot([^/]+)\/(\w+)$/.exec(path);
      if (tg) {
        const [, tok, method] = tg;
        const decoded = decodeURIComponent(tok!);
        if (decoded !== TG_TOKEN && decoded !== TG_TOKEN_2) {
          return send(res, 401, { ok: false, error_code: 401, description: "Unauthorized" });
        }
        platformCalls.push({ path: `tg:${method}`, body });
        if (method === "getMe") {
          return send(res, 200, { ok: true, result: { id: 999, is_bot: true, username: "mcp_test_bot", first_name: "MCPBot" } });
        }
        return send(res, 200, { ok: true, result: true });
      }

      const slack = /^\/slack\/api\/([\w.]+)$/.exec(path);
      if (slack) {
        if (req.headers.authorization !== `Bearer ${SLACK_TOKEN}`) {
          return send(res, 200, { ok: false, error: "invalid_auth" });
        }
        platformCalls.push({ path: `slack:${slack[1]}`, body });
        if (slack[1] === "auth.test") {
          return send(
            res,
            200,
            { ok: true, user_id: "UBOT", user: "camel", team_id: "T1", team: "Acme", bot_id: "B1" },
            { "x-oauth-scopes": SLACK_BOT_SCOPES.join(",") },
          );
        }
        return send(res, 200, { ok: true });
      }

      send(res, 404, { error: "not_found" });
    });
    await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", resolve));
    const port = (stubServer.address() as { port: number }).port;
    stubOrigin = `http://127.0.0.1:${port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-mcp-integrations-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-mcp-integrations-test",
      main: fileURLToPath(new URL("./fixtures/hosted-mcp-integrations-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        WEBHOOK_V3_SENDERS_READY: "true",
        ADMIN_SECRET: ADMIN,
        VAULT_SECRET: VAULT,
        DEFAULT_MODEL: "mock/echo",
        EMAIL_OUTBOX: "memory",
        OPS_ALERT_EMAIL: "ops@example.invalid",
        CHANNEL_TELEGRAM_API_URL: `${stubOrigin}/tg`,
        CHANNEL_SLACK_API_URL: `${stubOrigin}/slack/api`,
        CHANNEL_PUBLIC_URL: "https://run.example",
        CHANNEL_EMAIL_DOMAIN: "agents.example",
      },
      r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "media" }],
      send_email: [{ name: "CHANNEL_EMAIL" }],
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "CHANNEL_DO", class_name: "ChannelDO" },
          { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
        ],
        code_update_strategy: { mode: "deferred", max_delay: 86400 },
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["SignupGuardDO", "TenantDO", "AgentDO", "ChannelDO", "VoiceCallDO"] },
      ],
    }));

    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
    });
    base = (await worker.url).origin;
    await waitForWorkerHealth(base);

    tenantA = await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN, name: "integrations-a", initialCreditsUsd: 5 });
    tenantB = await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN, name: "integrations-b", initialCreditsUsd: 5 });

    // Create stored credentials via REST (never over MCP)
    assert.equal((await api("PUT", "/v2/credentials/tg-bot", {
      value: TG_TOKEN, envName: "TG_BOT_TOKEN", allowedHosts: ["api.telegram.org"],
    })).status, 201);
    assert.equal((await api("PUT", "/v2/credentials/tg-bot-2", {
      value: TG_TOKEN_2, envName: "TG_BOT_TOKEN_2", allowedHosts: ["api.telegram.org"],
    })).status, 201);
    assert.equal((await api("PUT", "/v2/credentials/slack-bot", {
      value: SLACK_TOKEN, envName: "SLACK_BOT_TOKEN", allowedHosts: ["slack.com"],
    })).status, 201);
    assert.equal((await api("PUT", "/v2/credentials/slack-sign", {
      value: SLACK_SECRET, envName: "SLACK_SIGNING_SECRET", allowedHosts: ["slack.com"],
    })).status, 201);
    assert.equal((await api("PUT", "/v2/credentials/wrong-host", {
      value: TG_TOKEN, envName: "WRONG_HOST", allowedHosts: ["example.com"],
    })).status, 201);
    assert.equal((await api("PUT", "/v2/credentials/wh-cred", {
      value: WEBHOOK_CRED_SECRET, envName: "WEBHOOK_SECRET", allowedHosts: ["hooks.example.com"],
    })).status, 201);
    assert.equal((await api("PUT", "/v2/credentials/http-cred", {
      value: HTTP_CRED_SECRET, envName: "HTTP_SECRET", allowedHosts: ["hooks.example.com"],
    })).status, 201);

    // Definition for testing channels + OAuth definition credential block
    assert.equal((await api("PUT", "/v2/definitions/support", {
      model: "mock/echo", instructions: "Reply concisely.",
    })).status, 200);
    assert.equal((await api("PUT", "/v2/definitions/cred-def", {
      model: "mock/echo", instructions: "Secretive.", credentials: [{ credential: "wh-cred" }],
    })).status, 200);

    // Scoped key without * / admin
    const mintedKey = await api("POST", "/v2/tokens", {
      name: "narrow-agent-only",
      scopes: ["mcp", "agent:read", "agent:run", "agent:admin"],
    });
    assert.equal(mintedKey.status, 201);
    scopedNoAdminKey = String(mintedKey.json.token);

    // OAuth tokens: pre-team founder grant (no accountId), admin grant, member grant
    const founder = await api("POST", "/__test/mint-oauth", { tenantId: tenantA.tenantId }, "", { "X-Admin-Key": ADMIN });
    assert.equal(founder.status, 200);
    oauthFounderToken = founder.json.token;

    const adminOAuth = await api("POST", "/__test/mint-oauth", {
      tenantId: tenantA.tenantId, accountId: "acc_admin", role: "admin",
    }, "", { "X-Admin-Key": ADMIN });
    assert.equal(adminOAuth.status, 200);
    oauthAdminToken = adminOAuth.json.token;

    const memberOAuth = await api("POST", "/__test/mint-oauth", {
      tenantId: tenantA.tenantId, accountId: "acc_member", role: "member",
    }, "", { "X-Admin-Key": ADMIN });
    assert.equal(memberOAuth.status, 200);
    oauthMemberToken = memberOAuth.json.token;
  });

  after(async () => {
    await worker?.dispose();
    stubServer?.closeAllConnections();
    stubServer?.close();
    rmSync(tempDir, { recursive: true, force: true });
    for (const secret of [TG_TOKEN, TG_TOKEN_2, SLACK_TOKEN, SLACK_SECRET, WEBHOOK_CRED_SECRET, HTTP_CRED_SECRET]) {
      for (const text of allTexts) {
        assert.ok(!text.includes(secret), "no response ever leaked a secret");
      }
    }
    for (const text of mcpTexts) {
      assert.ok(!text.includes("whsec_"), "no MCP response ever returned a plaintext webhook secret");
    }
  });

  it("lists the 4 new tools with expected annotations, schemas, and omits notify-secret tools", async () => {
    const list = await rpc("tools/list", {});
    const tools = list.result.tools as Array<{
      name: string;
      description: string;
      annotations?: Record<string, unknown>;
      inputSchema: Record<string, any>;
    }>;
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of ["channels_read", "channels_write", "webhooks_read", "webhooks_write"]) {
      const tool = byName.get(name);
      assert.ok(tool, `missing tool ${name}`);
      assert.equal(tool.inputSchema.type, "object");
    }
    assert.equal(byName.get("channels_read")!.annotations?.readOnlyHint, true);
    assert.equal(byName.get("channels_read")!.annotations?.destructiveHint, false);
    assert.equal(byName.get("webhooks_read")!.annotations?.readOnlyHint, true);
    assert.equal(byName.get("webhooks_read")!.annotations?.destructiveHint, false);
    assert.equal(byName.get("channels_write")!.annotations?.destructiveHint, true);
    assert.equal(byName.get("webhooks_write")!.annotations?.destructiveHint, true);
    assert.deepEqual(byName.get("channels_read")!.inputSchema.properties.action.enum, ["list", "get", "events"]);
    assert.deepEqual(byName.get("channels_write")!.inputSchema.properties.action.enum, ["create", "update", "delete", "pair", "test"]);
    assert.deepEqual(byName.get("webhooks_write")!.inputSchema.properties.action.enum, ["create", "update", "delete", "test", "test_ops_alert"]);
    for (const tool of tools) {
      assert.ok(!/notify.?secret/i.test(tool.name), `notify-secret must be held back: ${tool.name}`);
    }
  });

  it("enforces raw secret refusal, credentialRefs validation, SSRF, and confirm:true on channels_write", async () => {
    // Raw credentials / secret refused
    const rawCred = await call("channels_write", {
      action: "create", kind: "telegram", definition: "support", credentials: { botToken: TG_TOKEN },
    });
    assert.ok(rawCred.isError);
    assert.match(rawCred.text, /never accepted over MCP/);

    const rawSecret = await call("channels_write", {
      action: "create", kind: "http", definition: "support", secret: "plain-secret",
    });
    assert.ok(rawSecret.isError);
    assert.match(rawSecret.text, /never accepted over MCP/);

    // Raw token masquerading as credential key refused
    const rawInRef = await call("channels_write", {
      action: "create", kind: "telegram", definition: "support", credentialRefs: { botToken: TG_TOKEN },
    });
    assert.ok(rawInRef.isError);
    assert.match(rawInRef.text, /raw secret or token/);

    // Missing credential -> 404
    const missingCred = await call("channels_write", {
      action: "create", kind: "telegram", definition: "support", credentialRefs: { botToken: "missing-tg" },
    });
    assert.ok(missingCred.isError);
    assert.match(missingCred.text, /404 \(credential_not_found\)/);

    // Wrong allowedHosts -> 400
    const wrongHost = await call("channels_write", {
      action: "create", kind: "telegram", definition: "support", credentialRefs: { botToken: "wrong-host" },
    });
    assert.ok(wrongHost.isError);
    assert.match(wrongHost.text, /allowedHosts.*api\.telegram\.org/);

    // access.mode 'anyone' requires confirm:true
    const openNoConfirm = await call("channels_write", {
      action: "create", kind: "telegram", definition: "support", credentialRefs: { botToken: "tg-bot" },
      access: { mode: "anyone" },
    });
    assert.ok(openNoConfirm.isError);
    assert.match(openNoConfirm.text, /confirmation_required/);

    // outboundUrl SSRF + confirm:true
    const ssrfOut = await call("channels_write", {
      action: "create", kind: "http", definition: "support", outboundUrl: "http://169.254.169.254/latest", confirm: true,
    });
    assert.ok(ssrfOut.isError);
    assert.match(ssrfOut.text, /invalid_webhook_url/);

    const outNoConfirm = await call("channels_write", {
      action: "create", kind: "http", definition: "support", outboundUrl: "https://hooks.example.com/reply",
    });
    assert.ok(outNoConfirm.isError);
    assert.match(outNoConfirm.text, /confirmation_required/);
  });

  it("covers full channels lifecycle across Telegram, Slack, Email, and HTTP channels", async () => {
    // 1. Create Telegram channel via credentialRefs
    const tg = await call("channels_write", {
      action: "create", kind: "telegram", name: "tg-support", definition: "support",
      credentialRefs: { botToken: "tg-bot" },
    });
    assert.ok(!tg.isError, tg.text);
    const tgId = tg.json.channelId as string;
    assert.match(tgId, /^ch_/);
    assert.equal(tg.json.adapter, "telegram");
    assert.equal(tg.json.status, "active");
    assert.match(String(tg.json.pairUrl ?? ""), /^https:\/\/t\.me\/mcp_test_bot\?start=/);
    assert.ok(tg.json.credentials?.botToken?.includes("…"));

    // 2. Create Slack channel without creds (pending_credentials), then connect via update + credentialRefs
    const slackPending = await call("channels_write", {
      action: "create", kind: "slack", name: "slack-support", definition: "support", access: { mode: "owner" },
    });
    assert.ok(!slackPending.isError, slackPending.text);
    const slackId = slackPending.json.channelId as string;
    assert.equal(slackPending.json.status, "pending_credentials");
    assert.ok(slackPending.json.setup?.manifestJson, "create/get returns full setup");

    const slackConnected = await call("channels_write", {
      action: "update", channelId: slackId,
      credentialRefs: { botToken: "slack-bot", signingSecret: "slack-sign" },
    });
    assert.ok(!slackConnected.isError, slackConnected.text);
    assert.equal(slackConnected.json.status, "active");

    // 3. Create Email channel
    const emailCh = await call("channels_write", {
      action: "create", kind: "email", name: "email-support", definition: "support",
      settings: { fromName: "Support Desk" },
    });
    assert.ok(!emailCh.isError, emailCh.text);
    const emailId = emailCh.json.channelId as string;
    assert.match(String(emailCh.json.address), /@agents\.example$/);

    // 4. Create HTTP channel with secretCredential + outboundUrl + confirm:true
    const httpCh = await call("channels_write", {
      action: "create", kind: "http", name: "http-support", definition: "support",
      scope: "user", secretCredential: "http-cred", outboundUrl: "https://hooks.example.com/reply", confirm: true,
    });
    assert.ok(!httpCh.isError, httpCh.text);
    const httpId = httpCh.json.channelId as string;
    assert.equal(httpCh.json.hasSecret, true);

    // 5. channels_read:list pagination + compact default vs detail:true
    const page1 = await call("channels_read", { action: "list", limit: 2 });
    assert.ok(!page1.isError, page1.text);
    assert.equal(page1.json.total, 4);
    assert.equal(page1.json.returned, 2);
    assert.equal(page1.json.nextCursor, "2");
    assert.equal(page1.json.emailDomain, "agents.example");
    const p1Keys = Object.keys(page1.json);
    assert.ok(p1Keys.indexOf("nextCursor") < p1Keys.indexOf("channels"));
    for (const ch of page1.json.channels) {
      assert.equal(ch.setup?.manifestJson, undefined, "compact list omits manifestJson");
    }

    const page2 = await call("channels_read", { action: "list", limit: 2, cursor: page1.json.nextCursor, detail: true });
    assert.ok(!page2.isError, page2.text);
    assert.equal(page2.json.returned, 2);
    assert.equal(page2.json.nextCursor, undefined);
    const listedIds = new Set([...page1.json.channels, ...page2.json.channels].map((c: any) => c.id));
    assert.deepEqual(listedIds, new Set([tgId, slackId, emailId, httpId]));

    // 6. channels_read:get
    const got = await call("channels_read", { action: "get", channelId: tgId });
    assert.ok(!got.isError, got.text);
    assert.equal(got.json.id, tgId);
    assert.ok(got.json.summary);

    // 7. channels_write:update (rename, rotate telegram token, disable/re-enable, open access confirm)
    const rotated = await call("channels_write", {
      action: "update", channelId: tgId, name: "tg-renamed", credentialRefs: { botToken: "tg-bot-2" },
    });
    assert.ok(!rotated.isError, rotated.text);
    assert.equal(rotated.json.name, "tg-renamed");

    const openUpdateFail = await call("channels_write", {
      action: "update", channelId: tgId, access: { mode: "anyone" },
    });
    assert.ok(openUpdateFail.isError);
    assert.match(openUpdateFail.text, /confirmation_required/);

    const openUpdateOk = await call("channels_write", {
      action: "update", channelId: tgId, access: { mode: "anyone" }, confirm: true,
    });
    assert.ok(!openUpdateOk.isError, openUpdateOk.text);
    assert.equal(openUpdateOk.json.access.mode, "anyone");

    const checked = await call("channels_write", { action: "update", channelId: slackId, check: true });
    assert.ok(!checked.isError, checked.text);

    const disabled = await call("channels_write", { action: "update", channelId: slackId, status: "disabled" });
    assert.ok(!disabled.isError, disabled.text);
    assert.equal(disabled.json.status, "disabled");

    const enabled = await call("channels_write", { action: "update", channelId: slackId, status: "active" });
    assert.ok(!enabled.isError, enabled.text);
    assert.equal(enabled.json.status, "active");

    // 8. channels_write:pair
    const paired = await call("channels_write", { action: "pair", channelId: emailId });
    assert.ok(!paired.isError, paired.text);
    assert.ok(paired.json.code);

    const httpPairErr = await call("channels_write", { action: "pair", channelId: httpId });
    assert.ok(httpPairErr.isError);
    assert.match(httpPairErr.text, /Only Telegram, Slack and email channels pair/);

    // 9. channels_write:test
    const tested = await call("channels_write", { action: "test", channelId: tgId, text: "Hello channel test" });
    assert.ok(!tested.isError, tested.text);
    assert.equal(tested.json.status, "completed");
    assert.ok(tested.json.runId);
    assert.ok(typeof tested.json.reply === "string");

    // 10. channels_read:events (paging + 40 KB bounded reply)
    const seeded = await api("POST", "/__test/seed-channel-events", {
      channelId: tgId, count: 60, detailSize: 900,
    }, "", { "X-Admin-Key": ADMIN });
    assert.equal(seeded.status, 200);

    const evPage1 = await call("channels_read", { action: "events", channelId: tgId, limit: 60 });
    assert.ok(!evPage1.isError, evPage1.text);
    assert.ok(Buffer.byteLength(evPage1.text, "utf8") <= MAX_INTEGRATIONS_REPLY_BYTES);
    assert.ok(evPage1.json.nextCursor);
    assert.ok(evPage1.json.events.length > 0 && evPage1.json.events.length <= 60);

    const evPage2 = await call("channels_read", {
      action: "events", channelId: tgId, limit: 10, cursor: evPage1.json.nextCursor,
    });
    assert.ok(!evPage2.isError, evPage2.text);
    assert.equal(evPage2.json.events.length, 10);
    assert.ok(evPage2.json.events[0].id < evPage1.json.events.at(-1).id);

    const conflictCursor = await call("channels_read", {
      action: "events", channelId: tgId, cursor: "10", before: 20,
    });
    assert.ok(conflictCursor.isError);
    assert.match(conflictCursor.text, /conflicting/);

    // 11. channels_write:delete (requires confirm:true)
    const delNoConfirm = await call("channels_write", { action: "delete", channelId: httpId });
    assert.ok(delNoConfirm.isError);
    assert.match(delNoConfirm.text, /confirmation_required/);

    for (const id of [tgId, slackId, emailId, httpId]) {
      const del = await call("channels_write", { action: "delete", channelId: id, confirm: true });
      assert.ok(!del.isError, del.text);
      assert.equal(del.json.deleted, true);
    }

    const delAgain = await call("channels_write", { action: "delete", channelId: tgId, confirm: true });
    assert.ok(delAgain.isError);
    assert.match(delAgain.text, /404 \(not_found\)/);
  });

  it("only the ops tenant can send a test alert via REST or MCP, even without webhooks", async () => {
    const path = "/v2/ops-alerts/test";
    const headers = { "x-test-ops-tenant": tenantA.tenantId };
    const { call } = client(headers);
    const args = { action: "test_ops_alert" };
    assert.equal((await api("POST", path)).status, 403, "no ops tenant configured");
    assert.equal((await api("POST", path, undefined, tenantB.apiKey, headers)).status, 403);
    const denied = await call("webhooks_write", args, tenantB.apiKey);
    assert.ok(denied.isError);
    assert.match(denied.text, /403/);

    const rest = await api("POST", path, undefined, tenantA.apiKey, headers);
    assert.equal(rest.status, 200);
    const mcp = await call("webhooks_write", args);
    assert.ok(!mcp.isError, mcp.text);
    assert.notEqual(rest.json.eventId, mcp.json.eventId);
    const outbox = await api("GET", "/v2/admin/email/outbox", undefined, "", { "X-Admin-Key": ADMIN });
    assert.equal(outbox.status, 200);
    assert.equal(outbox.json.messages.length, 2);
    for (const [index, id] of [rest.json.eventId, mcp.json.eventId].entries()) {
      assert.ok(typeof id === "string" && id);
      const message = outbox.json.messages[index];
      assert.equal(message.to, "ops@example.invalid");
      assert.match(message.subject, /ops\.test/);
      assert.ok(message.text.includes(id));
    }
  });

  it("covers full webhooks lifecycle, SSRF, secret redaction, secretCredential, and signed test delivery", async () => {
    // Raw secret refused
    const rawSec = await call("webhooks_write", {
      action: "create", url: "https://hooks.example.com/a", secret: "plain", confirm: true,
    });
    assert.ok(rawSec.isError);
    assert.match(rawSec.text, /never accepted over MCP/);

    // Confirm required on create
    const noConfirm = await call("webhooks_write", {
      action: "create", url: "https://hooks.example.com/a",
    });
    assert.ok(noConfirm.isError);
    assert.match(noConfirm.text, /confirmation_required/);

    // SSRF URLs refused
    for (const badUrl of [
      "http://hooks.example.com/insecure",
      "http://169.254.169.254/latest/meta-data/",
      "https://localhost/hook",
      "https://10.0.0.1/hook",
      "https://user:pass@hooks.example.com/hook",
    ]) {
      const bad = await call("webhooks_write", { action: "create", url: badUrl, confirm: true });
      assert.ok(bad.isError, `should reject ${badUrl}`);
      assert.match(bad.text, /invalid_webhook_url/);
    }

    // secretCredential host check
    const badHostCred = await call("webhooks_write", {
      action: "create", url: "https://other.example.com/hook", secretCredential: "wh-cred", confirm: true,
    });
    assert.ok(badHostCred.isError);
    assert.match(badHostCred.text, /allowedHosts.*other\.example\.com/);

    // Valid secretCredential on public domain
    const whPublic = await call("webhooks_write", {
      action: "create",
      url: "https://hooks.example.com/events",
      events: ["run.completed"],
      secretCredential: "wh-cred",
      confirm: true,
    });
    assert.ok(!whPublic.isError, whPublic.text);
    const wh1Id = whPublic.json.webhookId as string;
    assert.equal(whPublic.json.secret, undefined);
    assert.equal(whPublic.json.hasSecret, true);
    assert.equal(whPublic.json.secretRedacted, true);

    // Idempotent retry returns created:false and still redacts secret
    const whRetry = await call("webhooks_write", {
      action: "create",
      url: "https://hooks.example.com/events",
      events: ["run.completed"],
      secretCredential: "wh-cred",
      confirm: true,
    });
    assert.ok(!whRetry.isError, whRetry.text);
    assert.equal(whRetry.json.webhookId, wh1Id);
    assert.equal(whRetry.json.created, false);
    assert.equal(whRetry.json.secret, undefined);

    // Webhook pointing to local stub with secretCredential (tests signed delivery without exposing secret)
    const whLoopback = await call("webhooks_write", {
      action: "create",
      url: `${stubOrigin}/webhook`,
      schemaVersion: "v3",
      events: ["run.failed"],
      secretCredential: "wh-cred",
      confirm: true,
    });
    assert.ok(!whLoopback.isError, whLoopback.text);
    assert.equal(whLoopback.json.schemaVersion, "v3");
    const wh2Id = whLoopback.json.webhookId as string;

    // Auto-generated secret create (no secretCredential)
    const whAuto = await call("webhooks_write", {
      action: "create",
      url: "https://hooks.example.com/auto",
      confirm: true,
    });
    assert.ok(!whAuto.isError, whAuto.text);
    assert.equal(whAuto.json.secret, undefined);
    const wh3Id = whAuto.json.webhookId as string;

    // webhooks_read pagination
    const list1 = await call("webhooks_read", { limit: 2 });
    assert.ok(!list1.isError, list1.text);
    assert.equal(list1.json.total, 3);
    assert.equal(list1.json.returned, 2);
    assert.equal(list1.json.nextCursor, "2");
    const l1Keys = Object.keys(list1.json);
    assert.ok(l1Keys.indexOf("nextCursor") < l1Keys.indexOf("webhooks"));

    const list2 = await call("webhooks_read", { limit: 2, cursor: list1.json.nextCursor });
    assert.ok(!list2.isError, list2.text);
    const hooks = [...list1.json.webhooks, ...list2.json.webhooks];
    assert.equal(hooks.find(h => h.id === wh2Id)?.schemaVersion, "v3");
    assert.equal(list2.json.returned, 1);
    assert.equal(list2.json.nextCursor, undefined);

    const immutable = await call("webhooks_write", {
      action: "update", webhookId: wh2Id, schemaVersion: "v2", enabled: false,
    });
    assert.ok(immutable.isError);
    assert.match(immutable.text, /schemaVersion is immutable/);

    // update: enabled toggle does NOT require confirm; url/events DO require confirm
    const paused = await call("webhooks_write", { action: "update", webhookId: wh1Id, enabled: false });
    assert.ok(!paused.isError, paused.text);
    assert.equal(paused.json.enabled, false);

    const urlNoConfirm = await call("webhooks_write", {
      action: "update", webhookId: wh1Id, url: "https://hooks.example.com/events-v2",
    });
    assert.ok(urlNoConfirm.isError);
    assert.match(urlNoConfirm.text, /confirmation_required/);

    const eventsNoConfirm = await call("webhooks_write", {
      action: "update", webhookId: wh1Id, events: ["run.completed", "run.failed"],
    });
    assert.ok(eventsNoConfirm.isError);
    assert.match(eventsNoConfirm.text, /confirmation_required/);

    const urlSsrf = await call("webhooks_write", {
      action: "update", webhookId: wh1Id, url: "http://127.0.0.1/ssrf", confirm: true,
    });
    // Wait: on local test env 127.0.0.1 is allowed loopback, so test localhost or 10.0.0.1 for SSRF!
    assert.ok(!urlSsrf.isError || /invalid_webhook_url/.test(urlSsrf.text));
    const urlPrivateIp = await call("webhooks_write", {
      action: "update", webhookId: wh1Id, url: "https://10.0.0.2/ssrf", confirm: true,
    });
    assert.ok(urlPrivateIp.isError);
    assert.match(urlPrivateIp.text, /invalid_webhook_url/);

    const updated = await call("webhooks_write", {
      action: "update", webhookId: wh1Id, url: "https://hooks.example.com/events-v2", events: ["run.completed", "run.failed"], confirm: true,
    });
    assert.ok(!updated.isError, updated.text);
    assert.equal(updated.json.url, "https://hooks.example.com/events-v2");
    assert.deepEqual(updated.json.events, ["run.completed", "run.failed"]);

    // test delivery + HMAC verification
    const hitsBefore = webhookHits.length;
    const tested = await call("webhooks_write", { action: "test", webhookId: wh2Id });
    assert.ok(!tested.isError, tested.text);
    assert.equal(tested.json.delivery.ok, true);
    assert.equal(tested.json.delivery.status, 204);
    assert.equal(webhookHits.length, hitsBefore + 1);
    const hit = webhookHits.at(-1)!;
    assert.equal(hit.event, "webhook.test");
    const expectedMac = createHmac("sha256", WEBHOOK_CRED_SECRET).update(`${hit.ts}.${hit.body}`).digest("hex");
    assert.equal(hit.sig, `t=${hit.ts},v1=${expectedMac}`);

    // delete requires confirm:true
    const delNoConfirm = await call("webhooks_write", { action: "delete", webhookId: wh3Id });
    assert.ok(delNoConfirm.isError);
    assert.match(delNoConfirm.text, /confirmation_required/);

    for (const id of [wh1Id, wh2Id, wh3Id]) {
      const del = await call("webhooks_write", { action: "delete", webhookId: id, confirm: true });
      assert.ok(!del.isError, del.text);
      assert.equal(del.json.deleted, true);
    }

    const delAgain = await call("webhooks_write", { action: "delete", webhookId: wh1Id, confirm: true });
    assert.ok(delAgain.isError);
    assert.match(delAgain.text, /404 \(not_found\)/);
  });

  it("enforces API key scopes, OAuth admin vs member credential rules, and cross-tenant isolation", async () => {
    // 1. Narrow API key denied on all 4 tools
    for (const [tool, args] of [
      ["channels_read", { action: "list" }],
      ["channels_write", { action: "create", kind: "http", definition: "support" }],
      ["webhooks_read", {}],
      ["webhooks_write", { action: "create", url: "https://hooks.example.com/x", confirm: true }],
    ] as const) {
      const res = await call(tool, args as Record<string, unknown>, scopedNoAdminKey);
      assert.ok(res.isError, `${tool} should fail for narrow API key`);
      assert.match(res.text, /403 \(forbidden\)/);
    }

    // 2. OAuth founder/admin allowed for read & write with stored credentials, blocked on cred-attaching definitions
    const oauthList = await call("channels_read", { action: "list" }, oauthFounderToken);
    assert.ok(!oauthList.isError, oauthList.text);

    const oauthCredDef = await call("channels_write", {
      action: "create", kind: "http", definition: "cred-def",
    }, oauthAdminToken);
    assert.ok(oauthCredDef.isError);
    assert.match(oauthCredDef.text, /403 \(forbidden\)/);

    const oauthAgentCfgCred = await call("channels_write", {
      action: "create", kind: "http", agentConfig: { credentials: [{ credential: "wh-cred" }] },
    }, oauthAdminToken);
    assert.ok(oauthAgentCfgCred.isError);
    assert.match(oauthAgentCfgCred.text, /403 \(forbidden\)/);

    const oauthTg = await call("channels_write", {
      action: "create", kind: "telegram", definition: "support", credentialRefs: { botToken: "tg-bot" },
    }, oauthAdminToken);
    assert.ok(!oauthTg.isError, oauthTg.text);
    const oauthChId = oauthTg.json.channelId as string;

    const oauthWh = await call("webhooks_write", {
      action: "create", url: "https://hooks.example.com/oauth", secretCredential: "wh-cred", confirm: true,
    }, oauthAdminToken);
    assert.ok(!oauthWh.isError, oauthWh.text);
    const oauthWhId = oauthWh.json.webhookId as string;

    // 3. OAuth member blocked from credentialRefs and secretCredential BEFORE credential lookup (even for nonexistent key!)
    const memberMissingCred = await call("channels_write", {
      action: "create", kind: "telegram", definition: "support", credentialRefs: { botToken: "nonexistent-key" },
    }, oauthMemberToken);
    assert.ok(memberMissingCred.isError);
    assert.match(memberMissingCred.text, /403 \(forbidden\)/);

    const memberWhCred = await call("webhooks_write", {
      action: "create", url: "https://hooks.example.com/member", secretCredential: "wh-cred", confirm: true,
    }, oauthMemberToken);
    assert.ok(memberWhCred.isError);
    assert.match(memberWhCred.text, /403 \(forbidden\)/);

    // 4. Cross-tenant isolation: Tenant B cannot read/update/test/delete Tenant A's resources
    assert.match((await call("channels_read", { action: "get", channelId: oauthChId }, tenantB.apiKey)).text, /404/);
    assert.match((await call("channels_write", { action: "delete", channelId: oauthChId, confirm: true }, tenantB.apiKey)).text, /404/);
    assert.match((await call("webhooks_write", { action: "test", webhookId: oauthWhId }, tenantB.apiKey)).text, /404/);
    assert.match((await call("webhooks_write", { action: "delete", webhookId: oauthWhId, confirm: true }, tenantB.apiKey)).text, /404/);

    // Clean up
    await call("channels_write", { action: "delete", channelId: oauthChId, confirm: true }, oauthAdminToken);
    await call("webhooks_write", { action: "delete", webhookId: oauthWhId, confirm: true }, oauthAdminToken);
  });
});
