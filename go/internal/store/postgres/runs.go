package postgres

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

const runSelectCols = `
	id, agent_id, tenant_id, actor, idempotency_key,
	status, while_running, prompt, output_schema_json, batched_into,
	text, output_json, tool_calls_json, files_changed_json, usage_json, error_json,
	max_steps, spend_limit_usd, key_scope, billing_model, agent_seg_started_at,
	supersedes_inputs, admission_state, queued_at, settlement_enqueued_at, started_at, ended_at`

func (s *Store) scanRun(ctx context.Context, row pgx.Row) (*model.RunRecord, error) {
	var r model.RunRecord
	var idempKey, batchedInto, keyScope, billModel sql.NullString
	var outSchema, outJSON, tcRaw, fcRaw, usageRaw, errJSON []byte
	var endedAt, queuedAt, segStartedAt, settlEnq sql.NullInt64
	var spendLimit sql.NullFloat64

	if err := row.Scan(
		&r.ID, &r.AgentID, &r.TenantID, &r.Actor, &idempKey,
		&r.Status, &r.WhileRunning, &r.Prompt, &outSchema, &batchedInto,
		&r.Text, &outJSON, &tcRaw, &fcRaw, &usageRaw, &errJSON,
		&r.MaxSteps, &spendLimit, &keyScope, &billModel, &segStartedAt,
		&r.SupersedesInputs, &r.AdmissionState, &queuedAt, &settlEnq, &r.StartedAt, &endedAt,
	); err != nil {
		return nil, err
	}
	if idempKey.Valid {
		v := idempKey.String
		r.IdempotencyKey = &v
	}
	if len(outSchema) > 0 {
		r.OutputSchema = json.RawMessage(outSchema)
	}
	if batchedInto.Valid {
		v := batchedInto.String
		r.BatchedInto = &v
	}
	if len(outJSON) > 0 && string(outJSON) != "null" {
		var parsed any
		if json.Unmarshal(outJSON, &parsed) == nil {
			r.Output = parsed
		}
	}
	_ = json.Unmarshal(tcRaw, &r.ToolCalls)
	_ = json.Unmarshal(fcRaw, &r.FilesChanged)
	_ = json.Unmarshal(usageRaw, &r.Usage)
	if len(errJSON) > 0 && string(errJSON) != "null" {
		var es model.RunErrorShape
		if json.Unmarshal(errJSON, &es) == nil {
			r.Error = &es
		}
	}
	if spendLimit.Valid {
		v := spendLimit.Float64
		r.SpendLimitUSD = &v
	}
	if keyScope.Valid {
		v := keyScope.String
		r.KeyScope = &v
	}
	if billModel.Valid {
		v := billModel.String
		r.BillingModel = &v
	}
	if segStartedAt.Valid {
		v := segStartedAt.Int64
		r.AgentSegStartedAt = &v
	}
	if queuedAt.Valid {
		v := queuedAt.Int64
		r.QueuedAt = &v
	}
	if settlEnq.Valid {
		v := settlEnq.Int64
		r.SettlementEnqueuedAt = &v
	}
	if endedAt.Valid {
		v := endedAt.Int64
		r.EndedAt = &v
	}
	r.NormalizeSlices()

	inRows, err := s.pool.Query(ctx, `
		SELECT id, run_id, tool_call_id, kind, prompt_json, status, expires_at
		FROM agent_inputs WHERE run_id = $1 ORDER BY created_at ASC`, r.ID)
	if err == nil {
		defer inRows.Close()
		for inRows.Next() {
			var iv model.PendingInputView
			var pRaw []byte
			if err := inRows.Scan(&iv.ID, &iv.RunID, &iv.ToolCallID, &iv.Kind, &pRaw, &iv.Status, &iv.ExpiresAt); err == nil {
				_ = json.Unmarshal(pRaw, &iv.Prompt)
				r.Inputs = append(r.Inputs, iv)
			}
		}
	}
	return &r, nil
}

func (s *Store) CreateRun(ctx context.Context, run model.RunRecord) (*model.RunRecord, error) {
	run.NormalizeSlices()
	if run.WhileRunning == "" {
		run.WhileRunning = "queue"
	}
	if run.AdmissionState == "" {
		run.AdmissionState = "admitted"
	}
	usageRaw, _ := json.Marshal(run.Usage)
	tcRaw, _ := json.Marshal(run.ToolCalls)
	fcRaw, _ := json.Marshal(run.FilesChanged)
	var outSchema *string
	if len(run.OutputSchema) > 0 {
		v := string(run.OutputSchema)
		outSchema = &v
	}

	err := s.withTx(ctx, func(tx pgx.Tx) error {
		if run.IdempotencyKey != nil && *run.IdempotencyKey != "" {
			var existingID string
			err := tx.QueryRow(ctx, `SELECT id FROM runs WHERE agent_id = $1 AND idempotency_key = $2 LIMIT 1`, run.AgentID, *run.IdempotencyKey).Scan(&existingID)
			if err == nil {
				run.ID = existingID
				return nil
			}
		}
		if run.SupersedesInputs {
			if _, err := tx.Exec(ctx, `UPDATE agent_inputs SET status = 'superseded' WHERE agent_id = $1 AND status = 'pending'`, run.AgentID); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `
				UPDATE runs SET status = 'cancelled', ended_at = $1,
					error_json = '{"code":"superseded","message":"Superseded by new message"}'::jsonb
				WHERE agent_id = $2 AND status = 'input_required'`, run.StartedAt, run.AgentID); err != nil {
				return err
			}
		}
		_, err := tx.Exec(ctx, `
			INSERT INTO runs (
				id, agent_id, tenant_id, actor, idempotency_key,
				status, while_running, prompt, output_schema_json, batched_into,
				text, output_json, tool_calls_json, files_changed_json, usage_json, error_json,
				max_steps, spend_limit_usd, key_scope, billing_model,
				supersedes_inputs, admission_state, queued_at, started_at
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, NULL, $12::jsonb, $13::jsonb, $14::jsonb, NULL, $15, $16, $17, $18, $19, $20, $21, $22)`,
			run.ID, run.AgentID, run.TenantID, run.Actor, run.IdempotencyKey,
			string(run.Status), run.WhileRunning, run.Prompt, outSchema, run.BatchedInto,
			run.Text, string(tcRaw), string(fcRaw), string(usageRaw),
			run.MaxSteps, run.SpendLimitUSD, run.KeyScope, run.BillingModel,
			run.SupersedesInputs, run.AdmissionState, run.QueuedAt, run.StartedAt,
		)
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.GetRun(ctx, run.AgentID, run.ID)
}

func (s *Store) GetRun(ctx context.Context, agentID, runID string) (*model.RunRecord, error) {
	row := s.pool.QueryRow(ctx, `SELECT `+runSelectCols+` FROM runs WHERE agent_id = $1 AND id = $2 LIMIT 1`, agentID, runID)
	r, err := s.scanRun(ctx, row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	return r, err
}

func (s *Store) GetRunByIdempotencyKey(ctx context.Context, agentID, key string) (*model.RunRecord, error) {
	row := s.pool.QueryRow(ctx, `SELECT `+runSelectCols+` FROM runs WHERE agent_id = $1 AND idempotency_key = $2 LIMIT 1`, agentID, key)
	r, err := s.scanRun(ctx, row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	return r, err
}

func (s *Store) ListRuns(ctx context.Context, agentID string, limit int) (*string, []model.RunRecord, error) {
	if limit <= 0 || limit > 100 {
		limit = 64
	}
	var active string
	var activePtr *string
	if err := s.pool.QueryRow(ctx, `SELECT id FROM runs WHERE agent_id = $1 AND status = 'running' AND batched_into IS NULL ORDER BY started_at DESC LIMIT 1`, agentID).Scan(&active); err == nil {
		activePtr = &active
	}

	rows, err := s.pool.Query(ctx, `SELECT id FROM runs WHERE agent_id = $1 ORDER BY started_at DESC LIMIT $2`, agentID, limit)
	if err != nil {
		return nil, nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, nil, err
		}
		ids = append(ids, id)
	}
	rows.Close()

	out := make([]model.RunRecord, 0, len(ids))
	for _, id := range ids {
		if r, err := s.GetRun(ctx, agentID, id); err == nil {
			out = append(out, *r)
		}
	}
	return activePtr, out, nil
}

func (s *Store) QueueSteer(ctx context.Context, steer model.AgentSteer, followerRun model.RunRecord) (*model.RunRecord, error) {
	followerRun.NormalizeSlices()
	usageRaw, _ := json.Marshal(followerRun.Usage)
	tcRaw, _ := json.Marshal(followerRun.ToolCalls)
	fcRaw, _ := json.Marshal(followerRun.FilesChanged)

	err := s.withTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `
			INSERT INTO runs (
				id, agent_id, tenant_id, actor, idempotency_key,
				status, while_running, prompt, batched_into,
				text, tool_calls_json, files_changed_json, usage_json,
				max_steps, supersedes_inputs, admission_state, started_at
			) VALUES ($1, $2, $3, $4, $5, 'running', 'steer', $6, $7, '', $8::jsonb, $9::jsonb, $10::jsonb, 0, FALSE, 'admitted', $11)`,
			followerRun.ID, followerRun.AgentID, followerRun.TenantID, followerRun.Actor, followerRun.IdempotencyKey,
			followerRun.Prompt, followerRun.BatchedInto, string(tcRaw), string(fcRaw), string(usageRaw), followerRun.StartedAt); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `
			INSERT INTO agent_steers (agent_id, run_id, steer_run_id, prompt, actor, created_at)
			VALUES ($1, $2, $3, $4, $5, $6)`,
			steer.AgentID, steer.RunID, steer.SteerRunID, steer.Prompt, steer.Actor, steer.CreatedAt)
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.GetRun(ctx, followerRun.AgentID, followerRun.ID)
}

func (s *Store) CancelRun(ctx context.Context, agentID, runID string, now int64) (*model.RunRecord, error) {
	err := s.withTx(ctx, func(tx pgx.Tx) error {
		var status string
		err := tx.QueryRow(ctx, `SELECT status FROM runs WHERE agent_id = $1 AND id = $2 FOR UPDATE`, agentID, runID).Scan(&status)
		if errors.Is(err, pgx.ErrNoRows) {
			return store.ErrNotFound
		}
		if err != nil {
			return err
		}
		if model.RunStatus(status).IsTerminal() {
			return apierr.New("run_changed", fmt.Sprintf("Run %s is already %s", runID, status))
		}
		errJSON := `{"code":"cancelled","message":"Run was cancelled"}`
		if _, err := tx.Exec(ctx, `
			UPDATE runs SET status = 'cancelled', ended_at = $1, error_json = $2::jsonb
			WHERE id = $3 AND status IN ('queued','running','input_required')`,
			now, errJSON, runID); err != nil {
			return err
		}
		_, _ = tx.Exec(ctx, `UPDATE runs SET status = 'cancelled', ended_at = $1, error_json = $2::jsonb WHERE batched_into = $3 AND status IN ('queued','running','input_required')`,
			now, errJSON, runID)
		_, _ = tx.Exec(ctx, `UPDATE agent_inputs SET status = 'cancelled' WHERE run_id = $1 AND status = 'pending'`, runID)
		_, _ = tx.Exec(ctx, `DELETE FROM active_slots WHERE run_id = $1`, runID)
		_, err = appendEventTx(ctx, tx, agentID, &runID, "run_cancelled", map[string]any{
			"runId": runID,
			"error": map[string]any{"code": "cancelled", "message": "Run was cancelled"},
		}, now)
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.GetRun(ctx, agentID, runID)
}

func (s *Store) AbortRuns(ctx context.Context, agentID string, keepQueued, supersedeInputs bool, now int64) ([]string, error) {
	var cancelled []string
	err := s.withTx(ctx, func(tx pgx.Tx) error {
		statuses := "'running'"
		if !keepQueued {
			statuses += ", 'queued'"
		}
		if supersedeInputs {
			statuses += ", 'input_required'"
		}
		rows, err := tx.Query(ctx, fmt.Sprintf(`SELECT id FROM runs WHERE agent_id = $1 AND status IN (%s) FOR UPDATE`, statuses), agentID)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			cancelled = append(cancelled, id)
		}
		rows.Close()
		if len(cancelled) == 0 {
			return nil
		}
		errJSON := `{"code":"aborted","message":"Run was aborted"}`
		if _, err := tx.Exec(ctx, fmt.Sprintf(`UPDATE runs SET status = 'cancelled', ended_at = $1, error_json = $2::jsonb WHERE agent_id = $3 AND status IN (%s)`, statuses), now, errJSON, agentID); err != nil {
			return err
		}
		if supersedeInputs {
			_, _ = tx.Exec(ctx, `UPDATE agent_inputs SET status = 'cancelled' WHERE agent_id = $1 AND status = 'pending'`, agentID)
		}
		_, _ = tx.Exec(ctx, `DELETE FROM active_slots WHERE agent_id = $1`, agentID)
		for _, rid := range cancelled {
			ridCopy := rid
			if _, err := appendEventTx(ctx, tx, agentID, &ridCopy, "run_cancelled", map[string]any{
				"runId": ridCopy,
				"error": map[string]any{"code": "aborted", "message": "Run was aborted"},
			}, now); err != nil {
				return err
			}
		}
		return nil
	})
	return cancelled, err
}

func (s *Store) ListPendingInputRuns(ctx context.Context, agentID string) ([]model.RunRecord, error) {
	rows, err := s.pool.Query(ctx, `SELECT id FROM runs WHERE agent_id = $1 AND status = 'input_required' ORDER BY started_at ASC`, agentID)
	if err != nil {
		return nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	rows.Close()
	out := make([]model.RunRecord, 0, len(ids))
	for _, id := range ids {
		if r, err := s.GetRun(ctx, agentID, id); err == nil {
			out = append(out, *r)
		}
	}
	return out, nil
}

func (s *Store) RespondToInput(ctx context.Context, agentID, inputID string, p store.RespondInputParams) (*model.RunRecord, error) {
	var targetRunID string
	err := s.withTx(ctx, func(tx pgx.Tx) error {
		var runID, kind, status, toolCallID string
		var expiresAt int64
		err := tx.QueryRow(ctx, `
			SELECT run_id, kind, status, tool_call_id, expires_at
			FROM agent_inputs WHERE agent_id = $1 AND id = $2 FOR UPDATE`, agentID, inputID).
			Scan(&runID, &kind, &status, &toolCallID, &expiresAt)
		if errors.Is(err, pgx.ErrNoRows) {
			return apierr.New("input_not_found", fmt.Sprintf("Input '%s' not found", inputID))
		}
		if err != nil {
			return err
		}
		if status != "pending" {
			return apierr.New("input_already_resolved", fmt.Sprintf("Input '%s' is already %s", inputID, status))
		}
		if expiresAt > 0 && p.Now > expiresAt {
			_, _ = tx.Exec(ctx, `UPDATE agent_inputs SET status = 'expired' WHERE id = $1`, inputID)
			return apierr.New("input_expired", "Input has expired")
		}
		targetRunID = runID

		newStatus := "answered"
		if p.Approved != nil && !*p.Approved {
			newStatus = "denied"
		}
		ansPayload := map[string]any{
			"approved": p.Approved,
			"answer":   p.Answer,
			"message":  p.Message,
			"actor":    p.Actor,
			"at":       p.Now,
		}
		ansBytes, _ := json.Marshal(ansPayload)
		if _, err := tx.Exec(ctx, `UPDATE agent_inputs SET status = $1, answer_json = $2::jsonb WHERE id = $3`, newStatus, string(ansBytes), inputID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE runs SET status = 'queued', admission_state = 'admitted' WHERE id = $1 AND status = 'input_required'`, runID); err != nil {
			return err
		}
		_, err = appendEventTx(ctx, tx, agentID, &runID, "input_resolved", map[string]any{
			"id":     inputID,
			"runId":  runID,
			"status": newStatus,
		}, p.Now)
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.GetRun(ctx, agentID, targetRunID)
}

func (s *Store) ListRunSteps(ctx context.Context, runID string) ([]model.RunStep, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, run_id, agent_id, step_index, kind, tool_call_id, tool_name, args_json, status, replay_policy, attempts, result_json, error_text, created_at, updated_at
		FROM run_steps WHERE run_id = $1 ORDER BY step_index ASC, created_at ASC, id ASC`, runID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.RunStep{}
	for rows.Next() {
		var st model.RunStep
		var argsRaw, resRaw []byte
		if err := rows.Scan(&st.ID, &st.RunID, &st.AgentID, &st.StepIndex, &st.Kind, &st.ToolCallID, &st.ToolName, &argsRaw, &st.Status, &st.ReplayPolicy, &st.Attempts, &resRaw, &st.ErrorText, &st.CreatedAt, &st.UpdatedAt); err != nil {
			return nil, err
		}
		st.ArgsJSON = json.RawMessage(argsRaw)
		if len(resRaw) > 0 {
			st.ResultJSON = json.RawMessage(resRaw)
		}
		out = append(out, st)
	}
	return out, rows.Err()
}

func (s *Store) ListAgentEntries(ctx context.Context, agentID string) ([]model.AgentEntry, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, agent_id, seq, run_id, kind, role, head_seq, content_json, tokens_est, created_at
		FROM agent_entries WHERE agent_id = $1 ORDER BY seq ASC`, agentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.AgentEntry{}
	for rows.Next() {
		var e model.AgentEntry
		var runID sql.NullString
		var headSeq sql.NullInt64
		var cRaw []byte
		if err := rows.Scan(&e.ID, &e.AgentID, &e.Seq, &runID, &e.Kind, &e.Role, &headSeq, &cRaw, &e.TokensEst, &e.CreatedAt); err != nil {
			return nil, err
		}
		if runID.Valid {
			v := runID.String
			e.RunID = &v
		}
		if headSeq.Valid {
			v := headSeq.Int64
			e.HeadSeq = &v
		}
		_ = json.Unmarshal(cRaw, &e.Content)
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *Store) GetEvents(ctx context.Context, agentID string, after int64, latest bool, runID string, limit int) ([]model.AgentEventRecord, int64, error) {
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	if latest {
		var maxSeq int64
		_ = s.pool.QueryRow(ctx, `SELECT COALESCE(MAX(seq), 0) FROM agent_events WHERE agent_id = $1`, agentID).Scan(&maxSeq)
		return []model.AgentEventRecord{}, maxSeq, nil
	}
	var rows pgx.Rows
	var err error
	if runID != "" {
		rows, err = s.pool.Query(ctx, `
			SELECT seq, run_id, type, data_json, created_at
			FROM agent_events WHERE agent_id = $1 AND seq > $2 AND run_id = $3
			ORDER BY seq ASC LIMIT $4`, agentID, after, runID, limit)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT seq, run_id, type, data_json, created_at
			FROM agent_events WHERE agent_id = $1 AND seq > $2
			ORDER BY seq ASC LIMIT $3`, agentID, after, limit)
	}
	if err != nil {
		return nil, after, err
	}
	defer rows.Close()
	out := []model.AgentEventRecord{}
	nextAfter := after
	for rows.Next() {
		var ev model.AgentEventRecord
		var rid sql.NullString
		var dataRaw []byte
		if err := rows.Scan(&ev.Seq, &rid, &ev.Type, &dataRaw, &ev.CreatedAt); err != nil {
			return nil, after, err
		}
		if rid.Valid {
			v := rid.String
			ev.RunID = &v
		}
		_ = json.Unmarshal(dataRaw, &ev.Data)
		out = append(out, ev)
		if ev.Seq > nextAfter {
			nextAfter = ev.Seq
		}
	}
	return out, nextAfter, rows.Err()
}

func appendEventTx(ctx context.Context, tx pgx.Tx, agentID string, runID *string, typ string, data map[string]any, now int64) (model.AgentEventRecord, error) {
	var seq int64
	if err := tx.QueryRow(ctx, `UPDATE agents SET event_seq = event_seq + 1 WHERE id = $1 RETURNING event_seq`, agentID).Scan(&seq); err != nil {
		return model.AgentEventRecord{}, err
	}
	if data == nil {
		data = map[string]any{}
	}
	raw, _ := json.Marshal(data)
	if _, err := tx.Exec(ctx, `
		INSERT INTO agent_events (agent_id, seq, run_id, type, data_json, created_at)
		VALUES ($1, $2, $3, $4, $5::jsonb, $6)`, agentID, seq, runID, typ, string(raw), now); err != nil {
		return model.AgentEventRecord{}, err
	}
	return model.AgentEventRecord{Seq: seq, RunID: runID, Type: typ, Data: data, CreatedAt: now}, nil
}

func (s *Store) AppendEvent(ctx context.Context, agentID string, runID *string, typ string, data map[string]any, now int64) (model.AgentEventRecord, error) {
	var ev model.AgentEventRecord
	err := s.withTx(ctx, func(tx pgx.Tx) error {
		var err error
		ev, err = appendEventTx(ctx, tx, agentID, runID, typ, data, now)
		return err
	})
	return ev, err
}

func (s *Store) ReserveEventSeq(ctx context.Context, agentID string) (int64, error) {
	var seq int64
	err := s.pool.QueryRow(ctx, `UPDATE agents SET event_seq = event_seq + 1 WHERE id = $1 RETURNING event_seq`, agentID).Scan(&seq)
	return seq, err
}

func (s *Store) ClaimRunnableRuns(ctx context.Context, limit int, now int64) ([]store.RunnableRun, error) {
	if limit <= 0 {
		limit = 20
	}
	rows, err := s.pool.Query(ctx, `
		SELECT r.id, r.agent_id, r.status
		FROM runs r
		JOIN agents a ON a.id = r.agent_id
		LEFT JOIN agent_leases l ON l.agent_id = r.agent_id
		WHERE a.deleting = FALSE
		  AND a.fork_seeding = FALSE
		  AND r.batched_into IS NULL
		  AND (
			(r.status = 'queued' AND r.admission_state = 'admitted' AND NOT EXISTS (
				SELECT 1 FROM runs r2 WHERE r2.agent_id = r.agent_id AND r2.id != r.id AND r2.status IN ('running', 'input_required') AND r2.batched_into IS NULL
			))
			OR (r.status = 'running' AND (l.agent_id IS NULL OR l.expires_at <= $1))
		  )
		ORDER BY r.started_at ASC
		FOR UPDATE OF r SKIP LOCKED
		LIMIT $2`, now, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.RunnableRun
	for rows.Next() {
		var item store.RunnableRun
		var status string
		if err := rows.Scan(&item.RunID, &item.AgentID, &status); err != nil {
			return nil, err
		}
		item.Status = model.RunStatus(status)
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Store) AcquireAgentLease(ctx context.Context, agentID, ownerID string, ttl time.Duration, now int64) (model.AgentLease, error) {
	var lease model.AgentLease
	exp := now + ttl.Milliseconds()
	err := s.withTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, "lease:"+agentID); err != nil {
			return err
		}
		var curOwner string
		var curEpoch, curExp int64
		err := tx.QueryRow(ctx, `SELECT owner_id, epoch, expires_at FROM agent_leases WHERE agent_id = $1 FOR UPDATE`, agentID).
			Scan(&curOwner, &curEpoch, &curExp)
		if errors.Is(err, pgx.ErrNoRows) {
			if _, err := tx.Exec(ctx, `INSERT INTO agent_leases (agent_id, owner_id, epoch, expires_at) VALUES ($1, $2, 1, $3)`,
				agentID, ownerID, exp); err != nil {
				return err
			}
			lease = model.AgentLease{AgentID: agentID, OwnerID: ownerID, Epoch: 1, ExpiresAt: exp}
			return nil
		}
		if err != nil {
			return err
		}
		if curOwner != ownerID && curExp > now {
			return store.ErrLeaseHeld
		}
		nextEpoch := curEpoch + 1
		if _, err := tx.Exec(ctx, `UPDATE agent_leases SET owner_id = $1, epoch = $2, expires_at = $3 WHERE agent_id = $4`,
			ownerID, nextEpoch, exp, agentID); err != nil {
			return err
		}
		lease = model.AgentLease{AgentID: agentID, OwnerID: ownerID, Epoch: nextEpoch, ExpiresAt: exp}
		return nil
	})
	return lease, err
}

func (s *Store) RenewAgentLease(ctx context.Context, lease model.AgentLease, ttl time.Duration, now int64) (model.AgentLease, error) {
	exp := now + ttl.Milliseconds()
	tag, err := s.pool.Exec(ctx, `UPDATE agent_leases SET expires_at = $1 WHERE agent_id = $2 AND owner_id = $3 AND epoch = $4`,
		exp, lease.AgentID, lease.OwnerID, lease.Epoch)
	if err != nil {
		return lease, err
	}
	if tag.RowsAffected() == 0 {
		return lease, store.ErrLeaseLost
	}
	lease.ExpiresAt = exp
	return lease, nil
}

func (s *Store) ReleaseAgentLease(ctx context.Context, lease model.AgentLease) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM agent_leases WHERE agent_id = $1 AND owner_id = $2 AND epoch = $3`,
		lease.AgentID, lease.OwnerID, lease.Epoch)
	return err
}
