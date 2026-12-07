import assert from "node:assert/strict";
import { test } from "node:test";
import {
  browse, cookieJar, MCP_CLIENTS, ORIGIN, pkce, startOnboardingStack, TURNSTILE_PASS, TURNSTILE_PASS_SIGNIN,
  type CookieJar, type Stack,
} from "./helpers/onboarding.ts";

function browser(stack: Stack, jar = cookieJar()) {
  const call = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => jar.take(await stack.ingress(path, {
    method, headers: { Cookie: jar.header(), Origin: ORIGIN, "X-Agent-Runtime-Console": "1", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const password = (action: "password" | "signup", email: string, extra: Record<string, unknown> = {}) =>
    call(`/console/auth/${action}`, { email, password: "onboarding-test-password",
      turnstileToken: action === "signup" ? TURNSTILE_PASS : TURNSTILE_PASS_SIGNIN, ...extra });
  const invite = async (email: string, role = "member") => {
    const res = await call("/console/v2/team/invites", { emails: [email], role });
    assert.equal(res.status, 200);
    const row = (await res.json() as { invites: { id: string; url: string }[] }).invites[0]!;
    return { id: row.id, token: new URL(row.url).pathname.split("/").pop()! };
  };
  return { jar, call, password, invite };
}

async function data(res: Response, expected = 200) {
  const value = await res.json() as Record<string, any>;
  assert.equal(res.status, expected, value.error?.code);
  return value;
}

async function pendingConsent(stack: Stack, jar: CookieJar) {
  const client = await data(await stack.ingress("/oauth/register", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(MCP_CLIENTS.codex),
  }), 201);
  const path = "/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: client.client_id,
    redirect_uri: MCP_CLIENTS.codex.redirect_uris[0], code_challenge: pkce().challenge, code_challenge_method: "S256", resource: ORIGIN + "/mcp", state: "teams" });
  assert.equal(jar.take(await stack.ingress(path)).status, 302);
  return path;
}

test("team invite onboarding through ingress, with signup protections enabled", { timeout: 180_000 }, async t => {
  const stack = await startOnboardingStack(t, { vars: { TEAMS_ENABLED: "true", SIGNUP_IP_LIMIT: "100" } });
  const owner = browser(stack);
  await data(await owner.password("signup", "owner@example.org"), 201);
  const home = await data(await owner.call("/console/v2/me"));
  const homeId = home.team.id;
  const founderId = (await data(await owner.call("/console/v2/team"))).you.accountId;
  const balance = await data(await owner.call("/console/v2/billing"));
  const guest = browser(stack);
  const invited = await owner.invite("intended@example.org");
  const invitePath = `/console/auth/invites/${invited.token}`;
  const status = await data(await guest.call(invitePath));
  assert.equal(status.status, "valid");
  assert.equal(status.email, "intended@example.org");
  assert.equal(status.team.name, home.team.name);
  assert.equal(status.tenantId, undefined);
  assert.equal((await guest.call(`/console/invite/${invited.token}`)).headers.get("Referrer-Policy"), "no-referrer");
  await data(await guest.call(invitePath + "/accept", {}), 401);
  assert.equal((await guest.password("signup", "guest@example.org", { teamInvite: invited.token, turnstileToken: "" })).status, 403);
  const signup = await data(await guest.password("signup", "guest@example.org", { teamInvite: invited.token }), 201);
  assert.equal(signup.next, `/console/?joined=${homeId}`);
  const guestId = (await data(await guest.call("/console/v2/team"))).you.accountId;
  await t.test("Google and GitHub join only the invited team, and a pending MCP authorization resumes", async () => {
    for (const provider of ["google", "github"] as const) {
      const person = browser(stack);
      const { token } = await owner.invite(provider + "@example.org");
      const resume = provider === "github" ? await pendingConsent(stack, person.jar) : null;
      stack.idp.signInAs({ provider, id: provider === "github" ? "4321" : "google-sub", email: provider + "@example.org" });
      const result = await browse(stack, person.jar, `/console/auth/${provider}?teamInvite=${token}`);
      assert.equal(result.url.pathname + result.url.search, resume ?? `/console/?joined=${homeId}`);
      assert.equal(result.res.status, 200);
      const teams = (await data(await person.call("/console/auth/teams"))).teams;
      assert.deepEqual(teams.map((r: any) => [r.id, r.role, r.active]), [[homeId, "member", true]]);
      assert.equal((await data(await person.call("/console/v2/me"))).teamCount, 1);
    }
    const registry = await data(await stack.admin("/v2/admin/ops/tenants"));
    assert.deepEqual(registry.tenants.map((team: any) => [team.tenantId, team.email]), [[homeId, "owner@example.org"]]);
    const after = await data(await owner.call("/console/v2/billing"));
    assert.equal(after.starterCreditUsd, balance.starterCreditUsd);
    assert.equal(after.infraCreditUsd, balance.infraCreditUsd);
  });

  await t.test("consumed, revoked and unknown links preserve public status and roll back new accounts", async () => {
    const stranger = browser(stack);
    const revoked = await owner.invite("revoked@example.org");
    assert.equal((await owner.call(`/console/v2/team/invites/${revoked.id}`, undefined, "DELETE")).status, 204);
    for (const [token, status, code, http] of [
      [invited.token, "accepted", "team_invite_used", 409], [revoked.token, "revoked", "team_invite_revoked", 410],
      ["unknown", "not_found", "team_invite_not_found", 404],
    ] as const) {
      const path = "/console/auth/invites/" + token;
      const body = await data(await stranger.call(path));
      assert.equal(body.status, status);
      assert.equal(body.team, undefined);
      assert.equal(body.email, undefined);
      assert.equal(!!body.inviter, status !== "not_found");
      assert.equal((await data(await owner.call(path + "/accept", {}), http)).error.code, code);
      const refused = await data(await stranger.password("signup", "rollback@example.org", { teamInvite: token }), http);
      assert.equal(refused.next, "/console/invite/" + token);
      assert.equal(refused.error.code, code);
      assert.equal(stranger.jar.get("cr_console"), undefined);
    }
    await data(await stranger.password("password", "rollback@example.org"), 401);
    const existing = await data(await guest.password("password", "guest@example.org", { teamInvite: "unknown" }));
    assert.equal(existing.next, "/console/invite/unknown");
    assert.equal((await data(await guest.call("/console/v2/me"))).team.id, homeId);
    const replay = await data(await guest.call(invitePath + "/accept", {}));
    assert.equal(replay.team.id, homeId);
    const already = await owner.invite("another-address@example.org", "admin");
    const current = await data(await guest.call("/console/auth/invites/" + already.token));
    assert.equal(current.alreadyMember, true);
    assert.equal(current.signedIn.email, "guest@example.org");
    const same = await data(await guest.call(`/console/auth/invites/${already.token}/accept`, {}));
    assert.equal(same.team.role, "member");
  });

  await t.test("removal ends the session and concurrent sign-ins create one personal team with the first grants", async () => {
    assert.equal((await owner.call(`/console/v2/team/members/${guestId}`, undefined, "DELETE")).status, 204);
    assert.equal((await guest.call("/console/v2/team")).status, 401);
    assert.equal((await guest.call("/console/v2/me")).status, 401);
    assert.equal(guest.jar.get("cr_console"), undefined);
    const otherBrowser = browser(stack);
    const signins = await Promise.all([guest, otherBrowser].map(async b => data(await b.password("password", "guest@example.org"))));
    assert.equal(signins[0]!.tenant, signins[1]!.tenant);
    assert.notEqual(signins[0]!.tenant, homeId);
    const personal = await data(await guest.call("/console/v2/billing"));
    assert.equal(personal.infraCreditUsd, 5);
    assert.equal(personal.starterCreditUsd, 1);
    const { token } = await guest.invite("alternate@example.org", "admin");
    const link = `/console/auth/invites/${token}/accept`;
    assert.equal((await stack.ingress(link, { method: "POST", headers: { Cookie: owner.jar.header(), Origin: "https://other.example" } })).status, 403);
    await data(await owner.call(link, {}));
    assert.equal((await owner.call(`/console/v2/team/members/${guestId}`, undefined, "DELETE")).status, 204);
    await data(await guest.password("password", "guest@example.org"));
    const replacement = await data(await guest.call("/console/v2/billing"));
    assert.equal(replacement.infraCreditUsd ?? 0, 0);
    assert.equal(replacement.starterCreditUsd, 0);
    assert.equal((await data(await owner.call("/console/v2/team"))).you.accountId, founderId);
  });
});

for (const mode of ["invite", "oauth_only"] as const) {
  test(`team invite onboarding under SIGNUP_MODE=${mode}`, { timeout: 120_000 }, async t => {
    const stack = await startOnboardingStack(t, { vars: { TEAMS_ENABLED: "true", SIGNUP_MODE: mode, SIGNUP_IP_LIMIT: "100" } });
    const owner = browser(stack);
    const operator = mode === "invite" ? (await data(await stack.admin("/v2/admin/ops/invites", { method: "POST", body: {} }), 201)).invite.code : "";
    stack.idp.signInAs({ provider: "google", id: "owner", email: "owner@example.org" });
    assert.equal((await browse(stack, owner.jar, "/console/auth/google?inviteCode=" + operator)).url.pathname, "/console/");
    const { token } = await owner.invite("guest@example.org");
    const guest = browser(stack);
    const response = await guest.password("signup", "guest@example.org", { teamInvite: token });
    if (mode === "oauth_only") {
      assert.equal((await data(response, 403)).error.code, "oauth_signup_required");
      assert.equal((await data(await guest.call("/console/auth/invites/" + token))).status, "valid");
      return;
    }
    await data(response, 201);
    const me = (await data(await guest.call("/console/v2/team"))).you;
    assert.equal((await owner.call(`/console/v2/team/members/${me.accountId}`, undefined, "DELETE")).status, 204);
    assert.equal((await data(await guest.password("password", "guest@example.org"), 403)).error.code, "invite_required");
  });
}

test("an expired invite rolls back the new account and all of its identities", async t => {
  const { inviteDirectory } = await import("./helpers/team-directory.ts");
  const { create, stub, advance, sql } = await inviteDirectory(t);
  const link = (await create(["late@example.org"])).invites[0]!;
  const token = new URL(link.url!).pathname.split("/").pop()!;
  advance(7 * 86_400_000);
  const input = { tenantId: "", email: "late@example.org", identityKeys: ["google:late", "oauth_email:late@example.org"],
    verifiedEmails: ["late@example.org"] };
  const before = sql.exec("SELECT count(*) AS n FROM console_accounts").one().n;
  await assert.rejects(stub.createAccountFromInvite(token, input), { status: 410, code: "team_invite_expired" });
  assert.equal((await stub.lookupInvite(token)).status, "expired");
  assert.equal(await stub.lookupConsoleAccount(input), null);
  assert.equal(sql.exec("SELECT count(*) AS n FROM console_accounts").one().n, before);
});

test("public invite lookup charges its own IP bucket, including unknown links", { timeout: 120_000 }, async t => {
  const stack = await startOnboardingStack(t, { vars: { TEAMS_ENABLED: "true" } });
  const path = "/console/auth/invites/missing";
  for (let i = 0; i < 60; i++) assert.equal((await stack.ingress(path)).status, 200);
  assert.equal((await data(await stack.ingress(path), 429)).error.code, "auth_rate_limited");
  assert.equal((await stack.ingress(path, { ip: "198.51.100.21" })).status, 200);
  await data(await browser(stack).password("signup", "separate-bucket@example.org"), 201);
});
