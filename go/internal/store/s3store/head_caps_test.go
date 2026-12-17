package s3store_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

func TestAgentHeadRollingCapsThousandsOfRuns(t *testing.T) {
	ctx := context.Background()
	mem := store.NewMemObjectStore()
	const (
		maxSegs   = 8
		maxEvSegs = 8
		maxSteps  = 16
		maxRuns   = 16
		maxIdemp  = 32
		totalRuns = 2000
	)
	st := s3store.New(mem, s3store.Options{
		JournalBatchEvents:   16, // flushes every ~8 runs -> 250+ event segments and 30+ archive rolls over 2000 runs
		JournalBatchMs:       1,
		MaxHeadSegments:      maxSegs,
		MaxHeadEventSegments: maxEvSegs,
		MaxHeadSteps:         maxSteps,
		MaxHeadRunSummaries:  maxRuns,
		MaxHeadIdempKeys:     maxIdemp,
	})

	now := int64(1_700_000_000_000)
	if _, err := st.CreateTenant(ctx, store.CreateTenantParams{
		TenantID:    "ten_caps",
		Name:        "Caps Tenant",
		Tier:        "free",
		BillingMode: "internal",
		KeyID:       "key_caps",
		KeyName:     "caps",
		KeyPrefix:   "cr_test",
		KeyHash:     "caps_hash_0",
		Now:         now,
	}); err != nil {
		t.Fatalf("CreateTenant: %v", err)
	}
	ag, _, err := st.UpsertAgent(ctx, store.UpsertAgentParams{
		CreateOnly: true,
		Config: model.AgentConfig{
			ID:        "ag_caps",
			TenantID:  "ten_caps",
			Key:       "caps-agent",
			Engine:    "go-loop",
			Model:     "azure/gpt-6-luna",
			CreatedAt: now,
			UpdatedAt: now,
		},
	})
	if err != nil {
		t.Fatalf("UpsertAgent: %v", err)
	}

	bigPrompt := strings.Repeat("p", 1024)
	bigReply := strings.Repeat("r", 1024)
	bigOutJSON, _ := json.Marshal(map[string]any{"reply": bigReply})
	var firstRunID string
	var midRunID string
	var lastRunID string

	var lease model.AgentLease
	for i := 0; i < totalRuns; i++ {
		ts := now + int64(i*10)
		runID := fmt.Sprintf("run_%04d", i)
		idemp := fmt.Sprintf("idemp-%04d", i)
		if i == 0 {
			firstRunID = runID
		}
		if i == totalRuns/2 {
			midRunID = runID
		}
		if i == totalRuns-1 {
			lastRunID = runID
		}

		if _, err := st.CreateRun(ctx, model.RunRecord{
			ID:             runID,
			AgentID:        ag.ID,
			TenantID:       ag.TenantID,
			Actor:          "api",
			IdempotencyKey: &idemp,
			Status:         model.RunStatusQueued,
			WhileRunning:   "queue",
			Prompt:         bigPrompt,
			AdmissionState: "admitted",
			Usage:          model.EmptyUsage(),
			StartedAt:      ts,
		}); err != nil {
			t.Fatalf("run %d CreateRun: %v", i, err)
		}

		if i%50 == 0 {
			if lease.AgentID != "" {
				_ = st.ReleaseAgentLease(ctx, lease)
			}
			lease, err = st.AcquireAgentLease(ctx, ag.ID, "wrk-caps", 300_000_000_000, ts)
			if err != nil {
				t.Fatalf("run %d AcquireAgentLease: %v", i, err)
			}
		}
		if _, _, err := st.BeginRunFenced(ctx, lease, runID, bigPrompt, "azure/gpt-6-luna", ts+1); err != nil {
			t.Fatalf("run %d BeginRunFenced: %v", i, err)
		}
		stepID := fmt.Sprintf("stp_%04d", i)
		if err := st.CreateRunStepFenced(ctx, lease, model.RunStep{
			ID:        stepID,
			RunID:     runID,
			AgentID:   ag.ID,
			StepIndex: i,
			Kind:      "model_call",
			Status:    "running",
			CreatedAt: ts + 2,
			UpdatedAt: ts + 2,
		}); err != nil {
			t.Fatalf("run %d CreateRunStepFenced: %v", i, err)
		}
		if _, err := st.CommitModelTurnFenced(ctx, lease, store.CommitModelTurnParams{
			RunID:         runID,
			StepID:        stepID,
			AssistantText: bigReply,
			StopReason:    "stop",
			Usage:         model.EmptyUsage(),
			Now:           ts + 3,
		}); err != nil {
			t.Fatalf("run %d CommitModelTurnFenced: %v", i, err)
		}
		if _, err := st.CommitRunTerminalFenced(ctx, lease, store.CommitRunTerminalParams{
			RunID:      runID,
			Status:     model.RunStatusCompleted,
			Text:       bigReply,
			OutputJSON: bigOutJSON,
			Usage:      model.EmptyUsage(),
			EventType:  "run_completed",
			EventData:  map[string]any{"runId": runID},
			Now:        ts + 4,
		}); err != nil {
			t.Fatalf("run %d CommitRunTerminalFenced: %v", i, err)
		}
	}
	if lease.AgentID != "" {
		_ = st.ReleaseAgentLease(ctx, lease)
	}

	rawHead, _, err := mem.Get(ctx, "agents/"+ag.ID+"/head.json")
	if err != nil {
		t.Fatalf("read raw head.json: %v", err)
	}
	if len(rawHead) >= 256*1024 {
		t.Fatalf("expected bounded head.json after %d runs, got %d bytes", totalRuns, len(rawHead))
	}

	var rawDoc struct {
		Segments         []json.RawMessage `json:"segments"`
		EventSegments    []json.RawMessage `json:"eventSegments"`
		Steps            []json.RawMessage `json:"steps"`
		RunSummaries     []json.RawMessage `json:"runSummaries"`
		RecentIdempKeys  map[string]string `json:"recentIdempKeys"`
		RecentIdempOrder []string          `json:"recentIdempOrder"`
	}
	if err := json.Unmarshal(rawHead, &rawDoc); err != nil {
		t.Fatalf("decode raw head.json: %v", err)
	}
	if len(rawDoc.Segments) > maxSegs {
		t.Fatalf("expected len(Segments) <= %d, got %d", maxSegs, len(rawDoc.Segments))
	}
	if len(rawDoc.EventSegments) > maxEvSegs {
		t.Fatalf("expected len(EventSegments) <= %d, got %d", maxEvSegs, len(rawDoc.EventSegments))
	}
	if len(rawDoc.Steps) > maxSteps {
		t.Fatalf("expected len(Steps) <= %d, got %d", maxSteps, len(rawDoc.Steps))
	}
	if len(rawDoc.RunSummaries) != maxRuns {
		t.Fatalf("expected len(RunSummaries) == %d, got %d", maxRuns, len(rawDoc.RunSummaries))
	}
	if len(rawDoc.RecentIdempKeys) != maxIdemp || len(rawDoc.RecentIdempOrder) != maxIdemp {
		t.Fatalf("expected deterministic FIFO idemp window == %d, got map=%d order=%d",
			maxIdemp, len(rawDoc.RecentIdempKeys), len(rawDoc.RecentIdempOrder))
	}

	// Verify full history across rolled archive manifests is still intact and readable.
	allEntries, err := st.ListAgentEntries(ctx, ag.ID)
	if err != nil {
		t.Fatalf("ListAgentEntries after %d runs: %v", totalRuns, err)
	}
	if want := totalRuns * 2; len(allEntries) != want {
		t.Fatalf("expected %d total journal entries across manifests, got %d", want, len(allEntries))
	}

	// Verify old runs trimmed/slimmed out of head.json are still readable from archive objects.
	for _, checkID := range []string{firstRunID, midRunID, lastRunID} {
		rec, err := st.GetRun(ctx, ag.ID, checkID)
		if err != nil {
			t.Fatalf("GetRun(%s): %v", checkID, err)
		}
		if rec.Text != bigReply || rec.Output == nil {
			t.Fatalf("expected full archived payload for %s, got textLen=%d output=%v", checkID, len(rec.Text), rec.Output)
		}
	}

	// Verify in-window idempotency key deduplicates cleanly via head.json without creating a new run.
	inWindowKey := fmt.Sprintf("idemp-%04d", totalRuns-1)
	dup, err := st.CreateRun(ctx, model.RunRecord{
		ID:             "run_dup_check",
		AgentID:        ag.ID,
		TenantID:       ag.TenantID,
		Actor:          "api",
		IdempotencyKey: &inWindowKey,
		Status:         model.RunStatusQueued,
		WhileRunning:   "queue",
		Prompt:         "should dedupe",
		AdmissionState: "admitted",
		Usage:          model.EmptyUsage(),
		StartedAt:      now + 999_999,
	})
	if err != nil {
		t.Fatalf("CreateRun idempotent retry: %v", err)
	}
	if dup.ID != lastRunID {
		t.Fatalf("expected idempotency retry to return %s, got %s", lastRunID, dup.ID)
	}

	// Verify active multi-step run also respects MaxHeadSteps cap while retaining newest/active steps.
	stepRunID := "run_steps_cap"
	tsStep := now + 1_000_000
	if _, err := st.CreateRun(ctx, model.RunRecord{
		ID: stepRunID, AgentID: ag.ID, TenantID: ag.TenantID, Actor: "api",
		Status: model.RunStatusQueued, WhileRunning: "queue", Prompt: "many steps",
		AdmissionState: "admitted", Usage: model.EmptyUsage(), StartedAt: tsStep,
	}); err != nil {
		t.Fatalf("stepRun CreateRun: %v", err)
	}
	stepLease, err := st.AcquireAgentLease(ctx, ag.ID, "wrk-steps", 30_000_000_000, tsStep)
	if err != nil {
		t.Fatalf("stepRun AcquireAgentLease: %v", err)
	}
	if _, _, err := st.BeginRunFenced(ctx, stepLease, stepRunID, "many steps", "azure/gpt-6-luna", tsStep+1); err != nil {
		t.Fatalf("stepRun BeginRunFenced: %v", err)
	}
	for k := 0; k < maxSteps+12; k++ {
		stID := fmt.Sprintf("stp_cap_%02d", k)
		if err := st.CreateRunStepFenced(ctx, stepLease, model.RunStep{
			ID: stID, RunID: stepRunID, AgentID: ag.ID, StepIndex: k, Kind: "model_call", Status: "running",
			CreatedAt: tsStep + int64(k), UpdatedAt: tsStep + int64(k),
		}); err != nil {
			t.Fatalf("CreateRunStepFenced %d: %v", k, err)
		}
		if _, err := st.CommitModelTurnFenced(ctx, stepLease, store.CommitModelTurnParams{
			RunID: stepRunID, StepID: stID, AssistantText: "step", StopReason: "stop",
			Usage: model.EmptyUsage(), Now: tsStep + int64(k) + 1,
		}); err != nil {
			t.Fatalf("CommitModelTurnFenced %d: %v", k, err)
		}
	}
	rawHead2, _, err := mem.Get(ctx, "agents/"+ag.ID+"/head.json")
	if err != nil {
		t.Fatal(err)
	}
	var rawDoc2 struct {
		Steps []model.RunStep `json:"steps"`
	}
	if err := json.Unmarshal(rawHead2, &rawDoc2); err != nil {
		t.Fatal(err)
	}
	if len(rawDoc2.Steps) != maxSteps {
		t.Fatalf("expected active multi-step run to cap head Steps at %d, got %d", maxSteps, len(rawDoc2.Steps))
	}
	_ = st.ReleaseAgentLease(ctx, stepLease)
}

type failKeyPutObjectStore struct {
	store.ObjectStore
	targetKey string
	fail      atomic.Bool
}

func (f *failKeyPutObjectStore) shouldFail(key string) bool {
	return f.fail.Load() && key == f.targetKey
}

func (f *failKeyPutObjectStore) Put(ctx context.Context, key string, data []byte, contentType string) (store.ObjectMeta, error) {
	if f.shouldFail(key) {
		return store.ObjectMeta{}, errors.New("injected archive put failure")
	}
	return f.ObjectStore.Put(ctx, key, data, contentType)
}

func (f *failKeyPutObjectStore) PutIfNotExists(ctx context.Context, key string, data []byte, contentType string) (store.ObjectMeta, error) {
	if f.shouldFail(key) {
		return store.ObjectMeta{}, errors.New("injected archive put failure")
	}
	return f.ObjectStore.PutIfNotExists(ctx, key, data, contentType)
}

func (f *failKeyPutObjectStore) PutIfMatch(ctx context.Context, key, ifMatch string, data []byte, contentType string) (store.ObjectMeta, error) {
	if f.shouldFail(key) {
		return store.ObjectMeta{}, errors.New("injected archive put failure")
	}
	return f.ObjectStore.PutIfMatch(ctx, key, ifMatch, data, contentType)
}

func TestGetRunDoesNotReturnStaleArchiveWhenArchiveWriteFails(t *testing.T) {
	ctx := context.Background()
	mem := store.NewMemObjectStore()
	const (
		agentID = "ag_n1"
		r1ID    = "run_n1_first"
		r2ID    = "run_n1_queued"
	)
	r1ArchiveKey := "agents/" + agentID + "/runs/" + r1ID + ".json"
	fault := &failKeyPutObjectStore{ObjectStore: mem, targetKey: r1ArchiveKey}
	st := s3store.New(fault)

	now := int64(1_700_000_000_000)
	if _, err := st.CreateTenant(ctx, store.CreateTenantParams{
		TenantID: "ten_n1", Name: "N1 Tenant", Tier: "free", BillingMode: "internal",
		KeyID: "key_n1", KeyName: "n1", KeyPrefix: "cr_test", KeyHash: "n1_hash_0", Now: now,
	}); err != nil {
		t.Fatalf("CreateTenant: %v", err)
	}
	ag, _, err := st.UpsertAgent(ctx, store.UpsertAgentParams{
		CreateOnly: true,
		Config: model.AgentConfig{
			ID: agentID, TenantID: "ten_n1", Key: "n1-agent",
			Engine: "go-loop", Model: "azure/gpt-6-luna", CreatedAt: now, UpdatedAt: now,
		},
	})
	if err != nil {
		t.Fatalf("UpsertAgent: %v", err)
	}

	fullPrompt := strings.Repeat("P", 700)
	fullReply := strings.Repeat("R", 700)
	fullOutJSON, _ := json.Marshal(map[string]any{"answer": fullReply})

	// 1. Create and begin R1 so its archive object records Status=running.
	if _, err := st.CreateRun(ctx, model.RunRecord{
		ID: r1ID, AgentID: ag.ID, TenantID: ag.TenantID, Actor: "api",
		Status: model.RunStatusQueued, WhileRunning: "queue", Prompt: fullPrompt,
		AdmissionState: "admitted", Usage: model.EmptyUsage(), StartedAt: now,
	}); err != nil {
		t.Fatalf("CreateRun R1: %v", err)
	}
	lease, err := st.AcquireAgentLease(ctx, ag.ID, "wrk-n1", 60_000_000_000, now)
	if err != nil {
		t.Fatalf("AcquireAgentLease: %v", err)
	}
	if _, _, err := st.BeginRunFenced(ctx, lease, r1ID, fullPrompt, "azure/gpt-6-luna", now+1); err != nil {
		t.Fatalf("BeginRunFenced R1: %v", err)
	}

	// 2. Queue R2 behind active R1, then fail archive writes for R1 and complete R1.
	if _, err := st.CreateRun(ctx, model.RunRecord{
		ID: r2ID, AgentID: ag.ID, TenantID: ag.TenantID, Actor: "api",
		Status: model.RunStatusQueued, WhileRunning: "queue", Prompt: "second queued",
		AdmissionState: "admitted", Usage: model.EmptyUsage(), StartedAt: now + 2,
	}); err != nil {
		t.Fatalf("CreateRun R2: %v", err)
	}
	fault.fail.Store(true)
	if _, err := st.CommitRunTerminalFenced(ctx, lease, store.CommitRunTerminalParams{
		RunID: r1ID, Status: model.RunStatusCompleted, Text: fullReply, OutputJSON: fullOutJSON,
		Usage: model.EmptyUsage(), EventType: "run_completed", EventData: map[string]any{"runId": r1ID},
		Now: now + 3,
	}); err != nil {
		t.Fatalf("CommitRunTerminalFenced R1: %v", err)
	}

	// Archive still has Status=running, yet GetRun & ListRuns MUST return completed with full fields (N1 + N8).
	got1, err := st.GetRun(ctx, ag.ID, r1ID)
	if err != nil {
		t.Fatalf("GetRun(R1) after failed archive put: %v", err)
	}
	if got1.Status != model.RunStatusCompleted || got1.Text != fullReply || got1.Output == nil {
		t.Fatalf("GetRun(R1) returned stale/incomplete record: status=%s textLen=%d output=%v", got1.Status, len(got1.Text), got1.Output)
	}
	_, listed, err := st.ListRuns(ctx, ag.ID, 10)
	if err != nil || len(listed) != 2 {
		t.Fatalf("ListRuns: len=%d err=%v", len(listed), err)
	}
	var listedR1 *model.RunRecord
	for i := range listed {
		if listed[i].ID == r1ID {
			listedR1 = &listed[i]
			break
		}
	}
	if listedR1 == nil || listedR1.Status != model.RunStatusCompleted || listedR1.Text != fullReply || listedR1.Output == nil {
		t.Fatalf("ListRuns(R1) should stay full and completed within 100-run window: %+v", listedR1)
	}

	// 3. Push R1 beyond the 100-run ListRuns window so R1 is slimmed in head.json while archive STILL says running.
	for i := 0; i < 105; i++ {
		rid := fmt.Sprintf("run_filler_%03d", i)
		ts := now + 100 + int64(i*10)
		if _, err := st.CreateRun(ctx, model.RunRecord{
			ID: rid, AgentID: ag.ID, TenantID: ag.TenantID, Actor: "api",
			Status: model.RunStatusQueued, WhileRunning: "queue", Prompt: "filler",
			AdmissionState: "admitted", Usage: model.EmptyUsage(), StartedAt: ts,
		}); err != nil {
			t.Fatalf("filler CreateRun %d: %v", i, err)
		}
		if _, _, err := st.BeginRunFenced(ctx, lease, rid, "filler", "azure/gpt-6-luna", ts+1); err != nil {
			t.Fatalf("filler BeginRunFenced %d: %v", i, err)
		}
		if _, err := st.CommitRunTerminalFenced(ctx, lease, store.CommitRunTerminalParams{
			RunID: rid, Status: model.RunStatusCompleted, Text: "ok",
			Usage: model.EmptyUsage(), EventType: "run_completed", EventData: map[string]any{"runId": rid},
			Now: ts + 2,
		}); err != nil {
			t.Fatalf("filler CommitRunTerminalFenced %d: %v", i, err)
		}
	}
	_ = st.ReleaseAgentLease(ctx, lease)

	// Confirm raw head.json holds R1 as slimmed:true, while archive STILL holds Status=running.
	rawHead, _, err := mem.Get(ctx, "agents/"+ag.ID+"/head.json")
	if err != nil {
		t.Fatal(err)
	}
	var headCheck struct {
		RunSummaries []struct {
			ID      string `json:"id"`
			Slimmed bool   `json:"slimmed"`
		} `json:"runSummaries"`
	}
	if err := json.Unmarshal(rawHead, &headCheck); err != nil {
		t.Fatal(err)
	}
	r1Slimmed := false
	for _, rs := range headCheck.RunSummaries {
		if rs.ID == r1ID && rs.Slimmed {
			r1Slimmed = true
		}
	}
	if !r1Slimmed {
		t.Fatalf("expected R1 to be slimmed beyond first 100 summaries")
	}

	gotSlim, err := st.GetRun(ctx, ag.ID, r1ID)
	if err != nil {
		t.Fatalf("GetRun(R1) with slimmed head and stale running archive: %v", err)
	}
	if gotSlim.Status != model.RunStatusCompleted {
		t.Fatalf("GetRun(R1) returned stale archive status %q, want completed", gotSlim.Status)
	}

	// 4. Delete R1's archive object entirely while writes still fail -> GetRun still returns completed from slimmed head.
	if err := mem.Delete(ctx, r1ArchiveKey); err != nil {
		t.Fatal(err)
	}
	gotMissing, err := st.GetRun(ctx, ag.ID, r1ID)
	if err != nil {
		t.Fatalf("GetRun(R1) with missing archive: %v", err)
	}
	if gotMissing.Status != model.RunStatusCompleted {
		t.Fatalf("GetRun(R1) with missing archive returned %q, want completed", gotMissing.Status)
	}

	// 5. Re-enable archive writes: GetRun repairs missing archive, and later full archive update at same RunRev upgrades it.
	fault.fail.Store(false)
	if _, err := st.GetRun(ctx, ag.ID, r1ID); err != nil {
		t.Fatalf("GetRun(R1) repair: %v", err)
	}
	repairedRaw, _, err := mem.Get(ctx, r1ArchiveKey)
	if err != nil {
		t.Fatalf("expected GetRun to best-effort repair missing archive: %v", err)
	}
	var repairedDoc map[string]any
	if err := json.Unmarshal(repairedRaw, &repairedDoc); err != nil {
		t.Fatal(err)
	}
	if repairedDoc["status"] != string(model.RunStatusCompleted) {
		t.Fatalf("expected repaired archive status=completed, got %v", repairedDoc["status"])
	}
	// Simulate late unslimmed archive write at same runRev -> GetRun reads full unslimmed archive.
	repairedDoc["slimmed"] = false
	repairedDoc["text"] = fullReply
	var outParsed any
	_ = json.Unmarshal(fullOutJSON, &outParsed)
	repairedDoc["output"] = outParsed
	upgradedBytes, _ := json.Marshal(repairedDoc)
	if _, err := mem.Put(ctx, r1ArchiveKey, upgradedBytes, "application/json"); err != nil {
		t.Fatal(err)
	}
	gotFull, err := st.GetRun(ctx, ag.ID, r1ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotFull.Status != model.RunStatusCompleted || gotFull.Text != fullReply || gotFull.Output == nil {
		t.Fatalf("expected upgraded full archive after late put, got status=%s textLen=%d output=%v", gotFull.Status, len(gotFull.Text), gotFull.Output)
	}
}
