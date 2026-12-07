import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { AgentCoreWorld, createTenant } from "./helpers/agentcore-harness.ts";
import { founder, inviteDirectory, teamId } from "./helpers/team-directory.ts";
import type { TenantDO } from "../worker/src/tenant-do.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "../worker/src/tenant/shared.ts";

type Team = { id: string; name: string; createdAt: string };
type Roster = Awaited<ReturnType<TenantDO["getTeamRoster"]>> & {
  team: Team; limits: { maxMembers: number; maxPendingInvites: number }; emailEnabled: boolean;
};
type Me = { accountId?: string; team?: { id: string; name: string; role: string }; teamCount?: number };
type InviteBatch = Awaited<ReturnType<TenantDO["createTeamInvites"]>>;
type Refusal = { error: { code: string } };
const guest = "usr_guest";
const tokenOf = (invite: { url?: string }) => new URL(invite.url!).pathname.split("/").at(-1)!;
const minute = 60_000;
const hour = 60 * minute;
const day = hour * 24;

test("team routes, permissions, audit and immediate session changes", async t => {
  const world = new AgentCoreWorld();
  t.after(() => world.dispose());
  const h = await world.start({ TEAMS_ENABLED: "true", PUBLIC_HOSTNAMES: "primary.example,alias.example",
    EMAIL_OUTBOX: "memory", STRIPE_AUTO_TOP_UP: "on", DURABLE_TASK_ENGINE: "durable_object" });
  const { tenantId, apiKey } = await createTenant(h, "Team API");
  const ns = await h.mf.getDurableObjectNamespace("TENANT_DO");
  const stub = (id: string) => ns.get(ns.idFromName(id)) as unknown as TenantDO;
  const dir = stub(CONSOLE_ACCOUNTS_DO_NAME);
  const tenant = stub(tenantId);
  await dir.saveConsoleAccount({ accountId: founder, tenantId, name: "Ada", email: "admin@example.org",
    identityKeys: ["google:founder"], verifiedEmails: ["admin@example.org"] });
  const admin = (await tenant.applyMember((await dir.getMembership(tenantId, founder))!)).apiKey!;
  const req = (bearer: string, method: string, path: string, body?: unknown) =>
    h.fetch(path, { method, bearer, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const routes = [
    ["PATCH", "/v2/team", { name: "Changed" }],
    ["POST", "/v2/team/invites", { emails: ["next@example.org"] }],
    ["POST", "/v2/team/invites/tinv_missing/resend"],
    ["DELETE", "/v2/team/invites/tinv_missing"],
    ["PATCH", `/v2/team/members/${founder}`, { role: "member" }],
    ["DELETE", `/v2/team/members/${founder}`],
  ] as const;
  for (const [method, path, body] of routes) assert.equal((await req(apiKey, method, path, body)).status, 403, path);
  const plain = await (await req(apiKey, "GET", "/v2/team")).json<Roster>();
  assert.equal(plain.you, null);
  assert.deepEqual(plain.limits, { maxMembers: 100, maxPendingInvites: 50 });
  assert.equal(plain.emailEnabled, true);
  assert.equal((await (await req(apiKey, "GET", "/v2/me")).json<Me>()).team, undefined);
  assert.equal((await (await req(apiKey, "GET", "/v2/me")).json<Me>()).accountId, undefined);
  const get = async <T = Roster>(key: string, path = "/v2/team") => {
    const response = await req(key, "GET", path);
    assert.equal(response.status, 200, path);
    return response.json<T>();
  };
  for (const name of [" ", "a".repeat(61), "https://host", "<team", "team>"]) {
    const bad = await req(admin, "PATCH", "/v2/team", { name });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json<Refusal>()).error.code, "team_name_invalid");
  }
  const rename = await (await req(admin, "PATCH", "/v2/team", { name: " Renamed " })).json<{ team: Team }>();
  assert.deepEqual(rename.team, { id: tenantId, name: "Renamed", createdAt: plain.team.createdAt });
  assert.equal((await get<Me>(admin, "/v2/me")).teamCount, 1);
  assert.equal((await get<Me>(admin, "/v2/me")).accountId, founder);
  assert.deepEqual((await get<Me>(admin, "/v2/me")).team, { id: tenantId, name: "Renamed", role: "admin" });
  assert.equal((await req(admin, "POST", "/v2/team/invites", { emails: Array(51).fill("a@example.org") })).status, 400);
  const create = (emails: string[]) => req(admin, "POST", "/v2/team/invites", { emails });
  const batch = await (await create([" Guest@Example.org ", "guest@example.org", "bad", "ADMIN@example.org"])).json<InviteBatch>();
  assert.deepEqual(batch.skipped, [{ email: "bad", reason: "invalid_email" }, { email: "ADMIN@example.org", reason: "already_member" }]);
  assert.equal(batch.invites.length, 1);
  const invite = batch.invites[0];
  assert.equal(invite.email, "Guest@Example.org");
  assert.equal(invite.role, "member");
  assert.deepEqual(invite.invitedBy, { accountId: founder, name: "Ada" });
  assert.equal(invite.status, "pending");
  assert.equal(invite.emailStatus, "sending");
  const due = Date.now() + 10_000;
  let delivered = false;
  while (Date.now() < due) {
    const state = (await get(admin)).invites.find(row => row.id === invite.id)?.emailStatus;
    if (state === "sent") { delivered = true; break; }
    if (state !== "sending") break;
    await delay(25);
  }
  assert.ok(delivered, "directory alarm delivered the invite to the memory outbox");
  assert.ok(/^https:\/\/primary\.example\/console\/invite\/[\w-]{43}$/.test(invite.url!));
  assert.equal(Date.parse(invite.expiresAt) - Date.parse(invite.createdAt), 7 * day);
  assert.deepEqual((await (await create(["guest@example.org"])).json<InviteBatch>()).skipped, [{ email: "guest@example.org", reason: "already_invited" }]);
  assert.equal((await get(apiKey)).invites[0].url, undefined);
  const limited = await req(admin, "POST", `/v2/team/invites/${invite.id}/resend`);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("Retry-After")) > 0);
  assert.equal((await limited.json<Refusal>()).error.code, "team_invite_rate_limited");
  const personal = await createTenant(h, "Personal");
  await dir.saveConsoleAccount({ accountId: guest, tenantId: personal.tenantId, name: "Guest", email: "primary@example.org", identityKeys: ["github:guest"],
    verifiedEmails: ["primary@example.org", "guest@example.org"] });
  const status = await dir.lookupInvite(tokenOf(invite), guest);
  assert.ok(status.status === "valid");
  assert.deepEqual(status.signedIn, { name: "Guest", email: "primary@example.org", matches: true, verified: true });
  const accepted = await dir.acceptVerifiedInvite(tokenOf(invite), guest);
  const member = (await tenant.applyMember(accepted)).apiKey!;
  const second = (await (await create(["second@example.org"])).json<InviteBatch>()).invites[0];
  assert.equal((await get<Me>(member, "/v2/me")).teamCount, 2);
  const listing = await get(member);
  assert.deepEqual(listing.you, { accountId: guest, role: "member" });
  assert.deepEqual(listing.invites.map((i: { id: string; url?: string }) => [i.id, i.url]), [[second.id, undefined]]);
  assert.ok((await get(admin)).invites[0].url);
  assert.deepEqual(listing.members.find((m: { you: boolean }) => m.you), {
    accountId: guest, name: "Guest", email: "primary@example.org", invitedEmail: "Guest@Example.org", login: null, provider: "github", role: "member",
    joinedAt: listing.members.find((m: { accountId: string }) => m.accountId === guest)!.joinedAt, you: true,
  });
  assert.equal(listing.members.find((m: { accountId: string }) => m.accountId === founder)!.provider, "google");
  await t.test("a Member receives 403 on every people-management and money write", async () => {
    for (const [method, path, body] of [
      ...routes, ["POST", "/v2/billing/checkout", { amountUsd: 5 }], ["PATCH", "/v2/billing", { monthlyCapUsd: 7 }],
      ["PATCH", "/v2/billing/auto-top-up", { enabled: false }], ["PATCH", "/v2/billing/auto-top-up", { enabled: true }],
      ["POST", "/v2/billing/auto-top-up/card"], ["POST", "/v2/billing/auto-top-up/card/complete"], ["DELETE", "/v2/billing/auto-top-up/card"],
    ] as const) assert.equal((await req(member, method, path, body)).status, 403, `${method} ${path}`);
    for (const scope of ["*", "admin", "billing:write", "team:write"]) {
      assert.equal((await req(member, "POST", "/v2/tokens", { scopes: [scope] })).status, 403);
    }
    for (const path of ["/v2/billing", "/v2/billing/auto-top-up", "/v2/usage"]) await get(member, path);
  });
  assert.equal((await req(admin, "DELETE", `/v2/team/invites/${second.id}`)).status, 204);
  assert.equal((await req(admin, "DELETE", `/v2/team/invites/${invite.id}`)).status, 409);
  for (const method of ["DELETE", "PATCH"]) {
    const response = await req(admin, method, `/v2/team/members/${founder}`, method === "PATCH" ? { role: "member" } : undefined);
    assert.equal(response.status, 409);
    assert.equal((await response.json<Refusal>()).error.code, "team_last_admin");
  }
  const changeRole = (role: string) => req(admin, "PATCH", `/v2/team/members/${guest}`, { role });
  const promoted = (await (await changeRole("admin")).json<{ member: Roster["members"][number] }>()).member;
  assert.equal(promoted.role, "admin");
  assert.equal(promoted.invitedEmail, "Guest@Example.org");
  assert.equal((await req(member, "PATCH", "/v2/billing", { monthlyCapUsd: 17, confirm: true })).status, 200);
  assert.equal((await changeRole("member")).status, 200);
  assert.equal((await req(member, "PATCH", "/v2/billing", { monthlyCapUsd: 19 })).status, 403);
  const own = await (await req(member, "POST", "/v2/tokens", { name: "Created by guest" })).json<{ token: string }>();
  const keep = await (await req(admin, "POST", "/v2/tokens", { name: "Created by founder" })).json<{ token: string }>();
  assert.equal((await req(admin, "DELETE", `/v2/team/members/${guest}?revokeKeys=true`)).status, 204);
  assert.equal((await req(member, "GET", "/v2/me")).status, 401);
  assert.equal((await req(own.token, "GET", "/v2/me")).status, 401);
  await get(keep.token, "/v2/me");
  const again = (await (await create(["PRIMARY@example.org"])).json<InviteBatch>()).invites[0];
  const rejoined = (await tenant.applyMember(await dir.acceptVerifiedInvite(tokenOf(again), guest))).apiKey!;
  assert.equal((await get(rejoined)).members.find(m => m.you)?.invitedEmail, undefined);
  const survivor = await (await req(rejoined, "POST", "/v2/tokens", {})).json<{ token: string }>();
  assert.equal((await req(rejoined, "DELETE", `/v2/team/members/${guest}`)).status, 204);
  await get(survivor.token, "/v2/me");
  const audit = await tenant.listOpsAudit(100);
  for (const action of ["team_renamed", "team_invite_created", "team_member_role", "team_invite_revoked"]) {
    assert.ok(audit.some(a => a.action === action && a.actor === `account:${founder}`), action);
  }
  for (const action of ["self_serve", "key_minted", "team_member_removed"]) {
    assert.ok(audit.some(a => a.action === action && a.actor === `account:${guest}`), action);
  }

  await h.stop();
  const off = await world.start();
  for (const [method, path] of [["GET", "/v2/team"], ...routes]) {
    const response = await off.fetch(path, { method }); // an unknown route requires no authentication
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: { code: "not_found", message: `Route not found: ${method} ${path}` } });
  }
  const me = await (await off.fetch("/v2/me", { bearer: admin })).json<Me>();
  assert.ok(!("team" in me) && !("teamCount" in me) && !("accountId" in me));
});

test("directory accept is single use and revocation and token replacement survive retries", async t => {
  const { stub, sql, save, create, advance } = await inviteDirectory(t);
  await save(guest, "", { identityKeys: ["google:guest"], verifiedEmails: ["guest@example.org"] });
  await save("other");
  const invite = (await create(["guest@example.org"], "admin")).invites[0]!;
  const old = tokenOf(invite);
  assert.equal((await stub.lookupInvite(old)).status, "valid");
  advance(7 * day);
  assert.equal((await stub.lookupInvite(old)).status, "expired");
  await assert.rejects(stub.acceptVerifiedInvite(old, guest), { code: "team_invite_expired" });
  assert.equal((await stub.getTeamRoster(teamId, founder, true)).invites[0]?.status, "expired");
  const reset = (await stub.resendTeamInvite(teamId, founder, invite.id)).invite!;
  assert.equal(reset.status, "pending");
  assert.equal(reset.emailStatus, "sending");
  assert.equal((await stub.lookupInvite(old)).status, "revoked");
  await assert.rejects(stub.acceptVerifiedInvite(old, guest), { code: "team_invite_revoked" });
  const current = tokenOf(reset);
  const results = await Promise.allSettled([stub.acceptVerifiedInvite(current, guest), stub.acceptVerifiedInvite(current, "other")]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(results[0]!.status, "fulfilled");
  const winner = guest;
  const loser = "other";
  assert.equal((await stub.acceptVerifiedInvite(current, winner)).joined, false);
  assert.equal((await stub.lookupInvite(current)).status, "accepted");
  assert.equal((await stub.getMembership(teamId, winner))?.role, "admin");
  await assert.rejects(stub.acceptVerifiedInvite(current, loser), { code: "team_invite_used" });
  await assert.rejects(stub.revokeTeamInvite(teamId, founder, invite.id), { code: "team_invite_used" });
  const [existing, revoked] = (await create(["existing@example.org", "stop@example.org"])).invites;
  await assert.rejects(stub.acceptVerifiedInvite(tokenOf(existing!), winner), { code: "team_invite_wrong_account" });
  await save(guest, "", { identityKeys: ["google:guest"], verifiedEmails: ["existing@example.org"] });
  assert.equal((await stub.acceptVerifiedInvite(tokenOf(existing!), winner)).role, "admin");
  await stub.revokeTeamInvite(teamId, founder, revoked!.id);
  await assert.rejects(stub.acceptVerifiedInvite(tokenOf(revoked!), guest), { code: "team_invite_revoked" });
  await assert.rejects(stub.resendTeamInvite(teamId, founder, revoked!.id), { code: "team_invite_revoked" });
  assert.equal((await stub.lookupInvite("unknown")).status, "not_found");
  await assert.rejects(stub.acceptVerifiedInvite("unknown", guest), { code: "team_invite_not_found" });
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM team_sync WHERE account_id=?", winner).one().n, 1);
  await stub.changeMembership({ tenantId: teamId, action: "remove", accountId: winner, actorId: founder });
  await assert.rejects(stub.acceptVerifiedInvite(current, winner), { code: "team_invite_used" });
});

test("rolling email budgets, invite capacity and acceptance limits", async t => {
  const { stub, sql, create, save, advance } = await inviteDirectory(t);
  let counter = 0;
  const bulk = (count: number) => create(Array.from({ length: count }, () => `guest${counter++}@example.org`));
  assert.equal((await bulk(31)).invites.length, 30);
  assert.equal((await bulk(1)).skipped[0]?.reason, "limit");
  advance(hour);
  const batch = await bulk(25);
  assert.equal(batch.invites.length, 20);
  assert.equal(batch.skipped.length, 5);
  const expireOne = batch.invites[0]!;
  sql.exec("UPDATE team_invites SET expires_at=? WHERE id=?", Date.now() - 1, expireOne.id);
  assert.equal((await bulk(1)).invites.length, 1);
  advance(minute);
  await assert.rejects(stub.resendTeamInvite(teamId, founder, expireOne.id), { code: "team_full" });
  // Prior requests in today's rolling window, including an hour just outside the hourly window.
  sql.exec("DELETE FROM team_email_sends");
  for (let i = 0; i < 199; i++) sql.exec("INSERT INTO team_email_sends VALUES(?,?)", teamId, Date.now() - hour);
  await stub.revokeTeamInvite(teamId, founder, batch.invites[1]!.id);
  await stub.revokeTeamInvite(teamId, founder, batch.invites[2]!.id);
  assert.equal((await bulk(2)).invites.length, 1);
  assert.equal((await stub.resendTeamInvite(teamId, founder, batch.invites[3]!.id)).retryAfter, 23 * 3600);
  advance(23 * hour);
  assert.equal((await bulk(1)).invites.length, 1);
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM team_email_sends").one().n, 2);

  for (let i = 0; i < 99; i++) {
    sql.exec("INSERT INTO team_members(tenant_id,account_id,role,rev,joined_at) VALUES(?,?,'member',1,?)", teamId, `usr_seat${i}`, Date.now());
  }
  await save(guest, "", { identityKeys: ["google:guest"], verifiedEmails: [batch.invites[3]!.email] });
  const token = tokenOf(batch.invites[3]!);
  assert.equal((await bulk(1)).skipped[0]?.reason, "limit");
  await assert.rejects(stub.acceptVerifiedInvite(token, guest), { code: "team_full" });
  sql.exec("DELETE FROM team_members WHERE account_id LIKE 'usr_seat%'");
  for (let i = 0; i < 50; i++) sql.exec("INSERT INTO team_members(tenant_id,account_id,role,rev,joined_at) VALUES(?,?,'member',1,?)", `team${i}`, guest, Date.now());
  await assert.rejects(stub.acceptVerifiedInvite(token, guest), { status: 409, code: "team_membership_limit" });
  assert.equal((await stub.lookupInvite(token)).status, "valid");
  sql.exec("DELETE FROM team_members WHERE tenant_id='team0' AND account_id=?", guest);
  assert.equal((await stub.acceptVerifiedInvite(token, guest)).joined, true);
});


test("concurrent batches reserve the last team seat once and never cross team boundaries", async t => {
  const { stub, create, save, sql } = await inviteDirectory(t);
  // In addition to the founder, 98 seats are occupied and one is available for a pending invite.
  for (let i = 0; i < 98; i++) sql.exec(
    "INSERT INTO team_members(tenant_id,account_id,role,rev,joined_at) VALUES(?,?,'member',1,?)",
    teamId, `usr_seat${i}`, Date.now());
  const results = await Promise.all([create(["one@example.org"]), create(["two@example.org"])]);
  const created = results.flatMap(result => result.invites);
  assert.equal(created.length, 1);
  assert.deepEqual(results.flatMap(result => result.skipped.map(s => s.reason)), ["limit"]);
  const otherTeam = "tnt_other";
  await save("usr_other_admin", otherTeam);
  const id = created[0]!.id;
  await assert.rejects(stub.resendTeamInvite(otherTeam, "usr_other_admin", id), { code: "team_invite_not_found" });
  await assert.rejects(stub.revokeTeamInvite(otherTeam, "usr_other_admin", id), { code: "team_invite_not_found" });
  const token = tokenOf(created[0]!);
  assert.equal((await stub.lookupInvite(token)).status, "valid");
  const stored = sql.exec("SELECT token_hash,token_sealed,origin FROM team_invites WHERE id=?", id).one();
  assert.ok(/^[a-f0-9]{64}$/.test(String(stored.token_hash)) && !String(stored.token_sealed).includes(token));
  assert.equal(stored.origin, "https://primary.example");
});

test("invite acceptance reads the latest proof from an identity still bound to the account", async t => {
  const { stub, sql, create } = await inviteDirectory(t);
  const email = "secondary@example.org";
  const token = tokenOf((await create([email])).invites[0]!);
  const identity = { accountId: guest, tenantId: "", identityKeys: ["github:guest"] };
  await stub.saveConsoleAccount({ ...identity, verifiedEmails: [email] });
  await stub.saveTeamSignIn({ ...identity, verifiedEmails: [] });
  // @ts-expect-error An older Worker can still send its earlier email list during a rollout.
  await assert.rejects(stub.acceptVerifiedInvite(token, guest, [email]), { code: "team_invite_wrong_account" });
  await stub.saveTeamSignIn({ ...identity, verifiedEmails: [email] });
  sql.exec("DELETE FROM console_identities WHERE identity_key=?", "github:guest");
  await assert.rejects(stub.acceptVerifiedInvite(token, guest), { code: "team_invite_wrong_account" });
  assert.equal((await stub.lookupInvite(token)).status, "valid");
});

test("invite signup rolls back every new identity when the invited address is unproved", async t => {
  const { stub, create, sql } = await inviteDirectory(t);
  const token = tokenOf((await create(["target@example.org"])).invites[0]!);
  for (const provider of ["google", "github"]) {
    const identityKeys = [provider + ":mismatch", "email:stranger@example.org"];
    await assert.rejects(stub.createAccountFromEmailInvite(token, { tenantId: "", identityKeys,
      email: "stranger@example.org", verifiedEmails: ["stranger@example.org"] }), { status: 403, code: "team_invite_wrong_account" });
    assert.equal(await stub.lookupConsoleAccount({ identityKeys }), null);
  }
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM console_accounts").one().n, 1);
  assert.equal((await stub.lookupInvite(token)).status, "valid");
});

test("password signup follows a resent invite and clears ended links without creating a membership", async t => {
  const joins: unknown[] = [];
  const { stub, create, sql, advance } = await inviteDirectory(t, { ANALYTICS: { writeDataPoint(point) {
    if (point?.blobs?.[0] === "team_member_joined") joins.push([point.blobs[5], point.doubles?.[11]]);
  } } });
  for (const status of ["revoked", "expired", "accepted", "not_found", "joined"] as const) {
    const email = status + "@example.org";
    const invite = (await create([email])).invites[0]!;
    const token = tokenOf(invite);
    const { account, membership } = await stub.createAccountFromEmailInvite(token, { tenantId: "", email, passwordHash: "fixture",
      identityKeys: ["email:" + email] });
    const id = account.id;
    assert.equal(membership, null);
    assert.deepEqual({ ...sql.exec("SELECT tenant_id,pending_invite_id FROM console_accounts WHERE id=?", id).one() },
      { tenant_id: "", pending_invite_id: invite.id });
    assert.deepEqual(await stub.acceptPendingInviteOnVerified(id), { status: "unverified" });
    assert.equal((await stub.listMemberships(id)).length, 0);
    if (status === "joined") {
      advance(minute);
      const resent = (await stub.resendTeamInvite(teamId, founder, invite.id)).invite!;
      assert.ok(await stub.pendingPasswordInviteToken(id) === tokenOf(resent));
      sql.exec("UPDATE console_accounts SET email_verified=?, email_verified_at=? WHERE id=?", "previous@example.org", Date.now(), id);
      assert.deepEqual(await stub.acceptPendingInviteOnVerified(id), { status: "unverified" });
      sql.exec("UPDATE console_accounts SET email_verified=lower(trim(email)), email_verified_at=? WHERE id=?", Date.now(), id);
      assert.deepEqual(await stub.acceptPendingInviteOnVerified(id), { status, tenantId: teamId, role: "member", rev: 1 });
      assert.equal(sql.exec("SELECT status FROM team_invites WHERE id=?", invite.id).one().status, "accepted");
      assert.equal(sql.exec("SELECT rev FROM team_sync WHERE account_id=?", id).one().rev, 1);
    } else {
      if (status === "revoked") await stub.revokeTeamInvite(teamId, founder, invite.id);
      if (status === "expired") advance(7 * day);
      if (status === "accepted") sql.exec("UPDATE team_invites SET status='accepted', accepted_by='another' WHERE id=?", invite.id);
      if (status === "not_found") sql.exec("DELETE FROM team_invites WHERE id=?", invite.id);
      assert.deepEqual(await stub.acceptPendingInviteOnVerified(id), { status });
      assert.deepEqual(await stub.listMemberships(id), []);
    }
    assert.deepEqual(await stub.acceptPendingInviteOnVerified(id), { status: "none" });
  }
  assert.deepEqual(joins, [["password", 1]]);
});
