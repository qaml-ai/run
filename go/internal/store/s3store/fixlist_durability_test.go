package s3store

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

// faultObjectStore injects simulated crash failures at exact write/delete key boundaries.
type faultObjectStore struct {
	inner store.ObjectStore

	mu             sync.Mutex
	failPutPrefix  string
	failPutContain string
	failDelPrefix  string
	tripped        int
}

func (f *faultObjectStore) Clear() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.failPutPrefix = ""
	f.failPutContain = ""
	f.failDelPrefix = ""
}

func (f *faultObjectStore) FailNextPut(prefix, contains string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.failPutPrefix = prefix
	f.failPutContain = contains
}

func (f *faultObjectStore) FailNextDelete(prefix string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.failDelPrefix = prefix
}

func (f *faultObjectStore) checkPut(key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failPutPrefix != "" && strings.HasPrefix(key, f.failPutPrefix) &&
		(f.failPutContain == "" || strings.Contains(key, f.failPutContain)) {
		f.tripped++
		return errors.New("injected_crash_on_put:" + key)
	}
	return nil
}

func (f *faultObjectStore) checkDel(key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failDelPrefix != "" && strings.HasPrefix(key, f.failDelPrefix) {
		f.tripped++
		return errors.New("injected_crash_on_delete:" + key)
	}
	return nil
}

func (f *faultObjectStore) Get(ctx context.Context, key string) ([]byte, store.ObjectMeta, error) {
	return f.inner.Get(ctx, key)
}

func (f *faultObjectStore) GetRange(ctx context.Context, key string, offset, limit int64) (io.ReadCloser, store.ObjectMeta, error) {
	return f.inner.GetRange(ctx, key, offset, limit)
}

func (f *faultObjectStore) Head(ctx context.Context, key string) (store.ObjectMeta, error) {
	return f.inner.Head(ctx, key)
}

func (f *faultObjectStore) Put(ctx context.Context, key string, data []byte, contentType string) (store.ObjectMeta, error) {
	if err := f.checkPut(key); err != nil {
		return store.ObjectMeta{}, err
	}
	return f.inner.Put(ctx, key, data, contentType)
}

func (f *faultObjectStore) PutIfNotExists(ctx context.Context, key string, data []byte, contentType string) (store.ObjectMeta, error) {
	if err := f.checkPut(key); err != nil {
		return store.ObjectMeta{}, err
	}
	return f.inner.PutIfNotExists(ctx, key, data, contentType)
}

func (f *faultObjectStore) PutIfMatch(ctx context.Context, key string, etag string, data []byte, contentType string) (store.ObjectMeta, error) {
	if err := f.checkPut(key); err != nil {
		return store.ObjectMeta{}, err
	}
	return f.inner.PutIfMatch(ctx, key, etag, data, contentType)
}

func (f *faultObjectStore) Delete(ctx context.Context, key string) error {
	if err := f.checkDel(key); err != nil {
		return err
	}
	return f.inner.Delete(ctx, key)
}

func (f *faultObjectStore) List(ctx context.Context, prefix, after string, limit int) ([]store.ObjectMeta, error) {
	return f.inner.List(ctx, prefix, after, limit)
}

func seedTestTenantAndAgent(t *testing.T, st *Store, suffix string, concurrency int, now int64) (string, string) {
	t.Helper()
	ctx := context.Background()
	tid := "ten_" + suffix
	aid := "ag_" + suffix
	_, err := st.CreateTenant(ctx, store.CreateTenantParams{
		TenantID:         tid,
		Name:             suffix,
		Tier:             "pro",
		BillingMode:      "prepaid",
		InitialCredits:   100,
		ConcurrencyLimit: concurrency,
		RateLimitRPM:     1000,
		KeyID:            "key_" + suffix,
		KeyName:          "default",
		KeyPrefix:        "cr_live_" + tid + ".",
		KeyHash:          "kh_" + suffix,
		Now:              now,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, _, err = st.UpsertAgent(ctx, store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID:        aid,
			TenantID:  tid,
			Key:       "key-" + suffix,
			Engine:    "go-loop",
			Model:     "openrouter/openai/gpt-6-luna",
			Queue:     model.QueueModeConfig{Mode: "each"},
			Branch:    "main",
			TokenHash: "th_" + suffix,
			CreatedAt: now,
			UpdatedAt: now,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return tid, aid
}

func TestLeaseMonotonicEpochAndZombieRejectionAfterRelease(t *testing.T) {
	ctx := context.Background()
	mem := store.NewMemObjectStore()
	st := New(mem)
	now := time.Now().UnixMilli()
	tid, aid := seedTestTenantAndAgent(t, st, "lease_mono", 2, now)

	_, err := st.CreateRun(ctx, model.RunRecord{
		ID: "run_lm1", AgentID: aid, TenantID: tid, Status: model.RunStatusQueued,
		Prompt: "hi", MaxSteps: 5, Usage: model.EmptyUsage(), StartedAt: now,
	})
	if err != nil {
		t.Fatal(err)
	}

	leaseA, err := st.AcquireAgentLease(ctx, aid, "worker-A", 10*time.Second, now+1)
	if err != nil {
		t.Fatalf("AcquireAgentLease A: %v", err)
	}
	if leaseA.Epoch != 1 {
		t.Fatalf("expected initial epoch 1, got %d", leaseA.Epoch)
	}
	if _, _, err := st.BeginRunFenced(ctx, leaseA, "run_lm1", "hi", "openrouter/openai/gpt-6-luna", now+2); err != nil {
		t.Fatalf("BeginRunFenced: %v", err)
	}

	// Releasing lease MUST NOT delete lease.json and MUST keep monotonic epoch.
	if err := st.ReleaseAgentLease(ctx, leaseA); err != nil {
		t.Fatalf("ReleaseAgentLease A: %v", err)
	}
	persisted, _, err := getJSON[model.AgentLease](ctx, mem, agentLeaseKey(aid))
	if err != nil {
		t.Fatalf("lease.json missing after release (would reset epochs!): %v", err)
	}
	if persisted.Epoch != 1 || persisted.ExpiresAt != 0 {
		t.Fatalf("unexpected persisted lease after release: %+v", persisted)
	}

	// Owner B acquires next lease -> epoch MUST strictly increment to 2.
	leaseB, err := st.AcquireAgentLease(ctx, aid, "worker-B", 10*time.Second, now+3)
	if err != nil {
		t.Fatalf("AcquireAgentLease B: %v", err)
	}
	if leaseB.Epoch <= leaseA.Epoch {
		t.Fatalf("epoch went backwards or reused! leaseA=%d leaseB=%d", leaseA.Epoch, leaseB.Epoch)
	}

	// Zombie worker A (holding stale epoch 1) MUST be rejected by ALL fenced operations!
	if _, err := st.AppendEntryFenced(ctx, leaseA, model.AgentEntry{
		AgentID: aid, Kind: model.EntryAssistant, Role: "assistant", Content: model.StoredMessageContent{Text: "zombie"}, CreatedAt: now + 4,
	}); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("zombie AppendEntryFenced err = %v, want ErrLeaseLost", err)
	}
	if _, err := st.AppendEventFenced(ctx, leaseA, nil, "zombie_ev", map[string]any{"bad": true}, now+4); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("zombie AppendEventFenced err = %v, want ErrLeaseLost", err)
	}
	if _, err := st.CommitRunTerminalFenced(ctx, leaseA, store.CommitRunTerminalParams{
		RunID: "run_lm1", Status: model.RunStatusCompleted, Text: "zombie", EventType: "run_completed", Now: now + 4,
	}); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("zombie CommitRunTerminalFenced err = %v, want ErrLeaseLost", err)
	}
	if _, err := st.ParkRunForInputFenced(ctx, leaseA, store.ParkRunForInputParams{
		RunID: "run_lm1", InputID: "inp_z", Kind: "approval", Now: now + 4,
	}); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("zombie ParkRunForInputFenced err = %v, want ErrLeaseLost", err)
	}
	if _, _, err := st.ParkRunForWaitFenced(ctx, leaseA, store.ParkRunForWaitParams{
		RunID: "run_lm1", WaitID: "wait_z", Kind: "webhook_tool", Now: now + 4,
	}); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("zombie ParkRunForWaitFenced err = %v, want ErrLeaseLost", err)
	}

	// Zombie release MUST NOT delete or invalidate owner B's live lease!
	if err := st.ReleaseAgentLease(ctx, leaseA); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("zombie ReleaseAgentLease err = %v, want ErrLeaseLost", err)
	}
	if nextB, err := st.RenewAgentLease(ctx, leaseB, 10*time.Second, now+5); err != nil {
		t.Fatalf("owner B lease broken by zombie release: %v", err)
	} else if _, err := st.AppendEventFenced(ctx, nextB, nil, "ok_ev", map[string]any{"ok": true}, now+5); err != nil {
		t.Fatalf("owner B fenced write failed: %v", err)
	}
}

func TestAtomicConcurrencySlotsAndFencedJobs(t *testing.T) {
	ctx := context.Background()
	mem := store.NewMemObjectStore()
	st := New(mem)
	now := time.Now().UnixMilli()
	tid := "ten_slots"
	_, err := st.CreateTenant(ctx, store.CreateTenantParams{
		TenantID:         tid,
		Name:             "slots",
		Tier:             "pro",
		BillingMode:      "prepaid",
		InitialCredits:   50,
		ConcurrencyLimit: 3,
		RateLimitRPM:     1000,
		KeyID:            "key_slots",
		KeyName:          "default",
		KeyPrefix:        "cr_live_" + tid + ".",
		KeyHash:          "kh_slots",
		Now:              now,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. 12 concurrent AcquireSlot calls against limit=3 -> strictly 3 succeed!
	var okCount atomic.Int64
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			runID := fmt.Sprintf("r_slot_%d", idx)
			agID := fmt.Sprintf("ag_slot_%d", idx)
			if err := st.AcquireSlot(ctx, tid, runID, agID, time.Minute, now); err == nil {
				okCount.Add(1)
			}
		}(i)
	}
	wg.Wait()
	if okCount.Load() != 3 {
		t.Fatalf("concurrent AcquireSlot allowed %d runs against limit=3", okCount.Load())
	}

	// Release one slot for r_slot and re-acquire with same agent -> old token cannot remove new slot!
	var firstRun string
	for i := 0; i < 12; i++ {
		rid := fmt.Sprintf("r_slot_%d", i)
		if ptr, _, gErr := getJSON[slotPtrDoc](ctx, mem, slotPtrKey(rid)); gErr == nil && ptr.AgentID != "" {
			firstRun = rid
			oldTok := ptr.Token
			if err := st.ReleaseSlot(ctx, rid); err != nil {
				t.Fatal(err)
			}
			// Re-acquire on same agent with new run.
			if err := st.AcquireSlot(ctx, tid, "r_slot_new", ptr.AgentID, time.Minute, now+1); err != nil {
				t.Fatalf("re-acquire failed: %v", err)
			}
			// Attempt stale token release of old run -> MUST NOT release r_slot_new!
			_ = st.releaseSlotWithToken(ctx, firstRun, oldTok)
			busy, _, _, err := st.CountBusyAgents(ctx, tid, now+2)
			if err != nil || busy != 3 {
				t.Fatalf("stale token corrupted busy count: busy=%d err=%v (want 3)", busy, err)
			}
			break
		}
	}
	if firstRun == "" {
		t.Fatal("failed to locate acquired slot")
	}

	// 2. Durable job duplicate EnqueueJob guard + ClaimSeq fencing + atomic FailJobFenced
	j := model.DurableJob{
		ID: "job_f1", Kind: "park_timeout", JobKey: "pt:1",
		PayloadJSON: json.RawMessage(`{}`), State: "pending", RunAt: now, MaxAttempts: 5, CreatedAt: now, UpdatedAt: now,
	}
	if err := st.EnqueueJob(ctx, j); err != nil {
		t.Fatal(err)
	}
	w1Claim, err := st.ClaimJobs(ctx, "worker-1", 5, 5*time.Second, now+10)
	if err != nil || len(w1Claim) != 1 || w1Claim[0].ClaimSeq != 1 {
		t.Fatalf("w1 ClaimJobs = (%+v, %v)", w1Claim, err)
	}
	// Duplicate EnqueueJob while running MUST NOT clobber LockedBy/ClaimSeq or add a duplicate timer.
	jDup := j
	jDup.RunAt = now + 5
	if err := st.EnqueueJob(ctx, jDup); err != nil {
		t.Fatal(err)
	}
	metas, _ := mem.List(ctx, "timers/", "", 50)
	if len(metas) != 1 {
		t.Fatalf("expected exactly 1 timer object after duplicate EnqueueJob, got %d", len(metas))
	}
	// Lease expires -> worker-2 claims with ClaimSeq == 2.
	w2Claim, err := st.ClaimJobs(ctx, "worker-2", 5, 5*time.Second, now+10_000)
	if err != nil || len(w2Claim) != 1 || w2Claim[0].ClaimSeq != 2 || w2Claim[0].LockedBy != "worker-2" {
		t.Fatalf("w2 steal ClaimJobs = (%+v, %v)", w2Claim, err)
	}
	// Worker-1's stale complete/fail MUST fail with ErrLeaseLost!
	if err := st.CompleteJobFenced(ctx, "job_f1", "worker-1", w1Claim[0].ClaimSeq, now+10_001); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("stale CompleteJobFenced err = %v, want ErrLeaseLost", err)
	}
	if err := st.FailJobFenced(ctx, "job_f1", "worker-1", w1Claim[0].ClaimSeq, "stale", now+11_000, false, now+10_001); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("stale FailJobFenced err = %v, want ErrLeaseLost", err)
	}
	// Worker-2 fails atomically -> next tick at now+20_000, re-claimed & completed fenced.
	if err := st.FailJobFenced(ctx, "job_f1", "worker-2", w2Claim[0].ClaimSeq, "retry", now+20_000, false, now+10_002); err != nil {
		t.Fatalf("worker-2 FailJobFenced: %v", err)
	}
	w2Re, err := st.ClaimJobs(ctx, "worker-2", 5, 5*time.Second, now+20_001)
	if err != nil || len(w2Re) != 1 || w2Re[0].ClaimSeq != 3 {
		t.Fatalf("w2 re-claim after retry = (%+v, %v)", w2Re, err)
	}
	if err := st.CompleteJobFenced(ctx, "job_f1", "worker-2", w2Re[0].ClaimSeq, now+20_002); err != nil {
		t.Fatalf("w2 CompleteJobFenced: %v", err)
	}
}

func TestCursorPaginatedScansNoStarvationOver100(t *testing.T) {
	ctx := context.Background()
	mem := store.NewMemObjectStore()
	st := New(mem)
	now := time.Now().UnixMilli()

	// 1. Runnable queue > 100 entries with first 105 locked by active leases.
	for i := 0; i < 115; i++ {
		tid, aid := seedTestTenantAndAgent(t, st, fmt.Sprintf("cur_%03d", i), 200, now)
		rid := fmt.Sprintf("run_cur_%03d", i)
		if _, err := st.CreateRun(ctx, model.RunRecord{
			ID: rid, AgentID: aid, TenantID: tid, Status: model.RunStatusQueued,
			Prompt: "go", MaxSteps: 3, Usage: model.EmptyUsage(), StartedAt: now + int64(i),
		}); err != nil {
			t.Fatal(err)
		}
		if i < 105 {
			if _, err := st.AcquireAgentLease(ctx, aid, "holder", time.Minute, now); err != nil {
				t.Fatal(err)
			}
		}
	}

	claimedRuns := map[string]bool{}
	for round := 0; round < 24 && len(claimedRuns) < 10; round++ {
		claims, err := st.ClaimRunnableRuns(ctx, 5, now+200)
		if err != nil {
			t.Fatal(err)
		}
		for _, cl := range claims {
			claimedRuns[cl.RunID] = true
		}
	}
	if len(claimedRuns) != 10 {
		t.Fatalf("expected cursor scan to reach all 10 unlocked runs past index 105, got %d: %v", len(claimedRuns), claimedRuns)
	}

	// 2. Timer queue > 100 entries with first 105 running/locked.
	for i := 0; i < 115; i++ {
		if err := st.EnqueueJob(ctx, model.DurableJob{
			ID: fmt.Sprintf("job_c_%03d", i), Kind: "park_timeout", JobKey: fmt.Sprintf("k_%03d", i),
			PayloadJSON: json.RawMessage(`{}`), State: "pending", RunAt: now + int64(i), MaxAttempts: 3, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatal(err)
		}
	}
	w1, err := st.ClaimJobs(ctx, "wA", 105, time.Minute, now+500)
	if err != nil || len(w1) != 105 {
		t.Fatalf("wA ClaimJobs(105) = (%d, %v)", len(w1), err)
	}
	w2, err := st.ClaimJobs(ctx, "wB", 20, time.Minute, now+501)
	if err != nil || len(w2) != 10 {
		t.Fatalf("expected wB to claim 10 remaining due jobs past 105 locked jobs, got %d err=%v", len(w2), err)
	}
}

func TestBoundedHeadLosslessEventArchiveAndMissingSegmentError(t *testing.T) {
	ctx := context.Background()
	mem := store.NewMemObjectStore()
	st := New(mem, Options{JournalBatchEvents: 2})
	now := time.Now().UnixMilli()
	_, aid := seedTestTenantAndAgent(t, st, "arch", 2, now)

	lease, err := st.AcquireAgentLease(ctx, aid, "arch-wrk", time.Minute, now)
	if err != nil {
		t.Fatal(err)
	}

	// Append 1400 fenced events -> triggers multiple eventManifestDoc rollovers (32 per seg, >32 segs per head).
	const totalEvents = 1400
	for i := 1; i <= totalEvents; i++ {
		if _, err := st.AppendEventFenced(ctx, lease, nil, "tick", map[string]any{"n": i}, now+int64(i)); err != nil {
			t.Fatalf("AppendEventFenced(%d): %v", i, err)
		}
	}

	head, _, err := getJSON[agentHead](ctx, mem, agentHeadKey(aid))
	if err != nil {
		t.Fatal(err)
	}
	if len(head.EventSegments) > 32 {
		t.Fatalf("expected head.EventSegments bounded <= 32, got %d", len(head.EventSegments))
	}
	if head.EventArchiveKey == "" {
		t.Fatal("expected EventArchiveKey to be populated after >32 event segments")
	}

	var evs []model.AgentEventRecord
	after := int64(0)
	for {
		page, nextAfter, gErr := st.GetEvents(ctx, aid, after, false, "", 500)
		if gErr != nil {
			t.Fatalf("GetEvents page (after=%d): %v", after, gErr)
		}
		if len(page) == 0 {
			break
		}
		evs = append(evs, page...)
		after = nextAfter
	}
	if len(evs) != totalEvents {
		t.Fatalf("GetEvents paginated replay got %d events, want %d", len(evs), totalEvents)
	}
	for i, ev := range evs {
		if ev.Seq != int64(i+1) {
			t.Fatalf("event[%d] seq = %d, want %d", i, ev.Seq, i+1)
		}
	}

	// Corrupt/delete the earliest archived event segment -> GetEvents MUST return an error!
	archMan, _, err := getJSON[eventManifestDoc](ctx, mem, head.EventArchiveKey)
	if err != nil || len(archMan.Segments) == 0 {
		t.Fatalf("load archive manifest: %v (%+v)", err, archMan)
	}
	if err := mem.Delete(ctx, archMan.Segments[0].Key); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.GetEvents(ctx, aid, 0, false, "", totalEvents+50); err == nil {
		t.Fatal("expected GetEvents to return error when archived event segment is missing")
	}

	// Journal segment archive rollover (`JournalBatchEvents: 2`, >32 segments = >64 entries).
	for i := 1; i <= 90; i++ {
		if _, err := st.AppendEntryFenced(ctx, lease, model.AgentEntry{
			AgentID: aid, Kind: model.EntryUser, Role: "user",
			Content: model.StoredMessageContent{Text: fmt.Sprintf("m-%d", i)}, CreatedAt: now + int64(i),
		}); err != nil {
			t.Fatalf("AppendEntryFenced(%d): %v", i, err)
		}
	}
	head2, _, err := getJSON[agentHead](ctx, mem, agentHeadKey(aid))
	if err != nil {
		t.Fatal(err)
	}
	if len(head2.Segments) > 32 || head2.JournalArchiveKey == "" {
		t.Fatalf("expected bounded journal segments (got %d) + JournalArchiveKey=%q", len(head2.Segments), head2.JournalArchiveKey)
	}
	entries, err := st.ListAgentEntries(ctx, aid)
	if err != nil || len(entries) != 90 {
		t.Fatalf("ListAgentEntries got %d entries (err=%v), want 90", len(entries), err)
	}
}

func TestFaultInjectionKillPointsBetweenWrites(t *testing.T) {
	ctx := context.Background()
	rawMem := store.NewMemObjectStore()
	fobs := &faultObjectStore{inner: rawMem}
	st := New(fobs)
	now := time.Now().UnixMilli()

	// 1. Kill-point after CommitRunTerminalFenced CAS before outbox/settlements/ write -> ReconcileActiveAgents recovers & settles once!
	tid1, aid1 := seedTestTenantAndAgent(t, st, "kp_outbox", 2, now)
	if _, err := st.CreateRun(ctx, model.RunRecord{
		ID: "run_kp1", AgentID: aid1, TenantID: tid1, Status: model.RunStatusQueued,
		Prompt: "settle me", MaxSteps: 5, Usage: model.EmptyUsage(), StartedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	l1, err := st.AcquireAgentLease(ctx, aid1, "wrk-k1", 10*time.Second, now+1)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.BeginRunFenced(ctx, l1, "run_kp1", "settle me", "openrouter/openai/gpt-6-luna", now+2); err != nil {
		t.Fatal(err)
	}
	fobs.FailNextPut("outbox/settlements/", "")
	if _, cErr := st.CommitRunTerminalFenced(ctx, l1, store.CommitRunTerminalParams{
		RunID: "run_kp1", Status: model.RunStatusCompleted, Text: "done",
		Settlement: &model.SettlementOutboxItem{
			RefID: "run:run_kp1", TenantID: tid1, AgentID: aid1, AgentKey: "key-kp_outbox",
			Kind: "run", Model: "openrouter/openai/gpt-6-luna", CostUSD: 2.50, CostSource: "openrouter", CreatedAt: now + 3,
		},
		EventType: "run_completed", Now: now + 3,
	}); cErr == nil {
		t.Fatal("expected simulated crash error on outbox PUT failure after atomic head CAS")
	}
	fobs.Clear()
	_ = st.ReleaseAgentLease(ctx, l1)
	if r1After, gErr := st.GetRun(ctx, aid1, "run_kp1"); gErr != nil || r1After.Status != model.RunStatusCompleted {
		t.Fatalf("run_kp1 not durably committed in head after outbox crash: %+v err=%v", r1After, gErr)
	}

	if outs, _ := rawMem.List(ctx, "outbox/settlements/", "", 10); len(outs) != 0 {
		t.Fatalf("expected 0 outbox files right after simulated crash, got %d", len(outs))
	}
	repaired, err := st.ReconcileActiveAgents(ctx, now+5)
	if err != nil || repaired == 0 {
		t.Fatalf("ReconcileActiveAgents = (%d, %v), want >= 1", repaired, err)
	}
	due, err := st.ClaimDueSettlements(ctx, 10, time.Minute, now+6)
	if err != nil || len(due) != 1 || due[0].RefID != "run:run_kp1" {
		t.Fatalf("ClaimDueSettlements after reconcile = (%+v, %v)", due, err)
	}
	if applied, err := st.SettleUsage(ctx, due[0], now+7); err != nil || !applied {
		t.Fatalf("SettleUsage = (%v, %v)", applied, err)
	}
	if err := st.MarkSettlementDone(ctx, due[0].RefID, now+8); err != nil {
		t.Fatal(err)
	}
	ten1, _ := st.GetTenant(ctx, tid1)
	if ten1.BalanceUSD != 97.5 {
		t.Fatalf("expected BalanceUSD 97.5 after single settlement, got %v", ten1.BalanceUSD)
	}

	// 2. Kill-point after CreateRun CAS before /idempotency/ and queue/runnable/ -> retry doesn't poison & reconciler repairs runnable!
	tid2, aid2 := seedTestTenantAndAgent(t, st, "kp_create", 2, now)
	fobs.FailNextPut("agents/"+aid2+"/idempotency/", "")
	idKey := "idemp-kp-1"
	rInit, err := st.CreateRun(ctx, model.RunRecord{
		ID: "run_kp2", AgentID: aid2, TenantID: tid2, IdempotencyKey: &idKey, Status: model.RunStatusQueued,
		Prompt: "once", MaxSteps: 5, Usage: model.EmptyUsage(), StartedAt: now + 10,
	})
	if err != nil || rInit.ID != "run_kp2" {
		t.Fatalf("CreateRun = (%+v, %v)", rInit, err)
	}
	fobs.Clear()
	// Also simulate missing runnable marker.
	_ = rawMem.Delete(ctx, runnableKey(rInit.StartedAt, aid2, rInit.ID))
	// Retry with same idempotencyKey MUST return same run ID from RecentIdempKeys inside head.json!
	rRetry, err := st.CreateRun(ctx, model.RunRecord{
		ID: "run_kp2_dup", AgentID: aid2, TenantID: tid2, IdempotencyKey: &idKey, Status: model.RunStatusQueued,
		Prompt: "once", MaxSteps: 5, Usage: model.EmptyUsage(), StartedAt: now + 11,
	})
	if err != nil || rRetry.ID != "run_kp2" {
		t.Fatalf("CreateRun retry = (%+v, %v), want run_kp2", rRetry, err)
	}
	if _, err := st.ReconcileActiveAgents(ctx, now+12); err != nil {
		t.Fatal(err)
	}
	claims2, err := st.ClaimRunnableRuns(ctx, 10, now+13)
	if err != nil || len(claims2) == 0 {
		t.Fatalf("expected ReconcileActiveAgents to repair missing runnable marker, got claims=%+v err=%v", claims2, err)
	}

	// 3. Kill-point between ParkRunForWaitFenced CAS and post-CAS runnable Delete -> signal still wakes run cleanly!
	tid3, aid3 := seedTestTenantAndAgent(t, st, "kp_park", 2, now)
	if _, err := st.CreateRun(ctx, model.RunRecord{
		ID: "run_kp3", AgentID: aid3, TenantID: tid3, Status: model.RunStatusQueued,
		Prompt: "park me", MaxSteps: 5, Usage: model.EmptyUsage(), StartedAt: now + 20,
	}); err != nil {
		t.Fatal(err)
	}
	l3, _ := st.AcquireAgentLease(ctx, aid3, "wrk-k3", 10*time.Second, now+21)
	if _, _, err := st.BeginRunFenced(ctx, l3, "run_kp3", "park me", "openrouter/openai/gpt-6-luna", now+22); err != nil {
		t.Fatal(err)
	}
	fobs.FailNextDelete("queue/runnable/")
	if _, _, err := st.ParkRunForWaitFenced(ctx, l3, store.ParkRunForWaitParams{
		RunID: "run_kp3", WaitID: "wait_kp3", Kind: "webhook_tool", ToolCallID: "tc_kp3", ToolName: "hook",
		ExpiresAt: now + 60_000, Now: now + 23,
	}); err != nil {
		t.Fatalf("ParkRunForWaitFenced failed under runnable delete fault: %v", err)
	}
	fobs.Clear()
	_ = st.ReleaseAgentLease(ctx, l3)
	resWait, _ := json.Marshal(map[string]any{"ok": true})
	outcome, _, err := st.DeliverParkedSignal(ctx, aid3, "wait_kp3", tid3, "run_kp3", model.ParkedSignalPayload{
		OK: true, Result: resWait, At: now + 24,
	}, now+24)
	if err != nil || outcome != "delivered" {
		t.Fatalf("DeliverParkedSignal = (%q, %v)", outcome, err)
	}
	claims3, err := st.ClaimRunnableRuns(ctx, 20, now+25)
	if err != nil {
		t.Fatal(err)
	}
	foundRun3 := false
	for _, cl := range claims3 {
		if cl.RunID == "run_kp3" {
			foundRun3 = true
		}
	}
	if !foundRun3 {
		t.Fatalf("expected nonced wake for run_kp3 to be claimable even with stale runnable key: claims=%+v", claims3)
	}

	// 4. Kill-point between ParkRunForInputFenced CAS and post-CAS cleanup -> RespondToInput re-queues without duplicating user prompt!
	fobs.FailNextDelete("queue/runnable/")
	l3b, _ := st.AcquireAgentLease(ctx, aid3, "wrk-k3b", 10*time.Second, now+26)
	if _, err := st.ParkRunForInputFenced(ctx, l3b, store.ParkRunForInputParams{
		RunID: "run_kp3", InputID: "inp_kp3", ToolCallID: "tc_in3", Kind: "approval",
		Prompt: map[string]any{"tool": "t"}, ExpiresAt: now + 60_000, Now: now + 27,
	}); err != nil {
		t.Fatalf("ParkRunForInputFenced: %v", err)
	}
	fobs.Clear()
	_ = st.ReleaseAgentLease(ctx, l3b)
	appTrue := true
	if _, err := st.RespondToInput(ctx, aid3, "inp_kp3", store.RespondInputParams{Approved: &appTrue, Now: now + 28}); err != nil {
		t.Fatalf("RespondToInput: %v", err)
	}
	l3c, _ := st.AcquireAgentLease(ctx, aid3, "wrk-k3c", 10*time.Second, now+29)
	defer st.ReleaseAgentLease(ctx, l3c)
	// Simulate worker resume reading updated RunRecord (still Active/Running with RespondToInput preserved metadata).
	run3After, _ := st.GetRun(ctx, aid3, "run_kp3")
	if run3After.Status != model.RunStatusQueued {
		t.Fatalf("expected run_kp3 Queued after RespondToInput, got %s", run3After.Status)
	}
	entriesBefore, _ := st.ListAgentEntries(ctx, aid3)
	if _, _, err := st.BeginRunFenced(ctx, l3c, "run_kp3", "park me", "openrouter/openai/gpt-6-luna", now+30); err != nil {
		t.Fatal(err)
	}
	entriesAfter, _ := st.ListAgentEntries(ctx, aid3)
	if len(entriesAfter) != len(entriesBefore) {
		t.Fatalf("UserEntryRecorded lost across input park/resume! before=%d after=%d", len(entriesBefore), len(entriesAfter))
	}
}

func TestS3ExpressMockWithS3StoreTimersAndScans(t *testing.T) {
	mem := store.NewMemObjectStore()
	rng := rand.New(rand.NewSource(42))

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("session") {
			w.Header().Set("Content-Type", "application/xml")
			_, _ = fmt.Fprintf(w, `<CreateSessionResult><Credentials><SessionToken>exp-tok</SessionToken><AccessKeyId>ak</AccessKeyId><SecretAccessKey>sk</SecretAccessKey><Expiration>%s</Expiration></Credentials></CreateSessionResult>`,
				time.Now().UTC().Add(15*time.Minute).Format(time.RFC3339))
			return
		}
		if r.Header.Get("x-amz-s3session-token") != "exp-tok" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if r.URL.Query().Get("list-type") == "2" {
			if r.URL.Query().Has("start-after") {
				w.WriteHeader(http.StatusNotImplemented)
				_, _ = w.Write([]byte(`<Error><Code>NotImplemented</Code></Error>`))
				return
			}
			pfx := r.URL.Query().Get("prefix")
			if pfx != "" && !strings.HasSuffix(pfx, "/") {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`<Error><Code>InvalidArgument</Code></Error>`))
				return
			}
			all, _ := mem.List(r.Context(), pfx, "", 0)
			// Deliberately scramble key order to simulate live S3 Express directory bucket listing.
			scrambled := append([]store.ObjectMeta(nil), all...)
			rng.Shuffle(len(scrambled), func(i, j int) { scrambled[i], scrambled[j] = scrambled[j], scrambled[i] })

			const pageLimit = 4
			offset := 0
			if ct := r.URL.Query().Get("continuation-token"); ct != "" {
				offset, _ = strconv.Atoi(ct)
			}
			end := min(offset+pageLimit, len(scrambled))
			page := scrambled[offset:end]
			type xmlItem struct {
				Key  string `xml:"Key"`
				Size int64  `xml:"Size"`
				ETag string `xml:"ETag"`
			}
			var out struct {
				XMLName               xml.Name  `xml:"ListBucketResult"`
				Contents              []xmlItem `xml:"Contents"`
				IsTruncated           bool      `xml:"IsTruncated"`
				NextContinuationToken string    `xml:"NextContinuationToken,omitempty"`
			}
			for _, it := range page {
				out.Contents = append(out.Contents, xmlItem{Key: it.Key, Size: it.Size, ETag: it.ETag})
			}
			if end < len(scrambled) {
				out.IsTruncated = true
				out.NextContinuationToken = strconv.Itoa(end)
			}
			w.Header().Set("Content-Type", "application/xml")
			_ = xml.NewEncoder(w).Encode(out)
			return
		}

		key := strings.TrimPrefix(r.URL.Path, "/exp--use1-az4--x-s3/")
		switch r.Method {
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			if r.Header.Get("If-None-Match") == "*" {
				m, err := mem.PutIfNotExists(r.Context(), key, body, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusConflict)
					return
				}
				w.Header().Set("ETag", m.ETag)
				w.WriteHeader(http.StatusOK)
				return
			}
			if etag := r.Header.Get("If-Match"); etag != "" {
				m, err := mem.PutIfMatch(r.Context(), key, etag, body, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusConflict)
					return
				}
				w.Header().Set("ETag", m.ETag)
				w.WriteHeader(http.StatusOK)
				return
			}
			m, _ := mem.Put(r.Context(), key, body, r.Header.Get("Content-Type"))
			w.Header().Set("ETag", m.ETag)
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			data, m, err := mem.Get(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", m.ETag)
			w.Header().Set("Content-Type", m.ContentType)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
		case http.MethodHead:
			m, err := mem.Head(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", m.ETag)
			w.Header().Set("Content-Length", strconv.FormatInt(m.Size, 10))
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			_ = mem.Delete(r.Context(), key)
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer srv.Close()

	es := store.NewS3ExpressObjectStore(store.S3ExpressConfig{
		Endpoint:  srv.URL,
		Bucket:    "exp--use1-az4--x-s3",
		Region:    "us-east-1",
		AccessKey: "ak",
		SecretKey: "sk",
	})
	st := New(es)
	ctx := context.Background()
	now := time.Now().UnixMilli()
	tid, aid := seedTestTenantAndAgent(t, st, "exp_scans", 16, now)

	// 1. Due + future timers across shards: hitFuture MUST NOT cause due timers to be skipped!
	for i := 0; i < 8; i++ {
		runAt := now - int64((i+1)*1000)
		if err := st.EnqueueJob(ctx, model.DurableJob{
			ID: fmt.Sprintf("due_%02d", i), Kind: "park_timeout", JobKey: fmt.Sprintf("due_%02d", i),
			PayloadJSON: json.RawMessage(`{}`), State: "pending", RunAt: runAt, MaxAttempts: 3, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 6; i++ {
		futureAt := now + int64((i+5)*60_000)
		if err := st.EnqueueJob(ctx, model.DurableJob{
			ID: fmt.Sprintf("fut_%02d", i), Kind: "park_timeout", JobKey: fmt.Sprintf("fut_%02d", i),
			PayloadJSON: json.RawMessage(`{}`), State: "pending", RunAt: futureAt, MaxAttempts: 3, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatal(err)
		}
	}
	claimedJobs, err := st.ClaimJobs(ctx, "exp-wrk", 20, time.Minute, now)
	if err != nil {
		t.Fatalf("Express ClaimJobs: %v", err)
	}
	if len(claimedJobs) != 8 {
		t.Fatalf("expected all 8 due jobs claimed despite unordered future timers on Express, got %d", len(claimedJobs))
	}

	// 2. Runnable run + active_agents reconcile + pending_costs scans (all use startAfter paging in s3store)
	if _, err := st.CreateRun(ctx, model.RunRecord{
		ID: "run_exp1", AgentID: aid, TenantID: tid, Status: model.RunStatusQueued,
		Prompt: "hi", MaxSteps: 3, Usage: model.EmptyUsage(), StartedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := mem.Delete(ctx, runnableKey(now, aid, "run_exp1")); err != nil {
		t.Fatal(err)
	}
	repaired, err := st.ReconcileActiveAgents(ctx, now+10)
	if err != nil || repaired == 0 {
		t.Fatalf("Express ReconcileActiveAgents = (%d, %v)", repaired, err)
	}
	claims, err := st.ClaimRunnableRuns(ctx, 10, now+11)
	if err != nil || len(claims) != 1 || claims[0].RunID != "run_exp1" {
		t.Fatalf("Express ClaimRunnableRuns = (%+v, %v)", claims, err)
	}
	for i := 0; i < 6; i++ {
		if _, err := st.RecordPendingCost(ctx, model.PendingCostRecord{
			RefID: fmt.Sprintf("exp_pc_%d", i), TenantID: tid, AgentID: aid, Model: "openrouter/openai/gpt-6-luna",
			CreatedAt: now + int64(i), UpdatedAt: now + int64(i),
		}, 1000); err != nil {
			t.Fatal(err)
		}
	}
	pcs, err := st.ListPendingCosts(ctx, tid)
	if err != nil || len(pcs) != 6 {
		t.Fatalf("Express ListPendingCosts = (%d, %v)", len(pcs), err)
	}
}
