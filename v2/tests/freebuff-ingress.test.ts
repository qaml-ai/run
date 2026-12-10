/**
 * Freebuff on the ingress (ingress/console.ts, shared/freebuff.ts): the tag on the console page per country, the CSP
 * and caching that go with it, and the click id a sign-up hands the API Worker. No network: GitHub and the API Worker
 * are stubs.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import worker from "../ingress/index.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";

const SESSION_SECRET = "test-console-session-secret-0123456789abcdef";
const ADMIN_SECRET = "test-admin-secret-0123456789abcdef";
const TAG_ID = "fbt_NmZ9ovRTQ2GKCERpFjZVLw";
const TAG = `<script async src="https://freebuff.com/freebuff-tag.v2.js?t=${TAG_ID}"></script>`;
const CLICK = "bfc_1.eyJjIjoiY2FtcGFpZ24ifQ.c2lnbmF0dXJl";
const ORIGIN = "https://run.camelai.com";
const AGENTS_ORIGIN = "https://agents.camelai.dev";
const PAGE = "<!doctype html><html><head><title>camelRun</title></head><body><div id=root></div></body></html>";

function env(extra: Record<string, unknown> = {}, calls: Array<{ path: string; body: Record<string, unknown> }> = [], assetVary?: string) {
  return {
    ...CAMELAI_INGRESS,
    ASSETS: {
      async fetch(request: Request) {
        return new URL(request.url).pathname === "/index.html"
          ? new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8", ETag: "\"abc\"", ...(assetVary ? { Vary: assetVary } : {}) } })
          : new Response("Not Found", { status: 404 });
      },
    },
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ADMIN_SECRET,
    GITHUB_CLIENT_ID: "gh_client_id",
    GITHUB_CLIENT_SECRET: "gh_client_secret",
    V2: {
      async fetch(request: Request) {
        const body = request.method === "POST" ? await request.json() as Record<string, unknown> : {};
        calls.push({ path: new URL(request.url).pathname, body });
        const created = { tenantId: "tnt_0123456789abcdef", apiKey: "cr_live_tnt_0123456789abcdef.fixture", email: "a@example.com", login: "a", name: "A", created: true };
        return Response.json(created, { status: new URL(request.url).pathname.endsWith("password-signup") ? 201 : 200 });
      },
    },
    ...extra,
  };
}

const page = (path: string, country?: string) =>
  new Request(ORIGIN + path, { headers: country ? { "CF-IPCountry": country } : {} });

test("the console page carries the tag only on a hosted deployment, outside the EEA, UK and Switzerland", async () => {
  const hosted = env({ FREEBUFF_TAG_ID: TAG_ID });

  const us = await worker.fetch(page("/console/sign-in?bfcid=" + CLICK, "US"), hosted);
  const html = await us.text();
  assert.equal(us.status, 200);
  assert.equal(html.split(TAG).length - 1, 1, "the tag once");
  assert.ok(html.indexOf(TAG) < html.indexOf("</head>"), "in <head>");
  const csp = us.headers.get("content-security-policy") ?? "";
  assert.match(csp, /script-src 'self' https:\/\/challenges\.cloudflare\.com https:\/\/freebuff\.com;/);
  assert.match(csp, /connect-src 'self' https:\/\/challenges\.cloudflare\.com https:\/\/freebuff\.com;/);
  // Rendered per country: never kept by a shared cache, and no stale validator from the static asset.
  assert.equal(us.headers.get("cache-control"), "private, no-cache");
  assert.equal(us.headers.get("vary"), "CF-IPCountry, Sec-GPC, Cookie");
  assert.equal(us.headers.get("etag"), null);

  for (const country of ["DE", "FR", "GB", "CH", "NO", "RE", "AX", "GI", "JE", "XX", undefined]) {
    const res = await worker.fetch(page("/console/sign-in", country), hosted);
    const body = await res.text();
    assert.equal(body, PAGE, `no tag for ${country ?? "an unknown country"}`);
    assert.doesNotMatch(res.headers.get("content-security-policy") ?? "", /freebuff/);
    assert.equal(res.headers.get("cache-control"), "private, no-cache");
    assert.equal(res.headers.get("vary"), "CF-IPCountry, Sec-GPC, Cookie");
  }

  // Pages whose address carries a token never load a third-party script.
  for (const path of ["/console/invite/tok_fixture", "/console/verify-email/tok_fixture", "/console/reset-password/tok_fixture"]) {
    assert.equal(await (await worker.fetch(page(path, "US"), hosted)).text(), PAGE, path);
  }

  const head = await worker.fetch(new Request(ORIGIN + "/console/", { method: "HEAD", headers: { "CF-IPCountry": "US" } }), hosted);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), null);

  // Self-hosted (no FREEBUFF_TAG_ID), or an id that is not one: the page and its headers are as before.
  for (const selfHost of [env(), env({ FREEBUFF_TAG_ID: "fbt_\"><script>" })]) {
    const res = await worker.fetch(page("/console/", "US"), selfHost);
    assert.equal(await res.text(), PAGE);
    assert.equal(res.headers.get("cache-control"), "no-cache");
    assert.equal(res.headers.get("vary"), null);
    assert.doesNotMatch(res.headers.get("content-security-policy") ?? "", /freebuff/);
  }
});

function setCookies(res: Response): string[] {
  return (res.headers as Headers & { getSetCookie(): string[] }).getSetCookie();
}

async function githubSignup(e: ReturnType<typeof env>, start: Request, t: TestContext) {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "gho_fixture" });
    if (url.endsWith("/user")) return Response.json({ id: 4242, login: "octocat", name: "Octo" });
    if (url.endsWith("/user/emails")) return Response.json([{ email: "octo@example.com", primary: true, verified: true }]);
    throw new Error(`Unexpected external fetch: ${url}`);
  });
  const origin = new URL(start.url).origin;
  const started = await worker.fetch(start, e);
  assert.equal(started.status, 302);
  const state = new URL(started.headers.get("location")!).searchParams.get("state")!;
  const cookies = setCookies(started).filter((c) => /^cr_oauth_(state|source|signup)=/.test(c)).map((c) => c.split(";")[0]).join("; ");
  const done = await worker.fetch(new Request(`${origin}/console/auth/callback?code=fixture&state=${state}`, { headers: { Cookie: cookies } }), e);
  assert.equal(done.status, 302);
}

test("an OAuth sign-up carries the click id from the query or the bfcid cookie, never from a restricted country", async (t) => {
  const cases: Array<[string, Record<string, unknown>, RequestInit["headers"], string, string | undefined]> = [
    ["query", { FREEBUFF_TAG_ID: TAG_ID }, { "CF-IPCountry": "US" }, `?ref=ad&bfcid=${CLICK}`, CLICK],
    ["cookie", { FREEBUFF_TAG_ID: TAG_ID }, { "CF-IPCountry": "US", Cookie: `bfcid=${CLICK}` }, "", CLICK],
    ["query over cookie", { FREEBUFF_TAG_ID: TAG_ID }, { "CF-IPCountry": "CA", Cookie: "bfcid=bfc_1.older" }, `?bfcid=${CLICK}`, CLICK],
    ["Germany", { FREEBUFF_TAG_ID: TAG_ID }, { "CF-IPCountry": "DE" }, `?bfcid=${CLICK}`, undefined],
    ["United Kingdom", { FREEBUFF_TAG_ID: TAG_ID }, { "CF-IPCountry": "GB", Cookie: `bfcid=${CLICK}` }, "", undefined],
    ["unknown country", { FREEBUFF_TAG_ID: TAG_ID }, {}, `?bfcid=${CLICK}`, undefined],
    ["Global Privacy Control", { FREEBUFF_TAG_ID: TAG_ID }, { "CF-IPCountry": "US", "Sec-GPC": "1" }, `?bfcid=${CLICK}`, undefined],
    ["self-hosted", {}, { "CF-IPCountry": "US" }, `?bfcid=${CLICK}`, undefined],
    ["invalid id", { FREEBUFF_TAG_ID: TAG_ID }, { "CF-IPCountry": "US" }, `?bfcid=${"x".repeat(601)}`, undefined],
  ];
  for (const [name, extra, headers, query, expected] of cases) {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const e = env(extra, calls);
    await githubSignup(e, new Request(`${ORIGIN}/console/auth/github${query}`, { headers }), t);
    const login = calls.find((c) => c.path === "/v2/admin/console/oauth-login");
    assert.ok(login, name);
    assert.equal(login.body.freebuffClickId, expected, name);
    // Never mixed into the signup source the ops reports show.
    assert.equal((login.body.signupSource as Record<string, unknown> | undefined)?.bfcid, undefined, name);
    t.mock.restoreAll();
  }
});

test("a password sign-up carries the click id from its body or the bfcid cookie", async () => {
  const signup = async (extra: Record<string, unknown>, headers: Record<string, string>, body: Record<string, unknown>) => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const res = await worker.fetch(new Request(ORIGIN + "/console/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Agent-Runtime-Console": "1", ...headers },
      body: JSON.stringify({ email: "ada@example.com", password: "correct-horse", ...body }),
    }), env(extra, calls));
    assert.equal(res.status, 201);
    return calls.find((c) => c.path === "/v2/admin/console/password-signup")!.body.freebuffClickId;
  };
  assert.equal(await signup({ FREEBUFF_TAG_ID: TAG_ID }, { "CF-IPCountry": "US" }, { bfcid: CLICK }), CLICK);
  assert.equal(await signup({ FREEBUFF_TAG_ID: TAG_ID }, { "CF-IPCountry": "US", Cookie: `bfcid=${CLICK}` }, {}), CLICK);
  assert.equal(await signup({ FREEBUFF_TAG_ID: TAG_ID }, { "CF-IPCountry": "FR" }, { bfcid: CLICK }), undefined);
  assert.equal(await signup({}, { "CF-IPCountry": "US" }, { bfcid: CLICK }), undefined);
});

test("the tag never reaches the signed-in console, other console pages, or a browser with Global Privacy Control", async () => {
  const hosted = env({ FREEBUFF_TAG_ID: TAG_ID });
  const get = (path: string, headers: Record<string, string>) => worker.fetch(new Request(ORIGIN + path, { headers: { "CF-IPCountry": "US", ...headers } }), hosted);
  for (const path of ["/console/", "/console/sign-in", "/console/signup"]) {
    assert.match(await (await get(path, {})).text(), /freebuff-tag/, `${path} signed out`);
    // A session cookie (even a stale one): the page is the console's, untagged, with the stricter CSP.
    const signedIn = await get(path, { Cookie: "cr_console=v2.anything; bfcid=" + CLICK });
    assert.equal(await signedIn.text(), PAGE, `${path} signed in`);
    assert.doesNotMatch(signedIn.headers.get("content-security-policy") ?? "", /freebuff/);
    const gpc = await get(path, { "Sec-GPC": "1" });
    assert.equal(await gpc.text(), PAGE, `${path} with GPC`);
    assert.doesNotMatch(gpc.headers.get("content-security-policy") ?? "", /freebuff/);
    assert.equal(gpc.headers.get("vary"), "CF-IPCountry, Sec-GPC, Cookie");
  }
  for (const path of ["/console/agents/agt_1", "/console/billing", "/console/account", "/console/sign-in/extra"]) {
    const res = await get(path, {});
    assert.equal(await res.text(), PAGE, path);
    assert.doesNotMatch(res.headers.get("content-security-policy") ?? "", /freebuff/);
  }
  // Vary is added to, not replaced.
  const withVary = await worker.fetch(page("/console/", "US"), env({ FREEBUFF_TAG_ID: TAG_ID }, [], "Accept-Encoding"));
  assert.equal(withVary.headers.get("vary"), "Accept-Encoding, CF-IPCountry, Sec-GPC, Cookie");
});

test("hostile click ids: odd ASCII is carried verbatim and safely, anything else is dropped, the source cookie never overflows", async (t) => {
  const oauth = async (query: string, cookie?: string) => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const e = env({ FREEBUFF_TAG_ID: TAG_ID }, calls);
    const headers: Record<string, string> = { "CF-IPCountry": "US", ...(cookie ? { Cookie: cookie } : {}) };
    const started = await worker.fetch(new Request(`${ORIGIN}/console/auth/github${query}`, { headers }), e);
    const source = setCookies(started).find((c) => c.startsWith("cr_oauth_source="))!;
    assert.ok(source.length < 4096, `cr_oauth_source is ${source.length} bytes`);
    await githubSignup(e, new Request(`${ORIGIN}/console/auth/github${query}`, { headers }), t);
    t.mock.restoreAll();
    const body = calls.find((c) => c.path === "/v2/admin/console/oauth-login")!.body;
    return { click: body.freebuffClickId, source: body.signupSource as Record<string, unknown> | undefined };
  };
  for (const odd of [`bfc_1."quoted"`, "bfc_1.<script>alert(1)</script>", "bfc_1.%3Cscript%3E"]) {
    assert.equal((await oauth(`?bfcid=${encodeURIComponent(odd)}`)).click, odd, odd);
  }
  for (const bad of ["bfc_1.é", "bfc_1.😀", "bfc 1", "x".repeat(601)]) {
    assert.equal((await oauth(`?bfcid=${encodeURIComponent(bad)}`)).click, undefined, bad);
  }
  // A cookie value is cut at ';' by the cookie header itself: only what precedes it is read.
  assert.equal((await oauth("", "bfcid=bfc_1.a;b=c")).click, "bfc_1.a");
  assert.equal((await oauth("", `bfcid=bfc_1."<script>"`)).click, `bfc_1."<script>"`);
  // 600 characters is the limit; one that would push the source cookie past what a browser keeps is left out,
  // and ref still arrives.
  assert.equal((await oauth(`?ref=ad&bfcid=${"x".repeat(600)}`)).click, "x".repeat(600));
  const heavy = await oauth(`?ref=ad&bfcid=${encodeURIComponent('"'.repeat(600))}`);
  assert.equal(heavy.click, undefined);
  assert.deepEqual(heavy.source, { ref: "ad" });
  // The click id never reaches the page.
  const html = await (await worker.fetch(page(`/console/sign-in?bfcid=${encodeURIComponent("<script>x</script>")}`, "US"), env({ FREEBUFF_TAG_ID: TAG_ID }))).text();
  assert.doesNotMatch(html, /<script>x/);
});

test("agents.camelai.dev and other hosts get no Freebuff tag, no freebuff in CSP, and no bfcid capture", async (t) => {
  const hosted = env({ FREEBUFF_TAG_ID: TAG_ID });
  for (const path of ["/console/", "/console/sign-in", "/console/signup"]) {
    const res = await worker.fetch(new Request(`${AGENTS_ORIGIN}${path}?bfcid=${CLICK}`, { headers: { "CF-IPCountry": "US" } }), hosted);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), PAGE, `no tag on agents.camelai.dev ${path}`);
    assert.doesNotMatch(res.headers.get("content-security-policy") ?? "", /freebuff/);
    assert.equal(res.headers.get("cache-control"), "no-cache");
    assert.equal(res.headers.get("vary"), null);
  }

  // Other custom hosts (even with FREEBUFF_TAG_ID set) get no tag or freebuff CSP either.
  const otherHost = await worker.fetch(
    new Request("https://run.example.com/console/", { headers: { "CF-IPCountry": "US" } }),
    env({ PUBLIC_HOSTNAMES: "run.example.com", FREEBUFF_TAG_ID: TAG_ID }),
  );
  assert.equal(await otherHost.text(), PAGE);
  assert.doesNotMatch(otherHost.headers.get("content-security-policy") ?? "", /freebuff/);
  assert.equal(otherHost.headers.get("cache-control"), "no-cache");
  assert.equal(otherHost.headers.get("vary"), null);

  // OAuth sign-up on agents.camelai.dev drops bfcid on start and keeps ref.
  const oauthCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const oauthEnv = env({ FREEBUFF_TAG_ID: TAG_ID }, oauthCalls);
  const startReq = new Request(`${AGENTS_ORIGIN}/console/auth/github?ref=ad&bfcid=${CLICK}`, {
    headers: { "CF-IPCountry": "US", Cookie: `bfcid=${CLICK}` },
  });
  const started = await worker.fetch(startReq, oauthEnv);
  const sourceCookie = setCookies(started).find((c) => c.startsWith("cr_oauth_source="))!;
  assert.deepEqual(JSON.parse(decodeURIComponent(sourceCookie.split(";")[0]!.slice("cr_oauth_source=".length))), { ref: "ad" });

  await githubSignup(oauthEnv, new Request(`${AGENTS_ORIGIN}/console/auth/github?ref=ad&bfcid=${CLICK}`, {
    headers: { "CF-IPCountry": "US", Cookie: `bfcid=${CLICK}` },
  }), t);
  t.mock.restoreAll();
  const loginBody = oauthCalls.find((c) => c.path === "/v2/admin/console/oauth-login")!.body;
  assert.equal(loginBody.freebuffClickId, undefined);
  assert.deepEqual(loginBody.signupSource, { ref: "ad" });

  // Defense-in-depth on callback: even a crafted source cookie with bfcid is ignored on agents.camelai.dev.
  const forgedCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const forgedEnv = env({ FREEBUFF_TAG_ID: TAG_ID }, forgedCalls);
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "gho_fixture" });
    if (url.endsWith("/user")) return Response.json({ id: 4242, login: "octocat", name: "Octo" });
    if (url.endsWith("/user/emails")) return Response.json([{ email: "octo@example.com", primary: true, verified: true }]);
    throw new Error(`Unexpected external fetch: ${url}`);
  });
  try {
    const state = new URL(started.headers.get("location")!).searchParams.get("state")!;
    const cookies = setCookies(started)
      .filter((c) => /^cr_oauth_(state|signup)=/.test(c))
      .map((c) => c.split(";")[0])
      .concat(`cr_oauth_source=${encodeURIComponent(JSON.stringify({ bfcid: CLICK }))}`)
      .join("; ");
    const cb = await worker.fetch(new Request(`${AGENTS_ORIGIN}/console/auth/callback?code=fixture&state=${state}`, { headers: { Cookie: cookies } }), forgedEnv);
    assert.equal(cb.status, 302);
    assert.equal(forgedCalls.find((c) => c.path === "/v2/admin/console/oauth-login")!.body.freebuffClickId, undefined);
  } finally {
    t.mock.restoreAll();
  }

  // Password sign-up on agents.camelai.dev drops bfcid from both body and cookie.
  const pwCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const pwRes = await worker.fetch(new Request(`${AGENTS_ORIGIN}/console/auth/signup`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: AGENTS_ORIGIN,
      "X-Agent-Runtime-Console": "1",
      "CF-IPCountry": "US",
      Cookie: `bfcid=${CLICK}`,
    },
    body: JSON.stringify({ email: "agents@example.com", password: "correct-horse", bfcid: CLICK }),
  }), env({ FREEBUFF_TAG_ID: TAG_ID }, pwCalls));
  assert.equal(pwRes.status, 201);
  assert.equal(pwCalls.find((c) => c.path === "/v2/admin/console/password-signup")!.body.freebuffClickId, undefined);
});
