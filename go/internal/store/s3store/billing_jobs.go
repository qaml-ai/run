package s3store

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

const recentRefIDCap = 1024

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

// jobDoc is the canonical S3 object for a durable job (`jobs/<hash>.json`).
// Timer keys in `timers/` are secondary due-time pointers that always resolve
// back to and mutate this document via ETag CAS.
type jobDoc struct {
	Job      model.DurableJob `json:"job"`
	TimerKey string           `json:"timerKey,omitempty"`
}

type timerIdxDoc struct {
	JobID string `json:"jobId"`
}

func ledgerHeadKey(tid string) string { return "tenants/" + tid + "/ledger/head.json" }
func ledgerRefMarkerKey(tid, refID string) string {
	return "tenants/" + tid + "/ledger/refs/" + hashHex(refID) + ".json"
}
func settlementOutboxKey(refID string) string {
	return "outbox/settlements/" + hashHex(refID) + ".json"
}
func jobObjKey(jobID string) string {
	return "jobs/" + hashHex(jobID) + ".json"
}
func timerShard(jobID string) string {
	return hashHex(jobID)[:1]
}

func timerObjKey(runAt int64, jobID string) string {
	if runAt < 0 {
		runAt = 0
	}
	bucket := time.UnixMilli(runAt).UTC().Format("200601021504")
	return fmt.Sprintf("timers/%s/%s/%013d_%s.json", timerShard(jobID), bucket, runAt, hashHex(jobID))
}

func hasRefID(list []string, target string) bool {
	for _, r := range list {
		if r == target {
			return true
		}
	}
	return false
}

// appendRefIDWithMarkers ensures any refID about to be evicted from the bounded
// RecentRefIDs ring has its durable ledger/refs marker materialized before it
// leaves RecentRefIDs, preventing unbounded-history double-settlement/topup.
func (s *Store) appendRefIDWithMarkers(ctx context.Context, tenantID string, list []string, refID string, now int64) ([]string, error) {
	list = append(list, refID)
	if len(list) > recentRefIDCap {
		evict := len(list) - recentRefIDCap
		for _, oldRef := range list[:evict] {
			if _, err := putJSONIfNotExists(ctx, s.blobs, ledgerRefMarkerKey(tenantID, oldRef), ledgerRefMarkerDoc{
				RefID:     oldRef,
				CreatedAt: now,
			}); err != nil && !errors.Is(err, store.ErrPreconditionFailed) {
				return nil, err
			}
		}
		list = append([]string(nil), list[evict:]...)
	}
	return list, nil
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
		nextRefs, aErr := s.appendRefIDWithMarkers(ctx, tenantID, doc.RecentRefIDs, refID, now)
		if aErr != nil {
			return aErr
		}
		doc.BalanceUSD = model.RoundUSD(doc.BalanceUSD + rounded)
		doc.RecentRefIDs = nextRefs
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
	if _, mErr := putJSONIfNotExists(ctx, s.blobs, ledgerRefMarkerKey(tenantID, refID), ledgerRefMarkerDoc{RefID: refID, CreatedAt: now}); mErr != nil && !errors.Is(mErr, store.ErrPreconditionFailed) {
		return 0, false, mErr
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
		nextRefs, aErr := s.appendRefIDWithMarkers(ctx, item.TenantID, doc.RecentRefIDs, item.RefID, now)
		if aErr != nil {
			return aErr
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
		if item.BYOK {
			if doc.BalanceUSD > 0 {
				doc.BalanceUSD = model.RoundUSD(max(0, doc.BalanceUSD-remaining))
			}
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
		doc.RecentRefIDs = nextRefs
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
	if _, mErr := putJSONIfNotExists(ctx, s.blobs, ledgerRefMarkerKey(item.TenantID, item.RefID), ledgerRefMarkerDoc{RefID: item.RefID, CreatedAt: now}); mErr != nil && !errors.Is(mErr, store.ErrPreconditionFailed) {
		return false, mErr
	}
	return applied, nil
}

func (s *Store) ClaimDueSettlements(ctx context.Context, limit int, claimDuration time.Duration, now int64) ([]model.SettlementOutboxItem, error) {
	if limit <= 0 {
		limit = 20
	}
	claimUntil := now + claimDuration.Milliseconds()
	var items []model.SettlementOutboxItem
	after := ""
	for len(items) < limit {
		metas, err := s.blobs.List(ctx, "outbox/settlements/", after, 100)
		if err != nil {
			return nil, err
		}
		if len(metas) == 0 {
			break
		}
		for _, m := range metas {
			after = m.Key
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
		if len(metas) < 100 {
			break
		}
	}
	return items, nil
}

func (s *Store) MarkSettlementDone(ctx context.Context, refID string, _ int64) error {
	var agentID string
	if doc, _, err := getJSON[settlementOutboxDoc](ctx, s.blobs, settlementOutboxKey(refID)); err == nil {
		agentID = doc.Item.AgentID
	}
	if err := s.blobs.Delete(ctx, settlementOutboxKey(refID)); err != nil && !errors.Is(err, store.ErrObjectNotFound) {
		return err
	}
	if agentID != "" {
		_, _ = casJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID), nil, func(h *agentHead) error {
			if len(h.PendingSettlements) == 0 {
				return store.ErrConflict
			}
			filtered := h.PendingSettlements[:0]
			removed := false
			for _, it := range h.PendingSettlements {
				if it.RefID == refID {
					removed = true
					continue
				}
				filtered = append(filtered, it)
			}
			if !removed {
				return store.ErrConflict
			}
			if len(filtered) == 0 {
				h.PendingSettlements = nil
			} else {
				h.PendingSettlements = append([]model.SettlementOutboxItem(nil), filtered...)
			}
			return nil
		})
	}
	return nil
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
	var out []model.SettlementOutboxItem
	seen := map[string]bool{}
	after := ""
	for {
		metas, err := s.blobs.List(ctx, "outbox/settlements/", after, 200)
		if err != nil {
			return nil, err
		}
		for _, m := range metas {
			after = m.Key
			doc, _, gErr := getJSON[settlementOutboxDoc](ctx, s.blobs, m.Key)
			if gErr == nil && doc.Item.AgentID == agentID {
				seen[doc.Item.RefID] = true
				out = append(out, doc.Item)
			}
		}
		if len(metas) < 200 {
			break
		}
	}
	if h, _, hErr := getJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID)); hErr == nil {
		for _, it := range h.PendingSettlements {
			if seen[it.RefID] {
				continue
			}
			if _, _, lErr := getJSON[ledgerRefMarkerDoc](ctx, s.blobs, ledgerRefMarkerKey(it.TenantID, it.RefID)); lErr == nil {
				continue
			}
			seen[it.RefID] = true
			out = append(out, it)
		}
	}
	return out, nil
}

var errJobActive = errors.New("job already active")

func (s *Store) EnqueueJob(ctx context.Context, job model.DurableJob) error {
	if job.MaxAttempts <= 0 {
		job.MaxAttempts = 10
	}
	if job.State == "" {
		job.State = "pending"
	}
	if job.RunAt < 0 {
		job.RunAt = 0
	}
	job.LockedBy = ""
	job.LockedUntil = 0

	tk := timerObjKey(job.RunAt, job.ID)
	var oldTimer string
	var existingState, existingTimer string

	doc, err := casJSON[jobDoc](ctx, s.blobs, jobObjKey(job.ID), func() *jobDoc {
		return &jobDoc{}
	}, func(d *jobDoc) error {
		if d.Job.ID != "" && (d.Job.State == "pending" || d.Job.State == "running") {
			existingState = d.Job.State
			existingTimer = d.TimerKey
			return errJobActive
		}
		// Monotonic ClaimSeq across completed/dead job ID reuse (e.g., recurring schedules).
		oldTimer = d.TimerKey
		var nextSeq int64
		if d.Job.ID != "" {
			nextSeq = d.Job.ClaimSeq + 1
		}
		cp := job
		cp.ClaimSeq = nextSeq
		d.Job = cp
		d.TimerKey = tk
		return nil
	})
	if errors.Is(err, errJobActive) {
		if existingState == "pending" && existingTimer != "" {
			_, _ = putJSONIfNotExists(ctx, s.blobs, existingTimer, timerIdxDoc{JobID: job.ID})
		}
		return nil
	}
	if err != nil {
		return err
	}
	if _, pErr := putJSON(ctx, s.blobs, doc.TimerKey, timerIdxDoc{JobID: job.ID}); pErr != nil {
		return pErr
	}
	if oldTimer != "" && oldTimer != doc.TimerKey {
		_ = s.blobs.Delete(ctx, oldTimer)
	}
	s.recordNextTimerDue(job.RunAt)
	return nil
}

func parseTimerKeyRunAt(rest string) int64 {
	slash := strings.IndexByte(rest, '/')
	if slash < 0 || len(rest) < slash+14 {
		return 0
	}
	ts, err := strconv.ParseInt(rest[slash+1:slash+14], 10, 64)
	if err != nil || ts <= 0 {
		return 0
	}
	return ts
}

func (s *Store) ClaimJobs(ctx context.Context, ownerID string, limit int, lockDuration time.Duration, now int64) ([]model.DurableJob, error) {
	if limit <= 0 {
		limit = 10
	}
	nowBucket := time.UnixMilli(now).UTC().Format("200601021504")
	lockUntil := now + lockDuration.Milliseconds()
	const pageLimit = 100

	startShard := int((s.timerShard.Add(1) - 1) % QueueShardCount)
	var claimed []model.DurableJob
	var earliestFuture int64
	noteFuture := func(ts int64) {
		if ts > now && (earliestFuture == 0 || ts < earliestFuture) {
			earliestFuture = ts
		}
	}

	for off := 0; off < QueueShardCount && len(claimed) < limit; off++ {
		sh := (startShard + off) % QueueShardCount
		prefix := fmt.Sprintf("timers/%x/", sh)

		s.cursorMu.Lock()
		startCursor := s.timerCursors[sh]
		s.cursorMu.Unlock()

		after := startCursor
		wrapped := false
		nextCursor := ""

		for len(claimed) < limit {
			metas, err := s.blobs.List(ctx, prefix, after, pageLimit)
			if err != nil {
				return nil, err
			}
			if len(metas) == 0 {
				if startCursor != "" && !wrapped {
					wrapped = true
					after = ""
					continue
				}
				nextCursor = ""
				break
			}

			hitFuture := false
			reachedStart := false
			for _, m := range metas {
				if wrapped && m.Key > startCursor {
					reachedStart = true
					break
				}
				rest := strings.TrimPrefix(m.Key, prefix)
				if len(rest) >= 12 && rest[:12] > nowBucket {
					noteFuture(parseTimerKeyRunAt(rest))
					hitFuture = true
					break
				}
				after = m.Key
				nextCursor = m.Key

				idx, _, gErr := getJSON[timerIdxDoc](ctx, s.blobs, m.Key)
				if gErr != nil || idx.JobID == "" {
					continue
				}

				var outJob *model.DurableJob
				stale := false
				var notDueAt int64
				_, cErr := casJSON[jobDoc](ctx, s.blobs, jobObjKey(idx.JobID), nil, func(d *jobDoc) error {
					notDueAt = 0
					if d.TimerKey != m.Key || d.Job.State == "completed" || d.Job.State == "dead" {
						stale = true
						return store.ErrConflict
					}
					due := (d.Job.State == "pending" && d.Job.RunAt <= now) || (d.Job.State == "running" && d.Job.LockedUntil <= now)
					if !due {
						if d.Job.State == "pending" && d.Job.RunAt > now {
							notDueAt = d.Job.RunAt
						} else if d.Job.State == "running" && d.Job.LockedUntil > now {
							notDueAt = d.Job.LockedUntil
						}
						return store.ErrConflict
					}
					d.Job.State = "running"
					d.Job.LockedBy = ownerID
					d.Job.LockedUntil = lockUntil
					d.Job.ClaimSeq++
					d.Job.Attempts++
					d.Job.UpdatedAt = now
					cp := d.Job
					outJob = &cp
					return nil
				})
				if stale {
					_ = s.blobs.Delete(ctx, m.Key)
					continue
				}
				noteFuture(notDueAt)
				if cErr == nil && outJob != nil {
					claimed = append(claimed, *outJob)
					if len(claimed) >= limit {
						break
					}
				}
			}

			if len(claimed) >= limit || reachedStart {
				if reachedStart {
					nextCursor = ""
				}
				break
			}
			if hitFuture || len(metas) < pageLimit {
				if startCursor != "" && !wrapped {
					wrapped = true
					after = ""
					continue
				}
				nextCursor = ""
				break
			}
		}

		s.cursorMu.Lock()
		s.timerCursors[sh] = nextCursor
		s.cursorMu.Unlock()
	}

	if len(claimed) == 0 {
		s.nextDueMu.Lock()
		if earliestFuture > 0 {
			if s.nextTimerDueMs <= now || earliestFuture < s.nextTimerDueMs {
				s.nextTimerDueMs = earliestFuture
			}
		} else if s.nextTimerDueMs <= now {
			s.nextTimerDueMs = 0
		}
		s.nextDueMu.Unlock()
	}

	return claimed, nil
}

func (s *Store) CompleteJobFenced(ctx context.Context, jobID, ownerID string, claimSeq int64, now int64) error {
	var oldTimer string
	_, err := casJSON[jobDoc](ctx, s.blobs, jobObjKey(jobID), nil, func(d *jobDoc) error {
		if d.Job.State != "running" || d.Job.LockedBy != ownerID || d.Job.ClaimSeq != claimSeq {
			return store.ErrLeaseLost
		}
		oldTimer = d.TimerKey
		d.Job.State = "completed"
		d.Job.LockedBy = ""
		d.Job.LockedUntil = 0
		d.Job.UpdatedAt = now
		d.TimerKey = ""
		return nil
	})
	if errors.Is(err, store.ErrObjectNotFound) {
		return store.ErrLeaseLost
	}
	if err != nil {
		return err
	}
	if oldTimer != "" {
		_ = s.blobs.Delete(ctx, oldTimer)
	}
	return nil
}

func (s *Store) CompleteJob(ctx context.Context, jobID string, now int64) error {
	var oldTimer string
	_, err := casJSON[jobDoc](ctx, s.blobs, jobObjKey(jobID), nil, func(d *jobDoc) error {
		oldTimer = d.TimerKey
		if d.Job.State == "completed" {
			d.TimerKey = ""
			return nil
		}
		d.Job.State = "completed"
		d.Job.ClaimSeq++
		d.Job.LockedBy = ""
		d.Job.LockedUntil = 0
		d.Job.UpdatedAt = now
		d.TimerKey = ""
		return nil
	})
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if oldTimer != "" {
		_ = s.blobs.Delete(ctx, oldTimer)
	}
	return nil
}

func (s *Store) FailJobFenced(ctx context.Context, jobID, ownerID string, claimSeq int64, errMsg string, nextRunAt int64, dead bool, now int64) error {
	return s.failJobCAS(ctx, jobID, true, ownerID, claimSeq, errMsg, nextRunAt, dead, now)
}

func (s *Store) FailJob(ctx context.Context, jobID string, errMsg string, nextRunAt int64, dead bool, now int64) error {
	err := s.failJobCAS(ctx, jobID, false, "", 0, errMsg, nextRunAt, dead, now)
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil
	}
	return err
}

func (s *Store) failJobCAS(ctx context.Context, jobID string, fenced bool, ownerID string, claimSeq int64, errMsg string, nextRunAt int64, dead bool, now int64) error {
	if nextRunAt < 0 {
		nextRunAt = 0
	}
	var oldTimer string
	doc, err := casJSON[jobDoc](ctx, s.blobs, jobObjKey(jobID), nil, func(d *jobDoc) error {
		if fenced {
			if d.Job.State != "running" || d.Job.LockedBy != ownerID || d.Job.ClaimSeq != claimSeq {
				return store.ErrLeaseLost
			}
		} else {
			d.Job.ClaimSeq++
		}
		oldTimer = d.TimerKey
		d.Job.LastError = errMsg
		if errMsg == "" {
			d.Job.Attempts = 0
		}
		d.Job.LockedBy = ""
		d.Job.LockedUntil = 0
		d.Job.UpdatedAt = now
		if dead {
			d.Job.State = "dead"
			d.TimerKey = ""
		} else {
			d.Job.State = "pending"
			d.Job.RunAt = nextRunAt
			d.TimerKey = timerObjKey(nextRunAt, jobID)
		}
		return nil
	})
	if err != nil {
		if fenced && errors.Is(err, store.ErrObjectNotFound) {
			return store.ErrLeaseLost
		}
		return err
	}
	if dead {
		_, _ = putJSON(ctx, s.blobs, "timers_dead/"+jobID+".json", doc.Job)
		if oldTimer != "" {
			_ = s.blobs.Delete(ctx, oldTimer)
		}
		return nil
	}
	if doc.TimerKey != "" {
		if _, pErr := putJSON(ctx, s.blobs, doc.TimerKey, timerIdxDoc{JobID: jobID}); pErr != nil {
			return pErr
		}
	}
	if oldTimer != "" && oldTimer != doc.TimerKey {
		_ = s.blobs.Delete(ctx, oldTimer)
	}
	if nextRunAt > 0 {
		s.recordNextTimerDue(nextRunAt)
	}
	return nil
}
