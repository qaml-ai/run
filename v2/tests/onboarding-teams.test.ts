import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approveConsent, browse, callTool, readMcp, mcpPost, tokenRequest, MCP_CLIENTS, ORIGIN, pkce, startOnboardingStack, teamBrowser as browser, registerConsentRequest,
  type CookieJar, type Stack,
} from "./helpers/onboarding.ts";

async function data(res: Response, expected = 200) {
  const value = await res.json() as Record<string, any>;
  assert.equal(res.status, expected, value.error?.code);
  return value;
}

function assertPendingSignupCookies(res: Response) {
  const all = res.headers.getSetCookie();
  assert.equal(all.filter(cookie => cookie.startsWith("cr_signup=v2.")).length, 1);
  const cookies = all.filter(cookie => !cookie.startsWith("cr_signup=v2."));
  assert.ok(cookies.every(cookie => cookie.startsWith("cr_console=;") && cookie.split("; ").includes("Max-Age=0")));
  assert.deepEqual(cookies.map(cookie => /; Path=([^;]+)/.exec(cookie)?.[1]).sort(), ["/", "/console"]);
}

async function verifyPasswordEmail(stack: Stack, email: string, options: { hook?: boolean } = {}) {
  return data(await stack.admin("/_onboarding/verify-password-email", { method: "POST", body: { email, ...options } }));
}

async function pendingConsent(stack: Stack, jar: CookieJar) {
  const path = await registerConsentRequest(stack);
  assert.equal(jar.take(await stack.ingress(path)).status, 302);
  return path;
}

test("team invite onboarding through ingress, with signup protections enabled", { timeout: 180_000 }, async t => {
  const stack = await startOnboardingStack(t, { emailBinding: true, vars: { TEAMS_ENABLED: "true", SIGNUP_IP_LIMIT: "100" } });
  const owner = browser(stack);
  await data(await owner.password("signup", "owner@example.org"), 201);
  const home = await data(await owner.call("/console/v2/me"));
  const homeId = home.team.id;
  const founderId = (await data(await owner.call("/console/v2/team"))).you.accountId;
  const balance = await data(await owner.call("/console/v2/billing"));
  const guest = browser(stack);
  const invited = await owner.invite("Guest@Example.org");
  const invitePath = `/console/auth/invites/${invited.token}`;
  const status = await data(await guest.call(invitePath));
  assert.equal(status.status, "valid");
  assert.equal(status.email, "Guest@Example.org");
  assert.equal(status.emailSignup, true);
  assert.equal(status.signedIn, null);
  assert.equal(status.team.name, home.team.name);
  assert.equal(status.tenantId, undefined);
  assert.equal((await guest.call(`/console/invite/${invited.token}`)).headers.get("Referrer-Policy"), "no-referrer");
  await data(await guest.call(invitePath + "/accept", {}), 401);
  assert.equal((await guest.password("signup", "guest@example.org", { teamInvite: invited.token, turnstileToken: "" })).status, 403);
  const wrong = await data(await guest.password("signup", "wrong@example.org", { teamInvite: invited.token }), 403);
  assert.equal(wrong.error.code, "team_invite_wrong_account");
  const next = `/console/invite/${invited.token}?error=team_invite_email_unverified`;
  // The owner and the guest use the same browser for these password requests.
  await data(await guest.password("password", "owner@example.org"));
  assert.equal((await data(await guest.call("/console/v2/me"))).accountId, founderId);
  const signup = await guest.password("signup", "guest@example.org", { teamInvite: invited.token });
  assertPendingSignupCookies(signup);
  assert.deepEqual(await data(signup, 201), { next, pendingVerification: true });
  assert.equal((await data(await guest.call(invitePath))).signedIn, null);
  assert.equal((await guest.call("/console/v2/me")).status, 401);
  await data(await guest.password("password", "owner@example.org"));
  const signin = await guest.password("password", "guest@example.org");
  assertPendingSignupCookies(signin);
  assert.equal((await guest.call("/console/v2/me")).status, 401);
  const refusal = await data(signin, 403);
  assert.equal(refusal.error.code, "team_invite_email_unverified");
  assert.ok(refusal.next === next);
  assert.equal((await data(await owner.call("/console/v2/team"))).members.length, 1);
  const verified = await verifyPasswordEmail(stack, "guest@example.org");
  assert.equal(verified.status, "joined");
  assert.equal(verified.session.tenantId, homeId);
  assert.equal((await data(await stack.api(verified.session.apiKey, "/v2/me"))).teamCount, 1);
  assert.deepEqual(await verifyPasswordEmail(stack, "guest@example.org"), { status: "none" });
  assert.equal((await data(await guest.password("password", "guest@example.org"))).tenant, homeId);
  const guestId = (await data(await guest.call("/console/v2/team"))).you.accountId;
  await t.test("password sign-in accepts a pending invite when email verification missed the join", async () => {
    const person = browser(stack);
    const email = "retry@example.org";
    const { token } = await owner.invite(email);
    const invite = "/console/auth/invites/" + token;
    assert.equal((await data(await person.password("signup", email, { teamInvite: token }), 201)).pendingVerification, true);
    await verifyPasswordEmail(stack, email, { hook: false });
    assert.equal((await data(await person.call(invite))).status, "valid");
    const login = await data(await person.password("password", email));
    assert.ok(person.jar.get("cr_console"));
    assert.equal(login.next, `/console/?joined=${homeId}`);
    const me = await data(await person.call("/console/v2/me"));
    assert.equal(me.team.id, homeId);
    assert.equal(me.teamCount, 1);
    assert.equal((await data(await person.call(invite))).status, "accepted");
  });

  await t.test("Google and GitHub join only the invited team, and a pending MCP authorization resumes", async () => {
    const forwarded = await owner.invite("other-person@example.org");
    const refusedSignup = browser(stack);
    stack.idp.signInAs({ provider: "google", id: "refused", email: "temporary@mailinator.com" });
    const refused = await browse(stack, refusedSignup.jar, `/console/auth/google?teamInvite=${forwarded.token}`);
    assert.ok(refused.url.pathname + refused.url.search === `/console/invite/${forwarded.token}?error=disposable_email`);
    assert.equal(refusedSignup.jar.get("cr_console"), undefined);
    for (const provider of ["google", "github"] as const) {
      const person = browser(stack);
      const { token } = await owner.invite(provider + "@example.org");
      const identity = { provider, id: provider === "github" ? "4321" : "google-sub",
        email: provider === "github" ? "primary@example.org" : "google@example.org",
        verifiedSecondaryEmails: provider === "github" ? ["github@example.org"] : [] };
      const refusedPath = `/console/invite/${forwarded.token}?error=team_invite_wrong_account`;
      await data(await person.password("password", "owner@example.org"));
      assert.equal((await data(await person.call("/console/v2/me"))).accountId, founderId);
      stack.idp.signInAs(identity);
      const refused = await browse(stack, person.jar, `/console/auth/${provider}?teamInvite=${forwarded.token}`);
      assert.ok(refused.url.pathname + refused.url.search === refusedPath);
      assert.equal(person.jar.get("cr_console"), undefined);
      assert.equal((await person.call("/console/v2/me")).status, 401);
      const resume = provider === "github" ? await pendingConsent(stack, person.jar) : null;
      stack.idp.signInAs(identity);
      const result = await browse(stack, person.jar, `/console/auth/${provider}?teamInvite=${token}`);
      assert.equal(result.url.pathname + result.url.search, resume ?? `/console/?joined=${homeId}`);
      assert.equal(result.res.status, 200);
      const teams = (await data(await person.call("/console/auth/teams"))).teams;
      assert.deepEqual(teams.map((r: any) => [r.id, r.role, r.active]), [[homeId, "member", true]]);
      assert.equal((await data(await person.call("/console/v2/me"))).teamCount, 1);
      person.jar.clear();
      stack.idp.signInAs(identity);
      const existing = await browse(stack, person.jar, `/console/auth/${provider}?teamInvite=${forwarded.token}`);
      assert.ok(existing.url.pathname + existing.url.search === refusedPath);
      assert.equal((await data(await person.call("/console/v2/me"))).team.id, homeId);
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
      assert.equal("emailSignup" in body, false);
      assert.equal(!!body.inviter, status !== "not_found");
      assert.equal((await data(await owner.call(path + "/accept", {}), http)).error.code, code);
      const refused = await data(await stranger.password("signup", "rollback@example.org", { teamInvite: token }), http);
      assert.ok(refused.next === "/console/invite/" + token + "?error=" + code);
      assert.equal(refused.error.code, code);
      assert.equal(stranger.jar.get("cr_console"), undefined);
    }
    await data(await stranger.password("password", "rollback@example.org"), 401);
    const existing = await data(await guest.password("password", "guest@example.org", { teamInvite: "unknown" }));
    assert.equal(existing.next, "/console/invite/unknown?error=team_invite_not_found");
    assert.equal((await data(await guest.call("/console/v2/me"))).team.id, homeId);
    const replay = await data(await guest.call(invitePath + "/accept", {}));
    assert.equal(replay.team.id, homeId);
    const already = await owner.invite("another-address@example.org", "admin");
    const current = await data(await guest.call("/console/auth/invites/" + already.token));
    assert.equal(current.alreadyMember, true);
    assert.equal(current.signedIn.email, "guest@example.org");
    assert.equal(current.signedIn.matches, false);
    assert.equal(current.signedIn.verified, false);
    const denied = await data(await guest.call(`/console/auth/invites/${already.token}/accept`, {}), 403);
    assert.equal(denied.error.code, "team_invite_wrong_account");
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
    const { token } = await guest.invite("owner@example.org", "admin");
    const link = `/console/auth/invites/${token}/accept`;
    assert.equal((await stack.ingress(link, { method: "POST", headers: { Cookie: owner.jar.header(), Origin: "https://other.example" } })).status, 403);
    const pending = await data(await owner.call(link.slice(0, -"/accept".length)));
    assert.equal(pending.signedIn.matches, true);
    assert.equal(pending.signedIn.verified, false);
    assert.equal((await data(await owner.call(link, {}), 403)).error.code, "team_invite_email_unverified");
    await verifyPasswordEmail(stack, "owner@example.org");
    const proved = await data(await owner.call(link.slice(0, -"/accept".length)));
    assert.equal(proved.signedIn.matches, true);
    assert.equal(proved.signedIn.verified, true);
    await data(await owner.call(link, {}));
    assert.equal((await owner.call(`/console/v2/team/members/${guestId}`, undefined, "DELETE")).status, 204);
    await data(await guest.password("password", "guest@example.org"));
    const replacement = await data(await guest.call("/console/v2/billing"));
    assert.equal(replacement.infraCreditUsd ?? 0, 0);
    assert.equal(replacement.starterCreditUsd, 0);
    assert.equal((await data(await owner.call("/console/v2/team"))).you.accountId, founderId);
  });
});

test("password sign-in clears a revoked pending invite and applies the zero-team rule", async t => {
  const stack = await startOnboardingStack(t, { emailBinding: true, vars: { TEAMS_ENABLED: "true" } });
  const owner = browser(stack);
  const person = browser(stack);
  await data(await owner.password("signup", "owner@example.org"), 201);
  const { token, id } = await owner.invite("waiting@example.org");
  const signup = await data(await person.password("signup", "waiting@example.org", { teamInvite: token }), 201);
  assert.equal(signup.pendingVerification, true);
  assert.equal((await owner.call("/console/v2/team/invites/" + id, undefined, "DELETE")).status, 204);
  const me = await data(await owner.call("/console/v2/me"));
  const login = await data(await person.password("password", "waiting@example.org"));
  assert.notEqual(login.tenant, me.team.id);
  assert.equal((await data(await person.call("/console/v2/me"))).teamCount, 1);
  assert.deepEqual(await verifyPasswordEmail(stack, "waiting@example.org"), { status: "none" });
});

for (const mode of ["invite", "oauth_only"] as const) {
  test(`team invite onboarding under SIGNUP_MODE=${mode}`, { timeout: 120_000 }, async t => {
    const stack = await startOnboardingStack(t, { emailBinding: true, vars: { TEAMS_ENABLED: "true", SIGNUP_MODE: mode, SIGNUP_IP_LIMIT: "100" } });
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
    assert.equal((await data(response, 201)).pendingVerification, true);
    await verifyPasswordEmail(stack, "guest@example.org");
    await data(await guest.password("password", "guest@example.org"));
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
  await assert.rejects(stub.createAccountFromEmailInvite(token, input), { status: 410, code: "team_invite_expired" });
  assert.equal((await stub.lookupInvite(token)).status, "expired");
  assert.equal(await stub.lookupConsoleAccount(input), null);
  assert.equal(sql.exec("SELECT count(*) AS n FROM console_accounts").one().n, before);
});

test("without email delivery, invited password signup leaves the account available and the invite valid", async t => {
  const stack = await startOnboardingStack(t, { vars: { TEAMS_ENABLED: "true" } });
  const owner = browser(stack);
  const person = browser(stack);
  const email = "guest@example.org";
  await data(await owner.password("signup", "owner@example.org"), 201);
  const { token } = await owner.invite(email);
  const refused = await data(await person.password("signup", email, { teamInvite: token }), 409);
  assert.equal(refused.error.code, "team_invite_email_signup_unavailable");
  assert.ok(refused.next === `/console/invite/${token}?error=team_invite_email_signup_unavailable`);
  assert.equal(person.jar.get("cr_console"), undefined);
  const invite = await data(await person.call("/console/auth/invites/" + token));
  assert.equal(invite.status, "valid");
  assert.equal(invite.emailSignup, false);
  await data(await person.password("signup", email), 201);
});

test("the invite page and Google hints share an IP bucket, including unknown links", { timeout: 120_000 }, async t => {
  const stack = await startOnboardingStack(t, { vars: { TEAMS_ENABLED: "true" } });
  const owner = browser(stack);
  await data(await owner.password("signup", "owner@example.org"), 201);
  const { token } = await owner.invite("Guest@Example.org");
  const google = async (invite: string, ip?: string) => {
    const response = await stack.ingress("/console/auth/google?teamInvite=" + invite, { ip });
    assert.equal(response.status, 302);
    const authorization = new URL(response.headers.get("Location")!);
    assert.equal(authorization.pathname, "/google/auth");
    return authorization.searchParams.get("login_hint");
  };
  const path = "/console/auth/invites/missing";
  for (let i = 0; i < 58; i++) assert.equal((await stack.ingress(path)).status, 200);
  assert.equal(await google("unknown"), null);
  assert.equal(await google(token), "guest@example.org");
  assert.equal((await data(await stack.ingress(path), 429)).error.code, "auth_rate_limited");
  assert.equal(await google(token), null);
  assert.equal(await google(token, "198.51.100.21"), "guest@example.org");
  assert.equal((await stack.ingress(path, { ip: "198.51.100.21" })).status, 200);
  await data(await browser(stack).password("signup", "separate-bucket@example.org"), 201);
});

test("hosted MCP consent and tokens follow the active team and the signed-in person", { timeout: 120_000 }, async t => {
  const stack = await startOnboardingStack(t, { vars: { TEAMS_ENABLED: "true" } });
  const admin = browser(stack);
  const guest = browser(stack);
  await data(await admin.password("signup", "consent-owner@example.org"), 201);
  await data(await guest.password("signup", "consent-member@example.org"), 201);
  const home = (await data(await guest.call("/console/v2/team"))).team.id;
  const research = (await data(await admin.call("/console/v2/team", { name: "Research & Design" }, "PATCH"))).team.id;
  await verifyPasswordEmail(stack, "consent-member@example.org");
  const { token } = await admin.invite("consent-member@example.org");
  await data(await guest.call(`/console/auth/invites/${token}/accept`, {}));
  const person = (await data(await guest.call("/console/v2/team"))).you.accountId;
  await t.test("ChatGPT can choose either team and keeps its published tool arguments", async () => {
    const client = await data(await stack.ingress("/oauth/register", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(MCP_CLIENTS.chatgpt) }), 201);
    const { challenge } = pkce();
    const params = new URLSearchParams({ response_type: "code", client_id: client.client_id,
      redirect_uri: MCP_CLIENTS.chatgpt.redirect_uris[0], code_challenge: challenge,
      code_challenge_method: "S256", resource: ORIGIN + "/mcp" });
    const path = "/oauth/authorize?" + params;
    const pending = guest.jar.take(await stack.ingress(path, { headers: { Cookie: guest.jar.header() } }));
    assert.equal(pending.status, 200);
    const html = await pending.text();
    assert.ok(html.includes(`type="radio" name="team_id" value="${research}" checked`));
    assert.ok(html.includes(`type="radio" name="team_id" value="${home}"`));
    assert.ok(!html.includes('name="all_teams"'));
    const csrf = /name="csrf_token" value="([^"]+)"/.exec(html)![1]!;
    const submit = (fields: [string, string][]) => stack.ingress("/oauth/authorize", {
      method: "POST", headers: { Cookie: guest.jar.header(), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams([...params, ["csrf_token", csrf], ["decision", "allow"], ...fields]).toString(),
    });
    assert.equal((await submit([["all_teams", "yes"]])).status, 400);
    assert.equal((await submit([["team_id", home], ["team_id", research]])).status, 400);
    const connectChatGPT = async (jar: typeof guest.jar, teamId?: string) => {
      const { challenge, verifier } = pkce();
      const connectionParams = new URLSearchParams(params);
      connectionParams.set("code_challenge", challenge);
      const callback = await approveConsent(stack, jar, "/oauth/authorize?" + connectionParams, teamId ? { teams: [teamId] } : {});
      const result = await tokenRequest(stack, { grant_type: "authorization_code", client_id: client.client_id,
        code: callback.searchParams.get("code")!, code_verifier: verifier });
      assert.equal(result.status, 200);
      return result.body;
    };
    const identities: string[] = [];
    const agentIds: string[] = [];
    for (const teamId of [home, research]) {
      const tokens = await connectChatGPT(guest.jar, teamId);
      const access = tokens.access_token;
      const catalog = await readMcp(await mcpPost(stack, access, { jsonrpc: "2.0", id: 3, method: "tools/list" }));
      assert.ok(catalog.result.tools.some((tool: any) => tool.name === "create_default_agent"));
      assert.ok(catalog.result.tools.every((tool: any) =>
        tool.name !== "list_connected_teams" && !tool.inputSchema.properties?.teamId));
      const profileTool = catalog.result.tools.find((tool: any) => tool.name === "get_profile");
      assert.equal(profileTool._meta["openai/profile"], true);
      assert.equal(profileTool.annotations.readOnlyHint, true);
      assert.deepEqual(profileTool.inputSchema.properties, {});
      const profileResponse = await readMcp(await mcpPost(stack, access, {
        jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_profile", arguments: {} },
      }));
      const profile = profileResponse.result.structuredContent;
      assert.deepEqual(JSON.parse(profileResponse.result.content[0].text), profile);
      assert.match(profile.id, /^prf_[a-f0-9]{32}$/);
      assert.equal(typeof profile.nickname, "string");
      assert.equal(profile.nickname, (await callTool(stack, access, "whoami", {})).team.name);
      identities.push(profile.id);

      const rotated = await tokenRequest(stack, { grant_type: "refresh_token", client_id: client.client_id,
        refresh_token: tokens.refresh_token });
      assert.equal(rotated.status, 200);
      assert.equal((await callTool(stack, rotated.body.access_token, "get_profile", {})).id, profile.id);
      const label = teamId === research ? "Research Team" : null;
      if (label) await data(await admin.call("/console/v2/team", { name: label }, "PATCH"));
      const again = await connectChatGPT(guest.jar, teamId);
      const refreshedProfile = await callTool(stack, again.access_token, "get_profile", {});
      assert.equal(refreshedProfile.id, profile.id);
      if (label) assert.equal(refreshedProfile.nickname, label);
      assert.equal((await callTool(stack, access, "whoami", {})).team.id, teamId);

      // Both organizations can own the same key. Each link sees only its own agent.
      assert.deepEqual((await callTool(stack, access, "list_agents", { prefix: "chatgpt-same-key" })).agents, []);
      await callTool(stack, access, "create_default_agent", { key: "chatgpt-same-key" });
      const { agents } = await callTool(stack, access, "list_agents", { prefix: "chatgpt-same-key" });
      assert.equal(agents.length, 1);
      assert.equal(typeof agents[0].id, "string");
      agentIds.push(agents[0].id);
    }
    assert.notEqual(identities[0], identities[1]);
    assert.notEqual(agentIds[0], agentIds[1]);
    const adminTokens = await connectChatGPT(admin.jar);
    assert.notEqual((await callTool(stack, adminTokens.access_token, "get_profile", {})).id, identities[1]);
    // Restore the display label used by the existing non-ChatGPT checks.
    await data(await admin.call("/console/v2/team", { name: "Research & Design" }, "PATCH"));
    assert.equal((await data(await guest.call("/console/v2/team"))).team.id, research);
  });
  const client = await data(await stack.ingress("/oauth/register", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(MCP_CLIENTS.codex) }), 201);
  const { challenge, verifier } = pkce();
  const path = "/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: client.client_id,
    redirect_uri: MCP_CLIENTS.codex.redirect_uris[0], code_challenge: challenge, code_challenge_method: "S256", resource: ORIGIN + "/mcp" });
  for (const [jar, multiple] of [[admin.jar, false], [guest.jar, true]] as const) {
    const consent = await stack.ingress(path, { headers: { Cookie: jar.header() } });
    assert.equal(consent.status, 200);
    const html = await consent.text();
    assert.ok(html.includes(" on <strong>Research &amp; Design</strong> · "));
    assert.equal(html.includes('name="all_teams"'), multiple);
    assert.equal(html.includes(`name="team_id" value="${research}" checked`), multiple);
    assert.equal(html.includes(`name="team_id" value="${home}"`), multiple);
  }
  const connect = async (teams: string[] | "all") => {
    const code = (await approveConsent(stack, guest.jar, path, { teams })).searchParams.get("code")!;
    const result = await tokenRequest(stack, { grant_type: "authorization_code", client_id: client.client_id, code, code_verifier: verifier });
    assert.equal(result.status, 200);
    return result.body;
  };
  const one = await connect([home]);
  assert.equal((await callTool(stack, one.access_token, "whoami", {})).team.id, home);
  assert.equal((await data(await guest.call("/console/v2/team"))).team.id, research);
  const all = await connect("all");
  const pending = guest.jar.take(await stack.ingress(path, { headers: { Cookie: guest.jar.header() } }));
  const csrf = /name="csrf_token" value="([^"]+)"/.exec(await pending.text())![1]!;
  const submit = (fields: Record<string, string>) => stack.ingress("/oauth/authorize", {
    method: "POST", headers: { Cookie: guest.jar.header(), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...Object.fromEntries(new URL(path, ORIGIN).searchParams), csrf_token: csrf, decision: "allow", ...fields }).toString(),
  });
  assert.equal((await submit({})).status, 400);
  assert.equal((await submit({ team_id: "unlisted" })).status, 400);
  const third = browser(stack);
  await data(await third.password("signup", "consent-third@example.org"), 201);
  const other = (await data(await third.call("/console/v2/team"))).team.id;
  const invite = await third.invite("consent-member@example.org");
  await data(await guest.call(`/console/auth/invites/${invite.token}/accept`, {}));
  await data(await guest.call("/console/auth/teams/switch", { teamId: research }));
  assert.equal((await submit({ all_teams: "yes" })).status, 403, "a changed roster requires fresh consent");
  // "All" stays frozen at consent. A new subset can exclude a current membership.
  const selected = await connect([home, research]);
  for (const { access_token: access } of [selected, all]) {
    const { teams } = await callTool(stack, access, "list_connected_teams", {});
    assert.deepEqual(teams.map((row: any) => row.teamId).sort(), [home, research].sort());
    for (const teamId of [home, research]) assert.equal((await callTool(stack, access, "whoami", { teamId })).team.id, teamId);
    for (const args of [{}, { teamId: other }]) {
      const reply = await readMcp(await mcpPost(stack, access, { jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "whoami", arguments: args } }));
      assert.equal(reply.error.code, -32602);
    }
    assert.equal((await stack.api(access, "/v2/agents")).status, 401);
  }
  const catalog = await readMcp(await mcpPost(stack, selected.access_token, { jsonrpc: "2.0", id: 3, method: "tools/list" }));
  for (const tool of catalog.result.tools) {
    if (tool.name === "list_connected_teams") continue;
    assert.ok(tool.inputSchema.required.includes("teamId"), tool.name);
    assert.deepEqual(tool.inputSchema.properties.teamId.enum.slice().sort(), [home, research].sort());
  }
  const agentsByTeam = [[home, "personal-agent"], [research, "research-agent"]] as const;
  for (const [teamId, key] of agentsByTeam) {
    await callTool(stack, selected.access_token, "create_default_agent", { teamId, key });
  }
  for (const [teamId, key] of agentsByTeam) {
    const result = await callTool(stack, all.access_token, "list_agents", { teamId, prefix: key });
    assert.deepEqual(result.agents.map((agent: any) => agent.key), [key]);
  }
  const rotated = await tokenRequest(stack, { grant_type: "refresh_token", client_id: client.client_id, refresh_token: all.refresh_token });
  assert.equal(rotated.status, 200);
  assert.equal((await callTool(stack, rotated.body.access_token, "whoami", { teamId: research })).team.id, research);
  const code = (await approveConsent(stack, guest.jar, path)).searchParams.get("code")!;
  const tokens = await tokenRequest(stack, { grant_type: "authorization_code", client_id: client.client_id, code, code_verifier: verifier });
  assert.equal(tokens.status, 200);
  const list = () => mcpPost(stack, tokens.body.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  const agents = () => stack.api(tokens.body.access_token, "/v2/agents");
  assert.equal((await list()).status, 200);
  assert.equal((await agents()).status, 200);
  assert.equal((await admin.call("/console/v2/team/members/" + person, undefined, "DELETE")).status, 204);
  assert.equal((await list()).status, 401);
  assert.equal((await mcpPost(stack, rotated.body.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" })).status, 401);
  assert.equal((await callTool(stack, one.access_token, "whoami", {})).team.id, home);
  assert.equal((await agents()).status, 401);
  const refresh = await tokenRequest(stack, { grant_type: "refresh_token", client_id: client.client_id, refresh_token: tokens.body.refresh_token });
  assert.equal(refresh.status, 400);
  assert.equal(refresh.body.error, "invalid_grant");
  const signedOut = await stack.ingress(path, { headers: { Cookie: guest.jar.header() } });
  assert.equal(signedOut.status, 302);
  assert.equal(new URL(signedOut.headers.get("location")!, ORIGIN).pathname, "/console/sign-in");
  assert.ok(signedOut.headers.getSetCookie().some(c => c.startsWith("cr_console=;")));
});

test("hosted MCP credential consent follows every selected team, including a team outside the active session", async t => {
  const stack = await startOnboardingStack(t, { vars: { TEAMS_ENABLED: "true" } });
  const owner = browser(stack);
  const guest = browser(stack);
  const email = "credential-guest@example.org";
  await data(await owner.password("signup", "credential-owner@example.org"), 201);
  await data(await guest.password("signup", email), 201);
  const { team: { id: home }, you: { accountId } } = await data(await guest.call("/console/v2/team"));
  await verifyPasswordEmail(stack, email);
  const { token } = await owner.invite(email);
  await data(await guest.call(`/console/auth/invites/${token}/accept`, {}));
  const shared = (await data(await guest.call("/console/v2/team"))).team.id;
  const { challenge, verifier } = pkce();
  const url = new URL(await registerConsentRequest(stack), ORIGIN);
  url.searchParams.set("code_challenge", challenge);
  const client_id = url.searchParams.get("client_id")!;
  const scope = "agents mcp credential:write";
  const consent = async (fields: Record<string, string>, requested = scope) => {
    url.searchParams.set("scope", requested);
    const res = guest.jar.take(await stack.ingress(url.pathname + url.search, { headers: { Cookie: guest.jar.header() } }));
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.ok(html.includes('name="allow_credentials" value="yes">'));
    const csrf_token = /name="csrf_token" value="([^"]+)"/.exec(html)![1]!;
    return stack.ingress(url.pathname, {
      method: "POST", headers: { Cookie: guest.jar.header(), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...Object.fromEntries(url.searchParams), csrf_token, decision: "allow", ...fields }).toString(),
    });
  };
  const exchange = async (res: Response) => {
    assert.equal(res.status, 302);
    const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
    const result = await tokenRequest(stack, { grant_type: "authorization_code", client_id, code, code_verifier: verifier });
    assert.equal(result.status, 200);
    return result.body;
  };
  const optIn = { all_teams: "yes", allow_credentials: "yes" };
  assert.equal((await consent(optIn)).status, 403);
  assert.equal((await exchange(await consent({ all_teams: "yes" }))).scope, "agents mcp");
  const single = await exchange(await consent({ team_id: home, allow_credentials: "yes" }));
  assert.equal(single.scope, scope);
  assert.equal((await stack.api(single.access_token, "/v2/credentials")).status, 200);

  await data(await guest.call("/console/auth/teams/switch", { teamId: home }));
  assert.equal((await consent({ team_id: shared, allow_credentials: "yes" })).status, 403);
  const role = (role: string) => owner.call("/console/v2/team/members/" + accountId, { role }, "PATCH");
  await data(await role("admin"));
  assert.equal((await consent(optIn, "credential:read")).status, 400);
  const multi = await exchange(await consent(optIn));
  assert.equal(multi.scope, scope);
  assert.equal((await stack.api(multi.access_token, "/v2/credentials")).status, 401);
  const key = "team-test";
  await callTool(stack, multi.access_token, "credentials_write", { teamId: shared, action: "put_credential", confirm: true,
    key, value: crypto.randomUUID(), envName: "TEAM_TEST", allowedHosts: ["api.example.com"] });
  for (const teamId of [home, shared]) {
    const { credentials } = await callTool(stack, multi.access_token, "credentials_read", { teamId, action: "list_credentials" });
    assert.deepEqual(credentials.map((c: { key: string }) => c.key), teamId === shared ? [key] : []);
  }
  await data(await role("member"));
  assert.equal((await mcpPost(stack, multi.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
  const refresh = await tokenRequest(stack, { grant_type: "refresh_token", client_id, refresh_token: multi.refresh_token });
  assert.equal(refresh.body.error, "invalid_grant");
  assert.equal((await stack.api(single.access_token, "/v2/credentials")).status, 200);
});

test("a founder leaving cuts off legacy grants and unredeemed codes while the other founder stays connected", async t => {
  const { AgentCoreWorld, createTenant } = await import("./helpers/agentcore-harness.ts");
  const { CONSOLE_ACCOUNTS_DO_NAME } = await import("../worker/src/tenant/shared.ts");
  const { sha256Hex } = await import("../worker/src/crypto.ts");
  const world = new AgentCoreWorld();
  t.after(() => world.dispose());
  const h = await world.start({ TEAMS_ENABLED: "true", PUBLIC_HOSTNAMES: "run.camelai.com" });
  const { tenantId } = await createTenant(h, "Legacy team");
  const namespace = await h.mf.getDurableObjectNamespace("TENANT_DO");
  const stub = (id: string) => namespace.get(namespace.idFromName(id)) as unknown as import("../worker/src/tenant-do.ts").TenantDO;
  const dir = stub(CONSOLE_ACCOUNTS_DO_NAME);
  const tenant = stub(tenantId);
  for (const accountId of ["remaining", "departing"]) {
    await dir.saveConsoleAccount({ accountId, tenantId, identityKeys: [] });
    await tenant.applyMember((await dir.getMembership(tenantId, accountId))!);
  }
  const admin = (await tenant.applyMember((await dir.getMembership(tenantId, "remaining"))!)).apiKey!;
  const client = await data(await h.fetch("/oauth/register", { method: "POST", body: JSON.stringify(MCP_CLIENTS.codex) }), 201);
  const { challenge, verifier } = pkce();
  const bucket = await h.mf.getR2Bucket("MEDIA_BUCKET");
  const issueCode = async (accountId?: string, team = tenantId, createdAt = Date.now() - 1_000) => {
    const code = "arc_" + crypto.randomUUID();
    const codeHash = await sha256Hex(code);
    await bucket.put(`oauth/codes/${codeHash}.json`, JSON.stringify({ codeHash, tenantId: team, accountId, clientId: client.client_id,
      clientKind: "codex", clientName: "Codex", redirectUri: MCP_CLIENTS.codex.redirect_uris[0], codeChallenge: challenge,
      scope: "mcp", email: null, login: null, createdAt, expiresAt: Date.now() + 600_000 }));
    return code;
  };
  const exchange = (code: string) => h.fetch("/oauth/token", { method: "POST", body: JSON.stringify({
    grant_type: "authorization_code", client_id: client.client_id, code, code_verifier: verifier }) });
  const unredeemed = await issueCode();
  const legacy = await data(await exchange(await issueCode()));
  const current = await data(await exchange(await issueCode("remaining")));
  const list = (bearer: string) => h.fetch("/mcp", { method: "POST", bearer, headers: { Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
  assert.equal((await list(legacy.access_token)).status, 200);
  const grants = (await bucket.list({ prefix: `oauth/grants/${tenantId}/` })).objects;
  const readGrant = async (key: string) =>
    await (await bucket.get(key))!.json() as { accountId?: string; createdAt: number; usedAt: number; revokedAt: number | null };
  const records = await Promise.all(grants.map(async ({ key }) => ({ key, grant: await readGrant(key) })));
  const legacyRecord = records.find(row => !row.grant.accountId)!;
  assert.equal((await h.fetch("/v2/team/members/departing", { method: "DELETE", bearer: admin })).status, 204);
  assert.ok((await readGrant(legacyRecord.key)).revokedAt);
  // Restore the earlier R2 version to model a missed cleanup. The tenant alone must still refuse it.
  await bucket.put(legacyRecord.key, JSON.stringify(legacyRecord.grant));
  assert.equal((await list(legacy.access_token)).status, 401);
  assert.equal((await list(current.access_token)).status, 200);
  const denied = await exchange(unredeemed);
  assert.equal(denied.status, 400);
  assert.equal((await denied.json<{ error: string }>()).error, "invalid_grant");

  await t.test("a cutoff delivered after code exchange rejects and sweeps the legacy grant", async () => {
    const { sweepTeamOAuthGrants } = await import("../worker/src/oauth.ts");
    const { tenantId: team } = await createTenant(h, "Delayed cutoff");
    const legacyGrantCutoff = Date.now() - 1_000;
    const authorizedAt = legacyGrantCutoff - 1_000;
    const tokens = await data(await exchange(await issueCode(undefined, team, authorizedAt)));
    const [record] = (await bucket.list({ prefix: `oauth/grants/${team}/` })).objects;
    const grant = await readGrant(record!.key);
    assert.equal(grant.createdAt, authorizedAt);
    assert.ok(grant.usedAt > legacyGrantCutoff);
    assert.equal(grant.revokedAt, null);

    const change = { accountId: "departing", role: "removed" as const, rev: 2, legacyGrantCutoff };
    await stub(team).applyMemberWithOAuthCutoffs(change);
    assert.equal((await list(tokens.access_token)).status, 401);
    const env = { MEDIA_BUCKET: bucket } as unknown as import("../worker/src/types.ts").Env;
    await sweepTeamOAuthGrants(env, team, change.accountId, change);
    assert.ok((await readGrant(record!.key)).revokedAt);
  });
});
