import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import {
  cookieJar, ORIGIN, signUpWithProvider, startOnboardingStack, TURNSTILE_PASS, TURNSTILE_PASS_RESET,
  TURNSTILE_PASS_SIGNIN, registerConsentRequest, teamBrowser, type CookieJar, type Stack,
} from "./helpers/onboarding.ts";

type Message = { to: string; text: string };
type Mode = "deliver" | "fail" | "hang";
type Mailbox = { messages: Message[]; attempts: Record<Mode, number>; pending: number };

function mailLink(message: Message | undefined, page: "verify-email" | "reset-password") {
  const href = message?.text.match(/https:\/\/[^\s]+\/console\/(?:verify-email|reset-password)\/[^\s]+/)?.[0];
  assert.ok(href, "expected an account email link");
  const url = new URL(href);
  assert.equal(url.origin, ORIGIN);
  assert.ok(new RegExp("^/console/" + page + "/[A-Za-z0-9_-]{43}$").test(url.pathname), "expected the token page");
  return { url, token: url.pathname.split("/").at(-1)! };
}

async function accountMail(stack: Stack, email: string, page: "verify-email" | "reset-password") {
  const end = Date.now() + 8000;
  for (;;) {
    const res = await stack.admin("/_onboarding/email");
    assert.equal(res.status, 200);
    const { messages } = await res.json<Mailbox>();
    const message = messages.find(m => m.to === email && m.text.includes("/console/" + page + "/"));
    if (message) return { ...mailLink(message, page), text: message.text };
    assert.ok(Date.now() < end, "expected an account email");
    await delay(30);
  }
}

async function recoverUnverifiedSignup(stack: Stack, teams: boolean) {
  const email = "mailbox.owner@example.org";
  const stranger = teamBrowser(stack);
  const owner = teamBrowser(stack);
  const password = crypto.randomUUID();
  const profile = async (browser: typeof owner) => {
    const res = await browser.call("/console/v2/me");
    assert.equal(res.status, 200);
    return res.json<{ tenantId: string; accountId?: string; signIn: string }>();
  };
  assert.equal((await stranger.password("signup", email, { password })).status, 201);
  const original = await profile(stranger);
  assert.match(original.tenantId, /^tnt_/);
  assert.equal(original.signIn, "password");
  assert.ok(stranger.jar.get("cr_signup"));

  const verification = await accountMail(stack, email, "verify-email");
  assert.equal((await owner.call(verification.url.pathname)).status, 200);
  const click = await owner.call("/console/auth/email/verify", { token: verification.token });
  assert.equal(click.status, 200);
  assert.deepEqual(await click.json(), { email, status: "sign_in_required", signedIn: false, sameAccount: false });
  const status = await stranger.call("/console/auth/email");
  assert.equal(status.status, 200);
  assert.equal((await status.json<{ verified: boolean }>()).verified, false);

  const landed = await signUpWithProvider(stack, owner.jar, { provider: "google", id: "mailbox-owner", email });
  assert.equal(landed.url.pathname, "/console/");
  const google = await profile(owner);
  assert.equal(google.signIn, "google");
  assert.match(google.tenantId, /^tnt_/);
  assert.notEqual(google.tenantId, original.tenantId);
  if (teams) assert.ok(original.accountId && google.accountId && google.accountId !== original.accountId);

  const forgot = await owner.call("/console/auth/password/forgot", { email, turnstileToken: TURNSTILE_PASS_RESET });
  assert.equal(forgot.status, 202);
  const recovery = await accountMail(stack, email, "reset-password");
  assert.equal((await owner.call(recovery.url.pathname)).status, 200);
  const reset = await owner.call("/console/auth/password/reset", { token: recovery.token, password: crypto.randomUUID() });
  assert.equal(reset.status, 200);
  assert.deepEqual(await reset.json(), { ok: true, tenant: original.tenantId, next: "/console/" });
  const recovered = await profile(owner);
  assert.equal(recovered.signIn, "password");
  assert.equal(recovered.tenantId, original.tenantId);
  if (teams) assert.equal(recovered.accountId, original.accountId);
  const address = await owner.call("/console/auth/email");
  assert.equal(address.status, 200);
  assert.equal((await address.json<{ verified: boolean }>()).verified, true);
  assert.equal((await stranger.call("/console/v2/me")).status, 401);
  const oldPassword = await teamBrowser(stack).password("password", email, { password });
  assert.equal(oldPassword.status, 401);
  assert.equal((await oldPassword.json<{ error: { code: string } }>()).error.code, "unauthorized");
}

// Open consent before reset, so the POST uses a real outstanding CSRF token and cookie.
async function consentAcrossReset(stack: Stack, jar: CookieJar) {
  const path = await registerConsentRequest(stack);
  const before = jar.take(await stack.ingress(path, { headers: { Cookie: jar.header() } }));
  assert.equal(before.status, 200);
  const csrf = /name="csrf_token"\s+value="([^"]+)"/.exec(await before.text())?.[1];
  assert.ok(csrf);
  const cookie = jar.header();
  return async (fresh: CookieJar) => {
    const form = new URLSearchParams(new URL(path, ORIGIN).search);
    form.set("decision", "allow");
    form.set("csrf_token", csrf);
    for (const res of [
      await stack.ingress(path, { headers: { Cookie: cookie } }),
      await stack.ingress("/oauth/authorize", { method: "POST", headers: { Origin: ORIGIN, Cookie: cookie,
        "Content-Type": "application/x-www-form-urlencoded" }, body: form.toString() }),
    ]) {
      assert.equal(res.status, 302);
      assert.equal(new URL(res.headers.get("location")!, ORIGIN).pathname, "/console/sign-in");
      for (const scope of ["/", "/console"]) {
        assert.ok(res.headers.getSetCookie().some(c => c.startsWith("cr_console=;") && c.includes("Max-Age=0") && c.split("; ").includes("Path=" + scope)));
      }
    }
    const consent = await stack.ingress(path, { headers: { Cookie: fresh.header() } });
    assert.equal(consent.status, 200);
    assert.ok((await consent.text()).includes('name="csrf_token"'));
  };
}

test("onboarding: opt-in gates new password tenants' work until mailbox proof", { timeout: 180_000 }, async t => {
  const stack = await startOnboardingStack(t, { fakeEmail: true, vars: { REQUIRE_NEW_PASSWORD_EMAIL_VERIFICATION: "on" } });
  const browser = teamBrowser(stack);
  const email = "verify-before-run@example.org";
  const signedUp = await browser.password("signup", email);
  assert.equal(signedUp.status, 201, await signedUp.clone().text());
  const mailbox = await accountMail(stack, email, "verify-email");
  const status = await browser.call("/console/auth/email");
  assert.equal(status.status, 200);
  assert.equal((await status.json<{ verified: boolean }>()).verified, false);
  const key = await browser.call("/console/v2/tokens", { name: "verification fixture" });
  assert.equal(key.status, 201, await key.clone().text());
  const { token } = await key.json<{ token: string }>();
  const run = () => stack.api(token, "/v2/runs", { body: { input: "verification smoke" } });
  const refused = await run();
  assert.equal(refused.status, 403, await refused.clone().text());
  assert.match(await refused.text(), /email_verification_required/);

  const created = await stack.api(token, "/v2/agents/verification-smoke", { method: "PUT", body: { instructions: "Reply briefly." } });
  assert.equal(created.status, 201, await created.clone().text());
  const durable = () => stack.api(token, "/v2/agents/verification-smoke/runs", { body: { prompt: "verification smoke", wait: true } });
  const refusedDurable = await durable();
  assert.equal(refusedDurable.status, 403, await refusedDurable.clone().text());
  assert.match(await refusedDurable.text(), /email_verification_required/);

  const verified = await browser.call("/console/auth/email/verify", { token: mailbox.token });
  assert.equal(verified.status, 200, await verified.clone().text());
  assert.equal((await verified.json<{ status: string }>()).status, "verified");
  const after = await run();
  assert.equal(after.status, 200, await after.clone().text());
  assert.match(await after.text(), /luna ok/);
  const afterDurable = await durable();
  assert.equal(afterDurable.status, 200, await afterDurable.clone().text());
  assert.match(await afterDurable.text(), /luna ok/);
});

test("onboarding: password account verification and recovery through the console", { timeout: 180_000 }, async t => {
  // The request host is second so a link built from the default hostname would fail this walk.
  const stack = await startOnboardingStack(t, { fakeEmail: true, vars: { PUBLIC_HOSTNAMES: "agents.camelai.dev,run.camelai.com" } });
  const password = crypto.randomUUID();
  const mailbox = async (mode?: Mode): Promise<Mailbox> => {
    const res = await stack.admin("/_onboarding/email", mode ? { method: "POST", body: { mode } } : {});
    assert.equal(res.status, 200);
    return res.json();
  };
  const waitForMail = async (ready: (state: Mailbox) => boolean = state => state.pending === 0) => {
    const deadline = Date.now() + 8_000;
    for (;;) {
      const state = await mailbox();
      if (ready(state)) return state;
      assert.ok(Date.now() < deadline, "email binding did not reach the expected state");
      await delay(30);
    }
  };
  const call = async (jar: CookieJar, path: string, body?: Record<string, unknown>, ip?: string) =>
    jar.take(await stack.ingress("/console/" + path, {
      method: body ? "POST" : "GET", ip,
      headers: { "X-Agent-Runtime-Console": "1", Origin: ORIGIN, "Content-Type": "application/json", Cookie: jar.header() },
      ...(body && { body: JSON.stringify(body) }),
    }));
  const signup = async (jar: CookieJar, email: string, ip: string) => {
    const res = await call(jar, "auth/signup", { email, password, turnstileToken: TURNSTILE_PASS }, ip);
    assert.equal(res.status, 201);
    const data = await res.json<{ ok: boolean; tenant: string }>();
    assert.deepEqual(data, { ok: true, tenant: data.tenant });
    assert.match(data.tenant, /^tnt_/);
    assert.ok(jar.get("cr_console") && jar.get("cr_signup"));
    return data.tenant;
  };
  const google = async (email: string, id: string, ip: string) => {
    const jar = cookieJar();
    const landed = await signUpWithProvider(stack, jar, { provider: "google", id, email }, undefined, ip);
    assert.equal(landed.url.pathname, "/console/");
    const me = await call(jar, "v2/me");
    assert.equal(me.status, 200);
    return (await me.json<{ tenantId: string }>()).tenantId;
  };

  await t.test("verify, link Google, recover the password and revoke earlier cookies", async () => {
    const email = "password.mail@example.com";
    const jar = cookieJar();
    const tenant = await signup(jar, email, "192.0.2.31");
    const oldCookie = jar.header();
    const signupMail = (await waitForMail()).messages;
    assert.equal(signupMail.length, 1);
    assert.ok(signupMail[0]?.to === email);
    const verification = mailLink(signupMail[0], "verify-email");
    const status = async () => {
      const res = await call(jar, "auth/email");
      assert.equal(res.status, 200);
      return res.json<{ sentAt: number; verified: boolean }>();
    };
    const unverified = await status();
    assert.ok(unverified.sentAt > 0);
    assert.deepEqual(unverified, { email, method: "password", canSend: true, verified: false, sentAt: unverified.sentAt });
    const resend = await call(jar, "auth/email/verify/resend", {});
    assert.equal(resend.status, 429);
    const limited = (await resend.json<{ error: { code: string; retryAfterSeconds: number } }>()).error;
    assert.equal(limited.code, "auth_rate_limited");
    assert.ok(limited.retryAfterSeconds > 0 && limited.retryAfterSeconds <= 60);

    assert.equal((await teamBrowser(stack, jar).call(verification.url.pathname)).status, 200);
    const verified = await call(jar, "auth/email/verify", { token: verification.token });
    assert.equal(verified.status, 200);
    assert.deepEqual(await verified.json(), { status: "verified", email, signedIn: true, sameAccount: true });
    assert.deepEqual(await status(), { email, method: "password", canSend: false, verified: true, sentAt: unverified.sentAt });
    const already = await call(jar, "auth/email/verify/resend", {});
    assert.equal(already.status, 409);
    assert.equal((await already.json<{ error: { code: string } }>()).error.code, "email_already_verified");
    assert.equal(await google(email, "verified-mail", "192.0.2.32"), tenant);

    const googleOnly = "provider.mail@example.com";
    await google(googleOnly, "provider-mail", "192.0.2.33");
    const unknown = "unknown.mail@example.com";
    const next = "/console/settings?section=account&tab=email";
    const recoveryJar = cookieJar();
    for (const address of [email, unknown, googleOnly]) {
      const forgot = await call(recoveryJar, "auth/password/forgot", { email: address, turnstileToken: TURNSTILE_PASS_RESET, next });
      assert.equal(forgot.status, 202);
      assert.deepEqual(await forgot.json(), { ok: true });
    }
    const mail = (await waitForMail()).messages.slice(signupMail.length);
    assert.equal(mail.length, 2);
    assert.ok(!mail.some(m => m.to === unknown));
    const note = mail.find(m => m.to === googleOnly);
    assert.ok(note?.text.includes("Google") && note.text.includes(ORIGIN + "/console/sign-in") && !note.text.includes("reset-password/"));
    const reset = mailLink(mail.find(m => m.to === email), "reset-password");
    assert.equal(reset.url.searchParams.get("next"), next);
    assert.equal((await stack.ingress(reset.url.pathname + reset.url.search)).status, 200);
    const check = await call(recoveryJar, "auth/password/reset/check", { token: reset.token });
    assert.equal(check.status, 200);
    const checked = await check.json<{ status: string; email: string; expiresAt: number }>();
    assert.ok(checked.status === "valid" && checked.email === email && checked.expiresAt > Date.now());
    const freshPassword = crypto.randomUUID();
    const checkConsent = await consentAcrossReset(stack, jar);
    const recovered = await call(recoveryJar, "auth/password/reset", { token: reset.token, password: freshPassword, next: reset.url.searchParams.get("next") });
    assert.equal(recovered.status, 200);
    assert.deepEqual(await recovered.json(), { ok: true, tenant, next });
    assert.ok(recoveryJar.get("cr_console"));
    await checkConsent(recoveryJar);
    const me = await call(recoveryJar, "v2/me");
    assert.equal(me.status, 200);
    assert.equal((await me.json<{ tenantId: string }>()).tenantId, tenant);
    const revoked = await stack.ingress("/console/v2/me", { headers: { Cookie: oldCookie } });
    assert.equal(revoked.status, 401);
    for (const [candidate, expected] of [[password, 401], [freshPassword, 200]] as const) {
      const login = await call(cookieJar(), "auth/password", { email, password: candidate, turnstileToken: TURNSTILE_PASS_SIGNIN });
      assert.equal(login.status, expected);
    }
  });

  await t.test("failed and hanging deliveries leave signup responsive, and an unverified address stays separate", async () => {
    for (const mode of ["fail", "hang"] as const) {
      const email = mode + ".mail@example.com";
      const jar = cookieJar();
      const before = await mailbox(mode);
      try {
        const start = performance.now();
        const tenant = await signup(jar, email, mode === "fail" ? "192.0.2.34" : "192.0.2.35");
        assert.ok(performance.now() - start < 8_000, "signup must return before the email timeout");
        const observed = await waitForMail(state => state.attempts[mode] > before.attempts[mode]);
        assert.equal(observed.messages.length, before.messages.length);
        if (mode === "hang") assert.ok(observed.pending > 0, "signup returned while delivery was held");
        if (mode === "fail") assert.notEqual(await google(email, "unverified-mail", "192.0.2.36"), tenant);
      } finally {
        await mailbox("deliver");
      }
      await waitForMail();
    }
  });
  await t.test("a second browser verifies with its session or with the password on the link page", async () => {
    for (const proof of ["session", "password"]) {
      const email = proof + ".browser@example.org";
      const tenant = await signup(cookieJar(), email, proof === "session" ? "192.0.2.37" : "192.0.2.38");
      const browser = teamBrowser(stack);
      if (proof === "session") {
        const login = await browser.password("password", email, { password });
        assert.equal(login.status, 200);
        assert.equal((await login.json<{ tenant: string }>()).tenant, tenant);
        assert.ok(browser.jar.get("cr_console"));
      }
      assert.ok(!browser.jar.get("cr_signup"));
      const { token, url } = await accountMail(stack, email, "verify-email");
      assert.equal((await browser.call(url.pathname)).status, 200);
      if (proof === "password") {
        const unbound = await browser.call("/console/auth/email/verify", { token });
        assert.equal(unbound.status, 200);
        assert.deepEqual(await unbound.json(), { email, status: "sign_in_required", signedIn: false, sameAccount: false });
      }
      const verified = await browser.call("/console/auth/email/verify", proof === "session" ? { token } : { token, password });
      assert.equal(verified.status, 200);
      assert.deepEqual(await verified.json(), { email, status: "verified", signedIn: proof === "session", sameAccount: proof === "session" });
    }
  });
  await t.test("a mailbox owner's click leaves Google separate until password recovery", () => recoverUnverifiedSignup(stack, false));
  assert.equal(stack.unexpectedOutbound.length, 0);
});

test("onboarding: invited password accounts verify and recover through real email and browser sessions", { timeout: 180_000 }, async t => {
  const stack = await startOnboardingStack(t, { fakeEmail: true, vars: {
    TEAMS_ENABLED: "true", SIGNUP_IP_LIMIT: "10", SIGNIN_ACCOUNT_LIMIT: "1",
  } });
  const owner = teamBrowser(stack);
  const teamName = "Research";
  const inviterName = "Avery";
  const signup = await owner.password("signup", "owner.mail@example.org", { name: inviterName });
  assert.equal(signup.status, 201);
  const { tenant: teamId } = await signup.json<{ tenant: string }>();
  assert.equal((await owner.call("/console/v2/team", { name: teamName }, "PATCH")).status, 200);

  const invitedSignup = async (email: string) => {
    const browser = teamBrowser(stack);
    const { token } = await owner.invite(email);
    const password = crypto.randomUUID();
    const res = await browser.password("signup", email, { teamInvite: token, password });
    assert.equal(res.status, 201);
    const result = await res.json<{ pendingVerification: boolean; accountId?: string }>();
    assert.ok(result.pendingVerification && !("accountId" in result) && !("signupAccountId" in result));
    assert.ok(!browser.jar.get("cr_console") && browser.jar.get("cr_signup"));
    const verification = await accountMail(stack, email, "verify-email");
    assert.ok(verification.text.includes(teamName) && verification.text.includes(inviterName));
    return { browser, password, verification };
  };
  type Browser = ReturnType<typeof teamBrowser>;
  const verify = async (browser: Browser, token: string, password?: string) =>
    browser.call("/console/auth/email/verify", { token, password });
  const joined = async (res: Response, browser: Browser) => {
    assert.equal(res.status, 200);
    const data = await res.json<{ signedIn: boolean; status: string; joined: { teamId: string; teamName: string };
      next: string; invite: { teamName: string; inviterName: string } }>();
    assert.equal(data.status, "verified");
    assert.ok(data.signedIn && data.joined.teamId === teamId && data.joined.teamName === teamName);
    assert.deepEqual(data.invite, { teamName, inviterName });
    assert.equal(data.next, "/console/?joined=" + teamId);
    assert.ok(browser.jar.get("cr_console") && !browser.jar.get("cr_signup"));
    const me = await browser.call("/console/v2/me");
    assert.equal(me.status, 200);
    const profile = await me.json<{ accountId: string; tenantId: string }>();
    assert.ok(profile.accountId && profile.tenantId === teamId);
  };
  const requiresPassword = async (browser: Browser, email: string, verification: Awaited<ReturnType<typeof accountMail>>) => {
    assert.equal((await browser.call(verification.url.pathname)).status, 200);
    const res = await verify(browser, verification.token);
    assert.equal(res.status, 200);
    const result = await res.json<{ status: string; signedIn: boolean; sameAccount: boolean; email: string; invite: unknown }>();
    assert.ok(result.status === "sign_in_required" && result.email === email && !result.signedIn && !result.sameAccount);
    assert.deepEqual(result.invite, { teamName, inviterName });
    assert.ok(!browser.jar.get("cr_console"));
  };
  const refusedSignIn = async (browser: Browser, email: string, password: string) => {
    const res = await browser.password("password", email, { password });
    assert.equal(res.status, 403);
    assert.equal((await res.json<{ error: { code: string } }>()).error.code, "team_invite_email_unverified");
    assert.ok(!browser.jar.get("cr_console") && browser.jar.get("cr_signup"));
  };
  const reset = async (browser: Browser, email: string, password: string) => {
    const forgot = await browser.call("/console/auth/password/forgot", { email, turnstileToken: TURNSTILE_PASS_RESET });
    assert.equal(forgot.status, 202);
    const { token } = await accountMail(stack, email, "reset-password");
    const res = await browser.call("/console/auth/password/reset", { token, password, next: "/console/account" });
    assert.equal(res.status, 200);
    assert.ok(browser.jar.get("cr_console"));
    return res.json<{ ok: boolean; tenant: string; next: string }>();
  };

  await t.test("the signup browser can verify and join", async () => {
    const { browser, verification } = await invitedSignup("signup.browser@example.org");
    assert.equal((await browser.call(verification.url.pathname)).status, 200);
    await joined(await verify(browser, verification.token), browser);
  });

  await t.test("a fresh browser can verify and join after signing in with the invite password", async () => {
    const email = "signin.browser@example.org";
    const { password, verification } = await invitedSignup(email);
    const browser = teamBrowser(stack);
    await refusedSignIn(browser, email, password);
    await joined(await verify(browser, verification.token), browser);
  });

  await t.test("a second browser needs the password, with the sign-in failure limit", async () => {
    const email = "second.browser@example.org";
    const { password, browser, verification } = await invitedSignup(email);
    const other = teamBrowser(stack);
    await requiresPassword(other, email, verification);
    await refusedSignIn(browser, email, password);
    const wrong = await verify(other, verification.token, crypto.randomUUID());
    assert.equal(wrong.status, 401);
    assert.deepEqual(await wrong.json(), { error: { code: "unauthorized", message: "Wrong password" } });
    const limited = await verify(other, verification.token, "x".repeat(257));
    assert.equal(limited.status, 429);
    const { error } = await limited.json<{ error: { code: string; retryAfterSeconds: number } }>();
    assert.ok(error.code === "auth_rate_limited" && error.retryAfterSeconds > 0);
    await joined(await verify(other, verification.token, password), other);
  });

  await t.test("the mailbox owner can replace the signup password and join from a fresh browser", async () => {
    const email = "recover.invite@example.org";
    const signup = await invitedSignup(email);
    const recovery = teamBrowser(stack);
    await requiresPassword(recovery, email, signup.verification);
    await refusedSignIn(signup.browser, email, signup.password);
    const fresh = crypto.randomUUID();
    const recovered = await reset(recovery, email, fresh);
    assert.deepEqual(recovered, { ok: true, tenant: teamId, next: "/console/?joined=" + teamId });
    assert.equal((await recovery.call("/console/v2/me")).status, 200);
    assert.equal((await signup.browser.password("password", email, { password: signup.password })).status, 401);
    assert.ok(!signup.browser.jar.get("cr_console"));
    assert.equal((await signup.browser.call("/console/v2/me")).status, 401);
    assert.equal((await teamBrowser(stack).password("password", email, { password: fresh })).status, 200);
  });

  await t.test("reset ends both team sessions and their pending consent, preserving the other member", async () => {
    const email = "two.teams@example.org";
    const { browser: first, password, verification } = await invitedSignup(email);
    await joined(await verify(first, verification.token), first);
    const secondOwner = teamBrowser(stack);
    assert.equal((await secondOwner.password("signup", "second.owner@example.org")).status, 201);
    const second = teamBrowser(stack);
    assert.equal((await second.password("password", email, { password })).status, 200);
    const { token } = await secondOwner.invite(email);
    assert.equal((await second.call("/console/auth/invites/" + token + "/accept", {})).status, 200);
    const currentTeam = async (browser: Browser) => {
      const res = await browser.call("/console/v2/me");
      assert.equal(res.status, 200);
      return (await res.json<{ tenantId: string }>()).tenantId;
    };
    const secondId = await currentTeam(secondOwner);
    assert.notEqual(teamId, secondId);
    assert.equal(await currentTeam(first), teamId);
    assert.equal(await currentTeam(second), secondId);
    const checkConsent = await consentAcrossReset(stack, second.jar);
    const recovery = teamBrowser(stack);
    const recovered = await reset(recovery, email, crypto.randomUUID());
    assert.deepEqual(recovered, { ok: true, tenant: secondId, next: "/console/account" });
    await checkConsent(recovery.jar);
    assert.equal(await currentTeam(owner), teamId);
    assert.equal(await currentTeam(secondOwner), secondId);
    assert.equal(await currentTeam(recovery), secondId);
    for (const old of [first, second]) {
      assert.equal((await old.call("/console/v2/team")).status, 401);
      const res = await old.call("/console/v2/me");
      assert.equal(res.status, 401);
      assert.ok(!old.jar.get("cr_console"));
    }
  });
  await t.test("a mailbox owner's Google account stays separate from the unverified team admin", () => recoverUnverifiedSignup(stack, true));

  await t.test("changing a password in a shared team keeps that browser and signs out older browsers in both teams", async () => {
    const email = "change.browser@example.org";
    const currentPassword = crypto.randomUUID();
    const password = crypto.randomUUID();
    const personal = teamBrowser(stack);
    const changing = teamBrowser(stack);
    const shared = teamBrowser(stack);
    assert.equal((await personal.password("signup", email, { password: currentPassword })).status, 201);
    const verification = await accountMail(stack, email, "verify-email");
    assert.equal((await verify(personal, verification.token)).status, 200);
    assert.equal((await changing.password("password", email, { password: currentPassword })).status, 200);
    const { token } = await owner.invite(email);
    assert.equal((await changing.call("/console/auth/invites/" + token + "/accept", {})).status, 200);
    assert.equal((await shared.password("password", email, { password: currentPassword })).status, 200);
    const team = async (browser: Browser) => {
      const me = await browser.call("/console/v2/me");
      assert.equal(me.status, 200);
      return (await me.json<{ tenantId: string }>()).tenantId;
    };
    assert.notEqual(await team(personal), teamId);
    assert.equal(await team(shared), teamId);
    const changed = await changing.call("/console/auth/password/change", { currentPassword, password });
    assert.equal(changed.status, 200);
    assert.deepEqual(await changed.json(), { ok: true });
    assert.equal(await team(changing), teamId);
    assert.equal(await team(owner), teamId);
    for (const old of [personal, shared]) {
      assert.equal((await old.call("/console/auth/teams")).status, 401);
      assert.equal((await old.call("/console/v2/me")).status, 401);
      assert.ok(!old.jar.get("cr_console"));
    }
    assert.equal((await personal.password("password", email, { password: currentPassword })).status, 401);
    assert.equal((await personal.password("password", email, { password })).status, 200);
  });
  assert.equal(stack.unexpectedOutbound.length, 0);
});
