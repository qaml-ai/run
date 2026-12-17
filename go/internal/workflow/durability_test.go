package workflow_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/sandbox"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
	"github.com/qaml-ai/run/go/internal/workflow"
)

type fixedLLM struct {
	costPerTurn float64
	calls       atomic.Int64
}

func (m *fixedLLM) Stream(_ context.Context, req llm.Request, _ func(llm.StreamEvent)) (llm.Response, error) {
	n := m.calls.Add(1)
	lastPrompt := ""
	if len(req.Messages) > 0 {
		lastPrompt = req.Messages[len(req.Messages)-1].Text
	}
	cost := m.costPerTurn
	return llm.Response{
		Text:       fmt.Sprintf("reply-%d:%s", n, lastPrompt),
		StopReason: "stop",
		Usage: llm.Usage{
			InputTokens:   100,
			OutputTokens:  20,
			BilledCostUSD: &cost,
			CostSource:    "openrouter",
		},
	}, nil
}

// TestHelperWorkflowWorker runs a standalone OS process workflow/run worker for SIGKILL durability tests.
func TestHelperWorkflowWorker(t *testing.T) {
	if os.Getenv("CAMELRUN_WF_HELPER") != "1" {
		return
	}
	dir := os.Getenv("CAMELRUN_WF_DIR")
	workerID := os.Getenv("CAMELRUN_WF_WORKER_ID")
	threshMs, _ := strconv.ParseInt(os.Getenv("CAMELRUN_WF_SLEEP_THRESH_MS"), 10, 64)
	if threshMs <= 0 {
		threshMs = 40
	}

	fsStore, err := store.NewFSObjectStore(dir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "open fs store: %v\n", err)
		os.Exit(2)
	}
	st := s3store.New(fsStore)
	defer st.Close()

	cfg := config.Config{
		StoreBackend:                 "fs",
		StoreFSRoot:                  dir,
		AllowDevVault:                true,
		AllowLoopbackURLs:            true,
		AllowMockModels:              true,
		DefaultModel:                 "openrouter/openai/gpt-6-luna",
		WorkflowSleepParkThresholdMs: threshMs,
		AllowDevFakeSandbox:          true,
		LeaseTTL:                     500 * time.Millisecond,
		LeaseRenewInterval:           150 * time.Millisecond,
		WorkerPollInterval:           25 * time.Millisecond,
	}
	sb, _ := sandbox.NewFakeDriver(dir+"/ws", true)
	tools := engine.NewRegistry(true)
	tools.Store = st
	tools.Sandbox = sb
	broker := events.NewBroker()
	llmCli := &fixedLLM{costPerTurn: 0.001}
	runEng := &engine.Engine{Store: st, LLM: llmCli, Tools: tools, Broker: broker, Cfg: cfg}
	runner := engine.NewRunner(runEng, workerID, 25*time.Millisecond)
	tools.WakeFn = runner.Wake
	wfEng := workflow.NewEngine(st, runEng, runner, tools, sb, nil, nil, nil, broker, cfg)
	runner.OnWakeWorkflow = wfEng.WakeWorkflow

	ctx := context.Background()
	runner.Start(ctx)
	select {}
}

func makeWorkflowStack(t *testing.T, dir string, threshMs int64, llmCli llm.Client) (*s3store.Store, *workflow.Engine, *engine.Runner, context.CancelFunc) {
	t.Helper()
	fsObj, err := store.NewFSObjectStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	st := s3store.New(fsObj)
	_ = st.Migrate(context.Background())

	cfg := config.Config{
		StoreBackend:                 "fs",
		StoreFSRoot:                  dir,
		AllowDevVault:                true,
		AllowLoopbackURLs:            true,
		AllowMockModels:              true,
		DefaultModel:                 "openrouter/openai/gpt-6-luna",
		WorkflowSleepParkThresholdMs: threshMs,
		AllowDevFakeSandbox:          true,
		LeaseTTL:                     500 * time.Millisecond,
		LeaseRenewInterval:           150 * time.Millisecond,
		WorkerPollInterval:           25 * time.Millisecond,
	}
	sb, _ := sandbox.NewFakeDriver(dir+"/ws", true)
	tools := engine.NewRegistry(true)
	tools.Store = st
	tools.Sandbox = sb
	engine.RegisterDefaultBuiltins(tools)
	broker := events.NewBroker()
	if llmCli == nil {
		llmCli = &fixedLLM{costPerTurn: 0.001}
	}
	runEng := &engine.Engine{Store: st, LLM: llmCli, Tools: tools, Broker: broker, Cfg: cfg}
	runner := engine.NewRunner(runEng, crypto.RandomID("wrk", 4), 25*time.Millisecond)
	tools.WakeFn = runner.Wake
	wfEng := workflow.NewEngine(st, runEng, runner, tools, sb, nil, nil, nil, broker, cfg)
	tools.Workflows = wfEng
	runner.OnWakeWorkflow = wfEng.WakeWorkflow

	ctx, cancel := context.WithCancel(context.Background())
	runner.Start(ctx)
	return st, wfEng, runner, func() {
		cancel()
		wfEng.Wait()
		runner.WaitShutdown()
		_ = st.Close()
	}
}

func seedWorkflowTenantAndAgent(t *testing.T, st *s3store.Store, hookURL string) *model.AgentConfig {
	t.Helper()
	ctx := context.Background()
	now := time.Now().UnixMilli()
	_, err := st.CreateTenant(ctx, store.CreateTenantParams{
		TenantID:         "tnt_wf",
		Name:             "WF Test",
		Tier:             "pro",
		BillingMode:      "prepaid",
		InitialCredits:   50,
		ConcurrencyLimit: 10,
		RateLimitRPM:     1000,
		KeyID:            "key_wf",
		KeyName:          "def",
		KeyPrefix:        "cr_live_tnt_wf.",
		KeyHash:          crypto.SHA256Hex("secret"),
		Now:              now,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, tokHash := crypto.MintAgentToken("tnt_wf", "ag_wf")
	ag, _, err := st.UpsertAgent(ctx, store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID:       "ag_wf",
			TenantID: "tnt_wf",
			Key:      "wf-agent",
			Engine:   "go-loop",
			Model:    "openrouter/openai/gpt-6-luna",
			Tools: []model.CustomToolSpec{{
				Name:     "side_effect_tool",
				URL:      hookURL,
				Mutating: true,
			}},
			Builtins:      []string{"files", "bash"},
			Queue:         model.QueueModeConfig{Mode: "each"},
			Branch:        "main",
			SpendLimitUSD: 10,
			TokenHash:     tokHash,
			CreatedAt:     now,
			UpdatedAt:     now,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return ag
}

func waitForWorkflow(t *testing.T, st *s3store.Store, agentID, wfID string, pred func(*model.WorkflowRecord) bool) *model.WorkflowRecord {
	t.Helper()
	deadline := time.Now().Add(25 * time.Second)
	for time.Now().Before(deadline) {
		rec, err := st.GetWorkflow(context.Background(), agentID, wfID)
		if err == nil && pred(rec) {
			return rec
		}
		time.Sleep(25 * time.Millisecond)
	}
	rec, _ := st.GetWorkflow(context.Background(), agentID, wfID)
	t.Fatalf("timed out waiting for workflow %s condition; last=%+v", wfID, rec)
	return nil
}

func TestWorkflowDurableSleepParkResumeAndDeterministicReplay(t *testing.T) {
	var sideEffectCalls atomic.Int64
	toolSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := sideEffectCalls.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{"call": n, "ok": true})
	}))
	defer toolSrv.Close()

	dir := t.TempDir()
	st1, wf1, _, stop1 := makeWorkflowStack(t, dir, 30, nil)
	ag := seedWorkflowTenantAndAgent(t, st1, toolSrv.URL)

	code := `
const t0 = Date.now();
const r0 = Math.random();
const a = await wf.tool("side_effect_tool", { step: 1 });
const slept = await wf.sleep(120);
const t1 = Date.now();
const r1 = Math.random();
const mapped = await wf.map(["x", "y"], async (item, i, itemWf) => {
  return await itemWf.step("join", () => item + ":" + i);
});
return { t0, r0, a, slept, t1, r1, mapped };
`
	rec, err := wf1.StartWorkflow(context.Background(), ag, workflow.StartOptions{
		Code: code,
		Wait: true,
	})
	if err != nil {
		t.Fatalf("StartWorkflow: %v", err)
	}
	if rec.Status != model.WorkflowStatusParked || rec.ParkCount != 1 {
		t.Fatalf("expected parked workflow (ParkCount=1), got status=%s parkCount=%d err=%+v", rec.Status, rec.ParkCount, rec.Error)
	}
	if got := sideEffectCalls.Load(); got != 1 {
		t.Fatalf("sideEffectCalls before park = %d, want 1", got)
	}

	// Shut down worker #1 completely to prove zero in-memory hold across restart.
	stop1()

	// Boot worker #2 against the SAME FSObjectStore directory.
	st2, _, _, stop2 := makeWorkflowStack(t, dir, 30, nil)
	defer stop2()

	done := waitForWorkflow(t, st2, ag.ID, rec.WorkflowID, func(w *model.WorkflowRecord) bool {
		return w.Status == model.WorkflowStatusCompleted || w.Status == model.WorkflowStatusFailed
	})
	if done.Status != model.WorkflowStatusCompleted {
		t.Fatalf("expected completed after restart, got %s (err=%+v)", done.Status, done.Error)
	}
	if got := sideEffectCalls.Load(); got != 1 {
		t.Fatalf("mutating tool re-executed on replay! calls = %d, want 1", got)
	}
	if done.ResumeCount != 0 {
		t.Fatalf("intentional park wake should not increment crash ResumeCount, got %d", done.ResumeCount)
	}
	resMap, ok := done.Result.(map[string]any)
	if !ok {
		t.Fatalf("unexpected result type: %#v", done.Result)
	}
	if resMap["t0"].(float64) >= resMap["t1"].(float64) {
		t.Fatalf("expected virtual Date.now() to advance across sleep: t0=%v t1=%v", resMap["t0"], resMap["t1"])
	}
	mappedSlice, _ := resMap["mapped"].([]any)
	if len(mappedSlice) != 2 || mappedSlice[0] != "x:0" || mappedSlice[1] != "y:1" {
		t.Fatalf("unexpected mapped output: %#v", mappedSlice)
	}
}

func TestWorkflowRealSubprocessSIGKILLParkResume(t *testing.T) {
	var toolCalls atomic.Int64
	toolSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := toolCalls.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{"n": n})
	}))
	defer toolSrv.Close()

	dir := t.TempDir()
	fsObj, err := store.NewFSObjectStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	st := s3store.New(fsObj)
	_ = st.Migrate(context.Background())
	ag := seedWorkflowTenantAndAgent(t, st, toolSrv.URL)

	// Start subprocess #1 while submitting workflow from our local engine pointing at same FS dir.
	proc1 := exec.Command(os.Args[0], "-test.run=^TestHelperWorkflowWorker$")
	proc1.Env = append(os.Environ(),
		"CAMELRUN_WF_HELPER=1",
		"CAMELRUN_WF_DIR="+dir,
		"CAMELRUN_WF_WORKER_ID=wrk-proc-1",
		"CAMELRUN_WF_SLEEP_THRESH_MS=40",
	)
	if err := proc1.Start(); err != nil {
		t.Fatalf("start proc1: %v", err)
	}
	defer func() {
		if proc1.Process != nil {
			_ = proc1.Process.Kill()
			_, _ = proc1.Process.Wait()
		}
	}()

	cfg := config.Config{AllowDevVault: true, AllowLoopbackURLs: true, WorkflowSleepParkThresholdMs: 40}
	tools := engine.NewRegistry(true)
	tools.Store = st
	wfClient := workflow.NewEngine(st, nil, nil, tools, nil, nil, nil, nil, nil, cfg)
	started, err := wfClient.StartWorkflow(context.Background(), ag, workflow.StartOptions{
		Code: `
const first = await wf.tool("side_effect_tool", { k: "sigkill" });
await wf.sleep(300);
return { first, ok: true };
`,
		Wait: true,
	})
	if err != nil {
		t.Fatalf("StartWorkflow: %v", err)
	}
	if started.Status != model.WorkflowStatusParked {
		t.Fatalf("expected workflow to park before SIGKILL, got %s (err=%+v)", started.Status, started.Error)
	}

	// SIGKILL subprocess #1 while timer is pending!
	_ = proc1.Process.Kill()
	_, _ = proc1.Process.Wait()

	// Boot subprocess #2 against same FS store and assert durable timer wakes & completes workflow!
	proc2 := exec.Command(os.Args[0], "-test.run=^TestHelperWorkflowWorker$")
	proc2.Env = append(os.Environ(),
		"CAMELRUN_WF_HELPER=1",
		"CAMELRUN_WF_DIR="+dir,
		"CAMELRUN_WF_WORKER_ID=wrk-proc-2",
		"CAMELRUN_WF_SLEEP_THRESH_MS=40",
	)
	if err := proc2.Start(); err != nil {
		t.Fatalf("start proc2: %v", err)
	}
	defer func() {
		if proc2.Process != nil {
			_ = proc2.Process.Kill()
			_, _ = proc2.Process.Wait()
		}
	}()

	done := waitForWorkflow(t, st, ag.ID, started.WorkflowID, func(w *model.WorkflowRecord) bool {
		return w.Status == model.WorkflowStatusCompleted || w.Status == model.WorkflowStatusFailed
	})
	if done.Status != model.WorkflowStatusCompleted {
		t.Fatalf("expected completed after SIGKILL restart, got %s (err=%+v)", done.Status, done.Error)
	}
	if got := toolCalls.Load(); got != 1 {
		t.Fatalf("expected mutating tool invoked strictly once across SIGKILL, got %d", got)
	}
}

func TestWorkflowParallelAndMapDeterministicReplay(t *testing.T) {
	var calls atomic.Int64
	toolSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{"branch": n})
	}))
	defer toolSrv.Close()

	dir := t.TempDir()
	st, wfEng, _, stop := makeWorkflowStack(t, dir, 30, nil)
	defer stop()
	ag := seedWorkflowTenantAndAgent(t, st, toolSrv.URL)

	rec, err := wfEng.StartWorkflow(context.Background(), ag, workflow.StartOptions{
		Code: `
const pair = await wf.parallel([
  (i, bwf) => bwf.tool("side_effect_tool", { b: 0 }),
  async (i, bwf) => {
    await bwf.sleep(100);
    return "slept-branch-1";
  }
]);
return pair;
`,
		Wait: false,
	})
	if err != nil {
		t.Fatalf("StartWorkflow: %v", err)
	}
	done := waitForWorkflow(t, st, ag.ID, rec.WorkflowID, func(w *model.WorkflowRecord) bool {
		return w.Status == model.WorkflowStatusCompleted || w.Status == model.WorkflowStatusFailed
	})
	if done.Status != model.WorkflowStatusCompleted {
		t.Fatalf("expected parallel workflow completed, got %s (err=%+v)", done.Status, done.Error)
	}
	if calls.Load() != 1 {
		t.Fatalf("parallel branch 0 re-executed after parallel park! calls=%d", calls.Load())
	}
	arr, ok := done.Result.([]any)
	if !ok || len(arr) != 2 || arr[1] != "slept-branch-1" {
		t.Fatalf("unexpected parallel result: %#v", done.Result)
	}
}

func TestWorkflowReplayDivergenceAndEpochFencing(t *testing.T) {
	dir := t.TempDir()
	st, wfEng, _, stop := makeWorkflowStack(t, dir, 30, nil)
	defer stop()
	ag := seedWorkflowTenantAndAgent(t, st, "http://127.0.0.1:9")

	// Start and park workflow on timer.
	rec, err := wfEng.StartWorkflow(context.Background(), ag, workflow.StartOptions{
		Code: `await wf.sleep(10000); return "ok";`,
		Wait: true,
	})
	if err != nil || rec.Status != model.WorkflowStatusParked {
		t.Fatalf("expected parked workflow, got (%+v, %v)", rec, err)
	}

	// Verify stale epoch CAS fails with ErrLeaseLost.
	_, err = st.UpdateWorkflowCAS(context.Background(), ag.ID, rec.WorkflowID, 999, func(w *model.WorkflowRecord) error {
		return nil
	})
	if !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("expected ErrLeaseLost on stale epoch, got %v", err)
	}

	// Inject mismatched stepCache kind at s0:sleep (stored as "bash" while code invokes wf.sleep)
	// and manually trigger resume to verify workflow_replay_divergence!
	_, err = st.UpdateWorkflowCAS(context.Background(), ag.ID, rec.WorkflowID, rec.AttemptEpoch, func(w *model.WorkflowRecord) error {
		w.StepCache["s0:sleep"] = model.WorkflowJournalEntry{
			DeliverySeq: 1,
			StepKey:     "s0:sleep",
			Kind:        "bash",
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	resumed, err := wfEng.ResumeWorkflow(context.Background(), ag.ID, rec.WorkflowID, workflow.ResumeOptions{Manual: true})
	if err != nil {
		t.Fatalf("ResumeWorkflow: %v", err)
	}
	failed := waitForWorkflow(t, st, ag.ID, resumed.WorkflowID, func(w *model.WorkflowRecord) bool {
		return w.Status == model.WorkflowStatusFailed || w.Status == model.WorkflowStatusCompleted
	})
	if failed.Status != model.WorkflowStatusFailed || failed.Error == nil || failed.Error.Code != "workflow_replay_divergence" {
		t.Fatalf("expected workflow_replay_divergence failure, got %+v", failed)
	}
}

func TestWorkflowValidateAndBudgetPauseResume(t *testing.T) {
	vOk := workflow.Validate(workflow.ValidateOptions{Code: `return await wf.sleep(10);`})
	if !vOk.Valid || len(vOk.Errors) != 0 {
		t.Fatalf("expected valid script, got %+v", vOk)
	}
	vBad := workflow.Validate(workflow.ValidateOptions{Code: `await wf.spawn("x", "y");`})
	if vBad.Valid || len(vBad.Errors) == 0 || vBad.Errors[0].Code != "unknown_wf_method" {
		t.Fatalf("expected unknown_wf_method error, got %+v", vBad)
	}
	vSyn := workflow.Validate(workflow.ValidateOptions{Code: `const x = ;`})
	if vSyn.Valid || vSyn.Errors[0].Code != "syntax_error" {
		t.Fatalf("expected syntax_error, got %+v", vSyn)
	}

	dir := t.TempDir()
	mockLLM := &fixedLLM{costPerTurn: 0.002}
	st, wfEng, _, stop := makeWorkflowStack(t, dir, 50, mockLLM)
	defer stop()
	ag := seedWorkflowTenantAndAgent(t, st, "http://127.0.0.1:9")

	budget := 0.0015
	rec, err := wfEng.StartWorkflow(context.Background(), ag, workflow.StartOptions{
		Code: `
const r1 = await wf.agent("step-one");
const r2 = await wf.agent("step-two");
return { first: r1.text, second: r2.text };
`,
		BudgetUSD:     &budget,
		PauseOnBudget: true,
		Wait:          true,
	})
	if err != nil {
		t.Fatalf("StartWorkflow: %v", err)
	}
	if rec.Status != model.WorkflowStatusIdle {
		t.Fatalf("expected status=idle on budget pause, got %s (err=%+v)", rec.Status, rec.Error)
	}
	if got := mockLLM.calls.Load(); got != 1 {
		t.Fatalf("expected 1 model call before budget pause, got %d", got)
	}

	raised := 0.05
	_, err = wfEng.ResumeWorkflow(context.Background(), ag.ID, rec.WorkflowID, workflow.ResumeOptions{
		BudgetUSD: &raised,
		Manual:    true,
	})
	if err != nil {
		t.Fatalf("ResumeWorkflow: %v", err)
	}
	done := waitForWorkflow(t, st, ag.ID, rec.WorkflowID, func(w *model.WorkflowRecord) bool {
		return w.Status == model.WorkflowStatusCompleted || w.Status == model.WorkflowStatusFailed
	})
	if done.Status != model.WorkflowStatusCompleted {
		t.Fatalf("expected completed after budget raise, got %s (err=%+v)", done.Status, done.Error)
	}
	if got := mockLLM.calls.Load(); got != 2 {
		t.Fatalf("expected step-one NOT re-run after resume; total calls=%d, want 2", got)
	}
}
