package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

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
	err := s.withWriteTx(ctx, func(q queryer) error {
		res, err := q.ExecContext(ctx, `
			INSERT OR IGNORE INTO credit_ledger (id, tenant_id, ref_id, amount_usd, kind, note, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)`,
			crypto.RandomID("led", 8), tenantID, refID, model.RoundUSD(amountUSD), kind, note, now)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n > 0 {
			applied = true
			if _, err := q.ExecContext(ctx, `UPDATE tenants SET balance_usd = balance_usd + ? WHERE id = ?`, model.RoundUSD(amountUSD), tenantID); err != nil {
				return err
			}
		}
		return q.QueryRowContext(ctx, `SELECT balance_usd FROM tenants WHERE id = ?`, tenantID).Scan(&balance)
	})
	return model.RoundUSD(balance), applied, err
}

func (s *Store) GetMonthSpendUSD(ctx context.Context, tenantID string, now int64) (float64, error) {
	firstDay := time.UnixMilli(now).UTC().Format("2006-01") + "-01"
	var total float64
	err := s.db.QueryRowContext(ctx, `SELECT COALESCE(SUM(cost_usd), 0) FROM usage_daily WHERE tenant_id = ? AND day >= ?`, tenantID, firstDay).Scan(&total)
	return model.RoundUSD(total), err
}

func (s *Store) ListLedger(ctx context.Context, tenantID string, limit int) ([]model.LedgerEntry, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT l.id, l.ref_id, l.amount_usd, l.kind, l.note, l.cost_source, l.created_at, l.agent_id, a.agent_key
		FROM credit_ledger l
		LEFT JOIN agents a ON a.id = l.agent_id
		WHERE l.tenant_id = ?
		ORDER BY l.created_at DESC, l.rowid DESC LIMIT ?`, tenantID, limit)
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

	err := s.withWriteTx(ctx, func(q queryer) error {
		var agentPtr *string
		if item.AgentID != "" {
			agentPtr = &item.AgentID
		}
		res, err := q.ExecContext(ctx, `
			INSERT OR IGNORE INTO credit_ledger (id, tenant_id, ref_id, amount_usd, kind, note, cost_source, agent_id, created_at)
			VALUES (?, ?, ?, ?, 'usage', ?, ?, ?, ?)`,
			crypto.RandomID("led", 8), item.TenantID, item.RefID, -cost, item.Note, item.CostSource, agentPtr, now)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return nil
		}
		applied = true

		// Deduct balance (drawing starter credit if eligible, matching tenant/ledger.ts)
		var bal, starter float64
		var starterModel, billingMode string
		if err := q.QueryRowContext(ctx, `SELECT balance_usd, starter_credit_usd, starter_model, billing_mode FROM tenants WHERE id = ?`, item.TenantID).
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
				// Starter-only accounts forgive spillover on the turn that exhausts starter credit.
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
		if _, err := q.ExecContext(ctx, `UPDATE tenants SET balance_usd = ?, starter_credit_usd = ? WHERE id = ?`, bal, starter, item.TenantID); err != nil {
			return err
		}

		if _, err := q.ExecContext(ctx, `
			INSERT INTO usage_daily (tenant_id, day, model, runs_count, input_tokens, output_tokens, cache_read_tokens, vm_ms, agent_ms, cost_usd)
			VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(tenant_id, day, model) DO UPDATE SET
				runs_count = usage_daily.runs_count + 1,
				input_tokens = usage_daily.input_tokens + excluded.input_tokens,
				output_tokens = usage_daily.output_tokens + excluded.output_tokens,
				cache_read_tokens = usage_daily.cache_read_tokens + excluded.cache_read_tokens,
				vm_ms = usage_daily.vm_ms + excluded.vm_ms,
				agent_ms = usage_daily.agent_ms + excluded.agent_ms,
				cost_usd = usage_daily.cost_usd + excluded.cost_usd`,
			item.TenantID, day, item.Model, item.InputTokens, item.OutputTokens, item.CacheRead, item.VmMs, item.AgentMs, cost); err != nil {
			return err
		}
		if item.AgentID != "" {
			if _, err := q.ExecContext(ctx, `
				INSERT INTO usage_agent_daily (tenant_id, day, agent_id, model, runs_count, input_tokens, output_tokens, cache_read_tokens, vm_ms, agent_ms, cost_usd)
				VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(tenant_id, day, agent_id, model) DO UPDATE SET
					runs_count = usage_agent_daily.runs_count + 1,
					input_tokens = usage_agent_daily.input_tokens + excluded.input_tokens,
					output_tokens = usage_agent_daily.output_tokens + excluded.output_tokens,
					cache_read_tokens = usage_agent_daily.cache_read_tokens + excluded.cache_read_tokens,
					vm_ms = usage_agent_daily.vm_ms + excluded.vm_ms,
					agent_ms = usage_agent_daily.agent_ms + excluded.agent_ms,
					cost_usd = usage_agent_daily.cost_usd + excluded.cost_usd`,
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
	err := s.withWriteTx(ctx, func(q queryer) error {
		rows, err := q.QueryContext(ctx, `
			SELECT ref_id, payload_json, attempts FROM settlement_outbox
			WHERE settled_at IS NULL AND next_attempt_at <= ?
			ORDER BY next_attempt_at ASC LIMIT ?`, now, limit)
		if err != nil {
			return err
		}
		for rows.Next() {
			var refID, raw string
			var attempts int
			if err := rows.Scan(&refID, &raw, &attempts); err != nil {
				_ = rows.Close()
				return err
			}
			var it model.SettlementOutboxItem
			_ = json.Unmarshal([]byte(raw), &it)
			it.RefID = refID
			it.Attempts = attempts
			items = append(items, it)
		}
		_ = rows.Close()
		for _, it := range items {
			if _, err := q.ExecContext(ctx, `UPDATE settlement_outbox SET next_attempt_at = ? WHERE ref_id = ?`, claimUntil, it.RefID); err != nil {
				return err
			}
		}
		return nil
	})
	return items, err
}

func (s *Store) MarkSettlementDone(ctx context.Context, refID string, now int64) error {
	return s.withWriteTx(ctx, func(q queryer) error {
		_, err := q.ExecContext(ctx, `UPDATE settlement_outbox SET settled_at = ? WHERE ref_id = ?`, now, refID)
		return err
	})
}

func (s *Store) ScheduleSettlementRetry(ctx context.Context, refID string, attempts int, nextAttemptAt int64) error {
	return s.withWriteTx(ctx, func(q queryer) error {
		_, err := q.ExecContext(ctx, `UPDATE settlement_outbox SET attempts = ?, next_attempt_at = ? WHERE ref_id = ?`, attempts, nextAttemptAt, refID)
		return err
	})
}

func (s *Store) ListPendingSettlementsForAgent(ctx context.Context, agentID string) ([]model.SettlementOutboxItem, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT payload_json, attempts FROM settlement_outbox WHERE agent_id = ? AND settled_at IS NULL`, agentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []model.SettlementOutboxItem
	for rows.Next() {
		var raw string
		var attempts int
		if err := rows.Scan(&raw, &attempts); err != nil {
			return nil, err
		}
		var it model.SettlementOutboxItem
		_ = json.Unmarshal([]byte(raw), &it)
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
	return s.withWriteTx(ctx, func(q queryer) error {
		_, err := q.ExecContext(ctx, `
			INSERT OR IGNORE INTO durable_jobs (id, kind, job_key, payload_json, state, run_at, attempts, max_attempts, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			job.ID, job.Kind, job.JobKey, string(job.PayloadJSON), job.State, job.RunAt, job.Attempts, job.MaxAttempts, job.CreatedAt, job.UpdatedAt)
		return err
	})
}

func (s *Store) ClaimJobs(ctx context.Context, ownerID string, limit int, lockDuration time.Duration, now int64) ([]model.DurableJob, error) {
	if limit <= 0 {
		limit = 20
	}
	var out []model.DurableJob
	lockUntil := now + lockDuration.Milliseconds()
	err := s.withWriteTx(ctx, func(q queryer) error {
		rows, err := q.QueryContext(ctx, `
			SELECT id, kind, job_key, payload_json, state, run_at, attempts, max_attempts, last_error, created_at, updated_at
			FROM durable_jobs
			WHERE (state = 'pending' AND run_at <= ?) OR (state = 'running' AND locked_until <= ?)
			ORDER BY run_at ASC LIMIT ?`, now, now, limit)
		if err != nil {
			return err
		}
		for rows.Next() {
			var j model.DurableJob
			var pRaw string
			if err := rows.Scan(&j.ID, &j.Kind, &j.JobKey, &pRaw, &j.State, &j.RunAt, &j.Attempts, &j.MaxAttempts, &j.LastError, &j.CreatedAt, &j.UpdatedAt); err != nil {
				_ = rows.Close()
				return err
			}
			j.PayloadJSON = json.RawMessage(pRaw)
			j.State = "running"
			j.LockedBy = ownerID
			j.LockedUntil = lockUntil
			out = append(out, j)
		}
		_ = rows.Close()
		for _, j := range out {
			if _, err := q.ExecContext(ctx, `
				UPDATE durable_jobs SET state = 'running', locked_by = ?, locked_until = ?, updated_at = ?
				WHERE id = ?`, ownerID, lockUntil, now, j.ID); err != nil {
				return err
			}
		}
		return nil
	})
	return out, err
}

func (s *Store) CompleteJob(ctx context.Context, jobID string, now int64) error {
	return s.withWriteTx(ctx, func(q queryer) error {
		_, err := q.ExecContext(ctx, `UPDATE durable_jobs SET state = 'done', locked_by = '', locked_until = 0, updated_at = ? WHERE id = ?`, now, jobID)
		return err
	})
}

func (s *Store) FailJob(ctx context.Context, jobID string, errMsg string, nextRunAt int64, dead bool, now int64) error {
	state := "pending"
	if dead {
		state = "dead"
	}
	return s.withWriteTx(ctx, func(q queryer) error {
		_, err := q.ExecContext(ctx, `
			UPDATE durable_jobs
			SET state = ?, attempts = attempts + 1, last_error = ?, run_at = ?, locked_by = '', locked_until = 0, updated_at = ?
			WHERE id = ?`, state, errMsg, nextRunAt, now, jobID)
		return err
	})
}
