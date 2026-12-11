package s3store

import (
	"context"
	"encoding/json"
	"errors"
	"sort"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

func pendingCostObjKey(tid, refID string) string {
	return "tenants/" + tid + "/pending_costs/" + hashHex(refID) + ".json"
}

func pendingCostAuditKey(tid, refID string, at int64) string {
	return "tenants/" + tid + "/pending_cost_audit/" + hashHex(refID) + "_" + timeFmtInt(at) + ".json"
}

func timeFmtInt(v int64) string {
	if v == 0 {
		return "0"
	}
	buf := make([]byte, 0, 20)
	var b [20]byte
	i := len(b)
	neg := v < 0
	if neg {
		v = -v
	}
	for v > 0 {
		i--
		b[i] = byte('0' + v%10)
		v /= 10
	}
	if neg {
		buf = append(buf, '-')
	}
	buf = append(buf, b[i:]...)
	return string(buf)
}

func (s *Store) enqueuePendingCostPoll(ctx context.Context, rec model.PendingCostRecord, baseDelayMs int64) error {
	if rec.UnresolvedAt != nil || rec.GenerationID == nil || *rec.GenerationID == "" {
		return nil
	}
	if baseDelayMs <= 0 {
		baseDelayMs = 2000
	}
	payload, _ := json.Marshal(map[string]string{
		"tenantId": rec.TenantID,
		"refId":    rec.RefID,
	})
	return s.EnqueueJob(ctx, model.DurableJob{
		ID:          "pcp_" + hashHex(rec.TenantID+"|"+rec.RefID),
		Kind:        "pending_cost_poll",
		JobKey:      "pending_cost:" + rec.TenantID + ":" + rec.RefID,
		PayloadJSON: payload,
		State:       "pending",
		RunAt:       rec.CreatedAt + baseDelayMs,
		MaxAttempts: 50,
		CreatedAt:   rec.CreatedAt,
		UpdatedAt:   rec.CreatedAt,
	})
}

func (s *Store) RecordPendingCost(ctx context.Context, rec model.PendingCostRecord, baseDelayMs int64) (bool, error) {
	key := pendingCostObjKey(rec.TenantID, rec.RefID)
	if _, err := putJSONIfNotExists(ctx, s.blobs, key, rec); err != nil {
		if errors.Is(err, store.ErrPreconditionFailed) {
			existing, _, gErr := getJSON[model.PendingCostRecord](ctx, s.blobs, key)
			if gErr != nil {
				return false, gErr
			}
			if existing.Attempts == 0 {
				if eErr := s.enqueuePendingCostPoll(ctx, existing, baseDelayMs); eErr != nil {
					return false, eErr
				}
			}
			return false, nil
		}
		return false, err
	}
	if err := s.enqueuePendingCostPoll(ctx, rec, baseDelayMs); err != nil {
		return true, err
	}
	return true, nil
}

func (s *Store) GetPendingCost(ctx context.Context, tenantID, refID string) (*model.PendingCostRecord, error) {
	rec, _, err := getJSON[model.PendingCostRecord](ctx, s.blobs, pendingCostObjKey(tenantID, refID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &rec, nil
}

func (s *Store) ListPendingCosts(ctx context.Context, tenantID string) ([]model.PendingCostRecord, error) {
	prefix := "tenants/" + tenantID + "/pending_costs/"
	var out []model.PendingCostRecord
	after := ""
	for {
		metas, err := s.blobs.List(ctx, prefix, after, 200)
		if err != nil {
			return nil, err
		}
		for _, m := range metas {
			after = m.Key
			rec, _, gErr := getJSON[model.PendingCostRecord](ctx, s.blobs, m.Key)
			if gErr == nil {
				out = append(out, rec)
			}
		}
		if len(metas) < 200 {
			break
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt < out[j].CreatedAt })
	return out, nil
}

func (s *Store) HasUnresolvedPendingCost(ctx context.Context, tenantID, modelID string) (*model.PendingCostRecord, error) {
	list, err := s.ListPendingCosts(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	for i := range list {
		if list[i].UnresolvedAt != nil && list[i].Model == modelID {
			cp := list[i]
			return &cp, nil
		}
	}
	return nil, nil
}

func (s *Store) UpdatePendingCostAttempt(ctx context.Context, tenantID, refID string, attempts int, lastErr string, unresolvedAt *int64, now int64) error {
	_, err := casJSON[model.PendingCostRecord](ctx, s.blobs, pendingCostObjKey(tenantID, refID), nil, func(rec *model.PendingCostRecord) error {
		rec.Attempts = attempts
		rec.LastError = lastErr
		if unresolvedAt != nil && rec.UnresolvedAt == nil {
			v := *unresolvedAt
			rec.UnresolvedAt = &v
		}
		rec.UpdatedAt = now
		return nil
	})
	return err
}

func (s *Store) DeletePendingCost(ctx context.Context, tenantID, refID string) error {
	return s.blobs.Delete(ctx, pendingCostObjKey(tenantID, refID))
}

func (s *Store) ResolvePendingCost(ctx context.Context, tenantID, refID, action string, costUSD *float64, reason, operator string, now int64) error {
	rec, err := s.GetPendingCost(ctx, tenantID, refID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return apierr.New("pending_cost_not_found", "No pending charge '"+refID+"'")
		}
		return err
	}
	if action == "settle" {
		if costUSD == nil || *costUSD < 0 {
			return apierr.New("invalid_request", "`costUsd` (a non-negative amount) is required to settle")
		}
		if _, sErr := s.SettleUsage(ctx, model.SettlementOutboxItem{
			RefID:      rec.RefID,
			TenantID:   tenantID,
			AgentID:    rec.AgentID,
			AgentKey:   rec.AgentKey,
			Kind:       "run",
			Model:      rec.Model,
			CostUSD:    model.RoundUSD(*costUSD),
			CostSource: "openrouter",
			Note:       "Pending cost settled by " + operator + ": " + reason,
			Actor:      rec.Actor,
			CreatedAt:  now,
		}, now); sErr != nil {
			return sErr
		}
	} else if action != "clear" {
		return apierr.New("invalid_request", "`action` must be 'settle' or 'clear'")
	}
	_ = s.blobs.Delete(ctx, pendingCostObjKey(tenantID, refID))
	_ = s.CompleteJob(ctx, "pcp_"+hashHex(tenantID+"|"+refID), now)
	_, _ = putJSON(ctx, s.blobs, pendingCostAuditKey(tenantID, refID, now), map[string]any{
		"refId":    refID,
		"model":    rec.Model,
		"action":   action,
		"costUsd":  costUSD,
		"reason":   reason,
		"operator": operator,
		"at":       now,
	})
	return nil
}
