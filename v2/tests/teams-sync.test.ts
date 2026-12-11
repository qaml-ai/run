import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { teamObject } from "./helpers/team-directory.ts";
import { changeTeamMembership, storeIssuedKey, teamRpc } from "../worker/src/teams.ts";
import { sha256Hex } from "../worker/src/crypto.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "../worker/src/tenant/shared.ts";
import type { Env } from "../worker/src/types.ts";

const tenantId = "tnt_teams";
async function setup(t: TestContext) {
  let offline = false;
  const env = { TEAMS_ENABLED: "true", ALLOW_DEV_VAULT_SECRET: "1", TENANT_DO: {
    idFromName: (name: string) => name, get(id: string) {
      if (id === CONSOLE_ACCOUNTS_DO_NAME) return directory.stub;
      if (offline) throw new Error("tenant unavailable");
      return tenant.stub;
    },
  } } as unknown as Env;
  const tenant = teamObject(t, env);
  const directory = teamObject(t, env);
  await tenant.stub.initTenant({ tenantId, name: "team", keyId: "initial", keyPrefix: "test", keyHash: "fixture" });
  const save = (accountId: string, home: string) => directory.stub.saveConsoleAccount({ accountId, tenantId: home, identityKeys: [] });
  await save("founder", tenantId);
  return { env, tenant: tenant.stub, directory: directory.stub, sql: directory.sql, save, offline(value: boolean) { offline = value; } };
}

test("member keys converge, demotion rewrites the same key, and a tombstone refuses a delayed admin revision", async t => {
  const { tenant } = await setup(t);
  const admin = { accountId: "founder", role: "admin" as const, rev: 1 };
  const results = await Promise.all(Array.from({ length: 6 }, () => tenant.applyMember(admin)));
  const key = results[0]!.apiKey;
  assert.ok(key && results.every(r => r.apiKey === key));
  assert.equal(results.filter(r => r.status === "applied").length, 1);
  assert.equal((await tenant.listApiKeys()).filter(k => k.name === "console-member").length, 1);
  const hash = await sha256Hex(key);
  await tenant.applyMember({ ...admin, role: "member", rev: 2 });
  assert.deepEqual((await tenant.verifyApiKey(hash))?.scopes, ["member"]);
  await tenant.applyMember({ ...admin, role: "removed", rev: 3 });
  assert.deepEqual(await tenant.applyMember(admin), { status: "stale", rev: 3, apiKey: null });
  assert.equal(await tenant.verifyApiKey(hash), null);
  assert.deepEqual(await tenant.getMemberMirror("founder"), { accountId: "founder", role: "removed", rev: 3 });
  const firstJoin = await tenant.applyMember({ ...admin, rev: 4 });
  // The directory coalesced an unacknowledged removal (5) and a rejoin (6) into one sync row.
  const laterJoin = await tenant.applyMember({ ...admin, rev: 6 });
  assert.ok(laterJoin.apiKey && firstJoin.apiKey && laterJoin.apiKey !== firstJoin.apiKey);
  assert.equal(await tenant.verifyApiKey(await sha256Hex(firstJoin.apiKey)), null);
});

test("backfill preserves demotions and tombstones; the last admin cannot be demoted, removed, or leave", async t => {
  const { directory, sql, save } = await setup(t);
  await save("other", tenantId);
  assert.deepEqual((await directory.listMemberships("founder")).map(m => m.role), ["admin"]);
  assert.deepEqual((await directory.listTeamMembers(tenantId)).map(m => m.role), ["admin", "admin"]);
  const founder = { tenantId, accountId: "founder", actorId: "other" };
  await directory.changeMembershipWithOAuthCutoffs({ ...founder, action: "role", role: "member" });
  assert.equal((await directory.getMembership(tenantId, "founder"))?.role, "member");
  sql.exec("UPDATE console_accounts SET last_team_id=? WHERE id='founder'", tenantId);
  await directory.changeMembershipWithOAuthCutoffs({ ...founder, action: "remove" });
  assert.deepEqual(await directory.listMemberships("founder"), []);
  assert.equal((await directory.getMembership(tenantId, "founder"))?.role, "removed");
  const row = sql.exec("SELECT first_tenant_id, tenant_id, last_team_id FROM console_accounts WHERE id='founder'").one();
  assert.deepEqual({ ...row }, { first_tenant_id: tenantId, tenant_id: "", last_team_id: null });
  const last = { tenantId, accountId: "other", actorId: "other" };
  await assert.rejects(directory.changeMembershipWithOAuthCutoffs({ ...last, action: "role", role: "member" }), { code: "team_last_admin" });
  await assert.rejects(directory.changeMembershipWithOAuthCutoffs({ ...last, action: "remove" }), { code: "team_last_admin" });
  assert.equal((await directory.getMembership(tenantId, "other"))?.rev, 1);
});

test("a failed removal stays pending across retries, ignores an old acknowledgment and is enforced by the alarm", async t => {
  const { env, tenant, directory, sql, save, offline } = await setup(t);
  await save("guest", "");
  const guest = { tenantId, accountId: "guest" };
  const joined = await changeTeamMembership(env, { ...guest, action: "add", role: "member", invitedBy: "founder", inviteId: "invite" });
  const hash = await sha256Hex(joined.apiKey!);
  const remove = { ...guest, action: "remove" as const, actorId: "guest" };
  offline(true);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(changeTeamMembership(env, remove), { code: "team_change_pending", status: 503 });
  }
  await directory.ackTeamSync(tenantId, "guest", joined.rev);
  assert.equal(sql.exec("SELECT rev FROM team_sync").one().rev, 2);
  assert.equal(sql.exec("SELECT retry FROM camelrun_alarm_jobs WHERE id='directory:team-sync'").one().retry, "retry");
  offline(false);
  await directory.alarm();
  assert.equal(await tenant.verifyApiKey(hash), null);
  assert.equal(sql.exec("SELECT rev FROM team_sync").toArray().length, 0);
  assert.equal((await changeTeamMembership(env, remove)).rev, 2);
  const rejoined = await changeTeamMembership(env, { ...guest, action: "add", role: "member", invitedBy: "founder", inviteId: "again" });
  assert.equal(rejoined.rev, 3);
  assert.ok(rejoined.apiKey && rejoined.apiKey !== joined.apiKey);
});


test("team writes stay off by default and an older directory or tenant fails closed", async () => {
  await assert.rejects(changeTeamMembership({} as Env, {
    tenantId, accountId: "guest", action: "remove", actorId: "guest",
  }), { code: "not_found" });
  await assert.rejects(teamRpc(async () => { throw new Error('RPC receiver does not implement the method "changeMembership"'); }),
    { code: "do_update_pending", status: 503 });
});

test("a pending key purge survives rejoin, and a delayed retry keeps keys minted after rejoin", async t => {
  const { env, tenant, directory, save, offline } = await setup(t);
  const accountId = "guest";
  await save(accountId, "");
  const add = { tenantId, accountId, action: "add" as const, role: "member" as const, invitedBy: "founder", inviteId: "invite" };
  await changeTeamMembership(env, add);
  const mint = async (id: string, scopes = ["member"]) => tenant.createTeamApiKey({
    id, name: id, prefix: "test", keyHash: await sha256Hex(id), scopes, createdByAccountId: accountId,
  }, true);
  await mint("before");
  await assert.rejects(mint("stale-admin", ["*"]), { code: "forbidden" });
  offline(true);
  await assert.rejects(changeTeamMembership(env, { tenantId, accountId, action: "remove", actorId: "founder", revokeKeys: true }),
    { code: "team_change_pending" });
  const removal = (await directory.getMembership(tenantId, accountId))!;
  offline(false);
  await changeTeamMembership(env, add);
  assert.equal(await tenant.verifyApiKey(await sha256Hex("before")), null);
  await mint("after");
  await tenant.applyMemberWithKeyRevocation(removal, removal.rev);
  assert.ok(await tenant.verifyApiKey(await sha256Hex("after")));
  await changeTeamMembership(env, { tenantId, accountId, action: "remove", actorId: "founder", revokeKeys: true });
  await assert.rejects(mint("stale-issuer"), { code: "unauthorized" });
});

test("OAuth cutoffs survive a founder demotion, pending removal, rejoin and flag rollback", async t => {
  const { env, tenant, directory, save, offline } = await setup(t);
  const { checkOAuthAccess } = await import("../worker/src/oauth.ts");
  await save("other", tenantId);
  const input = { tenantId, accountId: "founder", actorId: "other" };
  const issuedAt = Date.now() - 1_000;
  await tenant.applyMember((await directory.getMembership(tenantId, "founder"))!);
  await changeTeamMembership(env, { ...input, action: "role", role: "member" });
  assert.equal(await tenant.checkOAuthAccess({ issuedAt }), false);
  assert.equal(await tenant.checkOAuthAccess({ accountId: "founder", issuedAt }), true);
  offline(true);
  await assert.rejects(changeTeamMembership(env, { ...input, action: "remove" }), { code: "team_change_pending" });
  // Acceptance coalesces the unacknowledged removal into the new revision.
  const rejoin = await directory.changeMembershipWithOAuthCutoffs({ ...input, action: "add", invitedBy: "other", inviteId: "again", role: "member" });
  offline(false);
  await directory.alarm();
  assert.equal((await tenant.getMemberMirror("founder"))?.rev, rejoin.rev);
  env.TEAMS_ENABLED = "false";
  assert.equal(await checkOAuthAccess(env, tenantId, { issuedAt }), false);
  assert.equal(await checkOAuthAccess(env, tenantId, { accountId: "founder", issuedAt }), false);
  assert.equal(await checkOAuthAccess(env, tenantId, { accountId: "founder", issuedAt: rejoin.removedGrantCutoff! + 1 }), true);
});

test("demotion alarm revokes elevated creator-bound keys while keeping narrow keys, and B1 blocks stale keys before sync", async t => {
  const { env, tenant, directory, save, offline } = await setup(t);
  (env as unknown as Record<string, unknown>).PUBLIC_HOSTNAMES = "primary.example";
  await save("co_admin", "");
  await changeTeamMembership(env, { tenantId, accountId: "co_admin", action: "add", role: "admin", invitedBy: "founder", inviteId: "tinv_co" });
  const mint = async (id: string, scopes: string[]) => tenant.createTeamApiKey({
    id, name: id, prefix: "test", keyHash: await sha256Hex(id), scopes, createdByAccountId: "co_admin",
  }, false);
  await mint("co_star", ["*"]);
  await mint("co_team_write", ["team:write"]);
  await mint("co_billing", ["billing:read"]);
  await mint("co_narrow", ["agent:read"]);
  const staleKeyAuth = { kind: "tenant" as const, tenantId, keyId: "co_star", createdByAccountId: "co_admin", scopes: ["*"] };
  // B2: a child key minted by a creator-bound key inherits createdByAccountId.
  await storeIssuedKey(env, tenant as unknown as Parameters<typeof storeIssuedKey>[1], staleKeyAuth, {
    id: "co_child",
    name: "co_child",
    prefix: "test",
    keyHash: await sha256Hex("co_child"),
    scopes: ["*"],
  });
  const childVerified = await tenant.verifyApiKey(await sha256Hex("co_child"));
  assert.equal(childVerified?.createdByAccountId, "co_admin");

  // Simulate directory-first demotion while TenantDO is unreachable.
  offline(true);
  await assert.rejects(
    changeTeamMembership(env, { tenantId, accountId: "co_admin", action: "role", role: "member", actorId: "founder" }),
    { code: "team_change_pending", status: 503 },
  );
  offline(false);

  // Before TenantDO catches up, B1+B2 reject team mutations via directory (invites, role changes, self-leave)
  // for both the parent creator-bound key and its child key (renameTeam checks the tenant mirror once synced).
  const { renameTeamFor, createTeamInvitesFor, teamActorId } = await import("../worker/src/team-service.ts");
  const childKeyAuth = { kind: "tenant" as const, tenantId, keyId: "co_child", createdByAccountId: "co_admin", scopes: ["*"] };
  assert.equal(teamActorId(childKeyAuth), "co_admin");
  for (const staleAuth of [staleKeyAuth, childKeyAuth]) {
    await assert.rejects(
      createTeamInvitesFor(env, staleAuth, { emails: ["evil@example.org"], role: "admin" }),
      { status: 403, code: "forbidden" },
    );
  }
  await assert.rejects(
    changeTeamMembership(env, { tenantId, accountId: "co_admin", action: "role", role: "admin", actorId: "co_admin" }),
    { status: 403, code: "forbidden" },
  );
  await assert.rejects(
    changeTeamMembership(env, { tenantId, accountId: "co_admin", action: "remove", actorId: "co_admin", selfLeave: false }),
    { status: 403, code: "forbidden" },
  );

  // Directory alarm delivers the demotion to TenantDO: elevated keys (including B2 child) are revoked, narrow key survives,
  // and renameTeam rejects 403.
  await directory.alarm();
  assert.equal(await tenant.verifyApiKey(await sha256Hex("co_star")), null);
  assert.equal(await tenant.verifyApiKey(await sha256Hex("co_child")), null);
  assert.equal(await tenant.verifyApiKey(await sha256Hex("co_team_write")), null);
  assert.equal(await tenant.verifyApiKey(await sha256Hex("co_billing")), null);
  assert.ok(await tenant.verifyApiKey(await sha256Hex("co_narrow")));
  await assert.rejects(renameTeamFor(env, staleKeyAuth, "Hijacked"), { status: 403, code: "forbidden" });
  await assert.rejects(renameTeamFor(env, childKeyAuth, "Hijacked Child"), { status: 403, code: "forbidden" });
});
