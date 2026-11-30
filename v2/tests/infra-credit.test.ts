import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_KEY = "fixture-infra-credit-admin";

interface InfraRecord { grantedUsd: number; usedUsd: number; remainingUsd: number }
interface RefRow { refId: string; kind: string; amountUsd: number }
interface LedgerRow { refId: string; amountUsd: number }

const usd = (n: number) => Number(n.toFixed(8));

test("infra credit lives in TenantDO SQLite: atomic with the ledger, idempotent by ref, imported once from R2, never silently $0", { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-infra-credit-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "infra-credit-test",
    main: fileURLToPath(new URL("./fixtures/infra-credit-worker.ts", import.meta.url)),
    compatibility_date: "2026-03-01",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { SIGNUP_MODE: "open", AUTH_RATE_LIMIT_ENABLED: "false", ADMIN_SECRET: ADMIN_KEY, VAULT_SECRET: "fixture-infra-credit-vault-32-bytes!" },
    r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "test-media-bucket" }],
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" }, { name: "AGENT_DO", class_name: "AgentDO" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["SignupGuardDO", "TenantDO", "AgentDO"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const origin = "https://infra-credit.test";
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
  const raw = (path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
    worker.fetch(`${origin}${path}`, { signal: AbortSignal.timeout(10_000), ...init });
  const fixture = async <T>(path: string, init?: { method?: string; body?: string }): Promise<T> => {
    const res = await raw(`/_fixture/${path}`, init);
    assert.ok(res.status < 300, `${path}: ${res.status} ${await res.clone().text()}`);
    return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
  };
  const adminJson = (path: string, body: unknown) =>
    raw(path, {
      method: "POST",
      headers: { "X-Admin-Key": ADMIN_KEY, "X-Ops-Viewer": "ops@test", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const settle = (tenant: string, body: Record<string, unknown>) =>
    raw(`/_fixture/tenant/${tenant}/settle`, { method: "POST", body: JSON.stringify(body) });
  const infra = (tenant: string) => fixture<InfraRecord | null>(`tenant/${tenant}/infra`);
  const refs = (tenant: string) => fixture<RefRow[]>(`tenant/${tenant}/infra-refs`);
  const ledger = (tenant: string) => fixture<LedgerRow[]>(`tenant/${tenant}/ledger`);
  const byok = (refId: string, costUsd: number) => ({
    refId, model: "anthropic/claude-sonnet-4", inputTokens: 10, outputTokens: 5, vmMs: 1000, costUsd, byok: true, responseCount: 1,
  });

  await t.test("grants are idempotent by refId and parallel BYOK settlements never lose a decrement", async () => {
    const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: ADMIN_KEY, name: "infra-a", initialCreditsUsd: 0 });
    const tenant = owner.tenantId;
    const camel = new CamelRun({ baseUrl: origin, fetch: fetcher, apiKey: owner.apiKey });
    t.after(() => camel.close());

    for (let i = 0; i < 2; i++) {
      const res = await adminJson("/v2/admin/ops/account/credits", { tenantId: tenant, amountUsd: 5, creditType: "infra", refId: "grant:once", note: "starter" });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(((await res.json()) as { infraCreditUsd: number }).infraCreditUsd, 5, "the second grant with the same refId is a no-op");
    }
    assert.equal((await infra(tenant))?.remainingUsd, 5);
    assert.equal(((await camel.billing.get()) as { infraCreditUsd?: number }).infraCreditUsd, 5, "/v2/billing reads the SQLite record");

    // Twenty parallel BYOK settlements of $0.01 VM time each: the R2 read-modify-write lost decrements here.
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => settle(tenant, byok(`run:par_${i}`, 0.01))),
    );
    for (const res of results) assert.equal(res.status, 200, await res.clone().text());
    const covered = await Promise.all(results.map(async (res) => ((await res.json()) as { infraCoveredUsd: number }).infraCoveredUsd));
    assert.ok(covered.every((c) => c === 0.01), `every settlement was covered: ${covered.join(",")}`);
    const after = await infra(tenant);
    assert.equal(after?.usedUsd, usd(0.2));
    assert.equal(after?.remainingUsd, usd(4.8), "exactly twenty decrements landed");
    assert.equal((await camel.billing.get()).balanceUsd, 0, "infra-covered cost never touches the balance");
    const rows = await ledger(tenant);
    assert.equal(rows.filter((r) => r.refId.startsWith("run:par_")).length, 20, "one ledger row per settlement, all $0");
    assert.ok(rows.filter((r) => r.refId.startsWith("run:par_")).every((r) => r.amountUsd === 0));

    // A retry of an already-settled ref is acknowledged without drawing again.
    const retry = await settle(tenant, byok("run:par_0", 0.01));
    assert.equal(retry.status, 200);
    assert.equal((await infra(tenant))?.remainingUsd, usd(4.8));
    assert.equal((await refs(tenant)).filter((r) => r.refId === "run:par_0").length, 1);

    // Partial coverage: $4.80 left, $5 of VM time -> $4.80 from credit, the $0.20 remainder is clamped to the $0
    // balance (BYOK never goes negative) and the draw is recorded against the ref.
    const partial = await settle(tenant, byok("run:partial", 5));
    assert.equal(partial.status, 200);
    assert.equal(((await partial.json()) as { infraCoveredUsd: number }).infraCoveredUsd, usd(4.8));
    assert.equal((await infra(tenant))?.remainingUsd, 0);
    assert.equal((await camel.billing.get()).balanceUsd, 0);
    assert.deepEqual((await refs(tenant)).find((r) => r.refId === "run:partial"), { refId: "run:partial", kind: "usage", amountUsd: usd(4.8) });

    // With credit exhausted and a positive balance, the uncovered VM cost is charged to the balance.
    await camel.billing.addCredits({ adminKey: ADMIN_KEY, amountUsd: 1, refId: "topup:1" });
    const charged = await settle(tenant, byok("run:uncovered", 0.25));
    assert.equal(charged.status, 200);
    assert.equal(((await charged.json()) as { infraCoveredUsd: number }).infraCoveredUsd, 0);
    assert.equal((await camel.billing.get()).balanceUsd, 0.75);
  });

  await t.test("self-serve sign-up grants the starter infra credit atomically with the tenant, and attribution is never swallowed", async () => {
    const signup = (body: Record<string, unknown>) => adminJson("/v2/admin/console/password-signup", body);
    const oauth = (body: Record<string, unknown>) => adminJson("/v2/admin/console/oauth-login", body);

    // Email sign-up: tenant and $5 infra credit are one transaction; no legacy import is ever attempted.
    const created = await signup({ email: "starter@example.com", password: "correct-horse-battery", signupSource: { ref: "run-slack" } });
    assert.equal(created.status, 201, await created.clone().text());
    const { tenantId, apiKey } = (await created.json()) as { tenantId: string; apiKey: string };
    assert.equal((await infra(tenantId))?.remainingUsd, 5);
    assert.deepEqual(await refs(tenantId), [{ refId: "initial_infra_grant", kind: "grant", amountUsd: 5 }]);
    assert.notEqual(await fixture<string | null>(`tenant/${tenantId}/import-marker`), null, "a new tenant has nothing to import");
    const camel = new CamelRun({ baseUrl: origin, fetch: fetcher, apiKey });
    t.after(() => camel.close());
    assert.equal(((await camel.billing.get()) as { infraCreditUsd?: number }).infraCreditUsd, 5);

    // R2 down while attribution is recorded: the sign-up fails BEFORE the account is committed, so the console's
    // retry creates the account (not 409 email_exists) with its credit.
    await fixture("r2/failing?value=1", { method: "POST" });
    const failed = await signup({ email: "retry@example.com", password: "correct-horse-battery", signupSource: { ref: "run-slack" } });
    assert.ok(failed.status >= 500, `expected the sign-up to fail while R2 is down, got ${failed.status} ${await failed.clone().text()}`);
    await fixture("r2/failing?value=0", { method: "POST" });
    const retried = await signup({ email: "retry@example.com", password: "correct-horse-battery", signupSource: { ref: "run-slack" } });
    assert.equal(retried.status, 201, `the retry must create the account: ${await retried.clone().text()}`);
    const retriedTenant = ((await retried.json()) as { tenantId: string }).tenantId;
    assert.equal((await infra(retriedTenant))?.remainingUsd, 5);

    // OAuth sign-up grants once; a later sign-in of the same identity grants nothing more.
    const first = await oauth({ provider: "google", emailVerified: true, externalId: "goog-1", email: "goog@example.com", name: "G", signupSource: { ref: "run-slack" } });
    assert.equal(first.status, 200, await first.clone().text());
    const g = (await first.json()) as { tenantId: string; created: boolean };
    assert.equal(g.created, true);
    assert.equal((await infra(g.tenantId))?.remainingUsd, 5);
    const again = await oauth({ provider: "google", emailVerified: true, externalId: "goog-1", email: "goog@example.com", name: "G" });
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as { created: boolean }).created, false);
    assert.equal((await infra(g.tenantId))?.remainingUsd, 5);
    assert.equal((await refs(g.tenantId)).length, 1);
  });

  await t.test("the legacy R2 record is imported once, its refs carry over, and a failing import throws instead of billing", async () => {
    const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: ADMIN_KEY, name: "infra-legacy", initialCreditsUsd: 1 });
    const tenant = owner.tenantId;
    // A tenant initialized before this deploy: profile present, no infra tables, no import marker.
    await fixture(`tenant/${tenant}/forget-infra`, { method: "POST" });
    await fixture("r2/put?key=" + encodeURIComponent(`ops/infra-credits/${tenant}.json`), {
      method: "POST",
      body: JSON.stringify({
        tenantId: tenant, grantedUsd: 5, usedUsd: 1.5, remainingUsd: 3.5, note: "legacy",
        createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000,
        grantRefs: ["initial_infra_grant"], settledRefs: ["run:already_drawn"],
      }),
    });

    // R2 down: the settlement must fail (and be retried by its outbox), never land as a platform charge.
    await fixture(`tenant/${tenant}/bucket-failing?value=1`, { method: "POST" });
    const failed = await settle(tenant, byok("run:during_outage", 0.5));
    assert.ok(failed.status >= 500, `expected the settlement to fail while R2 is down, got ${failed.status}`);
    assert.equal(await fixture<string | null>(`tenant/${tenant}/import-marker`), null, "nothing was imported");
    assert.ok(!(await ledger(tenant)).some((r) => r.refId === "run:during_outage"), "no ledger row for a failed settlement");

    // R2 back: the first touch imports the record, then the same settlement lands against the imported credit.
    await fixture(`tenant/${tenant}/bucket-failing?value=0`, { method: "POST" });
    const landed = await settle(tenant, byok("run:during_outage", 0.5));
    assert.equal(landed.status, 200, await landed.clone().text());
    assert.equal(((await landed.json()) as { infraCoveredUsd: number }).infraCoveredUsd, 0.5);
    const imported = await infra(tenant);
    assert.deepEqual({ grantedUsd: imported?.grantedUsd, usedUsd: imported?.usedUsd, remainingUsd: imported?.remainingUsd }, { grantedUsd: 5, usedUsd: 2, remainingUsd: 3 });
    assert.notEqual(await fixture<string | null>(`tenant/${tenant}/import-marker`), null);

    // The legacy grant ref is honoured (no double starter credit) and the legacy settled ref draws nothing more.
    const regrant = await adminJson("/v2/admin/ops/account/credits", { tenantId: tenant, amountUsd: 5, creditType: "infra", refId: "initial_infra_grant" });
    assert.equal(regrant.status, 200);
    assert.equal((await infra(tenant))?.remainingUsd, 3, "a grant already in the legacy record is not applied twice");
    const redraw = await settle(tenant, byok("run:already_drawn", 2));
    assert.equal(redraw.status, 200);
    assert.equal(((await redraw.json()) as { infraCoveredUsd: number }).infraCoveredUsd, 0);
    assert.equal((await infra(tenant))?.remainingUsd, 3, "a settlement the legacy record had already drawn draws nothing");
    const camel = new CamelRun({ baseUrl: origin, fetch: fetcher, apiKey: owner.apiKey });
    t.after(() => camel.close());
    assert.equal((await camel.billing.get()).balanceUsd, 0, "the $1 balance paid the uncovered remainder of that re-settlement, clamped at zero");
  });

  await t.test("concurrent BYOK settlements across R2 infra-credit import re-read fresh balance and never go negative", async () => {
    const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: ADMIN_KEY, name: "infra-race", initialCreditsUsd: 1 });
    const tenant = owner.tenantId;
    // Clear the import marker so both concurrent BYOK settlements await ensureInfraCreditImported() (R2 get).
    await fixture(`tenant/${tenant}/forget-infra`, { method: "POST" });

    const [r1, r2] = await Promise.all([
      settle(tenant, byok("run:race_1", 0.8)),
      settle(tenant, byok("run:race_2", 0.8)),
    ]);
    assert.equal(r1.status, 200, await r1.clone().text());
    assert.equal(r2.status, 200, await r2.clone().text());

    const camel = new CamelRun({ baseUrl: origin, fetch: fetcher, apiKey: owner.apiKey });
    t.after(() => camel.close());
    assert.equal((await camel.billing.get()).balanceUsd, 0, "concurrent BYOK settlements must clamp to $0 and never drive balance negative");
    const rows = (await ledger(tenant)).filter((r) => r.refId.startsWith("run:race_"));
    assert.equal(rows.length, 2);
    const totalDebited = usd(rows.reduce((sum, r) => sum - r.amountUsd, 0));
    assert.equal(totalDebited, 1, "total debited across both racing BYOK settlements must not exceed the $1 balance");
  });
});
