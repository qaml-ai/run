package engine_test

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

type billingFaultStore struct {
	store.Store
	mu              sync.Mutex
	pendingErr      error
	pendingFailLeft int
	pendingCalls    atomic.Int64
	compactErr      error
	settleErr       error
	settleFailLeft  int
	settleCalls     atomic.Int64
}

func (b *billingFaultStore) RecordPendingCost(ctx context.Context, rec model.PendingCostRecord, baseDelayMs int64) (bool, error) {
	b.pendingCalls.Add(1)
	b.mu.Lock()
	if b.pendingFailLeft > 0 {
		b.pendingFailLeft--
		err := b.pendingErr
		b.mu.Unlock()
		return false, err
	}
	b.mu.Unlock()
	return b.Store.RecordPendingCost(ctx, rec, baseDelayMs)
}

func (b *billingFaultStore) CommitCompactionFenced(ctx context.Context, lease model.AgentLease, entry model.AgentEntry, settlement *model.SettlementOutboxItem) (model.AgentEntry, error) {
	b.mu.Lock()
	err := b.compactErr
	b.mu.Unlock()
	if err != nil {
		return model.AgentEntry{}, err
	}
	return b.Store.CommitCompactionFenced(ctx, lease, entry, settlement)
}

func (b *billingFaultStore) SettleUsage(ctx context.Context, item model.SettlementOutboxItem, now int64) (bool, error) {
	b.settleCalls.Add(1)
	b.mu.Lock()
	if b.settleFailLeft > 0 {
		b.settleFailLeft--
		err := b.settleErr
		b.mu.Unlock()
		return false, err
	}
	b.mu.Unlock()
	return b.Store.SettleUsage(ctx, item, now)
}

type billingTestLLM struct {
	resp llm.Response
}

func (l *billingTestLLM) Stream(_ context.Context, _ llm.Request, _ func(llm.StreamEvent)) (llm.Response, error) {
	return l.resp, nil
}

func seedBillingGapAgent(t *testing.T, st store.Store, tenantID, agentID, modelID string, credits float64) *model.AgentConfig {
	t.Helper()
	ctx := context.Background()
	now := time.Now().UnixMilli()
	_, err := st.CreateTenant(ctx, store.CreateTenantParams{
		TenantID:         tenantID,
		Name:             "Billing Tenant",
		Tier:             "pro",
		BillingMode:      "credits",
		InitialCredits:   credits,
		ConcurrencyLimit: 4,
		RateLimitRPM:     600,
		KeyID:            "key_" + tenantID,
		KeyName:          "default",
		KeyPrefix:        "cr_bill",
		KeyHash:          crypto.SHA256Hex("cr_bill_" + tenantID),
		Now:              now,
	})
	if err != nil {
		t.Fatalf("CreateTenant: %v", err)
	}
	_, tokHash := crypto.MintAgentToken(tenantID, agentID)
	ag, _, err := st.UpsertAgent(ctx, store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID:        agentID,
			TenantID:  tenantID,
			Key:       agentID + "-key",
			Engine:    "go-loop",
			Model:     modelID,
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
	return ag
}

func TestRecordPendingCostTransientErrorRetriesAndPersistentErrorFailsRun(t *testing.T) {
	ctx := context.Background()
	raw := s3store.New(store.NewMemObjectStore())
	fault := &billingFaultStore{
		Store:           raw,
		pendingErr:      errors.New("injected s3 write error"),
		pendingFailLeft: 2, // fails attempts 1 & 2, succeeds on attempt 3
	}
	seedBillingGapAgent(t, raw, "tnt_bp", "ag_bp", "openrouter/openai/gpt-6-luna", 5.0)
	now := time.Now().UnixMilli()
	run1, err := raw.CreateRun(ctx, model.RunRecord{
		ID:        "run_bp_retry",
		AgentID:   "ag_bp",
		TenantID:  "tnt_bp",
		Status:    model.RunStatusQueued,
		Prompt:    "turn with transient pending cost failure",
		MaxSteps:  4,
		Usage:     model.EmptyUsage(),
		StartedAt: now,
	})
	if err != nil {
		t.Fatalf("CreateRun 1: %v", err)
	}

	eng := &engine.Engine{
		Store: fault,
		LLM: &billingTestLLM{
			resp: llm.Response{
				Provider:   "openrouter",
				Text:       "completed-after-retry",
				StopReason: "stop",
				Usage:      llm.Usage{InputTokens: 20, OutputTokens: 10, GenerationID: "gen_bp_ok"}, // BilledCostUSD nil -> rc.Pending = true
			},
		},
		Tools:  engine.NewRegistry(true),
		Broker: events.NewBroker(),
		Cfg: config.Config{
			DefaultModel:           "openrouter/openai/gpt-6-luna",
			AllowMockModels:        true,
			LeaseTTL:               5 * time.Second,
			LeaseRenewInterval:     time.Second,
			PendingCostBaseDelayMs: 500,
		},
	}

	// 1. Transient RecordPendingCost failure (2 failures) retries and succeeds cleanly.
	if err := eng.ExecuteRun(ctx, "ag_bp", run1.ID, "wrk-bp"); err != nil {
		t.Fatalf("ExecuteRun transient pending error failed: %v", err)
	}
	got1, err := raw.GetRun(ctx, "ag_bp", run1.ID)
	if err != nil || got1.Status != model.RunStatusCompleted || got1.Text != "completed-after-retry" {
		t.Fatalf("expected completed run after retry, got (%+v, %v)", got1, err)
	}
	if fault.pendingCalls.Load() != 3 {
		t.Fatalf("expected 3 RecordPendingCost calls (2 failures + 1 success), got %d", fault.pendingCalls.Load())
	}
	if pc, err := raw.GetPendingCost(ctx, "tnt_bp", fmt.Sprintf("run:%s:turn:1", run1.ID)); err != nil || pc == nil {
		t.Fatalf("expected durable pending cost record after retry, got (%+v, %v)", pc, err)
	}

	// 2. Persistent RecordPendingCost failure (>= 3 attempts) MUST fail the run loudly with settlement_failed
	//    and MUST NOT commit the unbilled assistant turn as completed.
	fault.mu.Lock()
	fault.pendingFailLeft = 10
	fault.mu.Unlock()
	run2, err := raw.CreateRun(ctx, model.RunRecord{
		ID:        "run_bp_fail",
		AgentID:   "ag_bp",
		TenantID:  "tnt_bp",
		Status:    model.RunStatusQueued,
		Prompt:    "turn with persistent pending cost failure",
		MaxSteps:  4,
		Usage:     model.EmptyUsage(),
		StartedAt: now + 100,
	})
	if err != nil {
		t.Fatalf("CreateRun 2: %v", err)
	}
	if err := eng.ExecuteRun(ctx, "ag_bp", run2.ID, "wrk-bp"); err != nil {
		t.Fatalf("ExecuteRun persistent pending failure returned err=%v (expected terminal run_failed)", err)
	}
	got2, err := raw.GetRun(ctx, "ag_bp", run2.ID)
	if err != nil || got2.Status != model.RunStatusFailed || got2.Error == nil || got2.Error.Code != "settlement_failed" {
		t.Fatalf("expected run_failed with code=settlement_failed, got (%+v, %v)", got2, err)
	}
	entries, _ := raw.ListAgentEntries(ctx, "ag_bp")
	for _, e := range entries {
		if e.RunID != nil && *e.RunID == run2.ID && e.Kind == model.EntryAssistant {
			t.Fatalf("unbilled assistant turn must not be committed on RecordPendingCost failure: %+v", e)
		}
	}
}

func TestCompactionSettlementOutboxDurabilityAndNoDoubleCharge(t *testing.T) {
	ctx := context.Background()
	raw := s3store.New(store.NewMemObjectStore())
	fault := &billingFaultStore{
		Store:      raw,
		compactErr: errors.New("injected head CAS failure"),
		settleErr:  errors.New("injected inline settle failure"),
		pendingErr: errors.New("injected pending cost failure"),
	}
	ag := seedBillingGapAgent(t, raw, "tnt_cs", "ag_cs", "openrouter/openai/gpt-6-luna", 10.0)
	now := time.Now().UnixMilli()

	// Seed history entries to compact.
	lease0, err := raw.AcquireAgentLease(ctx, ag.ID, "seed", 5*time.Second, now)
	if err != nil {
		t.Fatalf("AcquireAgentLease: %v", err)
	}
	_, _ = raw.AppendEntryFenced(ctx, lease0, model.AgentEntry{AgentID: ag.ID, Kind: model.EntryUser, Role: "user", Content: model.StoredMessageContent{Text: "hello"}, CreatedAt: now})
	_, _ = raw.AppendEntryFenced(ctx, lease0, model.AgentEntry{AgentID: ag.ID, Kind: model.EntryAssistant, Role: "assistant", Content: model.StoredMessageContent{Text: "world"}, CreatedAt: now + 1})
	_ = raw.ReleaseAgentLease(ctx, lease0)

	cost := 0.025
	eng := &engine.Engine{
		Store: fault,
		LLM: &billingTestLLM{
			resp: llm.Response{
				Provider:   "openrouter",
				Text:       "compacted summary",
				StopReason: "stop",
				Usage:      llm.Usage{InputTokens: 30, OutputTokens: 15, BilledCostUSD: &cost, CostSource: "openrouter"},
			},
		},
		Tools:  engine.NewRegistry(true),
		Broker: events.NewBroker(),
		Cfg: config.Config{
			DefaultModel:           "openrouter/openai/gpt-6-luna",
			AllowMockModels:        true,
			LeaseTTL:               5 * time.Second,
			LeaseRenewInterval:     time.Second,
			PendingCostBaseDelayMs: 500,
		},
	}

	// 1. Outbox/head commit failure -> fails cleanly, ZERO ledger charge, ZERO compaction entry.
	if _, err := eng.CompactHistory(ctx, ag, "wrk-cs", "", now+10); err == nil {
		t.Fatal("expected CompactHistory error when CommitCompactionFenced fails")
	}
	ten, _ := raw.GetTenant(ctx, "tnt_cs")
	if ten.BalanceUSD != 10.0 {
		t.Fatalf("expected untouched balance 10.0 on compaction commit error, got %v", ten.BalanceUSD)
	}
	if fault.settleCalls.Load() != 0 {
		t.Fatalf("SettleUsage must not be called if CommitCompactionFenced fails, got %d", fault.settleCalls.Load())
	}

	// 2. CommitCompactionFenced succeeds while inline SettleUsage fails -> outbox item is durable
	//    and subsequent DrainSettlementsOnce charges once; replay NEVER double-charges.
	fault.mu.Lock()
	fault.compactErr = nil
	fault.settleFailLeft = 1
	fault.mu.Unlock()

	res, err := eng.CompactHistory(ctx, ag, "wrk-cs", "", now+20)
	if err != nil {
		t.Fatalf("CompactHistory with inline SettleUsage failure should still succeed durably: %v", err)
	}
	tenAfterInlineErr, _ := raw.GetTenant(ctx, "tnt_cs")
	if tenAfterInlineErr.BalanceUSD != 10.0 {
		t.Fatalf("expected inline SettleUsage failure to leave balance 10.0 pending outbox drain, got %v", tenAfterInlineErr.BalanceUSD)
	}

	runner := engine.NewRunner(eng, "wrk-drain", 20*time.Millisecond)
	if drained := runner.DrainSettlementsOnce(ctx); drained != 1 {
		t.Fatalf("expected 1 outbox settlement drained after inline failure, got %d", drained)
	}
	tenAfterDrain, _ := raw.GetTenant(ctx, "tnt_cs")
	if model.RoundUSD(10.0-tenAfterDrain.BalanceUSD) != 0.025 {
		t.Fatalf("expected exact debit 0.025 after outbox drain, got balance=%v", tenAfterDrain.BalanceUSD)
	}

	// Re-drain and directly replay SettleUsage with same RefID -> idempotent, zero double charge.
	if drained2 := runner.DrainSettlementsOnce(ctx); drained2 != 0 {
		t.Fatalf("expected 0 remaining outbox settlements, got %d", drained2)
	}
	applied, err := raw.SettleUsage(ctx, model.SettlementOutboxItem{
		RefID:    fmt.Sprintf("compact:%s:%d", ag.ID, res.UpToSeq),
		TenantID: "tnt_cs",
		AgentID:  ag.ID,
		Kind:     "compaction",
		Model:    "openrouter/openai/gpt-6-luna",
		CostUSD:  cost,
	}, now+30)
	if err != nil || applied {
		t.Fatalf("expected idempotent replay SettleUsage applied=false, got (%v, %v)", applied, err)
	}
	tenFinal, _ := raw.GetTenant(ctx, "tnt_cs")
	if model.RoundUSD(10.0-tenFinal.BalanceUSD) != 0.025 {
		t.Fatalf("double charge detected after compaction settlement replay! balance=%v", tenFinal.BalanceUSD)
	}

	// 3. Pending-cost compaction fails loudly without committing compaction if RecordPendingCost fails.
	entriesBefore, _ := raw.ListAgentEntries(ctx, ag.ID)
	eng.LLM = &billingTestLLM{
		resp: llm.Response{
			Provider:   "openrouter",
			Text:       "compacted summary 2",
			StopReason: "stop",
			Usage:      llm.Usage{InputTokens: 20, OutputTokens: 10, GenerationID: "gen_comp_fail"}, // rc.Pending = true
		},
	}
	fault.mu.Lock()
	fault.pendingFailLeft = 10
	fault.mu.Unlock()
	_, cErr := eng.CompactHistory(ctx, ag, "wrk-cs", "", now+40)
	ae, ok := cErr.(*apierr.Error)
	if !ok || ae.Code != "settlement_failed" {
		t.Fatalf("expected apierr code=settlement_failed on pending-cost compaction failure, got %T (%v)", cErr, cErr)
	}
	entriesAfter, _ := raw.ListAgentEntries(ctx, ag.ID)
	if len(entriesAfter) != len(entriesBefore) {
		t.Fatalf("expected no compaction entry committed when pending cost recording fails (%d -> %d)", len(entriesBefore), len(entriesAfter))
	}
}
