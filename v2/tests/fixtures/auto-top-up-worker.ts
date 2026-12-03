import { DurableObject } from "cloudflare:workers";
import app, { TenantDO as BaseTenantDO } from "../../worker/src/index.ts";
import { AUTO_TOP_UP_JOB, type AutoTopUp, type AutoTopUpAuth } from "../../worker/src/auto-top-up.ts";
import { mintTenantApiKey, openSecret, vaultSecret } from "../../worker/src/crypto.ts";
import { extractApiError, toApiErrorResponse, type Env } from "../../worker/src/types.ts";

export { AgentDO, VoiceCallDO } from "../../worker/src/index.ts";
export class TenantDO extends BaseTenantDO {
  // The test drives delivery and elapsed time. The real scheduler still stores and dispatches each job.
  constructor(ctx: DurableObjectState, env: Env) { super(ctx, { ...env }); }
  private authChecks = 0;
  override async verifyApiKey(hash: string) {
    this.authChecks++;
    return super.verifyApiKey(hash);
  }
  async setEnablingKey(keyId: string | null) { this.ctx.storage.kv.put("fixture_enabling_key", keyId); }
  protected override canEnableCharges(auth: AutoTopUpAuth) {
    const enablingKey = this.ctx.storage.kv.get<string | null>("fixture_enabling_key");
    return enablingKey ? auth.keyId === enablingKey : super.canEnableCharges(auth);
  }
  async setFlag(on: boolean) { this.env.STRIPE_AUTO_TOP_UP = on ? "on" : undefined; }
  override async alarm() {}
  async fire() { if (this.alarmJobs.dueAt(AUTO_TOP_UP_JOB) !== undefined) await super.alarm(); }

  async advance(ms: number) {
    this.ctx.storage.sql.exec("UPDATE auto_top_up SET attempt_created_at = attempt_created_at - ?", ms);
    const time = this.alarmJobs.dueAt(AUTO_TOP_UP_JOB);
    if (time !== undefined) await this.alarmJobs.push({ id: AUTO_TOP_UP_JOB, fn: AUTO_TOP_UP_JOB, time: time - ms, retry: "retry" });
  }

  async forbidTopUpCheck() {
    (this as unknown as { autoTopUp: AutoTopUp }).autoTopUp.maybeTopUp = async () => { throw new Error("Unexpected balance check"); };
  }
  async orphanAttempt() {
    // Process death after the row commits, before Stripe sees the create.
    this.ctx.storage.sql.exec(`UPDATE auto_top_up SET attempt_id=?, attempt_state='open', attempt_amount_cents=amount_cents,
      attempt_customer_id=customer_id, attempt_payment_method_id=payment_method_id, attempt_created_at=?`, crypto.randomUUID(), Date.now());
    await this.alarmJobs.cancel(AUTO_TOP_UP_JOB);
  }

  async oldMonth() { this.ctx.storage.sql.exec("UPDATE usage_daily SET day='2000-01-01'"); }
  async rollbackAlarm(rollback: boolean) {
    this.env.STRIPE_AUTO_TOP_UP = rollback ? undefined : "on";
    if (rollback) await this.alarmJobs.cancel(AUTO_TOP_UP_JOB);
  }
  async failCreditOnce(on: boolean) {
    this.ctx.storage.sql.exec(on ? `CREATE TRIGGER fixture_crash BEFORE INSERT ON credit_ledger WHEN NEW.kind='topup'
      BEGIN SELECT RAISE(ABORT, 'fixture interrupted before receipt'); END` : "DROP TRIGGER fixture_crash");
  }

  async snapshot() {
    const sql = this.ctx.storage.sql;
    const hasTable = sql.exec("SELECT 1 FROM sqlite_master WHERE name='auto_top_up'").toArray().length > 0;
    const cap = sql.exec<{ cap: number }>("SELECT monthly_cap_usd AS cap FROM tenant_profile").one().cap;
    const revision = (this as unknown as { autoTopUp: AutoTopUp }).autoTopUp.summary().revision;
    return { cap, monthSpendUsd: this.getMonthSpendUsd(), hasTable, authChecks: this.authChecks, revision,
      row: hasTable ? sql.exec("SELECT * FROM auto_top_up").toArray()[0] ?? null : null, due: this.alarmJobs.dueAt(AUTO_TOP_UP_JOB) ?? null,
      credits: sql.exec("SELECT ref_id, amount_usd, note FROM credit_ledger WHERE kind='topup' AND ref_id LIKE 'stripe:%'").toArray(),
      unlocks: sql.exec("SELECT actor, reason, field, old_value, new_value FROM ops_audit WHERE action='auto_top_up_unlock'").toArray() };
  }

  // Batch one operation and its observation in a single RPC for the seeded test.
  async step(op: string, data: Record<string, any>) {
    let code: string | undefined;
    const auth = { kind: "tenant" as const, keyId: data.keyId, scopes: ["*"] };
    switch (op) {
      case "settings":
        try { await this.changeAutoTopUp(auth, "settings", data.patch, ""); }
        catch (error) {
          const info = extractApiError(error);
          if (info?.status !== 409 && info?.code !== "auto_top_up_forbidden") throw error;
          code = info.code;
        }
        break;
      case "remove": await this.changeAutoTopUp(auth, "remove", {}, ""); break;
      case "unlock": await this.unlockAutoTopUp("ops", "model", data.attemptId, (await this.snapshot()).revision); break;
      case "alarm": await this.fire(); break;
      case "advance": await this.advance(data.ms); break;
      case "settle": await this.settleUsage({ refId: data.refId ?? crypto.randomUUID(), skipLedger: data.skipLedger, model: "fixture", inputTokens: 1, outputTokens: 1,
        costUsd: data.cost, vmMs: 0 }); break;
      case "old-credit": await this.addCredits({ amountUsd: data.amount, refId: data.refId, kind: "topup" }); break;
      case "credit": await this.addCredits({ amountUsd: data.amount, refId: crypto.randomUUID() }); break;
      case "cap": await this.updateTenantLimits({ monthlyCapUsd: data.cap }); break;
      case "suspend": await this.suspendAbuse("billing test", "ops"); break;
      case "legacy-schema": this.ctx.storage.sql.exec("ALTER TABLE auto_top_up DROP COLUMN revision"); break;
      case "empty-table": this.ctx.storage.sql.exec("DELETE FROM auto_top_up"); break;
      default: throw new Error("Unknown model step");
    }
    return { ...await this.snapshot(), code };
  }
}

// No auto top-up RPCs at all, as on the previous deploy.
export class LegacyTenantDO extends DurableObject {
  async verifyApiKey() { return { tenantId: "tnt_legacy", keyId: "key", scopes: ["*"] }; }
  async getBillingPage() { return { balanceUsd: 0, recent: [], usage: [] }; }
  async getInfraCredit() { return null; }
}

type FixtureEnv = Env & { LEGACY: DurableObjectNamespace<LegacyTenantDO> };
export default {
  async fetch(request: Request, env: FixtureEnv, ctx: ExecutionContext) {
    const [, prefix, id, op] = new URL(request.url).pathname.split("/");
    if (prefix !== "fixture") {
      if (request.headers.has("x-old-do")) env = { ...env, TENANT_DO: env.LEGACY as unknown as Env["TENANT_DO"] };
      if (request.headers.has("x-worker-flag")) env = { ...env, STRIPE_AUTO_TOP_UP: request.headers.get("x-worker-flag") === "on" ? "on" : undefined };
      return app.fetch(request, env, ctx);
    }
    const ns = env.TENANT_DO as unknown as DurableObjectNamespace<TenantDO>;
    const tenant = ns.getByName(id);
    const data = await request.json<Record<string, any>>();
    let result: unknown;
    try {
      switch (op) {
        case "init": {
          const key = await mintTenantApiKey(id);
          await tenant.initTenant({ tenantId: id, name: id, keyId: key.id, keyHash: key.keyHash, keyPrefix: key.prefix, initialCreditsUsd: data.balance ?? 0 });
          const sealed = await ns.getByName(`__console_session_key__:${id}`).ensureConsoleSessionKey(id, id, {});
          const enabling = await mintTenantApiKey(id), reader = await mintTenantApiKey(id), runner = await mintTenantApiKey(id);
          for (const [scoped, scope] of [[enabling, "*"], [reader, "billing:read"], [runner, "agent:run"]] as const) {
            await tenant.createApiKey({ id: scoped.id, name: scope, keyHash: scoped.keyHash, prefix: scoped.prefix, scopes: [scope] });
          }
          await tenant.setEnablingKey(enabling.id);
          result = { api: key.token, enabling: enabling.token, reader: reader.token, runner: runner.token,
            console: await openSecret(sealed, vaultSecret(env)), keyIds: { enabling: enabling.id, api: key.id } };
          break;
        }
        case "snapshot": result = await tenant.snapshot(); break;
        case "forbid-check": await tenant.forbidTopUpCheck(); break;
        case "orphan": await tenant.orphanAttempt(); break;
        case "old-month": await tenant.oldMonth(); break;
        case "flag": await tenant.setFlag(data.on); break;
        case "production-rule": await tenant.setEnablingKey(null); break;
        case "rollback": await tenant.rollbackAlarm(data.on); break;
        case "crash": await tenant.failCreditOnce(data.on); break;
        default: result = await tenant.step(op, data);
      }
    } catch (error) { return toApiErrorResponse(error); }
    return Response.json(result ?? null);
  },
};
