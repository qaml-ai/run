package sqlite

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

func scanAgentRow(scanner interface{ Scan(...any) error }) (*model.AgentConfig, error) {
	var cfgJSON string
	var tokenHash, sealedToken string
	var deleting, forkSeeding, crashSealed, followsDefault int
	var eventSeq, crashStrikesAt, createdAt, updatedAt int64
	var crashStrikes int
	var lastRunID, lastRunStatus, lastRunErr, lastRunProvErr sql.NullString
	var lastRunAt sql.NullInt64

	if err := scanner.Scan(
		&cfgJSON, &tokenHash, &sealedToken, &followsDefault,
		&deleting, &forkSeeding, &eventSeq,
		&crashStrikes, &crashStrikesAt, &crashSealed,
		&lastRunID, &lastRunStatus, &lastRunAt, &lastRunErr, &lastRunProvErr,
		&createdAt, &updatedAt,
	); err != nil {
		return nil, err
	}
	var cfg model.AgentConfig
	if err := json.Unmarshal([]byte(cfgJSON), &cfg); err != nil {
		return nil, err
	}
	cfg.TokenHash = tokenHash
	cfg.SealedToken = sealedToken
	cfg.FollowsDefault = followsDefault == 1
	cfg.Deleting = deleting == 1
	cfg.ForkSeeding = forkSeeding == 1
	cfg.EventSeq = eventSeq
	cfg.CrashStrikes = crashStrikes
	cfg.CrashStrikesAt = crashStrikesAt
	cfg.CrashSealed = crashSealed == 1
	cfg.CreatedAt = createdAt
	cfg.UpdatedAt = updatedAt
	if lastRunID.Valid {
		v := lastRunID.String
		cfg.LastRunID = &v
	}
	if lastRunStatus.Valid {
		v := lastRunStatus.String
		cfg.LastRunStatus = &v
	}
	if lastRunAt.Valid {
		v := lastRunAt.Int64
		cfg.LastRunAt = &v
	}
	if lastRunErr.Valid {
		v := lastRunErr.String
		cfg.LastRunErrorCode = &v
	}
	if lastRunProvErr.Valid {
		v := lastRunProvErr.String
		cfg.LastRunProviderError = &v
	}
	return &cfg, nil
}

const agentSelectCols = `
	config_json, token_hash, sealed_token, follows_default,
	deleting, fork_seeding, event_seq,
	crash_strikes, crash_strikes_at, crash_sealed,
	last_run_id, last_run_status, last_run_at, last_run_error_code, last_run_provider_error,
	created_at, updated_at`

func (s *Store) UpsertAgent(ctx context.Context, p store.UpsertAgentParams) (*model.AgentConfig, bool, error) {
	var created bool
	var outID string
	err := s.withWriteTx(ctx, func(q queryer) error {
		var existingID, existingTokenHash, existingSealedToken string
		var existingCreatedAt int64
		var deleting int
		err := q.QueryRowContext(ctx, `
			SELECT id, token_hash, sealed_token, created_at, deleting
			FROM agents WHERE tenant_id = ? AND (agent_key = ? OR id = ?) LIMIT 1`,
			p.Config.TenantID, p.Config.Key, p.Config.Key).
			Scan(&existingID, &existingTokenHash, &existingSealedToken, &existingCreatedAt, &deleting)
		if err == nil {
			if p.CreateOnly {
				return store.ErrConflict
			}
			if deleting == 1 {
				return apierr.New("agent_deleting", "Agent deletion is in progress")
			}
			p.Config.ID = existingID
			p.Config.TokenHash = existingTokenHash
			p.Config.SealedToken = existingSealedToken
			p.Config.CreatedAt = existingCreatedAt
			created = false
		} else if errors.Is(err, sql.ErrNoRows) {
			if p.CreateOnly {
				var delStatus string
				dErr := q.QueryRowContext(ctx, `SELECT status FROM agent_deletions WHERE tenant_id = ? AND agent_key = ? ORDER BY requested_at DESC LIMIT 1`, p.Config.TenantID, p.Config.Key).Scan(&delStatus)
				if dErr == nil && delStatus == "deleting" {
					return store.ErrConflict
				}
			}
			created = true
		} else {
			return err
		}

		outID = p.Config.ID
		cfgRaw, err := json.Marshal(p.Config)
		if err != nil {
			return err
		}
		follows := 0
		if p.Config.FollowsDefault {
			follows = 1
		}
		_, err = q.ExecContext(ctx, `
			INSERT INTO agents (
				id, tenant_id, agent_key, agent_key_lc, token_hash, sealed_token,
				model, follows_default, key_scope, definition_slug, repo_id, branch,
				config_json, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				model = excluded.model,
				follows_default = excluded.follows_default,
				key_scope = excluded.key_scope,
				definition_slug = excluded.definition_slug,
				repo_id = excluded.repo_id,
				branch = excluded.branch,
				config_json = excluded.config_json,
				updated_at = excluded.updated_at`,
			p.Config.ID, p.Config.TenantID, p.Config.Key, strings.ToLower(p.Config.Key),
			p.Config.TokenHash, p.Config.SealedToken, p.Config.Model, follows,
			p.Config.KeyScope, p.Config.Definition, p.Config.RepoID, p.Config.Branch,
			string(cfgRaw), p.Config.CreatedAt, p.Config.UpdatedAt,
		)
		return err
	})
	if err != nil {
		return nil, false, err
	}
	cfg, err := s.GetAgentByID(ctx, outID)
	if err != nil {
		return nil, false, err
	}
	return cfg, created, nil
}

func (s *Store) GetAgent(ctx context.Context, tenantID, idOrKey string) (*model.AgentConfig, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+agentSelectCols+` FROM agents WHERE tenant_id = ? AND (id = ? OR agent_key = ?) LIMIT 1`,
		tenantID, idOrKey, idOrKey)
	cfg, err := scanAgentRow(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	return cfg, err
}

func (s *Store) GetAgentByID(ctx context.Context, agentID string) (*model.AgentConfig, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+agentSelectCols+` FROM agents WHERE id = ? LIMIT 1`, agentID)
	cfg, err := scanAgentRow(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	return cfg, err
}

func escapeLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

func (s *Store) ListAgents(ctx context.Context, tenantID string, opts store.ListAgentsOptions) (*store.ListAgentsResult, error) {
	var where []string
	var args []any
	where = append(where, "a.tenant_id = ?")
	args = append(args, tenantID)
	if opts.Prefix != "" {
		lc := escapeLike(strings.ToLower(opts.Prefix)) + "%"
		raw := escapeLike(opts.Prefix) + "%"
		where = append(where, `(a.agent_key_lc LIKE ? ESCAPE '\' OR a.id LIKE ? ESCAPE '\')`)
		args = append(args, lc, raw)
	}
	if opts.DefinitionID != "" {
		where = append(where, "a.definition_slug = ?")
		args = append(args, opts.DefinitionID)
	}

	whereSQL := strings.Join(where, " AND ")

	var total int
	if err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM agents a WHERE "+whereSQL, args...).Scan(&total); err != nil {
		return nil, err
	}

	limit := opts.Limit
	if !opts.Paged {
		limit = 200
	} else if limit <= 0 || limit > 200 {
		limit = 50
	}

	orderBy := "a.updated_at DESC, a.id DESC"
	if opts.Order == "id" {
		orderBy = "a.id ASC"
	}

	offset := 0
	if opts.Cursor != "" {
		decoded, err := base64.RawURLEncoding.DecodeString(opts.Cursor)
		if err != nil {
			return nil, apierr.New("invalid_cursor", "Invalid pagination cursor")
		}
		n, err := strconv.Atoi(strings.TrimPrefix(string(decoded), "off:"))
		if err != nil || n < 0 {
			return nil, apierr.New("invalid_cursor", "Invalid pagination cursor")
		}
		offset = n
	}

	q := fmt.Sprintf(`
		SELECT a.id, a.agent_key, a.model, a.follows_default, a.key_scope, a.definition_slug,
			a.repo_id, a.branch, a.last_run_id, a.last_run_status, a.last_run_at,
			a.last_run_error_code, a.last_run_provider_error, a.created_at, a.updated_at,
			(SELECT COUNT(*) FROM active_slots s WHERE s.agent_id = a.id) AS busy_cnt
		FROM agents a WHERE %s ORDER BY %s LIMIT ? OFFSET ?`, whereSQL, orderBy)
	qArgs := append(append([]any{}, args...), limit+1, offset)
	rows, err := s.db.QueryContext(ctx, q, qArgs...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	entries := []model.AgentListEntry{}
	for rows.Next() {
		var e model.AgentListEntry
		var follows, busy int
		var keyScope, defSlug, repoID, lrID, lrStatus, lrErr, lrProvErr sql.NullString
		var lrAt sql.NullInt64
		if err := rows.Scan(&e.ID, &e.Key, &e.Model, &follows, &keyScope, &defSlug, &repoID, &e.Branch,
			&lrID, &lrStatus, &lrAt, &lrErr, &lrProvErr, &e.CreatedAt, &e.UpdatedAt, &busy); err != nil {
			return nil, err
		}
		e.EffectiveModel = e.Model
		if follows == 1 {
			e.Model = "camelrun/default"
		}
		if keyScope.Valid {
			v := keyScope.String
			e.KeyScope = &v
		}
		if defSlug.Valid {
			v := defSlug.String
			e.Definition = &v
		}
		if repoID.Valid {
			v := repoID.String
			e.RepoID = &v
		}
		e.Running = busy > 0
		if lrID.Valid {
			lr := &model.AgentLatestRun{ID: lrID.String, Status: lrStatus.String, At: lrAt.Int64}
			if lrErr.Valid {
				lr.Error = &model.RunErrorBrief{Code: lrErr.String, ProviderError: lrProvErr.String}
			}
			e.LatestRun = lr
			e.NeedsInput = lr.Status == string(model.RunStatusInputRequired)
		}
		entries = append(entries, e)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	_ = rows.Close()

	var nextCursor *string
	if opts.Paged && len(entries) > limit {
		entries = entries[:limit]
		tok := base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf("off:%d", offset+limit)))
		nextCursor = &tok
	} else if !opts.Paged && len(entries) > limit {
		entries = entries[:limit]
	}

	res := &store.ListAgentsResult{
		Agents:     entries,
		NextCursor: nextCursor,
		Total:      total,
	}
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM agents WHERE tenant_id = ? AND last_run_status = 'input_required'`, tenantID).Scan(&res.CountsNeedsInput)
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM agents WHERE tenant_id = ? AND last_run_status = 'failed'`, tenantID).Scan(&res.CountsFailed)
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM agents WHERE tenant_id = ?`, tenantID).Scan(&res.CountsTotal)
	return res, nil
}

func (s *Store) UpdateAgentModelIfIdle(ctx context.Context, agentID, modelStr, expectedModel string, keyScope *string, hasKeyScope bool, followsDefault bool) (*model.AgentConfig, bool, error) {
	var changed bool
	err := s.withWriteTx(ctx, func(q queryer) error {
		var busy int
		_ = q.QueryRowContext(ctx, `SELECT COUNT(*) FROM runs WHERE agent_id = ? AND status IN ('queued','running','input_required')`, agentID).Scan(&busy)
		if busy > 0 {
			return apierr.New("agent_busy", "Cannot change model while agent has active or queued runs")
		}
		row := q.QueryRowContext(ctx, `SELECT `+agentSelectCols+` FROM agents WHERE id = ? LIMIT 1`, agentID)
		cfg, err := scanAgentRow(row)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return store.ErrNotFound
			}
			return err
		}
		if cfg.Model != expectedModel {
			return apierr.New("model_changed", fmt.Sprintf("Expected model %q, found %q", expectedModel, cfg.Model))
		}
		cfg.Model = modelStr
		cfg.FollowsDefault = followsDefault
		if hasKeyScope {
			cfg.KeyScope = keyScope
		}
		cfgRaw, _ := json.Marshal(cfg)
		follows := 0
		if followsDefault {
			follows = 1
		}
		_, err = q.ExecContext(ctx, `UPDATE agents SET model = ?, follows_default = ?, key_scope = ?, config_json = ? WHERE id = ?`,
			cfg.Model, follows, cfg.KeyScope, string(cfgRaw), agentID)
		changed = true
		return err
	})
	if err != nil {
		return nil, false, err
	}
	cfg, err := s.GetAgentByID(ctx, agentID)
	return cfg, changed, err
}

func (s *Store) UpdateAgentSpendLimitIfIdle(ctx context.Context, agentID string, spendLimitUSD, expectedSpendLimitUSD float64) (*model.AgentConfig, bool, error) {
	var changed bool
	err := s.withWriteTx(ctx, func(q queryer) error {
		var busy int
		_ = q.QueryRowContext(ctx, `SELECT COUNT(*) FROM runs WHERE agent_id = ? AND status IN ('queued','running','input_required')`, agentID).Scan(&busy)
		if busy > 0 {
			return apierr.New("agent_busy", "Cannot change spend limit while agent has active or queued runs")
		}
		row := q.QueryRowContext(ctx, `SELECT `+agentSelectCols+` FROM agents WHERE id = ? LIMIT 1`, agentID)
		cfg, err := scanAgentRow(row)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return store.ErrNotFound
			}
			return err
		}
		if cfg.SpendLimitUSD != expectedSpendLimitUSD {
			return apierr.New("spend_limit_changed", fmt.Sprintf("Expected spend limit %.6f, found %.6f", expectedSpendLimitUSD, cfg.SpendLimitUSD))
		}
		cfg.SpendLimitUSD = spendLimitUSD
		cfgRaw, _ := json.Marshal(cfg)
		_, err = q.ExecContext(ctx, `UPDATE agents SET config_json = ? WHERE id = ?`, string(cfgRaw), agentID)
		changed = true
		return err
	})
	if err != nil {
		return nil, false, err
	}
	cfg, err := s.GetAgentByID(ctx, agentID)
	return cfg, changed, err
}

func (s *Store) BeginAgentDeletion(ctx context.Context, p store.BeginAgentDeletionParams) (*model.AgentDeletionRecord, error) {
	err := s.withWriteTx(ctx, func(q queryer) error {
		var existingStatus string
		var existingKeepRepo int
		err := q.QueryRowContext(ctx, `SELECT status, keep_repo FROM agent_deletions WHERE agent_id = ?`, p.AgentID).Scan(&existingStatus, &existingKeepRepo)
		if err == nil {
			if (existingKeepRepo == 1) != p.KeepRepo {
				return apierr.New("deletion_keep_repo_conflict", "keepRepo differs from deletion in progress")
			}
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		keep := 0
		if p.KeepRepo {
			keep = 1
		}
		if _, err := q.ExecContext(ctx, `UPDATE agents SET deleting = 1 WHERE id = ?`, p.AgentID); err != nil {
			return err
		}
		if _, err := q.ExecContext(ctx, `
			INSERT INTO agent_deletions (agent_id, tenant_id, agent_key, status, deletion_id, keep_repo, requested_at, workflow_state)
			VALUES (?, ?, ?, 'deleting', ?, ?, ?, 'queued')`,
			p.AgentID, p.TenantID, p.AgentKey, p.DeletionID, keep, p.Now); err != nil {
			return err
		}
		// Cancel queued/running/input_required runs immediately.
		_, err = q.ExecContext(ctx, `
			UPDATE runs SET status = 'cancelled', ended_at = COALESCE(ended_at, ?),
				error_json = COALESCE(error_json, '{"code":"agent_deleting","message":"Agent deleted"}')
			WHERE agent_id = ? AND status IN ('queued', 'running', 'input_required')`, p.Now, p.AgentID)
		if err != nil {
			return err
		}
		_, err = q.ExecContext(ctx, `DELETE FROM active_slots WHERE agent_id = ?`, p.AgentID)
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.GetAgentDeletion(ctx, p.TenantID, p.AgentID)
}

func (s *Store) GetAgentDeletion(ctx context.Context, tenantID, agentID string) (*model.AgentDeletionRecord, error) {
	var rec model.AgentDeletionRecord
	var keepRepo int
	var deletedAt sql.NullInt64
	var errText sql.NullString
	err := s.db.QueryRowContext(ctx, `
		SELECT agent_id, tenant_id, agent_key, status, deletion_id, keep_repo, requested_at, deleted_at, workflow_state, error_text
		FROM agent_deletions WHERE tenant_id = ? AND agent_id = ? LIMIT 1`, tenantID, agentID).
		Scan(&rec.AgentID, &rec.TenantID, &rec.AgentKey, &rec.Status, &rec.DeletionID, &keepRepo, &rec.RequestedAt, &deletedAt, &rec.WorkflowState, &errText)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	rec.Object = "agent_deletion"
	rec.StatusURL = "/v2/agents/" + rec.AgentID + "/deletion"
	rec.KeepRepo = keepRepo == 1
	if deletedAt.Valid {
		v := deletedAt.Int64
		rec.DeletedAt = &v
	}
	if errText.Valid {
		v := errText.String
		rec.Error = &v
	}
	return &rec, nil
}

func (s *Store) CompleteAgentDeletion(ctx context.Context, tenantID, agentID string, now int64) error {
	return s.withWriteTx(ctx, func(q queryer) error {
		if _, err := q.ExecContext(ctx, `DELETE FROM agents WHERE tenant_id = ? AND id = ?`, tenantID, agentID); err != nil {
			return err
		}
		_, err := q.ExecContext(ctx, `
			UPDATE agent_deletions SET status = 'deleted', deleted_at = ?, workflow_state = 'complete'
			WHERE tenant_id = ? AND agent_id = ?`, now, tenantID, agentID)
		return err
	})
}

func (s *Store) GetHistory(ctx context.Context, agentID string, opts store.HistoryQuery) (*store.HistoryPage, error) {
	limit := opts.Limit
	if limit <= 0 || limit > 500 {
		limit = 50
	}
	var rows *sql.Rows
	var err error
	if opts.Before != nil {
		rows, err = s.db.QueryContext(ctx, `
			SELECT seq, run_id, kind, role, head_seq, content_json, tokens_est, created_at
			FROM agent_entries
			WHERE agent_id = ? AND seq < ? AND kind IN ('user', 'assistant', 'tool_result', 'system')
			ORDER BY seq DESC LIMIT ?`, agentID, *opts.Before, limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT seq, run_id, kind, role, head_seq, content_json, tokens_est, created_at
			FROM agent_entries
			WHERE agent_id = ? AND seq > ? AND kind IN ('user', 'assistant', 'tool_result', 'system')
			ORDER BY seq ASC LIMIT ?`, agentID, opts.After, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	msgs := []model.StoredMessage{}
	for rows.Next() {
		var m model.StoredMessage
		var runID sql.NullString
		var kind, contentRaw string
		var headSeq sql.NullInt64
		if err := rows.Scan(&m.Seq, &runID, &kind, &m.Role, &headSeq, &contentRaw, &m.TokensEst, &m.CreatedAt); err != nil {
			return nil, err
		}
		if runID.Valid {
			v := runID.String
			m.RunID = &v
		}
		_ = json.Unmarshal([]byte(contentRaw), &m.Content)
		msgs = append(msgs, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	_ = rows.Close()
	if opts.Before != nil && len(msgs) > 1 {
		for i, j := 0, len(msgs)-1; i < j; i, j = i+1, j-1 {
			msgs[i], msgs[j] = msgs[j], msgs[i]
		}
	}

	var comp *store.CompactionInput
	var compID string
	var compSeq int64
	var compRaw string
	if err := s.db.QueryRowContext(ctx, `
		SELECT seq, content_json FROM agent_entries WHERE agent_id = ? AND kind = 'compaction' ORDER BY seq DESC LIMIT 1`, agentID).
		Scan(&compSeq, &compRaw); err == nil {
		var c model.StoredMessageContent
		_ = json.Unmarshal([]byte(compRaw), &c)
		compID = fmt.Sprintf("cmp_%d", compSeq)
		comp = &store.CompactionInput{ID: compID, UpToSeq: compSeq, Summary: c.Text}
	}

	nextAfter := opts.After
	if len(msgs) > 0 {
		nextAfter = msgs[len(msgs)-1].Seq
	}
	var nextBefore *int64
	if opts.Before != nil && len(msgs) > 0 && msgs[0].Seq > 1 {
		nb := msgs[0].Seq
		nextBefore = &nb
	}
	return &store.HistoryPage{
		Messages:   msgs,
		Compaction: comp,
		NextAfter:  nextAfter,
		NextBefore: nextBefore,
	}, nil
}

func (s *Store) ImportHistory(ctx context.Context, agentID string, messages []model.StoredMessage, appendMode bool, compaction *store.CompactionInput) (int, bool, int, error) {
	var imported int
	var alreadyImported bool
	var total int

	err := s.withWriteTx(ctx, func(q queryer) error {
		var existing int
		if err := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM agent_entries WHERE agent_id = ?`, agentID).Scan(&existing); err != nil {
			return err
		}
		if existing > 0 && !appendMode {
			alreadyImported = true
			total = existing
			return nil
		}
		var maxSeq int64
		_ = q.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) FROM agent_entries WHERE agent_id = ?`, agentID).Scan(&maxSeq)
		seq := maxSeq
		for _, m := range messages {
			seq++
			kind := model.EntryUser
			switch m.Role {
			case "assistant":
				kind = model.EntryAssistant
			case "tool":
				kind = model.EntryToolResult
			case "system":
				kind = model.EntrySystem
			}
			raw, _ := json.Marshal(m.Content)
			if _, err := q.ExecContext(ctx, `
				INSERT INTO agent_entries (agent_id, seq, run_id, kind, role, content_json, tokens_est, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				agentID, seq, m.RunID, string(kind), m.Role, string(raw), m.TokensEst, m.CreatedAt); err != nil {
				return err
			}
			imported++
		}
		if compaction != nil {
			seq++
			raw, _ := json.Marshal(model.StoredMessageContent{Text: compaction.Summary})
			if _, err := q.ExecContext(ctx, `
				INSERT INTO agent_entries (agent_id, seq, run_id, kind, role, head_seq, content_json, tokens_est, created_at)
				VALUES (?, ?, NULL, 'compaction', 'system', ?, ?, ?, ?)`,
				agentID, seq, seq, string(raw), model.EstimateTokens(compaction.Summary), 0); err != nil {
				return err
			}
		}
		if _, err := q.ExecContext(ctx, `UPDATE agents SET entry_seq = ? WHERE id = ?`, seq, agentID); err != nil {
			return err
		}
		_ = q.QueryRowContext(ctx, `SELECT COUNT(*) FROM agent_entries WHERE agent_id = ? AND kind IN ('user','assistant','tool_result','system')`, agentID).Scan(&total)
		return nil
	})
	return imported, alreadyImported, total, err
}

func (s *Store) ForkAgent(ctx context.Context, p store.ForkAgentParams) (*model.AgentConfig, error) {
	err := s.withWriteTx(ctx, func(q queryer) error {
		row := q.QueryRowContext(ctx, `SELECT `+agentSelectCols+` FROM agents WHERE tenant_id = ? AND id = ? LIMIT 1`, p.SourceTenantID, p.SourceAgentID)
		src, err := scanAgentRow(row)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return store.ErrNotFound
			}
			return err
		}
		if src.Deleting {
			return apierr.New("fork_source_deleted", "Source agent is being deleted")
		}

		var runningCount int
		_ = q.QueryRowContext(ctx, `SELECT COUNT(*) FROM runs WHERE agent_id = ? AND status = 'running'`, p.SourceAgentID).Scan(&runningCount)
		if runningCount > 0 && p.AtSeq == nil {
			return apierr.New("fork_point_running", "Cannot fork while a run is active without specifying atSeq")
		}

		// Read source entries to determine cutoff (extending past assistant tool calls so forked
		// conversation never ends with dangling unanswered tool_calls).
		rows, err := q.QueryContext(ctx, `SELECT seq, run_id, kind, role, head_seq, content_json, tokens_est, created_at FROM agent_entries WHERE agent_id = ? ORDER BY seq ASC`, p.SourceAgentID)
		if err != nil {
			return err
		}
		var entries []model.AgentEntry
		for rows.Next() {
			var e model.AgentEntry
			var runID sql.NullString
			var headSeq sql.NullInt64
			var cRaw string
			if err := rows.Scan(&e.Seq, &runID, &e.Kind, &e.Role, &headSeq, &cRaw, &e.TokensEst, &e.CreatedAt); err != nil {
				_ = rows.Close()
				return err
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
			entries = append(entries, e)
		}
		_ = rows.Close()

		cutoffSeq := int64(0)
		if len(entries) > 0 {
			cutoffSeq = entries[len(entries)-1].Seq
		}
		if p.AtSeq != nil {
			cutoffSeq = *p.AtSeq
			found := false
			for idx, e := range entries {
				if e.Seq == cutoffSeq {
					found = true
					// Extend across paired tool results if atSeq lands on an assistant turn with toolCalls
					if e.Kind == model.EntryAssistant && len(e.Content.ToolCalls) > 0 {
						needed := make(map[string]bool, len(e.Content.ToolCalls))
						for _, tc := range e.Content.ToolCalls {
							needed[tc.ID] = true
						}
						for j := idx + 1; j < len(entries) && len(needed) > 0; j++ {
							if entries[j].Kind == model.EntryToolResult && needed[entries[j].Content.ToolCallID] {
								delete(needed, entries[j].Content.ToolCallID)
								cutoffSeq = entries[j].Seq
							} else if entries[j].Kind != model.EntryToolResult {
								break
							}
						}
					}
					break
				}
			}
			if !found && *p.AtSeq != 0 {
				return apierr.New("fork_point_invalid", fmt.Sprintf("Sequence %d not found in agent history", *p.AtSeq))
			}
		}

		dst := *src
		dst.ID = p.NewAgentID
		dst.Key = p.NewKey
		dst.TokenHash = p.TokenHash
		dst.SealedToken = p.SealedToken
		dst.CreatedAt = p.Now
		dst.UpdatedAt = p.Now
		dst.CrashStrikes = 0
		dst.CrashStrikesAt = 0
		dst.CrashSealed = false
		dst.LastRunID = nil
		dst.LastRunStatus = nil
		dst.LastRunAt = nil
		dst.LastRunErrorCode = nil
		dst.LastRunProviderError = nil
		if p.Instructions != nil {
			dst.Instructions = *p.Instructions
		}
		if p.ToolIdentity != nil {
			dst.ToolIdentity = p.ToolIdentity
		}

		cfgRaw, _ := json.Marshal(dst)
		follows := 0
		if dst.FollowsDefault {
			follows = 1
		}
		if _, err := q.ExecContext(ctx, `
			INSERT INTO agents (
				id, tenant_id, agent_key, agent_key_lc, token_hash, sealed_token,
				model, follows_default, key_scope, definition_slug, repo_id, branch,
				config_json, entry_seq, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			dst.ID, dst.TenantID, dst.Key, strings.ToLower(dst.Key), dst.TokenHash, dst.SealedToken,
			dst.Model, follows, dst.KeyScope, dst.Definition, dst.RepoID, dst.Branch,
			string(cfgRaw), cutoffSeq, dst.CreatedAt, dst.UpdatedAt,
		); err != nil {
			if isUniqueConstraint(err) {
				return store.ErrConflict
			}
			return err
		}

		for _, e := range entries {
			if e.Seq > cutoffSeq {
				break
			}
			cRaw, _ := json.Marshal(e.Content)
			if _, err := q.ExecContext(ctx, `
				INSERT INTO agent_entries (agent_id, seq, run_id, kind, role, head_seq, content_json, tokens_est, created_at)
				VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
				dst.ID, e.Seq, string(e.Kind), e.Role, e.HeadSeq, string(cRaw), e.TokensEst, e.CreatedAt); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return s.GetAgentByID(ctx, p.NewAgentID)
}
