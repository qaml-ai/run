import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type {
  AdminAccountDetail,
  AdminAcquisition,
  AdminMcp,
  AdminUsage,
} from "../../shared/ops-types.ts";
import { openConsoleSession, sealConsoleSession, type SessionPayload } from "../ingress/console.ts";
import ingressWorker from "../ingress/index.ts";
import { withOpsMcp } from "./helpers/ops-mcp.ts";
import { mcpClientKind } from "../worker/src/mcp-client-kind.ts";
import { isLegacyV1ClientId, resolveOAuthAuthorizeIssuer } from "../worker/src/oauth-issuer.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";
import { MCP_ACCEPT, pkceS256, readMcpJson } from "./helpers/mcp-client.ts";

const ADMIN_KEY = "test-admin-secret-oauth-mcp";
const VAULT_SECRET = "test-vault-secret-oauth-mcp-32bytes";
const CONSOLE_SESSION_SECRET = "test-console-session-secret-oauth-mcp";
const ORIGIN = "https://run.camelai.com";

test("mcpClientKind classifies ChatGPT, Claude, Codex, and other clients from OAuth metadata", () => {
  assert.equal(mcpClientKind("Some App", ["https://chatgpt.com/connector_platform_oauth_redirect"]), "chatgpt");
  assert.equal(mcpClientKind("Some App", ["https://chat.openai.com/aip/g/oauth/callback"]), "chatgpt");
  assert.equal(mcpClientKind("Some App", ["https://claude.ai/api/mcp/auth_callback"]), "claude");
  assert.equal(mcpClientKind("Codex", ["http://127.0.0.1:4321/callback"]), "codex");
  assert.equal(mcpClientKind("Claude Code", ["http://localhost:8787/cb"]), "claude");
  assert.equal(mcpClientKind("Cursor", ["cursor://oauth/callback"]), "other");
});

test("resolveOAuthAuthorizeIssuer preserves legacy v1 issuer (https://agents.camelai.dev) for migrated v1 signed client_ids", () => {
  const legacyChatGptClientId =
    "mcp_eyJuIjoiQ2hhdEdQVCIsInIiOlsiaHR0cHM6Ly9jaGF0Z3B0LmNvbS9jb25uZWN0b3JfcGxhdGZvcm1fb2F1dGhfcmVkaXJlY3QiXSwibSI6Im5vbmUiLCJpIjoibGRBSFMyNlM0RThucU5LayJ9.ipi9w36FyzVH1Rq-c9yl1dVQ7c8ye7Yr";
  const v2ClientId = "mcp_476fd9244ff2d00b5508dbc937ff7e50";

  assert.equal(isLegacyV1ClientId(legacyChatGptClientId), true);
  assert.equal(isLegacyV1ClientId(v2ClientId), false);
  assert.equal(isLegacyV1ClientId("mcp_bad..id"), false);

  assert.equal(resolveOAuthAuthorizeIssuer("https://run.camelai.com", legacyChatGptClientId), "https://agents.camelai.dev");
  assert.equal(resolveOAuthAuthorizeIssuer("https://run.camelai.com", v2ClientId), "https://run.camelai.com");
  assert.equal(resolveOAuthAuthorizeIssuer("https://run.camelai.com", undefined), "https://run.camelai.com");
  assert.equal(resolveOAuthAuthorizeIssuer("https://run-staging.camelai.dev", legacyChatGptClientId), "https://run-staging.camelai.dev");
});

test("v2 OAuth 2.1 Authorization Server + Hosted MCP + Ops Attribution end-to-end (R2-backed, zero DO changes)", async (t) => {
  // The API Worker checks console GitHub sign-ins against GitHub itself (console OAuth proof, review R2). It runs in
  // its own workerd process, out of reach of the in-process fetch mock below, so it gets a local fake GitHub API that
  // answers for the same user as the mock.
  const fakeGithub = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== "Bearer ops-reauth-test-only") { res.statusCode = 401; res.end("{}"); return; }
    if (req.url === "/user") { res.end(JSON.stringify({ id: 82374, login: "ops-reauth-operator", name: "Ops Operator" })); return; }
    if (req.url?.startsWith("/user/emails")) {
      res.end(JSON.stringify([{ email: "ops-reauth@camelai.com", primary: true, verified: true }]));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>(resolve => fakeGithub.listen(0, "127.0.0.1", resolve));
  t.after(() => { fakeGithub.closeAllConnections(); fakeGithub.close(); });
  const fakeGithubUrl = `http://127.0.0.1:${(fakeGithub.address() as { port: number }).port}`;
  const dir = mkdtempSync(join(tmpdir(), "camelrun-oauth-mcp-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(
    config,
    JSON.stringify({
      name: "oauth-mcp-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { SIGNUP_MODE: "open", AUTH_RATE_LIMIT_ENABLED: "false",
        ADMIN_SECRET: ADMIN_KEY,
        OPS_REPORT_SOURCE: "live",
        VAULT_SECRET,
        PUBLIC_HOSTNAMES: "run.camelai.com,agents.camelai.dev",
        CAMELFS_BACKEND: "cloudflare",
        ALLOW_MOCK_MODELS: "1",
        VOICE_PUBLIC_URL: ORIGIN,
        GITHUB_API_URL: fakeGithubUrl,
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

  // Wire v2 ingress in front of the real Miniflare worker
  const ingressEnv = withOpsMcp({
    ...CAMELAI_INGRESS, V2: {
      fetch: async (req: Request) => {
        const res = await worker.fetch(req.url, {
          method: req.method,
          headers: [...req.headers.entries()],
          body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
        });
        return res as unknown as Response;
      },
    },
    ADMIN_SECRET: ADMIN_KEY,
    CONSOLE_SESSION_SECRET,
    OPS_ALLOWED_EMAILS: "alice@example.com",
    ASSETS: {
      fetch: async () => new Response("<!doctype html><html><body>console</body></html>", { status: 200, headers: { "content-type": "text/html" } }),
    },
  });

  const ingressFetch = (path: string, init?: RequestInit) =>
    ingressWorker.fetch(new Request(`${ORIGIN}${path}`, init), ingressEnv);

  const adminFetch = (path: string, init?: { method?: string; body?: string }) =>
    worker.fetch(`${ORIGIN}${path}`, {
      method: init?.method ?? "GET",
      headers: {
        "X-Admin-Key": ADMIN_KEY,
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(init?.body ? { body: init.body } : {}),
      signal: AbortSignal.timeout(15_000),
    });

  // 1. OAuth 2.1 Discovery Metadata (RFC 8414 & RFC 9728)
  const asMetaRes = await ingressFetch("/.well-known/oauth-authorization-server");
  assert.equal(asMetaRes.status, 200);
  const asMeta = (await asMetaRes.json()) as Record<string, unknown>;
  assert.equal(asMeta.issuer, ORIGIN);
  assert.equal(asMeta.authorization_endpoint, `${ORIGIN}/oauth/authorize`);
  assert.equal(asMeta.token_endpoint, `${ORIGIN}/oauth/token`);
  assert.equal(asMeta.registration_endpoint, `${ORIGIN}/oauth/register`);
  assert.equal(asMeta.revocation_endpoint, `${ORIGIN}/oauth/revoke`);
  assert.deepEqual(asMeta.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(asMeta.grant_types_supported, ["authorization_code", "refresh_token"]);
  assert.deepEqual(asMeta.response_types_supported, ["code"]);
  assert.deepEqual(asMeta.scopes_supported, ["agents", "mcp", "credential:read", "credential:write"]);

  for (const [metaPath, expectedResource] of [
    ["/.well-known/oauth-protected-resource", `${ORIGIN}/mcp`],
    ["/.well-known/oauth-protected-resource/mcp", `${ORIGIN}/mcp`],
    ["/.well-known/oauth-protected-resource/v2/mcp", `${ORIGIN}/v2/mcp`],
    ["/.well-known/oauth-protected-resource/ops/mcp", `${ORIGIN}/ops/mcp`],
  ] as const) {
    const res = await ingressFetch(metaPath);
    assert.equal(res.status, 200, metaPath);
    const body = (await res.json()) as { resource: string; authorization_servers: string[]; scopes_supported: string[] };
    assert.equal(body.resource, expectedResource, metaPath);
    assert.deepEqual(body.authorization_servers, [ORIGIN], metaPath);
    assert.deepEqual(body.scopes_supported, metaPath.includes("/ops/") ? ["agents"] : ["agents", "credential:read", "credential:write"], metaPath);
  }

  // Unauthenticated /mcp returns 401 pointing to /.well-known/oauth-protected-resource/mcp
  const unauthMcp = await ingressFetch("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: MCP_ACCEPT },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });
  assert.equal(unauthMcp.status, 401);
  assert.match(
    unauthMcp.headers.get("www-authenticate") ?? "",
    /resource_metadata="https:\/\/run\.camelai\.com\/\.well-known\/oauth-protected-resource\/mcp"/,
  );

  // 2. RFC 7591 Dynamic Client Registration (ChatGPT)
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const regRes = await ingressFetch("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "ChatGPT",
      redirect_uris: [redirectUri],
    }),
  });
  assert.equal(regRes.status, 201);
  const client = (await regRes.json()) as {
    client_id: string;
    client_name: string;
    redirect_uris: string[];
    token_endpoint_auth_method: string;
  };
  assert.match(client.client_id, /^mcp_[a-f0-9]+$/);
  assert.equal(client.client_name, "ChatGPT");
  assert.deepEqual(client.redirect_uris, [redirectUri]);
  assert.equal(client.token_endpoint_auth_method, "none");

  // 3. Provision a self-serve user (Alice) via Console auth backend
  const signupRes = await adminFetch("/v2/admin/console/oauth-login", {
    method: "POST",
    body: JSON.stringify({
      provider: "google",
      externalId: "google-alice-1",
      emailVerified: true,
      email: "alice@example.com",
      login: "alice@example.com",
      name: "Alice User",
    }),
  });
  assert.equal(signupRes.status, 200);
  const alice = (await signupRes.json()) as { tenantId: string; apiKey: string; email: string };

  // Also grant Alice credits so mock agent runs succeed
  const creditRes = await adminFetch("/v2/admin/ops/account/credits", {
    method: "POST",
    body: JSON.stringify({ tenantId: alice.tenantId, amountUsd: 5, note: "test credits" }),
  });
  assert.equal(creditRes.status, 200);

  // 4. Authorization Endpoint: unauthenticated -> redirects to /console/sign-in?next=...
  const codeVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk_extra_entropy_12345";
  const codeChallenge = pkceS256(codeVerifier);
  const authQuery = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state: "state-abc-123",
    scope: "agents mcp",
  }).toString();

  const unauthAuthz = await ingressFetch(`/oauth/authorize?${authQuery}`);
  assert.equal(unauthAuthz.status, 302);
  const signInLoc = unauthAuthz.headers.get("location") ?? "";
  assert.ok(signInLoc.startsWith("/console/sign-in?next="), `unexpected redirect: ${signInLoc}`);
  const decodedNext = decodeURIComponent(signInLoc.slice("/console/sign-in?next=".length));
  assert.equal(decodedNext, `/oauth/authorize?${authQuery}`);

  // Header-spoofing attempt through ingress MUST be stripped and rejected to sign-in
  const spoofAuthz = await ingressFetch(`/oauth/authorize?${authQuery}`, {
    headers: {
      "X-Admin-Key": ADMIN_KEY,
      "X-OAuth-Session": JSON.stringify({ tenantId: alice.tenantId, email: alice.email, provider: "google", opsAuthorized: true }),
    },
  });
  assert.equal(spoofAuthz.status, 302);
  assert.ok((spoofAuthz.headers.get("location") ?? "").startsWith("/console/sign-in?next="));

  // Verify Console password signup accepts `/oauth/authorize?...` in `next`
  const pwSignupRes = await ingressFetch("/console/auth/signup", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: ORIGIN,
      "X-Agent-Runtime-Console": "1",
    },
    body: JSON.stringify({
      email: "bob-oauth@example.com",
      password: "super-secure-password-123",
      name: "Bob OAuth",
      next: `/oauth/authorize?${authQuery}`,
    }),
  });
  assert.equal(pwSignupRes.status, 201);
  const pwSignupJson = (await pwSignupRes.json()) as { ok: boolean; next?: string };
  assert.equal(pwSignupJson.next, `/oauth/authorize?${authQuery}`);

  // 5. Authenticated Consent Screen via sealed Console session cookie
  const sessionCookie = await sealConsoleSession(
    {
      tenantId: alice.tenantId,
      apiKey: alice.apiKey,
      email: alice.email,
      login: alice.email,
      name: "Alice User",
      provider: "google",
      identityVerified: true,
      exp: Date.now() + 3600_000,
    },
    CONSOLE_SESSION_SECRET,
  );

  const consentRes = await ingressFetch(`/oauth/authorize?${authQuery}`, {
    headers: { Cookie: `cr_console=${sessionCookie}` },
  });
  assert.equal(consentRes.status, 200);
  const consentHtml = await consentRes.text();
  assert.match(consentHtml, /ChatGPT/);
  assert.match(consentHtml, /alice@example\.com/);
  assert.match(consentHtml, /Approve/);
  assert.match(consentHtml, /Deny/);

  const csrfMatch = /name="csrf_token"\s+value="([^"]+)"/.exec(consentHtml);
  assert.ok(csrfMatch?.[1], "expected csrf_token hidden input on consent page");
  const csrfToken = csrfMatch[1];
  const csrfCookieHeader = consentRes.headers.get("set-cookie") ?? "";
  const csrfCookieVal = /cr_oauth_csrf=([^;]+)/.exec(csrfCookieHeader)?.[1];
  assert.ok(csrfCookieVal, "expected cr_oauth_csrf cookie");
  const fullCookie = `cr_console=${sessionCookie}; cr_oauth_csrf=${csrfCookieVal}`;

  // Credential opt-in is limited to tenant resources and to the scopes shown during consent.
  const expanded = new URLSearchParams(authQuery);
  expanded.set("scope", "agents mcp credential:write");
  expanded.set("allow_credentials", "yes");
  const changedScope = await ingressFetch("/oauth/authorize", {
    method: "POST", headers: { Cookie: fullCookie, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
    body: `${expanded}&decision=allow&csrf_token=${encodeURIComponent(csrfToken)}`,
  });
  assert.equal(changedScope.status, 403);
  const offered = await ingressFetch(`/oauth/authorize?${expanded}`, { headers: { Cookie: fullCookie } });
  assert.equal(offered.status, 200);
  const offeredHtml = await offered.text();
  assert.ok(offeredHtml.includes('<input type="checkbox" name="allow_credentials" value="yes">'));
  assert.ok(!offeredHtml.includes('type="hidden" name="allow_credentials"'));
  assert.ok(offeredHtml.includes("create, rotate, attach, detach and delete credentials"));
  expanded.set("resource", `${ORIGIN}/v2/agents/example/mcp`);
  const perAgent = await ingressFetch(`/oauth/authorize?${expanded}`, { headers: { Cookie: fullCookie } });
  assert.equal(perAgent.status, 302);
  assert.equal(new URL(perAgent.headers.get("location")!).searchParams.get("error"), "invalid_scope");

  // Missing CSRF token -> 403
  const badCsrfRes = await ingressFetch("/oauth/authorize", {
    method: "POST",
    headers: {
      Cookie: fullCookie,
      Origin: ORIGIN,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: `${authQuery}&decision=allow&csrf_token=invalid`,
  });
  assert.equal(badCsrfRes.status, 403);

  // Deny decision -> 302 with error=access_denied
  const denyRes = await ingressFetch("/oauth/authorize", {
    method: "POST",
    headers: {
      Cookie: fullCookie,
      Origin: ORIGIN,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: `${authQuery}&decision=deny&csrf_token=${encodeURIComponent(csrfToken)}`,
  });
  assert.equal(denyRes.status, 302);
  const denyUrl = new URL(denyRes.headers.get("location")!);
  assert.equal(denyUrl.searchParams.get("error"), "access_denied");
  assert.equal(denyUrl.searchParams.get("state"), "state-abc-123");

  // Approve decision -> 302 with single-use PKCE auth code
  const approveRes = await ingressFetch("/oauth/authorize", {
    method: "POST",
    headers: {
      Cookie: fullCookie,
      Origin: ORIGIN,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: `${authQuery}&decision=allow&csrf_token=${encodeURIComponent(csrfToken)}`,
  });
  assert.equal(approveRes.status, 302);
  const callbackUrl = new URL(approveRes.headers.get("location")!);
  assert.equal(`${callbackUrl.origin}${callbackUrl.pathname}`, redirectUri);
  assert.equal(callbackUrl.searchParams.get("state"), "state-abc-123");
  assert.equal(callbackUrl.searchParams.get("iss"), ORIGIN);
  const authCode = callbackUrl.searchParams.get("code") ?? "";
  assert.match(authCode, /^arc_/);

  // 6. Token Exchange with PKCE S256: rejects wrong verifier, accepts right verifier
  const wrongPkceRes = await ingressFetch("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      code: authCode,
      redirect_uri: redirectUri,
      code_verifier: "wrong_verifier_with_valid_length_1234567890123456789012345",
    }).toString(),
  });
  assert.equal(wrongPkceRes.status, 400);
  assert.equal(((await wrongPkceRes.json()) as { error: string }).error, "invalid_grant");

  const tokenRes = await ingressFetch("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      code: authCode,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
      resource: `${ORIGIN}/mcp`,
    }).toString(),
  });
  assert.equal(tokenRes.status, 200);
  const tokens = (await tokenRes.json()) as {
    access_token: string;
    refresh_token: string;
    token_type: string;
    expires_in: number;
    scope: string;
  };
  assert.match(tokens.access_token, /^aro_/);
  assert.match(tokens.refresh_token, /^arr_/);
  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.expires_in, 3600);

  // 7. Call POST /mcp with Bearer aro_... -> initialize, whoami, upsert_agent, send_message, per-agent MCP
  const postMcp = (path: string, payload: unknown, token: string) =>
    ingressFetch(path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: MCP_ACCEPT,
      },
      body: JSON.stringify(payload),
    });

  const initRes = await postMcp(
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "ChatGPT", version: "1.0.0" },
      },
    },
    tokens.access_token,
  );
  assert.equal(initRes.status, 200);
  const initMsg = await readMcpJson(initRes);
  assert.equal(initMsg?.result?.serverInfo?.name, "camelrun");

  const whoamiRes = await postMcp(
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "whoami", arguments: {} },
    },
    tokens.access_token,
  );
  assert.equal(whoamiRes.status, 200);
  const whoamiMsg = await readMcpJson(whoamiRes);
  assert.equal(whoamiMsg?.result?.isError, undefined);
  const whoamiData = JSON.parse(whoamiMsg?.result?.content?.[0]?.text ?? "{}") as { tenantId: string; defaultModel: string };
  assert.equal(whoamiData.tenantId, alice.tenantId);
  assert.equal(whoamiData.defaultModel, "azure/gpt-6-luna");

  // Create an agent and run a turn via OAuth token (uses zero new TenantDO RPCs!)
  const upsertRes = await postMcp(
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "upsert_agent",
        arguments: {
          key: "chatgpt-helper",
          model: "mock/echo",
          instructions: "Helpful OAuth agent",
          keyScope: "oauth-keys",
        },
      },
    },
    tokens.access_token,
  );
  assert.equal(upsertRes.status, 200);
  const upsertMsg = await readMcpJson(upsertRes);
  assert.equal(upsertMsg?.result?.isError, undefined, JSON.stringify(upsertMsg));

  const listed = await readMcpJson(await postMcp("/mcp", {
    jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "list_agents", arguments: { prefix: "chatgpt-helper" } },
  }, tokens.access_token));
  assert.equal(JSON.parse(listed?.result?.content[0].text).agents[0].keyScope, "oauth-keys");

  // A connected app never wields the account's native credentials: upsert_agent from a definition that attaches one
  // is refused (403) for an OAuth session, and no agent is made. The same definition without credentials is fine.
  const authed = (method: string, path: string, body: unknown) =>
    ingressFetch(path, { method, headers: { Authorization: `Bearer ${alice.apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const credRes = await authed("PUT", "/v2/credentials/oauth-def-cred", { value: "oauth-def-secret-value-123", envName: "OAUTH_DEF_KEY", allowedHosts: ["api.example.com"] });
  assert.equal(credRes.status, 201, await credRes.text());
  const defRes = await authed("PUT", "/v2/definitions/oauth-cred-def", { credentials: [{ credential: "oauth-def-cred" }], network: { allowedHosts: ["api.example.com"] } });
  assert.equal(defRes.status, 200, await defRes.text());
  const refused = await readMcpJson(await postMcp("/mcp", {
    jsonrpc: "2.0", id: 34, method: "tools/call", params: { name: "upsert_agent", arguments: { key: "oauth-cred-agent", definition: "oauth-cred-def", model: "mock/echo" } },
  }, tokens.access_token));
  assert.equal(refused?.result?.isError, true, JSON.stringify(refused));
  assert.match(String(refused?.result?.content?.[0]?.text ?? ""), /^403 \(forbidden\)/);
  assert.match(String(refused?.result?.content?.[0]?.text ?? ""), /attaches credentials/);
  assert.doesNotMatch(JSON.stringify(refused), /oauth-def-secret-value-123/);
  const noAgent = await ingressFetch("/v2/agents/oauth-cred-agent", { headers: { Authorization: `Bearer ${alice.apiKey}` } });
  assert.equal(noAgent.status, 404, "no agent made by the refused upsert");
  assert.equal((await authed("PUT", "/v2/definitions/oauth-cred-def", { credentials: [], network: { allowedHosts: ["api.example.com"] } })).status, 200);
  const allowed = await readMcpJson(await postMcp("/mcp", {
    jsonrpc: "2.0", id: 35, method: "tools/call", params: { name: "upsert_agent", arguments: { key: "oauth-cred-agent", definition: "oauth-cred-def", model: "mock/echo" } },
  }, tokens.access_token));
  assert.equal(allowed?.result?.isError, undefined, JSON.stringify(allowed));

  // OAuth upsert_agent omitting model follows the account default (azure/gpt-6-luna)
  const defaultUpsertRes = await postMcp(
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: {
        name: "upsert_agent",
        arguments: {
          key: "chatgpt-default",
          instructions: "Helpful default OAuth agent",
        },
      },
    },
    tokens.access_token,
  );
  assert.equal(defaultUpsertRes.status, 200);
  const defaultUpsertMsg = await readMcpJson(defaultUpsertRes);
  assert.equal(defaultUpsertMsg?.result?.isError, undefined, JSON.stringify(defaultUpsertMsg));
  const listedDefault = await readMcpJson(await postMcp("/mcp", {
    jsonrpc: "2.0", id: 33, method: "tools/call", params: { name: "list_agents", arguments: { prefix: "chatgpt-default" } },
  }, tokens.access_token));
  const defaultAgentRow = JSON.parse(listedDefault?.result?.content[0].text).agents[0] as { model: string; effectiveModel: string };
  assert.equal(defaultAgentRow.model, "camelrun/default");
  assert.equal(defaultAgentRow.effectiveModel, "azure/gpt-6-luna");

  const sendRes = await postMcp(
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "send_message",
        arguments: {
          agent: "chatgpt-helper",
          message: "Hello from ChatGPT OAuth!",
          wait: true,
        },
      },
    },
    tokens.access_token,
  );
  assert.equal(sendRes.status, 200);
  const sendMsg = await readMcpJson(sendRes);
  assert.equal(sendMsg?.result?.isError, undefined, JSON.stringify(sendMsg));
  const sendData = JSON.parse(sendMsg?.result?.content?.[0]?.text ?? "{}") as { status: string; text: string };
  assert.equal(sendData.status, "completed");
  assert.match(sendData.text, /Hello from ChatGPT OAuth!/);

  // Per-agent MCP endpoint also accepts Bearer aro_...
  const perAgentInit = await postMcp(
    "/v2/agents/chatgpt-helper/mcp",
    {
      jsonrpc: "2.0",
      id: 5,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "ChatGPT", version: "1.0.0" },
      },
    },
    tokens.access_token,
  );
  assert.equal(perAgentInit.status, 200);

  // Active grant appears in ops usage + account detail `mcp_clients`
  const usageBeforeRevoke = (await (await adminFetch("/v2/admin/ops/usage?days=30")).json()) as AdminUsage;
  assert.deepEqual(usageBeforeRevoke.mcp_clients, [{ client: "ChatGPT", accounts: 1 }]);
  assert.ok(usageBeforeRevoke.integrations.some((i) => i.key === "mcp_clients" && i.accounts === 1));

  const detailBeforeRevoke = (await (
    await adminFetch(`/v2/admin/ops/account?tenant=${encodeURIComponent(alice.tenantId)}&days=30`)
  ).json()) as AdminAccountDetail;
  assert.deepEqual(detailBeforeRevoke.mcp_clients, ["ChatGPT"]);

  // 8. Refresh token rotation
  const refreshRes = await ingressFetch("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: client.client_id,
      refresh_token: tokens.refresh_token,
      resource: `${ORIGIN}/mcp`,
    }).toString(),
  });
  assert.equal(refreshRes.status, 200);
  const rotated = (await refreshRes.json()) as { access_token: string; refresh_token: string };
  assert.match(rotated.access_token, /^aro_/);
  assert.match(rotated.refresh_token, /^arr_/);
  assert.notEqual(rotated.access_token, tokens.access_token);
  assert.notEqual(rotated.refresh_token, tokens.refresh_token);

  // Rotated access token works on /mcp
  const rotatedWhoami = await postMcp(
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "whoami", arguments: {} },
    },
    rotated.access_token,
  );
  assert.equal(rotatedWhoami.status, 200);

  // 9. Token revocation (RFC 7009) -> revokes grant; revoked tokens rejected with 401
  const revokeRes = await ingressFetch("/oauth/revoke", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.client_id,
      token: rotated.access_token,
    }).toString(),
  });
  assert.equal(revokeRes.status, 200);

  for (const deadToken of [tokens.access_token, rotated.access_token]) {
    const rejected = await postMcp(
      "/mcp",
      { jsonrpc: "2.0", id: 7, method: "initialize" },
      deadToken,
    );
    assert.equal(rejected.status, 401);
    assert.match(rejected.headers.get("www-authenticate") ?? "", /error="invalid_token"/);
  }

  const deadRefresh = await ingressFetch("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: client.client_id,
      refresh_token: rotated.refresh_token,
    }).toString(),
  });
  assert.equal(deadRefresh.status, 400);
  assert.equal(((await deadRefresh.json()) as { error: string }).error, "invalid_grant");

  // Replaying the consumed auth code MUST fail (a replay also revokes the grant, so it runs after the grant's tokens are used)
  const replayCodeRes = await ingressFetch("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      code: authCode,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }).toString(),
  });
  assert.equal(replayCodeRes.status, 400);
  assert.equal(((await replayCodeRes.json()) as { error: string }).error, "invalid_grant");

  // Active mcp_clients is now empty after revocation
  const detailAfterRevoke = (await (
    await adminFetch(`/v2/admin/ops/account?tenant=${encodeURIComponent(alice.tenantId)}&days=30`)
  ).json()) as AdminAccountDetail;
  assert.deepEqual(detailAfterRevoke.mcp_clients, []);

  // 10. Ops MCP & Acquisition endpoints reflect ChatGPT authorization & signup attribution
  const opsMcpRes = await adminFetch("/v2/admin/ops/mcp?days=30");
  assert.equal(opsMcpRes.status, 200);
  const opsMcp = (await opsMcpRes.json()) as AdminMcp;
  const chatgptFunnel = opsMcp.funnel.find((f) => f.kind === "chatgpt");
  assert.ok(chatgptFunnel, "expected chatgpt funnel row");
  assert.equal(chatgptFunnel.authorized, 1);
  assert.equal(chatgptFunnel.made_agent, 1);
  assert.equal(chatgptFunnel.ran_turn, 1);

  const todayStr = new Date().toISOString().slice(0, 10);
  const todayChatgpt = opsMcp.daily.find((d) => d.date === todayStr && d.kind === "chatgpt");
  assert.ok(todayChatgpt, "expected today's chatgpt daily row");
  assert.equal(todayChatgpt.signups, 1);
  assert.equal(todayChatgpt.token_active_accounts, 1);

  const activeWeekChatgpt = opsMcp.weekly.find((w) => w.kind === "chatgpt" && w.token_active_accounts > 0);
  assert.ok(activeWeekChatgpt, "expected weekly chatgpt token_active_accounts >= 1");
  assert.equal(activeWeekChatgpt.token_active_accounts, 1);

  const opsAcqRes = await adminFetch("/v2/admin/ops/acquisition?days=30");
  assert.equal(opsAcqRes.status, 200);
  const opsAcq = (await opsAcqRes.json()) as AdminAcquisition;
  const chatgptSource = opsAcq.sources.find((s) => s.kind === "plugin" && s.source === "ChatGPT plugin");
  assert.ok(chatgptSource, `expected ChatGPT plugin source in ${JSON.stringify(opsAcq.sources)}`);
  assert.equal(chatgptSource.signups, 1);
  assert.equal(chatgptSource.made_agent, 1);
  assert.equal(chatgptSource.activated, 1);


  // 11. Ops uses the same authorization server, with a resource bound to the consent and grant.
  const opsResource = `${ORIGIN}/ops/mcp`;
  const legacyCookie = await sealConsoleSession({
    tenantId: alice.tenantId, apiKey: alice.apiKey, email: alice.email,
    provider: "google", exp: Date.now() + 3600_000,
  }, CONSOLE_SESSION_SECRET);
  const legacyOpsParams = new URLSearchParams(authQuery);
  legacyOpsParams.set("resource", opsResource);
  const opsAuthorizePath = `/oauth/authorize?${legacyOpsParams}`;
  const reauthShapes: Array<{ session: Partial<SessionPayload>; withoutAdmin?: boolean }> = [
    { session: {} },
    { session: { provider: "google" } },
    { session: { provider: "github", identityVerified: false } },
    { session: { identityVerified: true } },
    { session: { tenantId: undefined, apiKey: "cr_live_no_separator", provider: "google", identityVerified: true } },
    { session: { provider: "google", identityVerified: true }, withoutAdmin: true },
  ];
  for (const { session: shape, withoutAdmin } of reauthShapes) {
    const cookie = await sealConsoleSession({
      tenantId: alice.tenantId, apiKey: alice.apiKey, email: alice.email,
      exp: Date.now() + 3600_000, ...shape,
    }, CONSOLE_SESSION_SECRET);
    for (const method of ["GET", "POST"]) {
      const legacyConsent = await ingressWorker.fetch(new Request(`${ORIGIN}/oauth/authorize${method === "GET" ? `?${legacyOpsParams}` : ""}`, {
        method,
        headers: { Cookie: `cr_console=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" },
        ...(method === "POST" ? { body: legacyOpsParams.toString() } : {}),
      }), withoutAdmin ? { ...ingressEnv, ADMIN_SECRET: undefined } : ingressEnv);
      assert.equal(legacyConsent.status, 302, JSON.stringify({ shape, withoutAdmin }));
      const location = new URL(legacyConsent.headers.get("location")!, ORIGIN);
      assert.equal(location.pathname, "/console/sign-in");
      assert.equal(location.searchParams.get("next"), opsAuthorizePath);
      const cleared = legacyConsent.headers.get("set-cookie") ?? "";
      assert.match(cleared, /cr_console=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0/);
      assert.match(cleared, /cr_console=; Path=\/console; HttpOnly; SameSite=Lax; Max-Age=0/);
    }
  }
  const legacyHostedConsent = await ingressFetch(`/oauth/authorize?${authQuery}`, {
    headers: { Cookie: `cr_console=${legacyCookie}` },
  });
  assert.equal(legacyHostedConsent.status, 200, "hosted MCP keeps using existing console sessions");
  assert.doesNotMatch(legacyHostedConsent.headers.get("set-cookie") ?? "", /cr_console=/);

  // A browser with a legacy session can complete either provider's sign-in and
  // return to this exact authorization request, consent, and receive a code.
  const googleIssuer = "https://ops-reauth-google.example";
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const googleJwk = { ...await exportJWK(publicKey), kid: "ops-reauth-key", alg: "RS256", use: "sig" };
  let googleNonce = "";
  const realFetch = globalThis.fetch;
  const providerFetch = t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "ops-reauth-test-only" });
    if (url === "https://api.github.com/user") return Response.json({ id: 82374, login: "ops-reauth-operator", name: "Ops Operator" });
    if (url === "https://api.github.com/user/emails") {
      return Response.json([{ email: "ops-reauth@camelai.com", primary: true, verified: true }]);
    }
    if (url === `${googleIssuer}/.well-known/openid-configuration`) {
      return Response.json({ authorization_endpoint: `${googleIssuer}/auth`, token_endpoint: `${googleIssuer}/token`, jwks_uri: `${googleIssuer}/jwks` });
    }
    if (url === `${googleIssuer}/jwks`) return Response.json({ keys: [googleJwk] });
    if (url === `${googleIssuer}/token`) {
      const idToken = await new SignJWT({
        sub: "ops-reauth-google", email: "ops-reauth@qaml.ai", email_verified: true,
        name: "Ops Operator", nonce: googleNonce,
      }).setProtectedHeader({ alg: "RS256", kid: "ops-reauth-key" })
        .setIssuer(googleIssuer).setAudience("ops-google-client").setIssuedAt().setExpirationTime("5m").sign(privateKey);
      return Response.json({ id_token: idToken });
    }
    return realFetch(input, init);
  });
  const reauthEnv = {
    ...ingressEnv,
    GITHUB_CLIENT_ID: "ops-github-client", GITHUB_CLIENT_SECRET: "ops-github-test-only",
    GOOGLE_CLIENT_ID: "ops-google-client", GOOGLE_CLIENT_SECRET: "ops-google-test-only", GOOGLE_ISSUER: googleIssuer,
  };
  const reauthFetch = (path: string, init?: RequestInit) =>
    ingressWorker.fetch(new Request(`${ORIGIN}${path}`, init), reauthEnv);
  try {
    for (const provider of ["github", "google"] as const) {
      for (const unsafeNext of ["https://untrusted.example/", "//untrusted.example/", "/oauth/authorize?x=1\r\nLocation: https://untrusted.example/"]) {
        const unsafeStart = await reauthFetch(`/console/auth/${provider}?next=${encodeURIComponent(unsafeNext)}`);
        assert.equal(unsafeStart.status, 302);
        assert.ok(unsafeStart.headers.getSetCookie().every(cookie => !cookie.startsWith("cr_oauth_next=")), "unsafe next must not be kept for the provider callback");
      }
      const restart = await reauthFetch(opsAuthorizePath, { headers: { Cookie: `cr_console=${legacyCookie}` } });
      assert.equal(restart.status, 302);
      const signIn = new URL(restart.headers.get("location")!, ORIGIN);
      assert.equal(signIn.searchParams.get("next"), opsAuthorizePath);
      const form = await reauthFetch(signIn.pathname + signIn.search);
      assert.equal(form.status, 200);
      const start = await reauthFetch(`/console/auth/${provider}?next=${encodeURIComponent(signIn.searchParams.get("next")!)}`);
      assert.equal(start.status, 302);
      const providerUrl = new URL(start.headers.get("location")!);
      googleNonce = providerUrl.searchParams.get("nonce") ?? "";
      const state = providerUrl.searchParams.get("state");
      assert.ok(state);
      const startCookies = start.headers.getSetCookie().map(cookie => cookie.split(";")[0]).join("; ");
      const callbackPath = provider === "github" ? "/console/auth/callback" : "/console/auth/google/callback";
      const signedIn = await reauthFetch(`${callbackPath}?code=ops-reauth-code&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: startCookies },
      });
      assert.equal(signedIn.status, 302);
      assert.equal(signedIn.headers.get("location"), opsAuthorizePath);
      const freshCookie = signedIn.headers.getSetCookie().find(cookie => cookie.startsWith("cr_console="))!.split(";")[0]!;
      const freshSession = await openConsoleSession(freshCookie.slice("cr_console=".length), CONSOLE_SESSION_SECRET);
      assert.equal(freshSession?.provider, provider);
      assert.equal(freshSession?.identityVerified, true);
      const consent = await reauthFetch(opsAuthorizePath, { headers: { Cookie: freshCookie } });
      assert.equal(consent.status, 200);
      const html = await consent.text();
      assert.match(html, /read operational data across camelRun accounts/);
      const csrf = /name="csrf_token"\s+value="([^"]+)"/.exec(html)?.[1];
      const nonce = /cr_oauth_csrf=([^;]+)/.exec(consent.headers.get("set-cookie") ?? "")?.[1];
      assert.ok(csrf);
      assert.ok(nonce);
      const approve = new URLSearchParams(legacyOpsParams);
      approve.set("decision", "allow");
      approve.set("csrf_token", csrf);
      const approved = await reauthFetch("/oauth/authorize", {
        method: "POST", headers: {
          Cookie: `${freshCookie}; cr_oauth_csrf=${nonce}`, Origin: ORIGIN,
          "Content-Type": "application/x-www-form-urlencoded",
        }, body: approve.toString(),
      });
      assert.equal(approved.status, 302);
      const callback = new URL(approved.headers.get("location")!);
      assert.equal(callback.origin + callback.pathname, redirectUri);
      assert.equal(callback.searchParams.get("state"), "state-abc-123");
      assert.match(callback.searchParams.get("code") ?? "", /^arc_/);
    }
  } finally {
    providerFetch.mock.restore();
  }

  const issueForResource = async (resource: string | null, cookie = sessionCookie, scope?: string) => {
    const query = new URLSearchParams(authQuery);
    if (scope !== undefined) query.set("scope", scope);
    if (resource !== null) query.set("resource", resource);
    const consent = await ingressFetch(`/oauth/authorize?${query}`, {
      headers: { Cookie: `cr_console=${cookie}` },
    });
    assert.equal(consent.status, 200);
    const html = await consent.text();
    const csrf = /name="csrf_token"\s+value="([^"]+)"/.exec(html)?.[1];
    const nonce = /cr_oauth_csrf=([^;]+)/.exec(consent.headers.get("set-cookie") ?? "")?.[1];
    assert.ok(csrf);
    assert.ok(nonce);
    if (resource === opsResource) assert.match(html, /read operational data across camelRun accounts/);
    const consentHeaders = {
      Cookie: `cr_console=${cookie}; cr_oauth_csrf=${nonce}`,
      Origin: ORIGIN,
      "Content-Type": "application/x-www-form-urlencoded",
    };
    const changedResource = new URLSearchParams(query);
    changedResource.set("resource", resource === opsResource ? `${ORIGIN}/mcp` : opsResource);
    changedResource.set("decision", "allow");
    changedResource.set("csrf_token", csrf);
    const changedConsent = await ingressFetch("/oauth/authorize", {
      method: "POST", headers: consentHeaders, body: changedResource.toString(),
    });
    assert.equal(changedConsent.status, 403, "consent cannot be reused for another resource");

    query.set("decision", "allow");
    query.set("csrf_token", csrf);
    const approved = await ingressFetch("/oauth/authorize", {
      method: "POST", headers: consentHeaders, body: query.toString(),
    });
    assert.equal(approved.status, 302);
    const code = new URL(approved.headers.get("location")!).searchParams.get("code");
    assert.ok(code);
    const exchange = new URLSearchParams({
      grant_type: "authorization_code", client_id: client.client_id, code,
      redirect_uri: redirectUri, code_verifier: codeVerifier,
    });
    const changedExchange = new URLSearchParams(exchange);
    changedExchange.set("resource", resource === opsResource ? `${ORIGIN}/mcp` : opsResource);
    const rejectedExchange = await ingressFetch("/oauth/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: changedExchange.toString(),
    });
    assert.equal(rejectedExchange.status, 400);
    assert.equal(((await rejectedExchange.json()) as { error: string }).error, "invalid_target");
    if (resource !== null) exchange.set("resource", resource);
    const issued = await ingressFetch("/oauth/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: exchange.toString(),
    });
    assert.equal(issued.status, 200);
    return await issued.json() as { access_token: string; refresh_token: string };
  };

  const opsTokens = await issueForResource(opsResource);
  const identityResponse = await worker.fetch(`${ORIGIN}/v2/admin/ops/oauth-identity`, {
    headers: { "X-Admin-Key": ADMIN_KEY, Authorization: `Bearer ${opsTokens.access_token}` },
  });
  assert.equal(identityResponse.status, 200);
  const identity = await identityResponse.json() as { tenantId: string; email: string; provider: string };
  assert.equal(identity.tenantId, alice.tenantId);
  assert.equal(identity.email, alice.email);
  assert.equal(identity.provider, "google");

  const opsList = await postMcp("/ops/mcp", { jsonrpc: "2.0", id: 20, method: "tools/list" }, opsTokens.access_token);
  assert.equal(opsList.status, 200);
  assert.ok((await readMcpJson(opsList))?.result?.tools?.length > 0);
  const opsCall = await postMcp("/ops/mcp", {
    jsonrpc: "2.0", id: 20, method: "tools/call",
    params: { name: "account", arguments: { tenant: alice.tenantId, days: 1 } },
  }, opsTokens.access_token);
  assert.equal(opsCall.status, 200);
  const opsCallMessage = await readMcpJson(opsCall);
  assert.equal(opsCallMessage?.result?.isError, undefined);
  assert.ok(opsCallMessage?.result?.structuredContent);
  for (const path of ["/mcp", "/v2/mcp", "/v2/agents/chatgpt-helper/mcp"]) {
    const refused = await postMcp(path, { jsonrpc: "2.0", id: 21, method: "initialize" }, opsTokens.access_token);
    assert.equal(refused.status, 401, path);
  }
  for (const resource of [`${ORIGIN}/mcp`, `${ORIGIN}/v2/agents/chatgpt-helper/mcp`]) {
    const wrongResourceTokens = await issueForResource(resource);
    const refused = await postMcp("/ops/mcp", { jsonrpc: "2.0", id: 22, method: "tools/list" }, wrongResourceTokens.access_token);
    assert.equal(refused.status, 401, resource);
    assert.match(refused.headers.get("www-authenticate") ?? "", /oauth-protected-resource\/ops\/mcp/);
  }
  const unboundTokens = await issueForResource(null);
  const unboundRefused = await postMcp("/ops/mcp", { jsonrpc: "2.0", id: 23, method: "tools/list" }, unboundTokens.access_token);
  assert.equal(unboundRefused.status, 401);
  const otherHostTokens = await issueForResource("https://agents.camelai.dev/ops/mcp");
  const otherHostRefused = await postMcp("/ops/mcp", { jsonrpc: "2.0", id: 23, method: "tools/list" }, otherHostTokens.access_token);
  assert.equal(otherHostRefused.status, 401, "the ops resource includes its origin");

  const outsiderResponse = await adminFetch("/v2/admin/console/oauth-login", {
    method: "POST", body: JSON.stringify({
      provider: "google", externalId: "ops-outsider", emailVerified: true, email: "outsider@example.com", name: "Outside Operator List",
    }),
  });
  assert.equal(outsiderResponse.status, 200);
  const outsider = await outsiderResponse.json() as { tenantId: string; apiKey: string; email: string };
  const outsiderCookie = await sealConsoleSession({
    ...outsider, provider: "google", identityVerified: true, exp: Date.now() + 3600_000,
  }, CONSOLE_SESSION_SECRET);
  const ineligibleCookies = [
    outsiderCookie,
    await sealConsoleSession({
      ...outsider, provider: "github", identityVerified: true, exp: Date.now() + 3600_000,
    }, CONSOLE_SESSION_SECRET),
    ...await Promise.all([undefined, true].map(identityVerified => sealConsoleSession({
      tenantId: outsider.tenantId, apiKey: outsider.apiKey, email: "alice@example.com", login: "alice@example.com",
      provider: "password", identityVerified, exp: Date.now() + 3600_000,
    }, CONSOLE_SESSION_SECRET))),
  ];
  for (const cookie of ineligibleCookies) {
    for (const method of ["GET", "POST"]) {
      const refused = await ingressFetch(method === "GET" ? opsAuthorizePath : "/oauth/authorize", {
        method,
        headers: {
          Cookie: `cr_console=${cookie}`, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded",
          // Even a browser that claims internal operator authorization cannot override its cookie.
          "X-Admin-Key": ADMIN_KEY,
          "X-OAuth-Session": JSON.stringify({ tenantId: alice.tenantId, provider: "google", opsAuthorized: true }),
        },
        ...(method === "POST" ? { body: `${legacyOpsParams}&decision=allow` } : {}),
      });
      assert.equal(refused.status, 403, "ineligible accounts must see a clear page before consent or code issuance");
      assert.equal(refused.headers.get("location"), null);
      const html = await refused.text();
      assert.match(html, /Google/);
      assert.match(html, /GitHub/);
      // The page names no deployment's staff domains (they are a per-deploy setting).
      assert.match(html, /allowlisted/);
      assert.doesNotMatch(html, /@camelai\.com|@qaml\.ai/);
      assert.match(html, /sign in with another account/i);
      assert.doesNotMatch(html, /name="csrf_token"/);
      const action = /href="([^"]+)"/.exec(html)?.[1]?.replaceAll("&amp;", "&");
      assert.ok(action);
      const actionUrl = new URL(action, ORIGIN);
      assert.equal(actionUrl.pathname, "/console/sign-in");
      assert.equal(actionUrl.searchParams.get("next"), opsAuthorizePath);
      const form = await ingressFetch(actionUrl.pathname + actionUrl.search, { headers: { Cookie: `cr_console=${cookie}` } });
      assert.equal(form.status, 200, "the account-switch action serves the sign-in form without a console-home redirect");
      assert.equal(form.headers.get("location"), null);
    }
    const hosted = await ingressFetch(`/oauth/authorize?${authQuery}`, { headers: { Cookie: `cr_console=${cookie}` } });
    assert.equal(hosted.status, 200, "hosted MCP still accepts existing signed-in accounts regardless of ops eligibility");
  }

  const changedRefresh = await ingressFetch("/oauth/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token", client_id: client.client_id,
      refresh_token: opsTokens.refresh_token, resource: `${ORIGIN}/mcp`,
    }).toString(),
  });
  assert.equal(changedRefresh.status, 400);
  assert.equal(((await changedRefresh.json()) as { error: string }).error, "invalid_target");
  const refreshedOpsResponse = await ingressFetch("/oauth/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token", client_id: client.client_id,
      refresh_token: opsTokens.refresh_token,
    }).toString(),
  });
  assert.equal(refreshedOpsResponse.status, 200);
  const refreshedOps = await refreshedOpsResponse.json() as { access_token: string };
  const refreshedOpsList = await postMcp("/ops/mcp", { jsonrpc: "2.0", id: 24, method: "tools/list" }, refreshedOps.access_token);
  assert.equal(refreshedOpsList.status, 200, "refresh retains the ops resource without repeating the parameter");
  const revokeOps = await ingressFetch("/oauth/revoke", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: client.client_id, token: refreshedOps.access_token }).toString(),
  });
  assert.equal(revokeOps.status, 200);
  const revokedOpsList = await postMcp("/ops/mcp", { jsonrpc: "2.0", id: 25, method: "tools/list" }, refreshedOps.access_token);
  assert.equal(revokedOpsList.status, 401);

  // Hosted MCP token exchange accepts canonical alias / trailing-slash resource equivalents
  // (e.g. run.camelai.com/mcp authorized, agents.camelai.dev/mcp presented at token refresh).
  const hostedTokens = await issueForResource(`${ORIGIN}/mcp`);
  const aliasRefresh = await ingressFetch("/oauth/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token", client_id: client.client_id,
      refresh_token: hostedTokens.refresh_token, resource: "https://agents.camelai.dev/mcp/",
    }).toString(),
  });
  assert.equal(aliasRefresh.status, 200);
  const aliasRefreshed = await aliasRefresh.json() as { access_token: string };
  const aliasMcp = await postMcp("/mcp", { jsonrpc: "2.0", id: 26, method: "tools/list" }, aliasRefreshed.access_token);
  assert.equal(aliasMcp.status, 200);

  // 12. Security (F2): Per-agent OAuth token audience enforcement
  // Create a second agent (`agent-b`) and look up both agents' IDs.
  const upsertB = await postMcp(
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 27,
      method: "tools/call",
      params: {
        name: "upsert_agent",
        arguments: { key: "agent-b", instructions: "Second agent" },
      },
    },
    hostedTokens.access_token,
  );
  assert.equal(upsertB.status, 200);
  const agentARec = (await (
    await ingressFetch("/v2/agents/chatgpt-helper", { headers: { Authorization: `Bearer ${alice.apiKey}` } })
  ).json()) as { id: string; key: string };
  const agentBRec = (await (
    await ingressFetch("/v2/agents/agent-b", { headers: { Authorization: `Bearer ${alice.apiKey}` } })
  ).json()) as { id: string; key: string; model: string };
  assert.equal(agentBRec.model, "camelrun/default", "OAuth MCP upserts preserve the default selection");
  assert.ok(agentARec.id.startsWith("agt_"));
  assert.ok(agentBRec.id.startsWith("agt_"));

  const agentATokens = await issueForResource(`${ORIGIN}/v2/agents/chatgpt-helper/mcp`);
  // Agent-A token MUST work on agent-A by key AND by ID
  for (const allowedPath of [`/v2/agents/chatgpt-helper/mcp`, `/v2/agents/${agentARec.id}/mcp`]) {
    const ok = await postMcp(
      allowedPath,
      { jsonrpc: "2.0", id: 28, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "ChatGPT", version: "1.0.0" } } },
      agentATokens.access_token,
    );
    assert.equal(ok.status, 200, `agent-A token should work on ${allowedPath}`);
  }
  // Agent-A token MUST be rejected on tenant-wide /mcp, /v2/mcp, agent-B (by key & ID), and unknown agent
  for (const deniedPath of [
    "/mcp",
    "/v2/mcp",
    "/v2/agents/agent-b/mcp",
    `/v2/agents/${agentBRec.id}/mcp`,
    "/v2/agents/does-not-exist/mcp",
  ]) {
    const denied = await postMcp(
      deniedPath,
      { jsonrpc: "2.0", id: 29, method: "initialize" },
      agentATokens.access_token,
    );
    assert.equal(denied.status, 401, `agent-A token must be rejected on ${deniedPath}`);
  }
  // Agent-A OAuth token MUST NOT authorize tenant REST API routes
  const deniedRest = await ingressFetch("/v2/me", {
    headers: { Authorization: `Bearer ${agentATokens.access_token}` },
  });
  assert.equal(deniedRest.status, 401, "agent-scoped OAuth token must not access tenant REST API");

  // Tenant-wide OAuth token STILL works on /mcp AND both per-agent MCP endpoints
  for (const tenantAllowed of ["/mcp", "/v2/agents/chatgpt-helper/mcp", "/v2/agents/agent-b/mcp"]) {
    const ok = await postMcp(
      tenantAllowed,
      { jsonrpc: "2.0", id: 30, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "ChatGPT", version: "1.0.0" } } },
      hostedTokens.access_token,
    );
    assert.equal(ok.status, 200, `tenant-wide token should work on ${tenantAllowed}`);
  }

  // 13. Security (R4): OAuth tokens (scopes: ["agents", "mcp"]) MUST NOT access token management, billing, or tenant config REST endpoints
  for (const [method, path, body] of [
    ["POST", "/v2/tokens", JSON.stringify({ name: "escalated", scopes: ["*"] })],
    ["GET", "/v2/tokens", undefined],
    ["DELETE", "/v2/tokens/tok_nonexistent", undefined],
    ["GET", "/v2/billing", undefined],
    ["POST", "/v2/billing/checkout", JSON.stringify({ amountUsd: 10 })],
    ["PUT", "/v2/providers/openai", JSON.stringify({ apiKey: "sk-evil" })],
    ["GET", "/v2/me", undefined],
  ] as const) {
    const blocked = await ingressFetch(path, {
      method,
      headers: {
        Authorization: `Bearer ${hostedTokens.access_token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body } : {}),
    });
    assert.equal(blocked.status, 403, `OAuth token must be forbidden on ${method} ${path}`);
  }

  // 14. OAuth Hosted MCP tool scoping: OAuth tokens with scope "agents" CAN call all non-billing
  // Hosted MCP tools (definitions, skills, repos), are not offered get_billing,
  // while narrow tenant API keys with scopes: ["agents"] STILL fail with 403 on non-agent tools.
  const agentsOnlyOAuth = await issueForResource(`${ORIGIN}/mcp`, sessionCookie, "agents");

  const repoCreateRes = await ingressFetch("/v2/repos", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${alice.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "oauth-repo" }),
  });
  assert.equal(repoCreateRes.status, 201, await repoCreateRes.clone().text());
  const createdRepo = (await repoCreateRes.json()) as { repoId: string };

  for (const [toolName, toolArgs] of [
    ["upsert_definition", { slug: "oauth-def", model: "mock/echo" }],
    ["list_definitions", {}],
    ["upsert_skill", { slug: "oauth-skill", description: "OAuth test skill", markdown: "# OAuth skill" }],
    ["list_skills", {}],
    ["list_repos", {}],
    ["write_file", { repoId: createdRepo.repoId, path: "notes/hello.txt", content: "hello from oauth" }],
    ["read_file", { repoId: createdRepo.repoId, path: "notes/hello.txt" }],
  ] as const) {
    const res = await postMcp(
      "/mcp",
      { jsonrpc: "2.0", id: 910, method: "tools/call", params: { name: toolName, arguments: toolArgs } },
      agentsOnlyOAuth.access_token,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    assert.equal(body.result?.isError, undefined, `OAuth scope:"agents" token must succeed on ${toolName}: ${JSON.stringify(body)}`);
  }

  // get_billing is not offered to OAuth sessions (consent covers agents and MCP tools, not billing): it is absent from
  // tools/list, and calling it anyway is an error, never the ledger. whoami still shows the balance.
  const oauthToolsRes = await postMcp("/mcp", { jsonrpc: "2.0", id: 911, method: "tools/list", params: {} }, agentsOnlyOAuth.access_token);
  assert.equal(oauthToolsRes.status, 200);
  const oauthTools = ((await oauthToolsRes.json()) as { result?: { tools?: Array<{ name: string }> } }).result?.tools ?? [];
  assert.ok(oauthTools.length > 0, "OAuth tools/list lists tools");
  assert.ok(!oauthTools.some((tool) => tool.name === "get_billing"), "OAuth tools/list must not list get_billing");
  assert.ok(oauthTools.some((tool) => tool.name === "whoami"), "OAuth tools/list lists whoami");
  const oauthBillingRes = await postMcp(
    "/mcp",
    { jsonrpc: "2.0", id: 912, method: "tools/call", params: { name: "get_billing", arguments: {} } },
    agentsOnlyOAuth.access_token,
  );
  assert.equal(oauthBillingRes.status, 200);
  const oauthBillingBody = (await oauthBillingRes.json()) as { error?: unknown; result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  assert.ok(oauthBillingBody.error !== undefined || oauthBillingBody.result?.isError === true, `get_billing must fail for OAuth: ${JSON.stringify(oauthBillingBody)}`);
  assert.doesNotMatch(JSON.stringify(oauthBillingBody), /"recent"|nextCursor/, "no ledger for an OAuth session");

  // Tenant API key with narrow scopes: ["agents"] MUST still be rejected on write_file, upsert_definition, upsert_skill, and get_billing
  const narrowKeyRes = await ingressFetch("/v2/tokens", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${alice.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "agents-only-key", scopes: ["agents"] }),
  });
  assert.equal(narrowKeyRes.status, 201, await narrowKeyRes.clone().text());
  const narrowKey = (await narrowKeyRes.json()) as { token: string };

  for (const [toolName, toolArgs] of [
    ["write_file", { repoId: createdRepo.repoId, path: "notes/denied.txt", content: "no" }],
    ["upsert_definition", { slug: "denied-def", model: "mock/echo" }],
    ["upsert_skill", { slug: "denied-skill", markdown: "# no" }],
    ["get_billing", {}],
  ] as const) {
    const res = await postMcp(
      "/mcp",
      { jsonrpc: "2.0", id: 912, method: "tools/call", params: { name: toolName, arguments: toolArgs } },
      narrowKey.token,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    assert.equal(body.result?.isError, true, `Tenant API key scopes:["agents"] must be denied on ${toolName}`);
    assert.match(body.result?.content?.[0]?.text ?? "", /Missing required scope|forbidden/i);
  }

  // 15. RFC 8414 §3.3, RFC 9728 §3.3, and RFC 9207 compliance on legacy host https://agents.camelai.dev
  const LEGACY_ORIGIN = "https://agents.camelai.dev";
  const legacyIngressFetch = (path: string, init?: RequestInit) =>
    ingressWorker.fetch(new Request(`${LEGACY_ORIGIN}${path}`, init), ingressEnv);

  const legacyAsRes = await legacyIngressFetch("/.well-known/oauth-authorization-server");
  assert.equal(legacyAsRes.status, 200);
  const legacyAs = (await legacyAsRes.json()) as Record<string, unknown>;
  assert.equal(legacyAs.issuer, LEGACY_ORIGIN);
  assert.equal(legacyAs.authorization_endpoint, `${LEGACY_ORIGIN}/oauth/authorize`);
  assert.equal(legacyAs.token_endpoint, `${LEGACY_ORIGIN}/oauth/token`);
  assert.equal(legacyAs.registration_endpoint, `${LEGACY_ORIGIN}/oauth/register`);
  assert.equal(legacyAs.revocation_endpoint, `${LEGACY_ORIGIN}/oauth/revoke`);

  const legacyPrmRes = await legacyIngressFetch("/.well-known/oauth-protected-resource/mcp");
  assert.equal(legacyPrmRes.status, 200);
  const legacyPrm = (await legacyPrmRes.json()) as { resource: string; authorization_servers: string[] };
  assert.equal(legacyPrm.resource, `${LEGACY_ORIGIN}/mcp`);
  assert.deepEqual(legacyPrm.authorization_servers, [ORIGIN]);

  const legacyUnauthMcp = await legacyIngressFetch("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: MCP_ACCEPT },
    body: JSON.stringify({ jsonrpc: "2.0", id: 920, method: "initialize" }),
  });
  assert.equal(legacyUnauthMcp.status, 401);
  assert.match(
    legacyUnauthMcp.headers.get("www-authenticate") ?? "",
    /resource_metadata="https:\/\/agents\.camelai\.dev\/\.well-known\/oauth-protected-resource\/mcp"/,
  );

  // Authorizing directly on https://agents.camelai.dev/oauth/authorize emits iss=https://agents.camelai.dev
  const legacyAuthConsent = await legacyIngressFetch(`/oauth/authorize?${authQuery}`, {
    headers: { Cookie: `cr_console=${sessionCookie}` },
  });
  assert.equal(legacyAuthConsent.status, 200);
  const legacyConsentHtml = await legacyAuthConsent.text();
  const legacyCsrf = /name="csrf_token"\s+value="([^"]+)"/.exec(legacyConsentHtml)?.[1];
  const legacyNonce = /cr_oauth_csrf=([^;]+)/.exec(legacyAuthConsent.headers.get("set-cookie") ?? "")?.[1];
  assert.ok(legacyCsrf);
  assert.ok(legacyNonce);

  const legacyApprove = await legacyIngressFetch("/oauth/authorize", {
    method: "POST",
    headers: {
      Cookie: `cr_console=${sessionCookie}; cr_oauth_csrf=${legacyNonce}`,
      Origin: LEGACY_ORIGIN,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: `${authQuery}&decision=allow&csrf_token=${encodeURIComponent(legacyCsrf)}`,
  });
  assert.equal(legacyApprove.status, 302);
  const legacyCallback = new URL(legacyApprove.headers.get("location")!);
  assert.equal(legacyCallback.searchParams.get("iss"), LEGACY_ORIGIN);

  // POST-only OAuth endpoints answer 405 Method Not Allowed with Allow: POST, OPTIONS and OAUTH_CORS headers.
  for (const path of ["/oauth/register", "/oauth/token", "/oauth/revoke"]) {
    const preflightRes = await ingressFetch(path, { method: "OPTIONS" });
    assert.equal(preflightRes.status, 204, `OPTIONS ${path}`);
    assert.equal(preflightRes.headers.get("access-control-allow-origin"), "*");

    for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
      const res = await ingressFetch(path, { method });
      assert.equal(res.status, 405, `${method} ${path}`);
      assert.equal(res.headers.get("allow"), "POST, OPTIONS", `${method} ${path} Allow`);
      assert.equal(res.headers.get("access-control-allow-origin"), "*", `${method} ${path} CORS`);
      assert.equal(res.headers.get("cache-control"), "no-store", `${method} ${path} Cache-Control`);
      const text = await res.text();
      if (method === "HEAD") {
        assert.equal(text, "", `HEAD ${path} must have empty body`);
      } else {
        const body = JSON.parse(text) as { error?: string; error_description?: string };
        assert.equal(body.error, "invalid_request", `${method} ${path} error`);
      }
    }
  }
});
