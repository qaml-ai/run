import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import { changeTeamMembership, teamRpc } from "../worker/src/teams.ts";
import { sha256Hex } from "../worker/src/crypto.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "../worker/src/tenant/shared.ts";
import type { Env } from "../worker/src/types.ts";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { shortCircuit: true, url:
      "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class RpcTarget {} export class WorkerEntrypoint {} export class WorkflowEntrypoint {}" };
    if (specifier === "cloudflare:workflows") return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    return next(specifier, context);
  },
});
const { TenantDO } = await import("../worker/src/tenant-do.ts");
hooks.deregister();

function object(t: TestContext, env: Env) {
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  let alarm: number | null = null;
  const storage = {
    sql, getAlarm: async () => alarm, setAlarm: async (at: number) => { alarm = at; }, deleteAlarm: async () => { alarm = null; },
    transactionSync<T>(fn: () => T) {
      sql.db.exec("BEGIN");
      try {
        const result = fn();
        sql.db.exec("COMMIT");
        return result;
      } catch (error) {
        sql.db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { stub: new TenantDO({ storage, waitUntil() {} } as unknown as DurableObjectState, env), sql };
}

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
  const tenant = object(t, env);
  const directory = object(t, env);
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
  await directory.changeMembership({ ...founder, action: "role", role: "member" });
  assert.equal((await directory.getMembership(tenantId, "founder"))?.role, "member");
  sql.exec("UPDATE console_accounts SET last_team_id=? WHERE id='founder'", tenantId);
  await directory.changeMembership({ ...founder, action: "remove" });
  assert.deepEqual(await directory.listMemberships("founder"), []);
  assert.equal((await directory.getMembership(tenantId, "founder"))?.role, "removed");
  const row = sql.exec("SELECT first_tenant_id, tenant_id, last_team_id FROM console_accounts WHERE id='founder'").one();
  assert.deepEqual({ ...row }, { first_tenant_id: tenantId, tenant_id: "", last_team_id: null });
  const last = { tenantId, accountId: "other", actorId: "other" };
  await assert.rejects(directory.changeMembership({ ...last, action: "role", role: "member" }), { code: "team_last_admin" });
  await assert.rejects(directory.changeMembership({ ...last, action: "remove" }), { code: "team_last_admin" });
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
