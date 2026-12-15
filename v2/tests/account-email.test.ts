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
import { DeadlineError } from "../worker/src/lib/reliable.ts";
import type { Env } from "../worker/src/types.ts";
import type { TenantDO } from "../worker/src/tenant-do.ts";
import { sha256Hex } from "../shared/sha256.ts";
import { AgentCoreWorld, createTenant, ADMIN_SECRET } from "./helpers/agentcore-harness.ts";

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
  for (const failure of [apiError("do_update_pending", "update"), apiError("team_change_pending", "changing"),
    new DeadlineError("apply team membership", 3000)]) {
    assert.deepEqual(await join(async () => { throw failure; }), { status: "unavailable" });
  }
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
    pendingAccountEmailInvite: async (id: string) => id === "account" ? { tenantId: "team", inviterName: "Inviter" } : null,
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

type Session = { email: string; apiKey: string; tenantId: string; name?: string; login?: string; sessionsNotBefore?: number };
type Mail = { to: string; text: string; tag: string };

test("directory invite proofs and membership session rotation", async t => {
  const world = new AgentCoreWorld();
  t.after(() => world.dispose());
  const h = await world.start({ TEAMS_ENABLED: "true", PUBLIC_HOSTNAMES: "primary.test", EMAIL_OUTBOX: "memory" });
  const ns = await h.mf.getDurableObjectNamespace("TENANT_DO");
  const stub = (name: string) => ns.get(ns.idFromName(name)) as unknown as TenantDO;
  const dir = stub("__console_accounts__");
  const { tenantId } = await createTenant(h, "Home");
  const home = stub(tenantId);
  const owner = await dir.saveTeamSignIn({ tenantId, identityKeys: [], name: "Owner" });
  const invite = async (email: string) => {
    const { invites } = await dir.createTeamInvites(tenantId, owner.id, [email], "member");
    const link = new URL(invites[0]!.url!);
    const passwordHash = crypto.randomUUID();
    const { account } = await dir.createAccountFromEmailInvite(link.pathname.split("/").pop()!, {
      tenantId: "", email, identityKeys: ["email:" + email], passwordHash, passwordSalt: crypto.randomUUID(),
    });
    const issue = async (purpose: "reset" | "verify") => {
      const { hash } = await newEmailToken();
      assert.ok(await dir.issueAccountEmailToken({ accountId: account.id, purpose, email, hash }));
      return hash;
    };
    return { id: account.id, passwordHash, issue };
  };
  for (const proof of ["signup", "password"]) {
    const email = proof + "@example.org";
    const account = await invite(email);
    const replaced = await account.issue("verify");
    const hash = await account.issue("verify");
    assert.equal((await dir.redeemAccountVerifyToken(replaced)).status, "replaced");
    const tokenAccount = await dir.verifyTokenAccount(hash);
    assert.ok(tokenAccount?.accountId === account.id && tokenAccount.passwordHash === account.passwordHash);
    assert.equal(await dir.verifyTokenAccount(await account.issue("reset")), null);
    for (const binding of [{}, { signupAccountId: owner.id }, { passwordHash: crypto.randomUUID() }]) {
      const unbound = await dir.redeemAccountVerifyToken(hash, binding);
      assert.ok(unbound.status === "sign_in_required" && unbound.bound === false);
      assert.equal((await dir.accountEmailStatus({ tenantId, accountId: account.id }))?.verified, false);
      assert.equal(await dir.getMembership(tenantId, account.id), null);
    }
    const binding = proof === "signup" ? { signupAccountId: account.id } : { passwordHash: account.passwordHash };
    const verified = await dir.redeemAccountVerifyToken(hash, binding);
    assert.ok(verified.status === "verified" && verified.bound);
    assert.equal((await dir.redeemAccountVerifyToken(hash)).status, "sign_in_required");
    assert.equal((await dir.redeemAccountVerifyToken(replaced)).status, "sign_in_required");
    assert.equal((await dir.redeemAccountVerifyToken(hash, binding)).status, "already_verified");
  }

  const email = "member@example.org";
  const member = await invite(email);
  const hash = await member.issue("verify");
  const secondTeamId = (await createTenant(h, "Second")).tenantId;
  const add = async (id: string, role: "admin" | "member") => {
    const revision = await dir.changeMembershipWithOAuthCutoffs({ tenantId: id, accountId: member.id, action: "add", role,
      invitedBy: owner.id, inviteId: "fixture" });
    return (await stub(id).applyMember(revision)).apiKey!;
  };
  const revokedKey = await add(tenantId, "member");
  assert.ok(await home.rotateMemberKey(member.id, 1));
  const memberKey = (await home.applyMember({ accountId: member.id, role: "member", rev: 1 })).apiKey!;
  const secondKey = await add(secondTeamId, "admin");
  const ownerKey = (await home.applyMember({ accountId: owner.id, role: "admin", rev: 1 })).apiKey!;
  const session = { tenantId, accountId: member.id, apiKey: memberKey, email };
  const route = (name: string, body: unknown) => h.fetch("/v2/admin/console/account-email/" + name, {
    method: "POST", headers: { "X-Admin-Key": ADMIN_SECRET }, body: JSON.stringify(body),
  });
  assert.equal((await route("status", session)).status, 200);
  for (const body of [{ ...session, apiKey: ownerKey }, { ...session, accountId: undefined }]) {
    assert.equal((await route("resend", body)).status, 401);
  }
  assert.equal((await route("resend", session)).status, 202);
  const link = await newEmailToken();
  assert.ok(await dir.issueAccountEmailToken({ accountId: member.id, email, purpose: "verify", hash: link.hash }));
  for (const [accountId, apiKey] of [[member.id, revokedKey], [member.id, ownerKey], [owner.id, memberKey], [owner.id, ownerKey]]) {
    const res = await route("verify", { ...session, accountId, apiKey, token: link.token });
    assert.equal(res.status, 200);
    const result = await res.json<{ status: string; signedIn: boolean; sameAccount: boolean }>();
    assert.equal(result.status, "sign_in_required");
    assert.equal(result.signedIn, true);
    assert.equal(result.sameAccount, accountId === member.id);
    assert.equal((await dir.accountEmailStatus({ tenantId, accountId: member.id }))?.verified, false);
  }
  const resetHash = await member.issue("reset");
  const reset = await dir.redeemAccountResetToken({ hash: resetHash, passwordHash: crypto.randomUUID(), passwordSalt: crypto.randomUUID() });
  assert.ok(reset.status === "reset");
  const lateChange = await dir.changeAccountPassword({ accountId: member.id, expectedHash: member.passwordHash,
    passwordHash: crypto.randomUUID(), passwordSalt: crypto.randomUUID() });
  assert.equal(lateChange.status, "conflict");
  assert.equal(await dir.accountSessionsNotBefore(member.id), reset.notBefore);
  assert.equal((await dir.redeemAccountVerifyToken(hash, { passwordHash: member.passwordHash })).status, "sign_in_required");
  // The directory uses the current (empty) personal tenant and still rotates both memberships.
  const rotation = { accountId: member.id, tenantId: "outdated", notBefore: reset.notBefore };
  assert.equal(await dir.finishAccountSessionsEnd(rotation), null);
  assert.ok(await home.verifyApiKey(await sha256Hex(ownerKey)));
  for (const [id, old, role] of [[tenantId, memberKey, "member"], [secondTeamId, secondKey, "admin"]] as const) {
    const tenant = stub(id);
    assert.equal(await tenant.verifyApiKey(await sha256Hex(old)), null);
    // RPC results are proxies: compare and pass on plain fields.
    const row = await tenant.getMemberMirror(member.id);
    const mirror = row && { accountId: row.accountId, role: row.role, rev: row.rev };
    assert.deepEqual(mirror, { accountId: member.id, role, rev: 1 });
    const fresh = (await tenant.applyMember(mirror!)).apiKey!;
    assert.equal(await tenant.rotateMemberKey(member.id, reset.notBefore), false);
    assert.equal(await tenant.rotateMemberKey(member.id, reset.notBefore - 1), false);
    const key = await tenant.verifyApiKey(await sha256Hex(fresh));
    assert.equal(key?.accountId, member.id);
    assert.deepEqual(key?.scopes, [role === "member" ? "member" : "*"]);
    assert.equal(await tenant.rotateMemberKey(member.id, reset.notBefore + 1), true);
    assert.equal(await tenant.verifyApiKey(await sha256Hex(fresh)), null);
    assert.equal(await tenant.rotateMemberKey("unknown", reset.notBefore), false);
  }
  await home.applyMember({ accountId: member.id, role: "removed", rev: 2 });
  assert.equal(await home.rotateMemberKey(member.id, reset.notBefore + 2), false);
  assert.equal(await dir.finishAccountSessionsEnd({ accountId: owner.id, tenantId: "", notBefore: reset.notBefore }), null);
  assert.ok(!(await home.listApiKeys()).some(key => key.name === "console-session"));
  assert.equal(await home.verifyApiKey(await sha256Hex(ownerKey)), null);
});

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
  const signup = (email: string, body = {}, headers = {}) => ok<Session & { accountId?: string; signupAccountId: string }>(
    admin("password-signup", { email, password, ...body }, headers), 201);
  const oauth = (email: string, provider = "google") => ok<Session & { created: boolean }>(admin("oauth-login", { email, provider, externalId: provider + email, emailVerified: true }));
  const guards = { "x-test-auth-guards": "1" };
  const authContext = { ip: "2001:db8::1", hostname: "signup.test" };
  const me = (apiKey: string) => worker.fetch(origin + "/v2/me", { headers: { Authorization: "Bearer " + apiKey } });
  const abuse = (tenantId: string) => ok<{ verified: boolean; provider: string }>(worker.fetch(origin + "/_test/tenant/" + tenantId));
  const verify = (token: string, session = {}) => ok<{ status: string; signedIn: boolean; sameAccount: boolean }>(route("verify", { token, ...session }));
  const forgot = (email: string) => ok(route("forgot", { email }), 202);

  await t.test("a failed invite join keeps verification or recovery and allows a later password sign-in", async () => {
    const teams = { "x-test-teams": "1" };
    const owner = await signup("join.owner@example.org", { name: "Owner" }, teams);
    for (const [action, failure, expected] of [["verify", "team_full", "team_full"],
      ["reset", "team_membership_limit", "team_membership_limit"], ["reset", "do_update_pending", "unavailable"]] as const) {
      const email = failure + "@example.org";
      const team = await ok<{ invites: { url: string }[] }>(worker.fetch(origin + "/v2/team/invites", {
        method: "POST", headers: { Authorization: "Bearer " + owner.apiKey, "Content-Type": "application/json", ...teams },
        body: JSON.stringify({ emails: [email], role: "member" }),
      }));
      const teamInvite = new URL(team.invites[0]!.url).pathname.split("/").pop()!;
      const { signupAccountId: accountId } = await ok<{ signupAccountId: string }>(admin("password-signup", { email, password, teamInvite }, teams), 201);
      const { token: expired, hash } = await newEmailToken();
      await ok(post("/_test/issue-at", { input: { purpose: "verify", email, accountId, hash }, now: Date.now() - TOKEN_TTL_MS.verify }));
      const stale = await ok<{ status: string; invite: { teamName: string } }>(route("verify", { token: expired }, teams));
      assert.ok(stale.status === "expired" && stale.invite.teamName === "Owner");
      assert.equal((await route("resend", { teamInvite }, teams)).status, 202);
      if (action === "reset") await forgot(email);
      const token = await tokenFrom(email, action);
      const newPassword = crypto.randomUUID();
      assert.equal((await post("/_test/fail-join", failure)).status, 204);
      const res = await ok<{ status?: string; signedIn: boolean; email: string; inviteError: string; invite: unknown }>(
        route(action, action === "reset" ? { token, password: newPassword } : { token, signupAccountId: accountId }, teams));
      assert.ok(!res.signedIn && !("apiKey" in res) && !("joined" in res));
      assert.ok(res.inviteError === expected && res.email === email);
      assert.deepEqual(res.invite, { teamName: "Owner", inviterName: "Owner" });
      if (action === "verify") {
        assert.equal(res.status, "verified");
        assert.equal((await ok<{ status: string }>(route("verify", { token }, teams))).status, "sign_in_required");
      }
      const login = await ok<Session>(admin("password-login", { email, password: action === "reset" ? newPassword : password }, teams));
      assert.ok(login.tenantId === owner.tenantId && login.apiKey);
    }
  });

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
    assert.ok(!("accountId" in person));
    const { tenantId, email, apiKey } = person;
    for (const session of [{ tenantId, apiKey, email: failed.email }, { tenantId: failed.tenantId, apiKey: failed.apiKey, email }]) {
      assert.equal((await verify(latest, session)).status, "sign_in_required");
      assert.equal((await ok<{ verified: boolean }>(route("status", person))).verified, false);
    }
    const result = await verify(latest, { tenantId, apiKey, email });
    assert.ok(result.status === "verified" && result.sameAccount && result.signedIn);
    assert.equal((await verify(latest)).status, "already_verified");
    assert.equal((await verify(first)).status, "already_verified");
    assert.equal((await verify("bad")).status, "invalid");
    const unknown = await ok<{ error: { code: string; message: string } }>(route("verify", { token: "bad", password }), 401);
    assert.deepEqual(unknown.error, { code: "unauthorized", message: "Wrong password" });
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
    const splitToken = await tokenFrom(split.email, "verify");
    for (const binding of [{}, { signupAccountId: person.signupAccountId }]) {
      assert.equal((await verify(splitToken, binding)).status, "sign_in_required");
      assert.equal((await ok<{ verified: boolean }>(route("status", split))).verified, false);
    }
    assert.equal((await verify(splitToken, { signupAccountId: split.signupAccountId })).status, "verified");
    assert.equal((await oauth(split.email)).tenantId, separate.tenantId);
  });

  await t.test("an ordinary signup verifies with its member session or with the right password", async () => {
    const teams = { "x-test-teams": "1" };
    const member = await signup("member.session@example.com", {}, teams);
    assert.ok(member.accountId && member.accountId === member.signupAccountId);
    const token = await tokenFrom(member.email, "verify");
    const session = { accountId: member.accountId, tenantId: member.tenantId, apiKey: member.apiKey, email: member.email };
    const verified = await ok<{ status: string; sameAccount: boolean }>(route("verify", { token, ...session }, teams));
    assert.ok(verified.status === "verified" && verified.sameAccount);

    const person = await signup("password.proof@example.com");
    const link = await tokenFrom(person.email, "verify");
    const wrong = await ok<{ error: { code: string } }>(route("verify", { token: link, password: crypto.randomUUID() }), 401);
    assert.equal(wrong.error.code, "unauthorized");
    assert.equal((await ok<{ verified: boolean }>(route("status", person))).verified, false);
    assert.equal((await verify(link, { password })).status, "verified");
    assert.equal((await ok<{ verified: boolean }>(route("status", person))).verified, true);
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
    assert.deepEqual(Object.keys(session).sort(), ["apiKey", "email", "login", "name", "sessionsNotBefore", "tenantId"]);
    assert.ok(typeof session.sessionsNotBefore === "number" && session.sessionsNotBefore <= Date.now());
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

  for (const teams of [false, true]) {
    await t.test(`signed-in password change with Teams ${teams ? "on" : "off"}`, async () => {
      const headers: Record<string, string> = teams ? { "x-test-teams": "1" } : {};
      const email = (teams ? "member" : "legacy") + ".change@example.org";
      const person = await signup(email, {}, headers);
      const login = (pwd: string) => admin("password-login", { email, password: pwd }, headers);
      const other = await ok<Session>(login(password));
      const next = crypto.randomUUID();
      const input = { tenantId: person.tenantId, accountId: person.accountId, apiKey: person.apiKey, email,
        currentPassword: password, password: next, issuedAt: Date.now() };
      const change = (overrides = {}, limits = false) => route("password-change", { ...input, ...overrides },
        limits ? { ...headers, "x-test-signin-limits": "1" } : headers);
      const expectError = async (response: ReturnType<typeof change>, status: number, code: string) => {
        const { error } = await ok<{ error: { code: string; retryAfterSeconds?: number } }>(response, status);
        assert.equal(error.code, code);
        if (status === 429) assert.ok(error.retryAfterSeconds && error.retryAfterSeconds > 0);
      };
      for (const fields of [{ tenantId: null }, { apiKey: 1 }, ...(teams ? [{ accountId: undefined }] : [])]) {
        await expectError(change({ ...fields, password: "" }), 401, "unauthorized");
      }
      await expectError(change({ apiKey: crypto.randomUUID() }), 401, "unauthorized");
      const google = await ok<Session & { accountId?: string }>(admin("oauth-login", {
        email: "google." + email, provider: "google", externalId: email, emailVerified: true,
      }, headers));
      await expectError(change(google), 404, "account_not_found");
      if (!teams) await expectError(change({ email: google.email }), 404, "account_not_found");

      const named = await ok<{ token: string }>(worker.fetch(origin + "/v2/tokens", { method: "POST",
        headers: { Authorization: "Bearer " + person.apiKey, "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ name: "automation" }) }), 201);
      const verification = await tokenFrom(email, "verify");
      await forgot(email);
      const token = await tokenFrom(email, "reset");
      const ip = { authContext: { ip: teams ? "192.0.2.42" : "192.0.2.40" } };
      const otherIp = { authContext: { ip: teams ? "192.0.2.43" : "192.0.2.41" } };
      for (const invalid of ["short", "x".repeat(257), null]) {
        await expectError(change({ ...ip, password: invalid, currentPassword: "" }, true), 400, "invalid_password");
      }
      await expectError(change({ ...ip, currentPassword: next }, true), 403, "wrong_password");
      await expectError(change({ ...otherIp, currentPassword: "x".repeat(257) }, true), 403, "wrong_password");
      await expectError(change({ authContext: { ip: "192.0.2.44" }, currentPassword: null }, true), 429, "auth_rate_limited");
      assert.equal((await me(other.apiKey)).status, 200);
      assert.equal((await login(password)).status, 200);

      const session = await ok<{ tenantId: string; apiKey: string; accountId?: string; sessionsNotBefore: number }>(
        change({ ...ip, email: teams ? "unused@example.org" : email.toUpperCase() }, true));
      assert.equal(session.tenantId, person.tenantId);
      assert.equal(session.accountId, person.accountId);
      assert.ok(session.sessionsNotBefore >= input.issuedAt);
      await expectError(change({ ...ip, ...session, issuedAt: session.sessionsNotBefore, currentPassword: next }, true), 429, "auth_rate_limited");
      assert.equal((await me(session.apiKey)).status, 200);
      assert.equal((await me(other.apiKey)).status, 401);
      assert.equal((await me(named.token)).status, 200);
      assert.equal((await login(password)).status, 401);
      assert.equal((await login(next)).status, 200);
      assert.equal((await ok<{ verified: boolean }>(route("status", { ...session, email }, headers))).verified, false);
      assert.equal((await ok<{ status: string }>(route("verify", { token: verification, password: next }, headers))).status, "verified");
      assert.equal((await ok<{ status: string }>(route("reset-check", { token }))).status, "valid");

      const recovered = await ok<Session & { sessionsNotBefore: number }>(route("reset", { token, password }, headers));
      // A live key with an issue time from before reset still fails, before the password check.
      await expectError(change({ ...recovered, issuedAt: recovered.sessionsNotBefore - 1, currentPassword: next }), 401, "unauthorized");
    });
  }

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
    for (const [path, body] of [["resend", person], ["resend", { email: person.email }], ["verify", {}], ["reset-check", {}],
      ["reset", { password }], ["password-change", { ...person, password, currentPassword: password }]] as const) {
      const { error } = await ok<{ error: { code: string; legacyCode: string } }>(route(path, body), 503);
      assert.equal(error.legacyCode, "account_email_unavailable");
      assert.equal(error.code, "updating");
    }
    await post("/_test/skew", false);
  });

  await t.test("a deleted password account cancels its recovery job", async () => {
    const person = await signup("vanished@example.com");
    const account = await ok<{ id: string }>(post("/_test/console-account", { identityKeys: ["email:" + person.email] }));
    assert.equal((await post("/_test/delete-before-rotation", { accountId: account.id, tenantId: person.tenantId })).status, 204);
    assert.deepEqual(await ok(post("/_test/session-jobs", {})), { count: 1, remaining: 0 });
  });
});
