import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { clearSessionCookies, handleConsoleRequest, openConsoleSession, sealConsoleSession, type ConsoleEnv, type SessionPayload } from "../ingress/console.ts";
import { ADMIN_SECRET, AgentCoreWorld, createTenant } from "./helpers/agentcore-harness.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "../worker/src/tenant/shared.ts";
import type { TenantDO } from "../worker/src/tenant-do.ts";
import { acceptPendingInviteOnVerified, acceptTeamInvite, consoleInviteStatus, consoleTeamSession, invitedSignup, listConsoleTeams } from "../worker/src/console-teams.ts";
import type { Env } from "../worker/src/types.ts";

const secret = "team-session-test-fixture";
const assets = { fetch: async () => new Response("console") };
function request(env: ConsoleEnv, origin: string, path: string, cookie: string, body?: unknown) {
  return handleConsoleRequest(new Request(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { Cookie: cookie, Origin: origin, "X-Agent-Runtime-Console": "1", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env).then(res => { assert.ok(res); return res; });
}
const pair = (res: Response) => res.headers.getSetCookie().find(c => c.startsWith("cr_console="))?.split(";")[0];
const open = (cookie: string) => openConsoleSession(cookie.slice("cr_console=".length), secret);

test("old cookies upgrade by identity, tenant changes take effect on the next request", async t => {
  const world = new AgentCoreWorld();
  t.after(() => world.dispose());
  const origin = "https://session.example.org";
  const h = await world.start({ TEAMS_ENABLED: "true", V1_MIGRATION: "claim", PUBLIC_HOSTNAMES: "session.example.org" });
  const ns = await h.mf.getDurableObjectNamespace("TENANT_DO");
  const stub = (id: string) => ns.get(ns.idFromName(id)) as unknown as TenantDO;
  const dir = stub(CONSOLE_ACCOUNTS_DO_NAME);
  const home = await createTenant(h, "Home");
  const other = await createTenant(h, "Other");
  const personal = await createTenant(h, "Personal");
  const env: ConsoleEnv = { ADMIN_SECRET, CONSOLE_SESSION_SECRET: secret, ASSETS: assets,
    V2: { fetch: async req => h.fetch(new URL(req.url).pathname, { headers: req.headers, method: req.method,
      body: req.method === "GET" ? undefined : await req.text() }) } };
  const exp = Date.now() + 350_000;
  const old = async (email: string, extra: Partial<SessionPayload> = {}) => "cr_console=" + await sealConsoleSession({
    tenantId: home.tenantId, apiKey: home.apiKey, provider: "google", email, exp, ...extra,
  }, secret);
  const save = (accountId: string, tenantId: string, provider = "google") => {
    const email = accountId + "@example.org";
    return dir.saveConsoleAccount({ accountId, tenantId, email, identityKeys: [provider + ":" + accountId, "oauth_email:" + email, "email:" + email] });
  };
  await save("alice", home.tenantId);
  const alice = await old("alice@example.org");
  const getMe = (cookie: string) => request(env, origin, "/console/v2/me", cookie);
  const upgraded = await Promise.all(Array.from({ length: 3 }, () => getMe(alice)));
  const credentials = await Promise.all(upgraded.map(async res => {
    assert.equal(res.status, 200);
    const session = await open(pair(res)!);
    assert.equal(session?.accountId, "alice");
    assert.equal(session.exp, exp);
    assert.ok(session.apiKey !== home.apiKey);
    return session.apiKey;
  }));
  assert.equal(new Set(credentials).size, 1);
  const aliceCookie = pair(upgraded[0]!)!;
  assert.equal((await getMe(await old("missing@example.org"))).status, 401);
  assert.equal((await getMe(await old("alice@example.org", { apiKey: other.apiKey }))).status, 401);
  // If an older envelope already carries a member key, the key identifies the person.
  assert.equal((await open(pair(await getMe(await old("missing@example.org", { apiKey: credentials[0] })))!))?.accountId, "alice");
  await save("bob", home.tenantId, "github");
  await save("guest", personal.tenantId);
  assert.equal((await getMe(await old("bob@example.org"))).status, 401);
  assert.equal((await getMe(await old("bob@example.org", { provider: "password" }))).status, 401);
  assert.equal((await getMe(await old("bob@example.org", { provider: "github", providerId: "other" }))).status, 401);
  assert.equal((await open(pair(await getMe(await old("bob@example.org", { provider: "github" })))!))?.accountId, "bob");
  const bob = await old("bob@example.org", { provider: "github", providerId: "bob" });
  assert.equal((await open(pair(await getMe(bob))!))?.accountId, "bob");
  const change = async (accountId: string, action: "remove" | "role", tenantId = home.tenantId, actorId = "alice") => {
    const row = await dir.changeMembershipWithOAuthCutoffs({ tenantId, accountId, actorId, action, role: "member" });
    await stub(tenantId).applyMember(row);
  };
  const preDemotion = pair(await getMe(bob))!;
  await change("bob", "role");
  assert.equal((await (await getMe(preDemotion)).json() as any).team.role, "member");
  const demoted = await getMe(bob);
  assert.equal((await demoted.json() as any).team.role, "member");
  const linkV1 = (accountId?: string, apiKey?: string) => h.fetch("/v2/admin/console/v1-link", { method: "POST", headers: { "X-Admin-Key": ADMIN_SECRET },
    body: JSON.stringify({ accountId, tenantId: home.tenantId, provider: "google", externalId: "v1-proof",
      apiKeyHash: apiKey && createHash("sha256").update(apiKey).digest("hex") }) });
  const unauthorized = async (accountId: string, apiKey?: string) => {
    const res = await linkV1(accountId, apiKey);
    assert.equal(res.status, 401);
    assert.equal((await res.json<{ error: { code: string } }>()).error.code, "unauthorized");
  };
  const bobKey = (await open(pair(demoted)!))!.apiKey;
  const aliceKey = credentials[0]!;
  await unauthorized("alice");
  await unauthorized("alice", bobKey);
  assert.equal((await linkV1("bob", bobKey)).status, 403);
  assert.equal((await linkV1(undefined, home.apiKey)).status, 403);
  assert.equal((await linkV1("alice", aliceKey)).status, 200);
  await change("bob", "remove");
  for (const cookie of [bob, pair(demoted)!]) {
    const rejected = await getMe(cookie);
    assert.equal(rejected.status, 401);
    assert.equal(rejected.headers.getSetCookie().filter(c => c.startsWith("cr_console=;")).length, 2);
  }
  assert.equal((await getMe(aliceCookie)).status, 200);

  // Landing prefers the saved selection, then the personal team, then the earliest active membership.
  const join = (tenantId: string) => dir.changeMembershipWithOAuthCutoffs({ tenantId, accountId: "guest", action: "add",
    role: "member", invitedBy: "alice", inviteId: "invite" });
  await join(home.tenantId);
  await join(other.tenantId);
  const guest = await old("guest@example.org", { apiKey: personal.apiKey, tenantId: personal.tenantId });
  const guestCookie = pair(await getMe(guest))!;
  const session = async () => {
    const res = await h.fetch("/v2/admin/console/session", { method: "POST", headers: { "X-Admin-Key": ADMIN_SECRET },
      body: JSON.stringify({ action: "landing", accountId: "guest" }) });
    assert.equal(res.status, 200);
    return (await res.json() as any).tenantId;
  };
  assert.equal(await session(), personal.tenantId);
  const switched = await request(env, origin, "/console/auth/teams/switch", guestCookie, { teamId: home.tenantId });
  assert.equal(switched.status, 200);
  assert.equal(await session(), home.tenantId);
  const switchedCookie = pair(switched)!;
  const list = await request(env, origin, "/console/auth/teams", switchedCookie);
  const { teams } = await list.json() as any;
  assert.deepEqual(teams.find((r: any) => r.active), { id: home.tenantId, name: "Home", role: "member", memberCount: 2, active: true });
  await change("guest", "remove");
  const fresh = await getMe(switchedCookie);
  assert.equal(fresh.status, 200);
  assert.equal((await fresh.json() as any).team.id, personal.tenantId);
  assert.equal((await open(pair(fresh)!))?.exp, exp);
  await save("cofounder", personal.tenantId);
  await change("guest", "remove", personal.tenantId, "cofounder");
  assert.equal(await session(), other.tenantId);
  const unauthenticated = await h.fetch("/v2/admin/console/session", { method: "POST", body: "{}" });
  assert.equal(unauthenticated.status, 401);
  const email = "password@example.org";
  await dir.saveConsoleAccount({ accountId: "password-user", tenantId: home.tenantId, email,
    identityKeys: ["email:" + email], passwordHash: "fixture", passwordSalt: "fixture" });
  assert.equal((await open(pair(await getMe(await old(email, { provider: "password" })))!))?.accountId, "password-user");
  assert.ok(await stub(home.tenantId).rotateMemberKey("alice", Date.now()));
  await unauthorized("alice", aliceKey);
});

test("off and older Workers pass the cookie through and cache discovery for one minute", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const mode of ["off", "missing", "older-json"]) {
    const origin = `https://${mode}.example.org`;
    let probes = 0;
    const env: ConsoleEnv = { ADMIN_SECRET, ASSETS: assets, CONSOLE_SESSION_SECRET: secret, V2: { fetch: async req => {
      if (new URL(req.url).pathname === "/v2/admin/console/session") {
        probes++;
        if (mode === "missing") return new Response(null, { status: 404 });
        return Response.json(mode === "off" ? { teamsEnabled: false } : { ok: true });
      }
      assert.ok(req.headers.get("Authorization") === "Bearer cr_live_tnt_old.fixture");
      return Response.json({ ok: true });
    } } };
    const session = "cr_console=" + await sealConsoleSession({ apiKey: "cr_live_tnt_old.fixture", exp: Date.now() + 120_000 }, secret);
    for (let i = 0; i < 2; i++) {
      const res = await request(env, origin, "/console/v2/me", session);
      assert.equal(res.status, 200);
      assert.equal(pair(res), undefined);
    }
    assert.equal((await request(env, origin, "/console/auth/teams", "")).status, 404);
    const disabled = await request(env, origin, "/console/auth/invites/example", "");
    assert.equal(disabled.status, 404);
    assert.equal((await disabled.json() as any).error.code, "teams_disabled");
    for (const res of [await request(env, origin, "/console/auth/invites/example/accept", "", {}),
      await request(env, origin, "/console/auth/teams/switch", "", {})]) {
      assert.equal(res.status, 404);
      assert.equal((await res.json() as any).error.code, "not_found");
    }
    assert.equal(probes, 1);
    t.mock.timers.tick(60_001);
    assert.equal((await request(env, origin, "/console/v2/me", session)).status, 200);
    assert.equal(probes, 2);
  }
});

test("a missing tenant membership method fails closed", async () => {
  const env = { TEAMS_ENABLED: "true", TENANT_DO: { idFromName: (id: string) => id, get: () => ({
    landingMembership() { throw new Error("RPC receiver does not implement the method 'landingMembership'"); },
    verifyApiKey: () => ({ tenantId: "home" }),
    accountSessionsNotBefore: () => 0,
    resolveLegacySessionAccount() { throw new Error("RPC receiver does not implement the method 'resolveLegacySessionAccount'"); },
  }) } } as unknown as Env;
  await assert.rejects(consoleTeamSession(env, { action: "landing", accountId: "alice" }), { code: "do_update_pending", status: 503 });
  await assert.rejects(consoleTeamSession(env, { action: "upgrade", tenantId: "home", apiKey: "fixture",
    provider: "google", email: "alice@example.org" }), { code: "do_update_pending", status: 503 });
});

test("a password reset ends sessions that act on the account ID alone", async () => {
  const landed: string[] = [];
  const env = { TEAMS_ENABLED: "true", AUTH_RATE_LIMIT_ENABLED: "false", TENANT_DO: { idFromName: (id: string) => id, get: () => ({
    accountSessionsNotBefore: (accountId: string) => (accountId === "alice" ? 5_000 : 0),
    landingMembership(accountId: string) { landed.push(accountId); return null; },
    getMembership(_tenantId: string, accountId: string) { landed.push(accountId); return null; },
    listAccountTeams: () => [],
    lookupInvite: (_token: string, accountId?: string) => ({ status: "expired", accountId }),
  }) } } as unknown as Env;
  // Issued before the reset (or before sessions carried a sign-in time): refused before any membership is read.
  for (const issuedAt of [undefined, 0, 4_999]) {
    for (const body of [{ action: "landing" }, { action: "switch", teamId: "team" }]) {
      await assert.rejects(consoleTeamSession(env, { ...body, accountId: "alice", issuedAt }), { code: "unauthorized", status: 401 });
    }
    await assert.rejects(listConsoleTeams(env, { accountId: "alice", issuedAt }), { code: "unauthorized", status: 401 });
    // The invite page reads a refused session as signed out.
    assert.deepEqual(await consoleInviteStatus(env, { token: "t", accountId: "alice", issuedAt, ip: "192.0.2.1" }), { status: "expired", accountId: undefined });
  }
  assert.deepEqual(landed, []);
  // Issued at or after it, or for an account never reset: unchanged.
  await assert.rejects(consoleTeamSession(env, { action: "landing", accountId: "alice", issuedAt: 5_000 }), { code: "unauthorized" });
  await assert.rejects(consoleTeamSession(env, { action: "landing", accountId: "bob" }), { code: "unauthorized" });
  assert.deepEqual(landed, ["alice", "bob"]);
  assert.deepEqual(await listConsoleTeams(env, { accountId: "alice", issuedAt: 6_000 }), { teams: [] });
  assert.deepEqual(await consoleInviteStatus(env, { token: "t", accountId: "alice", issuedAt: 6_000, ip: "192.0.2.1" }), { status: "expired", accountId: "alice" });
});

test("an older directory cannot consume an invite during rollout", async () => {
  const env = { TEAMS_ENABLED: "false" } as Env;
  assert.deepEqual(await acceptPendingInviteOnVerified(env, "person"), { status: "none" });
  const missing = (method: string) => { throw new Error(`RPC receiver does not implement the method '${method}'`); };
  env.TEAMS_ENABLED = "true";
  env.TENANT_DO = { idFromName: (id: string) => id, get: () => ({
    acceptVerifiedInvite: () => missing("acceptVerifiedInvite"),
    createAccountFromEmailInvite: () => missing("createAccountFromEmailInvite"),
    acceptPendingInviteOnVerified: () => missing("acceptPendingInviteOnVerified"),
  }) } as unknown as Env["TENANT_DO"];
  const expected = { code: "do_update_pending", status: 503 };
  await assert.rejects(acceptTeamInvite(env, "fixture", "person", "session"), expected);
  await assert.rejects(invitedSignup(env, "fixture", { tenantId: "", identityKeys: [] }, "google"), expected);
  await assert.rejects(acceptPendingInviteOnVerified(env, "person"), expected);
});

test("GitHub email outage preserves a prior proof only for the same person on a shared team", async t => {
  t.mock.method(globalThis, "fetch", async (req: RequestInfo | URL) => {
    const path = new URL(req instanceof Request ? req.url : req).pathname;
    if (path.endsWith("/access_token")) return Response.json({ access_token: "fixture" });
    if (path.endsWith("/user")) return Response.json({ id: 27, login: "current" });
    return new Response(null, { status: 503 });
  });
  const origin = "https://outage.example.org";
  let teams = true;
  const env: ConsoleEnv = { ADMIN_SECRET, ASSETS: assets, CONSOLE_SESSION_SECRET: secret, GITHUB_CLIENT_ID: "fixture",
    GITHUB_CLIENT_SECRET: "fixture", V2: { fetch: async req => new URL(req.url).pathname.endsWith("/session")
      ? Response.json({ teamsEnabled: teams }) : Response.json({ accountId: teams ? "current" : undefined, tenantId: "tnt_shared",
      apiKey: "cr_live_tnt_shared.current", existingByProvider: true, email: null, login: "current", name: "Current" }) } };
  const callback = async (prior?: string, query = "") => {
    const start = await request(env, origin, "/console/auth/github" + query, "");
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const cookies = start.headers.getSetCookie().map(c => c.split(";")[0]);
    if (prior) cookies.push("cr_console=" + prior);
    return request(env, origin, "/console/auth/callback?code=fixture&state=" + state, cookies.join("; "));
  };
  for (const [accountId, providerId] of [["other", "27"], ["current", "28"], ["current", "27"]] as const) {
    const prior = await sealConsoleSession({ accountId, tenantId: "tnt_shared", apiKey: `cr_live_tnt_shared.${accountId}`,
      provider: "github", providerId, login: "prior", email: accountId + "@example.org", verifiedEmails: [accountId + "@example.org"],
      identityVerified: true, exp: Date.now() + 60_000 }, secret);
    const cb = await callback(prior);
    const current = await open(pair(cb)!);
    assert.equal(current?.accountId, "current");
    const sameIdentity = accountId === "current" && providerId === "27";
    assert.equal(current.providerId, "27");
    assert.equal(current.login, sameIdentity ? "prior" : "current");
    assert.equal(current.email, sameIdentity ? "current@example.org" : null);
    assert.deepEqual(current.verifiedEmails, sameIdentity ? ["current@example.org"] : undefined);
  }
  const cb = await callback(undefined, "?teamInvite=fixture&next=/ops");
  assert.equal(cb.headers.get("location"), "/console/invite/fixture?error=provider_verification_unavailable");
  assert.equal((await open(pair(cb)!))?.accountId, "current");

  // With Teams off, an older verified cookie for this login still keeps its proof and expiry.
  teams = false;
  const legacy = await sealConsoleSession({ tenantId: "tnt_shared", apiKey: "cr_live_tnt_shared.current",
    provider: "github", login: "current", email: "current@example.org", identityVerified: true, exp: Date.now() + 60_000 }, secret);
  assert.ok(pair(await callback(legacy)) === "cr_console=" + legacy);
});

test("OAuth checks fail closed during a Teams rollout and fall back only on a missing method when off", async () => {
  const { checkOAuthAccess } = await import("../worker/src/oauth.ts");
  let oldChecks = 0;
  let failure: Error | null = new Error('RPC receiver does not implement the method "checkOAuthAccess"');
  const env = { TEAMS_ENABLED: "true", TENANT_DO: { idFromName: (id: string) => id, get: () => ({
    checkOAuthAccess() { if (failure) throw failure; return false; },
    assertAccountAccess() { oldChecks++; },
    getProfile() { return { id: "team" }; },
  }) } } as unknown as Env;
  const check = () => checkOAuthAccess(env, "team", { issuedAt: 1 });
  await assert.rejects(check(), { status: 503, code: "do_update_pending" });
  assert.equal(oldChecks, 0);
  env.TEAMS_ENABLED = "false";
  assert.equal(await check(), true);
  assert.equal(oldChecks, 1);
  failure = new Error("tenant unavailable");
  await assert.rejects(check(), /tenant unavailable/);
  failure = null;
  assert.equal(await check(), false);
  assert.equal(oldChecks, 1);
});

test("authorize forwards the key digest for legacy and member cookies", async () => {
  const { default: ingress } = await import("../ingress/index.ts");
  const tenantId = "tnt_digest";
  const apiKey = "cr_live_" + tenantId + "." + crypto.randomUUID();
  const digest = createHash("sha256").update(apiKey).digest("hex");
  for (const accountId of [undefined, "member"]) {
    const url = new URL("https://digest.example.org/oauth/authorize");
    const cookie = await sealConsoleSession({ apiKey, tenantId, accountId, exp: Date.now() + 60_000 }, secret);
    const response = await ingress.fetch(new Request(url, { headers: { Cookie: "cr_console=" + cookie } }), {
      PUBLIC_HOSTNAMES: url.host, ADMIN_SECRET, CONSOLE_SESSION_SECRET: secret, ASSETS: assets, V2: { async fetch(req) {
        if (new URL(req.url).pathname === "/v2/admin/console/session") return Response.json({ teamsEnabled: false });
        const raw = req.headers.get("X-OAuth-Session");
        assert.ok(raw && !raw.includes(apiKey));
        const session = JSON.parse(raw);
        assert.ok(session.apiKeyHash === digest && session.accountId === accountId && session.tenantId === tenantId);
        return new Response("consent");
      } },
    });
    assert.equal(response.status, 200);
  }
});

test("authorize treats a legacy cookie refused by the loader as signed out and preserves the pending request", async () => {
  const { default: ingress } = await import("../ingress/index.ts");
  const url = new URL("https://refused.example.org/oauth/authorize?client_id=fixture");
  const cookie = await sealConsoleSession({ apiKey: "cr_live_tnt_old.fixture", tenantId: "tnt_old",
    provider: "password", email: "former@example.org", exp: Date.now() + 60_000 }, secret);
  const calls: string[] = [];
  const response = await ingress.fetch(new Request(url, { headers: { Cookie: "cr_console=" + cookie } }), {
    PUBLIC_HOSTNAMES: url.host, ADMIN_SECRET, CONSOLE_SESSION_SECRET: secret, ASSETS: assets, V2: { async fetch(req) {
      const path = new URL(req.url).pathname;
      calls.push(path);
      if (path === "/v2/admin/console/session") return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
      assert.equal(req.headers.has("X-OAuth-Session"), false);
      assert.equal(req.headers.has("X-Admin-Key"), false);
      return new Response(null, { status: 302, headers: { Location: "/console/sign-in?next=" + encodeURIComponent(url.pathname + url.search) } });
    } },
  });
  assert.deepEqual(calls, ["/v2/admin/console/session", "/oauth/authorize"]);
  assert.equal(response.status, 302);
  const cookies = response.headers.getSetCookie();
  assert.equal(cookies.filter(c => c.startsWith("cr_console=;")).length, 2);
  assert.ok(cookies.some(c => c.startsWith("cr_oauth_pending=") && !c.startsWith("cr_oauth_pending=;")));
});

test("OAuth errors return to the sealed invite without exposing provider text or clearing a newer flow", async () => {
  const origin = "https://invite-callback.example.org";
  const env: ConsoleEnv = { ADMIN_SECRET, ASSETS: assets, CONSOLE_SESSION_SECRET: secret,
    GITHUB_CLIENT_ID: "fixture", GITHUB_CLIENT_SECRET: "fixture", V2: { fetch: async () => Response.json({ teamsEnabled: true }) } };
  const { pendingAuthorizeCookie } = await import("../ingress/console.ts");
  const consent = "/oauth/authorize?client_id=test";
  const pending = (await pendingAuthorizeCookie(consent, env, new URL(origin)))!.split(";")[0]!;
  const start = await request(env, origin, "/console/auth/github?teamInvite=fixture", "");
  const cookies = start.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
  const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
  for (const [query, code] of [
    ["error=server_error&error_description=private-text&state=" + state, "provider_error"],
    ["error=access_denied&state=" + state, "access_denied"], ["code=fixture&state=stale", "state_mismatch"],
  ]) {
    const path = "/console/auth/callback?" + query;
    const result = await request(env, origin, path, cookies);
    assert.equal(result.headers.get("Location"), "/console/invite/fixture?error=" + code);
    assert.ok(result.headers.getSetCookie().every(cookie => !cookie.startsWith("cr_console=")));
    if (code === "state_mismatch") assert.equal(result.headers.get("Set-Cookie"), null);
    assert.equal((await request(env, origin, path, cookies + "; " + pending)).headers.get("Location"), consent);
  }
});

test("password sign-in returns both membership limit errors to the invite with the existing session", async () => {
  const origin = "https://limit.example.org";
  for (const code of ["team_full", "team_membership_limit"]) {
    const env: ConsoleEnv = { ADMIN_SECRET, ASSETS: assets, CONSOLE_SESSION_SECRET: secret, V2: { fetch: async () =>
      Response.json({ accountId: "person", tenantId: "home", apiKey: "cr_live_home.fixture", inviteError: code }) } };
    const result = await request(env, origin, "/console/auth/password", "", { teamInvite: "fixture" });
    assert.equal(result.status, 200);
    assert.equal((await result.json() as { next: string }).next, "/console/invite/fixture?error=" + code);
    assert.equal((await open(pair(result)!))?.tenantId, "home");
  }
});

test("pending password sign-in forwards the invite limit error and expires the console session", async () => {
  const origin = "https://pending.example.org";
  for (const code of ["team_full", "team_membership_limit"]) {
    const error = { code, message: "Limit reached" };
    const next = "/console/invite/fixture?error=" + code;
    const env: ConsoleEnv = { ADMIN_SECRET, ASSETS: assets, CONSOLE_SESSION_SECRET: secret,
      V2: { fetch: async () => Response.json({ error, next }, { status: 409 }) } };
    const result = await request(env, origin, "/console/auth/password", "", {});
    assert.equal(result.status, 409);
    assert.deepEqual(await result.json(), { error, next });
    assert.deepEqual(result.headers.getSetCookie(), clearSessionCookies(new URL(origin)));
  }
});
