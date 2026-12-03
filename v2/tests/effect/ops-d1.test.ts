import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vitest";
import { handleOpsApiRequest, OpsGroup } from "../../worker/src/ops-api.ts";
import { finishSlotEffect, readRollupSlotEffect } from "../../worker/src/ops-rollup.ts";
import type { Env } from "../../worker/src/types.ts";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));

type BoundQuery = { sql: string; params: unknown[] };

function d1Fixture(result: (query: BoundQuery) => object[]) {
  const queries: BoundQuery[] = [];
  const batches: BoundQuery[][] = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          const query = { sql, params };
          return {
            query,
            async all() {
              queries.push(query);
              return { success: true, results: result(query) };
            },
          };
        },
      };
    },
    async batch(statements: { query: BoundQuery }[]) {
      batches.push(statements.map((statement) => statement.query));
      return statements.map(() => ({ success: true, results: [] }));
    },
  } as unknown as NonNullable<Env["OPS_DB"]>;
  return { db, queries, batches };
}

const asOf = Date.UTC(2026, 11, 1);
const completeSlot = {
  slot: "test-slot", as_of: asOf, started_at: asOf, finished_at: asOf + 100,
  status: "complete", registered: 3, captured: 2, legacy: 1, missing: 0, failed: 1,
};

it.effect("binds a slot name and decodes the D1 row before returning it", () => Effect.gen(function* () {
  const { db, queries } = d1Fixture(({ params }) =>
    params[0] === "malformed" ? [{ ...completeSlot, captured: "2" }] : [completeSlot]);
  const env = { OPS_DB: db } as Env;
  expect(yield* readRollupSlotEffect(env, completeSlot.slot)).toEqual(completeSlot);
  expect(queries).toEqual([
    { sql: "SELECT * FROM ops_rollup_slots WHERE slot = ?1", params: [completeSlot.slot] },
  ]);
  expect(yield* Effect.flip(readRollupSlotEffect(env, "malformed"))).toMatchObject({
    _tag: "InternalDefectError", code: "internal_error",
  });
}));

it.effect("finishes the slot and prunes old rows in a single D1 batch", () => Effect.gen(function* () {
  const { db, queries, batches } = d1Fixture(() => [{ as_of: asOf }]);
  yield* finishSlotEffect({ OPS_DB: db } as Env, completeSlot.slot, completeSlot);
  expect(queries).toEqual([
    { sql: "SELECT as_of FROM ops_rollup_slots WHERE slot = ?1", params: [completeSlot.slot] },
  ]);
  expect(batches).toHaveLength(1);
  const [update, snapshots, usage] = batches[0]!;
  expect(batches[0]).toHaveLength(3);
  expect(update!.sql).toContain("UPDATE ops_rollup_slots SET status = 'complete'");
  expect(update!.params).toEqual([completeSlot.slot, expect.any(Number), 3, 2, 1, 0, 1]);
  expect(snapshots).toEqual({ sql: "DELETE FROM ops_tenant_snapshots WHERE day < ?1", params: ["2024-12-01"] });
  expect(usage).toEqual({ sql: "DELETE FROM ops_usage_daily WHERE day < ?1", params: snapshots!.params });
}));

it("checks admin auth before reading the customer health rollup and preserves its snapshot headers", async () => {
  const report = {
    schema_version: 1, generated_at: new Date(asOf).toISOString(), mode: "new_customers",
    window_days: 14, accounts: [], sandbox_boot: { available: true },
  };
  const { db, queries } = d1Fixture(({ params }) => {
    expect(params).toEqual([14, 50]);
    return [{ slot: completeSlot.slot, as_of: asOf, report_json: JSON.stringify(report) }];
  });
  const env = { OPS_DB: db, ADMIN_SECRET: "synthetic-ops-fixture" } as Env;
  const url = `https://run.example${OpsGroup.endpoints.customerHealth.path}?source=d1&days=14&limit=50`;
  const denied = await handleOpsApiRequest(new Request(url), env);
  expect(denied.status).toBe(401);
  expect(await denied.json()).toEqual({
    error: { code: "unauthorized", message: "Invalid or missing X-Admin-Key" },
  });
  expect(queries).toEqual([]);

  const response = await handleOpsApiRequest(new Request(url, { headers: { "X-Admin-Key": env.ADMIN_SECRET! } }), env);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-ops-report-source")).toBe("d1");
  expect(response.headers.get("x-ops-snapshot-at")).toBe(report.generated_at);
  expect(await response.json()).toMatchObject({
    ...report,
    snapshot: { source: "d1", slot: completeSlot.slot, as_of: report.generated_at, tenants: 0 },
  });
  expect(queries).toHaveLength(1);
});

it("checks the auto-top-up flag before requiring admin auth", async () => {
  const path = OpsGroup.endpoints.unlockAutoTopUp.path;
  const request = () => new Request(`https://run.example${path}`, { method: "POST" });
  const env = { ADMIN_SECRET: "synthetic-ops-fixture" } as Env;
  const disabled = await handleOpsApiRequest(request(), env);
  expect(disabled.status).toBe(404);
  expect(await disabled.json()).toEqual({
    error: { code: "not_found", message: `Route not found: POST ${path}` },
  });

  const enabled = await handleOpsApiRequest(request(), { ...env, STRIPE_AUTO_TOP_UP: "on" });
  expect(enabled.status).toBe(401);
  expect(await enabled.json()).toEqual({
    error: { code: "unauthorized", message: "Invalid or missing X-Admin-Key" },
  });
});
