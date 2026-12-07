import { registerHooks } from "node:module";
import type { TestContext } from "node:test";
import type { Env } from "../../worker/src/types.ts";
import { nodeSqlStorage } from "./node-sql.ts";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { shortCircuit: true, url:
      "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class RpcTarget {} export class WorkerEntrypoint {} export class WorkflowEntrypoint {}" };
    if (specifier === "cloudflare:workflows") return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    return next(specifier, context);
  },
});
const { TenantDO } = await import("../../worker/src/tenant-do.ts");
hooks.deregister();

export function teamObject(t: TestContext, env: Env) {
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

export const teamId = "tnt_invites";
export const founder = "usr_founder";
export async function inviteDirectory(t: TestContext, options: Partial<Env> = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  const env = { TEAMS_ENABLED: "true", PUBLIC_HOSTNAMES: "primary.example,alias.example", ALLOW_DEV_VAULT_SECRET: "1",
    EMAIL_OUTBOX: "memory", TENANT_DO: { idFromName: (id: string) => id, get: () => ({ getProfile: async () => ({ name: "Shared team" }) }) },
    ...options } as unknown as Env;
  const { stub, sql } = teamObject(t, env);
  const save = (accountId: string, tenantId = "", extra?: Partial<Parameters<typeof stub.saveConsoleAccount>[0]>) =>
    stub.saveConsoleAccount({ accountId, tenantId, name: accountId, identityKeys: [], ...extra });
  await save(founder, teamId, { email: "founder@example.org" });
  const create = (emails: string[], role: "admin" | "member" = "member", actor = founder) =>
    stub.createTeamInvites(teamId, actor, emails, role);
  return { stub, sql, env, save, create, advance(ms: number) { t.mock.timers.tick(ms); } };
}
