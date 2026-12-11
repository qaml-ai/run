package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/auth"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

func (s *Store) VerifyAPIKey(ctx context.Context, tenantID, keyHash string) (*auth.VerifiedAPIKey, error) {
	var row auth.VerifiedAPIKey
	var scopesJSON string
	var memberGrant int
	err := s.db.QueryRowContext(ctx, `
		SELECT k.id, k.tenant_id, k.scopes_json, k.member_grant, k.account_id, k.created_by_account_id
		FROM api_keys k
		JOIN tenants t ON t.id = k.tenant_id
		WHERE k.tenant_id = ? AND k.key_hash = ? AND t.suspended = 0
		LIMIT 1`, tenantID, keyHash).
		Scan(&row.KeyID, &row.TenantID, &scopesJSON, &memberGrant, &row.AccountID, &row.CreatedByAccountID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(scopesJSON), &row.Scopes)
	row.MemberGrant = memberGrant == 1
	return &row, nil
}

func (s *Store) VerifyAgentToken(ctx context.Context, tenantID, agentID, tokenHash string) (*auth.VerifiedAgentToken, error) {
	var tid, aid string
	err := s.db.QueryRowContext(ctx, `
		SELECT a.tenant_id, a.id
		FROM agents a
		JOIN tenants t ON t.id = a.tenant_id
		WHERE a.tenant_id = ? AND a.id = ? AND a.token_hash = ? AND a.deleting = 0 AND t.suspended = 0
		LIMIT 1`, tenantID, agentID, tokenHash).Scan(&tid, &aid)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &auth.VerifiedAgentToken{TenantID: tid, AgentID: aid}, nil
}

func (s *Store) VerifyRepoToken(_ context.Context, _, _ string) (*auth.VerifiedRepoToken, error) {
	// Repo tokens are implemented in M4 alongside camelFS repos.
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

	err := s.withWriteTx(ctx, func(q queryer) error {
		_, err := q.ExecContext(ctx, `
			INSERT INTO tenants (
				id, name, tier, billing_mode, balance_usd, starter_credit_usd,
				starter_model, infra_credit_usd, monthly_cap_usd, hard_monthly_cap,
				concurrency_limit, rate_limit_rpm, created_at
			) VALUES (?, ?, ?, ?, ?, ?, 'azure/gpt-6-luna', ?, ?, 0, ?, ?, ?)`,
			p.TenantID, p.Name, p.Tier, p.BillingMode, p.InitialCredits, p.StarterCreditUSD,
			p.InfraCreditUSD, p.MonthlyCapUSD, p.ConcurrencyLimit, p.RateLimitRPM, p.Now,
		)
		if err != nil {
			return err
		}
		if _, err := q.ExecContext(ctx, `
			INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash, scopes_json, created_at)
			VALUES (?, ?, ?, ?, ?, '["*"]', ?)`,
			p.KeyID, p.TenantID, p.KeyName, p.KeyPrefix, p.KeyHash, p.Now,
		); err != nil {
			return err
		}
		if p.InitialCredits > 0 {
			if _, err := q.ExecContext(ctx, `
				INSERT INTO credit_ledger (id, tenant_id, ref_id, amount_usd, kind, note, created_at)
				VALUES (?, ?, 'initial_grant', ?, 'grant', 'Initial tenant credits', ?)`,
				crypto.RandomID("led", 8), p.TenantID, p.InitialCredits, p.Now,
			); err != nil {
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
	var hardCap int
	var defaultModel, setupState sql.NullString
	var firstRun sql.NullInt64
	err := s.db.QueryRowContext(ctx, `
		SELECT id, name, tier, billing_mode, balance_usd, starter_credit_usd, starter_model,
			infra_credit_usd, monthly_cap_usd, hard_monthly_cap, concurrency_limit, rate_limit_rpm,
			default_model, setup_state, first_api_key_run_at, created_at
		FROM tenants WHERE id = ? LIMIT 1`, tenantID).
		Scan(&t.ID, &t.Name, &t.Tier, &t.BillingMode, &t.BalanceUSD, &t.StarterCreditUSD, &t.StarterModel,
			&t.InfraCreditUSD, &t.MonthlyCapUSD, &hardCap, &t.ConcurrencyLimit, &t.RateLimitRPM,
			&defaultModel, &setupState, &firstRun, &t.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	t.HardMonthlyCap = hardCap == 1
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
	err := s.withWriteTx(ctx, func(q queryer) error {
		if patch.HasDefaultModel {
			if _, err := q.ExecContext(ctx, `UPDATE tenants SET default_model = ? WHERE id = ?`, patch.DefaultModel, tenantID); err != nil {
				return err
			}
		}
		if patch.HasSetupState {
			if _, err := q.ExecContext(ctx, `UPDATE tenants SET setup_state = ? WHERE id = ?`, patch.SetupState, tenantID); err != nil {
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
	return s.withWriteTx(ctx, func(q queryer) error {
		_, err := q.ExecContext(ctx, `
			UPDATE tenants SET first_api_key_run_at = ?
			WHERE id = ? AND first_api_key_run_at IS NULL`, now, tenantID)
		return err
	})
}

func (s *Store) CreateAPIKey(ctx context.Context, rec model.APIKeyRecord) error {
	scopesBytes, _ := json.Marshal(rec.Scopes)
	mg := 0
	if rec.MemberGrant {
		mg = 1
	}
	return s.withWriteTx(ctx, func(q queryer) error {
		_, err := q.ExecContext(ctx, `
			INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash, scopes_json, member_grant, account_id, created_by_account_id, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			rec.ID, rec.TenantID, rec.Name, rec.Prefix, rec.KeyHash, string(scopesBytes), mg, rec.AccountID, rec.CreatedByAccountID, rec.CreatedAt)
		return err
	})
}

func (s *Store) ListAPIKeys(ctx context.Context, tenantID string) ([]model.APIKeyRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, name, prefix, scopes_json, member_grant, account_id, created_by_account_id, created_at, last_used_at
		FROM api_keys WHERE tenant_id = ? ORDER BY created_at ASC`, tenantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.APIKeyRecord{}
	for rows.Next() {
		var r model.APIKeyRecord
		var scopesJSON string
		var mg int
		var lastUsed sql.NullInt64
		if err := rows.Scan(&r.ID, &r.Name, &r.Prefix, &scopesJSON, &mg, &r.AccountID, &r.CreatedByAccountID, &r.CreatedAt, &lastUsed); err != nil {
			return nil, err
		}
		r.TenantID = tenantID
		r.MemberGrant = mg == 1
		_ = json.Unmarshal([]byte(scopesJSON), &r.Scopes)
		if lastUsed.Valid {
			v := lastUsed.Int64
			r.LastUsedAt = &v
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) DeleteAPIKey(ctx context.Context, tenantID, keyID string) (bool, error) {
	var deleted bool
	err := s.withWriteTx(ctx, func(q queryer) error {
		res, err := q.ExecContext(ctx, `DELETE FROM api_keys WHERE tenant_id = ? AND id = ?`, tenantID, keyID)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		deleted = n > 0
		return nil
	})
	return deleted, err
}

func (s *Store) UpsertProviderKey(ctx context.Context, p store.UpsertProviderKeyParams) error {
	return s.withWriteTx(ctx, func(q queryer) error {
		_, err := q.ExecContext(ctx, `
			INSERT INTO provider_keys (tenant_id, scope, provider, sealed_api_key, base_url, model_aliases_json, sealed_headers_json, api_style, models_json, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(tenant_id, scope, provider) DO UPDATE SET
				sealed_api_key = excluded.sealed_api_key,
				base_url = excluded.base_url,
				model_aliases_json = excluded.model_aliases_json,
				sealed_headers_json = excluded.sealed_headers_json,
				api_style = excluded.api_style,
				models_json = excluded.models_json,
				updated_at = excluded.updated_at`,
			p.TenantID, p.Scope, p.Provider, p.SealedAPIKey, p.BaseURL, p.ModelAliasesJSON, p.SealedHeadersJSON, p.APIStyle, p.ModelsJSON, p.UpdatedAt)
		return err
	})
}

func (s *Store) GetProviderKey(ctx context.Context, tenantID, scope, provider string) (*store.ProviderKeyRow, error) {
	var row store.ProviderKeyRow
	err := s.db.QueryRowContext(ctx, `
		SELECT tenant_id, scope, provider, sealed_api_key, base_url, model_aliases_json, sealed_headers_json, api_style, models_json, updated_at
		FROM provider_keys WHERE tenant_id = ? AND scope = ? AND provider = ? LIMIT 1`,
		tenantID, scope, provider).
		Scan(&row.TenantID, &row.Scope, &row.Provider, &row.SealedAPIKey, &row.BaseURL, &row.ModelAliasesJSON, &row.SealedHeadersJSON, &row.APIStyle, &row.ModelsJSON, &row.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &row, nil
}

func (s *Store) ListProviderKeys(ctx context.Context, tenantID, scope string) ([]store.ProviderKeyRow, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT tenant_id, scope, provider, sealed_api_key, base_url, model_aliases_json, sealed_headers_json, api_style, models_json, updated_at
		FROM provider_keys WHERE tenant_id = ? AND scope = ? ORDER BY provider ASC`, tenantID, scope)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []store.ProviderKeyRow{}
	for rows.Next() {
		var row store.ProviderKeyRow
		if err := rows.Scan(&row.TenantID, &row.Scope, &row.Provider, &row.SealedAPIKey, &row.BaseURL, &row.ModelAliasesJSON, &row.SealedHeadersJSON, &row.APIStyle, &row.ModelsJSON, &row.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

func (s *Store) DeleteProviderKey(ctx context.Context, tenantID, scope, provider string) error {
	return s.withWriteTx(ctx, func(q queryer) error {
		_, err := q.ExecContext(ctx, `DELETE FROM provider_keys WHERE tenant_id = ? AND scope = ? AND provider = ?`, tenantID, scope, provider)
		return err
	})
}

func (s *Store) DeleteKeyScope(ctx context.Context, tenantID, scope string) error {
	return s.withWriteTx(ctx, func(q queryer) error {
		_, err := q.ExecContext(ctx, `DELETE FROM provider_keys WHERE tenant_id = ? AND scope = ?`, tenantID, scope)
		return err
	})
}

func (s *Store) UpsertDefinition(ctx context.Context, def model.DefinitionConfig, createOnly bool) (*model.DefinitionConfig, bool, error) {
	var created bool
	err := s.withWriteTx(ctx, func(q queryer) error {
		var existingCreatedAt int64
		err := q.QueryRowContext(ctx, `SELECT created_at FROM definitions WHERE tenant_id = ? AND slug = ? LIMIT 1`, def.TenantID, def.Slug).Scan(&existingCreatedAt)
		if err == nil {
			if createOnly {
				return store.ErrConflict
			}
			def.CreatedAt = existingCreatedAt
			created = false
		} else if errors.Is(err, sql.ErrNoRows) {
			created = true
		} else {
			return err
		}
		raw, err := json.Marshal(def)
		if err != nil {
			return err
		}
		_, err = q.ExecContext(ctx, `
			INSERT INTO definitions (tenant_id, slug, config_json, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(tenant_id, slug) DO UPDATE SET
				config_json = excluded.config_json,
				updated_at = excluded.updated_at`,
			def.TenantID, def.Slug, string(raw), def.CreatedAt, def.UpdatedAt)
		return err
	})
	if err != nil {
		return nil, false, err
	}
	return &def, created, nil
}

func (s *Store) GetDefinition(ctx context.Context, tenantID, slug string) (*model.DefinitionConfig, error) {
	var raw string
	err := s.db.QueryRowContext(ctx, `SELECT config_json FROM definitions WHERE tenant_id = ? AND slug = ? LIMIT 1`, tenantID, slug).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	var def model.DefinitionConfig
	if err := json.Unmarshal([]byte(raw), &def); err != nil {
		return nil, err
	}
	def.TenantID = tenantID
	return &def, nil
}

func (s *Store) ListDefinitions(ctx context.Context, tenantID string) ([]model.DefinitionConfig, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT config_json FROM definitions WHERE tenant_id = ? ORDER BY slug ASC`, tenantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.DefinitionConfig{}
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		var d model.DefinitionConfig
		if err := json.Unmarshal([]byte(raw), &d); err != nil {
			return nil, err
		}
		d.TenantID = tenantID
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Store) DeleteDefinition(ctx context.Context, tenantID, slug string) (bool, error) {
	var deleted bool
	err := s.withWriteTx(ctx, func(q queryer) error {
		res, err := q.ExecContext(ctx, `DELETE FROM definitions WHERE tenant_id = ? AND slug = ?`, tenantID, slug)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		deleted = n > 0
		return nil
	})
	return deleted, err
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
	err := s.withWriteTx(ctx, func(q queryer) error {
		_, err := q.ExecContext(ctx, `
			INSERT INTO environments (id, tenant_id, name, config_json, networking_json, state, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			env.ID, env.TenantID, env.Name, string(cfgBytes), string(netBytes), env.State, env.CreatedAt, env.UpdatedAt)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &env, nil
}

func (s *Store) GetEnvironment(ctx context.Context, tenantID, id string) (*model.EnvironmentRecord, error) {
	var e model.EnvironmentRecord
	var cfgRaw, netRaw string
	err := s.db.QueryRowContext(ctx, `
		SELECT id, tenant_id, name, config_json, networking_json, state, created_at, updated_at
		FROM environments WHERE tenant_id = ? AND id = ? LIMIT 1`, tenantID, id).
		Scan(&e.ID, &e.TenantID, &e.Name, &cfgRaw, &netRaw, &e.State, &e.CreatedAt, &e.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(cfgRaw), &e.Config)
	_ = json.Unmarshal([]byte(netRaw), &e.Networking)
	return &e, nil
}

func (s *Store) ListEnvironments(ctx context.Context, tenantID string) ([]model.EnvironmentRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, tenant_id, name, config_json, networking_json, state, created_at, updated_at
		FROM environments WHERE tenant_id = ? ORDER BY created_at DESC`, tenantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.EnvironmentRecord{}
	for rows.Next() {
		var e model.EnvironmentRecord
		var cfgRaw, netRaw string
		if err := rows.Scan(&e.ID, &e.TenantID, &e.Name, &cfgRaw, &netRaw, &e.State, &e.CreatedAt, &e.UpdatedAt); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(cfgRaw), &e.Config)
		_ = json.Unmarshal([]byte(netRaw), &e.Networking)
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *Store) DeleteEnvironment(ctx context.Context, tenantID, id string) (bool, error) {
	var deleted bool
	err := s.withWriteTx(ctx, func(q queryer) error {
		res, err := q.ExecContext(ctx, `DELETE FROM environments WHERE tenant_id = ? AND id = ?`, tenantID, id)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		deleted = n > 0
		return nil
	})
	return deleted, err
}

func (s *Store) CheckRateLimit(ctx context.Context, tenantID, bucketKey string, cost float64, now int64) error {
	return s.withWriteTx(ctx, func(q queryer) error {
		var rpm int
		if err := q.QueryRowContext(ctx, `SELECT rate_limit_rpm FROM tenants WHERE id = ?`, tenantID).Scan(&rpm); err != nil {
			return err
		}
		capacity := math.Max(10, float64(rpm))
		refillPerMs := capacity / 60000.0

		var tokens float64
		var updatedAt int64
		err := q.QueryRowContext(ctx, `SELECT tokens, updated_at FROM rate_buckets WHERE tenant_id = ? AND bucket_key = ?`, tenantID, bucketKey).
			Scan(&tokens, &updatedAt)
		if errors.Is(err, sql.ErrNoRows) {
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
		_, err = q.ExecContext(ctx, `
			INSERT INTO rate_buckets (tenant_id, bucket_key, tokens, updated_at)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(tenant_id, bucket_key) DO UPDATE SET tokens = excluded.tokens, updated_at = excluded.updated_at`,
			tenantID, bucketKey, tokens, now)
		return err
	})
}

func (s *Store) CountBusyAgents(ctx context.Context, tenantID string, now int64) (active int, limit int, queued int, err error) {
	err = s.withWriteTx(ctx, func(q queryer) error {
		if _, err := q.ExecContext(ctx, `DELETE FROM active_slots WHERE expires_at <= ?`, now); err != nil {
			return err
		}
		if err := q.QueryRowContext(ctx, `SELECT concurrency_limit FROM tenants WHERE id = ?`, tenantID).Scan(&limit); err != nil {
			return err
		}
		if err := q.QueryRowContext(ctx, `SELECT COUNT(DISTINCT agent_id) FROM active_slots WHERE tenant_id = ?`, tenantID).Scan(&active); err != nil {
			return err
		}
		_ = q.QueryRowContext(ctx, `SELECT COUNT(*) FROM runs WHERE tenant_id = ? AND status = 'queued' AND admission_state = 'waiting_slot'`, tenantID).Scan(&queued)
		return nil
	})
	return active, limit, queued, err
}

func (s *Store) AcquireSlot(ctx context.Context, tenantID, runID, agentID string, ttl time.Duration, now int64) error {
	return s.withWriteTx(ctx, func(q queryer) error {
		if _, err := q.ExecContext(ctx, `DELETE FROM active_slots WHERE expires_at <= ?`, now); err != nil {
			return err
		}
		var limit int
		if err := q.QueryRowContext(ctx, `SELECT concurrency_limit FROM tenants WHERE id = ?`, tenantID).Scan(&limit); err != nil {
			return err
		}
		var hasAgentLease int
		_ = q.QueryRowContext(ctx, `SELECT COUNT(*) FROM active_slots WHERE tenant_id = ? AND agent_id = ?`, tenantID, agentID).Scan(&hasAgentLease)
		var busy int
		_ = q.QueryRowContext(ctx, `SELECT COUNT(DISTINCT agent_id) FROM active_slots WHERE tenant_id = ?`, tenantID).Scan(&busy)
		if hasAgentLease == 0 && busy >= limit {
			return apierr.New("concurrency_limit_exceeded", fmt.Sprintf("Busy agent concurrency limit reached (%d/%d)", busy, limit))
		}
		exp := now + ttl.Milliseconds()
		_, err := q.ExecContext(ctx, `
			INSERT INTO active_slots (run_id, tenant_id, agent_id, acquired_at, expires_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(run_id) DO UPDATE SET expires_at = excluded.expires_at`,
			runID, tenantID, agentID, now, exp)
		return err
	})
}

func (s *Store) RenewSlot(ctx context.Context, runID string, ttl time.Duration, now int64) error {
	return s.withWriteTx(ctx, func(q queryer) error {
		_, err := q.ExecContext(ctx, `UPDATE active_slots SET expires_at = ? WHERE run_id = ?`, now+ttl.Milliseconds(), runID)
		return err
	})
}

func (s *Store) ReleaseSlot(ctx context.Context, runID string) error {
	return s.withWriteTx(ctx, func(q queryer) error {
		_, err := q.ExecContext(ctx, `DELETE FROM active_slots WHERE run_id = ?`, runID)
		return err
	})
}
