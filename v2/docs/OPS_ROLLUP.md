# Ops rollup (D1)

Cross-tenant ops reports used to call `getOpsSnapshot` on every registered TenantDO on each request
(`collectTenants` in `worker/src/ops-api.ts`, 20 at a time). Every report view woke every object, and its cost grew
with the number of tenants. Since this change they read a D1 database, `OPS_DB`, that a Workflow fills every 15
minutes. Code: `worker/src/ops-rollup.ts`. Schema: `worker/migrations/ops/`. Setup:
`docs/operations/deploy-your-own-cloudflare.md#ops-rollup-d1`.

## What reads what

| Report | Reads |
| --- | --- |
| growth, usage, revenue, health, acquisition, mcp, activity-trend, product-signals | D1, as of the newest complete slot |
| tenants | D1 registry, plus the configured operator tenants (`BUILDER_CUTOVER_CREDIT_TENANT_ID`, `APP_RUNTIME_CREDIT_TENANT_IDS`) read live |
| customer-health, list mode (new customers) | D1, as of the newest hourly slot, for `days`/`limit` of 7/100, 14/100, 30/100, 90/100 and 14/50 (the console's Customers tab and the MCP tool's default); another pair answers `400 ops_window_not_rolled_up` |
| customer-health with `tenantId` | Live |
| hourly `ops.customer_attention` alert | Reuses a fresh (<1 hour old) completed D1 customer-health report (`days=14&limit=100`) at `:15` when present; falls back to live |
| account (one tenant) | That TenantDO, live |
| The ops MCP tools | The same endpoints, so the same sources |

Health's checks (camelFS probe, deep health) are still live; only its tenant figures come from D1.

Every report carries `snapshot`:

```json
{ "source": "d1", "as_of": "2026-12-02T17:45:00.000Z", "slot": "20261202T1745", "age_seconds": 412,
  "tenants": 1840, "stale_tenants": 0, "failed_tenants": 0 }
```

and the headers `X-Ops-Report-Source` and `X-Ops-Snapshot-At`. Figures are computed in the slot's clock (`as_of`), so
a 30-day window is the 30 days up to the slot, not up to the request. `stale_tenants`: accounts whose read failed in
this slot and whose newest snapshot is older. The console's ops header shows "Figures as of".

Any of these takes `?source=live` to read every TenantDO once, to compare with the rollup.
`OPS_REPORT_SOURCE=live` turns the old fan-out back on (`snapshot.source: "live"`). It is a configured mode for a
self-host without D1, never a fallback: with `d1` and no `OPS_DB`, reports answer `503 ops_db_not_configured`; with
no complete slot yet, `503 ops_rollup_pending`; with the tables missing, `503 ops_db_not_migrated`.

## The Workflow

The scheduled handler (`*/15 * * * *`, production only) calls `scheduleOpsRollup`, which starts
`durableTask(env, "ops_rollup")` (`lib/durable-task.ts`, Workflow binding `OPS_ROLLUP_WORKFLOW`) with instance id
`ops-rollup-<slot>` (Workflow ids allow no `:`). The slot is the UTC quarter hour (`20261202T1745`); `as_of` is its
start. A second start of the same slot joins the first (`created: false`).

Steps:

1. `registry`: `listOpsTenants` from the console accounts DO, into `ops_registry_slots` with the slot and each row's
   position; the slot row in `ops_rollup_slots` (`running`).
2. `batch-<n>`: 50 tenants by position, 10 reads in flight. For each, `opsRollupSupport()`; with version 1,
   `getOpsRollup` (one snapshot, the window stats of every rolled-up window, usage rows from a day). An object without
   the method (still on code from before, up to a day under deferred updates) is read with `getOpsSnapshot`
   once per window and counted as `legacy`. A tenant whose read throws is counted as `failed` and keeps its older
   snapshot; one without a profile is `missing`. Each tenant's writes go to `ops_slot_snapshots` and
   `ops_slot_usage_daily` under its own `slot` key in one D1 batch (one transaction), never mutating published rows.
3. `customer-health-<days>-<limit>`, in the slot at the top of each hour (and in a slot an operator names): the
   new-customers list (`buildNewCustomers`) for each kept pair, into `ops_customer_health_slots`.
4. `finish`: flips the slot to `complete`, promotes snapshots and usage into `ops_tenant_snapshots` and `ops_usage_daily`
   when no newer complete slot exists, drops historical rows older than 730 days, and prunes RCU slot rows older than
   the 2 newest complete slots (never deleting `running` slots).

Each step retries 3 times (10 s, exponential). The slot runs 2 + ceil(tenants / 50) steps (5 more on the hour): 1,024 steps (the Workflows
default limit) is about 51,000 tenants.

Every write is an upsert keyed by tenant (and day, model), or a delete-then-insert of one tenant's usage days in one
batch, so a step retried, or a whole slot run again (`POST /v2/admin/ops/rollup {"slot": "...", "rerun": true}`, a
new instance with the same slot and `as_of`), ends with the same rows.

Usage rows: the first sync of a tenant, and every tenant in the 00:00 slot, read all its `usage_daily` (730 days);
the other slots re-read the last 7 days, where late settlements land.

## Windows

Agents that ran and end users are distinct counts over a window, so they cannot be summed from daily rows. The
rollup keeps them, with the top 50 agents, for 1, 7, 14, 30 and 90 days (`OPS_ROLLUP_WINDOWS`). The console offers
7, 30 and 90; the usage report with another `days` answers `400 ops_window_not_rolled_up`. Everything else in the
reports comes from the daily rows and the snapshot, for any window.

## Schema

`worker/migrations/ops/0001_ops_rollup.sql` + `0002_ops_rollup_rcu.sql`:

| Table | Key | Holds |
| --- | --- | --- |
| `ops_rollup_slots` | `slot` | `as_of`, start and finish times, `status` (`running`, `complete`), and counts: registered, captured, legacy, missing, failed |
| `ops_registry_slots` | `slot`, `tenant_id` | Slot-isolated registry snapshot (`registration_json`, `position`) |
| `ops_slot_snapshots` | `slot`, `tenant_id` | Slot-isolated per-tenant snapshot (`state_json`, `windows_json`, `day`, `as_of`, `rpc`) |
| `ops_slot_usage_daily` | `slot`, `tenant_id`, `day`, `model` | Slot-isolated mutable recent `usage_daily` days (coalesced over historical `ops_usage_daily`) |
| `ops_customer_health_slots` | `slot`, `days`, `list_limit` | Slot-isolated customer-health new-customers report (`report_json`, `as_of`) |
| `ops_tenant_snapshots` | `tenant_id`, `day` | Historical per-tenant snapshot (fallback when a tenant fails a slot; `MAX(day)` tracks last sync) |
| `ops_usage_daily` | `tenant_id`, `day`, `model` | Published TenantDO `usage_daily` (historical >7d days + latest published days) |

Reports read the newest `complete` slot (by `as_of`), reading strictly from that slot's immutable RCU rows (coalescing
`ops_slot_usage_daily` over `ops_usage_daily`, and falling back to `ops_tenant_snapshots` only for tenants whose capture
failed in that slot). A tenant that left the registry drops out with the next completed slot.

New columns or tables are a new numbered file in `worker/migrations/ops/`, applied with
`wrangler d1 migrations apply OPS_DB --remote -c worker/wrangler.production.jsonc` (the deploy workflow runs it
before the Worker deploy). Add-only changes keep the previous Worker working.

## Cost

One slot wakes every registered TenantDO once (plus a second, tiny `opsRollupSupport` call), 96 times a day,
whatever the report traffic. Before, each report view woke all of them; the console's ops page alone loads five
reports. D1 writes per slot: about one snapshot row and seven days of usage rows per tenant.

## Tests

`tests/ops-rollup.test.ts`: the rollup fills D1 from fixtures; a rerun of a slot leaves the same rows; reports from D1
equal the live reports on the same fixtures (customer health's list too); a TenantDO without the rollup RPC is read
with `getOpsSnapshot` and gives the same figures; and figures stay at the slot's `as_of` (with `snapshot`) after new usage,
until the next slot.
