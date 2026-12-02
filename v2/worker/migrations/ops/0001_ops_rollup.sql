-- The ops rollup (v2/worker/src/ops-rollup.ts, v2/docs/OPS_ROLLUP.md): cross-tenant ops reports read this D1
-- database (binding OPS_DB) instead of waking every TenantDO. The Workflow `ops-rollup` fills it every 15 minutes.

-- One row per slot (a Workflow instance). Reports read the newest complete slot.
CREATE TABLE ops_rollup_slots (
  slot TEXT PRIMARY KEY,            -- 20261202T1745 (the 15-minute cron slot) or an operator's own name
  as_of INTEGER NOT NULL,           -- ms: the clock every window of this slot is computed in
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL,             -- running | complete
  registered INTEGER NOT NULL DEFAULT 0,
  captured INTEGER NOT NULL DEFAULT 0,
  legacy INTEGER NOT NULL DEFAULT 0,  -- of captured: read with getOpsSnapshot (TenantDO still on older code)
  missing INTEGER NOT NULL DEFAULT 0, -- registered, but the TenantDO has no profile
  failed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX ops_rollup_slots_as_of ON ops_rollup_slots (status, as_of);

-- The tenant registry (console accounts DO, listOpsTenants) as the newest slot saw it, in its order.
CREATE TABLE ops_registry (
  tenant_id TEXT PRIMARY KEY,
  registration_json TEXT NOT NULL,  -- OpsRegisteredTenant
  seen_slot TEXT NOT NULL,
  position INTEGER NOT NULL,
  usage_synced_day TEXT             -- UTC day of the last usage sync; NULL: never synced
);
CREATE INDEX ops_registry_slot ON ops_registry (seen_slot, position);

-- One snapshot per tenant per UTC day; a later slot of the same day replaces it.
CREATE TABLE ops_tenant_snapshots (
  tenant_id TEXT NOT NULL,
  day TEXT NOT NULL,                -- UTC day of the slot's as_of
  slot TEXT NOT NULL,
  as_of INTEGER NOT NULL,
  captured_at INTEGER NOT NULL,
  rpc TEXT NOT NULL,                -- rollup-v1 | legacy-snapshot
  state_json TEXT NOT NULL,         -- TenantOpsSnapshot without usageDaily and the window fields
  windows_json TEXT NOT NULL,       -- {"<days>": OpsWindowStats} for each rolled-up window
  PRIMARY KEY (tenant_id, day)
);
CREATE INDEX ops_tenant_snapshots_day ON ops_tenant_snapshots (day);

-- TenantDO usage_daily, per tenant (the DO keeps 730 days).
CREATE TABLE ops_usage_daily (
  tenant_id TEXT NOT NULL,
  day TEXT NOT NULL,
  model TEXT NOT NULL,
  runs_count INTEGER NOT NULL,
  own_key_runs INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  vm_ms INTEGER NOT NULL,
  agent_ms INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  captured_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, day, model)
);
CREATE INDEX ops_usage_daily_day ON ops_usage_daily (day);

-- The customer-health new-customers list (customer-health.ts buildNewCustomers) for the windows the console and the
-- ops MCP tool ask for, captured once an hour in the slot's clock.
CREATE TABLE ops_customer_health (
  days INTEGER NOT NULL,
  list_limit INTEGER NOT NULL,
  slot TEXT NOT NULL,
  as_of INTEGER NOT NULL,
  report_json TEXT NOT NULL,       -- AdminCustomerHealthReport
  PRIMARY KEY (days, list_limit)
);
