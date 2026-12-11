-- Initial PostgreSQL schema for camelRun Go runtime (M1)

CREATE TABLE IF NOT EXISTS tenants (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    tier TEXT NOT NULL DEFAULT 'pro',
    billing_mode TEXT NOT NULL DEFAULT 'prepaid',
    balance_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
    starter_credit_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
    starter_model TEXT NOT NULL DEFAULT 'azure/gpt-6-luna',
    infra_credit_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
    monthly_cap_usd DOUBLE PRECISION NOT NULL DEFAULT 1000,
    hard_monthly_cap BOOLEAN NOT NULL DEFAULT FALSE,
    concurrency_limit INTEGER NOT NULL DEFAULT 250,
    rate_limit_rpm INTEGER NOT NULL DEFAULT 6000,
    default_model TEXT,
    setup_state TEXT,
    first_api_key_run_at BIGINT,
    suspended BOOLEAN NOT NULL DEFAULT FALSE,
    created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    scopes_json JSONB NOT NULL DEFAULT '["*"]'::jsonb,
    member_grant BOOLEAN NOT NULL DEFAULT FALSE,
    account_id TEXT NOT NULL DEFAULT '',
    created_by_account_id TEXT NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL,
    last_used_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_api_keys_tenant ON api_keys(tenant_id, created_at);

CREATE TABLE IF NOT EXISTS provider_keys (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    scope TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL,
    sealed_api_key TEXT NOT NULL,
    base_url TEXT NOT NULL DEFAULT '',
    model_aliases_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    sealed_headers_json TEXT NOT NULL DEFAULT '',
    api_style TEXT NOT NULL DEFAULT '',
    models_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, scope, provider)
);

CREATE TABLE IF NOT EXISTS definitions (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    config_json JSONB NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, slug)
);

CREATE TABLE IF NOT EXISTS environments (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    config_json JSONB NOT NULL,
    networking_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    state TEXT NOT NULL DEFAULT 'active',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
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
    follows_default BOOLEAN NOT NULL DEFAULT FALSE,
    key_scope TEXT,
    definition_slug TEXT,
    repo_id TEXT,
    branch TEXT NOT NULL DEFAULT 'refs/heads/main',
    config_json JSONB NOT NULL,
    deleting BOOLEAN NOT NULL DEFAULT FALSE,
    fork_seeding BOOLEAN NOT NULL DEFAULT FALSE,
    event_seq BIGINT NOT NULL DEFAULT 0,
    entry_seq BIGINT NOT NULL DEFAULT 0,
    crash_strikes INTEGER NOT NULL DEFAULT 0,
    crash_strikes_at BIGINT NOT NULL DEFAULT 0,
    crash_sealed BOOLEAN NOT NULL DEFAULT FALSE,
    last_run_id TEXT,
    last_run_status TEXT,
    last_run_at BIGINT,
    last_run_error_code TEXT,
    last_run_provider_error TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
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
    keep_repo BOOLEAN NOT NULL DEFAULT FALSE,
    requested_at BIGINT NOT NULL,
    deleted_at BIGINT,
    workflow_state TEXT NOT NULL DEFAULT 'queued',
    error_text TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_deletions_tenant ON agent_deletions(tenant_id, agent_id);

CREATE TABLE IF NOT EXISTS agent_leases (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL,
    epoch BIGINT NOT NULL DEFAULT 1,
    expires_at BIGINT NOT NULL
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
    output_schema_json JSONB,
    batched_into TEXT,
    text TEXT NOT NULL DEFAULT '',
    output_json JSONB,
    tool_calls_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    files_changed_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    usage_json JSONB NOT NULL,
    error_json JSONB,
    max_steps INTEGER NOT NULL DEFAULT 0,
    spend_limit_usd DOUBLE PRECISION,
    key_scope TEXT,
    billing_model TEXT,
    agent_seg_started_at BIGINT,
    supersedes_inputs BOOLEAN NOT NULL DEFAULT TRUE,
    admission_state TEXT NOT NULL DEFAULT 'admitted',
    queued_at BIGINT,
    settlement_enqueued_at BIGINT,
    started_at BIGINT NOT NULL,
    ended_at BIGINT,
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
    args_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL,
    replay_policy TEXT NOT NULL DEFAULT 'unsafe',
    attempts INTEGER NOT NULL DEFAULT 0,
    result_json JSONB,
    error_text TEXT NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_steps_run ON run_steps(run_id, step_index ASC, id ASC);

CREATE TABLE IF NOT EXISTS agent_entries (
    id BIGSERIAL PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    seq BIGINT NOT NULL,
    run_id TEXT,
    kind TEXT NOT NULL,
    role TEXT NOT NULL,
    head_seq BIGINT,
    content_json JSONB NOT NULL,
    tokens_est INTEGER NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    UNIQUE (agent_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_entries_agent_seq ON agent_entries(agent_id, seq ASC);

CREATE TABLE IF NOT EXISTS agent_events (
    id BIGSERIAL PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    seq BIGINT NOT NULL,
    run_id TEXT,
    type TEXT NOT NULL,
    data_json JSONB NOT NULL,
    created_at BIGINT NOT NULL,
    UNIQUE (agent_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_events_agent_run_seq ON agent_events(agent_id, run_id, seq ASC);

CREATE TABLE IF NOT EXISTS agent_inputs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    tool_call_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    prompt_json JSONB NOT NULL,
    status TEXT NOT NULL,
    answer_json JSONB,
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inputs_agent_run ON agent_inputs(agent_id, run_id, status);

CREATE TABLE IF NOT EXISTS agent_steers (
    id BIGSERIAL PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    steer_run_id TEXT NOT NULL,
    prompt TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT '',
    consumed_at BIGINT,
    created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_steers_run ON agent_steers(run_id, consumed_at, id ASC);

CREATE TABLE IF NOT EXISTS active_slots (
    run_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    acquired_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_slots_tenant_exp ON active_slots(tenant_id, expires_at);

CREATE TABLE IF NOT EXISTS credit_ledger (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    ref_id TEXT NOT NULL,
    amount_usd DOUBLE PRECISION NOT NULL,
    kind TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    cost_source TEXT NOT NULL DEFAULT '',
    agent_id TEXT,
    created_at BIGINT NOT NULL,
    UNIQUE (tenant_id, ref_id)
);
CREATE INDEX IF NOT EXISTS idx_ledger_tenant_created ON credit_ledger(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS usage_daily (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    model TEXT NOT NULL,
    runs_count BIGINT NOT NULL DEFAULT 0,
    input_tokens BIGINT NOT NULL DEFAULT 0,
    output_tokens BIGINT NOT NULL DEFAULT 0,
    cache_read_tokens BIGINT NOT NULL DEFAULT 0,
    vm_ms BIGINT NOT NULL DEFAULT 0,
    agent_ms BIGINT NOT NULL DEFAULT 0,
    cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant_id, day, model)
);

CREATE TABLE IF NOT EXISTS usage_agent_daily (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    model TEXT NOT NULL,
    runs_count BIGINT NOT NULL DEFAULT 0,
    input_tokens BIGINT NOT NULL DEFAULT 0,
    output_tokens BIGINT NOT NULL DEFAULT 0,
    cache_read_tokens BIGINT NOT NULL DEFAULT 0,
    vm_ms BIGINT NOT NULL DEFAULT 0,
    agent_ms BIGINT NOT NULL DEFAULT 0,
    cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant_id, day, agent_id, model)
);

CREATE TABLE IF NOT EXISTS settlement_outbox (
    ref_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload_json JSONB NOT NULL,
    created_at BIGINT NOT NULL,
    next_attempt_at BIGINT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    settled_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_settlement_due ON settlement_outbox(settled_at, next_attempt_at);

CREATE TABLE IF NOT EXISTS durable_jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    job_key TEXT NOT NULL UNIQUE,
    payload_json JSONB NOT NULL,
    state TEXT NOT NULL,
    run_at BIGINT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 10,
    locked_by TEXT NOT NULL DEFAULT '',
    locked_until BIGINT NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_due ON durable_jobs(state, run_at ASC);

CREATE TABLE IF NOT EXISTS rate_buckets (
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    bucket_key TEXT NOT NULL,
    tokens DOUBLE PRECISION NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, bucket_key)
);
