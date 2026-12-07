/**
 * OpenAI Agents API `mcp_oauth` vault credentials, driven by the official `openai` SDK 7.66.0 against the worker in
 * Miniflare, a real OAuth token endpoint and a real MCP server: the exact read shapes (no access token, refresh token
 * or client secret on any read), OpenAI's rotate semantics (a new access token without `expires_at` clears the
 * expiry), a refresh on an MCP 401 with `client_secret_post`, the refused refresh as `mcp_oauth_reauth_required` on the
 * MCP call, the SSRF guard on the token endpoint, and no secret in logs.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import OpenAI from "openai";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLIENT_SECRET = "cs-oai-post-3e9a";
const SECRETS = new Set<string>([CLIENT_SECRET, "AT-O0", "RT-O0", "AT-OB0", "RT-OBAD-1", "AT-U0", "AT-U1", "RT-U0", "cs-u-1", "cs-u-2"]);

function loadDirModules(dir: string) {
  const modules: Record<string, { type: "esm" | "wasm"; contents: string | Uint8Array<ArrayBuffer> }> = {};
  for (const entry of readdirSync(dir)) {
    if (entry.endsWith(".map") || entry === "README.md") continue;
    const full = join(dir, entry);
    if (entry.endsWith(".wasm")) {
      const buf = readFileSync(full);
      modules[entry] = { type: "wasm", contents: new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)) };
    } else if (entry.endsWith(".js") || entry.endsWith(".mjs")) {
      modules[entry] = { type: "esm", contents: readFileSync(full, "utf8") };
    }
  }
  return modules;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor<T>(read: () => Promise<T> | T, done: (v: T) => boolean, ms = 30_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > until) throw new Error(`timed out; last value: ${JSON.stringify(v).slice(0, 1000)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

test("OpenAI Agents API mcp_oauth vault credentials with the official SDK", { timeout: 600_000 }, async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), "camelrun-openai-vault-oauth-"));
  const workerOut = join(tmpDir, "worker");
  const sandboxOut = join(tmpDir, "sandbox");
  const wranglerEnv = { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_LOG_PATH: join(ROOT, ".wrangler/logs") };
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "-c", "worker/wrangler.jsonc", "--outdir", workerOut], {
    cwd: ROOT,
    env: wranglerEnv,
    stdio: "pipe",
  });
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "-c", "codemode-sandbox/wrangler.jsonc", "--outdir", sandboxOut], {
    cwd: ROOT,
    env: wranglerEnv,
    stdio: "pipe",
  });

  // The token endpoint (`/token`) and MCP servers (`/mcp/*`) in one server.
  const validAccess = new Set<string>(["AT-OB0"]);
  const liveRefresh = new Set<string>(["RT-O0"]);
  const callsRejected = new Set<string>(["/mcp/obad"]);
  const exchanges: Array<{ refresh: string; clientId: string | null; postSecret: string | null; basic: string | null }> = [];
  const mcpRequests: Array<{ path: string; method: string; authorization: string | null }> = [];
  let issued = 0;
  const fake = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const text = await readBody(req);
    if (path === "/token") {
      const form = new URLSearchParams(text);
      const refresh = form.get("refresh_token") ?? "";
      exchanges.push({ refresh, clientId: form.get("client_id"), postSecret: form.get("client_secret"), basic: req.headers.authorization ?? null });
      if (!liveRefresh.has(refresh) || form.get("client_secret") !== CLIENT_SECRET || form.get("client_id") !== "cid-oai") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_grant" }));
        return;
      }
      liveRefresh.delete(refresh);
      issued++;
      const access = `AT-O${issued}`;
      validAccess.add(access);
      liveRefresh.add(`RT-O${issued}`);
      SECRETS.add(access);
      SECRETS.add(`RT-O${issued}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: access, token_type: "bearer", expires_in: 600, refresh_token: `RT-O${issued}` }));
      return;
    }
    let rpc: { id?: number | string; method?: string } = {};
    try {
      rpc = JSON.parse(text || "{}");
    } catch {}
    if (rpc.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    const auth = req.headers.authorization ?? null;
    mcpRequests.push({ path, method: String(rpc.method), authorization: auth });
    const ok = validAccess.has(auth?.replace(/^Bearer /, "") ?? "") && !(rpc.method === "tools/call" && callsRejected.has(path));
    if (!ok) {
      res.writeHead(401, { "content-type": "application/json", "www-authenticate": 'Bearer error="invalid_token"' });
      res.end(JSON.stringify({ error: "invalid_token" }));
      return;
    }
    const result = rpc.method === "initialize"
      ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
      : rpc.method === "tools/list"
        ? { tools: [{ name: "lookup", description: "Look up a record", inputSchema: { type: "object", properties: {} } }] }
        : rpc.method === "tools/call"
          ? { content: [{ type: "text", text: `ok-${path}` }] }
          : {};
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => fake.close(() => resolve())));
  const fakeBase = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

  const logs: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      logs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
      return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof stream.write;
    t.after(() => {
      stream.write = write;
    });
  }

  const adminSecret = "openai-vault-oauth-admin";
  const workerName = "camelrun-worker-v2-vault-oauth";
  const port = await freePort();
  const mf = new Miniflare({
    host: "127.0.0.1",
    port,
    resourcePersistencePath: join(tmpDir, "do"),
    workers: [
      {
        config: {
          name: workerName,
          compatibilityDate: "2026-11-05",
          compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
          manifest: { mainModule: "index.js", modules: loadDirModules(workerOut) },
          exports: {
            TenantDO: { type: "durable-object", storage: "sqlite" },
            AgentDO: { type: "durable-object", storage: "sqlite" },
            VoiceCallDO: { type: "durable-object", storage: "sqlite" },
          },
          env: {
            ADMIN_SECRET: { type: "text", value: adminSecret },
            VAULT_SECRET: { type: "text", value: "openai-vault-oauth-vault-secret-32-bytes!!" },
            DEFAULT_MODEL: { type: "text", value: "mock/default" },
            TENANT_DO: { type: "durable-object", worker: workerName, exportName: "TenantDO" },
            AGENT_DO: { type: "durable-object", worker: workerName, exportName: "AgentDO" },
            VOICE_CALL_DO: { type: "durable-object", worker: workerName, exportName: "VoiceCallDO" },
            CODEMODE_SANDBOX: { type: "durable-object", worker: "camelrun-v2-codemode-sandbox", exportName: "CodemodeSandbox" },
          },
        },
      },
      {
        config: {
          name: "camelrun-v2-codemode-sandbox",
          compatibilityDate: "2026-11-05",
          compatibilityFlags: ["nodejs_compat"],
          manifest: { mainModule: "index.js", modules: loadDirModules(sandboxOut) },
          exports: { CodemodeSandbox: { type: "durable-object", storage: "legacy-kv" } },
          env: { CODEMODE_SANDBOX: { type: "durable-object", worker: "camelrun-v2-codemode-sandbox", exportName: "CodemodeSandbox" } },
        },
      },
    ],
  });
  t.after(() => mf.dispose());
  await mf.ready;
  const base = `http://127.0.0.1:${port}`;
  const created = await fetch(`${base}/v2/tenants`, {
    method: "POST",
    headers: { "x-admin-key": adminSecret, "content-type": "application/json" },
    body: JSON.stringify({ name: "vault-oauth", initialCreditsUsd: 5 }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const key = ((await created.json()) as { apiKey: string }).apiKey;
  const agents = new OpenAI({ baseURL: `${base}/openai/v1`, apiKey: key, maxRetries: 0 }).beta.agents;

  const noSecret = (what: string, value: unknown) => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    for (const s of SECRETS) assert.ok(!text.includes(s), `${what} holds a secret (${s.slice(0, 3)}…)`);
  };
  const tokenEndpoint = `${fakeBase}/token`;
  const mcpTool = (label: string, path: string, credentialId?: string) => ({
    type: "mcp" as const,
    server_label: label,
    transport: { type: "http" as const, server_url: `${fakeBase}${path}` },
    ...(credentialId ? { credential_id: credentialId } : {}),
  });
  /** MCP tools are codemode-only (`## mcp`): the mock model wraps them in codemode. */
  const say = (tool: string) => ({
    type: "agent.session.input.message" as const,
    input: [{ role: "user" as const, content: [{ type: "input_text" as const, text: `[CALL:${tool}]` }] }],
  });
  /** The session's mcp_call items once `count` have an output or an error and the session is idle. */
  const mcpCalls = async (sessionId: string, count: number) => {
    const read = async () => {
      const items: Array<Record<string, unknown>> = [];
      for await (const item of agents.sessions.items.list(sessionId, { order: "asc" })) items.push(item as unknown as Record<string, unknown>);
      // tool_search is an mcp_call too (`server_label: camelrun`): only the MCP server's calls count.
      return items.filter((i) => i.type === "mcp_call" && i.server_label !== "camelrun" && (i.output !== null || i.error !== null));
    };
    await waitFor(read, (calls) => calls.length >= count);
    await waitFor(() => agents.sessions.retrieve(sessionId), (s) => s.status === "idle");
    return read();
  };

  const vault = await agents.vaults.create({ name: "oauth" });
  let credentialId = "";

  await t.test("an mcp_oauth credential in the SDK's exact shape, with no secret on any read", async () => {
    const expires = new Date(Date.now() + 3600_000).toISOString();
    const cred = await agents.vaults.credentials.create(vault.id, {
      name: "crm",
      auth: {
        type: "mcp_oauth",
        mcp_server_url: `${fakeBase}/mcp/oai`,
        access_token: "AT-O0",
        expires_at: expires,
        refresh: {
          client_id: "cid-oai",
          refresh_token: "RT-O0",
          token_endpoint: tokenEndpoint,
          token_endpoint_auth: { type: "client_secret_post", client_secret: CLIENT_SECRET },
          resource: "https://mcp.example.com/",
        },
      },
    });
    credentialId = cred.id;
    assert.deepEqual(cred.auth, {
      type: "mcp_oauth",
      expires_at: new Date(Date.parse(expires)).toISOString(),
      mcp_server_url: `${fakeBase}/mcp/oai`,
      refresh: { client_id: "cid-oai", resource: "https://mcp.example.com/", scope: null, token_endpoint: tokenEndpoint, token_endpoint_auth: { type: "client_secret_post" } },
    });
    noSecret("create", cred);
    noSecret("retrieve", await agents.vaults.credentials.retrieve(cred.id, { vault_id: vault.id }));
    noSecret("raw read", await (await fetch(`${base}/openai/v1/vaults/${vault.id}/credentials/${cred.id}`, { headers: { authorization: `Bearer ${key}` } })).text());
  });

  await t.test("a private token endpoint is refused; rotation follows OpenAI's rules", async () => {
    await assert.rejects(
      agents.vaults.credentials.create(vault.id, {
        name: "ssrf",
        auth: { type: "mcp_oauth", mcp_server_url: `${fakeBase}/mcp/x`, access_token: "AT-U0", refresh: { client_id: "c", refresh_token: "RT-U0", token_endpoint: "https://169.254.169.254/token", token_endpoint_auth: { type: "none" } } },
      }),
      (err: unknown) => {
        assert.ok(err instanceof OpenAI.BadRequestError, String(err));
        assert.equal((err.error as { param?: string }).param, "auth.refresh.token_endpoint");
        return true;
      },
    );
    const u = await agents.vaults.credentials.create(vault.id, {
      name: "rotate",
      auth: {
        type: "mcp_oauth",
        mcp_server_url: `${fakeBase}/mcp/u`,
        access_token: "AT-U0",
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        refresh: { client_id: "cid-u", refresh_token: "RT-U0", token_endpoint: tokenEndpoint, token_endpoint_auth: { type: "client_secret_basic", client_secret: "cs-u-1" }, scope: "a b" },
      },
    });
    // A new access token without expires_at clears the stored expiry.
    const rotated = await agents.vaults.credentials.update(u.id, { vault_id: vault.id, auth: { type: "mcp_oauth", access_token: "AT-U1" } });
    assert.equal((rotated.auth as { expires_at: string | null }).expires_at, null);
    // A client secret keeps the credential's method; another method is refused. A null scope stops sending one.
    await assert.rejects(
      agents.vaults.credentials.update(u.id, { vault_id: vault.id, auth: { type: "mcp_oauth", refresh: { token_endpoint_auth: { type: "client_secret_post", client_secret: "cs-u-2" } } } }),
      (err: unknown) => err instanceof OpenAI.BadRequestError && /client_secret_basic/.test(err.message),
    );
    const scoped = await agents.vaults.credentials.update(u.id, { vault_id: vault.id, auth: { type: "mcp_oauth", refresh: { scope: null, token_endpoint_auth: { type: "client_secret_basic", client_secret: "cs-u-2" } } } });
    assert.equal((scoped.auth as { refresh: { scope: string | null } }).refresh.scope, null);
    noSecret("update", scoped);
    await assert.rejects(
      agents.vaults.credentials.update(u.id, { vault_id: vault.id, auth: { type: "static_bearer", token: "x" } }),
      (err: unknown) => err instanceof OpenAI.BadRequestError && /mcp_oauth/.test(err.message),
    );
  });

  await t.test("a 401 is refreshed with client_secret_post and the call retried", async () => {
    const session = await agents.sessions.create({ agent: { model: "mock/default", tools: [mcpTool("oai", "/mcp/oai")] }, environment: { type: "none" }, vault_ids: [vault.id] });
    await agents.sessions.events.create(session.id, { events: [say("oai__lookup")] });
    const [call] = await mcpCalls(session.id, 1);
    assert.equal(call!.error, null, JSON.stringify(call));
    assert.match(String(call!.output), /ok-\/mcp\/oai/);
    assert.deepEqual(exchanges.map((e) => [e.refresh, e.clientId, e.postSecret, e.basic]), [["RT-O0", "cid-oai", CLIENT_SECRET, null]]);
    assert.ok(mcpRequests.some((r) => r.path === "/mcp/oai" && r.method === "tools/call" && r.authorization === "Bearer AT-O1"));
    const cred = await agents.vaults.credentials.retrieve(credentialId, { vault_id: vault.id });
    const exp = Date.parse((cred.auth as { expires_at: string }).expires_at);
    assert.ok(Math.abs(exp - (Date.now() + 600_000)) < 120_000, "expires_at follows expires_in");
    noSecret("session", await agents.sessions.retrieve(session.id));
    noSecret("native agent", await (await fetch(`${base}/v2/agents/oai_${session.id}`, { headers: { authorization: `Bearer ${key}` } })).text());
  });

  await t.test("a refused refresh fails the MCP call as mcp_oauth_reauth_required", async () => {
    const bad = await agents.vaults.credentials.create(vault.id, {
      name: "bad",
      auth: {
        type: "mcp_oauth",
        mcp_server_url: `${fakeBase}/mcp/obad`,
        access_token: "AT-OB0",
        refresh: { client_id: "cid-oai", refresh_token: "RT-OBAD-1", token_endpoint: tokenEndpoint, token_endpoint_auth: { type: "client_secret_post", client_secret: CLIENT_SECRET } },
      },
    });
    const n = exchanges.length;
    const session = await agents.sessions.create({ agent: { model: "mock/default", tools: [mcpTool("obad", "/mcp/obad", bad.id)] }, environment: { type: "none" }, vault_ids: [vault.id] });
    await agents.sessions.events.create(session.id, { events: [say("obad__lookup")] });
    const [call] = await mcpCalls(session.id, 1);
    assert.match(JSON.stringify(call!.error), /mcp_oauth_reauth_required/, JSON.stringify(call));
    noSecret("mcp_call", call);
    assert.equal(exchanges.length - n, 1);
    // Marked: a second call fails by name without another exchange.
    await agents.sessions.events.create(session.id, { events: [say("obad__lookup")] });
    const calls = await mcpCalls(session.id, 2);
    assert.match(JSON.stringify(calls[1]!.error), /mcp_oauth_reauth_required/);
    assert.equal(exchanges.length - n, 1);
  });

  await t.test("no secret is ever logged", () => {
    noSecret("logs", logs.join(""));
  });
});
