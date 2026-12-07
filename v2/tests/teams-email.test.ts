import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryOutbox } from "../worker/src/email/outbox.ts";
import { founder, inviteDirectory, teamId } from "./helpers/team-directory.ts";

const minute = 60_000;
const day = 24 * 60 * minute;

test("invite email uses the deployment origin and only a verified inviter address", async t => {
  const { stub, create, save, env, sql } = await inviteDirectory(t);
  const log = t.mock.method(console, "log", () => {});
  const outbox = memoryOutbox(env)!;
  outbox.length = 0;
  for (const [provider, verified] of [
    ["google", true], ["github", true], ["password", false], ["password", true], ["unproved", false],
  ] as const) {
    const label = provider === "password" && verified ? "verified-password" : provider;
    const email = `${label}@example.org`;
    const id = `usr_${label}`;
    await save(id, teamId, { email, name: "Inviter" + "Z".repeat(64), ...(provider === "password" ? { passwordHash: "fixture" } : {
      identityKeys: [`${provider === "unproved" ? "google" : provider}:${id}`],
      verifiedEmails: [provider === "unproved" ? "different@example.org" : email],
    }) });
    if (provider === "password" && verified) {
      sql.exec("UPDATE console_accounts SET email_verified=?, email_verified_at=? WHERE id=?", email, Date.now(), id);
    }
    const recipient = `recipient-${label}@example.org`;
    const invite = (await create([recipient], "member", id)).invites[0]!;
    await stub.alarm();
    const message = outbox.at(-1)!;
    assert.equal(message.to, recipient);
    assert.ok(message.text.includes(invite.url!) && message.html.includes(invite.url!));
    assert.ok(message.subject.includes("Shared team") && message.subject.includes("Inviter"));
    assert.equal(message.replyTo, verified ? email : undefined);
    assert.equal(message.fromName, verified ? "Inviter" + "Z".repeat(44) + " via camelRun" : undefined);
    assert.equal(message.text.includes(email), verified);
    assert.equal(sql.exec("SELECT email_status FROM team_invites WHERE id=?", invite.id).one().email_status, "sent");
    const lines = log.mock.calls.map(c => String(c.arguments[0]));
    assert.ok(lines.every(line => !line.includes("@") && !line.includes("/console/invite/")));
    assert.ok(lines.some(line => {
      const event = JSON.parse(line);
      return event.event === "team_invite_email" && event.inviteId === invite.id && event.tenantId === teamId &&
        event.attempt === 1 && event.status === "sent" && typeof event.latencyMs === "number";
    }));
  }
});

test("retry schedule, exhaustion, reset on resend and permanent provider errors", async t => {
  const { stub, create, env, sql, advance } = await inviteDirectory(t, {
    EMAIL_OUTBOX: undefined, EMAIL: { send: async () => { throw Object.assign(new Error("upstream"), { status: 503 }); } },
  });
  const [first, other] = (await create(["one@example.org", "two@example.org"])).invites;
  const state = (id: string) => sql.exec<{ email_status: string; email_attempts: number; email_next_at: number | null }>(
    "SELECT email_status,email_attempts,email_next_at FROM team_invites WHERE id=?", id).one();
  for (const [idx, delay] of [1, 5, 30, 120].entries()) {
    await stub.alarm();
    const retry = state(first!.id);
    assert.equal(retry.email_status, "sending");
    assert.equal(retry.email_attempts, idx + 1);
    assert.equal(retry.email_next_at, Date.now() + delay * minute);
    assert.equal(sql.exec("SELECT time FROM camelrun_alarm_jobs WHERE id='directory:team-invite-email'").one().time, retry.email_next_at);
    if (idx === 0) {
      await stub.revokeTeamInvite(teamId, founder, other!.id);
      advance(minute - 1);
      await stub.alarm();
      assert.equal(state(first!.id).email_attempts, 1);
      advance(1);
    } else advance(delay * minute);
  }
  await stub.alarm();
  assert.deepEqual({ ...state(first!.id) }, { email_status: "failed", email_attempts: 5, email_next_at: null });
  const resent = await stub.resendTeamInvite(teamId, founder, first!.id);
  assert.equal(resent.invite!.emailStatus, "sending");
  assert.equal(state(first!.id).email_attempts, 0);
  await stub.alarm();
  env.EMAIL_OUTBOX = "memory";
  advance(minute);
  await stub.alarm();
  assert.deepEqual({ ...state(first!.id) }, { email_status: "sent", email_attempts: 2, email_next_at: null });

  delete env.EMAIL_OUTBOX;
  env.EMAIL = { send: async () => { throw Object.assign(new Error("suppressed"), { code: "E_RECIPIENT_SUPPRESSED" }); } };
  const last = (await create(["permanent@example.org"])).invites[0]!;
  await stub.alarm();
  assert.deepEqual({ ...state(last.id) }, { email_status: "failed", email_attempts: 1, email_next_at: null });
});

test("missing mail binding leaves links usable at creation and at delivery", async t => {
  const { stub, create, env, sql, advance } = await inviteDirectory(t, { EMAIL_OUTBOX: undefined });
  const first = (await create(["one@example.org"])).invites[0]!;
  assert.equal(first.emailStatus, "not_configured");
  const old = new URL(first.url!).pathname.split("/").at(-1)!;
  assert.equal((await stub.lookupInvite(old)).status, "valid");
  env.EMAIL_OUTBOX = "memory";
  const next = (await create(["two@example.org"])).invites[0]!;
  delete env.EMAIL_OUTBOX;
  await stub.alarm();
  assert.equal(sql.exec("SELECT email_status FROM team_invites WHERE id=?", next.id).one().email_status, "not_configured");
  advance(minute);
  const resend = await stub.resendTeamInvite(teamId, founder, first.id);
  const fresh = new URL(resend.invite!.url!).pathname.split("/").at(-1)!;
  await stub.revokeTeamInvite(teamId, founder, first.id);
  advance(90 * day - 1);
  await stub.alarm();
  assert.equal((await stub.lookupInvite(old)).status, "revoked");
  advance(1);
  await stub.alarm();
  for (const token of [old, fresh]) assert.equal((await stub.lookupInvite(token)).status, "not_found");
  const expired = new URL(next.url!).pathname.split("/").at(-1)!;
  assert.equal((await stub.lookupInvite(expired)).status, "expired");
  advance(7 * day);
  await stub.alarm();
  assert.equal((await stub.lookupInvite(expired)).status, "not_found");
});

test("an ended invite with a leftover email job is dropped", async t => {
  const { stub, create, sql } = await inviteDirectory(t);
  const invite = (await create(["ended@example.org"])).invites[0]!;
  sql.exec("UPDATE team_invites SET status='revoked' WHERE id=?", invite.id);
  await stub.alarm();
  const row = sql.exec("SELECT email_status, email_next_at FROM team_invites WHERE id=?", invite.id).one();
  assert.deepEqual({ ...row }, { email_status: "failed", email_next_at: null });
  assert.ok(Number(sql.exec("SELECT time FROM camelrun_alarm_jobs WHERE id='directory:team-invite-email'").one().time) > Date.now());
});

for (const action of ["revoke", "resend"] as const) {
  test(`${action} during provider delivery wins over the old completion`, async t => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<{ messageId: string }>();
    const { stub, create, env, sql, advance } = await inviteDirectory(t, { EMAIL_OUTBOX: undefined,
      EMAIL: { send: async () => { started.resolve(); return release.promise; } } });
    const invite = (await create(["racing@example.org"])).invites[0]!;
    const sending = stub.alarm();
    await started.promise;
    advance(minute);
    if (action === "revoke") await stub.revokeTeamInvite(teamId, founder, invite.id);
    else await stub.resendTeamInvite(teamId, founder, invite.id);
    release.resolve({ messageId: "delivered" });
    await sending;
    const row = sql.exec("SELECT status,email_status,email_attempts FROM team_invites WHERE id=?", invite.id).one();
    assert.deepEqual({ ...row }, action === "revoke"
      ? { status: "revoked", email_status: "failed", email_attempts: 0 }
      : { status: "pending", email_status: "sending", email_attempts: 0 });
    env.EMAIL_OUTBOX = "memory";
    await stub.alarm();
    assert.equal(sql.exec("SELECT email_status FROM team_invites WHERE id=?", invite.id).one().email_status, action === "revoke" ? "failed" : "sent");
  });
}

test("each alarm takes up to 25 due invites and delivers four at a time", async t => {
  let active = 0;
  let peak = 0;
  let sends = 0;
  const { stub, create } = await inviteDirectory(t, { EMAIL_OUTBOX: undefined, EMAIL: { send: async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active--;
    sends++;
    return {};
  } } });
  await create(Array.from({ length: 28 }, (_, i) => `batch${i}@example.org`));
  await stub.alarm();
  assert.equal(sends, 25);
  assert.equal(peak, 4);
  await stub.alarm();
  assert.equal(sends, 28);
});

test("the shared rolling-day cap preserves invite links and resend rotation across teams", async t => {
  const { stub, create, sql, advance } = await inviteDirectory(t);
  const log = t.mock.method(console, "log", () => {});
  // Leave one delivery for this team. The indexed sends belong to other teams.
  sql.exec(`WITH RECURSIVE prior(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM prior WHERE i<999)
    INSERT INTO team_email_sends SELECT 'other_' || (i % 10), ? FROM prior`, Date.now());
  const batch = await create(["last@example.org", "capped@example.org", "another@example.org"]);
  assert.deepEqual(batch.skipped, []);
  assert.deepEqual(batch.invites.map(i => i.emailStatus), ["sending", "failed", "failed"]);
  const [last, capped, another] = batch.invites;
  const token = (url: string) => new URL(url).pathname.split("/").at(-1)!;
  const count = () => sql.exec("SELECT COUNT(*) AS n FROM team_email_sends").one().n;
  const blocked = (id: string) => assert.deepEqual({ ...sql.exec(
    "SELECT email_error,email_next_at,email_attempts FROM team_invites WHERE id=?", id).one() },
    { email_error: "global_cap", email_next_at: null, email_attempts: 0 });
  for (const invite of [capped!, another!]) {
    blocked(invite.id);
    assert.equal((await stub.lookupInvite(token(invite.url!))).status, "valid");
  }
  assert.equal(count(), 1000);
  await stub.alarm();
  advance(minute);
  const resent = (await stub.resendTeamInvite(teamId, founder, last!.id)).invite!;
  assert.equal(resent.emailStatus, "failed");
  assert.equal((await stub.lookupInvite(token(last!.url!))).status, "revoked");
  assert.equal((await stub.lookupInvite(token(resent.url!))).status, "valid");
  blocked(resent.id);
  assert.equal(count(), 1000);
  const caps = log.mock.calls.map(c => JSON.parse(String(c.arguments[0])))
    .filter(event => event.event === "team_invite_email_global_cap");
  assert.deepEqual(caps.map(e => [e.tenantId, e.inviteId]), [capped, another, last].map(i => [teamId, i!.id]));
  advance(day - minute);
  assert.equal((await stub.resendTeamInvite(teamId, founder, capped!.id)).invite?.emailStatus, "sending");
  assert.equal(count(), 1);
});

test("an unconfigured email binding consumes no send budget on create or resend", async t => {
  const { stub, create, sql, advance } = await inviteDirectory(t, { EMAIL_OUTBOX: undefined });
  const invite = (await create(["link@example.org"])).invites[0]!;
  advance(minute);
  assert.equal((await stub.resendTeamInvite(teamId, founder, invite.id)).invite?.emailStatus, "not_configured");
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM team_email_sends").one().n, 0);
});

test("a suppressed recipient is recorded as a permanent failure after one send", async t => {
  let attempts = 0;
  const { create, stub, sql, advance } = await inviteDirectory(t, { EMAIL_OUTBOX: undefined, EMAIL: { send: async () => {
    attempts++;
    throw Object.assign(new Error("suppressed"), { code: "E_RECIPIENT_SUPPRESSED" });
  } } });
  const invite = (await create(["suppressed@example.org"])).invites[0]!;
  await stub.alarm();
  advance(day);
  await stub.alarm();
  assert.equal(attempts, 1);
  const row = sql.exec("SELECT email_status,email_error,email_next_at FROM team_invites WHERE id=?", invite.id).one();
  assert.deepEqual({ ...row }, { email_status: "failed", email_error: "E_RECIPIENT_SUPPRESSED", email_next_at: null });
});
