import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { sealConsoleSession } from "../ingress/console.ts";
import ingressWorker from "../ingress/index.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";

/**
 * Authorization codes are single-use and refresh tokens rotate once, even when several token requests arrive at the
 * same time (RFC 6749 §4.1.2, §10.4). Both are consumed with an R2 conditional write.
 */

const ADMIN_KEY = "test-admin-secret-oauth-single-use";
const VAULT_SECRET = "test-vault-secret-oauth-single-use-32b";
const CONSOLE_SESSION_SECRET = "test-console-session-secret-oauth-single-use";
const ORIGIN = "https://run.camelai.com";
const REDIRECT_URI = "https://chatgpt.com/connector_platform_oauth_redirect";
const CODE_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk_single_use_0123456789";
const CONCURRENCY = 8;

const form = { "Content-Type": "application/x-www-form-urlencoded" };

test("authorization codes and refresh tokens are consumed exactly once under concurrent token requests", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-oauth-single-use-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(
    config,
    JSON.stringify({
      name: "oauth-single-use-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        SIGNUP_MODE: "open",
        AUTH_RATE_LIMIT_ENABLED: "false",
        ADMIN_SECRET: ADMIN_KEY,
        VAULT_SECRET,
        PUBLIC_HOSTNAMES: "run.camelai.com,agents.camelai.dev",
        VOICE_PUBLIC_URL: ORIGIN,
        CAMELFS_BACKEND: "cloudflare",
        ALLOW_MOCK_MODELS: "1",
      },
      r2_buckets: [
        { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" },
        { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" },
      ],
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" }, { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
        ],
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["SignupGuardDO", "TenantDO", "AgentDO"] },
        { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
      ],
    }),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());

  const ingressEnv = {
    ...CAMELAI_INGRESS,
    V2: {
      fetch: async (req: Request) =>
        (await worker.fetch(req.url, {
          method: req.method,
          headers: [...req.headers.entries()],
          body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
        })) as unknown as Response,
    },
    ADMIN_SECRET: ADMIN_KEY,
    CONSOLE_SESSION_SECRET,
    ASSETS: { fetch: async () => new Response("<!doctype html><html></html>", { headers: { "content-type": "text/html" } }) },
  };
  const ingressFetch = (path: string, init?: RequestInit) => ingressWorker.fetch(new Request(`${ORIGIN}${path}`, init), ingressEnv);

  // A registered public client and a signed-in user.
  const reg = await ingressFetch("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: [REDIRECT_URI] }),
  });
  assert.equal(reg.status, 201);
  const clientId = ((await reg.json()) as { client_id: string }).client_id;

  const signup = await worker.fetch(`${ORIGIN}/v2/admin/console/oauth-login`, {
    method: "POST",
    headers: { "X-Admin-Key": ADMIN_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: "google", externalId: "google-single-use-1", emailVerified: true,
      email: "single-use@example.com", login: "single-use@example.com", name: "Single Use",
    }),
  });
  assert.equal(signup.status, 200);
  const user = (await signup.json()) as { tenantId: string; apiKey: string; email: string };
  const sessionCookie = await sealConsoleSession(
    {
      tenantId: user.tenantId, apiKey: user.apiKey, email: user.email, login: user.email, name: "Single Use",
      provider: "google", identityVerified: true, exp: Date.now() + 3600_000,
    },
    CONSOLE_SESSION_SECRET,
  );

  const authorizeCode = async (): Promise<string> => {
    const query = new URLSearchParams({
      client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code",
      code_challenge: createHash("sha256").update(CODE_VERIFIER).digest("base64url"),
      code_challenge_method: "S256", state: "st", scope: "agents mcp", resource: `${ORIGIN}/mcp`,
    });
    const consent = await ingressFetch(`/oauth/authorize?${query}`, { headers: { Cookie: `cr_console=${sessionCookie}` } });
    assert.equal(consent.status, 200);
    const csrf = /name="csrf_token"\s+value="([^"]+)"/.exec(await consent.text())?.[1];
    const nonce = /cr_oauth_csrf=([^;]+)/.exec(consent.headers.get("set-cookie") ?? "")?.[1];
    assert.ok(csrf && nonce);
    query.set("decision", "allow");
    query.set("csrf_token", csrf);
    const approved = await ingressFetch("/oauth/authorize", {
      method: "POST",
      headers: { ...form, Cookie: `cr_console=${sessionCookie}; cr_oauth_csrf=${nonce}`, Origin: ORIGIN },
      body: query.toString(),
    });
    assert.equal(approved.status, 302);
    const code = new URL(approved.headers.get("location")!).searchParams.get("code");
    assert.match(code ?? "", /^arc_/);
    return code!;
  };

  type TokenBody = { access_token?: string; refresh_token?: string; error?: string };
  const token = async (params: Record<string, string>): Promise<{ status: number; body: TokenBody }> => {
    const res = await ingressFetch("/oauth/token", {
      method: "POST", headers: form, body: new URLSearchParams({ client_id: clientId, ...params }).toString(),
    });
    return { status: res.status, body: (await res.json()) as TokenBody };
  };
  const exchange = (code: string) =>
    token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, code_verifier: CODE_VERIFIER, resource: `${ORIGIN}/mcp` });
  const refresh = (refreshToken: string) => token({ grant_type: "refresh_token", refresh_token: refreshToken, resource: `${ORIGIN}/mcp` });
  const mcpStatus = async (accessToken: string) =>
    (await ingressFetch("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
    })).status;

  await t.test("concurrent redemptions of one code: exactly one succeeds", async () => {
    const code = await authorizeCode();
    const results = await Promise.all(Array.from({ length: CONCURRENCY }, () => exchange(code)));
    const ok = results.filter((r) => r.status === 200);
    const rejected = results.filter((r) => r.status !== 200);
    assert.equal(ok.length, 1, `expected one success, got ${JSON.stringify(results.map((r) => r.status))}`);
    assert.match(ok[0]!.body.access_token ?? "", /^aro_/);
    assert.equal(rejected.length, CONCURRENCY - 1);
    for (const r of rejected) {
      assert.equal(r.status, 400);
      assert.equal(r.body.error, "invalid_grant");
    }
  });

  await t.test("a code presented again after redemption is rejected and revokes the tokens issued for it", async () => {
    const code = await authorizeCode();
    const first = await exchange(code);
    assert.equal(first.status, 200);
    assert.equal(await mcpStatus(first.body.access_token!), 200);

    const again = await exchange(code);
    assert.equal(again.status, 400);
    assert.equal(again.body.error, "invalid_grant");

    assert.equal(await mcpStatus(first.body.access_token!), 401);
    const deadRefresh = await refresh(first.body.refresh_token!);
    assert.equal(deadRefresh.status, 400);
    assert.equal(deadRefresh.body.error, "invalid_grant");
  });

  await t.test("concurrent rotations of one refresh token mint a single successor", async () => {
    const issued = await exchange(await authorizeCode());
    assert.equal(issued.status, 200);

    const results = await Promise.all(Array.from({ length: CONCURRENCY }, () => refresh(issued.body.refresh_token!)));
    for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));
    const successors = new Set(results.map((r) => r.body.refresh_token));
    assert.equal(successors.size, 1, "every concurrent rotation within the grace window returns the same successor");
    assert.equal(new Set(results.map((r) => r.body.access_token)).size, 1);
    const [successor] = [...successors];
    assert.notEqual(successor, issued.body.refresh_token);

    // The single successor is live and rotates normally.
    assert.equal(await mcpStatus(results[0]!.body.access_token!), 200);
    const next = await refresh(successor!);
    assert.equal(next.status, 200);
    assert.notEqual(next.body.refresh_token, successor);
  });
});
