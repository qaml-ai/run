import assert from "node:assert/strict";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../ingress/index.ts";
import { sealConsoleSession } from "../ingress/console.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";

const SESSION_SECRET = "test-ops-session-secret-0123456789abcdef";
const ADMIN_SECRET = "test-ops-admin-secret-0123456789abcdef";

function createAssetsStub() {
  const files: Record<string, { body: string; type: string }> = {
    "/index.html": { body: "<!doctype html><html><head><title>console</title></head><body>console</body></html>", type: "text/html; charset=utf-8" },
    "/admin.html": { body: "<!doctype html><html><head><title>camelRun ops</title></head><body><div id=\"root\"></div></body></html>", type: "text/html; charset=utf-8" },
    "/ops-favicon.svg": { body: "<svg>ops</svg>", type: "image/svg+xml" },
  };
  return {
    async fetch(request: Request): Promise<Response> {
      const pathname = new URL(request.url).pathname;
      const hit = files[pathname];
      if (!hit) return new Response("Not Found", { status: 404 });
      return new Response(hit.body, { headers: { "Content-Type": hit.type } });
    },
  };
}

type AccountIdentity = { verifiedEmails?: string[]; githubLogin?: string | null };

/**
 * The API Worker's `/v2/admin/ops/console-identity`, answered from a fixture directory keyed by the cookie's API key.
 * /ops trusts what this returns, never the identity fields sealed in the cookie (security review R6).
 */
function withAccounts(accounts: Record<string, AccountIdentity>, next: (request: Request) => Promise<Response>) {
  return async (request: Request): Promise<Response> => {
    if (new URL(request.url).pathname !== "/v2/admin/ops/console-identity") return next(request);
    assert.equal(request.headers.get("x-admin-key"), ADMIN_SECRET);
    const { apiKey } = await request.json() as { apiKey: string };
    const account = accounts[apiKey];
    if (!account) return Response.json({ error: "invalid_session" }, { status: 401 });
    return Response.json({ tenantId: apiKey.slice("cr_live_".length, apiKey.indexOf(".")), accountId: `acct_${apiKey.length}`,
      verifiedEmails: account.verifiedEmails ?? [], githubLogin: account.githubLogin ?? null });
  };
}

test("unauthenticated browser requests to /ops redirect to /console/?next=/ops/ and /ops/api/* returns 401", async () => {
  const env = {
    ASSETS: createAssetsStub(),
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ADMIN_SECRET,
    LEGACY_ECS_FALLBACK: "0",
    ...CAMELAI_INGRESS, V2: { fetch: async () => new Response("unexpected", { status: 500 }) },
  };

  const bare = await worker.fetch(new Request("https://run.camelai.com/ops"), env);
  assert.equal(bare.status, 302);
  assert.equal(bare.headers.get("location"), "/console/?next=%2Fops%2F");

  const deep = await worker.fetch(new Request("https://run.camelai.com/ops/?tab=health&days=7"), env);
  assert.equal(deep.status, 302);
  assert.equal(deep.headers.get("location"), "/console/?next=%2Fops%2F%3Ftab%3Dhealth%26days%3D7");

  const api = await worker.fetch(new Request("https://run.camelai.com/ops/api/health"), env);
  assert.equal(api.status, 401);
  assert.deepEqual(await api.json(), { error: "sign_in_required" });

  // Spoofed Cloudflare Access headers WITHOUT configured team/aud must be rejected
  const spoofed = await worker.fetch(
    new Request("https://run.camelai.com/ops/api/me", {
      headers: {
        "Cf-Access-Authenticated-User-Email": "ceo@camelai.com",
        "Cf-Access-Jwt-Assertion": "eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6ImNlb0BjYW1lbGFpLmNvbSJ9.fake",
      },
    }),
    env,
  );
  assert.equal(spoofed.status, 401);

  // Ops favicon is served publicly
  const icon = await worker.fetch(new Request("https://run.camelai.com/ops-favicon.svg"), env);
  assert.equal(icon.status, 200);
});

test("transient operator identity lookup failure returns retryable 503 without clearing credentials", async () => {
  const env = {
    CONSOLE_SESSION_SECRET: SESSION_SECRET, ADMIN_SECRET,
    ...CAMELAI_INGRESS, V2: { fetch: async () => new Response("temporarily unavailable", { status: 503 }) },
  };
  const response = await worker.fetch(new Request("https://run.camelai.com/ops/mcp", {
    method: "POST", headers: { Authorization: "Bearer aro_transient_fixture" },
  }), env);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "5");
  assert.equal(response.headers.get("location"), null);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal((await response.json() as { error: string }).error, "operator_verification_unavailable");
});

test("legacy console identities require sign-in again across every ops route", async () => {
  let backendCalls = 0;
  const env = {
    ASSETS: createAssetsStub(),
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ADMIN_SECRET,
    OPS_ALLOWED_GITHUB: "legacy-operator",
    ...CAMELAI_INGRESS, V2: { fetch: async () => { backendCalls++; return Response.json({ ok: true }); } },
  };
  const paths = [
    "/ops", "/ops?tab=health&days=7", "/ops/", "/ops/?tab=health&days=7",
    "/ops/api", "/ops/api/health", "/ops/mcp",
  ];
  for (const provider of ["google", "github"] as const) {
    for (const identityVerified of [undefined, false]) {
      const token = await sealConsoleSession({
        tenantId: "tnt_legacy_operator",
        apiKey: "cr_live_tnt_legacy_operator.test_only",
        email: "operator@camelai.com",
        login: "legacy-operator",
        provider,
        identityVerified,
        exp: Date.now() + 60_000,
      }, SESSION_SECRET);
      for (const path of paths) {
        const response = await worker.fetch(new Request(`https://run.camelai.com${path}`, {
          headers: { Cookie: `cr_console=${token}` },
        }), env);
        const label = `${provider}, verified=${identityVerified}, ${path}`;
        if (path.startsWith("/ops/api") || path === "/ops/mcp") {
          assert.equal(response.status, 401, label);
          assert.deepEqual(await response.json(), { error: "sign_in_required" }, label);
        } else {
          assert.equal(response.status, 302, label);
          const requested = new URL(path, "https://run.camelai.com");
          const next = requested.pathname === "/ops" ? `/ops/${requested.search}` : path;
          assert.equal(response.headers.get("location"), `/console/sign-in?next=${encodeURIComponent(next)}`, label);
        }
        if (path === "/ops/mcp") {
          assert.equal(response.headers.get("www-authenticate"),
            'Bearer resource_metadata="https://run.camelai.com/.well-known/oauth-protected-resource/ops/mcp"', label);
        }
        const cleared = response.headers.getSetCookie();
        assert.equal(cleared.length, 2, label);
        assert.ok(cleared.every(cookie => cookie.startsWith("cr_console=;") && /(?:^|; )Max-Age=0(?:;|$)/.test(cookie)), label);
        assert.deepEqual(cleared.map(cookie => /(?:^|; )Path=([^;]+)/.exec(cookie)?.[1]).sort(), ["/", "/console"], label);
        assert.equal(backendCalls, 0, label);
      }
    }
  }
});

test("non-operator signed-in users and unverified password signups get 403 Forbidden", async () => {
  const env = {
    ASSETS: createAssetsStub(),
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ADMIN_SECRET,
    LEGACY_ECS_FALLBACK: "0",
    ...CAMELAI_INGRESS, V2: { fetch: withAccounts({
      "cr_live_tnt_outsider.abc_secret": { verifiedEmails: ["user@gmail.com"] },
      // A password account's own address is never provider proof.
      "cr_live_tnt_pw_spoof.abc_secret": {},
    }, async () => new Response("unexpected", { status: 500 })) },
  };

  // External Gmail user -> 403 HTML on /ops/, 403 JSON on /ops/api/*
  const outsiderToken = await sealConsoleSession(
    {
      tenantId: "tnt_outsider",
      apiKey: "cr_live_tnt_outsider.abc_secret",
      email: "user@gmail.com",
      login: "user@gmail.com",
      provider: "google",
      identityVerified: true,
      exp: Date.now() + 60_000,
    },
    SESSION_SECRET,
  );

  const htmlRes = await worker.fetch(
    new Request("https://run.camelai.com/ops/", { headers: { Cookie: `cr_console=${outsiderToken}` } }),
    env,
  );
  assert.equal(htmlRes.status, 403);
  assert.match(await htmlRes.text(), /403 Forbidden/);

  const apiRes = await worker.fetch(
    new Request("https://run.camelai.com/ops/api/growth", { headers: { Cookie: `cr_console=${outsiderToken}` } }),
    env,
  );
  assert.equal(apiRes.status, 403);
  assert.deepEqual(await apiRes.json(), { error: "admin_required" });

  // Unverified password signup claiming @camelai.com MUST STILL BE REJECTED (403)
  const passwordToken = await sealConsoleSession(
    {
      tenantId: "tnt_pw_spoof",
      apiKey: "cr_live_tnt_pw_spoof.abc_secret",
      email: "attacker@camelai.com",
      login: "attacker@camelai.com",
      provider: "password",
      identityVerified: true,
      exp: Date.now() + 60_000,
    },
    SESSION_SECRET,
  );
  const pwRes = await worker.fetch(
    new Request("https://run.camelai.com/ops/api/me", { headers: { Cookie: `cr_console=${passwordToken}` } }),
    env,
  );
  assert.equal(pwRes.status, 403);
});

test("allows @camelai.com / @qaml.ai OAuth, OPS_ALLOWED_EMAILS, OPS_ALLOWED_GITHUB, and enforces CSRF on mutations", async () => {
  const captured: Array<{ path: string; method: string; adminKey: string | null; viewer: string | null; cookie: string | null }> = [];
  const doorMarked: string[] = [];
  const env = {
    ASSETS: createAssetsStub(),
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ADMIN_SECRET,
    OPS_ALLOWED_EMAILS: "contractor@partner.org",
    OPS_ALLOWED_GITHUB: "MikeyS",
    LEGACY_ECS_FALLBACK: "0",
    ...CAMELAI_INGRESS, V2: {
      fetch: withAccounts({
        "cr_live_tnt_team.abc_secret": { verifiedEmails: ["alex@camelai.com"] },
        "cr_live_tnt_gh.abc_secret": { githubLogin: "mikeys" },
      }, async (request: Request): Promise<Response> => {
        const u = new URL(request.url);
        if (request.headers.has("x-internal-ops-door")) doorMarked.push(u.pathname);
        captured.push({
          path: u.pathname + u.search,
          method: request.method,
          adminKey: request.headers.get("x-admin-key"),
          viewer: request.headers.get("x-ops-viewer"),
          cookie: request.headers.get("cookie"),
        });
        return Response.json({ ok: true, viewer: request.headers.get("x-ops-viewer") });
      }),
    },
  };

  const teamToken = await sealConsoleSession(
    {
      tenantId: "tnt_team",
      apiKey: "cr_live_tnt_team.abc_secret",
      email: "alex@camelai.com",
      login: "alex",
      provider: "google",
      identityVerified: true,
      exp: Date.now() + 60_000,
    },
    SESSION_SECRET,
  );

  // /ops redirects 308 -> /ops/ when authenticated
  const bare = await worker.fetch(
    new Request("https://run.camelai.com/ops?tab=usage", { headers: { Cookie: `cr_console=${teamToken}` } }),
    env,
  );
  assert.equal(bare.status, 308);
  assert.equal(bare.headers.get("location"), "/ops/?tab=usage");

  // /ops/ serves admin.html with injected <meta name="admin-base" content="/ops" />
  const spa = await worker.fetch(
    new Request("https://run.camelai.com/ops/", { headers: { Cookie: `cr_console=${teamToken}` } }),
    env,
  );
  assert.equal(spa.status, 200);
  const html = await spa.text();
  assert.match(html, /<meta name="admin-base" content="\/ops" \/>/);
  assert.equal(spa.headers.get("cache-control"), "no-store");
  assert.equal(spa.headers.get("x-frame-options"), "DENY");

  // /ops/api/growth proxies to /v2/admin/ops/growth with X-Admin-Key + X-Ops-Viewer, stripping Cookie (and never
  // forwarding the Access door mark, even when the browser sends one)
  const apiGet = await worker.fetch(
    new Request("https://run.camelai.com/ops/api/growth?days=7", { headers: { Cookie: `cr_console=${teamToken}`, "X-Internal-Ops-Door": "access" } }),
    env,
  );
  assert.equal(apiGet.status, 200);
  assert.deepEqual(captured.at(-1), {
    path: "/v2/admin/ops/growth?days=7",
    method: "GET",
    adminKey: ADMIN_SECRET,
    viewer: "alex@camelai.com",
    cookie: null,
  });
  assert.deepEqual(doorMarked, [], "the cookie proxy never carries the Access door mark");

  // POST mutation without CSRF header is blocked (403)
  const blockedPost = await worker.fetch(
    new Request("https://run.camelai.com/ops/api/account/credits", {
      method: "POST",
      headers: { Cookie: `cr_console=${teamToken}`, "Content-Type": "application/json", Origin: "https://run.camelai.com" },
      body: JSON.stringify({ tenantId: "tnt_1", amountUsd: 10 }),
    }),
    env,
  );
  assert.equal(blockedPost.status, 403);

  // POST mutation WITH CSRF header & same-origin succeeds
  const okPost = await worker.fetch(
    new Request("https://run.camelai.com/ops/api/account/credits", {
      method: "POST",
      headers: {
        Cookie: `cr_console=${teamToken}`,
        "Content-Type": "application/json",
        Origin: "https://run.camelai.com",
        "X-Agent-Runtime-Console": "1",
      },
      body: JSON.stringify({ tenantId: "tnt_1", amountUsd: 10 }),
    }),
    env,
  );
  assert.equal(okPost.status, 200);

  // OPS_ALLOWED_GITHUB login (even without email) is allowed
  const ghToken = await sealConsoleSession(
    {
      tenantId: "tnt_gh",
      apiKey: "cr_live_tnt_gh.abc_secret",
      email: null,
      login: "mikeys",
      provider: "github",
      identityVerified: true,
      exp: Date.now() + 60_000,
    },
    SESSION_SECRET,
  );
  const ghRes = await worker.fetch(
    new Request("https://run.camelai.com/ops/api/me", { headers: { Cookie: `cr_console=${ghToken}` } }),
    env,
  );
  assert.equal(ghRes.status, 200);
  assert.equal(((await ghRes.json()) as { viewer: string }).viewer, "mikeys");

  // Direct X-Admin-Key works for API scripts (including POST without browser CSRF headers)
  const keyRes = await worker.fetch(
    new Request("https://run.camelai.com/ops/api/register-tenant", {
      method: "POST",
      headers: { "X-Admin-Key": ADMIN_SECRET, "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId: "tnt_prod" }),
    }),
    env,
  );
  assert.equal(keyRes.status, 200);
});

test("verifies Cloudflare Access RS256 JWT when AGENT_ADMIN_ACCESS_TEAM and AUD are configured", async (t) => {
  const team = "https://camelai-test.cloudflareaccess.com";
  const aud = "cf-access-aud-ops-123";
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "cf-kid-1";
  jwk.alg = "RS256";
  jwk.use = "sig";

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${team}/cdn-cgi/access/certs`) {
      return Response.json({ keys: [jwk] });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const validJwt = await new SignJWT({ email: "ops@camelai.com" })
    .setProtectedHeader({ alg: "RS256", kid: "cf-kid-1" })
    .setIssuer(team)
    .setAudience(aud)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);

  const env = {
    ASSETS: createAssetsStub(),
    ADMIN_SECRET,
    AGENT_ADMIN_ACCESS_TEAM: team,
    AGENT_ADMIN_ACCESS_AUD: aud,
    LEGACY_ECS_FALLBACK: "0",
    ...CAMELAI_INGRESS, V2: {
      async fetch(request: Request): Promise<Response> {
        return Response.json({ viewer: request.headers.get("x-ops-viewer") });
      },
    },
  };

  const ok = await worker.fetch(
    new Request("https://run.camelai.com/ops/api/me", {
      headers: {
        "Cf-Access-Authenticated-User-Email": "ops@camelai.com",
        "Cf-Access-Jwt-Assertion": validJwt,
      },
    }),
    env,
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { viewer: "ops@camelai.com" });

  // Mismatched email header -> 403
  const mismatch = await worker.fetch(
    new Request("https://run.camelai.com/ops/api/me", {
      headers: {
        "Cf-Access-Authenticated-User-Email": "someone-else@camelai.com",
        "Cf-Access-Jwt-Assertion": validJwt,
      },
    }),
    env,
  );
  assert.equal(mismatch.status, 403);
});

test("normalizes bare Cloudflare Access team slug and accepts CF_Authorization cookie fallback", async (t) => {
  const slug = "qaml-test";
  const issuerOrigin = `https://${slug}.cloudflareaccess.com`;
  const aud = "cf-access-aud-ops-slug";
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "cf-kid-slug";
  jwk.alg = "RS256";
  jwk.use = "sig";

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${issuerOrigin}/cdn-cgi/access/certs`) {
      return Response.json({ keys: [jwk] });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const validJwt = await new SignJWT({ email: "miguel@camelai.com" })
    .setProtectedHeader({ alg: "RS256", kid: "cf-kid-slug" })
    .setIssuer(issuerOrigin)
    .setAudience(aud)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);

  // Even when a user also carries a non-admin cr_console cookie, a verified CF Access JWT must allow /ops
  const outsiderConsoleCookie = await sealConsoleSession(
    {
      tenantId: "tnt_personal",
      apiKey: "cr_live_tnt_personal.abc_secret",
      email: "personal@example.com",
      login: "personal@example.com",
      provider: "google",
      identityVerified: true,
      exp: Date.now() + 60_000,
    },
    SESSION_SECRET,
  );

  for (const configuredTeam of [slug, `${slug}.cloudflareaccess.com`, issuerOrigin]) {
    const env = {
      ASSETS: createAssetsStub(),
      CONSOLE_SESSION_SECRET: SESSION_SECRET,
      ADMIN_SECRET,
      AGENT_ADMIN_ACCESS_TEAM: configuredTeam,
      AGENT_ADMIN_ACCESS_AUD: aud,
      ...CAMELAI_INGRESS, V2: {
        async fetch(request: Request): Promise<Response> {
          return Response.json({ viewer: request.headers.get("x-ops-viewer") });
        },
      },
    };

    const pageRes = await worker.fetch(
      new Request("https://run.camelai.com/ops/", {
        headers: {
          "Cf-Access-Authenticated-User-Email": "miguel@camelai.com",
          "Cf-Access-Jwt-Assertion": validJwt,
          Cookie: `cr_console=${outsiderConsoleCookie}`,
        },
      }),
      env,
    );
    assert.equal(pageRes.status, 200, `expected 200 for team=${configuredTeam}`);
    assert.match(await pageRes.text(), /<meta name="admin-base" content="\/ops" \/>/);

    // CF_Authorization cookie fallback works when Cf-Access-Jwt-Assertion header is absent
    const cookieRes = await worker.fetch(
      new Request("https://run.camelai.com/ops/api/me", {
        headers: {
          Cookie: `CF_Authorization=${validJwt}; cr_console=${outsiderConsoleCookie}`,
        },
      }),
      env,
    );
    assert.equal(cookieRes.status, 200, `expected 200 via CF_Authorization for team=${configuredTeam}`);
    assert.deepEqual(await cookieRes.json(), { viewer: "miguel@camelai.com" });
  }
});

test("console OAuth next parameter accepts /ops/ and rejects external redirects", async () => {
  const env = {
    ASSETS: createAssetsStub(),
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ADMIN_SECRET,
    GITHUB_CLIENT_ID: "gh_id",
    GITHUB_CLIENT_SECRET: "gh_sec",
    LEGACY_ECS_FALLBACK: "0",
    ...CAMELAI_INGRESS, V2: { fetch: async () => new Response("ok") },
  };

  const startOps = await worker.fetch(
    new Request("https://run.camelai.com/console/auth/github?next=%2Fops%2F%3Ftab%3Dhealth"),
    env,
  );
  assert.equal(startOps.status, 302);
  const cookies = (startOps.headers as Headers & { getSetCookie: () => string[] }).getSetCookie();
  assert.ok(cookies.some((c) => c.startsWith("cr_oauth_next=")), "expected cr_oauth_next cookie for /ops/");

  const startEvil = await worker.fetch(
    new Request("https://run.camelai.com/console/auth/github?next=https%3A%2F%2Fevil.example"),
    env,
  );
  const evilCookies = (startEvil.headers as Headers & { getSetCookie: () => string[] }).getSetCookie();
  assert.ok(!evilCookies.some((c) => c.startsWith("cr_oauth_next=")), "external next must be ignored");
});

test("rejects encoded dot-segment, encoded slash/backslash, and malformed percent-encoding traversal on /ops/api/*", async () => {
  const forwarded: string[] = [];
  const env = {
    ASSETS: createAssetsStub(),
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ADMIN_SECRET,
    LEGACY_ECS_FALLBACK: "0",
    ...CAMELAI_INGRESS, V2: {
      fetch: withAccounts({ "cr_live_tnt_team.abc_secret": { verifiedEmails: ["operator@camelai.com"] } }, async (request: Request) => {
        forwarded.push(new URL(request.url).pathname);
        return Response.json({ ok: true });
      }),
    },
  };

  const teamToken = await sealConsoleSession(
    {
      tenantId: "tnt_team",
      apiKey: "cr_live_tnt_team.abc_secret",
      email: "operator@camelai.com",
      login: "operator",
      provider: "google",
      identityVerified: true,
      exp: Date.now() + 60_000,
    },
    SESSION_SECRET,
  );

  const traversalPaths = [
    "/ops/api/%2e%2e/console/oauth-login",
    "/ops/api/%2E%2E/tenants",
    "/ops/api/..%2fconsole",
    "/ops/api/..%2Fconsole/oauth-login",
    "/ops/api/foo%5cbar",
    "/ops/api/foo%5Cbar",
    "/ops/api/%2e/health",
    "/ops/api/.%2e/console/oauth-login",
    "/ops/api/%252e%252e/console/oauth-login",
    "/ops/api/%ZZ",
  ];

  const rawPathRequest = (rawUrl: string, init?: RequestInit) => {
    const req = new Request("https://run.camelai.com/", init);
    Object.defineProperty(req, "url", { value: rawUrl, configurable: true });
    return req;
  };

  for (const path of traversalPaths) {
    // Operator session cookie (GET) — simulate raw wire URL preserving %2e%2e as delivered by Cloudflare Workers
    const getRes = await worker.fetch(
      rawPathRequest(`https://run.camelai.com${path}`, {
        headers: { Cookie: `cr_console=${teamToken}` },
      }),
      env,
    );
    assert.equal(getRes.status, 400, `expected 400 for GET ${path}`);
    assert.deepEqual(await getRes.json(), { error: "invalid_path" });

    // Direct X-Admin-Key mutation (POST)
    const postRes = await worker.fetch(
      rawPathRequest(`https://run.camelai.com${path}`, {
        method: "POST",
        headers: { "X-Admin-Key": ADMIN_SECRET, "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "github", externalId: "1" }),
      }),
      env,
    );
    assert.equal(postRes.status, 400, `expected 400 for POST ${path}`);
    assert.deepEqual(await postRes.json(), { error: "invalid_path" });
  }

  assert.deepEqual(forwarded, [], "no traversal request may ever reach env.V2");

  // Legitimate path with dots inside a segment still proxies cleanly
  const validRes = await worker.fetch(
    new Request("https://run.camelai.com/ops/api/growth?days=7", {
      headers: { Cookie: `cr_console=${teamToken}` },
    }),
    env,
  );
  assert.equal(validRes.status, 200);
  assert.deepEqual(forwarded, ["/v2/admin/ops/growth"]);
});

test("a cookie's own identity fields never authorize /ops: only the account behind its live key does", async () => {
  // A cookie sealed with the real CONSOLE_SESSION_SECRET (as a leak would allow), claiming an operator's verified email.
  const proxied: string[] = [];
  const env = {
    ASSETS: createAssetsStub(), CONSOLE_SESSION_SECRET: SESSION_SECRET, ADMIN_SECRET, LEGACY_ECS_FALLBACK: "0",
    OPS_ALLOWED_GITHUB: "operator-login",
    ...CAMELAI_INGRESS, V2: { fetch: withAccounts({
      "cr_live_tnt_attacker.real_key": { verifiedEmails: ["attacker@gmail.com"] },
      "cr_live_tnt_staff.real_key": { verifiedEmails: ["personal@example.com", "staff@camelai.com"] },
    }, async (request: Request) => { proxied.push(new URL(request.url).pathname); return Response.json({ viewer: request.headers.get("x-ops-viewer") }); }) },
  };
  const cookie = async (apiKey: string, claims: Record<string, unknown> = {}) => `cr_console=${await sealConsoleSession({
    tenantId: apiKey.slice("cr_live_".length, apiKey.indexOf(".")), apiKey, email: "ceo@camelai.com", login: "operator-login",
    provider: "google", identityVerified: true, verifiedEmails: ["ceo@camelai.com"], exp: Date.now() + 60_000, ...claims,
  }, SESSION_SECRET)}`;
  const get = async (path: string, value: string) =>
    ({ response: await worker.fetch(new Request(`https://run.camelai.com${path}`, { headers: { Cookie: value } }), env) });

  // 1. A key that is not live (made up, revoked or another tenant's guess): sign in again, cookies cleared.
  const forged = await get("/ops/api/me", await cookie("cr_live_tnt_ceo.made_up"));
  assert.equal(forged.response.status, 401);
  assert.deepEqual(await forged.response.json(), { error: "sign_in_required" });
  assert.equal(forged.response.headers.getSetCookie().length, 2);
  // 2. A live key of the attacker's own account, under a cookie claiming the operator's email and GitHub login.
  const own = await get("/ops/api/me", await cookie("cr_live_tnt_attacker.real_key"));
  assert.equal(own.response.status, 403);
  assert.deepEqual(await own.response.json(), { error: "admin_required" });
  const page = await get("/ops/", await cookie("cr_live_tnt_attacker.real_key", { provider: "github" }));
  assert.equal(page.response.status, 403);
  assert.match(await page.response.text(), /attacker@gmail\.com/);
  assert.deepEqual(proxied, [], "nothing reached the ops API");
  // 3. A real operator account: the viewer is the account's own verified address, whatever the cookie says.
  const staff = await get("/ops/api/me", await cookie("cr_live_tnt_staff.real_key", { email: "someone-else@camelai.com" }));
  assert.equal(staff.response.status, 200);
  assert.deepEqual(await staff.response.json(), { viewer: "staff@camelai.com" });
});

test("an unavailable account lookup is a retryable 503, not a refusal", async () => {
  const env = {
    CONSOLE_SESSION_SECRET: SESSION_SECRET, ADMIN_SECRET, LEGACY_ECS_FALLBACK: "0",
    ...CAMELAI_INGRESS, V2: { fetch: async () => new Response("unavailable", { status: 503 }) },
  };
  const token = await sealConsoleSession({ tenantId: "tnt_staff", apiKey: "cr_live_tnt_staff.real_key", email: "staff@camelai.com",
    provider: "google", identityVerified: true, exp: Date.now() + 60_000 }, SESSION_SECRET);
  const response = await worker.fetch(new Request("https://run.camelai.com/ops/api/me", { headers: { Cookie: `cr_console=${token}` } }), env);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("set-cookie"), null);
});

test("a password console session is refused at /ops without an account lookup, even for an operator account", async () => {
  let lookups = 0;
  const env = {
    ASSETS: createAssetsStub(), CONSOLE_SESSION_SECRET: SESSION_SECRET, ADMIN_SECRET, LEGACY_ECS_FALLBACK: "0",
    ...CAMELAI_INGRESS, V2: { fetch: async () => { lookups++; return Response.json({ tenantId: "tnt_staff", accountId: "a",
      verifiedEmails: ["staff@camelai.com"], githubLogin: null }); } },
  };
  for (const identityVerified of [true, undefined]) {
    const token = await sealConsoleSession({ tenantId: "tnt_staff", apiKey: "cr_live_tnt_staff.real_key", email: "staff@camelai.com",
      provider: "password", identityVerified, exp: Date.now() + 60_000 }, SESSION_SECRET);
    const response = await worker.fetch(new Request("https://run.camelai.com/ops/api/me", { headers: { Cookie: `cr_console=${token}` } }), env);
    assert.equal(response.status, 403);
  }
  // A verified cookie without a Google/GitHub provider signs in again.
  const noProvider = await sealConsoleSession({ tenantId: "tnt_staff", apiKey: "cr_live_tnt_staff.real_key", email: "staff@camelai.com",
    identityVerified: true, exp: Date.now() + 60_000 }, SESSION_SECRET);
  assert.equal((await worker.fetch(new Request("https://run.camelai.com/ops/api/me", { headers: { Cookie: `cr_console=${noProvider}` } }), env)).status, 401);
  assert.equal(lookups, 0);
});

test("/ops/v2/* reaches allowlisted admin routes with a Cloudflare Access JWT only", async (t) => {
  const team = "https://camelai-passthrough.cloudflareaccess.com";
  const aud = "cf-access-aud-ops-passthrough";
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "cf-kid-pt", alg: "RS256", use: "sig" };
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${team}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
    throw new Error(`Unexpected fetch: ${url}`);
  });
  const jwt = (claims: Record<string, unknown>, audience = aud) => new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "cf-kid-pt" }).setIssuer(team).setAudience(audience)
    .setIssuedAt().setExpirationTime("5m").sign(privateKey);
  const forwarded: Array<{ path: string; method: string; admin: string | null; viewer: string | null; tenant: string | null; door: string | null; body: string }> = [];
  const env = {
    ASSETS: createAssetsStub(), CONSOLE_SESSION_SECRET: SESSION_SECRET, ADMIN_SECRET, LEGACY_ECS_FALLBACK: "0",
    AGENT_ADMIN_ACCESS_TEAM: team, AGENT_ADMIN_ACCESS_AUD: aud,
    ...CAMELAI_INGRESS, V2: { async fetch(request: Request) {
      const u = new URL(request.url);
      forwarded.push({ path: u.pathname + u.search, method: request.method, admin: request.headers.get("x-admin-key"),
        viewer: request.headers.get("x-ops-viewer"), tenant: request.headers.get("x-tenant-id"), door: request.headers.get("x-internal-ops-door"),
        body: await request.text() });
      return Response.json({ ok: true });
    } },
  };
  const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request(`https://run.camelai.com${path}`, init), env);
  const human = await jwt({ email: "ops@camelai.com" });
  const service = await jwt({ common_name: "vault-reseal.access" });

  // No Access JWT: refused, whatever else is sent (admin key, operator cookie, wrong audience).
  const cookie = await sealConsoleSession({ tenantId: "tnt_x", apiKey: "cr_live_tnt_x.k", email: "ops@camelai.com", provider: "google",
    identityVerified: true, exp: Date.now() + 60_000 }, SESSION_SECRET);
  assert.equal((await call("/ops/v2/admin/email/outbox")).status, 401);
  assert.equal((await call("/ops/v2/admin/email/outbox", { headers: { "X-Admin-Key": ADMIN_SECRET } })).status, 401);
  assert.equal((await call("/ops/v2/admin/email/outbox", { headers: { Cookie: `cr_console=${cookie}` } })).status, 401);
  assert.equal((await call("/ops/v2/admin/email/outbox", { headers: { "Cf-Access-Jwt-Assertion": await jwt({ email: "ops@camelai.com" }, "other-app") } })).status, 401);
  assert.equal(forwarded.length, 0);

  // A person or a service token through the ops Access app: forwarded with the ingress's admin key.
  const get = await call("/ops/v2/admin/email/outbox?limit=5", { headers: { "Cf-Access-Jwt-Assertion": human, "X-Tenant-Id": "tnt_victim" } });
  assert.equal(get.status, 200);
  const post = await call("/ops/v2/tenants", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": service, "Content-Type": "application/json",
    "X-Admin-Key": "caller-supplied" }, body: JSON.stringify({ name: "t" }) });
  assert.equal(post.status, 200);
  assert.equal((await call("/ops/v2/billing/credits", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": service,
    "Content-Type": "application/json" }, body: "{}" })).status, 200);
  assert.deepEqual(forwarded.map(f => [f.path, f.method, f.admin, f.viewer, f.tenant]), [
    ["/v2/admin/email/outbox?limit=5", "GET", ADMIN_SECRET, "ops@camelai.com", null],
    ["/v2/tenants", "POST", ADMIN_SECRET, "access-service-token:vault-reseal.access", null],
    ["/v2/billing/credits", "POST", ADMIN_SECRET, "access-service-token:vault-reseal.access", null],
  ]);
  assert.equal(forwarded[1]!.body, JSON.stringify({ name: "t" }));
  // The Access door marks its requests; credential management (ops-tenant-credentials.ts) requires the mark.
  assert.deepEqual(forwarded.map(f => f.door), ["access", "access", "access"]);

  // Only the allowlisted paths, no traversal, and no browser-shaped cross-site or non-JSON writes.
  for (const path of ["/ops/v2/tokens", "/ops/v2/agents/agt_x/history", "/ops/v2/admin/%2e%2e/tokens", "/ops/v2/admin/..%2ftokens", "/ops/v2/admin"]) {
    assert.equal((await call(path, { headers: { "Cf-Access-Jwt-Assertion": human } })).status, 400, path);
  }
  assert.equal((await call("/ops/v2/tenants", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": human,
    "Content-Type": "text/plain" }, body: "{}" })).status, 403);
  assert.equal((await call("/ops/v2/tenants", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": human,
    "Content-Type": "application/json", Origin: "https://evil.example" }, body: "{}" })).status, 403);
  assert.equal((await call("/ops/v2/admin/email/outbox", { headers: { "Cf-Access-Jwt-Assertion": human, "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal(forwarded.length, 3);
});
