import assert from "node:assert/strict";
import { DurableObject } from "cloudflare:workers";
import app, { TenantDO as BaseTenantDO } from "../../worker/src/index.ts";
import { openSecret, sha256Hex, vaultSecret } from "../../worker/src/crypto.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "../../worker/src/tenant-do.ts";
import type { Env } from "../../worker/src/types.ts";
export { SignupGuardDO } from "../../worker/src/index.ts";

// Keep the previous seven days and the current month reproducible, including the next UTC reset.
Date.now = () => Date.UTC(2026, 11, 2, 12);
type FixtureEnv = Env & { BILLING_CASE: BillingCase; LEGACY: DurableObjectNamespace; READ_ONLY: DurableObjectNamespace };
type Reply = { status: number; body: Record<string, any> };

export class TenantDO extends BaseTenantDO {
  capWrites() {
    return this.ctx.storage.sql.exec<{ writes: number; updatedAt: number | null }>(
      "SELECT total_changes() AS writes, limits_updated_at AS updatedAt FROM tenant_profile WHERE id=1",
    ).one();
  }
  failNextAuditInsert() {
    const sql = this.ctx.storage.sql;
    const exec = sql.exec.bind(sql);
    sql.exec = <T extends Record<string, SqlStorageValue>>(query: string, ...params: SqlStorageValue[]) => {
      if (query.includes("INSERT INTO ops_audit")) {
        sql.exec = exec;
        throw new Error("fixture audit unavailable");
      }
      return exec<T>(query, ...params);
    };
  }
  renameKey(id: string, name: string) { this.ctx.storage.sql.exec("UPDATE api_keys SET name=? WHERE id=?", name, id); }
  forgetOwnedKey() { this.ctx.storage.kv.delete("console_session_key"); }
  addUsage(day: string, usd: number) {
    this.ctx.storage.sql.exec("INSERT INTO usage_daily(day,model,cost_usd) VALUES (?,?,?)", day, "mock/fixture", usd);
  }
}

export class LegacyTenantDO extends DurableObject {
  verifyApiKey() { return { tenantId: "skew", keyId: "fixture", scopes: ["*"] }; }
  getBillingSummary() { return { balanceUsd: 42, recent: [{ id: "entry" }] }; }
  getInfraCredit() { return { remainingUsd: 5 }; }
}

export class ReadOnlyTenantDO extends LegacyTenantDO {
  getBillingControls() { return { monthlyCapControl: { selfServe: true, minUsd: 1, maxUsd: 10000, lastChange: null } }; }
}

function expect(reply: Reply, status: number) {
  assert.equal(reply.status, status, JSON.stringify(reply.body.error));
  return reply.body;
}

function error(reply: Reply, status: number, code: string, message?: string) {
  const body = expect(reply, status);
  assert.equal(body.error.code, code);
  if (message !== undefined) assert.equal(body.error.message, message);
  return body;
}

function fixture(env: FixtureEnv, ctx: ExecutionContext) {
  const stub = (id: string) => env.TENANT_DO.getByName(id) as unknown as DurableObjectStub<TenantDO>;
  const route = async (path: string, method: string, token: string, body?: unknown, bindings: Env = env): Promise<Reply> => {
    const response = await app.fetch(new Request("https://billing.test/v2/" + path, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), bindings, ctx);
    return { status: response.status, body: await response.json() };
  };
  const account = async (id: string = crypto.randomUUID()) => {
    const owner = stub("__console_session_key__:" + id);
    const token = await openSecret(await owner.ensureConsoleSessionKey(id, "cap fixture", {}), vaultSecret(env));
    const patch = (body: unknown, key = token, bindings: Env = env) => route("billing", "PATCH", key, body, bindings);
    const get = async () => expect(await route("billing", "GET", token), 200);
    const mint = async (name: string, scopes = ["billing:write"]) => expect(await route("tokens", "POST", token, { name, scopes }), 201);
    return { id, stub: stub(id), token, get, patch, mint };
  };
  return { env, ctx, stub, route, account };
}

type Fixture = ReturnType<typeof fixture>;
const consoleRequired = "Only a signed-in person can raise the monthly cap. Use Settings › Billing in the console.";
const unavailable = "Billing settings aren't available on this account yet. Try again later today.";
const initialControl = { selfServe: true, minUsd: 1, maxUsd: 10000, lastChange: null };

const cases = {
  async issuers({ env, ctx, stub, route, account }: Fixture) {
    const a = await account();
    const raise = { monthlyCapUsd: 2000, confirm: true };
    const sameName = await a.mint("console-session");
    const renamed = await a.mint("integration");
    await a.stub.renameKey(renamed.id, "console-session");
    for (const key of [sameName, renamed]) error(await a.patch(raise, key.token), 403, "console_required", consoleRequired);
    const readOnly = await a.mint("reader", ["billing:read"]);
    error(await a.patch({ monthlyCapUsd: 90 }, readOnly.token), 403, "forbidden");
    const oauth = "aro_" + crypto.randomUUID();
    const grant = { grantId: "cap", tenantId: a.id, scope: "billing:write", usedAt: Date.now() };
    const records = new Map<string, unknown>([
      [`oauth/tokens/${await sha256Hex(oauth)}.json`, { ...grant, kind: "access", expiresAt: Date.now() + 3600_000 }],
      [`oauth/grants/${a.id}/cap.json`, grant],
    ]);
    const bucket = { get: async (key: string) => records.has(key) ? { json: async () => records.get(key) } : null };
    error(await a.patch(raise, oauth, { ...env, MEDIA_BUCKET: bucket as unknown as R2Bucket }), 403, "forbidden",
      "OAuth tokens cannot access this endpoint");
    expect(await a.patch(raise), 200); // Owner record only.
    expect(await a.patch({ monthlyCapUsd: 150 }, renamed.token), 200);

    // Earlier console sign-ins can have only the directory copy.
    const login = await app.fetch(new Request("https://billing.test/v2/admin/console/oauth-login", {
      method: "POST", headers: { "x-admin-key": env.ADMIN_SECRET!, "content-type": "application/json" },
      body: JSON.stringify({ provider: "github", externalId: "473", login: "captest", emailVerified: true, email: "captest@example.test" }),
    }), env, ctx);
    assert.equal(login.status, 200);
    const { tenantId, apiKey } = await login.json<{ tenantId: string; apiKey: string }>();
    await stub("__console_session_key__:" + tenantId).forgetOwnedKey();
    expect(await route("billing", "PATCH", apiKey, raise), 200);
  },

  async confirmation({ account }: Fixture) {
    const a = await account();
    await a.stub.addUsage("2026-11-30", 67.20);
    await a.stub.addUsage("2026-12-02", 47.83);
    const key = (await a.mint("funding")).token;
    const preview = async (cap: number, message: string, blocksNow: boolean, blocksInDays: number, token: string) => {
      const body = error(await a.patch({ monthlyCapUsd: cap, confirm: false }, token), 409, "confirmation_required",
        message + " Send confirm: true to apply it.");
      assert.deepEqual(body.effect, { message, monthlyCap: { fromUsd: 1000, toUsd: cap, direction: cap > 1000 ? "raise" : "lower",
        roomUsd: Math.max(0, cap - 47.83), monthSpendUsd: 47.83, blocksNow, blocksInDays, trailingDailyUsd: 9.6,
        resetsAt: "2027-01-01T00:00:00.000Z" } });
    };
    await preview(2000, "A $2,000.00 monthly cap lets your agents spend $1,952.17 more this month.", false, 203.35, a.token);
    await preview(20, "You've spent $47.83 this month, so a $20.00 monthly cap stops new runs now, until 00:00 UTC on 2027-01-01.", true, 0, key);
    await preview(50, "At your recent rate of $9.60 a day, a $50.00 monthly cap is reached in about 5 hours. New runs then stop until 00:00 UTC on 2027-01-01.", false, 0.23, key);
    assert.equal((await a.get()).monthlyCapUsd, 1000);
    assert.deepEqual(await a.stub.listOpsAudit(), []);
    // Spend can change after a preview. Reevaluate the same request against the latest usage.
    await a.stub.addUsage("2026-12-01", 2.17);
    const atSpend = error(await a.patch({ monthlyCapUsd: 50 }, key), 409, "confirmation_required");
    assert.equal(atSpend.effect.monthlyCap.monthSpendUsd, 50);
    assert.equal(atSpend.effect.monthlyCap.blocksNow, true);
    expect(await a.patch({ monthlyCapUsd: 100 }, key), 200);
    expect(await a.patch({ monthlyCapUsd: 20, confirm: true }, key), 200);
    assert.equal((await a.get()).monthlyCapUsd, 20);
  },

  async validation({ account }: Fixture) {
    const a = await account();
    for (const value of [undefined, null, [], "100"]) error(await a.patch(value), 400, "invalid_request", "Expected a JSON object.");
    error(await a.patch({ confirm: true }), 400, "invalid_request", "Send `monthlyCapUsd`.");
    for (const monthlyCapUsd of [0, 1.5, "100", null]) {
      error(await a.patch({ monthlyCapUsd }), 400, "invalid_request", "`monthlyCapUsd` must be whole dollars from $1 to $10,000.");
    }
    for (const body of [{ extra: 1, monthlyCapUsd: 90 }, { autoTopUp: {} }]) {
      error(await a.patch(body), 400, "invalid_request", "`PATCH /v2/billing` takes only `monthlyCapUsd` and `confirm`.");
    }
    error(await a.patch({ monthlyCapUsd: 100, confirm: 1 }), 400, "invalid_request", "`confirm` must be true or false.");
    error(await a.patch({ monthlyCapUsd: 10001 }), 400, "cap_above_self_serve_max",
      "Monthly caps above $10,000 are set by camelRun support: email support@camelai.com.");
    assert.deepEqual(await a.stub.listOpsAudit(), []);
    await a.stub.updateTenantLimits({ monthlyCapUsd: 0 });
    const key = (await a.mint("funding")).token;
    expect(await a.patch({ monthlyCapUsd: 10000 }, key), 200);
    expect(await a.patch({ monthlyCapUsd: 1 }, key), 200);
  },

  async managed({ account }: Fixture) {
    for (const id of ["internal", "reserve"]) {
      const a = await account(id);
      if (id === "internal") await a.stub.updateTenantLimits({ billingMode: "internal" });
      const before = await a.get();
      assert.deepEqual(before.monthlyCapControl, { ...initialControl, selfServe: false });
      const audit = await a.stub.listOpsAudit();
      error(await a.patch({ monthlyCapUsd: 100, confirm: true }), 409, "cap_managed_by_camelrun",
        "camelRun manages this account's billing. To change the monthly cap, email support@camelai.com.");
      assert.deepEqual(await a.get(), before);
      assert.deepEqual(await a.stub.listOpsAudit(), audit);
    }
  },

  async audit({ account }: Fixture) {
    const a = await account();
    await a.stub.addCredits({ refId: "grant:cap", amountUsd: 3, kind: "grant" });
    const page = await a.stub.getBillingPage({ limit: 50 });
    const infra = await a.stub.getInfraCredit();
    assert.deepEqual(await a.get(), { ...page, ...(infra && { infraCreditUsd: infra.remainingUsd }), monthlyCapControl: initialControl });

    const api = await a.mint("integration");
    for (const [from, to, token, actor, by] of [
      [1000, 1200, a.token, "console", "console"],
      [1200, 80, api.token, "api_key:" + api.prefix, "api_key"],
    ] as const) {
      const auditBefore = await a.stub.listOpsAudit();
      if (by === "console") error(await a.patch({ monthlyCapUsd: to }), 409, "confirmation_required");
      const saved = expect(await a.patch({ monthlyCapUsd: to, confirm: true }, token), 200);
      const [row, ...earlier] = await a.stub.listOpsAudit();
      assert.deepEqual(earlier, auditBefore);
      assert.deepEqual(row, { id: row.id, at: row.at, action: "self_serve", field: "monthly_cap_usd", actor,
        oldValue: String(from), newValue: String(to), reason: null });
      const control = { ...initialControl, lastChange: { at: row.at, by, ...(by === "api_key" && { keyPrefix: api.prefix }) } };
      assert.deepEqual(saved, { monthlyCapUsd: to, monthlyCapControl: control });
      assert.deepEqual((await a.get()).monthlyCapControl, control);
      const writes = await a.stub.capWrites();
      assert.equal(writes.updatedAt, Date.now());
      assert.deepEqual(expect(await a.patch({ monthlyCapUsd: to }, token), 200), saved);
      assert.deepEqual(await a.stub.capWrites(), writes);
      assert.deepEqual(await a.stub.listOpsAudit(), [row, ...earlier]);
    }
    await a.stub.updateTenantLimits({ monthlyCapUsd: 75, audit: { actor: "console", reason: "support request" } });
    const [operator] = await a.stub.listOpsAudit();
    assert.equal(operator.action, "update_limits");
    const before = await a.get();
    assert.deepEqual(before.monthlyCapControl.lastChange, { at: operator.at, by: "support" });

    const rows = await a.stub.listOpsAudit();
    await a.stub.failNextAuditInsert();
    error(await a.patch({ monthlyCapUsd: 60 }, api.token), 500, "internal_error");
    assert.deepEqual(await a.get(), before);
    assert.deepEqual(await a.stub.listOpsAudit(), rows);
    const lower = () => a.patch({ monthlyCapUsd: 60 }, api.token);
    const [first, retry] = await Promise.all([lower(), lower()]);
    assert.deepEqual(expect(first, 200), expect(retry, 200));
    const [change, ...old] = await a.stub.listOpsAudit();
    assert.equal(change.newValue, "60");
    assert.deepEqual(old, rows);
  },

  async rollout({ env, account, stub, route }: Fixture) {
    const a = await account("skew");
    const key = (await a.mint("funding")).token;
    const mixed = (id: string, replacement: unknown) => ({ ...env, TENANT_DO: {
      idFromName: (name: string) => name, get: (name: string) => name === id ? replacement : stub(name),
    } }) as unknown as Env;
    const legacy = env.LEGACY.getByName("skew");
    const old = mixed(a.id, legacy);
    assert.deepEqual(expect(await route("billing", "GET", a.token, undefined, old), 200),
      { balanceUsd: 42, infraCreditUsd: 5, recent: [{ id: "entry" }] });
    error(await a.patch({ monthlyCapUsd: 90 }, a.token, old), 503, "billing_settings_unavailable", unavailable);
    error(await a.patch({ monthlyCapUsd: 90 }, a.token, mixed(a.id, env.READ_ONLY.getByName(a.id))),
      503, "billing_settings_unavailable", unavailable);

    const before = await a.get();
    const outage = () => { throw new Error("fixture outage"); };
    const brokenRead = new Proxy(stub(a.id), { get(target, prop) {
      return prop === "getBillingControls" ? outage : Reflect.get(target, prop, target);
    } });
    const { monthlyCapControl, ...page } = before;
    assert.deepEqual(monthlyCapControl, initialControl);
    assert.deepEqual(expect(await route("billing", "GET", a.token, undefined, mixed(a.id, brokenRead)), 200), page);

    for (const directory of [legacy, { isConsoleSessionToken: outage }]) {
      const bindings = mixed(CONSOLE_ACCOUNTS_DO_NAME, directory);
      error(await a.patch({ monthlyCapUsd: 90 }, key, bindings), 503, "billing_settings_unavailable", unavailable);
      error(await a.patch({ monthlyCapUsd: 1100, confirm: true }, a.token, bindings), 503, "billing_settings_unavailable", unavailable);
    }
    assert.deepEqual(await a.get(), before);
    assert.deepEqual(await a.stub.listOpsAudit(), []);
  },
};

export type BillingCase = keyof typeof cases;
export default {
  async test(_controller: unknown, env: FixtureEnv, ctx: ExecutionContext) {
    await cases[env.BILLING_CASE](fixture(env, ctx));
  },
};
