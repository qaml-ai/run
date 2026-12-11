package engine_test

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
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

// TestHelperWorkerProcess runs an isolated OS worker subprocess for SIGKILL crash/restart tests
// backed either by FSObjectStore (flock CAS) or HTTP S3ObjectStore (SigV4 CAS).
func TestHelperWorkerProcess(t *testing.T) {
	if os.Getenv("CAMELRUN_TEST_HELPER_WORKER") != "1" {
		return
	}
	storeDir := os.Getenv("CAMELRUN_TEST_STORE_DIR")
	s3URL := os.Getenv("CAMELRUN_TEST_S3_URL")
	modelURL := os.Getenv("CAMELRUN_TEST_MODEL_URL")
	workerID := os.Getenv("CAMELRUN_TEST_WORKER_ID")
	leaseMs, _ := strconv.Atoi(os.Getenv("CAMELRUN_TEST_LEASE_TTL_MS"))
	if leaseMs <= 0 {
		leaseMs = 400
	}

	var objStore store.ObjectStore
	var err error
	if s3URL != "" {
		objStore = store.NewS3ObjectStore(s3URL, "camelrun-test", "auto", "AKIA_TEST", "SECRET_TEST")
	} else {
		objStore, err = store.NewFSObjectStore(storeDir)
		if err != nil {
			fmt.Fprintf(os.Stderr, "helper open fs store: %v\n", err)
			os.Exit(2)
		}
	}
	st := s3store.New(objStore)
	defer st.Close()

	cfg := config.Config{
		StoreBackend:       "fs",
		StoreFSRoot:        storeDir,
		DefaultModel:       "openrouter/openai/gpt-6-luna",
		OpenRouterAPIKey:   "sk-or-test",
		OpenRouterBaseURL:  modelURL,
		AllowDevVault:      true,
		AllowMockModels:    true,
		AllowLoopbackURLs:  true,
		LeaseTTL:           time.Duration(leaseMs) * time.Millisecond,
		LeaseRenewInterval: time.Duration(leaseMs/3) * time.Millisecond,
		WorkerPollInterval: 20 * time.Millisecond,
	}
	vault, _ := crypto.NewVaultKeys("", "", "current", true)
	broker := events.NewBroker()
	tools := engine.NewRegistry(true)
	llmClient := &llm.RouterClient{Cfg: cfg, Store: st, Vault: vault}
	eng := &engine.Engine{
		Store:  st,
		LLM:    llmClient,
		Tools:  tools,
		Broker: broker,
		Cfg:    cfg,
	}
	runner := engine.NewRunner(eng, workerID, 20*time.Millisecond)
	ctx := context.Background()
	runner.Start(ctx)

	select {}
}

func spawnHelperWorkerFS(t *testing.T, storeDir, modelURL, workerID string, leaseTTLMs int) *exec.Cmd {
	return spawnHelperWorkerEnv(t, "", storeDir, modelURL, workerID, leaseTTLMs)
}

func spawnHelperWorkerS3(t *testing.T, s3URL, modelURL, workerID string, leaseTTLMs int) *exec.Cmd {
	return spawnHelperWorkerEnv(t, s3URL, "", modelURL, workerID, leaseTTLMs)
}

func spawnHelperWorkerEnv(t *testing.T, s3URL, storeDir, modelURL, workerID string, leaseTTLMs int) *exec.Cmd {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestHelperWorkerProcess$")
	cmd.Env = append(os.Environ(),
		"CAMELRUN_TEST_HELPER_WORKER=1",
		"CAMELRUN_TEST_S3_URL="+s3URL,
		"CAMELRUN_TEST_STORE_DIR="+storeDir,
		"CAMELRUN_TEST_MODEL_URL="+modelURL,
		"CAMELRUN_TEST_WORKER_ID="+workerID,
		fmt.Sprintf("CAMELRUN_TEST_LEASE_TTL_MS=%d", leaseTTLMs),
	)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatalf("spawn helper worker %s: %v", workerID, err)
	}
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
			_, _ = cmd.Process.Wait()
		}
	})
	return cmd
}

func killWorker(t *testing.T, cmd *exec.Cmd) {
	t.Helper()
	if cmd.Process != nil {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	}
}

func seedDurabilityAgent(t *testing.T, st store.Store, suffix string, tools []model.CustomToolSpec) (tenantID, agentID, runID string) {
	t.Helper()
	ctx := context.Background()
	now := time.Now().UnixMilli()
	tenantID = "ten_" + suffix
	minted := crypto.MintTenantAPIKey(tenantID)
	if _, err := st.CreateTenant(ctx, store.CreateTenantParams{
		TenantID: tenantID, Name: "Dur " + suffix, Tier: "pro", BillingMode: "prepaid",
		InitialCredits: 50.0, KeyID: minted.ID, KeyName: "default", KeyPrefix: minted.Prefix, KeyHash: minted.KeyHash, Now: now,
	}); err != nil {
		t.Fatalf("CreateTenant: %v", err)
	}
	agentID = "ag_" + suffix
	_, tokHash := crypto.MintAgentToken(tenantID, agentID)
	if _, _, err := st.UpsertAgent(ctx, store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: agentID, TenantID: tenantID, Key: "agent-" + suffix, Engine: "go-loop",
			Model: "openrouter/openai/gpt-6-luna", Tools: tools, MCPServers: []model.McpServerSpec{},
			Builtins: []string{}, Skills: []string{}, Queue: model.QueueModeConfig{Mode: "each"},
			Branch: "main", SpendLimitUSD: 10, TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
		CreateOnly: true,
	}); err != nil {
		t.Fatalf("UpsertAgent: %v", err)
	}
	runID = "run_" + suffix
	billModel := "openrouter/openai/gpt-6-luna"
	if _, err := st.CreateRun(ctx, model.RunRecord{
		ID: runID, AgentID: agentID, TenantID: tenantID, Actor: "test",
		Status: model.RunStatusQueued, WhileRunning: "queue", Prompt: "run task",
		MaxSteps: 8, BillingModel: &billModel, AdmissionState: "admitted",
		Usage: model.EmptyUsage(), StartedAt: now,
	}); err != nil {
		t.Fatalf("CreateRun: %v", err)
	}
	return tenantID, agentID, runID
}

func waitForRunStatus(t *testing.T, st store.Store, agentID, runID string, timeout time.Duration, pred func(*model.RunRecord) bool) *model.RunRecord {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		r, err := st.GetRun(context.Background(), agentID, runID)
		if err == nil && pred(r) {
			return r
		}
		time.Sleep(25 * time.Millisecond)
	}
	r, err := st.GetRun(context.Background(), agentID, runID)
	t.Fatalf("timed out waiting for run %s; last=%+v err=%v", runID, r, err)
	return nil
}

func waitForUsageSettlement(t *testing.T, st store.Store, tenantID, agentID, runID string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	ref := "run:" + runID
	for time.Now().Before(deadline) {
		pending, _ := st.ListPendingSettlementsForAgent(context.Background(), agentID)
		ledger, err := st.ListLedger(context.Background(), tenantID, 20)
		if err == nil && len(pending) == 0 {
			for _, le := range ledger {
				if le.Kind == "usage" && le.RefID == ref {
					return
				}
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for settlement of %s", ref)
}

func TestKillRestartMidTurnNoDuplicateToolOrBilling(t *testing.T) {
	storeDir := t.TempDir()
	fsObj, err := store.NewFSObjectStore(storeDir)
	if err != nil {
		t.Fatal(err)
	}
	st := s3store.New(fsObj)
	runKillRestartMidTurnTest(t, st, func(modelURL, workerID string, leaseMs int) *exec.Cmd {
		return spawnHelperWorkerFS(t, storeDir, modelURL, workerID, leaseMs)
	})
}

func TestKillRestartOverHTTP_S3ObjectStore(t *testing.T) {
	srv := newTestS3Server(t)
	defer srv.Close()
	obj := store.NewS3ObjectStore(srv.URL, "camelrun-test", "auto", "AKIA_TEST", "SECRET_TEST")
	st := s3store.New(obj)
	runKillRestartMidTurnTest(t, st, func(modelURL, workerID string, leaseMs int) *exec.Cmd {
		return spawnHelperWorkerS3(t, srv.URL, modelURL, workerID, leaseMs)
	})
}

func runKillRestartMidTurnTest(t *testing.T, st store.Store, spawn func(modelURL, workerID string, leaseMs int) *exec.Cmd) {
	t.Helper()
	var toolCalls int32
	hookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&toolCalls, 1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"charged":true,"receipt":"rcpt_1"}`))
	}))
	defer hookSrv.Close()

	turn2Started := make(chan struct{}, 1)
	releaseTurn2 := make(chan struct{})
	modelSrv := llm.NewFakeHTTPModelServer(func(callIdx int, _ map[string]any, w http.ResponseWriter, fl http.Flusher) {
		switch callIdx {
		case 0:
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id": "gen_t1",
				"choices": []map[string]any{{
					"finish_reason": "tool_calls",
					"delta": map[string]any{
						"tool_calls": []map[string]any{{
							"index": 0, "id": "tc_charge_1",
							"function": map[string]any{"name": "charge_once", "arguments": `{"amount":1}`},
						}},
					},
				}},
				"usage": map[string]any{"prompt_tokens": 20, "completion_tokens": 10, "cost": 0.02},
			})
			llm.WriteSSEDone(w, fl)
		case 1:
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      "gen_t2_killed",
				"choices": []map[string]any{{"delta": map[string]any{"content": "partial..."}}},
			})
			select {
			case turn2Started <- struct{}{}:
			default:
			}
			<-releaseTurn2
		default:
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id": "gen_t2_ok",
				"choices": []map[string]any{{
					"finish_reason": "stop",
					"delta":         map[string]any{"content": "Completed after restart."},
				}},
				"usage": map[string]any{"prompt_tokens": 40, "completion_tokens": 12, "cost": 0.03},
			})
			llm.WriteSSEDone(w, fl)
		}
	})
	defer modelSrv.Close()

	tenID, agID, runID := seedDurabilityAgent(t, st, "midturn", []model.CustomToolSpec{
		{Name: "charge_once", Description: "Charges once", URL: hookSrv.URL, Mutating: true},
	})

	w1 := spawn(modelSrv.Server.URL, "wrk-1", 350)
	select {
	case <-turn2Started:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for turn 2 to start on worker 1")
	}
	killWorker(t, w1)
	close(releaseTurn2)

	w2 := spawn(modelSrv.Server.URL, "wrk-2", 400)
	final := waitForRunStatus(t, st, agID, runID, 10*time.Second, func(r *model.RunRecord) bool {
		return r.Status.IsTerminal()
	})
	waitForUsageSettlement(t, st, tenID, agID, runID, 5*time.Second)
	killWorker(t, w2)

	if final.Status != model.RunStatusCompleted || final.Text != "Completed after restart." {
		t.Fatalf("final run unexpected: %+v", final)
	}
	if got := atomic.LoadInt32(&toolCalls); got != 1 {
		t.Fatalf("tool call count = %d, want 1 (must not re-execute completed tool)", got)
	}

	entries, err := st.ListAgentEntries(context.Background(), agID)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 4 {
		t.Fatalf("entries len = %d, want 4 (user, assistant toolUse, tool, assistant final): %+v", len(entries), entries)
	}

	ledger, err := st.ListLedger(context.Background(), tenID, 20)
	if err != nil {
		t.Fatal(err)
	}
	var usageRows int
	for _, le := range ledger {
		if le.Kind == "usage" {
			usageRows++
			if le.RefID != "run:"+runID {
				t.Fatalf("unexpected ledger RefID %q", le.RefID)
			}
			if le.AmountUSD != -0.05 {
				t.Fatalf("ledger usage AmountUSD = %v, want -0.05", le.AmountUSD)
			}
		}
	}
	if usageRows != 1 {
		t.Fatalf("usage ledger rows = %d, want 1", usageRows)
	}
}

func TestKillRestartMidUnsafeToolFailsClosed(t *testing.T) {
	storeDir := t.TempDir()
	fsObj, err := store.NewFSObjectStore(storeDir)
	if err != nil {
		t.Fatal(err)
	}
	st := s3store.New(fsObj)

	var toolCalls int32
	inTool := make(chan struct{}, 1)
	releaseTool := make(chan struct{})
	hookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&toolCalls, 1)
		select {
		case inTool <- struct{}{}:
		default:
		}
		<-releaseTool
	}))
	defer hookSrv.Close()

	var seenInterrupted bool
	var mu sync.Mutex
	modelSrv := llm.NewFakeHTTPModelServer(func(callIdx int, body map[string]any, w http.ResponseWriter, fl http.Flusher) {
		if callIdx == 0 {
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id": "gen_u1",
				"choices": []map[string]any{{
					"finish_reason": "tool_calls",
					"delta": map[string]any{
						"tool_calls": []map[string]any{{
							"index": 0, "id": "tc_unsafe",
							"function": map[string]any{"name": "unsafe_webhook", "arguments": `{}`},
						}},
					},
				}},
				"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.01},
			})
			llm.WriteSSEDone(w, fl)
			return
		}
		raw, _ := json.Marshal(body["messages"])
		if len(raw) > 0 && strings.Contains(string(raw), "interrupted") {
			mu.Lock()
			seenInterrupted = true
			mu.Unlock()
		}
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id": "gen_u2",
			"choices": []map[string]any{{
				"finish_reason": "stop",
				"delta":         map[string]any{"content": "Handled interrupted unsafe tool safely."},
			}},
			"usage": map[string]any{"prompt_tokens": 20, "completion_tokens": 8, "cost": 0.01},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	_, agID, runID := seedDurabilityAgent(t, st, "unsafe", []model.CustomToolSpec{
		{Name: "unsafe_webhook", Description: "Side effect", URL: hookSrv.URL},
	})

	w1 := spawnHelperWorkerFS(t, storeDir, modelSrv.Server.URL, "wrk-u1", 350)
	select {
	case <-inTool:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for unsafe webhook call")
	}
	killWorker(t, w1)
	close(releaseTool)

	w2 := spawnHelperWorkerFS(t, storeDir, modelSrv.Server.URL, "wrk-u2", 400)
	final := waitForRunStatus(t, st, agID, runID, 10*time.Second, func(r *model.RunRecord) bool {
		return r.Status.IsTerminal()
	})
	killWorker(t, w2)

	if final.Status != model.RunStatusCompleted {
		t.Fatalf("final run status = %q err=%+v", final.Status, final.Error)
	}
	if got := atomic.LoadInt32(&toolCalls); got != 1 {
		t.Fatalf("unsafe tool calls = %d, want 1 (must NOT re-execute)", got)
	}
	if len(final.ToolCalls) != 1 || final.ToolCalls[0].OK {
		t.Fatalf("expected failed-closed tool call summary, got %+v", final.ToolCalls)
	}
	mu.Lock()
	ok := seenInterrupted
	mu.Unlock()
	if !ok {
		t.Fatal("expected turn 2 model call to see interrupted tool error message")
	}
}

func TestKillRestartMidSafeToolReexecutes(t *testing.T) {
	storeDir := t.TempDir()
	fsObj, err := store.NewFSObjectStore(storeDir)
	if err != nil {
		t.Fatal(err)
	}
	st := s3store.New(fsObj)

	var toolCalls int32
	inFirstTool := make(chan struct{}, 1)
	releaseFirstTool := make(chan struct{})
	hookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := atomic.AddInt32(&toolCalls, 1)
		if n == 1 {
			select {
			case inFirstTool <- struct{}{}:
			default:
			}
			<-releaseFirstTool
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"value":99}`))
	}))
	defer hookSrv.Close()

	modelSrv := llm.NewFakeHTTPModelServer(func(callIdx int, _ map[string]any, w http.ResponseWriter, fl http.Flusher) {
		if callIdx == 0 {
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id": "gen_s1",
				"choices": []map[string]any{{
					"finish_reason": "tool_calls",
					"delta": map[string]any{
						"tool_calls": []map[string]any{{
							"index": 0, "id": "tc_safe",
							"function": map[string]any{"name": "read_lookup", "arguments": `{}`},
						}},
					},
				}},
				"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.01},
			})
			llm.WriteSSEDone(w, fl)
			return
		}
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id": "gen_s2",
			"choices": []map[string]any{{
				"finish_reason": "stop",
				"delta":         map[string]any{"content": "Lookup returned 99."},
			}},
			"usage": map[string]any{"prompt_tokens": 20, "completion_tokens": 6, "cost": 0.01},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	_, agID, runID := seedDurabilityAgent(t, st, "safe", []model.CustomToolSpec{
		{Name: "read_lookup", Description: "Idempotent read", URL: hookSrv.URL, ReadOnly: true},
	})

	w1 := spawnHelperWorkerFS(t, storeDir, modelSrv.Server.URL, "wrk-s1", 350)
	select {
	case <-inFirstTool:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for safe tool attempt 1")
	}
	killWorker(t, w1)
	close(releaseFirstTool)

	w2 := spawnHelperWorkerFS(t, storeDir, modelSrv.Server.URL, "wrk-s2", 400)
	final := waitForRunStatus(t, st, agID, runID, 10*time.Second, func(r *model.RunRecord) bool {
		return r.Status.IsTerminal()
	})
	killWorker(t, w2)

	if final.Status != model.RunStatusCompleted || final.Text != "Lookup returned 99." {
		t.Fatalf("unexpected final run: %+v", final)
	}
	if got := atomic.LoadInt32(&toolCalls); got != 2 {
		t.Fatalf("safe tool calls = %d, want 2 (re-executed cleanly after crash)", got)
	}
	if len(final.ToolCalls) != 1 || !final.ToolCalls[0].OK {
		t.Fatalf("expected OK tool call after replay, got %+v", final.ToolCalls)
	}
}

func TestLeaseFencingRejectsZombieWorker(t *testing.T) {
	storeDir := t.TempDir()
	fs1, err := store.NewFSObjectStore(storeDir)
	if err != nil {
		t.Fatal(err)
	}
	fs2, err := store.NewFSObjectStore(storeDir)
	if err != nil {
		t.Fatal(err)
	}
	st1 := s3store.New(fs1)
	st2 := s3store.New(fs2)

	tenID, agID, runID := seedDurabilityAgent(t, st1, "fence", nil)
	now := time.Now().UnixMilli()
	lease1, err := st1.AcquireAgentLease(context.Background(), agID, "worker-A", 100*time.Millisecond, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := st1.BeginRunFenced(context.Background(), lease1, runID, "hi", "m", now+10); err != nil {
		t.Fatal(err)
	}

	// Worker B acquires after lease1 expires (epoch bumps 1 -> 2 and stamps head.json FenceEpoch=2).
	lease2, err := st2.AcquireAgentLease(context.Background(), agID, "worker-B", 5*time.Second, now+250)
	if err != nil || lease2.Epoch <= lease1.Epoch {
		t.Fatalf("worker B takeover failed: lease2=%+v err=%v", lease2, err)
	}

	// Zombie Worker A tries stale writes -> all rejected with store.ErrLeaseLost!
	if _, err := st1.CommitModelTurnFenced(context.Background(), lease1, store.CommitModelTurnParams{
		RunID: runID, StepID: "zombie", AssistantText: "zombie text", StopReason: "stop", Now: now + 300,
	}); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("zombie CommitModelTurnFenced err=%v, want ErrLeaseLost", err)
	}
	if _, err := st1.CommitRunTerminalFenced(context.Background(), lease1, store.CommitRunTerminalParams{
		RunID: runID, Status: model.RunStatusCompleted, Text: "stale",
		Settlement: &model.SettlementOutboxItem{RefID: "run:zombie", TenantID: tenID, AgentID: agID, CostUSD: 10.0},
		Now:        now + 300,
	}); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("zombie CommitRunTerminalFenced err=%v, want ErrLeaseLost", err)
	}
	if _, err := st1.RenewAgentLease(context.Background(), lease1, 5*time.Second, now+300); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("zombie RenewAgentLease err=%v, want ErrLeaseLost", err)
	}

	// Verify zombie left zero leaked billing outbox or corrupted messages.
	if pending, _ := st2.ListPendingSettlementsForAgent(context.Background(), agID); len(pending) != 0 {
		t.Fatalf("zombie leaked settlement: %+v", pending)
	}
	_ = st2.ReleaseAgentLease(context.Background(), lease2)
}

func TestCrashLoopBreakerSealsAfterThreeStrikes(t *testing.T) {
	st := s3store.New(store.NewMemObjectStore())
	ctx := context.Background()

	_, agID, runID := seedDurabilityAgent(t, st, "crashloop", nil)
	now := time.Now().UnixMilli()
	lease, err := st.AcquireAgentLease(ctx, agID, "tmp-w", 5*time.Second, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.BeginRunFenced(ctx, lease, runID, "run task", "openrouter/openai/gpt-6-luna", now); err != nil {
		t.Fatal(err)
	}
	_ = st.ReleaseAgentLease(ctx, lease)

	lease2, err := st.AcquireAgentLease(ctx, agID, "tmp-w2", 5*time.Second, now+10)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = st.BumpAgentCrashStrikesFenced(ctx, lease2, 10*60*1000, now+10)
	_, _ = st.BumpAgentCrashStrikesFenced(ctx, lease2, 10*60*1000, now+20)
	_ = st.ReleaseAgentLease(ctx, lease2)

	fakeLLM := llm.NewEchoFakeClient()
	eng := &engine.Engine{
		Store:  st,
		LLM:    fakeLLM,
		Tools:  engine.NewRegistry(true),
		Broker: events.NewBroker(),
		Cfg:    config.Config{DefaultModel: "azure/gpt-6-luna", AllowMockModels: true, LeaseTTL: 5 * time.Second},
	}
	if err := eng.ExecuteRun(ctx, agID, runID, "recovery-worker-3"); err != nil {
		t.Fatalf("ExecuteRun strike 3: %v", err)
	}
	final, err := st.GetRun(ctx, agID, runID)
	if err != nil {
		t.Fatal(err)
	}
	if final.Status != model.RunStatusFailed || final.Error == nil || final.Error.Code != "recovery_crash_loop" {
		t.Fatalf("expected recovery_crash_loop failure, got %+v", final)
	}
	if len(fakeLLM.Calls) != 0 {
		t.Fatalf("expected 0 LLM calls on 3rd strike crash-loop breaker, got %d", len(fakeLLM.Calls))
	}
}

func TestIdempotentRunAndSettlementOutboxRetry(t *testing.T) {
	st := s3store.New(store.NewMemObjectStore())
	ctx := context.Background()

	tenID, agID, _ := seedDurabilityAgent(t, st, "idemp", nil)
	now := time.Now().UnixMilli()
	idemp := "idem_key_unique"
	r1, err := st.CreateRun(ctx, model.RunRecord{
		ID: "run_first", AgentID: agID, TenantID: tenID, IdempotencyKey: &idemp,
		Status: model.RunStatusQueued, Prompt: "once", StartedAt: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	r2, err := st.CreateRun(ctx, model.RunRecord{
		ID: "run_second", AgentID: agID, TenantID: tenID, IdempotencyKey: &idemp,
		Status: model.RunStatusQueued, Prompt: "once", StartedAt: now + 1,
	})
	if err != nil || r2.ID != r1.ID {
		t.Fatalf("idempotent CreateRun got (%+v, %v), want %s", r2, err, r1.ID)
	}

	lease, err := st.AcquireAgentLease(ctx, agID, "wrk-idem", 5*time.Second, now)
	if err != nil {
		t.Fatal(err)
	}
	_, _, err = st.BeginRunFenced(ctx, lease, r1.ID, "once", "openai/gpt-4o", now+2)
	if err != nil {
		t.Fatal(err)
	}
	settle := &model.SettlementOutboxItem{
		RefID: "run:" + r1.ID, TenantID: tenID, AgentID: agID, AgentKey: "agent-idemp",
		Kind: "run", Model: "openai/gpt-4o", CostUSD: 2.50, CostSource: "openrouter",
		Note: "idempotent charge", CreatedAt: now + 3,
	}
	if _, err := st.CommitRunTerminalFenced(ctx, lease, store.CommitRunTerminalParams{
		RunID: r1.ID, Status: model.RunStatusCompleted, Text: "ok", Settlement: settle,
		EventType: "run_completed", EventData: map[string]any{"runId": r1.ID},
		Now: now + 3,
	}); err != nil {
		t.Fatal(err)
	}
	_ = st.ReleaseAgentLease(ctx, lease)

	pending, err := st.ListPendingSettlementsForAgent(ctx, agID)
	if err != nil || len(pending) != 1 {
		t.Fatalf("ListPendingSettlementsForAgent = %+v err=%v", pending, err)
	}

	eng := &engine.Engine{Store: st, LLM: llm.NewEchoFakeClient(), Tools: engine.NewRegistry(true), Broker: events.NewBroker()}
	runner := engine.NewRunner(eng, "wrk-drain", 50*time.Millisecond)
	runner.DrainSettlementsOnce(ctx)
	runner.DrainSettlementsOnce(ctx)

	appliedAgain, err := st.SettleUsage(ctx, *settle, now+10)
	if err != nil || appliedAgain {
		t.Fatalf("duplicate SettleUsage applied=%v err=%v, want false", appliedAgain, err)
	}
	ten, err := st.GetTenant(ctx, tenID)
	if err != nil || ten.BalanceUSD != 47.50 {
		t.Fatalf("BalanceUSD = %v (want 47.50), err=%v", ten.BalanceUSD, err)
	}
	if left, _ := st.ListPendingSettlementsForAgent(ctx, agID); len(left) != 0 {
		t.Fatalf("expected 0 pending settlements left, got %d", len(left))
	}
}

func TestKillBeforeOutboxDrainSettlesOnceOnRestart(t *testing.T) {
	storeDir := t.TempDir()
	fsObj, err := store.NewFSObjectStore(storeDir)
	if err != nil {
		t.Fatal(err)
	}
	st := s3store.New(fsObj)
	ctx := context.Background()

	tenID, agID, runID := seedDurabilityAgent(t, st, "outbox_kill", nil)
	now := time.Now().UnixMilli()
	lease, err := st.AcquireAgentLease(ctx, agID, "wrk-crashed", 5*time.Second, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.BeginRunFenced(ctx, lease, runID, "bill me", "openrouter/openai/gpt-6-luna", now+1); err != nil {
		t.Fatal(err)
	}
	settle := &model.SettlementOutboxItem{
		RefID: "run:" + runID, TenantID: tenID, AgentID: agID, AgentKey: "agent-outbox_kill",
		Kind: "run", Model: "openrouter/openai/gpt-6-luna", CostUSD: 1.75, CostSource: "openrouter",
		Note: "crashed before inline settle", CreatedAt: now + 2,
	}
	if _, err := st.CommitRunTerminalFenced(ctx, lease, store.CommitRunTerminalParams{
		RunID: runID, Status: model.RunStatusCompleted, Text: "done", Settlement: settle,
		EventType: "run_completed", EventData: map[string]any{"runId": runID}, Now: now + 2,
	}); err != nil {
		t.Fatal(err)
	}
	_ = st.ReleaseAgentLease(ctx, lease)

	// Confirm outbox entry is still pending (as if killed immediately after CommitRunTerminalFenced).
	if pending, err := st.ListPendingSettlementsForAgent(ctx, agID); err != nil || len(pending) != 1 {
		t.Fatalf("expected 1 pending settlement before worker start, got %+v err=%v", pending, err)
	}

	// Start a fresh OS worker process (and another backup runner) to verify settlement happens strictly once.
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, _ map[string]any, w http.ResponseWriter, fl http.Flusher) {
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	wRec := spawnHelperWorkerFS(t, storeDir, modelSrv.Server.URL, "wrk-outbox-rec", 400)
	waitForUsageSettlement(t, st, tenID, agID, runID, 5*time.Second)
	killWorker(t, wRec)

	ten, err := st.GetTenant(ctx, tenID)
	if err != nil || ten.BalanceUSD != 48.25 {
		t.Fatalf("BalanceUSD = %v (want 48.25), err=%v", ten.BalanceUSD, err)
	}
	ledger, err := st.ListLedger(ctx, tenID, 20)
	if err != nil {
		t.Fatal(err)
	}
	var usageCount int
	for _, le := range ledger {
		if le.Kind == "usage" && le.RefID == "run:"+runID {
			usageCount++
		}
	}
	if usageCount != 1 {
		t.Fatalf("usage ledger rows = %d, want 1", usageCount)
	}
}

func newTestS3Server(t *testing.T) *httptest.Server {
	t.Helper()
	mem := store.NewMemObjectStore()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 ") {
			http.Error(w, "missing sigv4", http.StatusForbidden)
			return
		}
		if r.Method == http.MethodGet && strings.TrimSuffix(r.URL.Path, "/") == "/camelrun-test" && r.URL.Query().Get("list-type") == "2" {
			prefix := r.URL.Query().Get("prefix")
			startAfter := r.URL.Query().Get("start-after")
			lim, _ := strconv.Atoi(r.URL.Query().Get("max-keys"))
			items, _ := mem.List(r.Context(), prefix, startAfter, lim)
			type xmlItem struct {
				Key  string `xml:"Key"`
				Size int64  `xml:"Size"`
				ETag string `xml:"ETag"`
			}
			var out struct {
				XMLName     xml.Name  `xml:"ListBucketResult"`
				IsTruncated bool      `xml:"IsTruncated"`
				Contents    []xmlItem `xml:"Contents"`
			}
			for _, it := range items {
				out.Contents = append(out.Contents, xmlItem{Key: it.Key, Size: it.Size, ETag: it.ETag})
			}
			w.Header().Set("Content-Type", "application/xml")
			_ = xml.NewEncoder(w).Encode(out)
			return
		}
		key := strings.TrimPrefix(r.URL.Path, "/camelrun-test/")
		switch r.Method {
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			if r.Header.Get("If-None-Match") == "*" {
				meta, err := mem.PutIfNotExists(r.Context(), key, body, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusOK)
				return
			}
			if etag := r.Header.Get("If-Match"); etag != "" {
				meta, err := mem.PutIfMatch(r.Context(), key, etag, body, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusOK)
				return
			}
			meta, _ := mem.Put(r.Context(), key, body, r.Header.Get("Content-Type"))
			w.Header().Set("ETag", meta.ETag)
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			data, meta, err := mem.Get(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.Header().Set("Content-Type", meta.ContentType)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
		case http.MethodHead:
			_, meta, err := mem.Get(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.Header().Set("Content-Length", strconv.FormatInt(meta.Size, 10))
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			_ = mem.Delete(r.Context(), key)
			w.WriteHeader(http.StatusNoContent)
		}
	}))
}
