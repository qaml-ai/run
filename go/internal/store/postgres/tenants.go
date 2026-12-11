package postgres

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/auth"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

func (s *Store) VerifyAPIKey(ctx context.Context, tenantID, keyHash string) (*auth.VerifiedAPIKey, error) {
	var row auth.VerifiedAPIKey
	var scopesRaw []byte
	err := s.pool.QueryRow(ctx, `
		SELECT k.id, k.tenant_id, k.scopes_json, k.member_grant, k.account_id, k.created_by_account_id
		FROM api_keys k
		JOIN tenants t ON t.id = k.tenant_id
		WHERE k.tenant_id = $1 AND k.key_hash = $2 AND t.suspended = FALSE
		LIMIT 1`, tenantID, keyHash).
		Scan(&row.KeyID, &row.TenantID, &scopesRaw, &row.MemberGrant, &row.AccountID, &row.CreatedByAccountID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal(scopesRaw, &row.Scopes)
	return &row, nil
}

func (s *Store) VerifyAgentToken(ctx context.Context, tenantID, agentID, tokenHash string) (*auth.VerifiedAgentToken, error) {
	var tid, aid string
	err := s.pool.QueryRow(ctx, `
		SELECT a.tenant_id, a.id
		FROM agents a
		JOIN tenants t ON t.id = a.tenant_id
		WHERE a.tenant_id = $1 AND a.id = $2 AND a.token_hash = $3 AND a.deleting = FALSE AND t.suspended = FALSE
		LIMIT 1`, tenantID, agentID, tokenHash).Scan(&tid, &aid)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &auth.VerifiedAgentToken{TenantID: tid, AgentID: aid}, nil
}

func (s *Store) VerifyRepoToken(_ context.Context, _, _ string) (*auth.VerifiedRepoToken, error) {
	return nil, nil
}

func (s *Store) CreateTenant(ctx context.Context, p store.CreateTenantParams) (*model.Tenant, error) {
	if p.Tier == "" {
		p.Tier = "pro"
	}
	if p.BillingMode == "" {
		p.BillingMode = "prepaid"
	}
	if p.MonthlyCapUSD <= 0 {
		p.MonthlyCapUSD = 1000
	}
	if p.ConcurrencyLimit <= 0 {
		p.ConcurrencyLimit = 250
	}
	if p.RateLimitRPM <= 0 {
		p.RateLimitRPM = 6000
	}
	if p.KeyName == "" {
		p.KeyName = "default"
	}

	err := s.withTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `
			INSERT INTO tenants (
				id, name, tier, billing_mode, balance_usd, starter_credit_usd,
				starter_model, infra_credit_usd, monthly_cap_usd, hard_monthly_cap,
				concurrency_limit, rate_limit_rpm, created_at
			) VALUES ($1, $2, $3, $4, $5, $6, 'azure/gpt-6-luna', $7, $8, FALSE, $9, $10, $11)`,
			p.TenantID, p.Name, p.Tier, p.BillingMode, p.InitialCredits, p.StarterCreditUSD,
			p.InfraCreditUSD, p.MonthlyCapUSD, p.ConcurrencyLimit, p.RateLimitRPM, p.Now,
		); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash, scopes_json, created_at)
			VALUES ($1, $2, $3, $4, $5, '["*"]'::jsonb, $6)`,
			p.KeyID, p.TenantID, p.KeyName, p.KeyPrefix, p.KeyHash, p.Now); err != nil {
			return err
		}
		if p.InitialCredits > 0 {
			if _, err := tx.Exec(ctx, `
				INSERT INTO credit_ledger (id, tenant_id, ref_id, amount_usd, kind, note, created_at)
				VALUES ($1, $2, 'initial_grant', $3, 'grant', 'Initial tenant credits', $4)`,
				crypto.RandomID("led", 8), p.TenantID, p.InitialCredits, p.Now); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return s.GetTenant(ctx, p.TenantID)
}

func (s *Store) GetTenant(ctx context.Context, tenantID string) (*model.Tenant, error) {
	var t model.Tenant
	var defaultModel, setupState sql.NullString
	var firstRun sql.NullInt64
	err := s.pool.QueryRow(ctx, `
		SELECT id, name, tier, billing_mode, balance_usd, starter_credit_usd, starter_model,
			infra_credit_usd, monthly_cap_usd, hard_monthly_cap, concurrency_limit, rate_limit_rpm,
			default_model, setup_state, first_api_key_run_at, created_at
		FROM tenants WHERE id = $1 LIMIT 1`, tenantID).
		Scan(&t.ID, &t.Name, &t.Tier, &t.BillingMode, &t.BalanceUSD, &t.StarterCreditUSD, &t.StarterModel,
			&t.InfraCreditUSD, &t.MonthlyCapUSD, &t.HardMonthlyCap, &t.ConcurrencyLimit, &t.RateLimitRPM,
			&defaultModel, &setupState, &firstRun, &t.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if defaultModel.Valid {
		v := defaultModel.String
		t.DefaultModel = &v
	}
	if setupState.Valid {
		v := setupState.String
		t.SetupState = &v
	}
	if firstRun.Valid {
		v := firstRun.Int64
		t.FirstAPIKeyRunAt = &v
	}
	return &t, nil
}

func (s *Store) UpdateTenantSettings(ctx context.Context, tenantID string, patch store.TenantSettingsPatch) (*model.Tenant, error) {
	err := s.withTx(ctx, func(tx pgx.Tx) error {
		if patch.HasDefaultModel {
			if _, err := tx.Exec(ctx, `UPDATE tenants SET default_model = $1 WHERE id = $2`, patch.DefaultModel, tenantID); err != nil {
				return err
			}
		}
		if patch.HasSetupState {
			if _, err := tx.Exec(ctx, `UPDATE tenants SET setup_state = $1 WHERE id = $2`, patch.SetupState, tenantID); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return s.GetTenant(ctx, tenantID)
}

func (s *Store) MarkFirstAPIKeyRun(ctx context.Context, tenantID string, now int64) error {
	_, err := s.pool.Exec(ctx, `UPDATE tenants SET first_api_key_run_at = $1 WHERE id = $2 AND first_api_key_run_at IS NULL`, now, tenantID)
	return err
}

func (s *Store) CreateAPIKey(ctx context.Context, rec model.APIKeyRecord) error {
	scopesBytes, _ := json.Marshal(rec.Scopes)
	_, err := s.pool.Exec(ctx, `
		INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash, scopes_json, member_grant, account_id, created_by_account_id, created_at)
		VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)`,
		rec.ID, rec.TenantID, rec.Name, rec.Prefix, rec.KeyHash, string(scopesBytes), rec.MemberGrant, rec.AccountID, rec.CreatedByAccountID, rec.CreatedAt)
	return err
}

func (s *Store) ListAPIKeys(ctx context.Context, tenantID string) ([]model.APIKeyRecord, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, name, prefix, scopes_json, member_grant, account_id, created_by_account_id, created_at, last_used_at
		FROM api_keys WHERE tenant_id = $1 ORDER BY created_at ASC`, tenantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.APIKeyRecord{}
	for rows.Next() {
		var r model.APIKeyRecord
		var scopesRaw []byte
		var lastUsed sql.NullInt64
		if err := rows.Scan(&r.ID, &r.Name, &r.Prefix, &scopesRaw, &r.MemberGrant, &r.AccountID, &r.CreatedByAccountID, &r.CreatedAt, &lastUsed); err != nil {
			return nil, err
		}
		r.TenantID = tenantID
		_ = json.Unmarshal(scopesRaw, &r.Scopes)
		if lastUsed.Valid {
			v := lastUsed.Int64
			r.LastUsedAt = &v
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) DeleteAPIKey(ctx context.Context, tenantID, keyID string) (bool, error) {
	tag, err := s.pool.Exec(ctx, `DELETE FROM api_keys WHERE tenant_id = $1 AND id = $2`, tenantID, keyID)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

func (s *Store) UpsertProviderKey(ctx context.Context, p store.UpsertProviderKeyParams) error {
	if p.ModelAliasesJSON == "" {
		p.ModelAliasesJSON = "{}"
	}
	if p.ModelsJSON == "" {
		p.ModelsJSON = "{}"
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO provider_keys (tenant_id, scope, provider, sealed_api_key, base_url, model_aliases_json, sealed_headers_json, api_style, models_json, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, $10)
		ON CONFLICT (tenant_id, scope, provider) DO UPDATE SET
			sealed_api_key = EXCLUDED.sealed_api_key,
			base_url = EXCLUDED.base_url,
			model_aliases_json = EXCLUDED.model_aliases_json,
			sealed_headers_json = EXCLUDED.sealed_headers_json,
			api_style = EXCLUDED.api_style,
			models_json = EXCLUDED.models_json,
			updated_at = EXCLUDED.updated_at`,
		p.TenantID, p.Scope, p.Provider, p.SealedAPIKey, p.BaseURL, p.ModelAliasesJSON, p.SealedHeadersJSON, p.APIStyle, p.ModelsJSON, p.UpdatedAt)
	return err
}

func (s *Store) GetProviderKey(ctx context.Context, tenantID, scope, provider string) (*store.ProviderKeyRow, error) {
	var row store.ProviderKeyRow
	var aliases, modelsRaw []byte
	err := s.pool.QueryRow(ctx, `
		SELECT tenant_id, scope, provider, sealed_api_key, base_url, model_aliases_json, sealed_headers_json, api_style, models_json, updated_at
		FROM provider_keys WHERE tenant_id = $1 AND scope = $2 AND provider = $3 LIMIT 1`,
		tenantID, scope, provider).
		Scan(&row.TenantID, &row.Scope, &row.Provider, &row.SealedAPIKey, &row.BaseURL, &aliases, &row.SealedHeadersJSON, &row.APIStyle, &modelsRaw, &row.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	row.ModelAliasesJSON = string(aliases)
	row.ModelsJSON = string(modelsRaw)
	return &row, nil
}

func (s *Store) ListProviderKeys(ctx context.Context, tenantID, scope string) ([]store.ProviderKeyRow, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT tenant_id, scope, provider, sealed_api_key, base_url, model_aliases_json, sealed_headers_json, api_style, models_json, updated_at
		FROM provider_keys WHERE tenant_id = $1 AND scope = $2 ORDER BY provider ASC`, tenantID, scope)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []store.ProviderKeyRow{}
	for rows.Next() {
		var row store.ProviderKeyRow
		var aliases, modelsRaw []byte
		if err := rows.Scan(&row.TenantID, &row.Scope, &row.Provider, &row.SealedAPIKey, &row.BaseURL, &aliases, &row.SealedHeadersJSON, &row.APIStyle, &modelsRaw, &row.UpdatedAt); err != nil {
			return nil, err
		}
		row.ModelAliasesJSON = string(aliases)
		row.ModelsJSON = string(modelsRaw)
		out = append(out, row)
	}
	return out, rows.Err()
}

func (s *Store) DeleteProviderKey(ctx context.Context, tenantID, scope, provider string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM provider_keys WHERE tenant_id = $1 AND scope = $2 AND provider = $3`, tenantID, scope, provider)
	return err
}

func (s *Store) DeleteKeyScope(ctx context.Context, tenantID, scope string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM provider_keys WHERE tenant_id = $1 AND scope = $2`, tenantID, scope)
	return err
}

func (s *Store) UpsertDefinition(ctx context.Context, def model.DefinitionConfig, createOnly bool) (*model.DefinitionConfig, bool, error) {
	var created bool
	err := s.withTx(ctx, func(tx pgx.Tx) error {
		var existingCreatedAt int64
		err := tx.QueryRow(ctx, `SELECT created_at FROM definitions WHERE tenant_id = $1 AND slug = $2 FOR UPDATE`, def.TenantID, def.Slug).Scan(&existingCreatedAt)
		if err == nil {
			if createOnly {
				return store.ErrConflict
			}
			def.CreatedAt = existingCreatedAt
			created = false
		} else if errors.Is(err, pgx.ErrNoRows) {
			created = true
		} else {
			return err
		}
		raw, err := json.Marshal(def)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `
			INSERT INTO definitions (tenant_id, slug, config_json, created_at, updated_at)
			VALUES ($1, $2, $3::jsonb, $4, $5)
			ON CONFLICT (tenant_id, slug) DO UPDATE SET
				config_json = EXCLUDED.config_json,
				updated_at = EXCLUDED.updated_at`,
			def.TenantID, def.Slug, string(raw), def.CreatedAt, def.UpdatedAt)
		return err
	})
	if err != nil {
		return nil, false, err
	}
	return &def, created, nil
}

func (s *Store) GetDefinition(ctx context.Context, tenantID, slug string) (*model.DefinitionConfig, error) {
	var raw []byte
	err := s.pool.QueryRow(ctx, `SELECT config_json FROM definitions WHERE tenant_id = $1 AND slug = $2 LIMIT 1`, tenantID, slug).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	var def model.DefinitionConfig
	if err := json.Unmarshal(raw, &def); err != nil {
		return nil, err
	}
	def.TenantID = tenantID
	return &def, nil
}

func (s *Store) ListDefinitions(ctx context.Context, tenantID string) ([]model.DefinitionConfig, error) {
	rows, err := s.pool.Query(ctx, `SELECT config_json FROM definitions WHERE tenant_id = $1 ORDER BY slug ASC`, tenantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.DefinitionConfig{}
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		var d model.DefinitionConfig
		if err := json.Unmarshal(raw, &d); err != nil {
			return nil, err
		}
		d.TenantID = tenantID
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Store) DeleteDefinition(ctx context.Context, tenantID, slug string) (bool, error) {
	tag, err := s.pool.Exec(ctx, `DELETE FROM definitions WHERE tenant_id = $1 AND slug = $2`, tenantID, slug)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

func (s *Store) CreateEnvironment(ctx context.Context, env model.EnvironmentRecord) (*model.EnvironmentRecord, error) {
	cfgBytes, _ := json.Marshal(env.Config)
	netBytes, _ := json.Marshal(env.Networking)
	if len(cfgBytes) == 0 {
		cfgBytes = []byte("{}")
	}
	if len(netBytes) == 0 {
		netBytes = []byte("{}")
	}
	if env.State == "" {
		env.State = "active"
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO environments (id, tenant_id, name, config_json, networking_json, state, created_at, updated_at)
		VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8)`,
		env.ID, env.TenantID, env.Name, string(cfgBytes), string(netBytes), env.State, env.CreatedAt, env.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return &env, nil
}

func (s *Store) GetEnvironment(ctx context.Context, tenantID, id string) (*model.EnvironmentRecord, error) {
	var e model.EnvironmentRecord
	var cfgRaw, netRaw []byte
	err := s.pool.QueryRow(ctx, `
		SELECT id, tenant_id, name, config_json, networking_json, state, created_at, updated_at
		FROM environments WHERE tenant_id = $1 AND id = $2 LIMIT 1`, tenantID, id).
		Scan(&e.ID, &e.TenantID, &e.Name, &cfgRaw, &netRaw, &e.State, &e.CreatedAt, &e.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal(cfgRaw, &e.Config)
	_ = json.Unmarshal(netRaw, &e.Networking)
	return &e, nil
}

func (s *Store) ListEnvironments(ctx context.Context, tenantID string) ([]model.EnvironmentRecord, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, tenant_id, name, config_json, networking_json, state, created_at, updated_at
		FROM environments WHERE tenant_id = $1 ORDER BY created_at DESC`, tenantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.EnvironmentRecord{}
	for rows.Next() {
		var e model.EnvironmentRecord
		var cfgRaw, netRaw []byte
		if err := rows.Scan(&e.ID, &e.TenantID, &e.Name, &cfgRaw, &netRaw, &e.State, &e.CreatedAt, &e.UpdatedAt); err != nil {
			return nil, err
		}
		_ = json.Unmarshal(cfgRaw, &e.Config)
		_ = json.Unmarshal(netRaw, &e.Networking)
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *Store) DeleteEnvironment(ctx context.Context, tenantID, id string) (bool, error) {
	tag, err := s.pool.Exec(ctx, `DELETE FROM environments WHERE tenant_id = $1 AND id = $2`, tenantID, id)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

func (s *Store) CheckRateLimit(ctx context.Context, tenantID, bucketKey string, cost float64, now int64) error {
	return s.withTx(ctx, func(tx pgx.Tx) error {
		var rpm int
		if err := tx.QueryRow(ctx, `SELECT rate_limit_rpm FROM tenants WHERE id = $1`, tenantID).Scan(&rpm); err != nil {
			return err
		}
		capacity := math.Max(10, float64(rpm))
		refillPerMs := capacity / 60000.0

		var tokens float64
		var updatedAt int64
		err := tx.QueryRow(ctx, `SELECT tokens, updated_at FROM rate_buckets WHERE tenant_id = $1 AND bucket_key = $2 FOR UPDATE`, tenantID, bucketKey).
			Scan(&tokens, &updatedAt)
		if errors.Is(err, pgx.ErrNoRows) {
			tokens = capacity
		} else if err != nil {
			return err
		} else {
			elapsed := math.Max(0, float64(now-updatedAt))
			tokens = math.Min(capacity, tokens+elapsed*refillPerMs)
		}
		if tokens < cost {
			retryAfter := int(math.Ceil((cost - tokens) / refillPerMs / 1000.0))
			if retryAfter < 1 {
				retryAfter = 1
			}
			ae := apierr.New("rate_limited", fmt.Sprintf("Rate limit exceeded for %s", bucketKey))
			ae.RetryAfterSeconds = &retryAfter
			return ae
		}
		tokens -= cost
		_, err = tx.Exec(ctx, `
			INSERT INTO rate_buckets (tenant_id, bucket_key, tokens, updated_at)
			VALUES ($1, $2, $3, $4)
			ON CONFLICT (tenant_id, bucket_key) DO UPDATE SET tokens = EXCLUDED.tokens, updated_at = EXCLUDED.updated_at`,
			tenantID, bucketKey, tokens, now)
		return err
	})
}

func (s *Store) CountBusyAgents(ctx context.Context, tenantID string, now int64) (active, limit, queued int, err error) {
	err = s.withTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM active_slots WHERE expires_at <= $1`, now); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `SELECT concurrency_limit FROM tenants WHERE id = $1`, tenantID).Scan(&limit); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `SELECT COUNT(DISTINCT agent_id) FROM active_slots WHERE tenant_id = $1`, tenantID).Scan(&active); err != nil {
			return err
		}
		_ = tx.QueryRow(ctx, `SELECT COUNT(*) FROM runs WHERE tenant_id = $1 AND status = 'queued' AND admission_state = 'waiting_slot'`, tenantID).Scan(&queued)
		return nil
	})
	return active, limit, queued, err
}

func (s *Store) AcquireSlot(ctx context.Context, tenantID, runID, agentID string, ttl time.Duration, now int64) error {
	return s.withTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, "slot:"+tenantID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM active_slots WHERE expires_at <= $1`, now); err != nil {
			return err
		}
		var limit int
		if err := tx.QueryRow(ctx, `SELECT concurrency_limit FROM tenants WHERE id = $1`, tenantID).Scan(&limit); err != nil {
			return err
		}
		var hasAgentLease int
		_ = tx.QueryRow(ctx, `SELECT COUNT(*) FROM active_slots WHERE tenant_id = $1 AND agent_id = $2`, tenantID, agentID).Scan(&hasAgentLease)
		var busy int
		_ = tx.QueryRow(ctx, `SELECT COUNT(DISTINCT agent_id) FROM active_slots WHERE tenant_id = $1`, tenantID).Scan(&busy)
		if hasAgentLease == 0 && busy >= limit {
			return apierr.New("concurrency_limit_exceeded", fmt.Sprintf("Busy agent concurrency limit reached (%d/%d)", busy, limit))
		}
		exp := now + ttl.Milliseconds()
		_, err := tx.Exec(ctx, `
			INSERT INTO active_slots (run_id, tenant_id, agent_id, acquired_at, expires_at)
			VALUES ($1, $2, $3, $4, $5)
			ON CONFLICT (run_id) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
			runID, tenantID, agentID, now, exp)
		return err
	})
}

func (s *Store) RenewSlot(ctx context.Context, runID string, ttl time.Duration, now int64) error {
	_, err := s.pool.Exec(ctx, `UPDATE active_slots SET expires_at = $1 WHERE run_id = $2`, now+ttl.Milliseconds(), runID)
	return err
}

func (s *Store) ReleaseSlot(ctx context.Context, runID string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM active_slots WHERE run_id = $1`, runID)
	return err
}
