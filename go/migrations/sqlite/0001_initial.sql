-- Initial SQLite WAL schema for camelRun Go runtime (M1)

CREATE TABLE IF NOT EXISTS tenants (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    tier TEXT NOT NULL DEFAULT 'pro',
    billing_mode TEXT NOT NULL DEFAULT 'prepaid',
    balance_usd REAL NOT NULL DEFAULT 0,
    starter_credit_usd REAL NOT NULL DEFAULT 0,
    starter_model TEXT NOT NULL DEFAULT 'azure/gpt-6-luna',
    infra_credit_usd REAL NOT NULL DEFAULT 0,
    monthly_cap_usd REAL NOT NULL DEFAULT 1000,
    hard_monthly_cap INTEGER NOT NULL DEFAULT 0,
    concurrency_limit INTEGER NOT NULL DEFAULT 250,
    rate_limit_rpm INTEGER NOT NULL DEFAULT 6000,
    default_model TEXT,
    setup_state TEXT,
    first_api_key_run_at INTEGER,
    suspended INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    scopes_json TEXT NOT NULL DEFAULT '["*"]',
    member_grant INTEGER NOT NULL DEFAULT 0,
    account_id TEXT NOT NULL DEFAULT '',
    created_by_account_id TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_api_keys_tenant ON api_keys(tenant_id, created_at);

CREATE TABLE IF NOT EXISTS provider_keys (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    scope TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL,
    sealed_api_key TEXT NOT NULL,
    base_url TEXT NOT NULL DEFAULT '',
    model_aliases_json TEXT NOT NULL DEFAULT '{}',
    sealed_headers_json TEXT NOT NULL DEFAULT '',
    api_style TEXT NOT NULL DEFAULT '',
    models_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, scope, provider)
);

CREATE TABLE IF NOT EXISTS definitions (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    config_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, slug)
);

CREATE TABLE IF NOT EXISTS environments (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    config_json TEXT NOT NULL,
    networking_json TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_environments_tenant ON environments(tenant_id, created_at);

CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    agent_key TEXT NOT NULL,
    agent_key_lc TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    sealed_token TEXT NOT NULL,
    model TEXT NOT NULL,
    follows_default INTEGER NOT NULL DEFAULT 0,
    key_scope TEXT,
    definition_slug TEXT,
    repo_id TEXT,
    branch TEXT NOT NULL DEFAULT 'refs/heads/main',
    config_json TEXT NOT NULL,
    deleting INTEGER NOT NULL DEFAULT 0,
    fork_seeding INTEGER NOT NULL DEFAULT 0,
    event_seq INTEGER NOT NULL DEFAULT 0,
    entry_seq INTEGER NOT NULL DEFAULT 0,
    crash_strikes INTEGER NOT NULL DEFAULT 0,
    crash_strikes_at INTEGER NOT NULL DEFAULT 0,
    crash_sealed INTEGER NOT NULL DEFAULT 0,
    last_run_id TEXT,
    last_run_status TEXT,
    last_run_at INTEGER,
    last_run_error_code TEXT,
    last_run_provider_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (tenant_id, agent_key)
);
CREATE INDEX IF NOT EXISTS idx_agents_tenant_lc ON agents(tenant_id, agent_key_lc);
CREATE INDEX IF NOT EXISTS idx_agents_tenant_updated ON agents(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS agent_deletions (
    agent_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    agent_key TEXT NOT NULL,
    status TEXT NOT NULL,
    deletion_id TEXT NOT NULL,
    keep_repo INTEGER NOT NULL DEFAULT 0,
    requested_at INTEGER NOT NULL,
    deleted_at INTEGER,
    workflow_state TEXT NOT NULL DEFAULT 'queued',
    error_text TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_deletions_tenant ON agent_deletions(tenant_id, agent_id);

CREATE TABLE IF NOT EXISTS agent_leases (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL,
    epoch INTEGER NOT NULL DEFAULT 1,
    expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    actor TEXT NOT NULL DEFAULT '',
    idempotency_key TEXT,
    status TEXT NOT NULL,
    while_running TEXT NOT NULL DEFAULT 'queue',
    prompt TEXT NOT NULL,
    output_schema_json TEXT,
    batched_into TEXT,
    text TEXT NOT NULL DEFAULT '',
    output_json TEXT,
    tool_calls_json TEXT NOT NULL DEFAULT '[]',
    files_changed_json TEXT NOT NULL DEFAULT '[]',
    usage_json TEXT NOT NULL,
    error_json TEXT,
    max_steps INTEGER NOT NULL DEFAULT 0,
    spend_limit_usd REAL,
    key_scope TEXT,
    billing_model TEXT,
    agent_seg_started_at INTEGER,
    supersedes_inputs INTEGER NOT NULL DEFAULT 1,
    admission_state TEXT NOT NULL DEFAULT 'admitted',
    queued_at INTEGER,
    settlement_enqueued_at INTEGER,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    UNIQUE (agent_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_runs_agent_status ON runs(agent_id, status, started_at ASC);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status, started_at ASC);

CREATE TABLE IF NOT EXISTS run_steps (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    step_index INTEGER NOT NULL,
    kind TEXT NOT NULL,
    tool_call_id TEXT NOT NULL DEFAULT '',
    tool_name TEXT NOT NULL DEFAULT '',
    args_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL,
    replay_policy TEXT NOT NULL DEFAULT 'unsafe',
    attempts INTEGER NOT NULL DEFAULT 0,
    result_json TEXT,
    error_text TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_steps_run ON run_steps(run_id, step_index ASC, id ASC);

CREATE TABLE IF NOT EXISTS agent_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    run_id TEXT,
    kind TEXT NOT NULL,
    role TEXT NOT NULL,
    head_seq INTEGER,
    content_json TEXT NOT NULL,
    tokens_est INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE (agent_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_entries_agent_seq ON agent_entries(agent_id, seq ASC);

CREATE TABLE IF NOT EXISTS agent_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    run_id TEXT,
    type TEXT NOT NULL,
    data_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (agent_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_events_agent_run_seq ON agent_events(agent_id, run_id, seq ASC);

CREATE TABLE IF NOT EXISTS agent_inputs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    tool_call_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    prompt_json TEXT NOT NULL,
    status TEXT NOT NULL,
    answer_json TEXT,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inputs_agent_run ON agent_inputs(agent_id, run_id, status);

CREATE TABLE IF NOT EXISTS agent_steers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    steer_run_id TEXT NOT NULL,
    prompt TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT '',
    consumed_at INTEGER,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_steers_run ON agent_steers(run_id, consumed_at, id ASC);

CREATE TABLE IF NOT EXISTS active_slots (
    run_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    acquired_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_slots_tenant_exp ON active_slots(tenant_id, expires_at);

CREATE TABLE IF NOT EXISTS credit_ledger (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    ref_id TEXT NOT NULL,
    amount_usd REAL NOT NULL,
    kind TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    cost_source TEXT NOT NULL DEFAULT '',
    agent_id TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (tenant_id, ref_id)
);
CREATE INDEX IF NOT EXISTS idx_ledger_tenant_created ON credit_ledger(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS usage_daily (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    model TEXT NOT NULL,
    runs_count INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    vm_ms INTEGER NOT NULL DEFAULT 0,
    agent_ms INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant_id, day, model)
);

CREATE TABLE IF NOT EXISTS usage_agent_daily (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    model TEXT NOT NULL,
    runs_count INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    vm_ms INTEGER NOT NULL DEFAULT 0,
    agent_ms INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant_id, day, agent_id, model)
);

CREATE TABLE IF NOT EXISTS settlement_outbox (
    ref_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    next_attempt_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    settled_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_settlement_due ON settlement_outbox(settled_at, next_attempt_at);

CREATE TABLE IF NOT EXISTS durable_jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    job_key TEXT NOT NULL UNIQUE,
    payload_json TEXT NOT NULL,
    state TEXT NOT NULL,
    run_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 10,
    locked_by TEXT NOT NULL DEFAULT '',
    locked_until INTEGER NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_due ON durable_jobs(state, run_at ASC);

CREATE TABLE IF NOT EXISTS rate_buckets (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    bucket_key TEXT NOT NULL,
    tokens REAL NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, bucket_key)
);
