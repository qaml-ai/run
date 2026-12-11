package s3store

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

type agentKeyPtrDoc struct {
	AgentID string `json:"agentId"`
}

type agentConfigDoc struct {
	model.AgentConfig
	TokenHash   string `json:"tokenHash"`
	SealedToken string `json:"sealedToken"`
	FollowsDef  bool   `json:"followsDefault"`
	Deleting    bool   `json:"deleting"`
	ForkSeeding bool   `json:"forkSeeding"`
}

func (d agentConfigDoc) toModel() *model.AgentConfig {
	ag := d.AgentConfig
	ag.TokenHash = d.TokenHash
	ag.SealedToken = d.SealedToken
	ag.FollowsDefault = d.FollowsDef
	ag.Deleting = d.Deleting
	ag.ForkSeeding = d.ForkSeeding
	if ag.Tools == nil {
		ag.Tools = []model.CustomToolSpec{}
	}
	if ag.MCPServers == nil {
		ag.MCPServers = []model.McpServerSpec{}
	}
	if ag.Builtins == nil {
		ag.Builtins = []string{}
	}
	if ag.Skills == nil {
		ag.Skills = []string{}
	}
	return &ag
}

type agentIdxDoc struct {
	ID             string  `json:"id"`
	Key            string  `json:"key"`
	KeyLC          string  `json:"keyLc"`
	Model          string  `json:"model"`
	FollowsDefault bool    `json:"followsDefault"`
	KeyScope       *string `json:"keyScope,omitempty"`
	Definition     *string `json:"definition,omitempty"`
	RepoID         *string `json:"repoId,omitempty"`
	Branch         string  `json:"branch"`
	LastRunID      *string `json:"lastRunId,omitempty"`
	LastRunStatus  *string `json:"lastRunStatus,omitempty"`
	LastRunAt      *int64  `json:"lastRunAt,omitempty"`
	LastRunErrCode *string `json:"lastRunErrorCode,omitempty"`
	LastRunProvErr *string `json:"lastRunProviderError,omitempty"`
	CreatedAt      int64   `json:"createdAt"`
	UpdatedAt      int64   `json:"updatedAt"`
}

func agentConfigKey(aid string) string      { return "agents/" + aid + "/config.json" }
func agentLeaseKey(aid string) string       { return "agents/" + aid + "/lease.json" }
func agentHeadKey(aid string) string        { return "agents/" + aid + "/head.json" }
func agentRunObjKey(aid, rid string) string { return "agents/" + aid + "/runs/" + rid + ".json" }
func agentIdempKey(aid, hash string) string {
	return "agents/" + aid + "/idempotency/" + hash + ".json"
}
func tenantAgentKeyPtrKey(tid, k string) string {
	return "tenants/" + tid + "/agent_keys/" + urlSafe(k) + ".json"
}
func tenantAgentIdxKey(tid, aid string) string {
	return "tenants/" + tid + "/agents_idx/" + aid + ".json"
}
func deletionRecordKey(tid, aid string) string {
	return "tenants/" + tid + "/deletions/" + aid + ".json"
}
func deletionKeyPtrKey(tid, akey string) string {
	return "tenants/" + tid + "/deletion_keys/" + urlSafe(akey) + ".json"
}

func (s *Store) UpsertAgent(ctx context.Context, p store.UpsertAgentParams) (*model.AgentConfig, bool, error) {
	keyPtrPath := tenantAgentKeyPtrKey(p.Config.TenantID, p.Config.Key)

	if p.CreateOnly {
		// Check pending deletion of same key.
		if dp, _, dErr := getJSON[agentKeyPtrDoc](ctx, s.blobs, deletionKeyPtrKey(p.Config.TenantID, p.Config.Key)); dErr == nil {
			if delRec, _, drErr := getJSON[model.AgentDeletionRecord](ctx, s.blobs, deletionRecordKey(p.Config.TenantID, dp.AgentID)); drErr == nil && delRec.Status == "deleting" {
				return nil, false, store.ErrConflict
			}
		}
		if _, err := putJSONIfNotExists(ctx, s.blobs, keyPtrPath, agentKeyPtrDoc{AgentID: p.Config.ID}); err != nil {
			if errors.Is(err, store.ErrPreconditionFailed) {
				return nil, false, store.ErrConflict
			}
			return nil, false, err
		}
		created := true
		if err := s.writeNewAgentObjects(ctx, p.Config); err != nil {
			return nil, false, err
		}
		out, gErr := s.GetAgentByID(ctx, p.Config.ID)
		return out, created, gErr
	}

	// Non-create-only upsert: check if key already points to existing agent ID.
	var targetID string
	var created bool
	ptr, _, err := getJSON[agentKeyPtrDoc](ctx, s.blobs, keyPtrPath)
	if err == nil && ptr.AgentID != "" {
		targetID = ptr.AgentID
	} else if agByID, _, bErr := getJSON[agentConfigDoc](ctx, s.blobs, agentConfigKey(p.Config.Key)); bErr == nil && agByID.TenantID == p.Config.TenantID {
		targetID = agByID.ID
	}

	if targetID != "" {
		doc, err := casJSON[agentConfigDoc](ctx, s.blobs, agentConfigKey(targetID), nil, func(cur *agentConfigDoc) error {
			if cur.Deleting {
				return apierr.New("agent_deleting", "Agent deletion is in progress")
			}
			cfg := p.Config
			cfg.ID = cur.ID
			cfg.CreatedAt = cur.CreatedAt
			cur.AgentConfig = cfg
			cur.FollowsDef = cfg.FollowsDefault
			return nil
		})
		if err != nil {
			return nil, false, err
		}
		_ = s.syncAgentIdx(ctx, doc.toModel(), nil)
		return doc.toModel(), false, nil
	}

	// Claim key atomically for new agent.
	if _, err := putJSONIfNotExists(ctx, s.blobs, keyPtrPath, agentKeyPtrDoc{AgentID: p.Config.ID}); err != nil {
		if errors.Is(err, store.ErrPreconditionFailed) {
			// Lost create race; retry update path cleanly.
			return s.UpsertAgent(ctx, p)
		}
		return nil, false, err
	}
	created = true
	if err := s.writeNewAgentObjects(ctx, p.Config); err != nil {
		return nil, false, err
	}
	out, gErr := s.GetAgentByID(ctx, p.Config.ID)
	return out, created, gErr
}

func (s *Store) writeNewAgentObjects(ctx context.Context, cfg model.AgentConfig) error {
	doc := agentConfigDoc{
		AgentConfig: cfg,
		TokenHash:   cfg.TokenHash,
		SealedToken: cfg.SealedToken,
		FollowsDef:  cfg.FollowsDefault,
		Deleting:    cfg.Deleting,
		ForkSeeding: cfg.ForkSeeding,
	}
	if _, err := putJSON(ctx, s.blobs, agentConfigKey(cfg.ID), doc); err != nil {
		return err
	}
	if _, err := putJSONIfNotExists(ctx, s.blobs, agentHeadKey(cfg.ID), agentHead{
		AgentID:   cfg.ID,
		TenantID:  cfg.TenantID,
		UpdatedAt: cfg.CreatedAt,
	}); err != nil && !errors.Is(err, store.ErrPreconditionFailed) {
		return err
	}
	return s.syncAgentIdx(ctx, &cfg, nil)
}

func (s *Store) syncAgentIdx(ctx context.Context, ag *model.AgentConfig, lastRun *model.RunRecord) error {
	_, err := casJSON[agentIdxDoc](ctx, s.blobs, tenantAgentIdxKey(ag.TenantID, ag.ID), func() *agentIdxDoc {
		return &agentIdxDoc{ID: ag.ID, CreatedAt: ag.CreatedAt}
	}, func(idx *agentIdxDoc) error {
		idx.ID = ag.ID
		idx.Key = ag.Key
		idx.KeyLC = strings.ToLower(ag.Key)
		idx.Model = ag.Model
		idx.FollowsDefault = ag.FollowsDefault
		idx.KeyScope = ag.KeyScope
		idx.Definition = ag.Definition
		idx.RepoID = ag.RepoID
		idx.Branch = ag.Branch
		idx.CreatedAt = ag.CreatedAt
		idx.UpdatedAt = ag.UpdatedAt
		if lastRun != nil {
			rid := lastRun.ID
			rst := string(lastRun.Status)
			rat := lastRun.StartedAt
			if lastRun.EndedAt != nil {
				rat = *lastRun.EndedAt
			}
			idx.LastRunID = &rid
			idx.LastRunStatus = &rst
			idx.LastRunAt = &rat
			if lastRun.Error != nil {
				ec := lastRun.Error.Code
				pe := lastRun.Error.ProviderError
				idx.LastRunErrCode = &ec
				idx.LastRunProvErr = &pe
			} else {
				idx.LastRunErrCode = nil
				idx.LastRunProvErr = nil
			}
		}
		return nil
	})
	return err
}

func (s *Store) GetAgent(ctx context.Context, tenantID, idOrKey string) (*model.AgentConfig, error) {
	// Direct ID lookup first.
	if doc, _, err := getJSON[agentConfigDoc](ctx, s.blobs, agentConfigKey(idOrKey)); err == nil && doc.TenantID == tenantID {
		return s.enrichAgent(ctx, doc.toModel()), nil
	}
	ptr, _, err := getJSON[agentKeyPtrDoc](ctx, s.blobs, tenantAgentKeyPtrKey(tenantID, idOrKey))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	doc, _, err := getJSON[agentConfigDoc](ctx, s.blobs, agentConfigKey(ptr.AgentID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if doc.TenantID != tenantID {
		return nil, store.ErrNotFound
	}
	return s.enrichAgent(ctx, doc.toModel()), nil
}

func (s *Store) GetAgentByID(ctx context.Context, agentID string) (*model.AgentConfig, error) {
	doc, _, err := getJSON[agentConfigDoc](ctx, s.blobs, agentConfigKey(agentID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return s.enrichAgent(ctx, doc.toModel()), nil
}

func (s *Store) enrichAgent(ctx context.Context, ag *model.AgentConfig) *model.AgentConfig {
	if h, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(ag.ID)); err == nil {
		ag.EventSeq = h.EventSeq
		ag.CrashStrikes = h.CrashStrikes
		ag.CrashStrikesAt = h.CrashStrikesAt
	}
	if idx, _, err := getJSON[agentIdxDoc](ctx, s.blobs, tenantAgentIdxKey(ag.TenantID, ag.ID)); err == nil {
		ag.LastRunID = idx.LastRunID
		ag.LastRunStatus = idx.LastRunStatus
		ag.LastRunAt = idx.LastRunAt
		ag.LastRunErrorCode = idx.LastRunErrCode
		ag.LastRunProviderError = idx.LastRunProvErr
	}
	return ag
}

func (s *Store) ListAgents(ctx context.Context, tenantID string, opts store.ListAgentsOptions) (*store.ListAgentsResult, error) {
	metas, err := s.blobs.List(ctx, "tenants/"+tenantID+"/agents_idx/", "", 1000)
	if err != nil {
		return nil, err
	}
	var all []agentIdxDoc
	var needsInput, failed int
	prefixLC := strings.ToLower(opts.Prefix)

	for _, m := range metas {
		idx, _, gErr := getJSON[agentIdxDoc](ctx, s.blobs, m.Key)
		if gErr != nil {
			continue
		}
		if idx.LastRunStatus != nil {
			if *idx.LastRunStatus == string(model.RunStatusInputRequired) {
				needsInput++
			} else if *idx.LastRunStatus == string(model.RunStatusFailed) {
				failed++
			}
		}
		if opts.Prefix != "" && !strings.HasPrefix(idx.KeyLC, prefixLC) && !strings.HasPrefix(idx.ID, opts.Prefix) {
			continue
		}
		if opts.DefinitionID != "" && (idx.Definition == nil || *idx.Definition != opts.DefinitionID) {
			continue
		}
		all = append(all, idx)
	}

	if opts.Order == "id" {
		sort.Slice(all, func(i, j int) bool { return all[i].ID < all[j].ID })
	} else {
		sort.Slice(all, func(i, j int) bool {
			if all[i].UpdatedAt != all[j].UpdatedAt {
				return all[i].UpdatedAt > all[j].UpdatedAt
			}
			return all[i].ID > all[j].ID
		})
	}

	total := len(all)
	limit := opts.Limit
	if !opts.Paged {
		limit = 200
	} else if limit <= 0 || limit > 200 {
		limit = 50
	}
	offset := 0
	if opts.Cursor != "" {
		decoded, decErr := base64.RawURLEncoding.DecodeString(opts.Cursor)
		if decErr != nil {
			return nil, apierr.New("invalid_cursor", "Invalid pagination cursor")
		}
		n, aErr := strconv.Atoi(strings.TrimPrefix(string(decoded), "off:"))
		if aErr != nil || n < 0 {
			return nil, apierr.New("invalid_cursor", "Invalid pagination cursor")
		}
		offset = n
	}

	if offset > len(all) {
		offset = len(all)
	}
	end := min(offset+limit, len(all))
	var nextCursor *string
	if opts.Paged && end < len(all) {
		tok := base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf("off:%d", end)))
		nextCursor = &tok
	}

	page := all[offset:end]
	entries := make([]model.AgentListEntry, 0, len(page))
	for _, idx := range page {
		mName := idx.Model
		if idx.FollowsDefault {
			mName = "camelrun/default"
		}
		var latestRun *model.AgentLatestRun
		running := false
		if h, _, hErr := getJSON[agentHead](ctx, s.blobs, agentHeadKey(idx.ID)); hErr == nil && h.ActiveRun != nil {
			running = true
		}
		if idx.LastRunID != nil {
			lr := &model.AgentLatestRun{ID: *idx.LastRunID}
			if idx.LastRunStatus != nil {
				lr.Status = *idx.LastRunStatus
			}
			if idx.LastRunAt != nil {
				lr.At = *idx.LastRunAt
			}
			if idx.LastRunErrCode != nil {
				prov := ""
				if idx.LastRunProvErr != nil {
					prov = *idx.LastRunProvErr
				}
				lr.Error = &model.RunErrorBrief{Code: *idx.LastRunErrCode, ProviderError: prov}
			}
			latestRun = lr
		}
		entries = append(entries, model.AgentListEntry{
			ID:             idx.ID,
			Key:            idx.Key,
			Model:          mName,
			EffectiveModel: idx.Model,
			KeyScope:       idx.KeyScope,
			Definition:     idx.Definition,
			RepoID:         idx.RepoID,
			Branch:         idx.Branch,
			Running:        running,
			NeedsInput:     latestRun != nil && latestRun.Status == string(model.RunStatusInputRequired),
			LatestRun:      latestRun,
			CreatedAt:      idx.CreatedAt,
			UpdatedAt:      idx.UpdatedAt,
		})
	}

	return &store.ListAgentsResult{
		Agents:           entries,
		NextCursor:       nextCursor,
		Total:            total,
		CountsTotal:      total,
		CountsNeedsInput: needsInput,
		CountsFailed:     failed,
	}, nil
}

func (s *Store) UpdateAgentModelIfIdle(ctx context.Context, agentID, modelStr, expectedModel string, keyScope *string, hasKeyScope bool, followsDefault bool) (*model.AgentConfig, bool, error) {
	if h, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID)); err == nil && h.ActiveRun != nil {
		return nil, false, apierr.New("agent_busy", "Cannot change model while agent run is active")
	}
	var casErr error
	doc, err := casJSON[agentConfigDoc](ctx, s.blobs, agentConfigKey(agentID), nil, func(cur *agentConfigDoc) error {
		if expectedModel != "" && cur.Model != expectedModel {
			casErr = apierr.New("model_changed", fmt.Sprintf("Expected model %q, found %q", expectedModel, cur.Model))
			return casErr
		}
		cur.Model = modelStr
		cur.FollowsDef = followsDefault
		cur.FollowsDefault = followsDefault
		if hasKeyScope {
			cur.KeyScope = keyScope
		}
		return nil
	})
	if err != nil {
		if casErr != nil {
			return nil, false, casErr
		}
		return nil, false, err
	}
	out := doc.toModel()
	_ = s.syncAgentIdx(ctx, out, nil)
	return out, true, nil
}

func (s *Store) UpdateAgentSpendLimitIfIdle(ctx context.Context, agentID string, spendLimitUSD, expectedSpendLimitUSD float64) (*model.AgentConfig, bool, error) {
	if h, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID)); err == nil && h.ActiveRun != nil {
		return nil, false, apierr.New("agent_busy", "Cannot update spend limit while agent run is active")
	}
	var casErr error
	doc, err := casJSON[agentConfigDoc](ctx, s.blobs, agentConfigKey(agentID), nil, func(cur *agentConfigDoc) error {
		if cur.SpendLimitUSD != expectedSpendLimitUSD {
			casErr = apierr.New("spend_limit_changed", "Agent spend limit CAS mismatch")
			return casErr
		}
		cur.SpendLimitUSD = spendLimitUSD
		return nil
	})
	if err != nil {
		if casErr != nil {
			return nil, false, casErr
		}
		return nil, false, err
	}
	return doc.toModel(), true, nil
}

func (s *Store) BeginAgentDeletion(ctx context.Context, p store.BeginAgentDeletionParams) (*model.AgentDeletionRecord, error) {
	if existing, err := s.GetAgentDeletion(ctx, p.TenantID, p.AgentID); err == nil && existing.Status == "deleting" {
		if existing.KeepRepo != p.KeepRepo {
			return nil, apierr.New("deletion_keep_repo_conflict", "Deletion already requested with a different keepRepo setting")
		}
		return existing, nil
	}

	_, err := casJSON[agentConfigDoc](ctx, s.blobs, agentConfigKey(p.AgentID), nil, func(cur *agentConfigDoc) error {
		cur.Deleting = true
		return nil
	})
	if err != nil {
		return nil, err
	}

	rec := model.AgentDeletionRecord{
		Object:        "agent_deletion",
		AgentID:       p.AgentID,
		TenantID:      p.TenantID,
		AgentKey:      p.AgentKey,
		Status:        "deleting",
		DeletionID:    p.DeletionID,
		StatusURL:     fmt.Sprintf("/v2/agents/%s/deletion", p.AgentID),
		KeepRepo:      p.KeepRepo,
		RequestedAt:   p.Now,
		WorkflowState: "pending",
	}
	if _, err := putJSON(ctx, s.blobs, deletionRecordKey(p.TenantID, p.AgentID), rec); err != nil {
		return nil, err
	}
	_, _ = putJSON(ctx, s.blobs, deletionKeyPtrKey(p.TenantID, p.AgentKey), agentKeyPtrDoc{AgentID: p.AgentID})
	return &rec, nil
}

func (s *Store) GetAgentDeletion(ctx context.Context, tenantID, idOrKey string) (*model.AgentDeletionRecord, error) {
	if rec, _, err := getJSON[model.AgentDeletionRecord](ctx, s.blobs, deletionRecordKey(tenantID, idOrKey)); err == nil {
		rec.TenantID = tenantID
		return &rec, nil
	}
	if ptr, _, err := getJSON[agentKeyPtrDoc](ctx, s.blobs, deletionKeyPtrKey(tenantID, idOrKey)); err == nil {
		if rec, _, gErr := getJSON[model.AgentDeletionRecord](ctx, s.blobs, deletionRecordKey(tenantID, ptr.AgentID)); gErr == nil {
			rec.TenantID = tenantID
			return &rec, nil
		}
	}
	return nil, store.ErrNotFound
}

func (s *Store) CompleteAgentDeletion(ctx context.Context, tenantID, agentID string, now int64) error {
	var agentKey string
	if doc, _, err := getJSON[agentConfigDoc](ctx, s.blobs, agentConfigKey(agentID)); err == nil {
		agentKey = doc.Key
	}
	if rec, err := casJSON[model.AgentDeletionRecord](ctx, s.blobs, deletionRecordKey(tenantID, agentID), nil, func(r *model.AgentDeletionRecord) error {
		if agentKey == "" {
			agentKey = r.AgentKey
		}
		r.Status = "deleted"
		r.DeletedAt = &now
		r.WorkflowState = "complete"
		return nil
	}); err == nil {
		_ = rec
	}

	if agentKey != "" {
		_ = s.blobs.Delete(ctx, tenantAgentKeyPtrKey(tenantID, agentKey))
	}
	_ = s.blobs.Delete(ctx, tenantAgentIdxKey(tenantID, agentID))
	_ = s.blobs.Delete(ctx, agentConfigKey(agentID))
	_ = s.blobs.Delete(ctx, agentLeaseKey(agentID))
	_ = s.blobs.Delete(ctx, agentHeadKey(agentID))
	return nil
}

type journalManifestDoc struct {
	PrevKey  string              `json:"prevKey,omitempty"`
	FirstSeq int64               `json:"firstSeq"`
	LastSeq  int64               `json:"lastSeq"`
	Segments []journalSegmentRef `json:"segments"`
}

func (s *Store) rollJournalSegments(ctx context.Context, agentID string, epoch int64, h *agentHead) error {
	if len(h.Segments) == 0 {
		return nil
	}
	rollN := 0
	if h.ActiveFromSeq > 0 {
		for rollN < len(h.Segments) && h.Segments[rollN].LastSeq < h.ActiveFromSeq {
			rollN++
		}
	}
	maxSegs := s.maxHeadSegments()
	if len(h.Segments)-rollN > maxSegs {
		keepTarget := max(1, maxSegs/2)
		excess := len(h.Segments) - keepTarget
		if excess > rollN {
			rollN = excess
		}
	}
	if rollN <= 0 {
		return nil
	}
	toArchive := append([]journalSegmentRef(nil), h.Segments[:rollN]...)
	manKey := fmt.Sprintf("agents/%s/journal/e%010d/manifest_%010d_%010d_%s.json",
		agentID, epoch, toArchive[0].FirstSeq, toArchive[len(toArchive)-1].LastSeq, crypto.RandomID("jm", 3))
	man := journalManifestDoc{
		PrevKey:  h.JournalArchiveKey,
		FirstSeq: toArchive[0].FirstSeq,
		LastSeq:  toArchive[len(toArchive)-1].LastSeq,
		Segments: toArchive,
	}
	manBytes, err := json.Marshal(man)
	if err != nil {
		return err
	}
	if _, err := s.blobs.PutIfNotExists(ctx, manKey, manBytes, "application/json"); err != nil && !errors.Is(err, store.ErrPreconditionFailed) {
		return err
	}
	h.JournalArchiveKey = manKey
	if man.LastSeq > h.JournalArchiveLastSeq {
		h.JournalArchiveLastSeq = man.LastSeq
	}
	h.Segments = append([]journalSegmentRef(nil), h.Segments[rollN:]...)
	return nil
}

func (s *Store) loadAgentEntriesSince(ctx context.Context, h *agentHead, sinceSeq int64) ([]model.AgentEntry, error) {
	var allRefs []journalSegmentRef
	archKey := h.JournalArchiveKey
	if archKey != "" && (sinceSeq <= 0 || h.JournalArchiveLastSeq == 0 || h.JournalArchiveLastSeq >= sinceSeq) {
		var chained [][]journalSegmentRef
		visited := map[string]bool{}
		for archKey != "" && !visited[archKey] {
			visited[archKey] = true
			m, _, err := getJSON[journalManifestDoc](ctx, s.blobs, archKey)
			if err != nil {
				return nil, fmt.Errorf("load journal archive %s: %w", archKey, err)
			}
			if sinceSeq > 0 && m.LastSeq > 0 && m.LastSeq < sinceSeq {
				break
			}
			var matched []journalSegmentRef
			for _, seg := range m.Segments {
				if sinceSeq > 0 && seg.LastSeq > 0 && seg.LastSeq < sinceSeq {
					continue
				}
				matched = append(matched, seg)
			}
			if len(matched) > 0 {
				chained = append(chained, matched)
			}
			if sinceSeq > 0 && m.FirstSeq >= sinceSeq {
				archKey = m.PrevKey
				continue
			}
			if sinceSeq > 0 && m.FirstSeq < sinceSeq {
				break
			}
			archKey = m.PrevKey
		}
		for i := len(chained) - 1; i >= 0; i-- {
			allRefs = append(allRefs, chained[i]...)
		}
	}
	for _, seg := range h.Segments {
		if sinceSeq > 0 && seg.LastSeq > 0 && seg.LastSeq < sinceSeq {
			continue
		}
		allRefs = append(allRefs, seg)
	}

	capHint := 0
	for _, seg := range allRefs {
		if seg.Count > 0 {
			capHint += seg.Count
		}
	}
	out := make([]model.AgentEntry, 0, capHint)
	for _, seg := range allRefs {
		entries, _, err := getJSON[[]model.AgentEntry](ctx, s.blobs, seg.Key)
		if err != nil {
			return nil, fmt.Errorf("load journal segment %s: %w", seg.Key, err)
		}
		if sinceSeq > 0 && seg.FirstSeq < sinceSeq {
			for _, e := range entries {
				if e.Seq >= sinceSeq {
					out = append(out, e)
				}
			}
		} else {
			out = append(out, entries...)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Seq < out[j].Seq })
	return out, nil
}

func (s *Store) GetHistory(ctx context.Context, agentID string, opts store.HistoryQuery) (*store.HistoryPage, error) {
	limit := opts.Limit
	if limit <= 0 || limit > 500 {
		limit = 50
	}
	h, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return &store.HistoryPage{Messages: []model.StoredMessage{}, NextAfter: opts.After}, nil
	}
	if err != nil {
		return nil, err
	}

	all, err := s.loadAgentEntriesSince(ctx, &h, 0)
	if err != nil {
		return nil, err
	}

	var comp *store.CompactionInput
	var filtered []model.StoredMessage
	for _, e := range all {
		if e.Kind == model.EntryCompaction {
			comp = &store.CompactionInput{
				ID:      fmt.Sprintf("cmp_%d", e.Seq),
				UpToSeq: e.Seq,
				Summary: e.Content.Text,
			}
			continue
		}
		if e.Kind != model.EntryUser && e.Kind != model.EntryAssistant && e.Kind != model.EntryToolResult && e.Kind != model.EntrySystem {
			continue
		}
		if opts.Before != nil {
			if e.Seq >= *opts.Before {
				continue
			}
		} else {
			if e.Seq <= opts.After {
				continue
			}
		}
		filtered = append(filtered, model.StoredMessage{
			Seq:       e.Seq,
			RunID:     e.RunID,
			Role:      e.Role,
			Content:   e.Content,
			TokensEst: e.TokensEst,
			CreatedAt: e.CreatedAt,
		})
	}

	if opts.Before != nil && len(filtered) > limit {
		filtered = filtered[len(filtered)-limit:]
	} else if opts.Before == nil && len(filtered) > limit {
		filtered = filtered[:limit]
	}
	if filtered == nil {
		filtered = []model.StoredMessage{}
	}

	nextAfter := opts.After
	if len(filtered) > 0 {
		nextAfter = filtered[len(filtered)-1].Seq
	}
	var nextBefore *int64
	if opts.Before != nil && len(filtered) > 0 && filtered[0].Seq > 1 {
		nb := filtered[0].Seq
		nextBefore = &nb
	}
	return &store.HistoryPage{
		Messages:   filtered,
		Compaction: comp,
		NextAfter:  nextAfter,
		NextBefore: nextBefore,
	}, nil
}

func (s *Store) ImportHistory(ctx context.Context, agentID string, messages []model.StoredMessage, appendMode bool, compaction *store.CompactionInput) (int, bool, int, error) {
	for _, m := range messages {
		if m.Content.TextRef != nil || len(m.Content.Attachments) > 0 {
			return 0, false, 0, apierr.New("invalid_request", "Imported messages cannot include client-supplied blob references")
		}
	}
	var imported int
	var already bool
	var total int

	h, err := casJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID), func() *agentHead {
		return &agentHead{AgentID: agentID}
	}, func(doc *agentHead) error {
		if doc.EntrySeq > 0 && !appendMode {
			already = true
			return nil
		}
		seq := doc.EntrySeq
		firstSeq := seq + 1
		var newEntries []model.AgentEntry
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
			newEntries = append(newEntries, model.AgentEntry{
				ID:        seq,
				AgentID:   agentID,
				Seq:       seq,
				RunID:     m.RunID,
				Kind:      kind,
				Role:      m.Role,
				Content:   m.Content,
				TokensEst: m.TokensEst,
				CreatedAt: m.CreatedAt,
			})
			imported++
		}
		if compaction != nil {
			seq++
			headRef := seq
			newEntries = append(newEntries, model.AgentEntry{
				ID:        seq,
				AgentID:   agentID,
				Seq:       seq,
				Kind:      model.EntryCompaction,
				Role:      "system",
				HeadSeq:   &headRef,
				Content:   model.StoredMessageContent{Text: compaction.Summary},
				TokensEst: model.EstimateTokens(compaction.Summary),
			})
		}
		if len(newEntries) > 0 {
			if compaction != nil {
				doc.ActiveFromSeq = seq
			}
			segKey := fmt.Sprintf("agents/%s/journal/seg_%010d_%010d_imp.json", agentID, firstSeq, seq)
			if _, pErr := putJSON(ctx, s.blobs, segKey, newEntries); pErr != nil {
				return pErr
			}
			doc.Segments = append(doc.Segments, journalSegmentRef{
				Key:      segKey,
				FirstSeq: firstSeq,
				LastSeq:  seq,
				Epoch:    doc.FenceEpoch,
				Count:    len(newEntries),
			})
			doc.EntrySeq = seq
		}
		if rErr := s.rollJournalSegments(ctx, agentID, doc.FenceEpoch, doc); rErr != nil {
			return rErr
		}
		return nil
	})
	if err != nil {
		return 0, false, 0, err
	}
	all, _ := s.loadAgentEntriesSince(ctx, &h, 0)
	for _, e := range all {
		if e.Kind == model.EntryUser || e.Kind == model.EntryAssistant || e.Kind == model.EntryToolResult || e.Kind == model.EntrySystem {
			total++
		}
	}
	return imported, already, total, nil
}

func (s *Store) ForkAgent(ctx context.Context, p store.ForkAgentParams) (*model.AgentConfig, error) {
	srcDoc, _, err := getJSON[agentConfigDoc](ctx, s.blobs, agentConfigKey(p.SourceAgentID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if srcDoc.TenantID != p.SourceTenantID {
		return nil, store.ErrNotFound
	}
	if srcDoc.Deleting {
		return nil, apierr.New("fork_source_deleted", "Source agent is being deleted")
	}

	srcHead, _, hErr := getJSON[agentHead](ctx, s.blobs, agentHeadKey(p.SourceAgentID))
	if hErr == nil {
		if srcHead.ActiveRun != nil && p.AtSeq == nil {
			return nil, apierr.New("fork_point_running", "Cannot fork while a run is active without specifying atSeq")
		}
	}
	entries, err := s.loadAgentEntriesSince(ctx, &srcHead, 0)
	if err != nil {
		return nil, err
	}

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
				// Extend cutoff across paired tool results so assistant tool_calls never dangle.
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
			return nil, apierr.New("fork_point_invalid", fmt.Sprintf("Sequence %d not found in agent history", *p.AtSeq))
		}
	}

	dst := *srcDoc.toModel()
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

	if _, err := putJSONIfNotExists(ctx, s.blobs, tenantAgentKeyPtrKey(dst.TenantID, dst.Key), agentKeyPtrDoc{AgentID: dst.ID}); err != nil {
		if errors.Is(err, store.ErrPreconditionFailed) {
			return nil, store.ErrConflict
		}
		return nil, err
	}

	var forkedEntries []model.AgentEntry
	var activeFromSeq int64
	for _, e := range entries {
		if e.Seq > cutoffSeq {
			break
		}
		cp := e
		cp.AgentID = dst.ID
		cp.RunID = nil
		if cp.Kind == model.EntryCompaction {
			activeFromSeq = cp.Seq
		} else if cp.Kind == model.EntryReset {
			activeFromSeq = cp.Seq + 1
		}
		forkedEntries = append(forkedEntries, cp)
	}

	dstHead := agentHead{
		AgentID:       dst.ID,
		TenantID:      dst.TenantID,
		EntrySeq:      cutoffSeq,
		ActiveFromSeq: activeFromSeq,
		UpdatedAt:     p.Now,
	}
	if len(forkedEntries) > 0 {
		segKey := fmt.Sprintf("agents/%s/journal/seg_%010d_%010d_fork.json", dst.ID, forkedEntries[0].Seq, cutoffSeq)
		if _, err := putJSON(ctx, s.blobs, segKey, forkedEntries); err != nil {
			return nil, err
		}
		dstHead.Segments = []journalSegmentRef{{
			Key:      segKey,
			FirstSeq: forkedEntries[0].Seq,
			LastSeq:  cutoffSeq,
			Count:    len(forkedEntries),
		}}
	}
	if _, err := putJSON(ctx, s.blobs, agentHeadKey(dst.ID), dstHead); err != nil {
		return nil, err
	}
	if _, err := putJSON(ctx, s.blobs, agentConfigKey(dst.ID), agentConfigDoc{
		AgentConfig: dst,
		TokenHash:   dst.TokenHash,
		SealedToken: dst.SealedToken,
		FollowsDef:  dst.FollowsDefault,
	}); err != nil {
		return nil, err
	}
	_ = s.syncAgentIdx(ctx, &dst, nil)
	return s.GetAgentByID(ctx, dst.ID)
}
