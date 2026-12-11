package s3store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

type ledgerHeadDoc struct {
	TenantID         string              `json:"tenantId"`
	BalanceUSD       float64             `json:"balanceUsd"`
	StarterCreditUSD float64             `json:"starterCreditUsd"`
	StarterModel     string              `json:"starterModel"`
	BillingMode      string              `json:"billingMode"`
	InfraCreditUSD   float64             `json:"infraCreditUsd"`
	MonthSpend       map[string]float64  `json:"monthSpend"`
	RecentRefIDs     []string            `json:"recentRefIds"`
	RecentEntries    []model.LedgerEntry `json:"recentEntries"`
}

type ledgerRefMarkerDoc struct {
	RefID     string `json:"refId"`
	CreatedAt int64  `json:"createdAt"`
}

type settlementOutboxDoc struct {
	Item model.SettlementOutboxItem `json:"item"`
}

type timerIndexDoc struct {
	Key string `json:"key"`
}

func ledgerHeadKey(tid string) string { return "tenants/" + tid + "/ledger/head.json" }
func ledgerRefMarkerKey(tid, refID string) string {
	return "tenants/" + tid + "/ledger/refs/" + hashHex(refID) + ".json"
}
func settlementOutboxKey(refID string) string {
	return "outbox/settlements/" + hashHex(refID) + ".json"
}
func timerObjKey(runAt int64, jobID string) string {
	bucket := time.UnixMilli(runAt).UTC().Format("200601021504")
	return fmt.Sprintf("timers/%s/%013d_%s.json", bucket, runAt, jobID)
}
func timerIDPtrKey(jobID string) string { return "timer_ids/" + jobID + ".json" }

func hasRefID(list []string, target string) bool {
	for _, r := range list {
		if r == target {
			return true
		}
	}
	return false
}

func appendRefID(list []string, refID string) []string {
	list = append(list, refID)
	if len(list) > 512 {
		list = list[len(list)-512:]
	}
	return list
}

func appendLedgerEntry(list []model.LedgerEntry, e model.LedgerEntry) []model.LedgerEntry {
	out := append([]model.LedgerEntry{e}, list...)
	if len(out) > 200 {
		out = out[:200]
	}
	return out
}

func (s *Store) AddCredits(ctx context.Context, tenantID string, amountUSD float64, refID, kind, note string, now int64) (float64, bool, error) {
	if kind == "" {
		if amountUSD >= 0 {
			kind = "topup"
		} else {
			kind = "refund"
		}
	}
	rounded := model.RoundUSD(amountUSD)

	// Fast historical marker check.
	if _, _, hErr := getJSON[ledgerRefMarkerDoc](ctx, s.blobs, ledgerRefMarkerKey(tenantID, refID)); hErr == nil {
		lh, _, lErr := getJSON[ledgerHeadDoc](ctx, s.blobs, ledgerHeadKey(tenantID))
		if lErr != nil {
			return 0, false, lErr
		}
		return model.RoundUSD(lh.BalanceUSD), false, nil
	}

	var applied bool
	lh, err := casJSON[ledgerHeadDoc](ctx, s.blobs, ledgerHeadKey(tenantID), nil, func(doc *ledgerHeadDoc) error {
		if hasRefID(doc.RecentRefIDs, refID) {
			applied = false
			return nil
		}
		applied = true
		doc.BalanceUSD = model.RoundUSD(doc.BalanceUSD + rounded)
		doc.RecentRefIDs = appendRefID(doc.RecentRefIDs, refID)
		doc.RecentEntries = appendLedgerEntry(doc.RecentEntries, model.LedgerEntry{
			ID:        crypto.RandomID("led", 8),
			RefID:     refID,
			AmountUSD: rounded,
			Kind:      kind,
			Note:      note,
			CreatedAt: now,
		})
		return nil
	})
	if err != nil {
		return 0, false, err
	}
	if applied {
		_, _ = putJSONIfNotExists(ctx, s.blobs, ledgerRefMarkerKey(tenantID, refID), ledgerRefMarkerDoc{RefID: refID, CreatedAt: now})
	}
	return model.RoundUSD(lh.BalanceUSD), applied, nil
}

func (s *Store) GetMonthSpendUSD(ctx context.Context, tenantID string, now int64) (float64, error) {
	lh, _, err := getJSON[ledgerHeadDoc](ctx, s.blobs, ledgerHeadKey(tenantID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	ym := time.UnixMilli(now).UTC().Format("2006-01")
	return model.RoundUSD(lh.MonthSpend[ym]), nil
}

func (s *Store) ListLedger(ctx context.Context, tenantID string, limit int) ([]model.LedgerEntry, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	lh, _, err := getJSON[ledgerHeadDoc](ctx, s.blobs, ledgerHeadKey(tenantID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return []model.LedgerEntry{}, nil
	}
	if err != nil {
		return nil, err
	}
	if len(lh.RecentEntries) == 0 {
		return []model.LedgerEntry{}, nil
	}
	n := min(limit, len(lh.RecentEntries))
	out := make([]model.LedgerEntry, n)
	copy(out, lh.RecentEntries[:n])
	return out, nil
}

func (s *Store) SettleUsage(ctx context.Context, item model.SettlementOutboxItem, now int64) (bool, error) {
	cost := model.RoundUSD(item.CostUSD)
	ym := time.UnixMilli(now).UTC().Format("2006-01")

	if _, _, hErr := getJSON[ledgerRefMarkerDoc](ctx, s.blobs, ledgerRefMarkerKey(item.TenantID, item.RefID)); hErr == nil {
		return false, nil
	}

	var applied bool
	_, err := casJSON[ledgerHeadDoc](ctx, s.blobs, ledgerHeadKey(item.TenantID), nil, func(doc *ledgerHeadDoc) error {
		if hasRefID(doc.RecentRefIDs, item.RefID) {
			applied = false
			return nil
		}
		applied = true

		remaining := cost
		if item.BYOK && doc.StarterCreditUSD > 0 {
			used := min(doc.StarterCreditUSD, remaining)
			doc.StarterCreditUSD = model.RoundUSD(doc.StarterCreditUSD - used)
			remaining = model.RoundUSD(remaining - used)
		} else if !item.BYOK && item.Model == doc.StarterModel && doc.StarterCreditUSD > 0 {
			used := min(doc.StarterCreditUSD, remaining)
			doc.StarterCreditUSD = model.RoundUSD(doc.StarterCreditUSD - used)
			if doc.BalanceUSD <= 0 {
				remaining = 0
			} else {
				remaining = model.RoundUSD(remaining - used)
			}
		}
		if item.BYOK && doc.BalanceUSD > 0 {
			doc.BalanceUSD = model.RoundUSD(max(0, doc.BalanceUSD-remaining))
		} else {
			doc.BalanceUSD = model.RoundUSD(doc.BalanceUSD - remaining)
		}

		if doc.MonthSpend == nil {
			doc.MonthSpend = map[string]float64{}
		}
		doc.MonthSpend[ym] = model.RoundUSD(doc.MonthSpend[ym] + cost)

		var agentPtr, keyPtr *string
		if item.AgentID != "" {
			aid := item.AgentID
			agentPtr = &aid
		}
		if item.AgentKey != "" {
			ak := item.AgentKey
			keyPtr = &ak
		}
		doc.RecentRefIDs = appendRefID(doc.RecentRefIDs, item.RefID)
		doc.RecentEntries = appendLedgerEntry(doc.RecentEntries, model.LedgerEntry{
			ID:         crypto.RandomID("led", 8),
			RefID:      item.RefID,
			AmountUSD:  -cost,
			Kind:       "usage",
			Note:       item.Note,
			CostSource: item.CostSource,
			CreatedAt:  now,
			AgentID:    agentPtr,
			AgentKey:   keyPtr,
		})
		return nil
	})
	if err != nil {
		return false, err
	}
	if applied {
		_, _ = putJSONIfNotExists(ctx, s.blobs, ledgerRefMarkerKey(item.TenantID, item.RefID), ledgerRefMarkerDoc{RefID: item.RefID, CreatedAt: now})
	}
	return applied, nil
}

func (s *Store) ClaimDueSettlements(ctx context.Context, limit int, claimDuration time.Duration, now int64) ([]model.SettlementOutboxItem, error) {
	if limit <= 0 {
		limit = 20
	}
	metas, err := s.blobs.List(ctx, "outbox/settlements/", "", limit*4)
	if err != nil {
		return nil, err
	}
	claimUntil := now + claimDuration.Milliseconds()
	var items []model.SettlementOutboxItem
	for _, m := range metas {
		if len(items) >= limit {
			break
		}
		var claimed *model.SettlementOutboxItem
		_, cErr := casJSON[settlementOutboxDoc](ctx, s.blobs, m.Key, nil, func(doc *settlementOutboxDoc) error {
			if doc.Item.NextAttemptAt > now {
				return store.ErrConflict
			}
			doc.Item.NextAttemptAt = claimUntil
			cp := doc.Item
			claimed = &cp
			return nil
		})
		if cErr == nil && claimed != nil {
			items = append(items, *claimed)
		}
	}
	return items, nil
}

func (s *Store) MarkSettlementDone(ctx context.Context, refID string, _ int64) error {
	return s.blobs.Delete(ctx, settlementOutboxKey(refID))
}

func (s *Store) ScheduleSettlementRetry(ctx context.Context, refID string, attempts int, nextAttemptAt int64) error {
	_, err := casJSON[settlementOutboxDoc](ctx, s.blobs, settlementOutboxKey(refID), nil, func(doc *settlementOutboxDoc) error {
		doc.Item.Attempts = attempts
		doc.Item.NextAttemptAt = nextAttemptAt
		return nil
	})
	return err
}

func (s *Store) ListPendingSettlementsForAgent(ctx context.Context, agentID string) ([]model.SettlementOutboxItem, error) {
	metas, err := s.blobs.List(ctx, "outbox/settlements/", "", 500)
	if err != nil {
		return nil, err
	}
	var out []model.SettlementOutboxItem
	for _, m := range metas {
		doc, _, gErr := getJSON[settlementOutboxDoc](ctx, s.blobs, m.Key)
		if gErr == nil && doc.Item.AgentID == agentID {
			out = append(out, doc.Item)
		}
	}
	return out, nil
}

func (s *Store) EnqueueJob(ctx context.Context, job model.DurableJob) error {
	if job.MaxAttempts <= 0 {
		job.MaxAttempts = 10
	}
	if job.State == "" {
		job.State = "pending"
	}
	key := timerObjKey(job.RunAt, job.ID)
	if _, err := putJSONIfNotExists(ctx, s.blobs, key, job); err != nil {
		if errors.Is(err, store.ErrPreconditionFailed) {
			return nil
		}
		return err
	}
	_, err := putJSON(ctx, s.blobs, timerIDPtrKey(job.ID), timerIndexDoc{Key: key})
	return err
}

func (s *Store) ClaimJobs(ctx context.Context, ownerID string, limit int, lockDuration time.Duration, now int64) ([]model.DurableJob, error) {
	if limit <= 0 {
		limit = 10
	}
	// List up to current minute bucket lexicographically (`timers/YYYYMMDDHHMM/`).
	// Notice timers/ prefix keys start with YYYYMMDDHHMM, so listing prefix "timers/" in sorted order stops cleanly once > nowBucket!
	nowBucket := time.UnixMilli(now).UTC().Format("200601021504")
	metas, err := s.blobs.List(ctx, "timers/", "", limit*8)
	if err != nil {
		return nil, err
	}
	lockUntil := now + lockDuration.Milliseconds()
	var claimed []model.DurableJob
	for _, m := range metas {
		if len(claimed) >= limit {
			break
		}
		// Extract bucket portion after "timers/"
		rest := m.Key[len("timers/"):]
		if len(rest) >= 12 && rest[:12] > nowBucket {
			break
		}
		var outJob *model.DurableJob
		_, cErr := casJSON[model.DurableJob](ctx, s.blobs, m.Key, nil, func(j *model.DurableJob) error {
			due := (j.State == "pending" && j.RunAt <= now) || (j.State == "running" && j.LockedUntil <= now)
			if !due {
				return store.ErrConflict
			}
			j.State = "running"
			j.LockedBy = ownerID
			j.LockedUntil = lockUntil
			j.Attempts++
			j.UpdatedAt = now
			cp := *j
			outJob = &cp
			return nil
		})
		if cErr == nil && outJob != nil {
			claimed = append(claimed, *outJob)
		}
	}
	return claimed, nil
}

func (s *Store) CompleteJob(ctx context.Context, jobID string, _ int64) error {
	ptr, _, err := getJSON[timerIndexDoc](ctx, s.blobs, timerIDPtrKey(jobID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	_ = s.blobs.Delete(ctx, ptr.Key)
	_ = s.blobs.Delete(ctx, timerIDPtrKey(jobID))
	return nil
}

func (s *Store) FailJob(ctx context.Context, jobID string, errMsg string, nextRunAt int64, dead bool, now int64) error {
	ptr, _, err := getJSON[timerIndexDoc](ctx, s.blobs, timerIDPtrKey(jobID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if dead {
		j, _, gErr := getJSON[model.DurableJob](ctx, s.blobs, ptr.Key)
		if gErr == nil {
			j.State = "dead"
			j.LastError = errMsg
			j.UpdatedAt = now
			_, _ = putJSON(ctx, s.blobs, "timers_dead/"+jobID+".json", j)
		}
		_ = s.blobs.Delete(ctx, ptr.Key)
		_ = s.blobs.Delete(ctx, timerIDPtrKey(jobID))
		return nil
	}
	newKey := timerObjKey(nextRunAt, jobID)
	j, _, gErr := getJSON[model.DurableJob](ctx, s.blobs, ptr.Key)
	if gErr != nil {
		return gErr
	}
	j.State = "pending"
	j.RunAt = nextRunAt
	j.LastError = errMsg
	if errMsg == "" {
		j.Attempts = 0
	}
	j.LockedBy = ""
	j.LockedUntil = 0
	j.UpdatedAt = now
	if _, pErr := putJSON(ctx, s.blobs, newKey, j); pErr != nil {
		return pErr
	}
	if newKey != ptr.Key {
		_ = s.blobs.Delete(ctx, ptr.Key)
		_, _ = putJSON(ctx, s.blobs, timerIDPtrKey(jobID), timerIndexDoc{Key: newKey})
	}
	return nil
}
