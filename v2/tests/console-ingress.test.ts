import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { test } from "node:test";
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../ingress/index.ts";
import { openConsoleSession, pendingAuthorizeCookie, sealConsoleSession } from "../ingress/console.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";

const SESSION_SECRET = "test-console-session-secret-0123456789abcdef";
const ADMIN_SECRET = "test-admin-secret-0123456789abcdef";

function createAssetsStub(files: Record<string, { body: string; type: string }>) {
  return {
    async fetch(request: Request): Promise<Response> {
      const pathname = new URL(request.url).pathname;
      const hit = files[pathname];
      if (!hit) return new Response("Not Found", { status: 404 });
      return new Response(hit.body, { headers: { "Content-Type": hit.type } });
    },
  };
}

function getSetCookies(res: Response): string[] {
  const hdrs = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof hdrs.getSetCookie === "function") return hdrs.getSetCookie();
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

function cookiePair(cookies: string[], name: string): string {
  const match = cookies.find(c => c.startsWith(`${name}=`));
  assert.ok(match, `expected Set-Cookie for ${name}`);
  return match.split(";")[0]!;
}

function signupBinding(cookies: string[], accountId: string) {
  const binding = cookies.filter(c => c.startsWith("cr_signup="));
  assert.equal(binding.length, 1);
  const [pair, ...attrs] = binding[0]!.split("; ");
  assert.ok(pair!.startsWith("cr_signup=v2.") && !pair!.includes(accountId));
  for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/console/auth", "Max-Age=86400"]) {
    assert.ok(attrs.includes(attr), attr);
  }
  return pair!;
}

test("redirects / and /console to /console/ while preserving query strings", async () => {
  const ASSETS = createAssetsStub({ "/index.html": { body: "<html>console</html>", type: "text/html" } });
  const env = { ASSETS, ...CAMELAI_INGRESS, V2: { fetch: async () => new Response("ok") }, LEGACY_ECS_FALLBACK: "0" };

  const root = await worker.fetch(new Request("https://run.camelai.com/?start=code"), env);
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "/console/?start=code");

  const bare = await worker.fetch(new Request("https://run.camelai.com/console"), env);
  assert.equal(bare.status, 302);
  assert.equal(bare.headers.get("location"), "/console/");
});

test("serves SPA index.html for console routes and immutable static assets for /console/assets/*", async () => {
  const ASSETS = createAssetsStub({
    "/index.html": { body: "<!doctype html><html><body>console</body></html>", type: "text/html; charset=utf-8" },
    "/assets/main-abc.js": { body: "console.log('hi')", type: "application/javascript" },
    "/favicon.svg": { body: "<svg/>", type: "image/svg+xml" },
  });
  const env = { ASSETS, ...CAMELAI_INGRESS, V2: { fetch: async () => new Response("ok") }, LEGACY_ECS_FALLBACK: "0" };

  const spa = await worker.fetch(new Request("https://run.camelai.com/console/agents/agt_123"), env);
  assert.equal(spa.status, 200);
  assert.match(await spa.text(), /console/);
  assert.equal(spa.headers.get("cache-control"), "no-cache");
  assert.match(spa.headers.get("content-security-policy") ?? "", /default-src 'self'/);

  const asset = await worker.fetch(new Request("https://run.camelai.com/console/assets/main-abc.js"), env);
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable");

  const missingAsset = await worker.fetch(new Request("https://run.camelai.com/console/assets/missing.js"), env);
  assert.equal(missingAsset.status, 404);

  const favicon = await worker.fetch(new Request("https://run.camelai.com/favicon.svg"), env);
  assert.equal(favicon.status, 200);
});

test("forwards traceparent and, for console writes, If-None-Match to v2", async () => {
  const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const forwarded: Array<[string, string, string | null]> = [];
  const env = {
    ...CAMELAI_INGRESS,
    ASSETS: createAssetsStub({}),
    V2: { async fetch(req: Request) {
      assert.equal(req.headers.get("traceparent"), traceparent);
      forwarded.push([req.method, new URL(req.url).pathname, req.headers.get("if-none-match")]);
      return new Response(null);
    } },
  };
  const origin = "https://run.camelai.com";
  for (const method of ["PUT", "GET", "HEAD"]) {
    const res = await worker.fetch(new Request(origin + "/console/v2/agents/x", {
      method, headers: { authorization: "Bearer fixture", origin, "x-agent-runtime-console": "1", "If-None-Match": "*", traceparent },
    }), env);
    assert.equal(res.status, 200);
  }
  assert.deepEqual(forwarded, [["PUT", "/v2/agents/x", "*"], ["GET", "/v2/agents/x", null], ["HEAD", "/v2/agents/x", null]]);
});

test("the console proxies only vaults on the vendor APIs with the session and same-origin checks", async () => {
  const origin = "https://run.camelai.com";
  const apiKey = "cr_live_" + crypto.randomUUID();
  const cookie = "cr_console=" + await sealConsoleSession({ accountId: "alice", apiKey, exp: Date.now() + 60_000 }, SESSION_SECRET);
  const forwarded: string[] = [];
  const env = {
    ...CAMELAI_INGRESS, ASSETS: createAssetsStub({}), CONSOLE_SESSION_SECRET: SESSION_SECRET,
    V2: { async fetch(req: Request) {
      assert.ok(req.headers.get("authorization") === `Bearer ${apiKey}`);
      assert.ok(!req.headers.has("cookie") && !req.headers.has("x-api-key"));
      forwarded.push(req.url);
      return Response.json({ ok: true });
    } },
  };
  for (const provider of ["anthropic", "openai"]) {
    const root = `${origin}/console/${provider}/v1/vaults`;
    const send = (path: string, method: string, headers: Record<string, string>) =>
      worker.fetch(new Request(path, { method, headers }), env);
    const headers = { cookie, origin, "x-agent-runtime-console": "1", "x-api-key": "ignore" };
    assert.equal((await send(root, "GET", {})).status, 401);
    assert.equal((await send(root, "POST", { cookie, origin })).status, 403);
    assert.equal((await send(root, "DELETE", { ...headers, origin: "https://other.example" })).status, 403);
    assert.equal((await send(root + "-other", "POST", headers)).status, 405);
    assert.equal((await send(root.replace("/vaults", "/agents"), "POST", headers)).status, 405);
    const list = await send(root + "?limit=2", "GET", { cookie });
    assert.equal(list.status, 200);
    assert.equal(list.headers.get("cache-control"), "no-store");
    assert.equal((await send(root + "/one/credentials/two", "DELETE", headers)).status, 200);
    assert.deepEqual(forwarded.splice(0), [`${origin}/${provider}/v1/vaults?limit=2`, `${origin}/${provider}/v1/vaults/one/credentials/two`]);
  }
});

test("advertises configured auth methods without API key sign-in", async () => {
  const ASSETS = createAssetsStub({ "/index.html": { body: "<html></html>", type: "text/html" } });
  const env = {
    ASSETS,
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ADMIN_SECRET,
    GITHUB_CLIENT_ID: "gh_id",
    GITHUB_CLIENT_SECRET: "gh_sec",
    GOOGLE_CLIENT_ID: "goog_id",
    GOOGLE_CLIENT_SECRET: "goog_sec",
    LEGACY_ECS_FALLBACK: "0",
    ...CAMELAI_INGRESS, V2: { fetch: async () => new Response("ok") },
  };

  const res = await worker.fetch(new Request("https://run.camelai.com/console/auth/methods"), env);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    github: true,
    google: true,
    password: true,
    passwordReset: false,
    signup: true,
    signup_mode: "open",
    turnstile_site_key: null,
    open: true,
  });
  for (const mode of ["oauth_only", "invite"] as const) {
    const configured = await worker.fetch(new Request("https://run.camelai.com/console/auth/methods"), { ...env, SIGNUP_MODE: mode });
    const methods = await configured.json() as { signup: boolean; signup_mode: string; open: boolean };
    assert.equal(methods.signup_mode, mode);
    assert.equal(methods.signup, mode === "invite");
    assert.equal(methods.open, false);
  }
});

test("completes GitHub OAuth flow, seals HttpOnly cookie, and augments /console/v2/me", async t => {
  const ASSETS = createAssetsStub({ "/index.html": { body: "<html></html>", type: "text/html" } });
  const apiKey = "cr_live_tnt_0123456789abcdef.a1b2c3_secretvalue";

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/login/oauth/access_token")) {
      return Response.json({ access_token: "gho_test_token" });
    }
    if (url.endsWith("/user")) {
      return Response.json({ id: 4242, login: "octocat", name: "The Octocat" });
    }
    if (url.endsWith("/user/emails")) {
      return Response.json([{ email: "octocat@github.com", primary: true, verified: true }]);
    }
    throw new Error(`Unexpected external fetch: ${url}`);
  });

  const v2Calls: { path: string; adminKey: string | null; auth: string | null; body?: unknown }[] = [];
  const env = {
    ASSETS,
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ADMIN_SECRET,
    GITHUB_CLIENT_ID: "gh_client_id",
    GITHUB_CLIENT_SECRET: "gh_client_secret",
    LEGACY_ECS_FALLBACK: "0",
    ...CAMELAI_INGRESS, V2: {
      async fetch(request: Request): Promise<Response> {
        const u = new URL(request.url);
        const body = request.method === "POST" ? await request.json() : undefined;
        v2Calls.push({
          path: u.pathname,
          adminKey: request.headers.get("x-admin-key"),
          auth: request.headers.get("authorization"),
          body,
        });
        if (u.pathname === "/v2/admin/console/oauth-login") {
          assert.equal(request.headers.get("x-admin-key"), ADMIN_SECRET);
          return Response.json({
            tenantId: "tnt_0123456789abcdef",
            apiKey,
            email: "stale@camelai.com",
            login: "stale-operator",
            name: "The Octocat",
            created: true,
          });
        }
        if (u.pathname === "/v2/admin/console/v1-link") return Response.json({ matched: 1, results: ["migrated"] });
        if (u.pathname === "/v2/me") {
          assert.equal(request.headers.get("authorization"), `Bearer ${apiKey}`);
          assert.equal(request.headers.get("cookie"), null);
          return Response.json({
            tenantId: "tnt_0123456789abcdef",
            tenant: "tnt_0123456789abcdef",
            name: "The Octocat",
            balanceUsd: 25,
            tier: "pro",
            busyAgents: { active: 0, limit: 25 },
          });
        }
        return Response.json({ ok: true });
      },
    },
  };

  // 1. Start GitHub OAuth with ?ref= and ?from=
  const start = await worker.fetch(new Request("https://run.camelai.com/console/auth/github?ref=run-slack&from=www.example.org"), env);
  assert.equal(start.status, 302);
  const authLocation = new URL(start.headers.get("location")!);
  assert.equal(authLocation.origin, "https://github.com");
  assert.equal(authLocation.pathname, "/login/oauth/authorize");
  assert.equal(authLocation.searchParams.get("redirect_uri"), "https://run.camelai.com/console/auth/callback");
  const state = authLocation.searchParams.get("state")!;
  assert.ok(state.length > 10);
  const startCookies = getSetCookies(start);
  const stateCookie = cookiePair(startCookies, "cr_oauth_state");
  const sourceCookie = cookiePair(startCookies, "cr_oauth_source");

  // 2. Callback exchanges code, forwards signupSource, and mints encrypted session cookie
  const cb = await worker.fetch(
    new Request(`https://run.camelai.com/console/auth/callback?code=gh_code_1&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: `${stateCookie}; ${sourceCookie}` },
    }),
    env,
  );
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get("location"), "/console/");
  const oauthCall = v2Calls.find((c) => c.path === "/v2/admin/console/oauth-login");
  assert.deepEqual((oauthCall?.body as Record<string, unknown>)?.proof, { githubAccessToken: "gho_test_token" });
  assert.deepEqual((oauthCall?.body as Record<string, unknown>)?.signupSource, {
    ref: "run-slack",
    referrer: "example.org",
  });
  const sessionCookie = cookiePair(getSetCookies(cb), "cr_console");

  const opened = await openConsoleSession(sessionCookie.slice("cr_console=".length), SESSION_SECRET);
  assert.equal(opened?.apiKey, apiKey);
  assert.equal(opened?.provider, "github");
  assert.equal(opened?.email, "octocat@github.com");
  assert.equal(opened?.login, "octocat");
  assert.equal(opened?.identityVerified, true);

  // 3. /console/v2/me injects Bearer token and augments with signed-in user info
  const meRes = await worker.fetch(
    new Request("https://run.camelai.com/console/v2/me", { headers: { Cookie: sessionCookie } }),
    env,
  );
  assert.equal(meRes.status, 200);
  const meJson = (await meRes.json()) as Record<string, unknown>;
  assert.equal(meJson.email, "octocat@github.com");
  assert.equal(meJson.login, "octocat");
  assert.equal(meJson.signIn, "github");

  const origin = "https://run.camelai.com";
  const link = await worker.fetch(new Request(origin + "/console/auth/github", { method: "POST",
    headers: { Origin: origin, Cookie: sessionCookie, "Content-Type": "application/json", "X-Agent-Runtime-Console": "1" },
    body: JSON.stringify({ link: "v1" }),
  }), env);
  assert.equal(link.status, 200);
  const linkState = new URL((await link.json<{ url: string }>()).url).searchParams.get("state");
  assert.ok(linkState);
  const linkCookies = getSetCookies(link);
  const callback = await worker.fetch(new Request(origin + "/console/auth/callback?code=fixture&state=" + linkState, {
    headers: { Cookie: [sessionCookie, cookiePair(linkCookies, "cr_oauth_state"), cookiePair(linkCookies, "cr_oauth_signup")].join("; ") },
  }), env);
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get("location"), "/console/account?v1link=linked");
  const claim = v2Calls.find(c => c.path === "/v2/admin/console/v1-link");
  assert.ok(isDeepStrictEqual(claim?.body, { tenantId: opened.tenantId, apiKeyHash: createHash("sha256").update(apiKey).digest("hex"),
    provider: "github", externalId: "4242", verifiedEmails: ["octocat@github.com"] }));

  // A rollout during account lookup returns to sign-in with a status code and the original destination.
  const pending = { ...env, V2: { async fetch() {
    return Response.json({ error: { code: "do_update_pending", message: "Old worker" } }, { status: 503 });
  } } };
  const login = await worker.fetch(new Request(origin + "/console/auth/github?next=%2Fconsole%2Fmodels"), pending);
  const cookies = getSetCookies(login);
  const loginState = new URL(login.headers.get("location")!).searchParams.get("state");
  const refused = await worker.fetch(new Request(origin + "/console/auth/callback?code=second&state=" + loginState, {
    headers: { Cookie: [cookiePair(cookies, "cr_oauth_state"), cookiePair(cookies, "cr_oauth_next")].join("; ") },
  }), pending);
  assert.equal(refused.status, 302);
  assert.equal(refused.headers.get("location"), "/console/sign-in?error=updating&next=%2Fconsole%2Fmodels");
});

test("GitHub sessions never replace missing verified email with stored account email", async t => {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "gho_test_token" });
    if (url.endsWith("/user")) return Response.json({ id: 4242, login: "current-user", email: "unverified@camelai.com" });
    if (url.endsWith("/user/emails")) return Response.json([{ email: "unverified@camelai.com", primary: true, verified: false }]);
    throw new Error(`Unexpected external fetch: ${url}`);
  });
  const env = {
    ASSETS: createAssetsStub({ "/index.html": { body: "<html></html>", type: "text/html" } }),
    ADMIN_SECRET,
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    GITHUB_CLIENT_ID: "gh_client_id",
    GITHUB_CLIENT_SECRET: "gh_client_secret",
    ...CAMELAI_INGRESS, V2: {
      async fetch(request: Request): Promise<Response> {
        assert.equal(new URL(request.url).pathname, "/v2/admin/console/oauth-login");
        const body = await request.json() as { email: unknown; login: unknown };
        assert.equal(body.email, null);
        assert.equal(body.login, "current-user");
        return Response.json({
          tenantId: "tnt_no_verified_email",
          apiKey: "cr_live_tnt_no_verified_email.test_only",
          email: "stale@camelai.com",
          login: "stale-operator",
          name: "Stored account name",
          created: false,
        });
      },
    },
  };
  const start = await worker.fetch(new Request("https://run.camelai.com/console/auth/github"), env);
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const stateCookie = cookiePair(getSetCookies(start), "cr_oauth_state");
  const callback = await worker.fetch(new Request(`https://run.camelai.com/console/auth/callback?code=test_only&state=${encodeURIComponent(state)}`, {
    headers: { Cookie: stateCookie },
  }), env);
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get("location"), "/console/");
  const cookie = cookiePair(getSetCookies(callback), "cr_console");
  const session = await openConsoleSession(cookie.slice("cr_console=".length), SESSION_SECRET);
  assert.equal(session?.email, null);
  assert.equal(session?.login, "current-user");
  assert.equal(session?.provider, "github");
  assert.equal(session?.identityVerified, undefined);
});

test("completes Google OIDC PKCE + nonce + RS256 JWKS verification flow", async t => {
  const ASSETS = createAssetsStub({ "/index.html": { body: "<html></html>", type: "text/html" } });
  const apiKey = "cr_live_tnt_abcdef0123456789.x1y2z3_secretvalue";
  const issuer = "https://google-oidc.test";
  const clientId = "google-client-123.apps.googleusercontent.com";

  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "test-kid-1";
  jwk.alg = "RS256";
  jwk.use = "sig";

  let capturedNonce = "";
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${issuer}/.well-known/openid-configuration`) {
      return Response.json({
        authorization_endpoint: `${issuer}/auth`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
      });
    }
    if (url === `${issuer}/token`) {
      const idToken = await new SignJWT({
        sub: "google-sub-999",
        email: "founder@gmail.com",
        email_verified: true,
        name: "Founder",
        nonce: capturedNonce,
        azp: clientId,
      })
        .setProtectedHeader({ alg: "RS256", kid: "test-kid-1" })
        .setIssuer(issuer)
        .setAudience(clientId)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
      return Response.json({ id_token: idToken });
    }
    if (url === `${issuer}/jwks`) {
      return Response.json({ keys: [jwk] });
    }
    throw new Error(`Unexpected external fetch: ${url}`);
  });

  const env = {
    ASSETS,
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ADMIN_SECRET,
    GOOGLE_CLIENT_ID: clientId,
    GOOGLE_CLIENT_SECRET: "google_secret",
    GOOGLE_ISSUER: issuer,
    LEGACY_ECS_FALLBACK: "0",
    ...CAMELAI_INGRESS, V2: {
      async fetch(request: Request): Promise<Response> {
        const u = new URL(request.url);
        if (u.pathname === "/v2/admin/console/oauth-login") {
          const body = (await request.json()) as Record<string, unknown>;
          assert.equal(body.provider, "google");
          assert.equal(body.externalId, "google-sub-999");
          assert.equal(body.email, "founder@gmail.com");
          // The provider's own proof travels with the claims: the API Worker verifies the ID token (review R2).
          const proof = body.proof as { googleIdToken: string };
          assert.equal(decodeJwt(proof.googleIdToken).sub, "google-sub-999");
          return Response.json({
            tenantId: "tnt_abcdef0123456789",
            apiKey,
            email: "stale@camelai.com",
            login: "stale-operator",
            name: "Founder",
            created: false,
          });
        }
        return Response.json({ ok: true });
      },
    },
  };

  // 1. Start Google OIDC
  const start = await worker.fetch(new Request("https://run.camelai.com/console/auth/google"), env);
  assert.equal(start.status, 302);
  const authLoc = new URL(start.headers.get("location")!);
  assert.equal(authLoc.origin, issuer);
  assert.equal(authLoc.searchParams.has("login_hint"), false);
  assert.equal(authLoc.searchParams.get("redirect_uri"), "https://run.camelai.com/console/auth/google/callback");
  assert.equal(authLoc.searchParams.get("code_challenge_method"), "S256");
  const state = authLoc.searchParams.get("state")!;
  capturedNonce = authLoc.searchParams.get("nonce")!;
  const gCookie = cookiePair(getSetCookies(start), "cr_google_oauth");

  // 2. Callback verifies JWT signature + nonce + email_verified and issues session cookie
  const cb = await worker.fetch(
    new Request(`https://run.camelai.com/console/auth/google/callback?code=goog_code&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: gCookie },
    }),
    env,
  );
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get("location"), "/console/");
  const sessionCookie = cookiePair(getSetCookies(cb), "cr_console");
  const opened = await openConsoleSession(sessionCookie.slice("cr_console=".length), SESSION_SECRET);
  assert.equal(opened?.apiKey, apiKey);
  assert.equal(opened?.provider, "google");
  assert.equal(opened?.email, "founder@gmail.com");
  assert.equal(opened?.login, "founder@gmail.com");
  assert.equal(opened?.identityVerified, true);
});

test("Google POST starts use only a valid directory address and tolerate an unavailable invite lookup", async t => {
  const origin = "https://run.camelai.com";
  const issuer = "https://google-invite.test";
  t.mock.method(globalThis, "fetch", async () => Response.json({
    authorization_endpoint: issuer + "/auth", token_endpoint: issuer + "/token", jwks_uri: issuer + "/jwks",
  }));
  const cases = [
    { token: "valid", lookup: () => Response.json({ status: "valid", email: " Guest@Example.org " }), hint: "guest@example.org" },
    { token: "invalid-email", lookup: () => Response.json({ status: "valid", email: "invalid" }), hint: null },
    { token: "revoked", lookup: () => Response.json({ status: "revoked", email: "guest@example.org" }), hint: null },
    { token: "teams-off", lookup: () => new Response(null, { status: 404 }), hint: null },
    { token: "outage", lookup: () => { throw new Error("directory unavailable"); }, hint: null },
    { token: undefined, lookup: () => { throw new Error("unexpected lookup"); }, hint: null },
  ];
  for (const { token, lookup, hint } of cases) {
    const calls: [string, unknown][] = [];
    const env = { ...CAMELAI_INGRESS, ASSETS: createAssetsStub({}), ADMIN_SECRET, CONSOLE_SESSION_SECRET: SESSION_SECRET,
      GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "fixture", GOOGLE_ISSUER: issuer,
      V2: { async fetch(req: Request) {
        calls.push([new URL(req.url).pathname, await req.json()]);
        return lookup();
      } } };
    const response = await worker.fetch(new Request(origin + "/console/auth/google", {
      method: "POST", headers: { Origin: origin, "X-Agent-Runtime-Console": "1", "Content-Type": "application/json",
        "CF-Connecting-IP": "192.0.2.31" },
      body: JSON.stringify({ teamInvite: token, email: "request@example.org", login_hint: "request@example.org" }),
    }), env);
    assert.equal(response.status, 200);
    const authorization = new URL((await response.json() as { url: string }).url);
    assert.equal(authorization.origin, issuer);
    assert.equal(authorization.searchParams.get("login_hint"), hint);
    assert.deepEqual(calls, token ? [["/v2/admin/console/invite-status", { token, ip: "192.0.2.31" }]] : []);
  }
});

test("supports email/password signup, login, CSRF enforcement, and logout", async t => {
  const ASSETS = createAssetsStub({ "/index.html": { body: "<html></html>", type: "text/html" } });
  const apiKey = "cr_live_tnt_1111222233334444.aa_secret";

  const env = {
    ASSETS,
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ADMIN_SECRET,
    LEGACY_ECS_FALLBACK: "0",
    ...CAMELAI_INGRESS, V2: {
      async fetch(request: Request): Promise<Response> {
        const u = new URL(request.url);
        const body = (await request.json().catch(() => ({}))) as { email?: string; password?: string; signupAccountId?: string };
        if (u.pathname === "/v2/admin/console/password-signup") {
          return Response.json(
            { tenantId: "tnt_1111222233334444", signupAccountId: "account-ada", apiKey, email: body.email, login: body.email, name: "Ada", created: true },
            { status: 201 },
          );
        }
        if (u.pathname === "/v2/admin/console/password-login") {
          if (body.password !== "correct-pass") {
            return Response.json({ error: { code: "unauthorized", message: "Wrong email or password" } }, { status: 401 });
          }
          return Response.json({ tenantId: "tnt_1111222233334444", apiKey, email: body.email, login: body.email, name: "Ada" });
        }
        if (u.pathname === "/v2/admin/console/account-email/verify") {
          assert.equal(body.signupAccountId, "account-ada");
          return Response.json({ status: "verified", email: "ada@example.com", signedIn: false, sameAccount: false });
        }
        return Response.json({ ok: true });
      },
    },
  };

  // Cross-origin CSRF blocked
  const blocked = await worker.fetch(
    new Request("https://run.camelai.com/console/auth/password", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ email: "ada@example.com", password: "correct-pass" }),
    }),
    env,
  );
  assert.equal(blocked.status, 403);

  // A Teams-off signup sets the binding alongside a legacy session.
  const signup = await worker.fetch(
    new Request("https://run.camelai.com/console/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://run.camelai.com", "X-Agent-Runtime-Console": "1" },
      body: JSON.stringify({ email: "ada@example.com", password: "correct-pass", name: "Ada" }),
    }),
    env,
  );
  assert.equal(signup.status, 201);
  const cookies = getSetCookies(signup);
  const binding = signupBinding(cookies, "account-ada");
  const signupCookie = cookiePair(cookies, "cr_console");
  const signupSession = await openConsoleSession(signupCookie.slice("cr_console=".length), SESSION_SECRET);
  assert.equal(signupSession?.provider, "password");
  assert.equal(signupSession?.identityVerified, undefined);
  assert.equal(signupSession?.accountId, undefined);

  await t.test("verifying an ordinary signup clears the signup cookie", async () => {
    const origin = "https://run.camelai.com";
    const res = await worker.fetch(new Request(origin + "/console/auth/email/verify", { method: "POST",
      headers: { Origin: origin, Cookie: binding, "Content-Type": "application/json", "X-Agent-Runtime-Console": "1" },
      body: JSON.stringify({ token: "fixture" }),
    }), env);
    assert.equal(res.status, 200);
    assert.equal((await res.json<{ status: string }>()).status, "verified");
    assert.ok(getSetCookies(res).some(c => c.startsWith("cr_signup=;") && c.split("; ").includes("Path=/console/auth") && c.split("; ").includes("Max-Age=0")),
      "successful verification should expire cr_signup at /console/auth");
  });

  // Wrong password -> 401
  const badLogin = await worker.fetch(
    new Request("https://run.camelai.com/console/auth/password", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://run.camelai.com", "X-Agent-Runtime-Console": "1" },
      body: JSON.stringify({ email: "ada@example.com", password: "wrong" }),
    }),
    env,
  );
  assert.equal(badLogin.status, 401);

  // Logout clears cookie
  const logout = await worker.fetch(
    new Request("https://run.camelai.com/console/auth/logout", {
      method: "POST",
      headers: { Origin: "https://run.camelai.com", "X-Agent-Runtime-Console": "1" },
      body: "{}",
    }),
    env,
  );
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie") ?? "", /Max-Age=0/);
});

test("a revoked cookie-backed key clears both session paths on me", async () => {
  const token = await sealConsoleSession({ apiKey: "cr_live_test.revoked", exp: Date.now() + 60_000 }, SESSION_SECRET);
  const env = { ...CAMELAI_INGRESS, ASSETS: createAssetsStub({}), CONSOLE_SESSION_SECRET: SESSION_SECRET, V2: { fetch: async () => new Response(null, { status: 401 }) } };
  const url = "https://run.camelai.com/console/v2/me";
  const stale = await worker.fetch(new Request(url, { headers: { Cookie: `cr_console=${token}` } }), env);
  assert.equal(stale.status, 401);
  const cookies = getSetCookies(stale);
  assert.equal(cookies.length, 2);
  for (const cookie of cookies) {
    assert.match(cookie, /^cr_console=;/);
    assert.match(cookie, /Max-Age=0/);
  }
  assert.deepEqual(cookies.map(cookie => cookie.match(/Path=([^;]+)/)?.[1]).sort(), ["/", "/console"]);
  const bearer = await worker.fetch(new Request(url, { headers: { Authorization: "Bearer revoked" } }), env);
  assert.deepEqual(getSetCookies(bearer), []);
});

test("rejects expired or tampered console session cookies", async () => {
  const expired = await sealConsoleSession({ apiKey: "cr_live_tnt_1.a_b", exp: Date.now() - 1000 }, SESSION_SECRET);
  assert.equal(await openConsoleSession(expired, SESSION_SECRET), null);

  const valid = await sealConsoleSession({ apiKey: "cr_live_tnt_1.a_b", exp: Date.now() + 60_000 }, SESSION_SECRET);
  assert.equal(await openConsoleSession(valid, "wrong-secret"), null);
});

test("only an explicit true identity verification marker survives session opening", async () => {
  for (const identityVerified of [undefined, false, true]) {
    const token = await sealConsoleSession({
      apiKey: "cr_live_tnt_identity.test_only",
      provider: "github",
      email: "operator@camelai.com",
      identityVerified,
      exp: Date.now() + 60_000,
    }, SESSION_SECRET);
    const opened = await openConsoleSession(token, SESSION_SECRET);
    assert.equal(opened?.identityVerified, identityVerified === true ? true : undefined);
  }
});

test("OAuth signup binds encrypted invite/challenge to state and forwards trusted network context", async t => {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "test-only-oauth" });
    if (url.endsWith("/user")) return Response.json({ id: 8877, login: "invitee" });
    if (url.endsWith("/user/emails")) return Response.json([
      { email: "secondary@example.com", primary: false, verified: true },
      { email: "primary@example.com", primary: true, verified: true },
    ]);
    throw new Error("Unexpected provider request");
  });
  const calls: Array<Record<string, unknown>> = [];
  const env = {
    ASSETS: createAssetsStub({ "/index.html": { body: "<html></html>", type: "text/html" } }),
    ADMIN_SECRET, CONSOLE_SESSION_SECRET: SESSION_SECRET,
    GITHUB_CLIENT_ID: "test-only-client", GITHUB_CLIENT_SECRET: "test-only-secret",
    ...CAMELAI_INGRESS, V2: { async fetch(request: Request) {
      calls.push(await request.json() as Record<string, unknown>);
      return Response.json({ tenantId: "tnt_test", apiKey: "cr_live_tnt_test.example", email: "primary@example.com", login: "invitee", name: "Invitee" });
    } },
  };
  const crossOrigin = await worker.fetch(new Request("https://run.camelai.com/console/auth/github", {
    method: "POST", headers: { Origin: "https://evil.example", "X-Agent-Runtime-Console": "1", "Content-Type": "application/json" }, body: "{}",
  }), env);
  assert.equal(crossOrigin.status, 403);
  const start = await worker.fetch(new Request("https://run.camelai.com/console/auth/github", {
    method: "POST", headers: { Origin: "https://run.camelai.com", "X-Agent-Runtime-Console": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ inviteCode: "test-only-invite", turnstileToken: "test-only-challenge" }),
  }), env);
  assert.equal(start.status, 200);
  const state = new URL((await start.json() as { url: string }).url).searchParams.get("state")!;
  const cookies = getSetCookies(start);
  const signupCookie = cookiePair(cookies, "cr_oauth_signup");
  assert.ok(!signupCookie.includes("test-only-invite"));
  assert.ok(!signupCookie.includes("test-only-challenge"));
  const callbackRequest = new Request(`https://run.camelai.com/console/auth/callback?code=test&state=${encodeURIComponent(state)}`, {
    headers: { Cookie: `${cookiePair(cookies, "cr_oauth_state")}; ${signupCookie}`, "CF-Connecting-IP": "203.0.113.5" },
  });
  Object.defineProperty(callbackRequest, "cf", { value: { asn: 64500 } });
  const callback = await worker.fetch(callbackRequest, env);
  assert.equal(callback.status, 302);
  assert.equal(calls[0]!.email, "primary@example.com");
  assert.equal(calls[0]!.emailVerified, true);
  assert.deepEqual(calls[0]!.verifiedEmails, ["secondary@example.com", "primary@example.com"]);
  assert.equal(calls[0]!.inviteCode, "test-only-invite");
  // OAuth never forwards a Turnstile token: the challenge guards the email and password forms only.
  assert.equal(calls[0]!.turnstileToken, undefined);
  assert.deepEqual(calls[0]!.authContext, { ip: "203.0.113.5", asn: 64500, hostname: "run.camelai.com" });

  // A modified sealed cookie cannot inject the invite code into the trusted admin call.
  await worker.fetch(new Request(`https://run.camelai.com/console/auth/callback?code=test&state=${encodeURIComponent(state)}`, {
    headers: { Cookie: `${cookiePair(cookies, "cr_oauth_state")}; ${signupCookie}tampered` },
  }), env);
  assert.equal(calls[1]!.inviteCode, undefined);
});

test("GitHub does not use a verified secondary address when the primary address is unverified", async t => {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "test-only-oauth" });
    if (url.endsWith("/user")) return Response.json({ id: 7766, login: "unverified" });
    if (url.endsWith("/user/emails")) return Response.json([
      { email: "secondary@example.com", primary: false, verified: true },
      { email: "primary@example.com", primary: true, verified: false },
    ]);
    throw new Error("Unexpected provider request");
  });
  let captured: Record<string, unknown> | undefined;
  const env = {
    ASSETS: createAssetsStub({ "/index.html": { body: "<html></html>", type: "text/html" } }),
    ADMIN_SECRET, CONSOLE_SESSION_SECRET: SESSION_SECRET,
    GITHUB_CLIENT_ID: "test-only-client", GITHUB_CLIENT_SECRET: "test-only-secret",
    ...CAMELAI_INGRESS, V2: { async fetch(request: Request) {
      captured = await request.json() as Record<string, unknown>;
      return Response.json({ error: { code: "verified_email_required", message: "A verified primary email is required." } }, { status: 403 });
    } },
  };
  const start = await worker.fetch(new Request("https://run.camelai.com/console/auth/github"), env);
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const response = await worker.fetch(new Request(`https://run.camelai.com/console/auth/callback?code=test&state=${encodeURIComponent(state)}`, {
    headers: { Cookie: cookiePair(getSetCookies(start), "cr_oauth_state") },
  }), env);
  assert.equal(captured?.email, null);
  assert.equal(captured?.emailVerified, false);
  assert.deepEqual(captured?.verifiedEmails, ["secondary@example.com"]);
  assert.match(new URL(response.headers.get("location")!, "https://run.camelai.com").searchParams.get("error")!, /verified primary/);
});

test("GitHub email outages preserve stable sign-in and verified proof while new accounts retry", async t => {
  let outage = false;
  let outageResponse: 503 | 403 | "malformed" = 503;
  let historicalProof = false;
  let knownIdentity = true;
  let profileCalls = 0;
  let emailCalls = 0;
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "test-only-oauth" });
    if (url.endsWith("/user")) {
      profileCalls++;
      if (profileCalls === 1) throw new Error("temporary network failure");
      return Response.json({ id: 7766, login: "operator" });
    }
    if (url.endsWith("/user/emails")) {
      emailCalls++;
      if (outage) return outageResponse === "malformed" ? Response.json({ unexpected: "object" }) : new Response(null, { status: outageResponse });
      if (emailCalls === 1) return new Response(null, { status: 503 });
      return Response.json([{ email: "operator@camelai.com", primary: true, verified: true }]);
    }
    throw new Error("Unexpected provider request");
  });
  const env = {
    ASSETS: createAssetsStub({ "/index.html": { body: "<html></html>", type: "text/html" } }),
    ADMIN_SECRET, CONSOLE_SESSION_SECRET: SESSION_SECRET,
    GITHUB_CLIENT_ID: "test-only-client", GITHUB_CLIENT_SECRET: "test-only-secret",
    ...CAMELAI_INGRESS, V2: { async fetch(request: Request) {
      const body = await request.json() as { emailVerificationUnavailable?: boolean; email: string | null };
      if (outage) {
        assert.equal(body.emailVerificationUnavailable, true);
        assert.equal(body.email, null, "outage never substitutes stored metadata for fresh proof");
        if (!knownIdentity) return Response.json({ error: { message: "GitHub email verification is temporarily unavailable. Please retry sign-in shortly." } }, { status: 503 });
      }
      return Response.json({ tenantId: "tnt_operator", apiKey: "cr_live_tnt_operator.test_only", email: "operator@camelai.com", login: "operator", existingByProvider: knownIdentity, ...(historicalProof ? { previouslyVerifiedEmails: ["operator@camelai.com"] } : {}) });
    } },
  };
  const callback = async (next = "/ops/", prior = "") => {
    const start = await worker.fetch(new Request(`https://run.camelai.com/console/auth/github?next=${encodeURIComponent(next)}`), env);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    return worker.fetch(new Request(`https://run.camelai.com/console/auth/callback?code=test&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: `${cookiePair(getSetCookies(start), "cr_oauth_state")}; ${cookiePair(getSetCookies(start), "cr_oauth_next")}; ${prior}` },
    }), env);
  };
  const success = await callback();
  assert.equal(success.headers.get("location"), "/ops/");
  assert.equal(profileCalls, 2);
  assert.equal(emailCalls, 2);
  const originalCookie = cookiePair(getSetCookies(success), "cr_console");
  outage = true;
  const consoleOnly = await callback("/console/");
  assert.equal(consoleOnly.headers.get("location"), "/console/");
  const consoleSession = await openConsoleSession(cookiePair(getSetCookies(consoleOnly), "cr_console").slice("cr_console=".length), SESSION_SECRET);
  assert.equal(consoleSession?.identityVerified, undefined);
  assert.equal(consoleSession?.email, null);
  const opsRetry = await callback();
  const retryUrl = new URL(opsRetry.headers.get("location")!, "https://run.camelai.com");
  assert.equal(retryUrl.pathname, "/console/sign-in");
  assert.equal(retryUrl.searchParams.get("next"), "/ops/");
  assert.match(retryUrl.searchParams.get("error")!, /retry sign-in shortly for operator access/);
  const prior = await callback("/ops/", originalCookie);
  assert.equal(prior.headers.get("location"), "/ops/");
  assert.equal(cookiePair(getSetCookies(prior), "cr_console"), originalCookie, "prior verified session keeps its original expiry and proof");
  historicalProof = true;
  const recovered = await callback();
  assert.equal(recovered.headers.get("location"), "/ops/");
  const recoveredSession = await openConsoleSession(cookiePair(getSetCookies(recovered), "cr_console").slice("cr_console=".length), SESSION_SECRET);
  assert.equal(recoveredSession?.identityVerified, true);
  assert.deepEqual(recoveredSession?.verifiedEmails, ["operator@camelai.com"]);
  knownIdentity = false;
  const newAccount = await callback();
  assert.equal(new URL(newAccount.headers.get("location")!, "https://run.camelai.com").pathname, "/console/sign-in");
  assert.equal(getSetCookies(newAccount).some(cookie => cookie.startsWith("cr_console=")), false);
  for (const failure of [403, "malformed"] as const) {
    outageResponse = failure;
    knownIdentity = true;
    const existing = await callback();
    assert.equal(existing.headers.get("location"), "/ops/", `${failure}: stable provider identity remains usable`);
    const session = await openConsoleSession(cookiePair(getSetCookies(existing), "cr_console").slice("cr_console=".length), SESSION_SECRET);
    assert.equal(session?.identityVerified, true, `${failure}: stored provider proof remains usable`);
    knownIdentity = false;
    const signup = await callback();
    const retry = new URL(signup.headers.get("location")!, "https://run.camelai.com");
    assert.equal(retry.pathname, "/console/sign-in", `${failure}: new and legacy accounts still require email verification`);
    assert.match(retry.searchParams.get("error")!, /temporarily unavailable/);
    assert.equal(getSetCookies(signup).some(cookie => cookie.startsWith("cr_console=")), false);
  }
});

test("a verified secondary GitHub email authorizes ops and the ops OAuth identity", async t => {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "test-only-oauth" });
    if (url.endsWith("/user")) return Response.json({ id: 7766, login: "operator" });
    if (url.endsWith("/user/emails")) return Response.json([
      { email: "unverified@example.com", primary: true, verified: false },
      { email: "personal@example.com", primary: false, verified: true },
      { email: "operator@camelai.com", primary: false, verified: true },
    ]);
    throw new Error("Unexpected provider request");
  });
  let oauthEmail: unknown;
  const env = {
    ASSETS: createAssetsStub({ "/index.html": { body: "<html></html>", type: "text/html" } }),
    ADMIN_SECRET, CONSOLE_SESSION_SECRET: SESSION_SECRET,
    GITHUB_CLIENT_ID: "test-only-client", GITHUB_CLIENT_SECRET: "test-only-secret",
    ...CAMELAI_INGRESS, V2: { async fetch(request: Request) {
      const path = new URL(request.url).pathname;
      if (path === "/v2/admin/console/oauth-login") {
        const body = await request.json() as { email: unknown; emailVerified: boolean; verifiedEmails: string[] };
        assert.equal(body.email, null);
        assert.equal(body.emailVerified, false, "secondary email never enables new signup");
        return Response.json({ tenantId: "tnt_operator", apiKey: "cr_live_tnt_operator.test_only", email: "personal@example.com", login: "operator", existingByProvider: true });
      }
      if (path === "/oauth/authorize") {
        oauthEmail = JSON.parse(request.headers.get("x-oauth-session")!).email;
        return new Response("consent");
      }
      if (path === "/v2/admin/ops/console-identity") {
        // The directory's record of the account: what /ops authorizes from (security review R6).
        assert.equal((await request.json() as { apiKey: string }).apiKey, "cr_live_tnt_operator.test_only");
        return Response.json({ tenantId: "tnt_operator", accountId: "acct_operator", githubLogin: "operator",
          verifiedEmails: ["personal@example.com", "operator@camelai.com"] });
      }
      return Response.json({ viewer: request.headers.get("x-ops-viewer") });
    } },
  };
  const start = await worker.fetch(new Request("https://run.camelai.com/console/auth/github"), env);
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const callback = await worker.fetch(new Request(`https://run.camelai.com/console/auth/callback?code=test&state=${state}`, { headers: { Cookie: cookiePair(getSetCookies(start), "cr_oauth_state") } }), env);
  const cookie = cookiePair(getSetCookies(callback), "cr_console");
  const session = await openConsoleSession(cookie.slice("cr_console=".length), SESSION_SECRET);
  assert.equal(session?.identityVerified, true);
  assert.deepEqual(session?.verifiedEmails, ["personal@example.com", "operator@camelai.com"]);
  const ops = await worker.fetch(new Request("https://run.camelai.com/ops/api/me", { headers: { Cookie: cookie } }), env);
  assert.equal(ops.status, 200);
  assert.equal((await ops.json() as { viewer: string }).viewer, "operator@camelai.com");
  assert.equal((await worker.fetch(new Request("https://run.camelai.com/oauth/authorize", { headers: { Cookie: cookie } }), env)).status, 200);
  assert.equal(oauthEmail, "operator@camelai.com");
});

test("rejects encoded dot-segment, encoded slash/backslash, and malformed percent-encoding traversal on /console/v2/* and assets", async () => {
  const v2Forwarded: string[] = [];
  const assetForwarded: string[] = [];
  const ASSETS = {
    async fetch(request: Request): Promise<Response> {
      assetForwarded.push(new URL(request.url).pathname);
      return new Response("asset", { status: 200 });
    },
  };
  const env = {
    ASSETS,
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ADMIN_SECRET,
    ...CAMELAI_INGRESS, V2: {
      async fetch(request: Request): Promise<Response> {
        v2Forwarded.push(new URL(request.url).pathname);
        return Response.json({ ok: true });
      },
    },
  };

  const sessionToken = await sealConsoleSession(
    {
      tenantId: "tnt_user",
      apiKey: "cr_live_tnt_user.secret",
      provider: "github",
      identityVerified: true,
      exp: Date.now() + 60_000,
    },
    SESSION_SECRET,
  );

  const traversalPaths = [
    "/console/v2/%2e%2e/admin/ops/tenants",
    "/console/v2/%2E%2E/admin",
    "/console/v2/..%2fadmin",
    "/console/v2/foo%5cbar",
    "/console/v2/%2e/me",
    "/console/v2/%252e%252e/admin",
    "/console/v2/%ZZ",
    "/console/anthropic/v1/vaults/%2e%2e/agents",
    "/console/openai/v1/vaults/foo%2fbar",
  ];
  const rawPathRequest = (rawUrl: string, init?: RequestInit) => {
    const req = new Request("https://run.camelai.com/", init);
    Object.defineProperty(req, "url", { value: rawUrl, configurable: true });
    return req;
  };

  for (const path of traversalPaths) {
    const res = await worker.fetch(
      rawPathRequest(`https://run.camelai.com${path}`, {
        headers: { Cookie: `cr_console=${sessionToken}` },
      }),
      env,
    );
    assert.equal(res.status, 400, `expected 400 for ${path}`);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "invalid_path");
  }
  assert.deepEqual(v2Forwarded, [], "no traversal request may reach env.V2");

  // Asset traversal blocked too
  const assetTraversal = await worker.fetch(
    rawPathRequest("https://run.camelai.com/console/assets/%2e%2e/admin.html"),
    env,
  );
  assert.equal(assetTraversal.status, 400);
  assert.deepEqual(assetForwarded, [], "no asset traversal request may reach env.ASSETS");

  // Valid agent key with dot inside segment still proxies cleanly
  const validRes = await worker.fetch(
    new Request("https://run.camelai.com/console/v2/agents/agent.v1", {
      headers: { Cookie: `cr_console=${sessionToken}` },
    }),
    env,
  );
  assert.equal(validRes.status, 200);
  assert.deepEqual(v2Forwarded, ["/v2/agents/agent.v1"]);
});

test("malformed cr_oauth_next cookie (%ZZ) on GitHub and Google callbacks does not throw HTTP 500", async () => {
  const ASSETS = createAssetsStub({ "/index.html": { body: "<html></html>", type: "text/html" } });
  const env = {
    ASSETS,
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ADMIN_SECRET,
    GITHUB_CLIENT_ID: "gh_id",
    GITHUB_CLIENT_SECRET: "gh_sec",
    GOOGLE_CLIENT_ID: "goog_id",
    GOOGLE_CLIENT_SECRET: "goog_sec",
    ...CAMELAI_INGRESS, V2: { fetch: async () => Response.json({ ok: true }) },
  };

  // GitHub callback with malformed cr_oauth_next=%ZZ -> graceful 302 error redirect (not 500)
  const ghRes = await worker.fetch(
    new Request("https://run.camelai.com/console/auth/callback?code=c&state=bad", {
      headers: { Cookie: "cr_oauth_state=expected; cr_oauth_next=%ZZ" },
    }),
    env,
  );
  assert.equal(ghRes.status, 302);
  assert.match(ghRes.headers.get("location") ?? "", /^\/console\/sign-in\?error=/);

  // Google callback with malformed cr_oauth_next=%ZZ -> graceful 302 error redirect (not 500)
  const googleRes = await worker.fetch(
    new Request("https://run.camelai.com/console/auth/google/callback?code=c&state=bad", {
      headers: { Cookie: "cr_google_oauth=expected.nonce.verifier; cr_oauth_next=%ZZ" },
    }),
    env,
  );
  assert.equal(googleRes.status, 302);
  assert.match(googleRes.headers.get("location") ?? "", /^\/console\/sign-in\?error=/);
});

test("a stale provider callback leaves the newer sign-in's cookies alone and lets a signed-in browser continue", async () => {
  const ASSETS = createAssetsStub({ "/index.html": { body: "<html></html>", type: "text/html" } });
  const env = {
    ASSETS,
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ADMIN_SECRET,
    GITHUB_CLIENT_ID: "gh_id",
    GITHUB_CLIENT_SECRET: "gh_sec",
    GOOGLE_CLIENT_ID: "goog_id",
    GOOGLE_CLIENT_SECRET: "goog_sec",
    ...CAMELAI_INGRESS, V2: { fetch: async () => Response.json({ ok: true }) },
  };
  const next = "/oauth/authorize?client_id=mcp_x&state=s";
  const nextCookie = `cr_oauth_next=${encodeURIComponent(next)}`;

  for (const [path, stateCookie] of [
    ["/console/auth/callback", "cr_oauth_state=newer"],
    ["/console/auth/google/callback", "cr_google_oauth=newer.nonce.verifier"],
  ] as const) {
    // An older attempt finishing after a newer one started (a second tab, a re-run `codex mcp login`).
    const stale = await worker.fetch(
      new Request(`https://run.camelai.com${path}?code=c&state=older`, { headers: { Cookie: `${stateCookie}; ${nextCookie}` } }),
      env,
    );
    assert.equal(stale.status, 302);
    const location = new URL(stale.headers.get("location")!, "https://run.camelai.com");
    assert.equal(location.pathname, "/console/sign-in");
    assert.equal(location.searchParams.get("next"), next);
    assert.deepEqual(getSetCookies(stale), [], "the newer flow's state, next and signup cookies stay");

    // The back button after a finished sign-in: no flow cookies left, but the browser is signed in.
    const session = await sealConsoleSession({ tenantId: "tnt_1", apiKey: "cr_live_tnt_1.a_b", exp: Date.now() + 60_000 }, SESSION_SECRET);
    const signedIn = await worker.fetch(
      new Request(`https://run.camelai.com${path}?code=c&state=older`, { headers: { Cookie: `cr_console=${session}` } }),
      env,
    );
    assert.equal(signedIn.status, 302);
    assert.equal(signedIn.headers.get("location"), "/console/");
    const signedInWithNext = await worker.fetch(
      new Request(`https://run.camelai.com${path}?code=c&state=older`, { headers: { Cookie: `cr_console=${session}; ${stateCookie}; ${nextCookie}` } }),
      env,
    );
    assert.equal(signedInWithNext.headers.get("location"), next);
  }
});

test("account email at the console ingress", async t => {
  const origin = "https://run.camelai.com";
  const authContext = { ip: "192.0.2.3", hostname: "run.camelai.com" };
  const person = { tenantId: "tnt_fixture", accountId: "usr_fixture", email: "person@example.com", apiKey: "cr_live_fixture.key", provider: "password" as const };
  const cookie = async (provider: "password" | "google" | "github") => "cr_console=" + await sealConsoleSession(
    { ...person, provider, exp: Date.now() + 60_000 }, SESSION_SECRET);
  const signedIn = await cookie("password");
  const forged = { tenantId: "other", apiKey: "other", accountId: "other", signupAccountId: "other", provider: "google", authContext: {} };
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  let answer: unknown;
  let status = 200;
  const env = {
    ...CAMELAI_INGRESS, ADMIN_SECRET, CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ASSETS: createAssetsStub({ "/index.html": { body: "console shell", type: "text/html" } }),
    V2: { async fetch(req: Request) {
      assert.equal(req.method, "POST");
      assert.ok(req.headers.get("x-admin-key") === ADMIN_SECRET);
      calls.push({ path: new URL(req.url).pathname, body: await req.json() });
      return Response.json(answer, { status });
    } },
  };
  const auth = async (path: string, body?: Record<string, unknown>, session = "", source = origin, backend = env) => {
    const res = await worker.fetch(new Request(origin + "/console/auth/" + path, {
      method: body ? "POST" : "GET",
      headers: { "X-Agent-Runtime-Console": "1", "Content-Type": "application/json", Origin: source, Cookie: session, "CF-Connecting-IP": authContext.ip },
      ...(body && { body: JSON.stringify(body) }),
    }), backend);
    assert.equal(res.headers.get("cache-control"), "no-store");
    return res;
  };

  await t.test("methods advertises recovery and OAuth status is local", async () => {
    answer = { signupMode: "open", passwordReset: true };
    assert.equal((await (await auth("methods")).json() as { passwordReset: boolean }).passwordReset, true);
    const before = calls.length;
    assert.equal((await auth("email")).status, 401);
    for (const provider of ["google", "github"] as const) {
      const res = await auth("email", undefined, await cookie(provider));
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { email: person.email, method: provider, verified: true, canSend: false, sentAt: null });
    }
    assert.equal(calls.length, before);
  });

  const token = "fixture";
  const target = { email: "recovery@example.com", turnstileToken: "widget" };
  const emailStatus = { email: person.email, method: "password", verified: false, canSend: true, sentAt: null };
  const routes = [
    { path: "email", admin: "status", session: signedIn, body: undefined, payload: person, reply: emailStatus, status: 200 },
    { path: "email/verify/resend", admin: "resend", session: signedIn, body: { ...target, ...forged, teamInvite: token }, payload: person, reply: { sent: true, email: person.email }, status: 202 },
    { path: "email/verify/resend", admin: "resend", body: { ...target, ...forged }, payload: target, reply: { sent: true }, status: 202 },
    { path: "email/verify/resend", admin: "resend", body: { teamInvite: token, ...forged }, payload: { teamInvite: token }, reply: { sent: true }, status: 202 },
    { path: "email/verify", admin: "verify", session: signedIn, body: { token, ...forged }, payload: { token, ...person }, reply: { status: "verified", signedIn: true, sameAccount: true }, status: 200 },
    { path: "email/verify", admin: "verify", body: { token, ...forged }, payload: { token }, reply: { status: "already_verified", signedIn: false, sameAccount: false }, status: 200 },
    { path: "email/verify", admin: "verify", body: { token }, payload: { token }, reply: { status: "replaced", signedIn: false, sameAccount: false, invite: { teamName: "Invited team", inviterName: null } }, status: 200 },
    { path: "password/forgot", admin: "forgot", body: { ...target, next: "/console/settings" }, payload: { ...target, next: "/console/settings" }, reply: { ok: true }, status: 202 },
    { path: "password/forgot", admin: "forgot", body: { ...target, ...forged, next: "https://outside.test" }, payload: target, reply: { ok: true }, status: 202 },
    { path: "password/reset/check", admin: "reset-check", body: { token, ...forged }, payload: { token }, reply: { status: "valid", email: person.email, expiresAt: 123 }, status: 200 },
  ];
  await t.test("forwards only route inputs, trusted session fields and ingress context", async () => {
    for (const r of routes) {
      answer = r.reply;
      status = r.status;
      const res = await auth(r.path, r.body, r.session);
      assert.equal(res.status, status);
      assert.deepEqual(await res.json(), answer);
      const call = calls.at(-1)!;
      assert.equal(call.path, "/v2/admin/console/account-email/" + r.admin);
      // Compare as a boolean so an assertion failure never prints a cookie credential.
      assert.ok(isDeepStrictEqual(call.body, { ...r.payload, authContext }), r.path);
    }
  });

  await t.test("an accepted invite returns the team and seals the member credential", async () => {
    const teamId = "tnt_invited";
    const teamName = "Invited team";
    const member = { tenantId: teamId, accountId: person.accountId, apiKey: "cr_live_member.fixture", email: person.email, login: "member", name: "Member" };
    const verified = { status: "verified", email: person.email, signedIn: false, sameAccount: false };
    const invite = { teamName, inviterName: "Inviter" };
    status = 201;
    answer = { next: "/console/invite/fixture", pendingVerification: true, signupAccountId: person.accountId };
    const signup = await auth("signup", { teamInvite: "fixture" });
    assert.equal(signup.status, 201);
    assert.deepEqual(await signup.json(), { next: "/console/invite/fixture", pendingVerification: true });
    const cookies = getSetCookies(signup);
    const binding = signupBinding(cookies, person.accountId);
    assert.ok(cookies.every(c => !c.startsWith("cr_console=") || c.startsWith("cr_console=;")));
    status = 200;
    answer = { status: "sign_in_required", signedIn: false, sameAccount: false, email: person.email, invite };
    const needsPassword = await auth("email/verify", { token, signupAccountId: person.accountId }, "cr_signup=tampered");
    assert.ok(isDeepStrictEqual(await needsPassword.json(), answer));
    assert.equal(calls.at(-1)!.body.signupAccountId, undefined);
    // Both cookie formats use the same encryption key. The type and the sealed expiry are part of the proof.
    for (const claims of [{ type: "signup", exp: Date.now() - 1 }, { type: "oauth_signup", exp: Date.now() + 10000 }]) {
      const wrongCookie = await sealConsoleSession({ ...person, ...claims }, SESSION_SECRET);
      await auth("email/verify", { token }, "cr_signup=" + wrongCookie);
      assert.equal(calls.at(-1)!.body.signupAccountId, undefined);
    }
    const password = crypto.randomUUID();
    answer = { ...verified, joined: { teamId, teamName, session: member } };
    const res = await auth("email/verify", { token, password, signupAccountId: "different" }, binding);
    assert.equal(res.status, 200);
    assert.ok(isDeepStrictEqual(calls.at(-1)!.body, { token, password, signupAccountId: person.accountId, authContext }));
    assert.ok(getSetCookies(res).some(c => c.startsWith("cr_signup=;") && c.includes("Max-Age=0") && c.includes("Path=/console/auth")));
    assert.ok(isDeepStrictEqual(await res.json(), { ...verified, signedIn: true, joined: { teamId, teamName }, next: "/console/?joined=" + teamId }));
    const sealed = cookiePair(getSetCookies(res), "cr_console").slice("cr_console=".length);
    const session = await openConsoleSession(sealed, SESSION_SECRET);
    assert.ok(session?.apiKey === member.apiKey && session.tenantId === teamId && session.accountId === member.accountId);
    assert.ok(session.email === member.email && session.login === member.login && session.name === member.name);
    for (const inviteError of ["expired", "team_full", "team_membership_limit", "unavailable"]) {
      answer = { ...verified, invite, inviteError };
      const refused = await auth("email/verify", { token });
      assert.equal(refused.headers.get("set-cookie"), null);
      assert.ok(isDeepStrictEqual(await refused.json(), answer));
    }
  });

  await t.test("only a password sign-in refused for an unverified invite sets the signup binding", async () => {
    for (const code of ["team_invite_email_unverified", "team_invite_wrong_account"]) {
      status = 403;
      const next = "/console/invite/fixture?error=" + code;
      const error = { code, message: "Invite refused" };
      answer = { error, next, signupAccountId: person.accountId };
      const login = await auth("password", { email: person.email, password: "fixture-password" });
      assert.equal(login.status, 403);
      assert.deepEqual(await login.json(), { error, next });
      const cookies = getSetCookies(login);
      if (code === "team_invite_wrong_account") {
        assert.ok(cookies.every(c => !c.startsWith("cr_signup=")));
        continue;
      }
      const binding = signupBinding(cookies, person.accountId);
      status = 200;
      answer = { status: "verified", signedIn: false, sameAccount: false };
      const res = await auth("email/verify", { token }, binding);
      assert.equal(res.status, 200);
      assert.equal(calls.at(-1)!.body.signupAccountId, person.accountId);
    }
  });

  await t.test("all mutations require the console header, same origin and a configured backend", async () => {
    const before = calls.length;
    for (const path of new Set([...routes.filter(r => r.body).map(r => r.path), "password/reset", "password/change"])) {
      assert.equal((await auth(path, {}, "", "https://outside.test")).status, 403);
      const noHeader = await worker.fetch(new Request(origin + "/console/auth/" + path, { method: "POST", headers: { Origin: origin } }), env);
      assert.equal(noHeader.status, 403);
      assert.equal((await auth(path, {}, signedIn, origin, { ...env, ADMIN_SECRET: "" })).status, 503);
    }
    assert.equal(calls.length, before);
  });

  await t.test("propagates Worker errors and retry times", async () => {
    for (const [path, code, http] of [
      ["email", "account_not_found", 404], ["email/verify", "account_email_unavailable", 503],
      ["email/verify", "unauthorized", 401], ["email/verify", "auth_rate_limited", 429],
      ["email/verify/resend", "email_already_verified", 409], ["email/verify/resend", "auth_rate_limited", 429],
      ["password/forgot", "turnstile_failed", 403], ["password/forgot", "invalid_email", 400],
      ["password/reset/check", "account_email_unavailable", 503], ["password/reset", "invalid_password", 400],
      ["password/reset", "reset_link_invalid", 404], ["password/reset", "reset_link_used", 410],
      ["password/change", "wrong_password", 403], ["password/change", "password_changed_elsewhere", 409],
      ["password/change", "auth_rate_limited", 429],
    ] as const) {
      status = http;
      answer = { error: { code, message: code, ...(http === 429 && { retryAfterSeconds: 41 }) } };
      const res = await auth(path, path === "email" ? undefined : {}, signedIn);
      assert.equal(res.status, http);
      assert.deepEqual(await res.json(), answer);
      assert.equal(res.headers.get("set-cookie"), null);
    }
  });

  await t.test("a session RPC rollout keeps the retry hint through ingress", async () => {
    status = 503;
    answer = { error: { code: "updating", legacyCode: "do_update_pending", retryAfterSeconds: 9 } };
    const res = await auth("email", undefined, signedIn);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("Retry-After"), "9");
    assert.deepEqual(await res.json(), { error: {
      code: "updating", legacyCode: "do_update_pending", retryAfterSeconds: 9, retryable: true,
      message: "camelRun is updating. Retry in a few seconds.",
    } });
  });

  await t.test("changing a password refreshes the signed-in browser in its current team", async () => {
    const path = "password/change";
    const before = calls.length;
    assert.equal((await auth(path, undefined, signedIn)).status, 405);
    const missing = await auth(path, {});
    assert.equal(missing.status, 401);
    assert.deepEqual(await missing.json(), { error: { code: "unauthorized", message: "missing_session" } });
    assert.equal(calls.length, before);

    const passwords = { password: crypto.randomUUID(), currentPassword: crypto.randomUUID() };
    const sessionsNotBefore = Date.now() + 2_000;
    const apiKey = "cr_live_" + crypto.randomUUID();
    status = 200;
    for (const accountId of [undefined, person.accountId]) {
      const claims = { ...person, accountId, provider: "github" as const, providerId: "123", identityVerified: true,
        name: "Avery", login: "avery", verifiedEmails: [person.email], iat: accountId ? Date.now() - 60_000 : undefined, exp: Date.now() + 60_000 };
      const incoming = "cr_console=" + await sealConsoleSession(claims, SESSION_SECRET);
      answer = { tenantId: person.tenantId, accountId, apiKey, sessionsNotBefore };
      const res = await auth(path, { ...forged, issuedAt: sessionsNotBefore, email: "other@example.com", ...passwords }, incoming);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
      const call = calls.at(-1)!;
      assert.equal(call.path, "/v2/admin/console/account-email/password-change");
      assert.ok(isDeepStrictEqual(call.body, { tenantId: person.tenantId, apiKey: person.apiKey, email: person.email,
        ...(accountId && { accountId }), provider: claims.provider, authContext, issuedAt: claims.iat ?? 0, ...passwords }));
      const value = cookiePair(getSetCookies(res), "cr_console").slice("cr_console=".length);
      const updated = await openConsoleSession(value, SESSION_SECRET);
      assert.ok(updated?.iat && updated.iat >= sessionsNotBefore);
      assert.ok(isDeepStrictEqual({ ...updated, accountId: updated.accountId }, { ...claims, apiKey, iat: updated.iat }));
    }
    for (const invalid of [null, {}, { tenantId: person.tenantId }, { apiKey }, { accountId: "another-account", apiKey, tenantId: person.tenantId },
      { apiKey, tenantId: "another-team" }]) {
      answer = invalid && { ...invalid, sessionsNotBefore };
      const res = await auth(path, passwords, signedIn);
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { error: { code: "account_email_unavailable", message: "invalid_session" } });
      assert.equal(res.headers.get("set-cookie"), null);
    }
  });

  await t.test("reset issues the password session and resolves the return destination", async () => {
    status = 200;
    const password = crypto.randomUUID();
    const consent = "/oauth/authorize?client_id=test";
    const pending = (await pendingAuthorizeCookie(consent, env, new URL(origin)))!.split(";")[0];
    for (const [next, session, expectedNext, joinedTeamId] of [
      ["/console/settings", "", "/console/settings"], ["https://outside.test", "", "/console/"],
      ["/console/settings", pending, consent], ["/console/settings", "", "/console/?joined=" + person.tenantId, person.tenantId],
      ["/console/settings", pending, consent, person.tenantId],
    ] as const) {
      answer = { ...person, login: person.email, name: "Person", joinedTeamId };
      const res = await auth("password/reset", { token, password, next, ...forged }, session);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, tenant: person.tenantId, next: expectedNext });
      const call = calls.at(-1)!;
      assert.equal(call.path, "/v2/admin/console/account-email/reset");
      assert.ok(isDeepStrictEqual(call.body, { token, password, authContext }));
      const cookies = getSetCookies(res);
      const value = cookiePair(cookies, "cr_console").slice("cr_console=".length);
      const opened = await openConsoleSession(value, SESSION_SECRET);
      assert.ok(opened?.apiKey === person.apiKey && opened.provider === "password" && opened.tenantId === person.tenantId && opened.accountId === person.accountId);
      assert.ok(cookies.some(c => c.startsWith("cr_console=") && c.includes("HttpOnly") && c.includes("SameSite=Lax") && c.includes("Secure")));
      assert.ok(cookies.some(c => c.startsWith("cr_oauth_pending=") && c.includes("Max-Age=0")));
      assert.ok(cookies.some(c => c.startsWith("cr_signup=;") && c.includes("Max-Age=0")));
    }
    const invite = { teamName: "Invited team", inviterName: "Inviter" };
    answer = { signedIn: false, inviteError: "unavailable", email: person.email, invite };
    const noSession = await auth("password/reset", { token, password });
    assert.equal(noSession.status, 200);
    assert.deepEqual(await noSession.json(), { ok: true, signedIn: false, inviteError: "unavailable", invite });
    assert.equal(noSession.headers.get("set-cookie"), null);
  });

  await t.test("verification and reset links serve the private shell signed in or out", async () => {
    const before = calls.length;
    for (const page of ["verify-email", "reset-password"]) for (const session of ["", signedIn]) {
      const res = await worker.fetch(new Request(origin + "/console/" + page + "/fixture", { headers: { Cookie: session } }), env);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "console shell");
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    }
    assert.equal(calls.length, before);
  });
});
