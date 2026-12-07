import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { limitEmailRedemption, limitEmailRequest, limitEmailRequestIp, takeEmailCapacity } from "../worker/src/account-email/limits.ts";
import { accountForInvite, joinOnVerified, pendingInviteFor } from "../worker/src/account-email/teams.ts";
import { newEmailToken, TOKEN_TTL_MS } from "../worker/src/account-email/tokens.ts";
import { apiError } from "../worker/src/lib/error-codes.ts";
import type { Env } from "../worker/src/types.ts";

test("verification maps Teams sessions, ended invites, capacity errors and older objects", async t => {
  const env = {} as Env;
  const events: string[] = [];
  t.mock.method(console, "log", (line: string) => events.push(line));
  const member = { accountId: "account", tenantId: "team", apiKey: crypto.randomUUID() };
  const join = (accept: NonNullable<Parameters<typeof joinOnVerified>[2]>) => joinOnVerified(env, member.accountId, accept);
  const joined = await join(async () => ({ status: "joined", tenantId: member.tenantId, session: { ...member, team: { name: "Team" } } }));
  assert.ok(joined.status === "joined" && joined.teamId === member.tenantId && joined.teamName === "Team");
  assert.deepEqual(Object.keys(joined.session).sort(), ["accountId", "apiKey", "tenantId"]);
  assert.ok(joined.session.accountId === member.accountId && joined.session.tenantId === member.tenantId && joined.session.apiKey === member.apiKey);
  for (const status of ["none", "expired", "revoked", "accepted", "not_found"] as const) {
    assert.deepEqual(await join(async () => ({ status })), { status });
  }
  for (const code of ["team_full", "team_membership_limit"] as const) {
    assert.deepEqual(await join(async () => { throw apiError(code, code); }), { status: code });
  }
  assert.deepEqual(await join(async () => ({ status: "unverified" })), { status: "none" });
  const missing = () => { throw new Error('RPC receiver does not implement the method "lookupInvite"'); };
  assert.equal(await pendingInviteFor(env, member.accountId, missing), null);
  assert.equal(await accountForInvite(env, "invite", missing), null);
  assert.deepEqual(await join(async () => { throw apiError("do_update_pending", "update"); }), { status: "none" });
  assert.equal(events.filter(line => line.includes('"result":"upgrade_pending"')).length, 3);
  assert.equal(events.filter(line => line.includes('"result":"unverified"')).length, 1);
  await assert.rejects(join(async () => { throw apiError("unauthorized", "unauthorized"); }), { code: "unauthorized" });
});

test("the pending invite supplies the names and only its current token resolves the password account", async () => {
  const env = { TENANT_DO: { idFromName: (id: string) => id, get: (id: string) => ({
    getProfile: async () => id === "team" ? { name: "Team" } : null,
  }) } } as unknown as Env;
  const email = "invited@example.com";
  const token = crypto.randomUUID();
  const invite = { status: "valid" as const, tenantId: "team", email, inviter: { name: "Inviter" } };
  const directory = () => ({
    lookupInvite: async () => invite,
    lookupAccountEmail: async (address: string) => address === email
      ? { kind: "password" as const, accountId: "account", verified: false } : { kind: "none" as const },
    pendingPasswordInviteToken: async (id: string) => id === "account" ? token : null,
  });
  assert.deepEqual(await pendingInviteFor(env, "account", directory), { teamName: "Team", inviterName: "Inviter" });
  assert.equal(await pendingInviteFor(env, "other", directory), null);
  const account = await accountForInvite(env, token, directory);
  assert.ok(account?.accountId === "account" && account.email === email);
  assert.equal(await accountForInvite(env, "another-invite-for-the-same-address", directory), null);
  assert.equal(await accountForInvite(env, token, () => ({ ...directory(), lookupInvite: async () => ({ status: "revoked" }) })), null);
});

test("account email rolling limits include normalized addresses, IPv6 prefixes and one global bucket", async t => {
  const events: string[] = [];
  t.mock.method(console, "log", (line: string) => events.push(line));
  let now = 0;
  const windows = new Map<string, number[]>();
  const env = { SIGNUP_GUARD_DO: { getByName(key: string) {
    return { take(limit: number, ms: number) {
      const times = (windows.get(key) ?? []).filter(time => time > now);
      windows.set(key, times);
      if (times.length >= limit) return { allowed: false, retryAfter: Math.ceil((times[0]! - now) / 1000) };
      times.push(now + ms);
      return { allowed: true, retryAfter: 0 };
    } };
  } } } as unknown as Env;
  for (const purpose of ["verify", "reset"] as const) {
    now = 0;
    const email = "limits@example.com";
    await limitEmailRequest(env, purpose, email);
    await assert.rejects(limitEmailRequest(env, purpose, email.toUpperCase()), { code: "auth_rate_limited", retryAfterSeconds: 60 });
    for (let i = 1; i < 5; i++) { now += 60_000; await limitEmailRequest(env, purpose, email); }
    now += 60_000;
    await assert.rejects(limitEmailRequest(env, purpose, email), { retryAfterSeconds: 55 * 60 });
    now = 3_600_000;
    for (let i = 0; i < 5; i++) { await limitEmailRequest(env, purpose, email); now += 60_000; }
    now = 2 * 3_600_000;
    await assert.rejects(limitEmailRequest(env, purpose, email), { retryAfterSeconds: 22 * 3600 });
  }
  for (let i = 0; i < 20; i++) await limitEmailRequestIp(env, "2001:db8::1");
  await assert.rejects(limitEmailRequestIp(env, "2001:db8::2"), { retryAfterSeconds: 3600 });
  for (let i = 0; i < 60; i++) await limitEmailRedemption(env, "2001:db8::1");
  await assert.rejects(limitEmailRedemption(env, "2001:db8::2"), { retryAfterSeconds: 900 });
  for (let i = 0; i < 1000; i++) assert.ok(await takeEmailCapacity(env));
  assert.equal(await takeEmailCapacity(env), false);
  assert.equal(events.filter(line => line.includes("account_email_cap_reached")).length, 1);
  assert.equal(await takeEmailCapacity({ ...env, AUTH_RATE_LIMIT_ENABLED: "false" }), false);
  now += 86_400_000;
  assert.equal(await takeEmailCapacity(env), true);
  t.mock.method(console, "error", () => {});
  assert.equal(await takeEmailCapacity({ AUTH_RATE_LIMIT_ENABLED: "false" } as Env), true);
});

type Session = { email: string; apiKey: string; tenantId: string; name?: string; login?: string };
type Mail = { to: string; text: string; tag: string };

test("account verification and recovery in workerd", { timeout: 180_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "account-email-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  const adminKey = crypto.randomUUID();
  writeFileSync(config, JSON.stringify({
    name: "account-email-test", main: fileURLToPath(new URL("./fixtures/account-email-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05", compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: adminKey, VAULT_SECRET: crypto.randomUUID(), EMAIL_OUTBOX: "memory",
      PUBLIC_HOSTNAMES: "primary.test,signup.test", AUTH_RATE_LIMIT_ENABLED: "false" },
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" },
      { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
    ] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "SignupGuardDO"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false } });
  t.after(() => worker.dispose());
  const origin = "https://worker.internal.test";
  const base = "/v2/admin/console/";
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    worker.fetch(origin + path, { method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Key": adminKey, ...headers }, body: JSON.stringify(body) });
  const admin = (path: string, body: unknown, headers = {}) => post(base + path, body, headers);
  const route = (path: string, body: unknown, headers = {}) => admin("account-email/" + path, body, headers);
  const ok = async <T>(response: ReturnType<typeof worker.fetch>, status = 200) => {
    const res = await response;
    // Never print the response body: successful sign-ins and captured mail contain credentials.
    assert.equal(res.status, status);
    return res.json() as Promise<T>;
  };
  const outbox = async () => (await ok<{ messages: Mail[] }>(worker.fetch(origin + "/v2/admin/email/outbox", { headers: { "X-Admin-Key": adminKey } }))).messages;
  const tokenFrom = async (email: string, purpose: "verify" | "reset", host = "primary.test") => {
    const msg = (await outbox()).filter(m => m.to === email && m.tag === "account_" + purpose).at(-1);
    assert.ok(msg, "expected an email for the requested purpose");
    const match = msg.text.match(/https:\/\/([^/]+)\/console\/(verify-email|reset-password)\/([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/);
    assert.ok(match, "expected a token link");
    assert.equal(match[1], host);
    assert.equal(match[2], purpose === "verify" ? "verify-email" : "reset-password");
    return match[3]!;
  };
  const password = crypto.randomUUID();
  const signup = (email: string, body = {}, headers = {}) => ok<Session>(admin("password-signup", { email, password, ...body }, headers), 201);
  const oauth = (email: string, provider = "google") => ok<Session & { created: boolean }>(admin("oauth-login", { email, provider, externalId: provider + email, emailVerified: true }));
  const guards = { "x-test-auth-guards": "1" };
  const authContext = { ip: "2001:db8::1", hostname: "signup.test" };
  const me = (apiKey: string) => worker.fetch(origin + "/v2/me", { headers: { Authorization: "Bearer " + apiKey } });
  const abuse = (tenantId: string) => ok<{ verified: boolean; provider: string }>(worker.fetch(origin + "/_test/tenant/" + tenantId));
  const verify = (token: string, session = {}) => ok<{ status: string; signedIn: boolean; sameAccount: boolean }>(route("verify", { token, ...session }));
  const forgot = (email: string) => ok(route("forgot", { email }), 202);

  await t.test("signup, send failure, signed-in resends, status, verifying and linking", async () => {
    assert.equal((await admin("auth-config", {}).then(r => r.json()) as { passwordReset: boolean }).passwordReset, true);
    const failed = await signup("send-fail@example.com", {}, { "x-test-fail-send": "1" });
    assert.equal((await me(failed.apiKey)).status, 200);
    assert.ok(!(await outbox()).some(m => m.to === failed.email));
    assert.equal((await ok<{ passwordReset: boolean }>(admin("auth-config", {}, { "x-test-no-email": "1" }))).passwordReset, false);
    const off = await signup("no-email@example.com", {}, { "x-test-no-email": "1" });
    assert.equal((await ok<{ sentAt: number | null }>(route("status", off))).sentAt, null);
    const person = await signup("signup@example.com", { authContext, turnstileToken: "valid-signup" }, guards);
    const first = await tokenFrom(person.email, "verify", "signup.test");
    const status = await ok<{ verified: boolean; sentAt: number; method: string; canSend: boolean }>(route("status", person));
    assert.ok(status.sentAt > 0 && status.method === "password" && status.canSend && !status.verified);
    const retry = await ok<{ error: { code: string; retryAfterSeconds: number } }>(route("resend", { ...person, authContext }, guards), 429);
    assert.equal(retry.error.code, "auth_rate_limited");
    assert.ok(retry.error.retryAfterSeconds > 0 && retry.error.retryAfterSeconds <= 60);
    assert.equal((await route("resend", { ...person, apiKey: "invalid" })).status, 401);
    assert.equal((await route("status", { ...person, tenantId: failed.tenantId })).status, 404);
    assert.deepEqual(await ok(route("resend", { ...person, authContext: { hostname: "unlisted.test" } }), 202), { sent: true, email: person.email });
    const latest = await tokenFrom(person.email, "verify");
    assert.deepEqual(await ok(post("/_test/log-check", [first, latest, password, person.email, failed.email])), {
      leaked: false, recordedSend: true, recordedFailure: true,
    });
    assert.equal((await verify(first)).status, "replaced");
    const result = await verify(latest, person);
    assert.ok(result.status === "verified" && result.sameAccount && result.signedIn);
    assert.equal((await verify(latest)).status, "already_verified");
    assert.equal((await verify(first)).status, "already_verified");
    assert.equal((await verify("bad")).status, "invalid");
    assert.equal((await abuse(person.tenantId)).verified, true);
    assert.equal((await ok<{ error: { code: string } }>(route("resend", person, guards), 409)).error.code, "email_already_verified");
    const linked = await oauth(person.email);
    assert.equal(linked.tenantId, person.tenantId);
    assert.equal(linked.created, false);
    const github = await ok<Session>(admin("oauth-login", {
      email: "different-primary@example.com", emailVerified: true, verifiedEmails: [person.email],
      provider: "github", externalId: "verified-secondary",
    }));
    assert.equal(github.tenantId, person.tenantId);
    const split = await signup("split@example.com");
    const separate = await oauth(split.email);
    assert.notEqual(separate.tenantId, split.tenantId);
    assert.equal((await verify(await tokenFrom(split.email, "verify"))).status, "verified");
    assert.equal((await oauth(split.email)).tenantId, separate.tenantId);
  });

  await t.test("signup answers with delivery held and transient errors use the two backoffs", async () => {
    const held = await admin("password-signup", { email: "held@example.com", password }, { "x-test-mail-delivery": "held" });
    assert.equal(held.status, 201);
    assert.equal(JSON.parse(held.headers.get("x-test-attempts")!).length, 1);
    const retry = await admin("password-signup", { email: "retry@example.com", password }, { "x-test-mail-delivery": "transient" });
    assert.equal(retry.status, 201);
    const attempts = JSON.parse(retry.headers.get("x-test-attempts")!) as number[];
    assert.equal(attempts.length, 3);
    assert.ok(attempts[1]! - attempts[0]! >= 1000 && attempts[2]! - attempts[1]! >= 3000);
  });

  await t.test("signed-out resend and forgot responses, OAuth notices, unknown address limits and Turnstile", async () => {
    const person = await signup("recover@example.com");
    const provider = await oauth("oauth@example.com");
    await oauth(provider.email, "github");
    const unknown = "no-such-person@example.com";
    const before = (await outbox()).length;
    for (const email of [unknown, person.email, provider.email, "signup@example.com"]) {
      assert.deepEqual(await ok(route("resend", { email }), 202), { sent: true });
    }
    assert.deepEqual((await outbox()).slice(before).map(m => m.tag), ["account_verify"]);
    const count = (await outbox()).length;
    for (const email of [unknown, person.email, provider.email]) assert.deepEqual(await forgot(email), { ok: true });
    const messages = (await outbox()).slice(count);
    assert.deepEqual(messages.map(m => m.tag), ["account_reset", "account_reset_oauth"]);
    assert.ok(["Google", "GitHub", "https://primary.test/console/sign-in"].every(word => messages[1]!.text.includes(word)));
    for (const email of ["bad", "a@.example.com"]) assert.equal((await route("forgot", { email })).status, 400);
    for (const path of ["forgot", "resend"]) {
      const email = path + "-guards@example.com";
      assert.equal((await route(path, { email, authContext, turnstileToken: "valid-signup" }, guards)).status, 403);
      assert.equal((await route(path, { email, authContext }, guards)).status, 403);
      const valid = { email, authContext, turnstileToken: path === "forgot" ? "valid-password_reset" : "valid-verify_resend" };
      assert.equal((await route(path, valid, guards)).status, 202);
      assert.equal((await route(path, valid, guards)).status, 429);
    }
  });

  await t.test("challenge refusals still count against the request IP", async () => {
    const body = { email: "ip-guard@example.com", authContext: { ip: "192.0.2.17", hostname: "signup.test" } };
    for (let i = 0; i < 20; i++) assert.equal((await route(i % 2 ? "resend" : "forgot", body, guards)).status, 403);
    assert.equal((await route("forgot", body, guards)).status, 429);
  });

  await t.test("signed-out invite resend skips Turnstile, counts the IP and sends nothing for an unmatched invite", async () => {
    const person = await signup("invite-resend@example.com");
    const body = { teamInvite: crypto.randomUUID(), authContext: { ip: "192.0.2.19", hostname: "signup.test" } };
    const before = (await outbox()).length;
    for (let i = 0; i < 20; i++) {
      assert.deepEqual(await ok(route("resend", i === 0 ? { ...body, email: person.email } : body, guards), 202), { sent: true });
    }
    assert.equal((await route("resend", body, guards)).status, 429);
    assert.equal((await outbox()).length, before);
  });

  await t.test("only console destinations enter reset emails", async () => {
    const { email } = await signup("next-path@example.com");
    const consolePath = "/console/agents?tab=all&sort=name#recent";
    for (const next of [consolePath, "https://outside.test/console/", "/console/../ops", "/ops/", "/console/\ud800"]) {
      await ok(route("forgot", { email, next }), 202);
      const message = (await outbox()).at(-1);
      const link = message?.text.match(/https:\/\/[^\s]+\/console\/reset-password\/[^\s]+/)?.[0];
      assert.ok(link);
      assert.equal(new URL(link).search, next === consolePath ? "?next=" + encodeURIComponent(next) : "");
    }
  });

  await t.test("reset verifies the address, changes the password and replaces only console credentials", async () => {
    const person = await signup("reset@example.com");
    const named = await ok<{ token: string }>(worker.fetch(origin + "/v2/tokens", { method: "POST",
      headers: { Authorization: "Bearer " + person.apiKey, "Content-Type": "application/json" }, body: JSON.stringify({ name: "default" }) }), 201);
    await forgot(person.email);
    const first = await tokenFrom(person.email, "reset");
    await forgot(person.email);
    const token = await tokenFrom(person.email, "reset");
    const check = (value: string) => ok<{ status: string; email?: string; expiresAt?: number }>(route("reset-check", { token: value }));
    assert.equal((await check(first)).status, "replaced");
    assert.equal((await check(await tokenFrom(person.email, "verify"))).status, "invalid");
    const valid = await check(token);
    assert.ok(valid.status === "valid" && valid.email === person.email && valid.expiresAt! > Date.now());
    const fresh = crypto.randomUUID();
    for (const invalid of ["1234567", "a".repeat(257)]) assert.equal((await route("reset", { token, password: invalid })).status, 400);
    assert.equal((await route("reset", { token: first, password: fresh })).status, 410);
    assert.equal((await route("reset", { token: "bad", password: fresh })).status, 404);
    const session = await ok<Session>(route("reset", { token, password: fresh }));
    assert.deepEqual(Object.keys(session).sort(), ["apiKey", "email", "login", "name", "tenantId"]);
    assert.equal(session.tenantId, person.tenantId);
    assert.equal((await me(person.apiKey)).status, 401);
    assert.equal((await me(session.apiKey)).status, 200);
    assert.equal((await me(named.token)).status, 200);
    assert.equal((await check(token)).status, "used");
    assert.equal((await route("reset", { token, password: fresh })).status, 410);
    assert.equal((await admin("password-login", { email: person.email, password })).status, 401);
    const login = await ok<Session>(admin("password-login", { email: person.email, password: fresh }));
    assert.ok(login.apiKey === session.apiKey);
    assert.equal((await abuse(person.tenantId)).verified, true);
    assert.equal((await abuse(person.tenantId)).provider, "password");
    assert.equal((await verify(await tokenFrom(person.email, "verify"))).status, "already_verified");
    assert.equal((await ok<{ verified: boolean }>(route("status", session))).verified, true);
  });

  await t.test("tokens expire at the injected deadline and stop matching after an address change", async () => {
    const { email, tenantId } = await signup("clock@example.com");
    const { id: accountId } = await ok<{ id: string }>(post("/_test/console-account", { identityKeys: ["email:" + email] }));
    assert.equal((await ok<{ email: string }>(route("status", { accountId, tenantId, email: "ignored@example.com" }))).email, email);
    const issue = async (purpose: "verify" | "reset", age: number, address = email, id = accountId) => {
      const { token, hash } = await newEmailToken();
      const now = Date.now() - age;
      const expires = await ok<number | null>(post("/_test/issue-at", { input: { purpose, email: address, accountId: id, hash }, now }));
      return { token, expires, now };
    };
    const expired = await issue("verify", TOKEN_TTL_MS.verify);
    assert.equal(expired.expires, expired.now + TOKEN_TTL_MS.verify);
    assert.equal((await verify(expired.token)).status, "expired");
    const reset = await issue("reset", TOKEN_TTL_MS.reset);
    assert.equal((await ok<{ status: string }>(route("reset-check", reset))).status, "expired");
    assert.equal((await ok<{ error: { code: string } }>(route("reset", { token: reset.token, password }), 410)).error.code, "reset_link_expired");
    const liveVerify = await issue("verify", 0);
    const liveReset = await issue("reset", 0);
    assert.equal((await post("/_test/change-address", { id: accountId, email: "changed@example.com" })).status, 204);
    assert.equal((await verify(liveVerify.token)).status, "invalid");
    assert.equal((await ok<{ status: string }>(route("reset-check", liveReset))).status, "invalid");
    assert.equal((await issue("verify", 0)).expires, null);
    assert.equal((await issue("reset", 0, email, "no-such-id")).expires, null);
  });

  await t.test("a deferred key owner signs in through the fallback and the directory retries rotation", async () => {
    const person = await signup("rotation@example.com");
    await forgot(person.email);
    await post("/_test/fail-rotation", person.tenantId);
    const fresh = crypto.randomUUID();
    const session = await ok<Session>(route("reset", { token: await tokenFrom(person.email, "reset"), password: fresh }));
    assert.equal((await me(session.apiKey)).status, 200);
    assert.deepEqual(await ok(post("/_test/session-jobs", {})), { count: 1, remaining: 0 });
    assert.equal((await me(person.apiKey)).status, 401);
    const login = await ok<Session>(admin("password-login", { email: person.email, password: fresh }));
    assert.equal((await me(login.apiKey)).status, 200);
    assert.deepEqual(await ok(post("/_test/session-jobs", {})), { count: 0, remaining: 0 });
  });

  await t.test("old directory methods preserve signup, status and forgot during rollout", async () => {
    await post("/_test/skew", true);
    const count = (await outbox()).length;
    const person = await signup("skew@example.com");
    assert.equal((await ok<{ canSend: boolean }>(route("status", person))).canSend, false);
    const provider = await ok<{ verified: boolean }>(route("status", { ...person, provider: "google" }));
    assert.equal(provider.verified, true);
    assert.deepEqual(await forgot(person.email), { ok: true });
    assert.equal((await outbox()).length, count);
    for (const [path, body] of [["resend", person], ["resend", { email: person.email }], ["verify", {}], ["reset-check", {}], ["reset", { password }]] as const) {
      assert.equal((await ok<{ error: { code: string } }>(route(path, body), 503)).error.code, "account_email_unavailable");
    }
    await post("/_test/skew", false);
  });
});
