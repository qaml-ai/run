package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

func scanRunRow(q queryer, row *sql.Row) (*model.RunRecord, error) {
	var r model.RunRecord
	var idempKey, outSchema, batchedInto, outJSON, errJSON, keyScope, billModel sql.NullString
	var endedAt, queuedAt, segStartedAt, settlEnq sql.NullInt64
	var spendLimit sql.NullFloat64
	var tcRaw, fcRaw, usageRaw string
	var supInputs int

	if err := row.Scan(
		&r.ID, &r.AgentID, &r.TenantID, &r.Actor, &idempKey,
		&r.Status, &r.WhileRunning, &r.Prompt, &outSchema, &batchedInto,
		&r.Text, &outJSON, &tcRaw, &fcRaw, &usageRaw, &errJSON,
		&r.MaxSteps, &spendLimit, &keyScope, &billModel, &segStartedAt,
		&supInputs, &r.AdmissionState, &queuedAt, &settlEnq, &r.StartedAt, &endedAt,
	); err != nil {
		return nil, err
	}
	if idempKey.Valid {
		v := idempKey.String
		r.IdempotencyKey = &v
	}
	if outSchema.Valid {
		r.OutputSchema = json.RawMessage(outSchema.String)
	}
	if batchedInto.Valid {
		v := batchedInto.String
		r.BatchedInto = &v
	}
	if outJSON.Valid && outJSON.String != "" && outJSON.String != "null" {
		var parsed any
		if json.Unmarshal([]byte(outJSON.String), &parsed) == nil {
			r.Output = parsed
		}
	}
	_ = json.Unmarshal([]byte(tcRaw), &r.ToolCalls)
	_ = json.Unmarshal([]byte(fcRaw), &r.FilesChanged)
	_ = json.Unmarshal([]byte(usageRaw), &r.Usage)
	if errJSON.Valid && errJSON.String != "" && errJSON.String != "null" {
		var es model.RunErrorShape
		if json.Unmarshal([]byte(errJSON.String), &es) == nil {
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
	r.SupersedesInputs = supInputs == 1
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

	// Load inputs for this run.
	inRows, err := q.QueryContext(context.Background(), `
		SELECT id, run_id, tool_call_id, kind, prompt_json, status, expires_at
		FROM agent_inputs WHERE run_id = ? ORDER BY created_at ASC`, r.ID)
	if err == nil {
		defer inRows.Close()
		for inRows.Next() {
			var iv model.PendingInputView
			var pRaw string
			if err := inRows.Scan(&iv.ID, &iv.RunID, &iv.ToolCallID, &iv.Kind, &pRaw, &iv.Status, &iv.ExpiresAt); err == nil {
				_ = json.Unmarshal([]byte(pRaw), &iv.Prompt)
				r.Inputs = append(r.Inputs, iv)
			}
		}
	}
	return &r, nil
}

const runSelectCols = `
	id, agent_id, tenant_id, actor, idempotency_key,
	status, while_running, prompt, output_schema_json, batched_into,
	text, output_json, tool_calls_json, files_changed_json, usage_json, error_json,
	max_steps, spend_limit_usd, key_scope, billing_model, agent_seg_started_at,
	supersedes_inputs, admission_state, queued_at, settlement_enqueued_at, started_at, ended_at`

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
		s := string(run.OutputSchema)
		outSchema = &s
	}
	sup := 1
	if !run.SupersedesInputs {
		sup = 0
	}

	err := s.withWriteTx(ctx, func(q queryer) error {
		if run.IdempotencyKey != nil && *run.IdempotencyKey != "" {
			var existingID string
			err := q.QueryRowContext(ctx, `SELECT id FROM runs WHERE agent_id = ? AND idempotency_key = ? LIMIT 1`, run.AgentID, *run.IdempotencyKey).Scan(&existingID)
			if err == nil {
				run.ID = existingID
				return nil
			}
		}
		if run.SupersedesInputs {
			if _, err := q.ExecContext(ctx, `
				UPDATE agent_inputs SET status = 'superseded'
				WHERE agent_id = ? AND status = 'pending'`, run.AgentID); err != nil {
				return err
			}
			if _, err := q.ExecContext(ctx, `
				UPDATE runs SET status = 'cancelled', ended_at = ?,
					error_json = '{"code":"superseded","message":"Superseded by new message"}'
				WHERE agent_id = ? AND status = 'input_required'`, run.StartedAt, run.AgentID); err != nil {
				return err
			}
		}
		_, err := q.ExecContext(ctx, `
			INSERT INTO runs (
				id, agent_id, tenant_id, actor, idempotency_key,
				status, while_running, prompt, output_schema_json, batched_into,
				text, output_json, tool_calls_json, files_changed_json, usage_json, error_json,
				max_steps, spend_limit_usd, key_scope, billing_model,
				supersedes_inputs, admission_state, queued_at, started_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
			run.ID, run.AgentID, run.TenantID, run.Actor, run.IdempotencyKey,
			string(run.Status), run.WhileRunning, run.Prompt, outSchema, run.BatchedInto,
			run.Text, string(tcRaw), string(fcRaw), string(usageRaw),
			run.MaxSteps, run.SpendLimitUSD, run.KeyScope, run.BillingModel,
			sup, run.AdmissionState, run.QueuedAt, run.StartedAt,
		)
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.GetRun(ctx, run.AgentID, run.ID)
}

func (s *Store) GetRun(ctx context.Context, agentID, runID string) (*model.RunRecord, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+runSelectCols+` FROM runs WHERE agent_id = ? AND id = ? LIMIT 1`, agentID, runID)
	r, err := scanRunRow(s.db, row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	return r, err
}

func (s *Store) GetRunByIdempotencyKey(ctx context.Context, agentID, key string) (*model.RunRecord, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+runSelectCols+` FROM runs WHERE agent_id = ? AND idempotency_key = ? LIMIT 1`, agentID, key)
	r, err := scanRunRow(s.db, row)
	if errors.Is(err, sql.ErrNoRows) {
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
	if err := s.db.QueryRowContext(ctx, `SELECT id FROM runs WHERE agent_id = ? AND status = 'running' AND batched_into IS NULL ORDER BY started_at DESC LIMIT 1`, agentID).Scan(&active); err == nil {
		activePtr = &active
	}

	rows, err := s.db.QueryContext(ctx, `SELECT id FROM runs WHERE agent_id = ? ORDER BY started_at DESC LIMIT ?`, agentID, limit)
	if err != nil {
		return nil, nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return nil, nil, err
		}
		ids = append(ids, id)
	}
	_ = rows.Close()

	out := make([]model.RunRecord, 0, len(ids))
	for _, id := range ids {
		rec, err := s.GetRun(ctx, agentID, id)
		if err == nil {
			out = append(out, *rec)
		}
	}
	return activePtr, out, nil
}

func (s *Store) QueueSteer(ctx context.Context, steer model.AgentSteer, followerRun model.RunRecord) (*model.RunRecord, error) {
	followerRun.NormalizeSlices()
	usageRaw, _ := json.Marshal(followerRun.Usage)
	tcRaw, _ := json.Marshal(followerRun.ToolCalls)
	fcRaw, _ := json.Marshal(followerRun.FilesChanged)

	err := s.withWriteTx(ctx, func(q queryer) error {
		if _, err := q.ExecContext(ctx, `
			INSERT INTO runs (
				id, agent_id, tenant_id, actor, idempotency_key,
				status, while_running, prompt, batched_into,
				text, tool_calls_json, files_changed_json, usage_json,
				max_steps, supersedes_inputs, admission_state, started_at
			) VALUES (?, ?, ?, ?, ?, 'running', 'steer', ?, ?, '', ?, ?, ?, 0, 0, 'admitted', ?)`,
			followerRun.ID, followerRun.AgentID, followerRun.TenantID, followerRun.Actor, followerRun.IdempotencyKey,
			followerRun.Prompt, followerRun.BatchedInto, string(tcRaw), string(fcRaw), string(usageRaw), followerRun.StartedAt); err != nil {
			return err
		}
		_, err := q.ExecContext(ctx, `
			INSERT INTO agent_steers (agent_id, run_id, steer_run_id, prompt, actor, created_at)
			VALUES (?, ?, ?, ?, ?, ?)`,
			steer.AgentID, steer.RunID, steer.SteerRunID, steer.Prompt, steer.Actor, steer.CreatedAt)
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.GetRun(ctx, followerRun.AgentID, followerRun.ID)
}

func (s *Store) CancelRun(ctx context.Context, agentID, runID string, now int64) (*model.RunRecord, error) {
	err := s.withWriteTx(ctx, func(q queryer) error {
		var status string
		err := q.QueryRowContext(ctx, `SELECT status FROM runs WHERE agent_id = ? AND id = ?`, agentID, runID).Scan(&status)
		if errors.Is(err, sql.ErrNoRows) {
			return store.ErrNotFound
		}
		if err != nil {
			return err
		}
		if model.RunStatus(status).IsTerminal() {
			return apierr.New("run_changed", fmt.Sprintf("Run %s is already %s", runID, status))
		}
		errJSON := `{"code":"cancelled","message":"Run was cancelled"}`
		if _, err := q.ExecContext(ctx, `
			UPDATE runs SET status = 'cancelled', ended_at = ?, error_json = ?
			WHERE id = ? AND status IN ('queued','running','input_required')`,
			now, errJSON, runID); err != nil {
			return err
		}
		_, _ = q.ExecContext(ctx, `UPDATE runs SET status = 'cancelled', ended_at = ?, error_json = ? WHERE batched_into = ? AND status IN ('queued','running','input_required')`,
			now, errJSON, runID)
		_, _ = q.ExecContext(ctx, `UPDATE agent_inputs SET status = 'cancelled' WHERE run_id = ? AND status = 'pending'`, runID)
		_, _ = q.ExecContext(ctx, `DELETE FROM active_slots WHERE run_id = ?`, runID)
		_, err = appendEventTx(ctx, q, agentID, &runID, "run_cancelled", map[string]any{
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
	err := s.withWriteTx(ctx, func(q queryer) error {
		statuses := "'running'"
		if !keepQueued {
			statuses += ", 'queued'"
		}
		if supersedeInputs {
			statuses += ", 'input_required'"
		}
		rows, err := q.QueryContext(ctx, fmt.Sprintf(`SELECT id FROM runs WHERE agent_id = ? AND status IN (%s)`, statuses), agentID)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				_ = rows.Close()
				return err
			}
			cancelled = append(cancelled, id)
		}
		_ = rows.Close()
		if len(cancelled) == 0 {
			return nil
		}
		errJSON := `{"code":"aborted","message":"Run was aborted"}`
		if _, err := q.ExecContext(ctx, fmt.Sprintf(`UPDATE runs SET status = 'cancelled', ended_at = ?, error_json = ? WHERE agent_id = ? AND status IN (%s)`, statuses), now, errJSON, agentID); err != nil {
			return err
		}
		if supersedeInputs {
			_, _ = q.ExecContext(ctx, `UPDATE agent_inputs SET status = 'cancelled' WHERE agent_id = ? AND status = 'pending'`, agentID)
		}
		_, _ = q.ExecContext(ctx, `DELETE FROM active_slots WHERE agent_id = ?`, agentID)
		for _, rid := range cancelled {
			ridCopy := rid
			if _, err := appendEventTx(ctx, q, agentID, &ridCopy, "run_cancelled", map[string]any{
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
	rows, err := s.db.QueryContext(ctx, `SELECT id FROM runs WHERE agent_id = ? AND status = 'input_required' ORDER BY started_at ASC`, agentID)
	if err != nil {
		return nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	_ = rows.Close()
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
	err := s.withWriteTx(ctx, func(q queryer) error {
		var runID, kind, status, toolCallID string
		var expiresAt int64
		err := q.QueryRowContext(ctx, `
			SELECT run_id, kind, status, tool_call_id, expires_at
			FROM agent_inputs WHERE agent_id = ? AND id = ? LIMIT 1`, agentID, inputID).
			Scan(&runID, &kind, &status, &toolCallID, &expiresAt)
		if errors.Is(err, sql.ErrNoRows) {
			return apierr.New("input_not_found", fmt.Sprintf("Input '%s' not found", inputID))
		}
		if err != nil {
			return err
		}
		if status != "pending" {
			return apierr.New("input_already_resolved", fmt.Sprintf("Input '%s' is already %s", inputID, status))
		}
		if expiresAt > 0 && p.Now > expiresAt {
			_, _ = q.ExecContext(ctx, `UPDATE agent_inputs SET status = 'expired' WHERE id = ?`, inputID)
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
		if _, err := q.ExecContext(ctx, `UPDATE agent_inputs SET status = ?, answer_json = ? WHERE id = ?`, newStatus, string(ansBytes), inputID); err != nil {
			return err
		}
		if _, err := q.ExecContext(ctx, `UPDATE runs SET status = 'queued', admission_state = 'admitted' WHERE id = ? AND status = 'input_required'`, runID); err != nil {
			return err
		}
		_, err = appendEventTx(ctx, q, agentID, &runID, "input_resolved", map[string]any{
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
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, run_id, agent_id, step_index, kind, tool_call_id, tool_name, args_json, status, replay_policy, attempts, result_json, error_text, created_at, updated_at
		FROM run_steps WHERE run_id = ? ORDER BY step_index ASC, created_at ASC, id ASC`, runID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.RunStep{}
	for rows.Next() {
		var st model.RunStep
		var argsRaw string
		var resRaw sql.NullString
		if err := rows.Scan(&st.ID, &st.RunID, &st.AgentID, &st.StepIndex, &st.Kind, &st.ToolCallID, &st.ToolName, &argsRaw, &st.Status, &st.ReplayPolicy, &st.Attempts, &resRaw, &st.ErrorText, &st.CreatedAt, &st.UpdatedAt); err != nil {
			return nil, err
		}
		st.ArgsJSON = json.RawMessage(argsRaw)
		if resRaw.Valid {
			st.ResultJSON = json.RawMessage(resRaw.String)
		}
		out = append(out, st)
	}
	return out, rows.Err()
}

func (s *Store) ListAgentEntries(ctx context.Context, agentID string) ([]model.AgentEntry, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, agent_id, seq, run_id, kind, role, head_seq, content_json, tokens_est, created_at
		FROM agent_entries WHERE agent_id = ? ORDER BY seq ASC`, agentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.AgentEntry{}
	for rows.Next() {
		var e model.AgentEntry
		var runID sql.NullString
		var headSeq sql.NullInt64
		var cRaw string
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
		_ = json.Unmarshal([]byte(cRaw), &e.Content)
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
		_ = s.db.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) FROM agent_events WHERE agent_id = ?`, agentID).Scan(&maxSeq)
		return []model.AgentEventRecord{}, maxSeq, nil
	}
	var rows *sql.Rows
	var err error
	if runID != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT seq, run_id, type, data_json, created_at
			FROM agent_events WHERE agent_id = ? AND seq > ? AND run_id = ?
			ORDER BY seq ASC LIMIT ?`, agentID, after, runID, limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT seq, run_id, type, data_json, created_at
			FROM agent_events WHERE agent_id = ? AND seq > ?
			ORDER BY seq ASC LIMIT ?`, agentID, after, limit)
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
		var dataRaw string
		if err := rows.Scan(&ev.Seq, &rid, &ev.Type, &dataRaw, &ev.CreatedAt); err != nil {
			return nil, after, err
		}
		if rid.Valid {
			v := rid.String
			ev.RunID = &v
		}
		_ = json.Unmarshal([]byte(dataRaw), &ev.Data)
		out = append(out, ev)
		if ev.Seq > nextAfter {
			nextAfter = ev.Seq
		}
	}
	return out, nextAfter, rows.Err()
}

func appendEventTx(ctx context.Context, q queryer, agentID string, runID *string, typ string, data map[string]any, now int64) (model.AgentEventRecord, error) {
	var seq int64
	if err := q.QueryRowContext(ctx, `UPDATE agents SET event_seq = event_seq + 1 WHERE id = ? RETURNING event_seq`, agentID).Scan(&seq); err != nil {
		return model.AgentEventRecord{}, err
	}
	if data == nil {
		data = map[string]any{}
	}
	raw, _ := json.Marshal(data)
	if _, err := q.ExecContext(ctx, `
		INSERT INTO agent_events (agent_id, seq, run_id, type, data_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?)`, agentID, seq, runID, typ, string(raw), now); err != nil {
		return model.AgentEventRecord{}, err
	}
	return model.AgentEventRecord{
		Seq:       seq,
		RunID:     runID,
		Type:      typ,
		Data:      data,
		CreatedAt: now,
	}, nil
}

func (s *Store) AppendEvent(ctx context.Context, agentID string, runID *string, typ string, data map[string]any, now int64) (model.AgentEventRecord, error) {
	var ev model.AgentEventRecord
	err := s.withWriteTx(ctx, func(q queryer) error {
		var err error
		ev, err = appendEventTx(ctx, q, agentID, runID, typ, data, now)
		return err
	})
	return ev, err
}

func (s *Store) ReserveEventSeq(ctx context.Context, agentID string) (int64, error) {
	var seq int64
	err := s.withWriteTx(ctx, func(q queryer) error {
		return q.QueryRowContext(ctx, `UPDATE agents SET event_seq = event_seq + 1 WHERE id = ? RETURNING event_seq`, agentID).Scan(&seq)
	})
	return seq, err
}

func (s *Store) ClaimRunnableRuns(ctx context.Context, limit int, now int64) ([]store.RunnableRun, error) {
	if limit <= 0 {
		limit = 20
	}
	// Select queued admitted runs OR running runs whose agent lease is absent or expired (crash recovery).
	// Also respect single primary run per agent: skip agents that already have another active unexpired lease.
	rows, err := s.db.QueryContext(ctx, `
		SELECT r.id, r.agent_id, r.status
		FROM runs r
		JOIN agents a ON a.id = r.agent_id
		LEFT JOIN agent_leases l ON l.agent_id = r.agent_id
		WHERE a.deleting = 0
		  AND a.fork_seeding = 0
		  AND r.batched_into IS NULL
		  AND (
			(r.status = 'queued' AND r.admission_state = 'admitted' AND NOT EXISTS (
				SELECT 1 FROM runs r2 WHERE r2.agent_id = r.agent_id AND r2.id != r.id AND r2.status IN ('running', 'input_required') AND r2.batched_into IS NULL
			))
			OR (r.status = 'running' AND (l.agent_id IS NULL OR l.expires_at <= ?))
		  )
		ORDER BY r.started_at ASC
		LIMIT ?`, now, limit)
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
	err := s.withWriteTx(ctx, func(q queryer) error {
		var curOwner string
		var curEpoch, curExp int64
		err := q.QueryRowContext(ctx, `SELECT owner_id, epoch, expires_at FROM agent_leases WHERE agent_id = ?`, agentID).
			Scan(&curOwner, &curEpoch, &curExp)
		if errors.Is(err, sql.ErrNoRows) {
			if _, err := q.ExecContext(ctx, `INSERT INTO agent_leases (agent_id, owner_id, epoch, expires_at) VALUES (?, ?, 1, ?)`,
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
		if _, err := q.ExecContext(ctx, `UPDATE agent_leases SET owner_id = ?, epoch = ?, expires_at = ? WHERE agent_id = ?`,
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
	err := s.withWriteTx(ctx, func(q queryer) error {
		res, err := q.ExecContext(ctx, `UPDATE agent_leases SET expires_at = ? WHERE agent_id = ? AND owner_id = ? AND epoch = ?`,
			exp, lease.AgentID, lease.OwnerID, lease.Epoch)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return store.ErrLeaseLost
		}
		lease.ExpiresAt = exp
		return nil
	})
	return lease, err
}

func (s *Store) ReleaseAgentLease(ctx context.Context, lease model.AgentLease) error {
	return s.withWriteTx(ctx, func(q queryer) error {
		_, err := q.ExecContext(ctx, `DELETE FROM agent_leases WHERE agent_id = ? AND owner_id = ? AND epoch = ?`,
			lease.AgentID, lease.OwnerID, lease.Epoch)
		return err
	})
}
