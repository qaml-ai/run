-- Immutable RCU publication for ops rollups.
-- In-progress slots write exclusively to slot-keyed tables; readers read only the newest complete slot.

CREATE TABLE ops_registry_slots (
  slot TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  registration_json TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (slot, tenant_id)
);
CREATE INDEX ops_registry_slots_pos ON ops_registry_slots (slot, position);

CREATE TABLE ops_slot_snapshots (
  slot TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  day TEXT NOT NULL,
  as_of INTEGER NOT NULL,
  captured_at INTEGER NOT NULL,
  rpc TEXT NOT NULL,
  state_json TEXT NOT NULL,
  windows_json TEXT NOT NULL,
  PRIMARY KEY (slot, tenant_id)
);

-- Mutable recent days captured for a slot; historical immutable days live in ops_usage_daily.
CREATE TABLE ops_slot_usage_daily (
  slot TEXT NOT NULL,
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
  PRIMARY KEY (slot, tenant_id, day, model)
);

CREATE TABLE ops_customer_health_slots (
  slot TEXT NOT NULL,
  days INTEGER NOT NULL,
  list_limit INTEGER NOT NULL,
  as_of INTEGER NOT NULL,
  report_json TEXT NOT NULL,
  PRIMARY KEY (slot, days, list_limit)
);
