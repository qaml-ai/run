import assert from "node:assert/strict";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../ingress/index.ts";
import { pendingAuthorizeCookie } from "../ingress/console.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";

/**
 * Incident 2026-12-06: a Codex user reached /oauth/authorize, was sent to sign in, left that page (losing `next`),
 * then signed in three times with Google and each time landed on the dashboard instead of consent. The ingress now
 * remembers the authorize request that sent the browser to sign in, and any later sign-in resumes consent.
 */

const SESSION_SECRET = "test-console-session-secret-0123456789abcdef";
const ADMIN_SECRET = "test-admin-secret-0123456789abcdef";
const ISSUER = "https://google-oidc.test";
const GOOGLE_CLIENT = "google-client-123.apps.googleusercontent.com";
const AUTHORIZE =
  "/oauth/authorize?response_type=code&client_id=mcp_codex&redirect_uri=http%3A%2F%2F127.0.0.1%3A52424%2Fcallback" +
  "&code_challenge=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG&code_challenge_method=S256&state=st_1" +
  "&resource=https%3A%2F%2Frun.camelai.com%2Fmcp&scope=agents";

function setCookies(res: Response): string[] {
  return (res.headers as Headers & { getSetCookie(): string[] }).getSetCookie();
}

function cookieNamed(res: Response, name: string): string | undefined {
  return setCookies(res).find(c => c.startsWith(`${name}=`));
}

function pair(cookie: string | undefined): string {
  assert.ok(cookie);
  return cookie.split(";")[0]!;
}

async function makeEnv(t: { mock: { method: typeof import("node:test").mock.method } }, v2Authorize: (req: Request) => Response) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const google = { nonce: "" };
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return Response.json({ authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks` });
    }
    if (url === `${ISSUER}/jwks`) return Response.json({ keys: [jwk] });
    if (url === `${ISSUER}/token`) {
      const idToken = await new SignJWT({ sub: "g-1", email: "user@example.com", email_verified: true, nonce: google.nonce, azp: GOOGLE_CLIENT })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(ISSUER).setAudience(GOOGLE_CLIENT).setIssuedAt().setExpirationTime("5m")
        .sign(privateKey);
      return Response.json({ id_token: idToken });
    }
    throw new Error(`Unexpected external fetch: ${url}`);
  });
  const env = {
    ASSETS: { fetch: async () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } }) },
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ADMIN_SECRET,
    GOOGLE_CLIENT_ID: GOOGLE_CLIENT,
    GOOGLE_CLIENT_SECRET: "google_secret",
    GOOGLE_ISSUER: ISSUER,
    LEGACY_ECS_FALLBACK: "0",
    ...CAMELAI_INGRESS,
    V2: {
      async fetch(request: Request): Promise<Response> {
        const u = new URL(request.url);
        if (u.pathname === "/oauth/authorize") return v2Authorize(request);
        if (u.pathname === "/v2/admin/console/oauth-login") {
          return Response.json({ tenantId: "tnt_aaaa000011112222", apiKey: "cr_live_tnt_aaaa000011112222.secret", email: "user@example.com", name: "U", created: false });
        }
        if (u.pathname === "/v2/admin/console/password-login") {
          return Response.json({ tenantId: "tnt_aaaa000011112222", apiKey: "cr_live_tnt_aaaa000011112222.secret", email: "user@example.com", login: "user@example.com", name: "U" });
        }
        return Response.json({ ok: true });
      },
    },
  };
  return { env, google };
}

/** The V2 authorize handler for a browser with no console session: send it to sign in, carrying `next`. */
const toSignIn = (req: Request) => {
  const u = new URL(req.url);
  const next = `/oauth/authorize?${u.searchParams}`;
  return new Response(null, { status: 302, headers: { Location: `/console/sign-in?next=${encodeURIComponent(next)}` } });
};

/** A Google sign-in started without `next` (a fresh tab, or the dashboard's own button), carrying `extraCookie`. */
async function googleSignIn(env: Awaited<ReturnType<typeof makeEnv>>["env"], google: { nonce: string }, extraCookie: string) {
  const start = await worker.fetch(new Request("https://run.camelai.com/console/auth/google"), env);
  assert.equal(start.status, 302);
  const auth = new URL(start.headers.get("location")!);
  google.nonce = auth.searchParams.get("nonce")!;
  const cookies = [pair(cookieNamed(start, "cr_google_oauth")), pair(cookieNamed(start, "cr_oauth_signup")), extraCookie].filter(Boolean).join("; ");
  return worker.fetch(
    new Request(`https://run.camelai.com/console/auth/google/callback?code=c&state=${encodeURIComponent(auth.searchParams.get("state")!)}`, {
      headers: { Cookie: cookies },
    }),
    env,
  );
}

test("a sign-in that lost `next` still resumes MCP consent, once, and only within 30 minutes", async t => {
  const { env, google } = await makeEnv(t, toSignIn);

  // 1. Codex opens /oauth/authorize; the ingress sends the browser to sign in and remembers the request.
  const authorize = await worker.fetch(new Request(`https://run.camelai.com${AUTHORIZE}`), env);
  assert.equal(authorize.status, 302);
  assert.match(authorize.headers.get("location")!, /^\/console\/sign-in\?next=/);
  const pending = cookieNamed(authorize, "cr_oauth_pending");
  assert.ok(pending, "authorize must set the pending cookie");
  assert.match(pending, /; Path=\/console\/auth; HttpOnly; SameSite=Lax; Max-Age=1800; Secure$/);
  assert.doesNotMatch(pending, /client_id|mcp_codex|code_challenge/, "sealed, not readable");

  // 2. The user leaves the sign-in page and signs in with Google from scratch (no `next`): consent, not the dashboard.
  const resumed = await googleSignIn(env, google, pair(pending));
  assert.equal(resumed.status, 302);
  assert.equal(resumed.headers.get("location"), AUTHORIZE);
  assert.match(cookieNamed(resumed, "cr_oauth_pending") ?? "", /Max-Age=0/, "consumed on use");
  assert.ok(cookieNamed(resumed, "cr_console"), "signed in");

  // 3. Without the pending cookie, sign-in goes to the dashboard as before.
  const plain = await googleSignIn(env, google, "");
  assert.equal(plain.headers.get("location"), "/console/");

  // 4. A tampered cookie is ignored.
  const value = pair(pending);
  const mid = value.length - 20;
  const tampered = value.slice(0, mid) + (value[mid] === "A" ? "B" : "A") + value.slice(mid + 1);
  const forged = await googleSignIn(env, google, tampered);
  assert.equal(forged.headers.get("location"), "/console/");

  // 5. After 30 minutes the pending request has expired.
  const realNow = Date.now();
  t.mock.method(Date, "now", () => realNow + 30 * 60_000 + 1_000);
  const expired = await googleSignIn(env, google, pair(pending));
  assert.equal(expired.headers.get("location"), "/console/");
});

test("an explicit `next` still wins over a pending authorize", async t => {
  const { env, google } = await makeEnv(t, toSignIn);
  const authorize = await worker.fetch(new Request(`https://run.camelai.com${AUTHORIZE}`), env);
  const pending = pair(cookieNamed(authorize, "cr_oauth_pending"));
  const start = await worker.fetch(new Request(`https://run.camelai.com/console/auth/google?next=${encodeURIComponent("/console/agents")}`), env);
  const auth = new URL(start.headers.get("location")!);
  google.nonce = auth.searchParams.get("nonce")!;
  const cb = await worker.fetch(
    new Request(`https://run.camelai.com/console/auth/google/callback?code=c&state=${encodeURIComponent(auth.searchParams.get("state")!)}`, {
      headers: { Cookie: [pair(cookieNamed(start, "cr_google_oauth")), pair(cookieNamed(start, "cr_oauth_next")), pending].join("; ") },
    }),
    env,
  );
  assert.equal(cb.headers.get("location"), "/console/agents");
});

test("email sign-in returns the pending consent as `next`; sign-out and a shown consent clear it", async t => {
  let consent = false;
  const { env } = await makeEnv(t, req => (consent ? new Response("<html>consent</html>", { status: 200, headers: { "Content-Type": "text/html" } }) : toSignIn(req)));
  const authorize = await worker.fetch(new Request(`https://run.camelai.com${AUTHORIZE}`), env);
  const pending = pair(cookieNamed(authorize, "cr_oauth_pending"));
  const consoleHeaders = { "Content-Type": "application/json", Origin: "https://run.camelai.com", "X-Agent-Runtime-Console": "1", Cookie: pending };

  const login = await worker.fetch(
    new Request("https://run.camelai.com/console/auth/password", {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ email: "user@example.com", password: "pw-123456" }),
    }),
    env,
  );
  assert.equal(login.status, 200);
  assert.equal(((await login.json()) as { next?: string }).next, AUTHORIZE);
  assert.ok(cookieNamed(login, "cr_console"));
  assert.match(cookieNamed(login, "cr_oauth_pending") ?? "", /Max-Age=0/);

  const logout = await worker.fetch(
    new Request("https://run.camelai.com/console/auth/logout", { method: "POST", headers: consoleHeaders, body: "{}" }),
    env,
  );
  assert.equal(logout.status, 200);
  assert.match(cookieNamed(logout, "cr_oauth_pending") ?? "", /Path=\/console\/auth;.*Max-Age=0/);

  consent = true;
  const shown = await worker.fetch(new Request(`https://run.camelai.com${AUTHORIZE}`, { headers: { Cookie: pending } }), env);
  assert.equal(shown.status, 200);
  assert.match(cookieNamed(shown, "cr_oauth_pending") ?? "", /Max-Age=0/);
});

test("only a same-origin /oauth/authorize request can be remembered", async () => {
  const url = new URL("https://run.camelai.com/oauth/authorize");
  const env = { CONSOLE_SESSION_SECRET: SESSION_SECRET };
  assert.ok(await pendingAuthorizeCookie(AUTHORIZE, env, url));
  for (const next of [null, "/console/agents", "https://evil.example/oauth/authorize?x=1", "//evil.example/oauth/authorize?x=1", "/oauth/authorize?a=1 b"]) {
    assert.equal(await pendingAuthorizeCookie(next, env, url), null, String(next));
  }
  assert.equal(await pendingAuthorizeCookie(`/oauth/authorize?state=${"s".repeat(4000)}`, env, url), null, "too long for a cookie");
  assert.equal(await pendingAuthorizeCookie(AUTHORIZE, {}, url), null, "no secret, nothing remembered");
});

test("a stale provider callback keeps the pending consent and the newer sign-in, and resumes the consent", async t => {
  const { env, google } = await makeEnv(t, toSignIn);
  const authorize = await worker.fetch(new Request(`https://run.camelai.com${AUTHORIZE}`), env);
  const pending = pair(cookieNamed(authorize, "cr_oauth_pending"));

  // A newer Google sign-in is in flight; an older attempt's callback (back button, second tab) arrives first.
  const start = await worker.fetch(new Request("https://run.camelai.com/console/auth/google"), env);
  const auth = new URL(start.headers.get("location")!);
  google.nonce = auth.searchParams.get("nonce")!;
  const flow = [pair(cookieNamed(start, "cr_google_oauth")), pair(cookieNamed(start, "cr_oauth_signup")), pending].join("; ");
  const stale = await worker.fetch(
    new Request("https://run.camelai.com/console/auth/google/callback?code=old&state=older", { headers: { Cookie: flow } }),
    env,
  );
  assert.equal(stale.status, 302);
  const location = new URL(stale.headers.get("location")!, "https://run.camelai.com");
  assert.equal(location.pathname, "/console/sign-in");
  assert.equal(location.searchParams.get("next"), AUTHORIZE, "the error keeps the consent it was on the way to");
  assert.deepEqual(setCookies(stale), [], "provider state, signup and pending cookies all stay");

  // The newer sign-in then finishes and resumes consent.
  const fresh = await worker.fetch(
    new Request(`https://run.camelai.com/console/auth/google/callback?code=c&state=${encodeURIComponent(auth.searchParams.get("state")!)}`, {
      headers: { Cookie: flow },
    }),
    env,
  );
  assert.equal(fresh.headers.get("location"), AUTHORIZE);

  // A browser that is already signed in goes straight back to the consent.
  const session = pair(cookieNamed(fresh, "cr_console"));
  const signedIn = await worker.fetch(
    new Request("https://run.camelai.com/console/auth/google/callback?code=old&state=older", { headers: { Cookie: `${session}; ${pending}` } }),
    env,
  );
  assert.equal(signedIn.headers.get("location"), AUTHORIZE);
  assert.deepEqual(setCookies(signedIn), []);
});
