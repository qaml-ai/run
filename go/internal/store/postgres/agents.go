package postgres

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

const agentSelectCols = `
	config_json, token_hash, sealed_token, follows_default,
	deleting, fork_seeding, event_seq,
	crash_strikes, crash_strikes_at, crash_sealed,
	last_run_id, last_run_status, last_run_at, last_run_error_code, last_run_provider_error,
	created_at, updated_at`

func scanAgentRow(scanner pgx.Row) (*model.AgentConfig, error) {
	var cfgRaw []byte
	var tokenHash, sealedToken string
	var followsDefault, deleting, forkSeeding, crashSealed bool
	var eventSeq, crashStrikesAt, createdAt, updatedAt int64
	var crashStrikes int
	var lastRunID, lastRunStatus, lastRunErr, lastRunProvErr sql.NullString
	var lastRunAt sql.NullInt64

	if err := scanner.Scan(
		&cfgRaw, &tokenHash, &sealedToken, &followsDefault,
		&deleting, &forkSeeding, &eventSeq,
		&crashStrikes, &crashStrikesAt, &crashSealed,
		&lastRunID, &lastRunStatus, &lastRunAt, &lastRunErr, &lastRunProvErr,
		&createdAt, &updatedAt,
	); err != nil {
		return nil, err
	}
	var cfg model.AgentConfig
	if err := json.Unmarshal(cfgRaw, &cfg); err != nil {
		return nil, err
	}
	cfg.TokenHash = tokenHash
	cfg.SealedToken = sealedToken
	cfg.FollowsDefault = followsDefault
	cfg.Deleting = deleting
	cfg.ForkSeeding = forkSeeding
	cfg.EventSeq = eventSeq
	cfg.CrashStrikes = crashStrikes
	cfg.CrashStrikesAt = crashStrikesAt
	cfg.CrashSealed = crashSealed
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

func (s *Store) UpsertAgent(ctx context.Context, p store.UpsertAgentParams) (*model.AgentConfig, bool, error) {
	var created bool
	var outID string
	err := s.withTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, "upsert:"+p.Config.TenantID+":"+p.Config.Key); err != nil {
			return err
		}
		var existingID, existingTokenHash, existingSealedToken string
		var existingCreatedAt int64
		var deleting bool
		err := tx.QueryRow(ctx, `
			SELECT id, token_hash, sealed_token, created_at, deleting
			FROM agents WHERE tenant_id = $1 AND (agent_key = $2 OR id = $3) LIMIT 1`,
			p.Config.TenantID, p.Config.Key, p.Config.Key).
			Scan(&existingID, &existingTokenHash, &existingSealedToken, &existingCreatedAt, &deleting)
		if err == nil {
			if p.CreateOnly {
				return store.ErrConflict
			}
			if deleting {
				return apierr.New("agent_deleting", "Agent deletion is in progress")
			}
			p.Config.ID = existingID
			p.Config.TokenHash = existingTokenHash
			p.Config.SealedToken = existingSealedToken
			p.Config.CreatedAt = existingCreatedAt
			created = false
		} else if errors.Is(err, pgx.ErrNoRows) {
			if p.CreateOnly {
				var delStatus string
				dErr := tx.QueryRow(ctx, `SELECT status FROM agent_deletions WHERE tenant_id = $1 AND agent_key = $2 ORDER BY requested_at DESC LIMIT 1`, p.Config.TenantID, p.Config.Key).Scan(&delStatus)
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
		_, err = tx.Exec(ctx, `
			INSERT INTO agents (
				id, tenant_id, agent_key, agent_key_lc, token_hash, sealed_token,
				model, follows_default, key_scope, definition_slug, repo_id, branch,
				config_json, created_at, updated_at
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15)
			ON CONFLICT (id) DO UPDATE SET
				model = EXCLUDED.model,
				follows_default = EXCLUDED.follows_default,
				key_scope = EXCLUDED.key_scope,
				definition_slug = EXCLUDED.definition_slug,
				repo_id = EXCLUDED.repo_id,
				branch = EXCLUDED.branch,
				config_json = EXCLUDED.config_json,
				updated_at = EXCLUDED.updated_at`,
			p.Config.ID, p.Config.TenantID, p.Config.Key, strings.ToLower(p.Config.Key),
			p.Config.TokenHash, p.Config.SealedToken, p.Config.Model, p.Config.FollowsDefault,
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
	row := s.pool.QueryRow(ctx, `SELECT `+agentSelectCols+` FROM agents WHERE tenant_id = $1 AND (id = $2 OR agent_key = $3) LIMIT 1`,
		tenantID, idOrKey, idOrKey)
	cfg, err := scanAgentRow(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	return cfg, err
}

func (s *Store) GetAgentByID(ctx context.Context, agentID string) (*model.AgentConfig, error) {
	row := s.pool.QueryRow(ctx, `SELECT `+agentSelectCols+` FROM agents WHERE id = $1 LIMIT 1`, agentID)
	cfg, err := scanAgentRow(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	return cfg, err
}

func escapeLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

func (s *Store) ListAgents(ctx context.Context, tenantID string, opts store.ListAgentsOptions) (*store.ListAgentsResult, error) {
	where := []string{"a.tenant_id = $1"}
	args := []any{tenantID}
	idx := 2
	if opts.Prefix != "" {
		lc := escapeLike(strings.ToLower(opts.Prefix)) + "%"
		raw := escapeLike(opts.Prefix) + "%"
		where = append(where, fmt.Sprintf(`(a.agent_key_lc LIKE $%d ESCAPE '\' OR a.id LIKE $%d ESCAPE '\')`, idx, idx+1))
		args = append(args, lc, raw)
		idx += 2
	}
	if opts.DefinitionID != "" {
		where = append(where, fmt.Sprintf("a.definition_slug = $%d", idx))
		args = append(args, opts.DefinitionID)
		idx++
	}
	whereSQL := strings.Join(where, " AND ")

	var total int
	if err := s.pool.QueryRow(ctx, "SELECT COUNT(*) FROM agents a WHERE "+whereSQL, args...).Scan(&total); err != nil {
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
		FROM agents a WHERE %s ORDER BY %s LIMIT $%d OFFSET $%d`, whereSQL, orderBy, idx, idx+1)
	qArgs := append(append([]any{}, args...), limit+1, offset)
	rows, err := s.pool.Query(ctx, q, qArgs...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	entries := []model.AgentListEntry{}
	for rows.Next() {
		var e model.AgentListEntry
		var follows bool
		var busy int
		var keyScope, defSlug, repoID, lrID, lrStatus, lrErr, lrProvErr sql.NullString
		var lrAt sql.NullInt64
		if err := rows.Scan(&e.ID, &e.Key, &e.Model, &follows, &keyScope, &defSlug, &repoID, &e.Branch,
			&lrID, &lrStatus, &lrAt, &lrErr, &lrProvErr, &e.CreatedAt, &e.UpdatedAt, &busy); err != nil {
			return nil, err
		}
		e.EffectiveModel = e.Model
		if follows {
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

	var nextCursor *string
	if opts.Paged && len(entries) > limit {
		entries = entries[:limit]
		tok := base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf("off:%d", offset+limit)))
		nextCursor = &tok
	} else if !opts.Paged && len(entries) > limit {
		entries = entries[:limit]
	}

	res := &store.ListAgentsResult{Agents: entries, NextCursor: nextCursor, Total: total}
	_ = s.pool.QueryRow(ctx, `SELECT COUNT(*) FROM agents WHERE tenant_id = $1 AND last_run_status = 'input_required'`, tenantID).Scan(&res.CountsNeedsInput)
	_ = s.pool.QueryRow(ctx, `SELECT COUNT(*) FROM agents WHERE tenant_id = $1 AND last_run_status = 'failed'`, tenantID).Scan(&res.CountsFailed)
	_ = s.pool.QueryRow(ctx, `SELECT COUNT(*) FROM agents WHERE tenant_id = $1`, tenantID).Scan(&res.CountsTotal)
	return res, nil
}

func (s *Store) UpdateAgentModelIfIdle(ctx context.Context, agentID, modelStr, expectedModel string, keyScope *string, hasKeyScope bool, followsDefault bool) (*model.AgentConfig, bool, error) {
	var changed bool
	err := s.withTx(ctx, func(tx pgx.Tx) error {
		var busy int
		_ = tx.QueryRow(ctx, `SELECT COUNT(*) FROM runs WHERE agent_id = $1 AND status IN ('queued','running','input_required')`, agentID).Scan(&busy)
		if busy > 0 {
			return apierr.New("agent_busy", "Cannot change model while agent has active or queued runs")
		}
		row := tx.QueryRow(ctx, `SELECT `+agentSelectCols+` FROM agents WHERE id = $1 FOR UPDATE`, agentID)
		cfg, err := scanAgentRow(row)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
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
		_, err = tx.Exec(ctx, `UPDATE agents SET model = $1, follows_default = $2, key_scope = $3, config_json = $4::jsonb WHERE id = $5`,
			cfg.Model, followsDefault, cfg.KeyScope, string(cfgRaw), agentID)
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
	err := s.withTx(ctx, func(tx pgx.Tx) error {
		var busy int
		_ = tx.QueryRow(ctx, `SELECT COUNT(*) FROM runs WHERE agent_id = $1 AND status IN ('queued','running','input_required')`, agentID).Scan(&busy)
		if busy > 0 {
			return apierr.New("agent_busy", "Cannot change spend limit while agent has active or queued runs")
		}
		row := tx.QueryRow(ctx, `SELECT `+agentSelectCols+` FROM agents WHERE id = $1 FOR UPDATE`, agentID)
		cfg, err := scanAgentRow(row)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return store.ErrNotFound
			}
			return err
		}
		if cfg.SpendLimitUSD != expectedSpendLimitUSD {
			return apierr.New("spend_limit_changed", fmt.Sprintf("Expected spend limit %.6f, found %.6f", expectedSpendLimitUSD, cfg.SpendLimitUSD))
		}
		cfg.SpendLimitUSD = spendLimitUSD
		cfgRaw, _ := json.Marshal(cfg)
		_, err = tx.Exec(ctx, `UPDATE agents SET config_json = $1::jsonb WHERE id = $2`, string(cfgRaw), agentID)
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
	err := s.withTx(ctx, func(tx pgx.Tx) error {
		var existingStatus string
		var existingKeepRepo bool
		err := tx.QueryRow(ctx, `SELECT status, keep_repo FROM agent_deletions WHERE agent_id = $1 FOR UPDATE`, p.AgentID).Scan(&existingStatus, &existingKeepRepo)
		if err == nil {
			if existingKeepRepo != p.KeepRepo {
				return apierr.New("deletion_keep_repo_conflict", "keepRepo differs from deletion in progress")
			}
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE agents SET deleting = TRUE WHERE id = $1`, p.AgentID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO agent_deletions (agent_id, tenant_id, agent_key, status, deletion_id, keep_repo, requested_at, workflow_state)
			VALUES ($1, $2, $3, 'deleting', $4, $5, $6, 'queued')`,
			p.AgentID, p.TenantID, p.AgentKey, p.DeletionID, p.KeepRepo, p.Now); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE runs SET status = 'cancelled', ended_at = COALESCE(ended_at, $1),
				error_json = COALESCE(error_json, '{"code":"agent_deleting","message":"Agent deleted"}'::jsonb)
			WHERE agent_id = $2 AND status IN ('queued', 'running', 'input_required')`, p.Now, p.AgentID); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `DELETE FROM active_slots WHERE agent_id = $1`, p.AgentID)
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.GetAgentDeletion(ctx, p.TenantID, p.AgentID)
}

func (s *Store) GetAgentDeletion(ctx context.Context, tenantID, agentID string) (*model.AgentDeletionRecord, error) {
	var rec model.AgentDeletionRecord
	var deletedAt sql.NullInt64
	var errText sql.NullString
	err := s.pool.QueryRow(ctx, `
		SELECT agent_id, tenant_id, agent_key, status, deletion_id, keep_repo, requested_at, deleted_at, workflow_state, error_text
		FROM agent_deletions WHERE tenant_id = $1 AND agent_id = $2 LIMIT 1`, tenantID, agentID).
		Scan(&rec.AgentID, &rec.TenantID, &rec.AgentKey, &rec.Status, &rec.DeletionID, &rec.KeepRepo, &rec.RequestedAt, &deletedAt, &rec.WorkflowState, &errText)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	rec.Object = "agent_deletion"
	rec.StatusURL = "/v2/agents/" + rec.AgentID + "/deletion"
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
	return s.withTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM agents WHERE tenant_id = $1 AND id = $2`, tenantID, agentID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `
			UPDATE agent_deletions SET status = 'deleted', deleted_at = $1, workflow_state = 'complete'
			WHERE tenant_id = $2 AND agent_id = $3`, now, tenantID, agentID)
		return err
	})
}

func (s *Store) GetHistory(ctx context.Context, agentID string, opts store.HistoryQuery) (*store.HistoryPage, error) {
	limit := opts.Limit
	if limit <= 0 || limit > 500 {
		limit = 50
	}
	var rows pgx.Rows
	var err error
	if opts.Before != nil {
		rows, err = s.pool.Query(ctx, `
			SELECT seq, run_id, kind, role, head_seq, content_json, tokens_est, created_at
			FROM agent_entries
			WHERE agent_id = $1 AND seq < $2 AND kind IN ('user', 'assistant', 'tool_result', 'system')
			ORDER BY seq DESC LIMIT $3`, agentID, *opts.Before, limit)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT seq, run_id, kind, role, head_seq, content_json, tokens_est, created_at
			FROM agent_entries
			WHERE agent_id = $1 AND seq > $2 AND kind IN ('user', 'assistant', 'tool_result', 'system')
			ORDER BY seq ASC LIMIT $3`, agentID, opts.After, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	msgs := []model.StoredMessage{}
	for rows.Next() {
		var m model.StoredMessage
		var runID sql.NullString
		var kind string
		var headSeq sql.NullInt64
		var contentRaw []byte
		if err := rows.Scan(&m.Seq, &runID, &kind, &m.Role, &headSeq, &contentRaw, &m.TokensEst, &m.CreatedAt); err != nil {
			return nil, err
		}
		if runID.Valid {
			v := runID.String
			m.RunID = &v
		}
		_ = json.Unmarshal(contentRaw, &m.Content)
		msgs = append(msgs, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if opts.Before != nil && len(msgs) > 1 {
		for i, j := 0, len(msgs)-1; i < j; i, j = i+1, j-1 {
			msgs[i], msgs[j] = msgs[j], msgs[i]
		}
	}

	var comp *store.CompactionInput
	var compSeq int64
	var compRaw []byte
	if err := s.pool.QueryRow(ctx, `
		SELECT seq, content_json FROM agent_entries WHERE agent_id = $1 AND kind = 'compaction' ORDER BY seq DESC LIMIT 1`, agentID).
		Scan(&compSeq, &compRaw); err == nil {
		var c model.StoredMessageContent
		_ = json.Unmarshal(compRaw, &c)
		comp = &store.CompactionInput{ID: fmt.Sprintf("cmp_%d", compSeq), UpToSeq: compSeq, Summary: c.Text}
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
	return &store.HistoryPage{Messages: msgs, Compaction: comp, NextAfter: nextAfter, NextBefore: nextBefore}, nil
}

func (s *Store) ImportHistory(ctx context.Context, agentID string, messages []model.StoredMessage, appendMode bool, compaction *store.CompactionInput) (int, bool, int, error) {
	var imported int
	var alreadyImported bool
	var total int

	err := s.withTx(ctx, func(tx pgx.Tx) error {
		var existing int
		if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM agent_entries WHERE agent_id = $1`, agentID).Scan(&existing); err != nil {
			return err
		}
		if existing > 0 && !appendMode {
			alreadyImported = true
			total = existing
			return nil
		}
		var seq int64
		_ = tx.QueryRow(ctx, `SELECT COALESCE(MAX(seq), 0) FROM agent_entries WHERE agent_id = $1`, agentID).Scan(&seq)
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
			if _, err := tx.Exec(ctx, `
				INSERT INTO agent_entries (agent_id, seq, run_id, kind, role, content_json, tokens_est, created_at)
				VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
				agentID, seq, m.RunID, string(kind), m.Role, string(raw), m.TokensEst, m.CreatedAt); err != nil {
				return err
			}
			imported++
		}
		if compaction != nil {
			seq++
			raw, _ := json.Marshal(model.StoredMessageContent{Text: compaction.Summary})
			if _, err := tx.Exec(ctx, `
				INSERT INTO agent_entries (agent_id, seq, run_id, kind, role, head_seq, content_json, tokens_est, created_at)
				VALUES ($1, $2, NULL, 'compaction', 'system', $3, $4::jsonb, $5, 0)`,
				agentID, seq, seq, string(raw), model.EstimateTokens(compaction.Summary)); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE agents SET entry_seq = $1 WHERE id = $2`, seq, agentID); err != nil {
			return err
		}
		_ = tx.QueryRow(ctx, `SELECT COUNT(*) FROM agent_entries WHERE agent_id = $1 AND kind IN ('user','assistant','tool_result','system')`, agentID).Scan(&total)
		return nil
	})
	return imported, alreadyImported, total, err
}

func (s *Store) ForkAgent(ctx context.Context, p store.ForkAgentParams) (*model.AgentConfig, error) {
	err := s.withTx(ctx, func(tx pgx.Tx) error {
		row := tx.QueryRow(ctx, `SELECT `+agentSelectCols+` FROM agents WHERE tenant_id = $1 AND id = $2 LIMIT 1`, p.SourceTenantID, p.SourceAgentID)
		src, err := scanAgentRow(row)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return store.ErrNotFound
			}
			return err
		}
		if src.Deleting {
			return apierr.New("fork_source_deleted", "Source agent is being deleted")
		}
		var runningCount int
		_ = tx.QueryRow(ctx, `SELECT COUNT(*) FROM runs WHERE agent_id = $1 AND status = 'running'`, p.SourceAgentID).Scan(&runningCount)
		if runningCount > 0 && p.AtSeq == nil {
			return apierr.New("fork_point_running", "Cannot fork while a run is active without specifying atSeq")
		}

		rows, err := tx.Query(ctx, `SELECT seq, run_id, kind, role, head_seq, content_json, tokens_est, created_at FROM agent_entries WHERE agent_id = $1 ORDER BY seq ASC`, p.SourceAgentID)
		if err != nil {
			return err
		}
		var entries []model.AgentEntry
		for rows.Next() {
			var e model.AgentEntry
			var runID sql.NullString
			var headSeq sql.NullInt64
			var cRaw []byte
			if err := rows.Scan(&e.Seq, &runID, &e.Kind, &e.Role, &headSeq, &cRaw, &e.TokensEst, &e.CreatedAt); err != nil {
				rows.Close()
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
			_ = json.Unmarshal(cRaw, &e.Content)
			entries = append(entries, e)
		}
		rows.Close()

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
		if _, err := tx.Exec(ctx, `
			INSERT INTO agents (
				id, tenant_id, agent_key, agent_key_lc, token_hash, sealed_token,
				model, follows_default, key_scope, definition_slug, repo_id, branch,
				config_json, entry_seq, created_at, updated_at
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16)`,
			dst.ID, dst.TenantID, dst.Key, strings.ToLower(dst.Key), dst.TokenHash, dst.SealedToken,
			dst.Model, dst.FollowsDefault, dst.KeyScope, dst.Definition, dst.RepoID, dst.Branch,
			string(cfgRaw), cutoffSeq, dst.CreatedAt, dst.UpdatedAt,
		); err != nil {
			return store.ErrConflict
		}
		for _, e := range entries {
			if e.Seq > cutoffSeq {
				break
			}
			cRaw, _ := json.Marshal(e.Content)
			if _, err := tx.Exec(ctx, `
				INSERT INTO agent_entries (agent_id, seq, run_id, kind, role, head_seq, content_json, tokens_est, created_at)
				VALUES ($1, $2, NULL, $3, $4, $5, $6::jsonb, $7, $8)`,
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
