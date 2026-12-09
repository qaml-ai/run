import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { exchangeRefreshToken, scrubBody } from "../worker/src/compat/vault-oauth.ts";
import { CamelRun } from "../sdk/src/index.ts";

/**
 * Managed Agents `mcp_oauth` vault credentials with the official `@anthropic-ai/sdk` 1.14.0, against a real OAuth token
 * endpoint and MCP server: the exact read shapes (no access token, refresh token or client secret on any read), a
 * refresh on an MCP 401 (at discovery and on a tool call) with the credential's client authentication, refresh-token
 * rotation, one exchange for concurrent refreshes of a credential, a refresh before a turn when the token expires
 * soon, a refused refresh
 * as the named error `mcp_oauth_reauth_required` on the MCP call with the credential marked (no more exchanges until
 * it is updated), a transient failure as `mcp_oauth_refresh_failed` (not marked), `mcp_oauth_validate` verdicts, the
 * SSRF guard on the token endpoint, and no secret in logs.
 */

const ADMIN_SECRET = "test-admin-secret-anthropic-vault-oauth";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum-oauth!!";
const CLIENT_SECRET = "cs-ROT-5b1e9f0a";
/** Every secret this test gave camelRun or its token endpoint issued: none may appear on a read or in a log. */
const SECRETS = new Set<string>([CLIENT_SECRET, "cs-flaky-1", "AT-R0", "RT-R0", "AT-B0", "RT-BAD-1", "RT-FIX-1", "AT-FL0", "RT-503-1", "AT-S0", "RT-S0", "AT-X0", "RT-X0"]);

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitFor<T>(what: string, probe: () => Promise<T | undefined> | T | undefined, ms = 30_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > until) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

describe("Managed Agents mcp_oauth vault credentials (/anthropic/v1/vaults) with the official Anthropic SDK", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let fake: Server;
  let fakeBase: string;
  let client: Anthropic;
  let tenantKey: string;
  const logs: string[] = [];
  const realStdout = process.stdout.write.bind(process.stdout);
  const realStderr = process.stderr.write.bind(process.stderr);

  /** Access tokens the MCP server accepts. */
  const validAccess = new Set<string>(["AT-B0"]);
  /** Refresh tokens the token endpoint accepts once (rotation), and the access token number each issues next. */
  const liveRefresh = new Map<string, string>([["RT-R0", "R"], ["RT-S0", "S"], ["RT-H0", "H"], ["RT-W0", "W"]]);
  const issued = new Map<string, number>();
  /** Every exchange the token endpoint saw. */
  const exchanges: Array<{ refresh: string; clientId: string | null; basic: string | null; postSecret: string | null; scope: string | null; at: number }> = [];
  /** Every MCP request with an id: its path, method and Authorization. */
  const mcpRequests: Array<{ path: string; method: string; authorization: string | null }> = [];
  /** Paths whose first tools/call revokes the token it carried (and answers 401). */
  const revokeFirstCall = new Set<string>(["/mcp/rot", "/mcp/hop-target"]);
  /** Another origin an MCP server redirects to: every request it got, with its Authorization. */
  let other: Server;
  let otherBase = "";
  const otherRequests: Array<{ authorization: string | null }> = [];
  /** Paths whose tools/call is always 401 (the grant was revoked at the server). */
  const callsRejected = new Set<string>(["/mcp/bad"]);
  /** Paths that reject every request. */
  const dead = new Set<string>();

  before(async () => {
    fake = createServer(async (req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const text = await body(req);
      if (path === "/token") {
        const form = new URLSearchParams(text);
        const refresh = form.get("refresh_token") ?? "";
        exchanges.push({
          refresh,
          clientId: form.get("client_id"),
          basic: req.headers.authorization ?? null,
          postSecret: form.get("client_secret"),
          scope: form.get("scope"),
          at: Date.now(),
        });
        // Wide enough that concurrent refreshes overlap.
        await new Promise((r) => setTimeout(r, 400));
        if (form.get("grant_type") !== "refresh_token") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unsupported_grant_type" }));
          return;
        }
        if (refresh.startsWith("RT-503")) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "temporarily_unavailable" }));
          return;
        }
        const family = liveRefresh.get(refresh);
        if (!family) {
          // The body echoes the refresh token: the captured copy must not.
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant", error_description: `refresh token ${refresh} is not valid`, refresh_token: refresh }));
          return;
        }
        if (family === "R" && req.headers.authorization !== `Basic ${Buffer.from(`cid-rot:${CLIENT_SECRET}`).toString("base64")}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client" }));
          return;
        }
        liveRefresh.delete(refresh);
        const n = (issued.get(family) ?? 0) + 1;
        issued.set(family, n);
        const access = `AT-${family}${n}`;
        const next = `RT-${family}${n}`;
        validAccess.add(access);
        liveRefresh.set(next, family);
        SECRETS.add(access);
        SECRETS.add(next);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: next }));
        return;
      }
      // Redirects (#1492): /mcp/hop moves within this origin, /mcp/away to another origin.
      if (path === "/mcp/hop" || path === "/mcp/away") {
        res.writeHead(307, { location: path === "/mcp/hop" ? `${fakeBase}/mcp/hop-target` : `${otherBase}/mcp` });
        res.end();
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
      const token = auth?.replace(/^Bearer /, "") ?? "";
      let ok = validAccess.has(token) && !dead.has(path);
      if (ok && rpc.method === "tools/call") {
        if (callsRejected.has(path)) ok = false;
        else if (revokeFirstCall.has(path)) {
          revokeFirstCall.delete(path);
          validAccess.delete(token);
          ok = false;
        }
      }
      if (!ok) {
        res.writeHead(401, { "content-type": "application/json", "www-authenticate": 'Bearer error="invalid_token"' });
        res.end(JSON.stringify({ error: "invalid_token" }));
        return;
      }
      const result = rpc.method === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
        : rpc.method === "tools/list"
          ? { tools: ["lookup", "lookup2"].map((name) => ({ name, description: `Look up (${name})`, inputSchema: { type: "object", properties: {} } })) }
          : rpc.method === "tools/call"
            ? { content: [{ type: "text", text: `ok-${path}` }] }
            : {};
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    fakeBase = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
    other = createServer(async (req, res) => {
      await body(req);
      otherRequests.push({ authorization: req.headers.authorization ?? null });
      res.writeHead(401, { "content-type": "application/json", "www-authenticate": 'Bearer error="invalid_token"' });
      res.end(JSON.stringify({ error: "invalid_token" }));
    });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    otherBase = `http://127.0.0.1:${(other.address() as { port: number }).port}`;

    for (const [stream, real] of [[process.stdout, realStdout], [process.stderr, realStderr]] as const) {
      stream.write = ((chunk: unknown, ...rest: unknown[]) => {
        logs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
        return (real as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof stream.write;
    }

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-vault-oauth-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-anthropic-vault-oauth-test",
        main: fileURLToPath(new URL("./fixtures/worker-with-codemode.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: { ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default" },
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
            { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
          ],
        },
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
          { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
        ],
      }),
    );
    const workerPort = await getFreePort();
    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "none" },
    });
    workerUrl = `http://127.0.0.1:${workerPort}`;
    await waitFor("the worker", async () => ((await fetch(`${workerUrl}/healthz`).catch(() => null))?.ok ? true : undefined), 15_000);
    const a = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "vault-oauth-a", initialCreditsUsd: 5 });
    tenantKey = a.apiKey;
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: a.apiKey, maxRetries: 0 });
  });

  after(async () => {
    process.stdout.write = realStdout;
    process.stderr.write = realStderr;
    await worker?.dispose();
    await new Promise<void>((resolve) => fake?.close(() => resolve()));
    await new Promise<void>((resolve) => other?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  /** No access token, refresh token or client secret of this test in `value`. */
  const noSecret = (what: string, value: unknown) => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    for (const secret of SECRETS) assert.ok(!text.includes(secret), `${what} holds a secret (${secret.slice(0, 3)}…)`);
  };

  const tokenEndpoint = () => `${fakeBase}/token`;
  const future = (ms: number) => new Date(Date.now() + ms).toISOString();
  const allowAll = { permission_policy: { type: "always_allow" as const } };
  /** MCP tools are codemode-only (`## mcp`): the mock model wraps them in codemode. */
  const callTool = (name: string) => `[CALL:${name}]`;

  let vaultId = "";
  let rotId = "";
  let envId = "";

  /** Sends `text` and returns the session's MCP tool results once `count` of them are there and the session is idle. */
  async function send(sessionId: string, text: string, count: number): Promise<Array<{ is_error: boolean; text: string }>> {
    const before = (await events(sessionId)).length;
    await client.beta.sessions.events.send(sessionId, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });
    const results = await waitFor(`${count} MCP tool result(s)`, async () => {
      const evs = (await events(sessionId)).slice(before).filter((e) => e.type === "agent.mcp_tool_result");
      return evs.length >= count ? evs : undefined;
    });
    await waitFor("the session to be idle", async () => ((await client.beta.sessions.retrieve(sessionId)).status === "idle" ? true : undefined));
    return results.map((e) => ({ is_error: Boolean((e as { is_error?: boolean }).is_error), text: JSON.stringify((e as { content?: unknown }).content) }));
  }

  async function events(sessionId: string): Promise<Array<{ type: string }>> {
    const out: Array<{ type: string }> = [];
    for await (const e of client.beta.sessions.events.list(sessionId)) out.push(e as { type: string });
    return out;
  }

  it("scrubs captured bodies and refuses a private token endpoint before any request (unit)", async () => {
    assert.equal(scrubBody(JSON.stringify({ error: "invalid_grant", refresh_token: "x", nested: { access_token: "y" } }), []), JSON.stringify({ error: "invalid_grant", refresh_token: "[redacted]", nested: { access_token: "[redacted]" } }));
    assert.equal(scrubBody("bad token RT-zzzz here", ["RT-zzzz"]), "bad token [redacted] here");
    let called = 0;
    const res = await exchangeRefreshToken(
      { CAMELFS_BACKEND: "cloudflare" },
      { client_id: "c", token_endpoint: "https://169.254.169.254/token", token_endpoint_auth: "none", scope: null, resource: null },
      { refreshToken: "r", clientSecret: null },
      { fetcher: async () => { called++; return new Response("{}"); } },
    );
    assert.equal(res.ok, false);
    assert.equal(called, 0, "no request to a blocked token endpoint");
    // A redirect from the token endpoint is not followed.
    const redirected = await exchangeRefreshToken(
      {},
      { client_id: "c", token_endpoint: "https://auth.example.com/token", token_endpoint_auth: "none", scope: null, resource: null },
      { refreshToken: "r", clientSecret: null },
      { fetcher: async () => new Response(null, { status: 302, headers: { location: "https://10.0.0.1/" } }) },
    );
    assert.equal(redirected.ok, false);
  });

  it("refuses a wag credential with a 400 naming WAG_ISSUER_BASE_URL when the deployment has none, leaving the URL free", async () => {
    // This Worker sets no WAG_ISSUER_BASE_URL (credentials/wag.ts).
    const v = (await client.beta.vaults.create({ display_name: "no wag" })).id;
    await assert.rejects(
      client.beta.vaults.credentials.create(v, { auth: { type: "wag", mcp_server_url: `${fakeBase}/mcp/wagless` } } as never),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /WAG_ISSUER_BASE_URL/.test(err.message),
    );
    // Nothing was claimed: another credential for the same URL is accepted.
    const ok = await client.beta.vaults.credentials.create(v, { auth: { type: "static_bearer", mcp_server_url: `${fakeBase}/mcp/wagless`, token: "t-wagless" } });
    assert.equal(ok.auth.type, "static_bearer");
  });

  it("stores an mcp_oauth credential in the SDK's exact shape, with no secret on any read", async () => {
    vaultId = (await client.beta.vaults.create({ display_name: "OAuth" })).id;
    const expires = future(24 * 3600_000);
    const cred = await client.beta.vaults.credentials.create(vaultId, {
      display_name: "rot",
      auth: {
        type: "mcp_oauth",
        mcp_server_url: `${fakeBase}/mcp/rot`,
        access_token: "AT-R0",
        expires_at: expires,
        refresh: {
          client_id: "cid-rot",
          refresh_token: "RT-R0",
          token_endpoint: tokenEndpoint(),
          token_endpoint_auth: { type: "client_secret_basic", client_secret: CLIENT_SECRET },
          scope: "read write",
        },
      },
    });
    rotId = cred.id;
    assert.deepEqual(Object.keys(cred).sort(), ["archived_at", "auth", "created_at", "display_name", "id", "metadata", "type", "updated_at", "vault_id"]);
    assert.deepEqual(cred.auth, {
      expires_at: new Date(Date.parse(expires)).toISOString(),
      mcp_server_url: `${fakeBase}/mcp/rot`,
      refresh: { client_id: "cid-rot", resource: null, scope: "read write", token_endpoint: tokenEndpoint(), token_endpoint_auth: { type: "client_secret_basic" } },
      type: "mcp_oauth",
    });
    noSecret("create", cred);
    noSecret("retrieve", await client.beta.vaults.credentials.retrieve(rotId, { vault_id: vaultId }));
    noSecret("list", (await client.beta.vaults.credentials.list(vaultId)).data);
    noSecret("raw read", await (await fetch(`${workerUrl}/anthropic/v1/vaults/${vaultId}/credentials/${rotId}`, { headers: { "x-api-key": tenantKey } })).text());
  });

  it("refuses a private or non-https token endpoint, a past expiry and changes to locked fields", async () => {
    const base = { type: "mcp_oauth" as const, mcp_server_url: `${fakeBase}/mcp/x`, access_token: "AT-X0" };
    for (const endpoint of ["https://10.0.0.1/token", "https://metadata.google.internal/token", "http://auth.example.com/token", "https://user:pw@auth.example.com/token"]) {
      await assert.rejects(
        client.beta.vaults.credentials.create(vaultId, { auth: { ...base, refresh: { client_id: "c", refresh_token: "RT-X0", token_endpoint: endpoint, token_endpoint_auth: { type: "none" } } } }),
        (err: unknown) => err instanceof Anthropic.BadRequestError && /token_endpoint/.test(err.message),
        endpoint,
      );
    }
    await assert.rejects(
      client.beta.vaults.credentials.create(vaultId, { auth: { ...base, expires_at: new Date(Date.now() - 60_000).toISOString() } }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /future/.test(err.message),
    );
    await assert.rejects(
      client.beta.vaults.credentials.create(vaultId, { auth: { ...base, refresh: { client_id: "c", refresh_token: "RT-X0", token_endpoint: tokenEndpoint(), token_endpoint_auth: { type: "client_secret_post" } as never } } }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /client_secret/.test(err.message),
    );
    await assert.rejects(
      client.beta.vaults.credentials.update(rotId, { vault_id: vaultId, auth: { type: "mcp_oauth", refresh: { token_endpoint: "https://other.example.com/token" } as never } }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /cannot be changed/.test(err.message),
    );
    await assert.rejects(
      client.beta.vaults.credentials.update(rotId, { vault_id: vaultId, auth: { type: "static_bearer", token: "x" } }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /mcp_oauth/.test(err.message),
    );
    noSecret("logs so far", logs.join(""));
  });

  it("refreshes on an MCP 401 with the credential's client authentication and rotates the refresh token", async () => {
    const agent = await client.beta.agents.create({
      name: "oauth",
      model: "mock/default",
      mcp_servers: [{ type: "url", name: "rot", url: `${fakeBase}/mcp/rot` }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "rot", default_config: allowAll }],
    });
    envId = (await client.beta.environments.create({ name: "open", config: { type: "cloud" } })).id;
    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: envId, vault_ids: [vaultId] });
    const before = (await client.beta.vaults.credentials.retrieve(rotId, { vault_id: vaultId })).updated_at;
    // Discovery: AT-R0 is rejected and refreshed (RT-R0) to AT-R1. The tools/call revokes AT-R1: its 401 is refreshed
    // again with the rotated refresh token (RT-R1), and the call is retried with AT-R2.
    const [result] = await send(session.id, callTool("rot__lookup"), 1);
    assert.equal(result!.is_error, false, result!.text);
    assert.match(result!.text, /ok-\/mcp\/rot/);
    assert.deepEqual(exchanges.map((e) => e.refresh), ["RT-R0", "RT-R1"], "one exchange per rejected token, each with the newest refresh token");
    for (const e of exchanges) {
      assert.equal(e.basic, `Basic ${Buffer.from(`cid-rot:${CLIENT_SECRET}`).toString("base64")}`);
      assert.equal(e.postSecret, null, "client_secret_basic sends no secret in the body");
      assert.equal(e.scope, "read write");
    }
    const calls = mcpRequests.filter((r) => r.path === "/mcp/rot" && r.method === "tools/call").map((r) => r.authorization);
    assert.deepEqual(calls, ["Bearer AT-R1", "Bearer AT-R2"], "the call was retried once with the refreshed token");
    // The stored access token, expiry and refresh token were updated.
    const cred = await client.beta.vaults.credentials.retrieve(rotId, { vault_id: vaultId });
    assert.ok(cred.updated_at > before);
    const exp = Date.parse((cred.auth as { expires_at: string }).expires_at);
    assert.ok(Math.abs(exp - (Date.now() + 3600_000)) < 120_000, "expires_at follows expires_in");
    noSecret("credential after refresh", cred);
    // The next turn starts with the stored (refreshed) token: no exchange, and the agent's server carries the vault
    // reference, never the token.
    const from = mcpRequests.length;
    const [again] = await send(session.id, callTool("rot__lookup"), 1);
    assert.equal(again!.is_error, false, again!.text);
    assert.equal(exchanges.length, 2);
    assert.ok(mcpRequests.slice(from).every((r) => r.path !== "/mcp/rot" || r.authorization === "Bearer AT-R2"));
    const native = await (await fetch(`${workerUrl}/v2/agents/cma_${session.id}`, { headers: { authorization: `Bearer ${tenantKey}` } })).text();
    noSecret("native agent", native);
    const rot = (JSON.parse(native) as { mcpServers: Array<{ name: string; vaultOAuth?: unknown; headers?: unknown }> }).mcpServers.find((m) => m.name === "rot");
    assert.deepEqual(rot?.vaultOAuth, { facade: "cma", credentialId: rotId });
    assert.deepEqual(rot?.headers, { Authorization: "***" });
  });

  it("refreshes through a same-origin redirect; a redirect to another origin never gets the token or a refresh", async () => {
    const oauth = (name: string, family: string) =>
      client.beta.vaults.credentials.create(vaultId, {
        display_name: name,
        auth: {
          type: "mcp_oauth",
          mcp_server_url: `${fakeBase}/mcp/${name}`,
          access_token: `AT-${family}0`,
          expires_at: future(24 * 3600_000),
          refresh: { client_id: `cid-${name}`, refresh_token: `RT-${family}0`, token_endpoint: tokenEndpoint(), token_endpoint_auth: { type: "none" } },
        },
      } as never);
    SECRETS.add("AT-H0").add("RT-H0").add("AT-W0").add("RT-W0");
    validAccess.add("AT-H0");
    validAccess.add("AT-W0");
    await oauth("hop", "H");
    await oauth("away", "W");
    // Same origin: /mcp/hop answers 307 to /mcp/hop-target, which keeps the credentials (lib/mcp-redirect.ts). Its
    // first tools/call revokes AT-H0: the 401 is refreshed and the call retried through the redirect with AT-H1.
    const hop = await client.beta.agents.create({
      name: "hop",
      model: "mock/default",
      mcp_servers: [{ type: "url", name: "hop", url: `${fakeBase}/mcp/hop` }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "hop", default_config: allowAll }],
    });
    const s1 = await client.beta.sessions.create({ agent: hop.id, environment_id: envId, vault_ids: [vaultId] });
    const [result] = await send(s1.id, callTool("hop__lookup"), 1);
    assert.equal(result!.is_error, false, result!.text);
    assert.match(result!.text, /ok-\/mcp\/hop-target/);
    assert.deepEqual(exchanges.filter((e) => e.refresh.startsWith("RT-H")).map((e) => e.refresh), ["RT-H0"]);
    const calls = mcpRequests.filter((r) => r.path === "/mcp/hop-target" && r.method === "tools/call").map((r) => r.authorization);
    assert.deepEqual(calls, ["Bearer AT-H0", "Bearer AT-H1"]);

    // Another origin: its 401 is not the configured server's, so nothing is refreshed and no token is sent there.
    const away = await client.beta.agents.create({
      name: "away",
      model: "mock/default",
      mcp_servers: [{ type: "url", name: "away", url: `${fakeBase}/mcp/away` }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "away", default_config: allowAll }],
    });
    const s2 = await client.beta.sessions.create({ agent: away.id, environment_id: envId, vault_ids: [vaultId] });
    await client.beta.sessions.events.send(s2.id, { events: [{ type: "user.message", content: [{ type: "text", text: callTool("away__lookup") }] }] });
    await waitFor("the away request", async () => (otherRequests.length > 0 ? true : undefined));
    await waitFor("the session to be idle", async () => ((await client.beta.sessions.retrieve(s2.id)).status === "idle" ? true : undefined));
    assert.ok(otherRequests.every((r) => r.authorization === null), JSON.stringify(otherRequests));
    assert.equal(exchanges.filter((e) => e.refresh.startsWith("RT-W")).length, 0, "a 401 from another origin is never refreshed");
    noSecret("logs so far", logs.join(""));
  });

  it("concurrent validations share one exchange; validate reports Anthropic's verdicts", async () => {
    // The server stops accepting AT-R2: every probe gets a 401, and the refresh succeeds once.
    validAccess.delete("AT-R2");
    const n = exchanges.length;
    const results = await Promise.all([0, 1, 2].map(() => client.beta.vaults.credentials.mcpOAuthValidate(rotId, { vault_id: vaultId })));
    assert.equal(exchanges.length - n, 1, "one exchange for three concurrent validations");
    for (const v of results) {
      assert.deepEqual(Object.keys(v).sort(), ["credential_id", "has_refresh_token", "mcp_probe", "refresh", "status", "type", "validated_at", "vault_id"]);
      assert.equal(v.type, "vault_credential_validation");
      assert.equal(v.has_refresh_token, true);
      noSecret("validate", v);
    }
    const refreshed = results.find((v) => v.refresh?.status === "succeeded");
    assert.ok(refreshed, JSON.stringify(results.map((v) => v.status)));
    assert.equal(refreshed!.status, "unknown", "a refresh that succeeded leaves the new token untested");
    assert.equal(refreshed!.mcp_probe?.method, "initialize");
    assert.equal(refreshed!.mcp_probe?.http_response?.status_code, 401);
    // With the refreshed token in place, the probe passes.
    const valid = await client.beta.vaults.credentials.mcpOAuthValidate(rotId, { vault_id: vaultId });
    assert.equal(valid.status, "valid");
    assert.equal(valid.mcp_probe, null);
    assert.equal(valid.refresh, null);
  });

  it("a refused refresh is mcp_oauth_reauth_required on the MCP call, marks the credential, and an update clears it", async () => {
    const bad = await client.beta.vaults.credentials.create(vaultId, {
      auth: {
        type: "mcp_oauth",
        mcp_server_url: `${fakeBase}/mcp/bad`,
        access_token: "AT-B0",
        refresh: { client_id: "cid-bad", refresh_token: "RT-BAD-1", token_endpoint: tokenEndpoint(), token_endpoint_auth: { type: "none" } },
      },
    });
    assert.equal((bad.auth as { expires_at: string | null }).expires_at, null, "no expiry given: unknown");
    const agent = await client.beta.agents.create({
      name: "bad",
      model: "mock/default",
      mcp_servers: [{ type: "url", name: "bad", url: `${fakeBase}/mcp/bad` }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "bad", default_config: allowAll }],
    });
    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: envId, vault_ids: [vaultId] });
    const n = exchanges.length;
    const [first] = await send(session.id, callTool("bad__lookup"), 1);
    assert.equal(first!.is_error, true);
    assert.match(first!.text, /mcp_oauth_reauth_required/);
    assert.match(first!.text, /invalid_grant/);
    noSecret("tool result", first);
    assert.deepEqual(exchanges.slice(n).map((e) => [e.refresh, e.clientId, e.basic]), [["RT-BAD-1", "cid-bad", null]], "`none` sends client_id in the body");
    // Marked: the next 401 fails by name without another exchange.
    const [second] = await send(session.id, callTool("bad__lookup"), 1);
    assert.match(second!.text, /mcp_oauth_reauth_required/);
    assert.equal(exchanges.length - n, 1, "a marked credential is not refreshed again");
    // validate tries the refresh again (Anthropic's diagnostic) and reports the token endpoint's answer, scrubbed.
    dead.add("/mcp/bad");
    const invalid = await client.beta.vaults.credentials.mcpOAuthValidate(bad.id, { vault_id: vaultId });
    assert.equal(invalid.status, "invalid");
    assert.equal(invalid.refresh?.status, "failed");
    assert.equal(invalid.refresh?.http_response?.status_code, 400);
    assert.match(invalid.refresh?.http_response?.body ?? "", /invalid_grant/);
    noSecret("validate (refused)", invalid);
    // A new refresh token clears the mark: the next validation refreshes.
    liveRefresh.set("RT-FIX-1", "F");
    await client.beta.vaults.credentials.update(bad.id, { vault_id: vaultId, auth: { type: "mcp_oauth", refresh: { refresh_token: "RT-FIX-1" } } });
    const fixed = await client.beta.vaults.credentials.mcpOAuthValidate(bad.id, { vault_id: vaultId });
    assert.equal(fixed.refresh?.status, "succeeded");
    assert.equal(fixed.status, "unknown");
  });

  it("a transient token endpoint failure is mcp_oauth_refresh_failed and leaves the credential unmarked", async () => {
    const flaky = await client.beta.vaults.credentials.create(vaultId, {
      auth: {
        type: "mcp_oauth",
        mcp_server_url: `${fakeBase}/mcp/flaky`,
        access_token: "AT-FL0",
        refresh: { client_id: "cid-flaky", refresh_token: "RT-503-1", token_endpoint: tokenEndpoint(), token_endpoint_auth: { type: "client_secret_post", client_secret: "cs-flaky-1" } },
      },
    });
    const n = exchanges.length;
    const v1 = await client.beta.vaults.credentials.mcpOAuthValidate(flaky.id, { vault_id: vaultId });
    assert.equal(v1.status, "unknown");
    assert.equal(v1.refresh?.status, "failed");
    assert.equal(v1.refresh?.http_response?.status_code, 503);
    assert.equal(exchanges.at(-1)!.postSecret, "cs-flaky-1", "client_secret_post sends the secret in the body");
    assert.equal(exchanges.at(-1)!.basic, null);
    // The server accepts AT-FL0 for discovery but rejects it on calls: the call's refresh fails transiently.
    validAccess.add("AT-FL0");
    callsRejected.add("/mcp/flaky");
    const agent = await client.beta.agents.create({
      name: "flaky",
      model: "mock/default",
      mcp_servers: [{ type: "url", name: "flaky", url: `${fakeBase}/mcp/flaky` }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "flaky", default_config: allowAll }],
    });
    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: envId, vault_ids: [vaultId] });
    const [first] = await send(session.id, callTool("flaky__lookup"), 1);
    assert.equal(first!.is_error, true);
    assert.match(first!.text, /mcp_oauth_refresh_failed/);
    assert.match(first!.text, /HTTP 503/);
    noSecret("tool result", first);
    // Not marked: the next call tries the token endpoint again.
    const m = exchanges.length;
    const [second] = await send(session.id, callTool("flaky__lookup"), 1);
    assert.match(second!.text, /mcp_oauth_refresh_failed/);
    assert.equal(exchanges.length - m, 1);
    assert.equal(exchanges.length - n, 3);
  });

  it("refreshes before the turn when the access token expires within five minutes", async () => {
    await client.beta.vaults.credentials.create(vaultId, {
      auth: {
        type: "mcp_oauth",
        mcp_server_url: `${fakeBase}/mcp/soon`,
        access_token: "AT-S0",
        expires_at: future(60_000),
        refresh: { client_id: "cid-soon", refresh_token: "RT-S0", token_endpoint: tokenEndpoint(), token_endpoint_auth: { type: "none" } },
      },
    });
    const agent = await client.beta.agents.create({
      name: "soon",
      model: "mock/default",
      mcp_servers: [{ type: "url", name: "soon", url: `${fakeBase}/mcp/soon` }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "soon", default_config: allowAll }],
    });
    const from = mcpRequests.length;
    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: envId, vault_ids: [vaultId] });
    const [res] = await send(session.id, callTool("soon__lookup"), 1);
    assert.equal(res!.is_error, false, res!.text);
    const seen = new Set(mcpRequests.slice(from).filter((r) => r.path === "/mcp/soon").map((r) => r.authorization));
    assert.deepEqual([...seen], ["Bearer AT-S1"], "the expiring token never reached the server");
    assert.deepEqual(exchanges.filter((e) => e.refresh.startsWith("RT-S")).map((e) => e.refresh), ["RT-S0"]);
  });

  it("archiving purges the OAuth secrets; no secret was ever logged", async () => {
    const archived = await client.beta.vaults.credentials.archive(rotId, { vault_id: vaultId });
    assert.ok(archived.archived_at);
    assert.equal((archived.auth as { type: string }).type, "mcp_oauth");
    const v = await client.beta.vaults.credentials.mcpOAuthValidate(rotId, { vault_id: vaultId });
    assert.equal(v.status, "invalid");
    assert.equal(v.mcp_probe, null);
    noSecret("logs", logs.join(""));
  });
});
