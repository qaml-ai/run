package engine_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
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
	"github.com/qaml-ai/run/go/internal/mcpclient"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/sandbox"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

type scriptedLLM struct {
	mu      sync.Mutex
	handler func(req llm.Request) llm.Response
}

func (s *scriptedLLM) Stream(_ context.Context, req llm.Request, _ func(llm.StreamEvent)) (llm.Response, error) {
	s.mu.Lock()
	h := s.handler
	s.mu.Unlock()
	resp := h(req)
	if resp.Provider == "" && resp.Usage.BilledCostUSD == nil {
		resp.Provider = "mock"
	}
	return resp, nil
}

func makeEngineStack(t *testing.T, dir string, issuer string, llmCli llm.Client) (*s3store.Store, *engine.Registry, *engine.Engine, *engine.Runner, context.CancelFunc) {
	t.Helper()
	fsObj, err := store.NewFSObjectStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	st := s3store.New(fsObj)
	_ = st.Migrate(context.Background())

	if issuer == "" {
		issuer = "http://127.0.0.1:8080/v2"
	}
	cfg := config.Config{
		StoreBackend:        "fs",
		StoreFSRoot:         dir,
		ToolIdentityIssuer:  issuer,
		AllowDevVault:       true,
		AllowLoopbackURLs:   true,
		AllowMockModels:     true,
		AllowDevFakeSandbox: true,
		DefaultModel:        "openrouter/openai/gpt-6-luna",
		LeaseTTL:            500 * time.Millisecond,
		LeaseRenewInterval:  150 * time.Millisecond,
		WorkerPollInterval:  20 * time.Millisecond,
	}
	signer, err := crypto.NewToolSigner(cfg)
	if err != nil {
		t.Fatal(err)
	}
	sb, _ := sandbox.NewFakeDriver(dir+"/ws", true)
	mcpCli := mcpclient.New(true, signer)
	mcpCli.MinPollIntervalMs = 20

	tools := engine.NewRegistry(true)
	tools.Store = st
	tools.Signer = signer
	tools.MCP = mcpCli
	tools.Sandbox = sb
	tools.WSHub = events.NewWSHub()
	engine.RegisterDefaultBuiltins(tools)

	broker := events.NewBroker()
	eng := &engine.Engine{
		Store:  st,
		LLM:    llmCli,
		Tools:  tools,
		Broker: broker,
		Cfg:    cfg,
	}
	runner := engine.NewRunner(eng, crypto.RandomID("wrk", 4), 20*time.Millisecond)
	tools.WakeFn = runner.Wake

	ctx, cancel := context.WithCancel(context.Background())
	runner.Start(ctx)
	return st, tools, eng, runner, func() {
		cancel()
		runner.WaitShutdown()
		_ = st.Close()
	}
}

func seedM2Tenant(t *testing.T, st *s3store.Store, tid string, conc int) {
	t.Helper()
	now := time.Now().UnixMilli()
	_, err := st.CreateTenant(context.Background(), store.CreateTenantParams{
		TenantID:         tid,
		Name:             "M2 Test " + tid,
		Tier:             "pro",
		BillingMode:      "prepaid",
		InitialCredits:   100,
		ConcurrencyLimit: conc,
		RateLimitRPM:     1000,
		KeyID:            "key_" + tid,
		KeyName:          "default",
		KeyPrefix:        "cr_live_" + tid + ".",
		KeyHash:          crypto.SHA256Hex("tok_" + tid),
		Now:              now,
	})
	if err != nil {
		t.Fatal(err)
	}
}

func waitRunCond(t *testing.T, st store.Store, agentID, runID string, cond func(*model.RunRecord) bool) *model.RunRecord {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		rec, err := st.GetRun(context.Background(), agentID, runID)
		if err == nil && cond(rec) {
			return rec
		}
		time.Sleep(20 * time.Millisecond)
	}
	rec, _ := st.GetRun(context.Background(), agentID, runID)
	t.Fatalf("timed out waiting for run %s condition; last=%+v", runID, rec)
	return nil
}

func TestAsyncWebhookParkAndResumeAcrossRestart(t *testing.T) {
	var hookCalls atomic.Int64
	var cbCallID string
	var cbToken string
	var cbMu sync.Mutex

	hookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hookCalls.Add(1)
		var body struct {
			ToolCallID string `json:"toolCallId"`
			Callback   struct {
				URL   string `json:"url"`
				Token string `json:"token"`
			} `json:"callback"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		cbMu.Lock()
		cbCallID = body.ToolCallID
		cbToken = body.Callback.Token
		cbMu.Unlock()
		w.WriteHeader(http.StatusAccepted)
	}))
	defer hookSrv.Close()

	llmCli := &scriptedLLM{
		handler: func(req llm.Request) llm.Response {
			last := req.Messages[len(req.Messages)-1]
			if last.Role == "tool" {
				return llm.Response{Text: "final:" + last.Text, StopReason: "stop"}
			}
			return llm.Response{
				ToolCalls: []llm.ToolCall{{
					ID:            "tc_async_1",
					Name:          "async_ci",
					ArgumentsJSON: `{"branch":"main"}`,
					Args:          map[string]any{"branch": "main"},
				}},
				StopReason: "toolUse",
			}
		},
	}

	dir := t.TempDir()
	st1, _, _, runner1, stop1 := makeEngineStack(t, dir, "", llmCli)
	stopped1 := false
	defer func() {
		if !stopped1 {
			stop1()
		}
	}()
	seedM2Tenant(t, st1, "tnt_async", 1)
	now := time.Now().UnixMilli()
	_, tokHash := crypto.MintAgentToken("tnt_async", "ag_async")
	ag, _, _ := st1.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_async", TenantID: "tnt_async", Key: "async-ag", Engine: "go-loop",
			Model: "openrouter/openai/gpt-6-luna",
			Tools: []model.CustomToolSpec{{Name: "async_ci", URL: hookSrv.URL, Async: true, Mutating: true}},
			Queue: model.QueueModeConfig{Mode: "each"}, Branch: "main", TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
	})

	run, _ := st1.CreateRun(context.Background(), model.RunRecord{
		ID: "run_async_1", AgentID: ag.ID, TenantID: ag.TenantID, Status: model.RunStatusQueued,
		Prompt: "run ci", MaxSteps: 10, Usage: model.EmptyUsage(), StartedAt: now,
	})
	runner1.Wake()

	// Wait until webhook was invoked and run parked with concurrency slot released!
	waitRunCond(t, st1, ag.ID, run.ID, func(r *model.RunRecord) bool {
		return r.ActiveParkID != nil && *r.ActiveParkID == "tc_async_1"
	})
	slotDeadline := time.Now().Add(2 * time.Second)
	for {
		active, _, _, err := st1.CountBusyAgents(context.Background(), ag.TenantID, time.Now().UnixMilli())
		if err == nil && active == 0 {
			break
		}
		if time.Now().After(slotDeadline) {
			t.Fatalf("expected concurrency slot released while parked (active=0), got active=%d err=%v", active, err)
		}
		time.Sleep(15 * time.Millisecond)
	}
	cbMu.Lock()
	if cbCallID != "tc_async_1" || cbToken == "" {
		cbMu.Unlock()
		t.Fatalf("expected valid callback token and callId, got (%q, %q)", cbCallID, cbToken)
	}
	cbMu.Unlock()

	// Sleep 1200ms while worker #1 is shut down to prove parked delay is not billed to AgentMs and survives restart.
	stop1()
	stopped1 = true
	parkSleepStart := time.Now()
	time.Sleep(1200 * time.Millisecond)
	parkedDurMs := time.Since(parkSleepStart).Milliseconds()

	st2, _, _, runner2, stop2 := makeEngineStack(t, dir, "", llmCli)
	defer stop2()

	outcome, _, err := st2.DeliverParkedSignal(context.Background(), ag.ID, "tc_async_1", ag.TenantID, run.ID, model.ParkedSignalPayload{
		OK:     true,
		Result: json.RawMessage(`{"status":"green"}`),
		At:     time.Now().UnixMilli(),
	}, time.Now().UnixMilli())
	if err != nil || outcome != "delivered" {
		t.Fatalf("DeliverParkedSignal = (%q, %v)", outcome, err)
	}
	runner2.Wake()

	done := waitRunCond(t, st2, ag.ID, run.ID, func(r *model.RunRecord) bool { return r.Status == model.RunStatusCompleted })
	if !strings.Contains(done.Text, `"status":"green"`) {
		t.Fatalf("unexpected final text: %q", done.Text)
	}
	if done.Usage.AgentMs >= parkedDurMs-200 {
		t.Fatalf("parked delay leaked into AgentMs! got %dms (parked wait was %dms)", done.Usage.AgentMs, parkedDurMs)
	}
	if hookCalls.Load() != 1 {
		t.Fatalf("webhook called %d times, want 1", hookCalls.Load())
	}
}

func TestAsyncWebhookFastCallbackBeforePark(t *testing.T) {
	var stRef *s3store.Store
	hookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			ToolCallID string `json:"toolCallId"`
			RunID      string `json:"runId"`
			AgentID    string `json:"agentId"`
			TenantID   string `json:"tenantId"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		// Deliver callback synchronously BEFORE answering 202 Accepted!
		_, _, _ = stRef.DeliverParkedSignal(context.Background(), body.AgentID, body.ToolCallID, body.TenantID, body.RunID, model.ParkedSignalPayload{
			OK:     true,
			Result: json.RawMessage(`"fast-early"`),
			At:     time.Now().UnixMilli(),
		}, time.Now().UnixMilli())
		w.WriteHeader(http.StatusAccepted)
	}))
	defer hookSrv.Close()

	llmCli := &scriptedLLM{
		handler: func(req llm.Request) llm.Response {
			last := req.Messages[len(req.Messages)-1]
			if last.Role == "tool" {
				return llm.Response{Text: "got:" + last.Text, StopReason: "stop"}
			}
			return llm.Response{
				ToolCalls:  []llm.ToolCall{{ID: "tc_fast", Name: "async_fast", ArgumentsJSON: `{}`}},
				StopReason: "toolUse",
			}
		},
	}

	dir := t.TempDir()
	st, _, _, runner, stop := makeEngineStack(t, dir, "", llmCli)
	defer stop()
	stRef = st
	seedM2Tenant(t, st, "tnt_fast", 2)
	now := time.Now().UnixMilli()
	_, tokHash := crypto.MintAgentToken("tnt_fast", "ag_fast")
	ag, _, _ := st.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_fast", TenantID: "tnt_fast", Key: "fast-ag", Engine: "go-loop",
			Model: "openrouter/openai/gpt-6-luna",
			Tools: []model.CustomToolSpec{{Name: "async_fast", URL: hookSrv.URL, Async: true}},
			Queue: model.QueueModeConfig{Mode: "each"}, Branch: "main", TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
	})
	run, _ := st.CreateRun(context.Background(), model.RunRecord{
		ID: "run_fast", AgentID: ag.ID, TenantID: ag.TenantID, Status: model.RunStatusQueued,
		Prompt: "go", MaxSteps: 10, Usage: model.EmptyUsage(), StartedAt: now,
	})
	runner.Wake()

	done := waitRunCond(t, st, ag.ID, run.ID, func(r *model.RunRecord) bool { return r.Status == model.RunStatusCompleted })
	if done.Text != "got:fast-early" {
		t.Fatalf("unexpected text: %q", done.Text)
	}
}

func TestAskHumanAndClientToolParkResumeAcrossRestart(t *testing.T) {
	llmCli := &scriptedLLM{
		handler: func(req llm.Request) llm.Response {
			last := req.Messages[len(req.Messages)-1]
			if last.Role == "tool" {
				return llm.Response{Text: fmt.Sprintf("answer:%s:err=%v", last.Text, last.IsError), StopReason: "stop"}
			}
			if strings.Contains(last.Text, "errclient") {
				return llm.Response{
					ToolCalls:  []llm.ToolCall{{ID: "tc_cli", Name: "local_btn", ArgumentsJSON: `{}`}},
					StopReason: "toolUse",
				}
			}
			return llm.Response{
				ToolCalls:  []llm.ToolCall{{ID: "tc_hum", Name: "ask_human", ArgumentsJSON: `{"question":"What env?"}`}},
				StopReason: "toolUse",
			}
		},
	}

	dir := t.TempDir()
	st1, _, _, runner1, stop1 := makeEngineStack(t, dir, "", llmCli)
	seedM2Tenant(t, st1, "tnt_hum", 1)
	now := time.Now().UnixMilli()
	_, tokHash := crypto.MintAgentToken("tnt_hum", "ag_hum")
	ag, _, _ := st1.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_hum", TenantID: "tnt_hum", Key: "hum-ag", Engine: "go-loop",
			Model:    "openrouter/openai/gpt-6-luna",
			Builtins: []string{"human"},
			Tools:    []model.CustomToolSpec{{Name: "local_btn", Client: true}},
			Queue:    model.QueueModeConfig{Mode: "each"}, Branch: "main", TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
	})

	run1, _ := st1.CreateRun(context.Background(), model.RunRecord{
		ID: "run_hum", AgentID: ag.ID, TenantID: ag.TenantID, Status: model.RunStatusQueued,
		Prompt: "deploy", MaxSteps: 10, Usage: model.EmptyUsage(), StartedAt: now,
	})
	runner1.Wake()

	parked := waitRunCond(t, st1, ag.ID, run1.ID, func(r *model.RunRecord) bool {
		return r.Status == model.RunStatusInputRequired && len(r.Inputs) == 1
	})
	slotDeadline := time.Now().Add(2 * time.Second)
	for {
		active, _, _, err := st1.CountBusyAgents(context.Background(), ag.TenantID, time.Now().UnixMilli())
		if err == nil && active == 0 {
			break
		}
		if time.Now().After(slotDeadline) {
			t.Fatalf("expected slot released on input_required, got active=%d (err=%v)", active, err)
		}
		time.Sleep(15 * time.Millisecond)
	}
	inpID := parked.Inputs[0].ID

	// Restart worker and respond to input.
	stop1()
	st2, _, _, runner2, stop2 := makeEngineStack(t, dir, "", llmCli)
	defer stop2()

	if _, err := st2.RespondToInput(context.Background(), ag.ID, inpID, store.RespondInputParams{
		Answer: "staging", Actor: "user1", Now: time.Now().UnixMilli(),
	}); err != nil {
		t.Fatalf("RespondToInput: %v", err)
	}
	runner2.Wake()

	done1 := waitRunCond(t, st2, ag.ID, run1.ID, func(r *model.RunRecord) bool { return r.Status == model.RunStatusCompleted })
	if done1.Text != "answer:staging:err=false" {
		t.Fatalf("unexpected ask_human result text: %q", done1.Text)
	}

	// Verify client tool `is_error: true` payload propagates cleanly.
	run2, _ := st2.CreateRun(context.Background(), model.RunRecord{
		ID: "run_cli", AgentID: ag.ID, TenantID: ag.TenantID, Status: model.RunStatusQueued,
		Prompt: "errclient", MaxSteps: 10, Usage: model.EmptyUsage(), StartedAt: time.Now().UnixMilli(),
	})
	runner2.Wake()
	parked2 := waitRunCond(t, st2, ag.ID, run2.ID, func(r *model.RunRecord) bool {
		return r.Status == model.RunStatusInputRequired && len(r.Inputs) == 1
	})
	if _, err := st2.RespondToInput(context.Background(), ag.ID, parked2.Inputs[0].ID, store.RespondInputParams{
		Answer: map[string]any{"is_error": true, "error": "button broken"}, Actor: "ui", Now: time.Now().UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	runner2.Wake()
	done2 := waitRunCond(t, st2, ag.ID, run2.ID, func(r *model.RunRecord) bool { return r.Status == model.RunStatusCompleted })
	if done2.Text != "answer:button broken:err=true" {
		t.Fatalf("unexpected client tool error propagation: %q", done2.Text)
	}
}

func TestDelegateChildRunParkAndNoZeroSpendLimit(t *testing.T) {
	llmCli := &scriptedLLM{
		handler: func(req llm.Request) llm.Response {
			last := req.Messages[len(req.Messages)-1]
			if last.Role == "tool" {
				var out []string
				for _, m := range req.Messages {
					if m.Role == "tool" {
						out = append(out, m.Text)
					}
				}
				return llm.Response{Text: "parent-done:" + strings.Join(out, "|"), StopReason: "stop"}
			}
			if strings.HasPrefix(last.Text, "child-task:") {
				return llm.Response{Text: "did:" + last.Text, StopReason: "stop"}
			}
			return llm.Response{
				ToolCalls: []llm.ToolCall{
					{ID: "tc_d1", Name: "delegate", Args: map[string]any{"agentKey": "worker-a", "prompt": "child-task:A"}},
					{ID: "tc_d2", Name: "delegate", Args: map[string]any{"agentKey": "worker-b", "prompt": "child-task:B"}},
				},
				StopReason: "toolUse",
			}
		},
	}

	dir := t.TempDir()
	st, _, _, runner, stop := makeEngineStack(t, dir, "", llmCli)
	defer stop()
	seedM2Tenant(t, st, "tnt_del", 4)
	now := time.Now().UnixMilli()
	_, tokHash := crypto.MintAgentToken("tnt_del", "ag_parent")
	parentLim := 2.0
	ag, _, _ := st.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_parent", TenantID: "tnt_del", Key: "parent-ag", Engine: "go-loop",
			Model: "openrouter/openai/gpt-6-luna", Builtins: []string{"delegate"},
			SpendLimitUSD: parentLim, Queue: model.QueueModeConfig{Mode: "each"}, Branch: "main",
			TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
	})

	run, _ := st.CreateRun(context.Background(), model.RunRecord{
		ID: "run_parent", AgentID: ag.ID, TenantID: ag.TenantID, Status: model.RunStatusQueued,
		Prompt: "coordinate", MaxSteps: 10, SpendLimitUSD: &parentLim, Usage: model.EmptyUsage(), StartedAt: now,
	})
	runner.Wake()

	done := waitRunCond(t, st, ag.ID, run.ID, func(r *model.RunRecord) bool { return r.Status == model.RunStatusCompleted })
	if !strings.Contains(done.Text, "did:child-task:A") || !strings.Contains(done.Text, "did:child-task:B") {
		t.Fatalf("unexpected delegated output: %q", done.Text)
	}
	for _, childKey := range []string{"worker-a", "worker-b"} {
		cag, cErr := st.GetAgent(context.Background(), ag.TenantID, childKey)
		if cErr != nil {
			t.Fatalf("expected child agent %s: %v", childKey, cErr)
		}
		_, runs, _ := st.ListRuns(context.Background(), cag.ID, 5)
		if len(runs) != 1 || runs[0].Status != model.RunStatusCompleted {
			t.Fatalf("expected completed child run on %s, got %+v", childKey, runs)
		}
		if runs[0].SpendLimitUSD == nil || *runs[0].SpendLimitUSD <= 0 {
			t.Fatalf("expected positive child spendLimitUsd (no $0 start limit), got %v", runs[0].SpendLimitUSD)
		}
	}
}

func TestMCPTaskPollingAndElicitationAcrossRestart(t *testing.T) {
	var mu sync.Mutex
	taskStage := "working"
	var gotElicitationVal string

	mcpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     any            `json:"id"`
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		reply := func(res any) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": res})
		}
		switch req.Method {
		case "initialize":
			reply(map[string]any{
				"protocolVersion": mcpclient.ProtocolVersion20260728,
				"capabilities":    map[string]any{"tasks": map[string]any{"requests": map[string]any{"tools": map[string]any{"call": map[string]any{}}}}},
			})
		case "tools/list":
			reply(map[string]any{
				"tools": []map[string]any{{
					"name": "deploy_prod", "description": "deploy", "inputSchema": map[string]any{"type": "object"},
					"execution": map[string]any{"taskSupport": "required"},
				}},
			})
		case "tools/call":
			reply(map[string]any{"task": map[string]any{"taskId": "mt_1", "status": "working", "pollIntervalMs": 25}})
		case "tasks/get":
			mu.Lock()
			st := taskStage
			ans := gotElicitationVal
			mu.Unlock()
			switch st {
			case "working":
				reply(map[string]any{"taskId": "mt_1", "status": "working", "pollIntervalMs": 25})
			case "input_required":
				reply(map[string]any{
					"taskId": "mt_1", "status": "input_required",
					"inputRequests": map[string]any{
						"confirm": map[string]any{
							"method": "elicitation/create",
							"params": map[string]any{"mode": "form", "message": "Token?", "requestedSchema": map[string]any{"type": "object"}},
						},
					},
				})
			case "completed":
				reply(map[string]any{
					"taskId": "mt_1", "status": "completed",
					"result": map[string]any{"content": []map[string]any{{"type": "text", "text": "deployed:" + ans}}},
				})
			}
		case "tasks/update":
			mu.Lock()
			gotElicitationVal = "accepted"
			taskStage = "completed"
			mu.Unlock()
			reply(map[string]any{"taskId": "mt_1", "status": "working"})
		}
	}))
	defer mcpSrv.Close()

	llmCli := &scriptedLLM{
		handler: func(req llm.Request) llm.Response {
			last := req.Messages[len(req.Messages)-1]
			if last.Role == "tool" {
				return llm.Response{Text: "mcp:" + last.Text, StopReason: "stop"}
			}
			return llm.Response{
				ToolCalls:  []llm.ToolCall{{ID: "tc_mcp", Name: "ops__deploy_prod", Args: map[string]any{}}},
				StopReason: "toolUse",
			}
		},
	}

	dir := t.TempDir()
	st1, tools1, _, runner1, stop1 := makeEngineStack(t, dir, "", llmCli)
	seedM2Tenant(t, st1, "tnt_mcp", 2)
	now := time.Now().UnixMilli()
	_, tokHash := crypto.MintAgentToken("tnt_mcp", "ag_mcp")
	ag, _, _ := st1.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_mcp", TenantID: "tnt_mcp", Key: "mcp-ag", Engine: "go-loop",
			Model: "openrouter/openai/gpt-6-luna",
			MCPServers: []model.McpServerSpec{{
				Name:          "ops",
				URL:           mcpSrv.URL,
				MutatingTools: []string{"deploy_prod"},
			}},
			Queue: model.QueueModeConfig{Mode: "each"}, Branch: "main", TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
	})
	if pol := tools1.ReplayPolicy(ag, "ops__deploy_prod"); pol != "unsafe" {
		t.Fatalf("expected owner MutatingTools override unsafe, got %q", pol)
	}

	run, _ := st1.CreateRun(context.Background(), model.RunRecord{
		ID: "run_mcp", AgentID: ag.ID, TenantID: ag.TenantID, Status: model.RunStatusQueued,
		Prompt: "deploy prod", MaxSteps: 10, Usage: model.EmptyUsage(), StartedAt: now,
	})
	runner1.Wake()

	// Wait until MCP task parked while still working.
	waitRunCond(t, st1, ag.ID, run.ID, func(r *model.RunRecord) bool {
		return r.ActiveParkID != nil && *r.ActiveParkID == "tc_mcp"
	})

	// Restart worker #1 and transition remote MCP server to input_required!
	stop1()
	mu.Lock()
	taskStage = "input_required"
	mu.Unlock()

	st2, tools2, _, runner2, stop2 := makeEngineStack(t, dir, "", llmCli)
	defer stop2()

	// Wait for input_required Wait.InputID to populate on ParkedWait after poll.
	var inpID string
	deadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(deadline) {
		w, gErr := st2.GetParkedWait(context.Background(), ag.ID, "tc_mcp")
		if gErr == nil && w.InputID != "" {
			inpID = w.InputID
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if inpID == "" {
		t.Fatal("expected MCP task poll across restart to transition wait to input_required with InputID")
	}

	// Simulate fulfilling elicitation via UpdateTask & resuming poll.
	if _, err := tools2.MCP.UpdateTask(context.Background(), ag, ag.MCPServers[0], "", "mt_1", "confirm", "accept", map[string]any{"tok": "yes"}); err != nil {
		t.Fatal(err)
	}
	// Poll completes task and resumes run!
	trDone, err := tools2.MCP.GetTask(context.Background(), ag, ag.MCPServers[0], "", "mt_1")
	if err != nil || trDone.Status != "completed" {
		t.Fatalf("expected MCP task completed, got (%+v, %v)", trDone, err)
	}
	resJSON, _ := json.Marshal(trDone.ResultText)
	_, _, _ = st2.DeliverParkedSignal(context.Background(), ag.ID, "tc_mcp", ag.TenantID, run.ID, model.ParkedSignalPayload{
		OK: true, Result: resJSON, At: time.Now().UnixMilli(),
	}, time.Now().UnixMilli())
	runner2.Wake()

	done := waitRunCond(t, st2, ag.ID, run.ID, func(r *model.RunRecord) bool { return r.Status == model.RunStatusCompleted })
	if done.Text != "mcp:deployed:accepted" {
		t.Fatalf("unexpected MCP task run text: %q", done.Text)
	}
}

func TestIntervalScheduleFiresOnceAcrossRestart(t *testing.T) {
	var runsCount atomic.Int64
	llmCli := &scriptedLLM{
		handler: func(req llm.Request) llm.Response {
			n := runsCount.Add(1)
			return llm.Response{Text: fmt.Sprintf("sched-run-%d:%s", n, req.Messages[len(req.Messages)-1].Text), StopReason: "stop"}
		},
	}

	dir := t.TempDir()
	st1, _, _, _, stop1 := makeEngineStack(t, dir, "", llmCli)
	seedM2Tenant(t, st1, "tnt_sch", 2)
	now := time.Now().UnixMilli()
	_, tokHash := crypto.MintAgentToken("tnt_sch", "ag_sch")
	ag, _, _ := st1.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_sch", TenantID: "tnt_sch", Key: "sch-ag", Engine: "go-loop",
			Model: "openrouter/openai/gpt-6-luna", Queue: model.QueueModeConfig{Mode: "each"},
			Branch: "main", TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
	})

	interval := 60
	initialDue := now + 120
	if _, err := st1.UpsertSchedule(context.Background(), model.ScheduleRecord{
		ID:              "sch_1",
		AgentID:         ag.ID,
		TenantID:        ag.TenantID,
		IntervalSeconds: &interval,
		Prompt:          "ping-cron",
		NextDueAt:       initialDue,
		Enabled:         true,
	}, now); err != nil {
		t.Fatal(err)
	}

	// Shut down worker #1 BEFORE due timestamp; boot worker #2!
	stop1()
	st2, _, _, _, stop2 := makeEngineStack(t, dir, "", llmCli)
	defer stop2()

	deadline := time.Now().Add(5 * time.Second)
	var firedRun *model.RunRecord
	for time.Now().Before(deadline) {
		_, runs, _ := st2.ListRuns(context.Background(), ag.ID, 10)
		if len(runs) > 0 && runs[0].Status == model.RunStatusCompleted {
			r := runs[0]
			firedRun = &r
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if firedRun == nil {
		t.Fatal("scheduled run did not fire and complete after worker restart")
	}
	if runsCount.Load() != 1 {
		t.Fatalf("expected schedule to fire strictly once, got %d", runsCount.Load())
	}
	updatedSch, err := st2.GetSchedule(context.Background(), ag.ID, "sch_1")
	if err != nil || updatedSch.NextDueAt <= initialDue {
		t.Fatalf("expected NextDueAt to advance past %d, got %+v (err=%v)", initialDue, updatedSch, err)
	}
}
