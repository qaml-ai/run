// Package storetest provides shared Store contract tests run against S3-compatible ObjectStore CAS backends.
package storetest

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

// Run executes the full Store contract suite against s.
func Run(t *testing.T, s store.Store) {
	t.Helper()
	ctx := context.Background()

	t.Run("Ping", func(t *testing.T) {
		if err := s.Ping(ctx); err != nil {
			t.Fatalf("Ping: %v", err)
		}
	})

	t.Run("TenantsKeysProvidersDefinitionsEnvs", func(t *testing.T) {
		testTenantsAndResources(t, ctx, s)
	})

	t.Run("AgentsUpsertCASForkDeletion", func(t *testing.T) {
		testAgentsLifecycle(t, ctx, s)
	})

	t.Run("LeaseFencingAndDurableRunSteps", func(t *testing.T) {
		testLeaseAndFencedRuns(t, ctx, s)
	})

	t.Run("BillingIdempotencyAndJobs", func(t *testing.T) {
		testBillingAndJobs(t, ctx, s)
	})
}

func seedTenant(t *testing.T, ctx context.Context, s store.Store, suffix string, credits float64) (*model.Tenant, string) {
	t.Helper()
	tid := "ten_" + suffix
	minted := crypto.MintTenantAPIKey(tid)
	now := time.Now().UnixMilli()
	ten, err := s.CreateTenant(ctx, store.CreateTenantParams{
		TenantID:         tid,
		Name:             "Test Tenant " + suffix,
		Tier:             "free",
		BillingMode:      "prepaid",
		InitialCredits:   credits,
		MonthlyCapUSD:    50,
		ConcurrencyLimit: 4,
		RateLimitRPM:     60,
		KeyID:            minted.ID,
		KeyName:          "default",
		KeyPrefix:        minted.Prefix,
		KeyHash:          minted.KeyHash,
		Now:              now,
	})
	if err != nil {
		t.Fatalf("CreateTenant(%s): %v", tid, err)
	}
	return ten, minted.Token
}

func testTenantsAndResources(t *testing.T, ctx context.Context, s store.Store) {
	ten, tok := seedTenant(t, ctx, s, "res1", 12.5)
	if ten.BalanceUSD != 12.5 {
		t.Fatalf("BalanceUSD = %v, want 12.5", ten.BalanceUSD)
	}

	verified, err := s.VerifyAPIKey(ctx, ten.ID, crypto.SHA256Hex(tok))
	if err != nil {
		t.Fatalf("VerifyAPIKey: %v", err)
	}
	if verified.TenantID != ten.ID {
		t.Fatalf("verified TenantID = %q, want %q", verified.TenantID, ten.ID)
	}

	// Settings patch
	defModel := "openai/gpt-4o"
	updated, err := s.UpdateTenantSettings(ctx, ten.ID, store.TenantSettingsPatch{
		HasDefaultModel: true,
		DefaultModel:    &defModel,
	})
	if err != nil {
		t.Fatalf("UpdateTenantSettings: %v", err)
	}
	if updated.DefaultModel == nil || *updated.DefaultModel != defModel {
		t.Fatalf("DefaultModel = %v, want %s", updated.DefaultModel, defModel)
	}

	// Provider keys
	now := time.Now().UnixMilli()
	if err := s.UpsertProviderKey(ctx, store.UpsertProviderKeyParams{
		TenantID:     ten.ID,
		Scope:        "default",
		Provider:     "openai",
		SealedAPIKey: "v2.sealed",
		BaseURL:      "https://api.openai.com/v1",
		UpdatedAt:    now,
	}); err != nil {
		t.Fatalf("UpsertProviderKey: %v", err)
	}
	pk, err := s.GetProviderKey(ctx, ten.ID, "default", "openai")
	if err != nil || pk.SealedAPIKey != "v2.sealed" {
		t.Fatalf("GetProviderKey = %+v, err=%v", pk, err)
	}

	// Definitions create-only conflict
	_, created, err := s.UpsertDefinition(ctx, model.DefinitionConfig{
		Slug:         "researcher",
		TenantID:     ten.ID,
		Model:        "azure/gpt-6-luna",
		Instructions: "search thoroughly",
		CreatedAt:    now,
		UpdatedAt:    now,
	}, true)
	if err != nil || !created {
		t.Fatalf("UpsertDefinition initial: created=%v err=%v", created, err)
	}
	if _, _, err := s.UpsertDefinition(ctx, model.DefinitionConfig{
		Slug:     "researcher",
		TenantID: ten.ID,
	}, true); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("UpsertDefinition duplicate createOnly err = %v, want ErrConflict", err)
	}

	// Environments CRUD
	envRec, err := s.CreateEnvironment(ctx, model.EnvironmentRecord{
		ID:        "env_1",
		TenantID:  ten.ID,
		Name:      "py312",
		Config:    map[string]any{"packages": map[string]any{"pip": []string{"numpy"}}},
		State:     "ready",
		CreatedAt: now,
		UpdatedAt: now,
	})
	if err != nil || envRec.Name != "py312" {
		t.Fatalf("CreateEnvironment: %+v err=%v", envRec, err)
	}
	envs, err := s.ListEnvironments(ctx, ten.ID)
	if err != nil || len(envs) != 1 {
		t.Fatalf("ListEnvironments: len=%d err=%v", len(envs), err)
	}
}

func testAgentsLifecycle(t *testing.T, ctx context.Context, s store.Store) {
	ten, _ := seedTenant(t, ctx, s, "ag1", 20)
	now := time.Now().UnixMilli()
	rawTok, tokHash := crypto.MintAgentToken(ten.ID, "ag_a1")
	cfg := model.AgentConfig{
		ID:            "ag_a1",
		TenantID:      ten.ID,
		Key:           "planner",
		Engine:        "pi",
		Model:         "azure/gpt-6-luna",
		Instructions:  "be concise",
		SpendLimitUSD: 5.0,
		TokenHash:     tokHash,
		SealedToken:   "sealed:" + rawTok,
		CreatedAt:     now,
		UpdatedAt:     now,
	}
	ag, created, err := s.UpsertAgent(ctx, store.UpsertAgentParams{Config: cfg, CreateOnly: true})
	if err != nil || !created || ag.Key != "planner" {
		t.Fatalf("UpsertAgent: %+v created=%v err=%v", ag, created, err)
	}
	if _, _, err := s.UpsertAgent(ctx, store.UpsertAgentParams{Config: cfg, CreateOnly: true}); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("UpsertAgent createOnly duplicate err = %v, want ErrConflict", err)
	}

	// Agent token auth lookup
	agAuth, err := s.VerifyAgentToken(ctx, ten.ID, "ag_a1", tokHash)
	if err != nil || agAuth.AgentID != "ag_a1" {
		t.Fatalf("VerifyAgentToken: %+v err=%v", agAuth, err)
	}

	// CAS model and spend-limit updates
	if _, ok, err := s.UpdateAgentModelIfIdle(ctx, ag.ID, "openai/gpt-4o", "wrong-expected", nil, false, false); err == nil || ok {
		t.Fatalf("UpdateAgentModelIfIdle mismatch ok=%v err=%v", ok, err)
	} else {
		var ae *apierr.Error
		if !errors.As(err, &ae) || ae.Code != "model_changed" || ae.Status != 409 {
			t.Fatalf("UpdateAgentModelIfIdle mismatch err = %v, want 409 model_changed", err)
		}
	}
	updated, ok, err := s.UpdateAgentModelIfIdle(ctx, ag.ID, "openai/gpt-4o", "azure/gpt-6-luna", nil, false, false)
	if err != nil || !ok || updated.Model != "openai/gpt-4o" {
		t.Fatalf("UpdateAgentModelIfIdle valid ok=%v updated=%+v err=%v", ok, updated, err)
	}
	updated, ok, err = s.UpdateAgentSpendLimitIfIdle(ctx, ag.ID, 12.0, 5.0)
	if err != nil || !ok || updated.SpendLimitUSD != 12.0 {
		t.Fatalf("UpdateAgentSpendLimitIfIdle valid ok=%v updated=%+v err=%v", ok, updated, err)
	}

	// Import history with a dangling tool call to test ForkAgent dangling-tool-call boundary extension.
	msgs := []model.StoredMessage{
		{Seq: 1, Role: "user", Content: model.StoredMessageContent{Text: "hi"}, TokensEst: 1, CreatedAt: now},
		{Seq: 2, Role: "assistant", Content: model.StoredMessageContent{
			ToolCalls: []model.ToolCallInvocation{{ID: "tc_1", Name: "lookup", ArgumentsJSON: "{}"}},
		}, TokensEst: 5, CreatedAt: now + 1},
		{Seq: 3, Role: "tool", Content: model.StoredMessageContent{
			ToolCallID: "tc_1", ToolName: "lookup", Text: "42",
		}, TokensEst: 2, CreatedAt: now + 2},
	}
	imp, already, cnt, err := s.ImportHistory(ctx, ag.ID, msgs, false, nil)
	if err != nil || imp != 3 || already || cnt != 3 {
		t.Fatalf("ImportHistory: imp=%d already=%v cnt=%d err=%v", imp, already, cnt, err)
	}

	atSeq := int64(2) // points to assistant w/ tc_1 without its seq=3 tool result
	_, forkHash := crypto.MintAgentToken(ten.ID, "ag_a1_fork")
	forked, err := s.ForkAgent(ctx, store.ForkAgentParams{
		SourceTenantID: ten.ID,
		SourceAgentID:  ag.ID,
		NewAgentID:     "ag_a1_fork",
		NewKey:         "planner-fork",
		TokenHash:      forkHash,
		SealedToken:    "sealed",
		AtSeq:          &atSeq,
		Now:            now + 10,
	})
	if err != nil {
		t.Fatalf("ForkAgent: %v", err)
	}
	hist, err := s.GetHistory(ctx, forked.ID, store.HistoryQuery{Limit: 10})
	if err != nil {
		t.Fatalf("GetHistory fork: %v", err)
	}
	if len(hist.Messages) != 3 {
		t.Fatalf("forked history len = %d, want 3 (should include matched tool result seq 3)", len(hist.Messages))
	}

	// Deletion fencing
	delRec, err := s.BeginAgentDeletion(ctx, store.BeginAgentDeletionParams{
		TenantID: ten.ID, AgentID: forked.ID, AgentKey: forked.Key, DeletionID: "del_1", Now: now + 20,
	})
	if err != nil || delRec.Status != "deleting" {
		t.Fatalf("BeginAgentDeletion: %+v err=%v", delRec, err)
	}
	if err := s.CompleteAgentDeletion(ctx, ten.ID, forked.ID, now+30); err != nil {
		t.Fatalf("CompleteAgentDeletion: %v", err)
	}
	delAfter, err := s.GetAgentDeletion(ctx, ten.ID, forked.ID)
	if err != nil || delAfter.Status != "deleted" {
		t.Fatalf("GetAgentDeletion after complete: %+v err=%v", delAfter, err)
	}
}

func testLeaseAndFencedRuns(t *testing.T, ctx context.Context, s store.Store) {
	ten, _ := seedTenant(t, ctx, s, "run1", 50)
	now := time.Now().UnixMilli()
	_, tokHash := crypto.MintAgentToken(ten.ID, "ag_run1")
	ag, _, err := s.UpsertAgent(ctx, store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID:            "ag_run1",
			TenantID:      ten.ID,
			Key:           "worker-ag",
			Engine:        "pi",
			Model:         "azure/gpt-6-luna",
			SpendLimitUSD: 10,
			TokenHash:     tokHash,
			CreatedAt:     now,
			UpdatedAt:     now,
		},
		CreateOnly: true,
	})
	if err != nil {
		t.Fatalf("UpsertAgent: %v", err)
	}

	idemp := "idem_1"
	runRec, err := s.CreateRun(ctx, model.RunRecord{
		ID:             "run_1",
		AgentID:        ag.ID,
		TenantID:       ten.ID,
		Actor:          "api",
		IdempotencyKey: &idemp,
		Status:         model.RunStatusQueued,
		Prompt:         "hello",
		MaxSteps:       8,
		AdmissionState: "admitted",
		StartedAt:      now,
	})
	if err != nil || runRec.ID != "run_1" {
		t.Fatalf("CreateRun: %+v err=%v", runRec, err)
	}
	dupRun, err := s.CreateRun(ctx, model.RunRecord{
		ID:             "run_dup",
		AgentID:        ag.ID,
		TenantID:       ten.ID,
		IdempotencyKey: &idemp,
		Status:         model.RunStatusQueued,
		Prompt:         "hello",
		StartedAt:      now + 1,
	})
	if err != nil || dupRun.ID != "run_1" {
		t.Fatalf("duplicate IdempotencyKey = %+v, err=%v; want existing run_1", dupRun, err)
	}

	// Lease acquisition and contention
	lease1, err := s.AcquireAgentLease(ctx, ag.ID, "worker-1", 5*time.Second, now)
	if err != nil || lease1.Epoch != 1 {
		t.Fatalf("AcquireAgentLease worker-1: %+v err=%v", lease1, err)
	}
	if _, err := s.AcquireAgentLease(ctx, ag.ID, "worker-2", 5*time.Second, now+100); !errors.Is(err, store.ErrLeaseHeld) {
		t.Fatalf("AcquireAgentLease active contention err = %v, want ErrLeaseHeld", err)
	}

	// Simulate lease expiry: worker-2 acquires with epoch 2; lease1 becomes stale!
	lease2, err := s.AcquireAgentLease(ctx, ag.ID, "worker-2", 5*time.Second, now+6000)
	if err != nil || lease2.Epoch != 2 {
		t.Fatalf("AcquireAgentLease after expiry: %+v err=%v", lease2, err)
	}

	// Stale lease1 must fail with ErrLeaseLost on every fenced mutation!
	if _, _, err := s.BeginRunFenced(ctx, lease1, "run_1", "hello", "azure/gpt-6-luna", now+6100); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("stale BeginRunFenced err = %v, want ErrLeaseLost", err)
	}
	if _, err := s.CommitModelTurnFenced(ctx, lease1, store.CommitModelTurnParams{
		RunID: "run_1", AssistantText: "stale", StopReason: "stop", Now: now + 6100,
	}); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("stale CommitModelTurnFenced err = %v, want ErrLeaseLost", err)
	}

	// Active lease2 succeeds
	if err := s.AcquireSlot(ctx, ten.ID, "run_1", ag.ID, 30*time.Second, now+6100); err != nil {
		t.Fatalf("AcquireSlot: %v", err)
	}
	userEntry, ev, err := s.BeginRunFenced(ctx, lease2, "run_1", "hello", "azure/gpt-6-luna", now+6200)
	if err != nil || userEntry == nil || ev == nil {
		t.Fatalf("BeginRunFenced: entry=%v ev=%v err=%v", userEntry, ev, err)
	}

	step := model.RunStep{
		ID: "step_m1", RunID: "run_1", AgentID: ag.ID, StepIndex: 0,
		Kind: "model_call", Status: "running", ReplayPolicy: "safe", Attempts: 1,
		CreatedAt: now + 6201, UpdatedAt: now + 6201,
	}
	if err := s.CreateRunStepFenced(ctx, lease2, step); err != nil {
		t.Fatalf("CreateRunStepFenced: %v", err)
	}
	tc := model.ToolCallInvocation{ID: "call_1", Name: "echo", ArgumentsJSON: `{"x":1}`, Args: map[string]any{"x": 1}}
	toolStep := model.RunStep{
		ID: "step_t1", RunID: "run_1", AgentID: ag.ID, StepIndex: 1,
		Kind: "tool_call", ToolCallID: "call_1", ToolName: "echo",
		ArgsJSON: json.RawMessage(`{"x":1}`), Status: "pending", ReplayPolicy: "unsafe",
		CreatedAt: now + 6202, UpdatedAt: now + 6202,
	}
	if _, err := s.CommitModelTurnFenced(ctx, lease2, store.CommitModelTurnParams{
		RunID:        "run_1",
		StepID:       "step_m1",
		ToolCalls:    []model.ToolCallInvocation{tc},
		StopReason:   "toolUse",
		Usage:        model.RunUsage{InputTokens: 10, OutputTokens: 5, CostUSD: 0.001},
		PendingTools: []model.RunStep{toolStep},
		Now:          now + 6205,
	}); err != nil {
		t.Fatalf("CommitModelTurnFenced: %v", err)
	}

	if _, err := s.CommitToolResultFenced(ctx, lease2, store.CommitToolResultParams{
		RunID: "run_1", StepID: "step_t1", StepStatus: "completed",
		ToolCallID: "call_1", ToolName: "echo", ResultText: "ok",
		ToolSummary: model.ToolCallSummary{ID: "call_1", Name: "echo", OK: true},
		Now:         now + 6210,
	}); err != nil {
		t.Fatalf("CommitToolResultFenced: %v", err)
	}

	// Commit terminal with settlement outbox
	settle := &model.SettlementOutboxItem{
		RefID: "run:run_1", TenantID: ten.ID, AgentID: ag.ID, AgentKey: ag.Key,
		Kind: "run", Model: "azure/gpt-6-luna", InputTokens: 10, OutputTokens: 5,
		CostUSD: 0.001, CostSource: "estimate", Note: "test run", CreatedAt: now + 6220,
	}
	if _, err := s.CommitRunTerminalFenced(ctx, lease2, store.CommitRunTerminalParams{
		RunID:            "run_1",
		Status:           model.RunStatusCompleted,
		Text:             "done!",
		Usage:            model.RunUsage{InputTokens: 10, OutputTokens: 5, CostUSD: 0.001, CostSource: "estimate"},
		Settlement:       settle,
		EventType:        "run_completed",
		EventData:        map[string]any{"runId": "run_1", "text": "done!"},
		ClearCrashStrike: true,
		Now:              now + 6220,
	}); err != nil {
		t.Fatalf("CommitRunTerminalFenced: %v", err)
	}

	finalRun, err := s.GetRun(ctx, ag.ID, "run_1")
	if err != nil || finalRun.Status != model.RunStatusCompleted || finalRun.Text != "done!" {
		t.Fatalf("GetRun after terminal: %+v err=%v", finalRun, err)
	}
	if len(finalRun.ToolCalls) != 1 || finalRun.ToolCalls[0].ID != "call_1" {
		t.Fatalf("ToolCalls = %+v", finalRun.ToolCalls)
	}
	_, runsList, err := s.ListRuns(ctx, ag.ID, 10)
	if err != nil || len(runsList) != 1 {
		t.Fatalf("ListRuns: len=%d err=%v", len(runsList), err)
	}
	if err := s.ReleaseAgentLease(ctx, lease2); err != nil {
		t.Fatalf("ReleaseAgentLease: %v", err)
	}
}

func testBillingAndJobs(t *testing.T, ctx context.Context, s store.Store) {
	ten, _ := seedTenant(t, ctx, s, "bill1", 10.0)
	now := time.Now().UnixMilli()

	// Idempotent AddCredits
	bal, applied, err := s.AddCredits(ctx, ten.ID, 5.0, "topup:ref1", "topup", "bonus", now)
	if err != nil || !applied || bal != 15.0 {
		t.Fatalf("AddCredits 1: bal=%v applied=%v err=%v", bal, applied, err)
	}
	bal2, applied2, err := s.AddCredits(ctx, ten.ID, 5.0, "topup:ref1", "topup", "bonus", now+1)
	if err != nil || applied2 || bal2 != 15.0 {
		t.Fatalf("AddCredits duplicate: bal=%v applied=%v err=%v", bal2, applied2, err)
	}

	// Idempotent SettleUsage
	item := model.SettlementOutboxItem{
		RefID: "run:r_bill_1", TenantID: ten.ID, AgentID: "ag_b", AgentKey: "k_b",
		Kind: "run", Model: "azure/gpt-6-luna", InputTokens: 100, OutputTokens: 50,
		CostUSD: 1.25, CostSource: "openrouter", Note: "r1", CreatedAt: now,
	}
	sApplied1, err := s.SettleUsage(ctx, item, now+2)
	if err != nil || !sApplied1 {
		t.Fatalf("SettleUsage 1: applied=%v err=%v", sApplied1, err)
	}
	sApplied2, err := s.SettleUsage(ctx, item, now+3)
	if err != nil || sApplied2 {
		t.Fatalf("SettleUsage 2 (duplicate): applied=%v err=%v", sApplied2, err)
	}
	gotTen, err := s.GetTenant(ctx, ten.ID)
	if err != nil || gotTen.BalanceUSD != 13.75 {
		t.Fatalf("BalanceUSD after 1 settlement = %v (want 13.75), err=%v", gotTen.BalanceUSD, err)
	}

	// Durable job queue claim/complete/fail
	if err := s.EnqueueJob(ctx, model.DurableJob{
		ID: "job_1", Kind: "delete_agent", JobKey: "del:1",
		PayloadJSON: json.RawMessage(`{"agentId":"a1"}`),
		State:       "pending", RunAt: now, MaxAttempts: 3, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("EnqueueJob: %v", err)
	}
	claimed, err := s.ClaimJobs(ctx, "w1", 5, 10*time.Second, now+5)
	if err != nil || len(claimed) != 1 || claimed[0].ID != "job_1" {
		t.Fatalf("ClaimJobs: %+v err=%v", claimed, err)
	}
	// Second worker shouldn't see already-locked job
	claimed2, err := s.ClaimJobs(ctx, "w2", 5, 10*time.Second, now+6)
	if err != nil || len(claimed2) != 0 {
		t.Fatalf("ClaimJobs 2: %+v err=%v", claimed2, err)
	}
	if err := s.CompleteJob(ctx, "job_1", now+10); err != nil {
		t.Fatalf("CompleteJob: %v", err)
	}
}
