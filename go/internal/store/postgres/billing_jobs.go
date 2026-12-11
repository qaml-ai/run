package postgres

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/model"
)

func (s *Store) AddCredits(ctx context.Context, tenantID string, amountUSD float64, refID, kind, note string, now int64) (float64, bool, error) {
	var balance float64
	var applied bool
	if kind == "" {
		if amountUSD >= 0 {
			kind = "topup"
		} else {
			kind = "refund"
		}
	}
	err := s.withTx(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `
			INSERT INTO credit_ledger (id, tenant_id, ref_id, amount_usd, kind, note, created_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7)
			ON CONFLICT (tenant_id, ref_id) DO NOTHING`,
			crypto.RandomID("led", 8), tenantID, refID, model.RoundUSD(amountUSD), kind, note, now)
		if err != nil {
			return err
		}
		if tag.RowsAffected() > 0 {
			applied = true
			if _, err := tx.Exec(ctx, `UPDATE tenants SET balance_usd = balance_usd + $1 WHERE id = $2`, model.RoundUSD(amountUSD), tenantID); err != nil {
				return err
			}
		}
		return tx.QueryRow(ctx, `SELECT balance_usd FROM tenants WHERE id = $1`, tenantID).Scan(&balance)
	})
	return model.RoundUSD(balance), applied, err
}

func (s *Store) GetMonthSpendUSD(ctx context.Context, tenantID string, now int64) (float64, error) {
	firstDay := time.UnixMilli(now).UTC().Format("2006-01") + "-01"
	var total float64
	err := s.pool.QueryRow(ctx, `SELECT COALESCE(SUM(cost_usd), 0) FROM usage_daily WHERE tenant_id = $1 AND day >= $2`, tenantID, firstDay).Scan(&total)
	return model.RoundUSD(total), err
}

func (s *Store) ListLedger(ctx context.Context, tenantID string, limit int) ([]model.LedgerEntry, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := s.pool.Query(ctx, `
		SELECT l.id, l.ref_id, l.amount_usd, l.kind, l.note, l.cost_source, l.created_at, l.agent_id, a.agent_key
		FROM credit_ledger l
		LEFT JOIN agents a ON a.id = l.agent_id
		WHERE l.tenant_id = $1
		ORDER BY l.created_at DESC, l.id DESC LIMIT $2`, tenantID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.LedgerEntry{}
	for rows.Next() {
		var e model.LedgerEntry
		var agentID, agentKey sql.NullString
		if err := rows.Scan(&e.ID, &e.RefID, &e.AmountUSD, &e.Kind, &e.Note, &e.CostSource, &e.CreatedAt, &agentID, &agentKey); err != nil {
			return nil, err
		}
		if agentID.Valid {
			v := agentID.String
			e.AgentID = &v
		}
		if agentKey.Valid {
			v := agentKey.String
			e.AgentKey = &v
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *Store) SettleUsage(ctx context.Context, item model.SettlementOutboxItem, now int64) (bool, error) {
	var applied bool
	cost := model.RoundUSD(item.CostUSD)
	day := time.UnixMilli(now).UTC().Format("2006-01-02")

	err := s.withTx(ctx, func(tx pgx.Tx) error {
		var agentPtr *string
		if item.AgentID != "" {
			agentPtr = &item.AgentID
		}
		tag, err := tx.Exec(ctx, `
			INSERT INTO credit_ledger (id, tenant_id, ref_id, amount_usd, kind, note, cost_source, agent_id, created_at)
			VALUES ($1, $2, $3, $4, 'usage', $5, $6, $7, $8)
			ON CONFLICT (tenant_id, ref_id) DO NOTHING`,
			crypto.RandomID("led", 8), item.TenantID, item.RefID, -cost, item.Note, item.CostSource, agentPtr, now)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return nil
		}
		applied = true

		var bal, starter float64
		var starterModel, billingMode string
		if err := tx.QueryRow(ctx, `SELECT balance_usd, starter_credit_usd, starter_model, billing_mode FROM tenants WHERE id = $1 FOR UPDATE`, item.TenantID).
			Scan(&bal, &starter, &starterModel, &billingMode); err != nil {
			return err
		}
		remainingCost := cost
		if item.BYOK && starter > 0 {
			used := min(starter, remainingCost)
			starter = model.RoundUSD(starter - used)
			remainingCost = model.RoundUSD(remainingCost - used)
		} else if !item.BYOK && item.Model == starterModel && starter > 0 {
			used := min(starter, remainingCost)
			starter = model.RoundUSD(starter - used)
			if bal <= 0 {
				remainingCost = 0
			} else {
				remainingCost = model.RoundUSD(remainingCost - used)
			}
		}
		if item.BYOK && bal > 0 {
			bal = model.RoundUSD(max(0, bal-remainingCost))
		} else {
			bal = model.RoundUSD(bal - remainingCost)
		}
		if _, err := tx.Exec(ctx, `UPDATE tenants SET balance_usd = $1, starter_credit_usd = $2 WHERE id = $3`, bal, starter, item.TenantID); err != nil {
			return err
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO usage_daily (tenant_id, day, model, runs_count, input_tokens, output_tokens, cache_read_tokens, vm_ms, agent_ms, cost_usd)
			VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9)
			ON CONFLICT (tenant_id, day, model) DO UPDATE SET
				runs_count = usage_daily.runs_count + 1,
				input_tokens = usage_daily.input_tokens + EXCLUDED.input_tokens,
				output_tokens = usage_daily.output_tokens + EXCLUDED.output_tokens,
				cache_read_tokens = usage_daily.cache_read_tokens + EXCLUDED.cache_read_tokens,
				vm_ms = usage_daily.vm_ms + EXCLUDED.vm_ms,
				agent_ms = usage_daily.agent_ms + EXCLUDED.agent_ms,
				cost_usd = usage_daily.cost_usd + EXCLUDED.cost_usd`,
			item.TenantID, day, item.Model, item.InputTokens, item.OutputTokens, item.CacheRead, item.VmMs, item.AgentMs, cost); err != nil {
			return err
		}
		if item.AgentID != "" {
			if _, err := tx.Exec(ctx, `
				INSERT INTO usage_agent_daily (tenant_id, day, agent_id, model, runs_count, input_tokens, output_tokens, cache_read_tokens, vm_ms, agent_ms, cost_usd)
				VALUES ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9, $10)
				ON CONFLICT (tenant_id, day, agent_id, model) DO UPDATE SET
					runs_count = usage_agent_daily.runs_count + 1,
					input_tokens = usage_agent_daily.input_tokens + EXCLUDED.input_tokens,
					output_tokens = usage_agent_daily.output_tokens + EXCLUDED.output_tokens,
					cache_read_tokens = usage_agent_daily.cache_read_tokens + EXCLUDED.cache_read_tokens,
					vm_ms = usage_agent_daily.vm_ms + EXCLUDED.vm_ms,
					agent_ms = usage_agent_daily.agent_ms + EXCLUDED.agent_ms,
					cost_usd = usage_agent_daily.cost_usd + EXCLUDED.cost_usd`,
				item.TenantID, day, item.AgentID, item.Model, item.InputTokens, item.OutputTokens, item.CacheRead, item.VmMs, item.AgentMs, cost); err != nil {
				return err
			}
		}
		return nil
	})
	return applied, err
}

func (s *Store) ClaimDueSettlements(ctx context.Context, limit int, claimDuration time.Duration, now int64) ([]model.SettlementOutboxItem, error) {
	if limit <= 0 {
		limit = 20
	}
	var items []model.SettlementOutboxItem
	claimUntil := now + claimDuration.Milliseconds()
	err := s.withTx(ctx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			UPDATE settlement_outbox
			SET next_attempt_at = $1
			WHERE ref_id IN (
				SELECT ref_id FROM settlement_outbox
				WHERE settled_at IS NULL AND next_attempt_at <= $2
				ORDER BY next_attempt_at ASC
				FOR UPDATE SKIP LOCKED
				LIMIT $3
			)
			RETURNING ref_id, payload_json, attempts`, claimUntil, now, limit)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var refID string
			var raw []byte
			var attempts int
			if err := rows.Scan(&refID, &raw, &attempts); err != nil {
				return err
			}
			var it model.SettlementOutboxItem
			_ = json.Unmarshal(raw, &it)
			it.RefID = refID
			it.Attempts = attempts
			items = append(items, it)
		}
		return rows.Err()
	})
	return items, err
}

func (s *Store) MarkSettlementDone(ctx context.Context, refID string, now int64) error {
	_, err := s.pool.Exec(ctx, `UPDATE settlement_outbox SET settled_at = $1 WHERE ref_id = $2`, now, refID)
	return err
}

func (s *Store) ScheduleSettlementRetry(ctx context.Context, refID string, attempts int, nextAttemptAt int64) error {
	_, err := s.pool.Exec(ctx, `UPDATE settlement_outbox SET attempts = $1, next_attempt_at = $2 WHERE ref_id = $3`, attempts, nextAttemptAt, refID)
	return err
}

func (s *Store) ListPendingSettlementsForAgent(ctx context.Context, agentID string) ([]model.SettlementOutboxItem, error) {
	rows, err := s.pool.Query(ctx, `SELECT payload_json, attempts FROM settlement_outbox WHERE agent_id = $1 AND settled_at IS NULL`, agentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []model.SettlementOutboxItem
	for rows.Next() {
		var raw []byte
		var attempts int
		if err := rows.Scan(&raw, &attempts); err != nil {
			return nil, err
		}
		var it model.SettlementOutboxItem
		_ = json.Unmarshal(raw, &it)
		it.Attempts = attempts
		out = append(out, it)
	}
	return out, rows.Err()
}

func (s *Store) EnqueueJob(ctx context.Context, job model.DurableJob) error {
	if job.MaxAttempts <= 0 {
		job.MaxAttempts = 10
	}
	if job.State == "" {
		job.State = "pending"
	}
	if len(job.PayloadJSON) == 0 {
		job.PayloadJSON = json.RawMessage("{}")
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO durable_jobs (id, kind, job_key, payload_json, state, run_at, attempts, max_attempts, created_at, updated_at)
		VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10)
		ON CONFLICT (job_key) DO NOTHING`,
		job.ID, job.Kind, job.JobKey, string(job.PayloadJSON), job.State, job.RunAt, job.Attempts, job.MaxAttempts, job.CreatedAt, job.UpdatedAt)
	return err
}

func (s *Store) ClaimJobs(ctx context.Context, ownerID string, limit int, lockDuration time.Duration, now int64) ([]model.DurableJob, error) {
	if limit <= 0 {
		limit = 20
	}
	var out []model.DurableJob
	lockUntil := now + lockDuration.Milliseconds()
	err := s.withTx(ctx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			UPDATE durable_jobs
			SET state = 'running', locked_by = $1, locked_until = $2, updated_at = $3
			WHERE id IN (
				SELECT id FROM durable_jobs
				WHERE (state = 'pending' AND run_at <= $4) OR (state = 'running' AND locked_until <= $5)
				ORDER BY run_at ASC
				FOR UPDATE SKIP LOCKED
				LIMIT $6
			)
			RETURNING id, kind, job_key, payload_json, state, run_at, attempts, max_attempts, last_error, created_at, updated_at`,
			ownerID, lockUntil, now, now, now, limit)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var j model.DurableJob
			var pRaw []byte
			if err := rows.Scan(&j.ID, &j.Kind, &j.JobKey, &pRaw, &j.State, &j.RunAt, &j.Attempts, &j.MaxAttempts, &j.LastError, &j.CreatedAt, &j.UpdatedAt); err != nil {
				return err
			}
			j.PayloadJSON = json.RawMessage(pRaw)
			j.LockedBy = ownerID
			j.LockedUntil = lockUntil
			out = append(out, j)
		}
		return rows.Err()
	})
	return out, err
}

func (s *Store) CompleteJob(ctx context.Context, jobID string, now int64) error {
	_, err := s.pool.Exec(ctx, `UPDATE durable_jobs SET state = 'done', locked_by = '', locked_until = 0, updated_at = $1 WHERE id = $2`, now, jobID)
	return err
}

func (s *Store) FailJob(ctx context.Context, jobID string, errMsg string, nextRunAt int64, dead bool, now int64) error {
	state := "pending"
	if dead {
		state = "dead"
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE durable_jobs
		SET state = $1, attempts = attempts + 1, last_error = $2, run_at = $3, locked_by = '', locked_until = 0, updated_at = $4
		WHERE id = $5`, state, errMsg, nextRunAt, now, jobID)
	return err
}
