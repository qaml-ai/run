import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

interface PlatformCall { path: string; body: any }

export async function telegramAgent(t: TestContext, name: string, vault: string, tokens: string[]) {
  const calls: PlatformCall[] = [];
  let messageId = 100;
  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  };
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const stub = createServer(async (req, res) => {
    const raw = await readBody(req);
    const path = req.url ?? "";
    const type = req.headers["content-type"] ?? "";
    let body: any = {};
    if (type.includes("json")) body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
    else if (type.includes("x-www-form-urlencoded")) body = Object.fromEntries(new URLSearchParams(raw.toString("utf8")));
    const tg = /^\/tg\/bot([^/]+)\/(\w+)$/.exec(path);
    if (!tg) return send(res, 404, { error: "unknown stub path", path });
    const [, token, method] = tg;
    if (!tokens.includes(decodeURIComponent(token!))) return send(res, 401, { ok: false, error_code: 401, description: "Unauthorized" });
    calls.push({ path: `tg:${method}`, body: tokens.length === 1 ? body : { ...body, token: decodeURIComponent(token!) } });
    switch (method) {
      case "getMe": return send(res, 200, { ok: true, result: { id: 999, is_bot: true, username: "camel_test_bot", first_name: "Camel" } });
      case "sendMessage": return send(res, 200, { ok: true, result: { message_id: ++messageId } });
      default: return send(res, 200, { ok: true, result: true });
    }
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  const port = (stub.address() as { port: number }).port;

  const dir = mkdtempSync(join(tmpdir(), `camelrun-${name}-`));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name,
    main: fileURLToPath(new URL("../../worker/src/index.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: `${name}-admin`,
      VAULT_SECRET: vault,
      DEFAULT_MODEL: "mock/echo",
      CHANNEL_TELEGRAM_API_URL: `http://127.0.0.1:${port}/tg`,
      CHANNEL_PUBLIC_URL: "https://run.example",
      // Agent deletion runs on the durable_object engine here (no Workflows bound).
      DURABLE_TASK_ENGINE: "durable_object",
    },
    r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "media" }],
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
      { name: "AGENT_DO", class_name: "AgentDO" }, { name: "CHANNEL_DO", class_name: "ChannelDO" },
      { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" }, { name: "DURABLE_TASK_DO", class_name: "DurableTaskDO" },
    ], code_update_strategy: { mode: "deferred", max_delay: 86400 } },
    migrations: [{ tag: "v1", new_sqlite_classes: ["SignupGuardDO", "TenantDO", "AgentDO", "ChannelDO", "VoiceCallDO", "DurableTaskDO"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const origin = (await worker.url).origin;

  const request = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${origin}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
  const json = async (response: Response, status = 200): Promise<any> => {
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  };
  const refused = async (response: Response, status: number, code: string) => {
    const body = await json(response, status);
    assert.equal(body.error?.code ?? body.code, code, JSON.stringify(body));
  };
  const waitFor = async <T>(what: string, probe: () => T | undefined | false | Promise<T | undefined | false>, ms = 15_000): Promise<T> => {
    const until = Date.now() + ms;
    for (;;) {
      const value = await probe();
      if (value) return value;
      if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  const sentTexts = (chat: number) => calls.filter(call => call.path === "tg:sendMessage" && String(call.body.chat_id) === String(chat)).map(call => String(call.body.text));

  let updateId = 1000;
  const tgUpdate = async (channelId: string, secret: string, chatId: number, fromId: number, text: string) =>
    request(`/v2/channels/${channelId}/inbound`, "POST", {
      update_id: ++updateId,
      message: { message_id: ++messageId, date: Math.floor(Date.now() / 1000), chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup" }, from: { id: fromId, first_name: `User${fromId}` }, text },
    }, { "x-telegram-bot-api-secret-token": secret });

  return { calls, request, json, refused, waitFor, sentTexts, tgUpdate };
}
