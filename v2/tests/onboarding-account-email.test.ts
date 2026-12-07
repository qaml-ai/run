import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import {
  cookieJar, ORIGIN, signUpWithProvider, startOnboardingStack, TURNSTILE_PASS, TURNSTILE_PASS_RESET,
  TURNSTILE_PASS_SIGNIN, type CookieJar,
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
    assert.ok(jar.get("cr_console"));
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

    assert.equal((await stack.ingress(verification.url.pathname)).status, 200);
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
    const recovered = await call(recoveryJar, "auth/password/reset", { token: reset.token, password: freshPassword, next: reset.url.searchParams.get("next") });
    assert.equal(recovered.status, 200);
    assert.deepEqual(await recovered.json(), { ok: true, tenant, next });
    assert.ok(recoveryJar.get("cr_console"));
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
  assert.equal(stack.unexpectedOutbound.length, 0);
});
