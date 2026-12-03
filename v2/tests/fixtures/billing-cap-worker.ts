import assert from "node:assert/strict";
import { DurableObject } from "cloudflare:workers";
import app, { TenantDO as BaseTenantDO } from "../../worker/src/index.ts";
import { mintTenantApiKey, sha256Hex } from "../../worker/src/crypto.ts";
import type { Env } from "../../worker/src/types.ts";
export { SignupGuardDO } from "../../worker/src/index.ts";

// Fix the billing month and its next UTC reset.
Date.now = () => Date.UTC(2026, 11, 2, 12);
type FixtureEnv = Env & { BILLING_CASE: BillingCase; LEGACY: DurableObjectNamespace; READ_ONLY: DurableObjectNamespace };
type Reply = { status: number; body: Record<string, any> };

function withTenant(env: FixtureEnv, id: string, replacement: unknown): Env {
  return { ...env, TENANT_DO: {
    idFromName: (name: string) => name, get: (name: string) => name === id ? replacement : env.TENANT_DO.getByName(name),
  } } as unknown as Env;
}

export class TenantDO extends BaseTenantDO {
  setTime(now: number) { Date.now = () => now; }
  capWrites() {
    return this.ctx.storage.sql.exec<{ writes: number; updatedAt: number | null }>(
      "SELECT total_changes() AS writes, limits_updated_at AS updatedAt FROM tenant_profile WHERE id=1",
    ).one();
  }
  failNextSql(fragment: string) {
    const sql = this.ctx.storage.sql;
    const exec = sql.exec.bind(sql);
    sql.exec = <T extends Record<string, SqlStorageValue>>(query: string, ...params: SqlStorageValue[]) => {
      if (query.includes(fragment)) {
        sql.exec = exec;
        throw new Error("fixture SQL failure");
      }
      return exec<T>(query, ...params);
    };
  }
  hasSchemaObject(name: string) {
    return this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name=?", name).toArray().length > 0;
  }
  restrictKey(id: string) { this.ctx.storage.sql.exec(`UPDATE api_keys SET scopes_json='["billing:read"]' WHERE id=?`, id); }
  storeNegativeCap() { this.ctx.storage.sql.exec("UPDATE tenant_profile SET monthly_cap_usd=-1 WHERE id=1"); }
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
  getBillingPage() { return { recent: [{ id: "paged" }], nextCursor: null }; }
  getBillingControls() { throw new Error("fixture controls unavailable"); }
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
  const mixed = (id: string, replacement: unknown) => withTenant(env, id, replacement);
  const routeRaw = async (path: string, method: string, token: string, body?: string, bindings: Env = env): Promise<Reply> => {
    const response = await app.fetch(new Request("https://billing.test/v2/" + path, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body,
    }), bindings, ctx);
    return { status: response.status, body: await response.json() };
  };
  const route = (path: string, method: string, token: string, body?: unknown, bindings: Env = env) =>
    routeRaw(path, method, token, JSON.stringify(body), bindings);
  const account = async (id: string = crypto.randomUUID()) => {
    const { token, keyHash, prefix, id: keyId } = await mintTenantApiKey(id);
    await stub(id).initTenant({ tenantId: id, name: "cap fixture", keyHash, keyPrefix: prefix, keyId });
    const patch = (body: unknown, key = token, bindings: Env = env) => route("billing", "PATCH", key, body, bindings);
    const get = async () => expect(await route("billing", "GET", token), 200);
    const mint = async (name: string, scopes = ["billing:write"]) => expect(await route("tokens", "POST", token, { name, scopes }), 201);
    return { id, stub: stub(id), token, get, patch, mint };
  };
  return { env, mixed, route, routeRaw, account };
}

type Fixture = ReturnType<typeof fixture>;
const unavailable = "Billing settings aren't available on this account yet. Try again later today.";
const initialControl = { selfServe: true, minUsd: 1, maxUsd: 10000 };

const cases = {
  async permissions({ env, account, routeRaw }: Fixture) {
    const a = await account();
    const raise = { monthlyCapUsd: 2000, confirm: true };
    const readOnly = await a.mint("reader", ["billing:read"]);
    error(await a.patch({ monthlyCapUsd: 90 }, readOnly.token), 403, "forbidden");
    const oversized = " ".repeat(16 * 1024 + 1);
    error(await routeRaw("billing", "PATCH", "", oversized), 401, "unauthorized");
    error(await routeRaw("billing", "PATCH", readOnly.token, oversized), 403, "forbidden");
    const oauth = "aro_" + crypto.randomUUID();
    const grant = { grantId: "cap", tenantId: a.id, scope: "billing:write", usedAt: Date.now() };
    const records = new Map<string, unknown>([
      [`oauth/tokens/${await sha256Hex(oauth)}.json`, { ...grant, kind: "access", expiresAt: Date.now() + 3600_000 }],
      [`oauth/grants/${a.id}/cap.json`, grant],
    ]);
    const bucket = { get: async (key: string) => records.has(key) ? { json: async () => records.get(key) } : null };
    error(await a.patch(raise, oauth, { ...env, MEDIA_BUCKET: bucket as unknown as R2Bucket }), 403, "forbidden",
      "OAuth tokens cannot access this endpoint");
  },

  async recheck({ account, mixed }: Fixture) {
    const a = await account();
    // Change the tenant after HTTP authentication, immediately before the real write RPC.
    const beforeWrite = (change: () => Promise<unknown>) => mixed(a.id, {
      verifyApiKey: (hash: string) => a.stub.verifyApiKey(hash),
      async applyBillingPatch(...args: Parameters<BaseTenantDO["applyBillingPatch"]>) {
        await change();
        return a.stub.applyBillingPatch(...args);
      },
    });
    const key = await a.mint("integration");
    const lower = { monthlyCapUsd: 90 };
    error(await a.patch(lower, key.token, beforeWrite(() => a.stub.restrictKey(key.id))), 403, "forbidden",
      "Missing required scope: billing:write");
    const revoked = await a.mint("revoked");
    error(await a.patch(lower, revoked.token, beforeWrite(() => a.stub.deleteApiKey(revoked.id))), 401, "unauthorized", "Invalid API key");
    error(await a.patch(lower, a.token, beforeWrite(() => a.stub.suspendAbuse("fixture"))), 403, "tenant_suspended");
    await a.stub.unsuspendAbuse();
    error(await a.patch(lower, a.token, beforeWrite(() => a.stub.updateTenantLimits({ billingMode: "internal" }))),
      409, "cap_managed_by_camelrun");
    assert.equal((await a.stub.getBillingPage({ limit: 1 })).monthlyCapUsd, 1000);
    assert.deepEqual((await a.stub.listOpsAudit()).map(row => row.field), ["billing_mode"]);
  },

  async confirmation({ account }: Fixture) {
    const a = await account();
    await a.stub.addUsage("2026-11-30", 67.20);
    await a.stub.addUsage("2026-12-02", 47.83);
    const key = (await a.mint("funding")).token;
    const preview = async (cap: number, message: string, blocksNow: boolean) => {
      const body = error(await a.patch({ monthlyCapUsd: cap, confirm: false }, key), 409, "confirmation_required",
        message + " Send confirm: true to apply it.");
      assert.deepEqual(body.effect, { message, monthlyCap: { fromUsd: 1000, toUsd: cap, direction: cap > 1000 ? "raise" : "lower",
        roomUsd: Math.max(0, cap * 100 - 4783) / 100, monthSpendUsd: 47.83, blocksNow,
        resetsAt: "2027-01-01T00:00:00.000Z" } });
    };
    await preview(2000, "This leaves $1,952.17 under your monthly cap.", false);
    await preview(20, "New runs and paid calls on camelRun models are refused until the 1st (UTC) or until you raise the cap. Runs on your own model keys can still start and use running time, and work already running can finish within the budget it started with.", true);
    assert.equal((await a.get()).monthlyCapUsd, 1000);
    assert.deepEqual(await a.stub.listOpsAudit(), []);
    expect(await a.patch({ monthlyCapUsd: 51 }, key), 200);
    await a.stub.addUsage("2026-12-01", 2.17);
    const atSpend = error(await a.patch({ monthlyCapUsd: 50 }, key), 409, "confirmation_required");
    assert.equal(atSpend.effect.monthlyCap.monthSpendUsd, 50);
    assert.equal(atSpend.effect.monthlyCap.blocksNow, true);
    expect(await a.patch({ monthlyCapUsd: 20, confirm: true }, key), 200);
    assert.equal((await a.get()).monthlyCapUsd, 20);
    const zeroRoom = error(await a.patch({ monthlyCapUsd: 50 }), 409, "confirmation_required");
    assert.equal(zeroRoom.effect.message, "This leaves $0.00 under your monthly cap.");

    const fractional = await account();
    expect(await fractional.patch({ monthlyCapUsd: 40 }), 200);
    await fractional.stub.addUsage("2026-12-02", 49.996);
    const subcent = error(await fractional.patch({ monthlyCapUsd: 50 }), 409, "confirmation_required");
    assert.equal(subcent.effect.message, "This leaves less than $0.01 under your monthly cap.");
    assert.equal(subcent.effect.monthlyCap.roomUsd, 0.004);

    const near = await account();
    await near.stub.addUsage("2026-12-01", 0.999999);
    expect(await near.patch({ monthlyCapUsd: 1 }), 200);
    expect(await near.patch({ monthlyCapUsd: 2, confirm: true }), 200);
    await near.stub.addUsage("2026-12-02", 0.0000009);
    assert.equal((await near.get()).monthSpendUsd, 0.99999990);
    assert.equal(expect(await near.patch({ monthlyCapUsd: 1 }), 200).monthlyCapUsd, 1);
    const raiseAgain = error(await near.patch({ monthlyCapUsd: 2 }), 409, "confirmation_required");
    assert.equal(raiseAgain.effect.monthlyCap.roomUsd, 1.00000010);
  },

  async reset({ account }: Fixture) {
    const a = await account();
    await a.stub.setTime(Date.UTC(2026, 11, 31, 23, 59));
    await a.stub.addUsage("2026-12-31", 6);
    const lower = { monthlyCapUsd: 6 };
    const preview = error(await a.patch(lower), 409, "confirmation_required");
    assert.equal(preview.effect.monthlyCap.resetsAt, "2027-01-01T00:00:00.000Z");
    await a.stub.setTime(Date.UTC(2027, 0, 1));
    expect(await a.patch(lower), 200);
  },

  async validation({ account, mixed, routeRaw }: Fixture) {
    const a = await account();
    // Invalid input gets its own error with no tenant RPC beyond authenticating the key.
    const offline = mixed(a.id, { verifyApiKey: (hash: string) => a.stub.verifyApiKey(hash) });
    const invalid = (body: unknown) => a.patch(body, a.token, offline);
    for (const value of [undefined, null, [], "100"]) error(await invalid(value), 400, "invalid_request", "Expected a JSON object.");
    error(await routeRaw("billing", "PATCH", a.token, "{", offline), 400, "invalid_request", "Expected a JSON object.");
    error(await invalid({ confirm: true }), 400, "invalid_request", "Send `monthlyCapUsd`.");
    for (const monthlyCapUsd of [0, 1.5, "100", null]) {
      error(await invalid({ monthlyCapUsd }), 400, "invalid_request", "`monthlyCapUsd` must be whole dollars from $1 to $10,000.");
    }
    for (const body of [{ extra: 1, monthlyCapUsd: 90 }, { autoTopUp: {} }]) {
      error(await invalid(body), 400, "invalid_request", "`PATCH /v2/billing` takes only `monthlyCapUsd` and `confirm`.");
    }
    error(await invalid({ monthlyCapUsd: 100, confirm: 1 }), 400, "invalid_request", "`confirm` must be true or false.");
    for (const monthlyCapUsd of [10001, 10000000000000000]) {
      error(await invalid({ monthlyCapUsd }), 400, "cap_above_self_serve_max",
        "Monthly caps above $10,000 are set by camelRun support: email support@camelai.com.");
    }
    const atLimit = JSON.stringify({ monthlyCapUsd: 1000 }).padEnd(16 * 1024);
    expect(await routeRaw("billing", "PATCH", a.token, atLimit), 200);
    error(await routeRaw("billing", "PATCH", a.token, atLimit + " ", offline), 413, "payload_too_large", "Request body exceeds 16384 bytes");
    error(await invalid({ extra: "é".repeat(8192) }), 413, "payload_too_large");
    assert.deepEqual(await a.stub.listOpsAudit(), []);
    await a.stub.updateTenantLimits({ monthlyCapUsd: 10001 });
    const audit = await a.stub.listOpsAudit();
    error(await a.patch({ monthlyCapUsd: 10001 }), 400, "cap_above_self_serve_max");
    assert.deepEqual(await a.stub.listOpsAudit(), audit);
    await a.stub.updateTenantLimits({ monthlyCapUsd: 0 });
    const key = (await a.mint("funding")).token;
    expect(await a.patch({ monthlyCapUsd: 10000 }, key), 200);
    expect(await a.patch({ monthlyCapUsd: 1 }, key), 200);
    await a.stub.storeNegativeCap();
    expect(await a.patch({ monthlyCapUsd: 100 }, key), 200);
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
    for (const [from, to] of [[1000, 1200], [1200, 80]]) {
      const auditBefore = await a.stub.listOpsAudit();
      if (to > from) {
        const preview = error(await a.patch({ monthlyCapUsd: to }, api.token), 409, "confirmation_required");
        assert.equal(preview.effect.monthlyCap.direction, "raise");
      }
      const saved = expect(await a.patch({ monthlyCapUsd: to, confirm: true }, api.token), 200);
      const [row, ...earlier] = await a.stub.listOpsAudit();
      assert.deepEqual(earlier, auditBefore);
      assert.deepEqual(row, { id: row.id, at: row.at, action: "self_serve", field: "monthly_cap_usd", actor: `api_key:${api.prefix}`,
        oldValue: String(from), newValue: String(to), reason: null });
      assert.deepEqual(saved, { monthlyCapUsd: to, monthlyCapControl: initialControl });
      assert.deepEqual((await a.get()).monthlyCapControl, initialControl);
      const writes = await a.stub.capWrites();
      assert.equal(writes.updatedAt, Date.now());
      assert.deepEqual(expect(await a.patch({ monthlyCapUsd: to }, api.token), 200), saved);
      assert.deepEqual(await a.stub.capWrites(), writes);
      assert.deepEqual(await a.stub.listOpsAudit(), [row, ...earlier]);
    }
    await a.stub.updateTenantLimits({ monthlyCapUsd: 75, audit: { actor: "console", reason: "support request" } });
    const [operator] = await a.stub.listOpsAudit();
    assert.equal(operator.action, "update_limits");
    const before = await a.get();

    const rows = await a.stub.listOpsAudit();
    await a.stub.failNextSql("INSERT INTO ops_audit");
    error(await a.patch({ monthlyCapUsd: 100, confirm: true }, api.token), 500, "internal_error");
    assert.deepEqual(await a.get(), before);
    assert.deepEqual(await a.stub.listOpsAudit(), rows);
    const lower = () => a.patch({ monthlyCapUsd: 60 }, api.token);
    const [first, retry] = await Promise.all([lower(), lower()]);
    assert.deepEqual(expect(first, 200), expect(retry, 200));
    const [change, ...old] = await a.stub.listOpsAudit();
    assert.equal(change.newValue, "60");
    assert.deepEqual(old, rows);

    const fresh = await account();
    const original = await fresh.get();
    assert.equal(await fresh.stub.hasSchemaObject("abuse_state"), false);
    await fresh.stub.failNextSql("INSERT INTO ops_audit");
    error(await fresh.patch({ monthlyCapUsd: 10 }), 500, "internal_error");
    assert.equal((await fresh.stub.getAbuseStatus()).suspended, false);
    assert.deepEqual(await fresh.get(), original);
    assert.deepEqual(await fresh.stub.listOpsAudit(), []);
  },

  async rollout({ env, account, mixed, route }: Fixture) {
    const a = await account("skew");
    const legacy = env.LEGACY.getByName("skew");
    const old = mixed(a.id, legacy);
    assert.deepEqual(expect(await route("billing", "GET", a.token, undefined, old), 200),
      { balanceUsd: 42, infraCreditUsd: 5, recent: [{ id: "entry" }] });
    error(await a.patch({ monthlyCapUsd: 90 }, a.token, old), 503, "billing_settings_unavailable", unavailable);
    const readOnly = mixed(a.id, env.READ_ONLY.getByName(a.id));
    assert.deepEqual(expect(await route("billing", "GET", a.token, undefined, readOnly), 200),
      { recent: [{ id: "paged" }], nextCursor: null, infraCreditUsd: 5 });
    error(await a.patch({ monthlyCapUsd: 90 }, a.token, readOnly),
      503, "billing_settings_unavailable", unavailable);

    await a.stub.addCredits({ refId: "grant:first", amountUsd: 1, kind: "grant" });
    await a.stub.addCredits({ refId: "grant:second", amountUsd: 2, kind: "grant" });
    assert.deepEqual((await a.get()).monthlyCapControl, initialControl);
    await a.stub.failNextSql("ORDER BY rowid DESC LIMIT");
    error(await route("billing?limit=1", "GET", a.token), 500, "internal_error", "fixture SQL failure");

    assert.deepEqual(await a.stub.listOpsAudit(), []);
  },
};

export type BillingCase = keyof typeof cases;
export default {
  async test(_controller: unknown, env: FixtureEnv, ctx: ExecutionContext) {
    await cases[env.BILLING_CASE](fixture(env, ctx));
  },
};
