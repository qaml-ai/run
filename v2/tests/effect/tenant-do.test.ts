import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vitest";
import { TenantDO } from "../../worker/src/tenant-do.ts";
import { ApiError, extractApiError, type Env } from "../../worker/src/types.ts";
import { nodeSqlStorage } from "../helpers/node-sql.ts";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    protected readonly ctx: DurableObjectState;
    protected readonly env: Env;

    constructor(ctx: DurableObjectState, env: Env) {
      this.ctx = ctx;
      this.env = env;
    }
  },
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error {} }));

const initialTenant = {
  tenantId: "tnt_effect_fixture",
  name: "Effect fixture",
  keyId: "fixture-key",
  keyPrefix: "fixture",
  keyHash: "fixture-hash",
};

const tenantFixture = Effect.acquireRelease(
  Effect.sync(() => {
    const sql = nodeSqlStorage();
    const storage = {
      sql,
      transactionSync<A>(fn: () => A): A {
        sql.db.exec("SAVEPOINT tenant_test");
        try {
          const result = fn();
          sql.db.exec("RELEASE tenant_test");
          return result;
        } catch (error) {
          sql.db.exec("ROLLBACK TO tenant_test; RELEASE tenant_test");
          throw error;
        }
      },
    };
    const ctx = {
      storage,
      id: { name: initialTenant.tenantId },
      waitUntil: () => {},
    } as unknown as DurableObjectState;
    const tenant = new TenantDO(ctx, {} as Env);
    return { tenant, sql };
  }),
  ({ sql }) => Effect.sync(() => sql.db.close()),
);

it.effect("leaves an unknown tenant untouched and upgrades an existing profile on access", () =>
  Effect.gen(function*() {
    const { tenant, sql } = yield* tenantFixture;
    yield* Effect.promise(async () => {
      expect(await tenant.verifyApiKey("unknown-hash")).toBeNull();
      expect(await tenant.verifyAgentToken("agt_unknown", "unknown-hash")).toBeNull();
      expect(await tenant.getProfile()).toBeNull();
      expect(sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray()).toEqual([]);

      sql.exec(`CREATE TABLE tenant_profile (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        tier TEXT NOT NULL,
        balance_usd REAL NOT NULL,
        monthly_cap_usd REAL NOT NULL,
        concurrency_limit INTEGER NOT NULL,
        rate_limit_rpm INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )`);
      sql.exec(`INSERT INTO tenant_profile VALUES (1, ?, 'Existing', 'pro', 7.5, 100, 5, 600, 1234)`, initialTenant.tenantId);

      expect(await tenant.getProfile()).toMatchObject({
        id: initialTenant.tenantId,
        balanceUsd: 7.5,
        billingMode: "prepaid",
        hardMonthlyCap: false,
        accountDefaultModel: null,
        createdAt: 1234,
      });
      expect(await tenant.getBillingPage({ limit: 1 })).toMatchObject({ balanceUsd: 7.5, recent: [], nextCursor: null });
      expect(sql.exec(`SELECT name FROM sqlite_master
        WHERE name IN ('voice_calls', 'scan_login_tokens', 'console_accounts')`).toArray()).toEqual([]);
    });
  }).pipe(Effect.scoped));

it.effect("keeps the original Stripe order across replays and converts checkout failures to ApiError", () =>
  Effect.gen(function*() {
    const { tenant, sql } = yield* tenantFixture;
    yield* Effect.promise(async () => {
      await tenant.initTenant(initialTenant);
      const input = {
        requestId: "00000000-0000-4000-8000-000000000001",
        live: false,
        creditMicros: 10_000_000,
        billingUrl: "https://billing.example/return",
      };
      const first = await tenant.prepareStripeCheckout(input);
      expect(await tenant.prepareStripeCheckout({ ...input, billingUrl: "https://billing.example/other" })).toEqual(first);

      const conflict = await tenant.prepareStripeCheckout({ ...input, creditMicros: 15_000_000 }).catch((error: unknown) => error);
      expect(conflict).toBeInstanceOf(ApiError);
      expect(extractApiError(conflict)).toEqual({
        status: 409, code: "checkout_conflict", message: "requestId was already used for another credit amount",
      });
      expect(sql.exec("SELECT order_id, credit_micros, billing_url FROM stripe_checkout_orders").toArray()).toEqual([
        { order_id: first.orderId, credit_micros: input.creditMicros, billing_url: input.billingUrl },
      ]);

      sql.exec("UPDATE stripe_checkout_orders SET created_at = created_at - ?", 23 * 60 * 60_000);
      await expect(tenant.prepareStripeCheckout(input)).rejects.toMatchObject({
        status: 409, code: "checkout_expired", message: "Refresh your balance and start a new purchase",
      });
      expect(sql.exec("SELECT order_id FROM stripe_checkout_orders").one()).toEqual({ order_id: first.orderId });
    });
  }).pipe(Effect.scoped));

it.effect("rolls back signup, its grants and aggregate rows together before a retry", () =>
  Effect.gen(function*() {
    const { tenant, sql } = yield* tenantFixture;
    yield* Effect.promise(async () => {
      await expect(tenant.getBillingControls()).rejects.toMatchObject({ status: 404, code: "tenant_not_found" });
      sql.db.exec(`CREATE TRIGGER fail_signup_marker BEFORE INSERT ON tenant_kv
        WHEN NEW.k = 'infra_credit_imported' BEGIN SELECT RAISE(ABORT, 'fixture signup failure'); END`);
      const input = {
        ...initialTenant,
        initialCreditsUsd: 5,
        initialStarterCreditUsd: 2,
        initialInfraCreditUsd: 3,
      };
      const tables = [
        "tenant_profile", "api_keys", "credit_ledger", "ledger_totals",
        "starter_credit", "starter_credit_refs", "infra_credit", "infra_credit_refs",
      ];
      const counts = () => tables.map((table) => sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n);

      await expect(tenant.initTenant(input)).rejects.toThrow("fixture signup failure");
      expect(counts()).toEqual(tables.map(() => 0));
      sql.exec("DROP TRIGGER fail_signup_marker");
      expect(await tenant.initTenant(input)).toMatchObject({ id: initialTenant.tenantId, balanceUsd: 5 });
      expect(counts()).toEqual(tables.map(() => 1));
    });
  }).pipe(Effect.scoped));
