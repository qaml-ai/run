package engine_test

import (
	"context"
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

type listCountingObjectStore struct {
	store.ObjectStore
	totalLists atomic.Int64
	timerLists atomic.Int64
}

func (l *listCountingObjectStore) List(ctx context.Context, prefix, startAfter string, limit int) ([]store.ObjectMeta, error) {
	l.totalLists.Add(1)
	if strings.HasPrefix(prefix, "timers/") {
		l.timerLists.Add(1)
	}
	return l.ObjectStore.List(ctx, prefix, startAfter, limit)
}

type backoffStaticLLM struct {
	text string
}

func (b *backoffStaticLLM) Stream(_ context.Context, _ llm.Request, _ func(llm.StreamEvent)) (llm.Response, error) {
	return llm.Response{
		Text:       b.text,
		StopReason: "end_turn",
	}, nil
}

func seedBackoffTestAgent(t *testing.T, st store.Store, tenantID, agentID string) {
	t.Helper()
	ctx := context.Background()
	now := time.Now().UnixMilli()
	_, _ = st.CreateTenant(ctx, store.CreateTenantParams{
		TenantID:         tenantID,
		Name:             "Backoff Tenant",
		Tier:             "free",
		BillingMode:      "credits",
		InitialCredits:   5.0,
		ConcurrencyLimit: 4,
		RateLimitRPM:     600,
		KeyID:            "key_" + tenantID,
		KeyName:          "default",
		KeyPrefix:        "cr_test",
		KeyHash:          crypto.SHA256Hex("cr_test_" + tenantID),
		Now:              now,
	})
	_, tokHash := crypto.MintAgentToken(tenantID, agentID)
	_, _, err := st.UpsertAgent(ctx, store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID:        agentID,
			TenantID:  tenantID,
			Key:       agentID + "-key",
			Engine:    "go-loop",
			Model:     "mock/default",
			Queue:     model.QueueModeConfig{Mode: "each"},
			Branch:    "main",
			TokenHash: tokHash,
			CreatedAt: now,
			UpdatedAt: now,
		},
	})
	if err != nil {
		t.Fatalf("UpsertAgent: %v", err)
	}
}

func TestWorkerIdleBackoffReducesListRateAndWakesPromptly(t *testing.T) {
	blobs := &listCountingObjectStore{ObjectStore: store.NewMemObjectStore()}
	st := s3store.New(blobs)
	seedBackoffTestAgent(t, st, "tnt_backoff", "ag_backoff")

	cfg := config.Config{
		DefaultModel:          "mock/default",
		AllowMockModels:       true,
		LeaseTTL:              5 * time.Second,
		LeaseRenewInterval:    time.Second,
		WorkerPollInterval:    20 * time.Millisecond,
		WorkerPollMaxInterval: 500 * time.Millisecond,
	}
	eng := &engine.Engine{
		Store:  st,
		LLM:    &backoffStaticLLM{text: "woke-fast"},
		Tools:  engine.NewRegistry(true),
		Broker: events.NewBroker(),
		Cfg:    cfg,
	}
	runner := engine.NewRunner(eng, "wrk-backoff", cfg.WorkerPollInterval)

	ctx, cancel := context.WithCancel(context.Background())
	runner.Start(ctx)
	t.Cleanup(func() {
		cancel()
		runner.WaitShutdown()
	})

	// Phase 1 (0..350ms): backoff ramps 20 -> 40 -> 80 -> 160 -> 320 -> 500ms.
	time.Sleep(350 * time.Millisecond)
	firstWindowLists := blobs.totalLists.Swap(0)

	// Phase 2 (650ms idle at plateau ~500ms max backoff): List rate must drop sharply
	// below fixed 20ms polling (~32*32 = ~1024 lists in 650ms).
	time.Sleep(650 * time.Millisecond)
	secondWindowLists := blobs.totalLists.Load()

	if secondWindowLists >= 220 {
		t.Fatalf("expected adaptive idle backoff to drop LIST rate sharply in second window, got %d (first 350ms had %d)", secondWindowLists, firstWindowLists)
	}
	if secondWindowLists > firstWindowLists {
		t.Fatalf("expected lower LIST count in steady idle window (650ms=%d) than initial ramp window (350ms=%d)", secondWindowLists, firstWindowLists)
	}

	// Enqueue a run while backed off at 500ms and call Wake() -> must execute far faster than 500ms.
	now := time.Now().UnixMilli()
	runID := crypto.RandomID("run", 6)
	if _, err := st.CreateRun(ctx, model.RunRecord{
		ID:        runID,
		AgentID:   "ag_backoff",
		TenantID:  "tnt_backoff",
		Status:    model.RunStatusQueued,
		Prompt:    "hello after idle",
		MaxSteps:  4,
		Usage:     model.EmptyUsage(),
		StartedAt: now,
	}); err != nil {
		t.Fatalf("CreateRun: %v", err)
	}
	t0 := time.Now()
	runner.Wake()

	deadline := time.Now().Add(250 * time.Millisecond)
	for time.Now().Before(deadline) {
		r, err := st.GetRun(ctx, "ag_backoff", runID)
		if err == nil && r.Status == model.RunStatusCompleted {
			elapsed := time.Since(t0)
			if r.Text != "woke-fast" {
				t.Fatalf("unexpected run text: %q", r.Text)
			}
			t.Logf("idle LISTs (350ms=%d, 650ms=%d), wake latency=%v", firstWindowLists, secondWindowLists, elapsed)
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("expected run to complete within 250ms after Wake(), still not completed")
}

func TestWorkerTimerLoopSleepsUntilNextKnownDue(t *testing.T) {
	blobs := &listCountingObjectStore{ObjectStore: store.NewMemObjectStore()}
	st := s3store.New(blobs)

	cfg := config.Config{
		DefaultModel:          "mock/default",
		AllowMockModels:       true,
		LeaseTTL:              5 * time.Second,
		WorkerPollInterval:    20 * time.Millisecond,
		WorkerPollMaxInterval: 2 * time.Second,
	}
	eng := &engine.Engine{
		Store:  st,
		LLM:    &backoffStaticLLM{text: "ok"},
		Tools:  engine.NewRegistry(true),
		Broker: events.NewBroker(),
		Cfg:    cfg,
	}
	runner := engine.NewRunner(eng, "wrk-timer", cfg.WorkerPollInterval)
	wokeCh := make(chan string, 2)
	runner.OnWakeWorkflow = func(_ context.Context, _ string, workflowID string) {
		wokeCh <- workflowID
	}

	ctx, cancel := context.WithCancel(context.Background())
	runner.Start(ctx)
	t.Cleanup(func() {
		cancel()
		runner.WaitShutdown()
	})

	// Let backoff ramp up well beyond the 250ms timer delay we are about to schedule.
	time.Sleep(450 * time.Millisecond)
	blobs.timerLists.Store(0)

	now := time.Now().UnixMilli()
	runAt := now + 260
	payload, _ := json.Marshal(map[string]any{"agentId": "ag_wf", "workflowId": "wf_timer_test"})
	if err := st.EnqueueJob(ctx, model.DurableJob{
		ID:          crypto.RandomID("job", 6),
		Kind:        "workflow_wake",
		JobKey:      "wf_timer_test",
		PayloadJSON: payload,
		State:       "pending",
		RunAt:       runAt,
		MaxAttempts: 3,
		CreatedAt:   now,
		UpdatedAt:   now,
	}); err != nil {
		t.Fatalf("EnqueueJob: %v", err)
	}
	schedAt := time.Now()
	runner.NotifyTimerAt(runAt)

	select {
	case wfID := <-wokeCh:
		elapsed := time.Since(schedAt)
		timerLists := blobs.timerLists.Load()
		if wfID != "wf_timer_test" {
			t.Fatalf("unexpected workflow wake ID %q", wfID)
		}
		if elapsed < 200*time.Millisecond || elapsed > 700*time.Millisecond {
			t.Fatalf("expected timer to fire around 260ms (well below 2s PollMaxInterval), elapsed=%v", elapsed)
		}
		// Should have done ~1 notify wake scan + 1 due scan = ~32 timer lists, not busy-polling at 20ms (~208 lists).
		if timerLists > 96 {
			t.Fatalf("expected low timer LIST count while sleeping until next known due time, got %d", timerLists)
		}
		t.Logf("timer fired in %v with %d timer shard LISTs", elapsed, timerLists)
	case <-time.After(1500 * time.Millisecond):
		t.Fatalf("timer job did not fire promptly before PollMaxInterval (2s); timerLists=%d", blobs.timerLists.Load())
	}
}
