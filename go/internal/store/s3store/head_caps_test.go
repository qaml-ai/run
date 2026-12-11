package s3store_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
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
