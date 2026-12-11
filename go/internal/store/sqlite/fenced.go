package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

func assertLeaseTx(ctx context.Context, q queryer, lease model.AgentLease) error {
	var ok int
	err := q.QueryRowContext(ctx, `SELECT 1 FROM agent_leases WHERE agent_id = ? AND owner_id = ? AND epoch = ?`,
		lease.AgentID, lease.OwnerID, lease.Epoch).Scan(&ok)
	if errors.Is(err, sql.ErrNoRows) {
		return store.ErrLeaseLost
	}
	return err
}

func appendEntryTx(ctx context.Context, q queryer, agentID string, runID *string, kind model.EntryKind, role string, headSeq *int64, content model.StoredMessageContent, tokensEst int, now int64) (model.AgentEntry, error) {
	var seq int64
	if err := q.QueryRowContext(ctx, `UPDATE agents SET entry_seq = entry_seq + 1 WHERE id = ? RETURNING entry_seq`, agentID).Scan(&seq); err != nil {
		return model.AgentEntry{}, err
	}
	cRaw, _ := json.Marshal(content)
	res, err := q.ExecContext(ctx, `
		INSERT INTO agent_entries (agent_id, seq, run_id, kind, role, head_seq, content_json, tokens_est, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		agentID, seq, runID, string(kind), role, headSeq, string(cRaw), tokensEst, now)
	if err != nil {
		return model.AgentEntry{}, err
	}
	id, _ := res.LastInsertId()
	return model.AgentEntry{
		ID:        id,
		AgentID:   agentID,
		Seq:       seq,
		RunID:     runID,
		Kind:      kind,
		Role:      role,
		HeadSeq:   headSeq,
		Content:   content,
		TokensEst: tokensEst,
		CreatedAt: now,
	}, nil
}

func (s *Store) BumpAgentCrashStrikesFenced(ctx context.Context, lease model.AgentLease, windowMs int64, now int64) (int, error) {
	var strikes int
	err := s.withWriteTx(ctx, func(q queryer) error {
		if err := assertLeaseTx(ctx, q, lease); err != nil {
			return err
		}
		var prev int
		var at int64
		if err := q.QueryRowContext(ctx, `SELECT crash_strikes, crash_strikes_at FROM agents WHERE id = ?`, lease.AgentID).Scan(&prev, &at); err != nil {
			return err
		}
		if at > 0 && now-at <= windowMs {
			strikes = prev + 1
		} else {
			strikes = 1
		}
		_, err := q.ExecContext(ctx, `UPDATE agents SET crash_strikes = ?, crash_strikes_at = ? WHERE id = ?`, strikes, now, lease.AgentID)
		return err
	})
	return strikes, err
}

func (s *Store) ClearAgentCrashStrikesFenced(ctx context.Context, lease model.AgentLease) error {
	return s.withWriteTx(ctx, func(q queryer) error {
		if err := assertLeaseTx(ctx, q, lease); err != nil {
			return err
		}
		_, err := q.ExecContext(ctx, `UPDATE agents SET crash_strikes = 0, crash_strikes_at = 0, crash_sealed = 0 WHERE id = ?`, lease.AgentID)
		return err
	})
}

func (s *Store) BeginRunFenced(ctx context.Context, lease model.AgentLease, runID, prompt, billingModel string, now int64) (*model.AgentEntry, *model.AgentEventRecord, error) {
	var entryPtr *model.AgentEntry
	var eventPtr *model.AgentEventRecord
	err := s.withWriteTx(ctx, func(q queryer) error {
		if err := assertLeaseTx(ctx, q, lease); err != nil {
			return err
		}
		var curStatus string
		if err := q.QueryRowContext(ctx, `SELECT status FROM runs WHERE id = ? AND agent_id = ?`, runID, lease.AgentID).Scan(&curStatus); err != nil {
			return err
		}
		if curStatus != "queued" {
			return nil
		}
		if prompt != "" {
			e, err := appendEntryTx(ctx, q, lease.AgentID, &runID, model.EntryUser, "user", nil,
				model.StoredMessageContent{Text: prompt}, model.EstimateTokens(prompt), now)
			if err != nil {
				return err
			}
			entryPtr = &e
		}
		if _, err := q.ExecContext(ctx, `
			UPDATE runs SET status = 'running', agent_seg_started_at = ?, billing_model = COALESCE(billing_model, ?)
			WHERE id = ? AND status = 'queued'`, now, billingModel, runID); err != nil {
			return err
		}
		ev, err := appendEventTx(ctx, q, lease.AgentID, &runID, "run_started", map[string]any{
			"runId": runID,
		}, now)
		if err != nil {
			return err
		}
		eventPtr = &ev
		return nil
	})
	return entryPtr, eventPtr, err
}

func (s *Store) CreateRunStepFenced(ctx context.Context, lease model.AgentLease, step model.RunStep) error {
	argsStr := "{}"
	if len(step.ArgsJSON) > 0 {
		argsStr = string(step.ArgsJSON)
	}
	var resStr *string
	if len(step.ResultJSON) > 0 {
		v := string(step.ResultJSON)
		resStr = &v
	}
	return s.withWriteTx(ctx, func(q queryer) error {
		if err := assertLeaseTx(ctx, q, lease); err != nil {
			return err
		}
		_, err := q.ExecContext(ctx, `
			INSERT INTO run_steps (id, run_id, agent_id, step_index, kind, tool_call_id, tool_name, args_json, status, replay_policy, attempts, result_json, error_text, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			step.ID, step.RunID, step.AgentID, step.StepIndex, step.Kind, step.ToolCallID, step.ToolName, argsStr,
			step.Status, step.ReplayPolicy, step.Attempts, resStr, step.ErrorText, step.CreatedAt, step.UpdatedAt)
		return err
	})
}

func (s *Store) UpdateRunStepFenced(ctx context.Context, lease model.AgentLease, step model.RunStep) error {
	var resStr *string
	if len(step.ResultJSON) > 0 {
		v := string(step.ResultJSON)
		resStr = &v
	}
	return s.withWriteTx(ctx, func(q queryer) error {
		if err := assertLeaseTx(ctx, q, lease); err != nil {
			return err
		}
		_, err := q.ExecContext(ctx, `
			UPDATE run_steps SET status = ?, attempts = ?, result_json = ?, error_text = ?, updated_at = ?
			WHERE id = ? AND agent_id = ?`,
			step.Status, step.Attempts, resStr, step.ErrorText, step.UpdatedAt, step.ID, lease.AgentID)
		return err
	})
}

func (s *Store) CommitModelTurnFenced(ctx context.Context, lease model.AgentLease, p store.CommitModelTurnParams) (*model.AgentEntry, error) {
	var entry model.AgentEntry
	err := s.withWriteTx(ctx, func(q queryer) error {
		if err := assertLeaseTx(ctx, q, lease); err != nil {
			return err
		}
		if _, err := q.ExecContext(ctx, `
			UPDATE run_steps SET status = 'completed', updated_at = ? WHERE id = ? AND agent_id = ?`,
			p.Now, p.StepID, lease.AgentID); err != nil {
			return err
		}

		content := model.StoredMessageContent{
			Text:         p.AssistantText,
			ToolCalls:    p.ToolCalls,
			StopReason:   p.StopReason,
			ErrorMessage: p.ErrorMessage,
		}
		var err error
		entry, err = appendEntryTx(ctx, q, lease.AgentID, &p.RunID, model.EntryAssistant, "assistant", nil,
			content, model.EstimateTokens(p.AssistantText), p.Now)
		if err != nil {
			return err
		}

		usageRaw, _ := json.Marshal(p.Usage)
		if _, err := q.ExecContext(ctx, `UPDATE runs SET text = ?, usage_json = ? WHERE id = ? AND agent_id = ?`,
			p.AssistantText, string(usageRaw), p.RunID, lease.AgentID); err != nil {
			return err
		}

		for _, pt := range p.PendingTools {
			argsStr := "{}"
			if len(pt.ArgsJSON) > 0 {
				argsStr = string(pt.ArgsJSON)
			}
			if _, err := q.ExecContext(ctx, `
				INSERT INTO run_steps (id, run_id, agent_id, step_index, kind, tool_call_id, tool_name, args_json, status, replay_policy, attempts, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
				pt.ID, pt.RunID, pt.AgentID, pt.StepIndex, pt.Kind, pt.ToolCallID, pt.ToolName, argsStr, pt.Status, pt.ReplayPolicy, p.Now, p.Now); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &entry, nil
}

func (s *Store) CommitToolResultFenced(ctx context.Context, lease model.AgentLease, p store.CommitToolResultParams) (*model.AgentEntry, error) {
	var entry model.AgentEntry
	err := s.withWriteTx(ctx, func(q queryer) error {
		if err := assertLeaseTx(ctx, q, lease); err != nil {
			return err
		}
		resPayload, _ := json.Marshal(map[string]any{"text": p.ResultText, "isError": p.IsError})
		if _, err := q.ExecContext(ctx, `
			UPDATE run_steps SET status = ?, result_json = ?, error_text = ?, updated_at = ?
			WHERE id = ? AND agent_id = ?`,
			p.StepStatus, string(resPayload), p.ErrorText, p.Now, p.StepID, lease.AgentID); err != nil {
			return err
		}

		content := model.StoredMessageContent{
			Text:       p.ResultText,
			ToolCallID: p.ToolCallID,
			ToolName:   p.ToolName,
			IsError:    p.IsError,
		}
		var err error
		entry, err = appendEntryTx(ctx, q, lease.AgentID, &p.RunID, model.EntryToolResult, "tool", nil,
			content, model.EstimateTokens(p.ResultText), p.Now)
		if err != nil {
			return err
		}

		var tcRaw string
		if err := q.QueryRowContext(ctx, `SELECT tool_calls_json FROM runs WHERE id = ?`, p.RunID).Scan(&tcRaw); err != nil {
			return err
		}
		var tcs []model.ToolCallSummary
		_ = json.Unmarshal([]byte(tcRaw), &tcs)
		tcs = append(tcs, p.ToolSummary)
		updatedTC, _ := json.Marshal(tcs)
		_, err = q.ExecContext(ctx, `UPDATE runs SET tool_calls_json = ? WHERE id = ?`, string(updatedTC), p.RunID)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &entry, nil
}

func (s *Store) DrainSteersFenced(ctx context.Context, lease model.AgentLease, runID string, now int64) ([]model.AgentEntry, error) {
	var out []model.AgentEntry
	err := s.withWriteTx(ctx, func(q queryer) error {
		if err := assertLeaseTx(ctx, q, lease); err != nil {
			return err
		}
		rows, err := q.QueryContext(ctx, `
			SELECT id, steer_run_id, prompt FROM agent_steers
			WHERE run_id = ? AND consumed_at IS NULL ORDER BY id ASC`, runID)
		if err != nil {
			return err
		}
		type steerRow struct {
			id         int64
			steerRunID string
			prompt     string
		}
		var list []steerRow
		for rows.Next() {
			var sr steerRow
			if err := rows.Scan(&sr.id, &sr.steerRunID, &sr.prompt); err != nil {
				_ = rows.Close()
				return err
			}
			list = append(list, sr)
		}
		_ = rows.Close()
		for _, sr := range list {
			e, err := appendEntryTx(ctx, q, lease.AgentID, &sr.steerRunID, model.EntryUser, "user", nil,
				model.StoredMessageContent{Text: sr.prompt}, model.EstimateTokens(sr.prompt), now)
			if err != nil {
				return err
			}
			out = append(out, e)
			if _, err := q.ExecContext(ctx, `UPDATE agent_steers SET consumed_at = ? WHERE id = ?`, now, sr.id); err != nil {
				return err
			}
		}
		return nil
	})
	return out, err
}

func (s *Store) ParkRunForInputFenced(ctx context.Context, lease model.AgentLease, p store.ParkRunForInputParams) (*model.AgentEventRecord, error) {
	var ev model.AgentEventRecord
	err := s.withWriteTx(ctx, func(q queryer) error {
		if err := assertLeaseTx(ctx, q, lease); err != nil {
			return err
		}
		promptRaw, _ := json.Marshal(p.Prompt)
		if _, err := q.ExecContext(ctx, `
			INSERT OR IGNORE INTO agent_inputs (id, agent_id, run_id, tool_call_id, kind, prompt_json, status, expires_at, created_at)
			VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
			p.InputID, lease.AgentID, p.RunID, p.ToolCallID, p.Kind, string(promptRaw), p.ExpiresAt, p.Now); err != nil {
			return err
		}
		usageRaw, _ := json.Marshal(p.Usage)
		if _, err := q.ExecContext(ctx, `
			UPDATE runs SET status = 'input_required', agent_seg_started_at = NULL, usage_json = ?
			WHERE id = ? AND agent_id = ?`, string(usageRaw), p.RunID, lease.AgentID); err != nil {
			return err
		}
		if _, err := q.ExecContext(ctx, `DELETE FROM active_slots WHERE run_id = ?`, p.RunID); err != nil {
			return err
		}
		var err error
		ev, err = appendEventTx(ctx, q, lease.AgentID, &p.RunID, "input_required", map[string]any{
			"inputId":    p.InputID,
			"kind":       p.Kind,
			"toolCallId": p.ToolCallID,
			"prompt":     p.Prompt,
			"expiresAt":  p.ExpiresAt,
		}, p.Now)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &ev, nil
}

func (s *Store) AppendEntryFenced(ctx context.Context, lease model.AgentLease, entry model.AgentEntry) (model.AgentEntry, error) {
	var out model.AgentEntry
	err := s.withWriteTx(ctx, func(q queryer) error {
		if err := assertLeaseTx(ctx, q, lease); err != nil {
			return err
		}
		var err error
		out, err = appendEntryTx(ctx, q, lease.AgentID, entry.RunID, entry.Kind, entry.Role, entry.HeadSeq, entry.Content, entry.TokensEst, entry.CreatedAt)
		return err
	})
	return out, err
}

func (s *Store) CommitRunTerminalFenced(ctx context.Context, lease model.AgentLease, p store.CommitRunTerminalParams) (*model.AgentEventRecord, error) {
	var ev model.AgentEventRecord
	err := s.withWriteTx(ctx, func(q queryer) error {
		if err := assertLeaseTx(ctx, q, lease); err != nil {
			return err
		}
		var outJSON *string
		if len(p.OutputJSON) > 0 && string(p.OutputJSON) != "null" {
			v := string(p.OutputJSON)
			outJSON = &v
		}
		var errJSON *string
		var errCode *string
		var provErr *string
		if p.Error != nil {
			b, _ := json.Marshal(p.Error)
			v := string(b)
			errJSON = &v
			c := p.Error.Code
			errCode = &c
			if p.Error.ProviderError != "" {
				pe := p.Error.ProviderError
				provErr = &pe
			}
		}
		usageRaw, _ := json.Marshal(p.Usage)

		res, err := q.ExecContext(ctx, `
			UPDATE runs
			SET status = ?, text = ?, output_json = ?, usage_json = ?, error_json = ?,
				agent_seg_started_at = NULL, ended_at = ?, settlement_enqueued_at = ?
			WHERE id = ? AND agent_id = ? AND status NOT IN ('completed', 'failed', 'cancelled')`,
			string(p.Status), p.Text, outJSON, string(usageRaw), errJSON, p.Now, p.Now, p.RunID, lease.AgentID)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return nil
		}

		// Finalize any steer followers batched into this run.
		if _, err := q.ExecContext(ctx, `
			UPDATE runs SET status = ?, text = ?, output_json = ?, error_json = ?, ended_at = ?
			WHERE batched_into = ? AND status IN ('queued', 'running', 'input_required')`,
			string(p.Status), p.Text, outJSON, errJSON, p.Now, p.RunID); err != nil {
			return err
		}

		if p.Settlement != nil {
			settPayload, _ := json.Marshal(p.Settlement)
			if _, err := q.ExecContext(ctx, `
				INSERT OR IGNORE INTO settlement_outbox (ref_id, tenant_id, agent_id, kind, payload_json, created_at, next_attempt_at, attempts)
				VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
				p.Settlement.RefID, p.Settlement.TenantID, p.Settlement.AgentID, p.Settlement.Kind, string(settPayload), p.Now, p.Now); err != nil {
				return err
			}
		}

		if _, err := q.ExecContext(ctx, `DELETE FROM active_slots WHERE run_id = ?`, p.RunID); err != nil {
			return err
		}

		if p.ClearCrashStrike {
			if _, err := q.ExecContext(ctx, `
				UPDATE agents SET crash_strikes = 0, crash_strikes_at = 0, crash_sealed = 0,
					last_run_id = ?, last_run_status = ?, last_run_at = ?, last_run_error_code = ?, last_run_provider_error = ?
				WHERE id = ?`,
				p.RunID, string(p.Status), p.Now, errCode, provErr, lease.AgentID); err != nil {
				return err
			}
		} else {
			if _, err := q.ExecContext(ctx, `
				UPDATE agents SET last_run_id = ?, last_run_status = ?, last_run_at = ?, last_run_error_code = ?, last_run_provider_error = ?
				WHERE id = ?`,
				p.RunID, string(p.Status), p.Now, errCode, provErr, lease.AgentID); err != nil {
				return err
			}
		}

		ev, err = appendEventTx(ctx, q, lease.AgentID, &p.RunID, p.EventType, p.EventData, p.Now)
		return err
	})
	if err != nil {
		return nil, err
	}
	if ev.Seq == 0 {
		return nil, nil
	}
	return &ev, nil
}
