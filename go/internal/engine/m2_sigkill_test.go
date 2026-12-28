package engine_test

import (
	"context"
	"encoding/json"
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
	"syscall"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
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

// TestM2WorkerHelperProcess runs an independent OS worker process for cross-process M2 SIGKILL tests.
func TestM2WorkerHelperProcess(t *testing.T) {
	if os.Getenv("CAMELRUN_M2_SIGKILL_HELPER") != "1" {
		return
	}
	storeDir := os.Getenv("CAMELRUN_TEST_STORE_DIR")
	modelURL := os.Getenv("CAMELRUN_TEST_MODEL_URL")
	workerID := os.Getenv("CAMELRUN_TEST_WORKER_ID")
	leaseMs, _ := strconv.Atoi(os.Getenv("CAMELRUN_TEST_LEASE_TTL_MS"))
	if leaseMs <= 0 {
		leaseMs = 500
	}

	fsObj, err := store.NewFSObjectStore(storeDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "open fs store: %v\n", err)
		os.Exit(2)
	}
	st := s3store.New(fsObj)
	defer st.Close()

	cfg := config.Config{
		StoreBackend:            "fs",
		StoreFSRoot:             storeDir,
		ToolIdentityIssuer:      "http://127.0.0.1:8080/v2",
		AllowDevVault:           true,
		DefaultModel:            "openrouter/openai/gpt-6-luna",
		OpenRouterAPIKey:        "sk-or-test",
		OpenRouterBaseURL:       modelURL,
		OpenRouterPricesURL:     modelURL + "/models",
		OpenRouterGenerationURL: modelURL + "/generation",
		SandboxDriver:           "fake",
		AllowDevFakeSandbox:     true,
		AllowMockModels:         true,
		AllowLoopbackURLs:       true,
		LeaseTTL:                time.Duration(leaseMs) * time.Millisecond,
		LeaseRenewInterval:      max(40*time.Millisecond, time.Duration(leaseMs/3)*time.Millisecond),
		WorkerPollInterval:      20 * time.Millisecond,
	}
	vault, _ := crypto.NewVaultKeys("", "", "current", true)
	signer, err := crypto.NewToolSigner(cfg)
	if err != nil {
		fmt.Fprintf(os.Stderr, "signer: %v\n", err)
		os.Exit(2)
	}
	sb, _ := sandbox.NewFakeDriver(storeDir+"/ws", true)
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
	llmClient := &llm.RouterClient{Cfg: cfg, Store: st, Vault: vault}
	eng := &engine.Engine{
		Store:            st,
		LLM:              llmClient,
		Tools:            tools,
		Broker:           broker,
		Cfg:              cfg,
		OpenRouterPrices: llm.NewOpenRouterPriceTable(cfg.OpenRouterPricesURL, nil, nil),
	}
	runner := engine.NewRunner(eng, workerID, 20*time.Millisecond)
	tools.WakeFn = runner.Wake
	runner.Start(context.Background())

	select {}
}

func spawnM2HelperWorker(t *testing.T, storeDir, modelURL, workerID string, leaseTTLMs int) *exec.Cmd {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestM2WorkerHelperProcess$")
	cmd.Env = append(os.Environ(),
		"CAMELRUN_M2_SIGKILL_HELPER=1",
		"CAMELRUN_TEST_STORE_DIR="+storeDir,
		"CAMELRUN_TEST_MODEL_URL="+modelURL,
		"CAMELRUN_TEST_WORKER_ID="+workerID,
		fmt.Sprintf("CAMELRUN_TEST_LEASE_TTL_MS=%d", leaseTTLMs),
	)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatalf("spawn M2 helper worker %s: %v", workerID, err)
	}
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
			_, _ = cmd.Process.Wait()
		}
	})
	return cmd
}

func sigkillProcess(t *testing.T, cmd *exec.Cmd) {
	t.Helper()
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Signal(syscall.SIGKILL)
		_, _ = cmd.Process.Wait()
	}
}

func openTestFSStore(t *testing.T, dir string) *s3store.Store {
	t.Helper()
	fsObj, err := store.NewFSObjectStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	st := s3store.New(fsObj)
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatal(err)
	}
	return st
}

func TestM2RealSIGKILLWebhookParkAndCallback(t *testing.T) {
	var hookCalls atomic.Int64
	hookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hookCalls.Add(1)
		w.WriteHeader(http.StatusAccepted)
	}))
	defer hookSrv.Close()

	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, body map[string]any, w http.ResponseWriter, fl http.Flusher) {
		msgs, _ := body["messages"].([]any)
		last := msgs[len(msgs)-1].(map[string]any)
		if last["role"] == "tool" {
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      "gen_wh2",
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "wh-done:" + last["content"].(string)}}},
				"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
			})
			llm.WriteSSEDone(w, fl)
			return
		}
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id": "gen_wh1",
			"choices": []map[string]any{{
				"finish_reason": "tool_calls",
				"delta": map[string]any{
					"tool_calls": []map[string]any{{
						"index": 0, "id": "tc_sig_hook", "type": "function",
						"function": map[string]any{"name": "async_hook", "arguments": `{"x":1}`},
					}},
				},
			}},
			"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	dir := t.TempDir()
	st := openTestFSStore(t, dir)
	seedM2Tenant(t, st, "tnt_sk_wh", 2)
	now := time.Now().UnixMilli()
	_, tokHash := crypto.MintAgentToken("tnt_sk_wh", "ag_sk_wh")
	_, _, _ = st.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_sk_wh", TenantID: "tnt_sk_wh", Key: "sk-wh", Engine: "go-loop",
			Model: "openrouter/openai/gpt-6-luna",
			Tools: []model.CustomToolSpec{{Name: "async_hook", URL: hookSrv.URL, Async: true, Mutating: true}},
			Queue: model.QueueModeConfig{Mode: "each"}, Branch: "main", TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
	})
	_, _ = st.CreateRun(context.Background(), model.RunRecord{
		ID: "run_sk_wh", AgentID: "ag_sk_wh", TenantID: "tnt_sk_wh", Status: model.RunStatusQueued,
		Prompt: "go", MaxSteps: 10, Usage: model.EmptyUsage(), StartedAt: now,
	})

	w1 := spawnM2HelperWorker(t, dir, modelSrv.Server.URL, "wrk-wh-1", 400)
	waitRunCond(t, st, "ag_sk_wh", "run_sk_wh", func(r *model.RunRecord) bool {
		return r.ActiveParkID != nil && *r.ActiveParkID == "tc_sig_hook"
	})
	sigkillProcess(t, w1)

	_, _, err := st.DeliverParkedSignal(context.Background(), "ag_sk_wh", "tc_sig_hook", "tnt_sk_wh", "run_sk_wh", model.ParkedSignalPayload{
		OK: true, Result: json.RawMessage(`{"ci":"green"}`), At: time.Now().UnixMilli(),
	}, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}

	w2 := spawnM2HelperWorker(t, dir, modelSrv.Server.URL, "wrk-wh-2", 400)
	done := waitRunCond(t, st, "ag_sk_wh", "run_sk_wh", func(r *model.RunRecord) bool {
		return r.Status == model.RunStatusCompleted
	})
	sigkillProcess(t, w2)

	if !strings.Contains(done.Text, "wh-done:") || !strings.Contains(done.Text, "green") {
		t.Fatalf("unexpected webhook SIGKILL run result: %q", done.Text)
	}
	if hookCalls.Load() != 1 {
		t.Fatalf("expected async webhook invoked strictly once across SIGKILL, got %d", hookCalls.Load())
	}
}

func TestM2RealSIGKILLAskHumanPark(t *testing.T) {
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, body map[string]any, w http.ResponseWriter, fl http.Flusher) {
		msgs, _ := body["messages"].([]any)
		last := msgs[len(msgs)-1].(map[string]any)
		if last["role"] == "tool" {
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      "gen_hum2",
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "hum:" + last["content"].(string)}}},
				"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
			})
			llm.WriteSSEDone(w, fl)
			return
		}
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id": "gen_hum1",
			"choices": []map[string]any{{
				"finish_reason": "tool_calls",
				"delta": map[string]any{
					"tool_calls": []map[string]any{{
						"index": 0, "id": "tc_sig_hum", "type": "function",
						"function": map[string]any{"name": "ask_human", "arguments": `{"question":"Approve deploy?"}`},
					}},
				},
			}},
			"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	dir := t.TempDir()
	st := openTestFSStore(t, dir)
	seedM2Tenant(t, st, "tnt_sk_hum", 2)
	now := time.Now().UnixMilli()
	_, tokHash := crypto.MintAgentToken("tnt_sk_hum", "ag_sk_hum")
	_, _, _ = st.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_sk_hum", TenantID: "tnt_sk_hum", Key: "sk-hum", Engine: "go-loop",
			Model: "openrouter/openai/gpt-6-luna", Builtins: []string{"human"},
			Queue: model.QueueModeConfig{Mode: "each"}, Branch: "main", TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
	})
	_, _ = st.CreateRun(context.Background(), model.RunRecord{
		ID: "run_sk_hum", AgentID: "ag_sk_hum", TenantID: "tnt_sk_hum", Status: model.RunStatusQueued,
		Prompt: "ask me", MaxSteps: 10, Usage: model.EmptyUsage(), StartedAt: now,
	})

	w1 := spawnM2HelperWorker(t, dir, modelSrv.Server.URL, "wrk-hum-1", 400)
	parked := waitRunCond(t, st, "ag_sk_hum", "run_sk_hum", func(r *model.RunRecord) bool {
		return r.Status == model.RunStatusInputRequired && len(r.Inputs) > 0
	})
	sigkillProcess(t, w1)

	if _, err := st.RespondToInput(context.Background(), "ag_sk_hum", parked.Inputs[0].ID, store.RespondInputParams{
		Answer: "ship-it", Actor: "human", Now: time.Now().UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}

	w2 := spawnM2HelperWorker(t, dir, modelSrv.Server.URL, "wrk-hum-2", 400)
	done := waitRunCond(t, st, "ag_sk_hum", "run_sk_hum", func(r *model.RunRecord) bool {
		return r.Status == model.RunStatusCompleted
	})
	sigkillProcess(t, w2)

	if done.Text != "hum:ship-it" {
		t.Fatalf("unexpected ask_human SIGKILL result: %q", done.Text)
	}
}

func TestM2RealSIGKILLDelegatePark(t *testing.T) {
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, body map[string]any, w http.ResponseWriter, fl http.Flusher) {
		msgs, _ := body["messages"].([]any)
		last := msgs[len(msgs)-1].(map[string]any)
		if last["role"] == "tool" {
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      "gen_del_p2",
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "del-done:" + last["content"].(string)}}},
				"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
			})
			llm.WriteSSEDone(w, fl)
			return
		}
		if txt, _ := last["content"].(string); strings.Contains(txt, "child-task") {
			// Hold child slightly so parent parks cleanly before SIGKILL!
			time.Sleep(150 * time.Millisecond)
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      "gen_del_c1",
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "child-ok"}}},
				"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
			})
			llm.WriteSSEDone(w, fl)
			return
		}
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id": "gen_del_p1",
			"choices": []map[string]any{{
				"finish_reason": "tool_calls",
				"delta": map[string]any{
					"tool_calls": []map[string]any{{
						"index": 0, "id": "tc_sig_del", "type": "function",
						"function": map[string]any{"name": "delegate", "arguments": `{"agentKey":"sk-child","prompt":"child-task"}`},
					}},
				},
			}},
			"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	dir := t.TempDir()
	st := openTestFSStore(t, dir)
	seedM2Tenant(t, st, "tnt_sk_del", 2)
	now := time.Now().UnixMilli()
	_, thP := crypto.MintAgentToken("tnt_sk_del", "ag_sk_par")
	_, _, _ = st.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_sk_par", TenantID: "tnt_sk_del", Key: "sk-parent", Engine: "go-loop",
			Model: "openrouter/openai/gpt-6-luna", Builtins: []string{"delegate"},
			Queue: model.QueueModeConfig{Mode: "each"}, Branch: "main", TokenHash: thP, CreatedAt: now, UpdatedAt: now,
		},
	})
	_, thC := crypto.MintAgentToken("tnt_sk_del", "ag_sk_chi")
	_, _, _ = st.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_sk_chi", TenantID: "tnt_sk_del", Key: "sk-child", Engine: "go-loop",
			Model: "openrouter/openai/gpt-6-luna",
			Queue: model.QueueModeConfig{Mode: "each"}, Branch: "main", TokenHash: thC, CreatedAt: now, UpdatedAt: now,
		},
	})
	_, _ = st.CreateRun(context.Background(), model.RunRecord{
		ID: "run_sk_par", AgentID: "ag_sk_par", TenantID: "tnt_sk_del", Status: model.RunStatusQueued,
		Prompt: "delegate please", MaxSteps: 10, Usage: model.EmptyUsage(), StartedAt: now,
	})

	w1 := spawnM2HelperWorker(t, dir, modelSrv.Server.URL, "wrk-del-1", 400)
	waitRunCond(t, st, "ag_sk_par", "run_sk_par", func(r *model.RunRecord) bool {
		return r.ActiveParkID != nil && *r.ActiveParkID == "tc_sig_del"
	})
	sigkillProcess(t, w1)

	w2 := spawnM2HelperWorker(t, dir, modelSrv.Server.URL, "wrk-del-2", 400)
	done := waitRunCond(t, st, "ag_sk_par", "run_sk_par", func(r *model.RunRecord) bool {
		return r.Status == model.RunStatusCompleted
	})
	sigkillProcess(t, w2)

	if !strings.Contains(done.Text, "del-done:") || !strings.Contains(done.Text, "child-ok") {
		t.Fatalf("unexpected delegate SIGKILL result: %q", done.Text)
	}
}

func TestM2RealSIGKILLMCPTaskPollAndElicitation(t *testing.T) {
	var mu sync.Mutex
	taskStage := "working"
	mcpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     any    `json:"id"`
			Method string `json:"method"`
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
			reply(map[string]any{"task": map[string]any{"taskId": "mt_sk_1", "status": "working", "pollIntervalMs": 25}})
		case "tasks/get":
			mu.Lock()
			st := taskStage
			mu.Unlock()
			switch st {
			case "working":
				reply(map[string]any{"taskId": "mt_sk_1", "status": "working", "pollIntervalMs": 25})
			case "input_required":
				reply(map[string]any{
					"taskId": "mt_sk_1", "status": "input_required",
					"inputRequests": map[string]any{
						"confirm": map[string]any{
							"method": "elicitation/create",
							"params": map[string]any{"mode": "form", "message": "Token?", "requestedSchema": map[string]any{"type": "object"}},
						},
					},
				})
			case "completed":
				reply(map[string]any{
					"taskId": "mt_sk_1", "status": "completed",
					"result": map[string]any{"content": []map[string]any{{"type": "text", "text": "mcp-deployed-ok"}}},
				})
			}
		case "tasks/update":
			mu.Lock()
			taskStage = "completed"
			mu.Unlock()
			reply(map[string]any{"taskId": "mt_sk_1", "status": "working"})
		}
	}))
	defer mcpSrv.Close()

	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, body map[string]any, w http.ResponseWriter, fl http.Flusher) {
		msgs, _ := body["messages"].([]any)
		last := msgs[len(msgs)-1].(map[string]any)
		if last["role"] == "tool" {
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      "gen_mcp2",
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "mcp-res:" + last["content"].(string)}}},
				"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
			})
			llm.WriteSSEDone(w, fl)
			return
		}
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id": "gen_mcp1",
			"choices": []map[string]any{{
				"finish_reason": "tool_calls",
				"delta": map[string]any{
					"tool_calls": []map[string]any{{
						"index": 0, "id": "tc_sk_mcp", "type": "function",
						"function": map[string]any{"name": "ops__deploy_prod", "arguments": `{}`},
					}},
				},
			}},
			"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	dir := t.TempDir()
	st := openTestFSStore(t, dir)
	seedM2Tenant(t, st, "tnt_sk_mcp", 2)
	now := time.Now().UnixMilli()
	_, tokHash := crypto.MintAgentToken("tnt_sk_mcp", "ag_sk_mcp")
	ag, _, _ := st.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_sk_mcp", TenantID: "tnt_sk_mcp", Key: "sk-mcp", Engine: "go-loop",
			Model:      "openrouter/openai/gpt-6-luna",
			MCPServers: []model.McpServerSpec{{Name: "ops", URL: mcpSrv.URL, MutatingTools: []string{"deploy_prod"}}},
			Queue:      model.QueueModeConfig{Mode: "each"}, Branch: "main", TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
	})
	_, _ = st.CreateRun(context.Background(), model.RunRecord{
		ID: "run_sk_mcp", AgentID: ag.ID, TenantID: ag.TenantID, Status: model.RunStatusQueued,
		Prompt: "deploy", MaxSteps: 10, Usage: model.EmptyUsage(), StartedAt: now,
	})

	w1 := spawnM2HelperWorker(t, dir, modelSrv.Server.URL, "wrk-mcp-1", 400)
	waitRunCond(t, st, ag.ID, "run_sk_mcp", func(r *model.RunRecord) bool {
		return r.ActiveParkID != nil && *r.ActiveParkID == "tc_sk_mcp"
	})
	sigkillProcess(t, w1)

	mu.Lock()
	taskStage = "input_required"
	mu.Unlock()

	w2 := spawnM2HelperWorker(t, dir, modelSrv.Server.URL, "wrk-mcp-2", 400)
	deadline := time.Now().Add(6 * time.Second)
	var inpID string
	for time.Now().Before(deadline) {
		pw, err := st.GetParkedWait(context.Background(), ag.ID, "tc_sk_mcp")
		if err == nil && pw.InputID != "" {
			inpID = pw.InputID
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if inpID == "" {
		sigkillProcess(t, w2)
		t.Fatal("expected MCP poll after SIGKILL to transition wait to input_required")
	}
	sigkillProcess(t, w2)

	// Answer elicitation and start worker #3 to drive completion cleanly after second SIGKILL.
	mcpCli := mcpclient.New(true, nil)
	if _, err := mcpCli.UpdateTask(context.Background(), ag, ag.MCPServers[0], "", "mt_sk_1", "confirm", "accept", map[string]any{"ok": true}); err != nil {
		t.Fatal(err)
	}
	resJSON, _ := json.Marshal("mcp-deployed-ok")
	if _, _, err := st.DeliverParkedSignal(context.Background(), ag.ID, "tc_sk_mcp", ag.TenantID, "run_sk_mcp", model.ParkedSignalPayload{
		OK: true, Result: resJSON, At: time.Now().UnixMilli(),
	}, time.Now().UnixMilli()); err != nil {
		t.Fatal(err)
	}

	w3 := spawnM2HelperWorker(t, dir, modelSrv.Server.URL, "wrk-mcp-3", 400)
	done := waitRunCond(t, st, ag.ID, "run_sk_mcp", func(r *model.RunRecord) bool {
		return r.Status == model.RunStatusCompleted
	})
	sigkillProcess(t, w3)

	if !strings.Contains(done.Text, "mcp-deployed-ok") {
		t.Fatalf("unexpected MCP SIGKILL result: %q", done.Text)
	}
}

func TestM2RealSIGKILLIntervalSchedule(t *testing.T) {
	var llmCalls atomic.Int64
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, _ map[string]any, w http.ResponseWriter, fl http.Flusher) {
		n := llmCalls.Add(1)
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id":      fmt.Sprintf("gen_sch_%d", n),
			"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": fmt.Sprintf("cron-%d", n)}}},
			"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	dir := t.TempDir()
	st := openTestFSStore(t, dir)
	seedM2Tenant(t, st, "tnt_sk_sch", 2)
	now := time.Now().UnixMilli()
	_, tokHash := crypto.MintAgentToken("tnt_sk_sch", "ag_sk_sch")
	_, _, _ = st.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_sk_sch", TenantID: "tnt_sk_sch", Key: "sk-sch", Engine: "go-loop",
			Model: "openrouter/openai/gpt-6-luna", Queue: model.QueueModeConfig{Mode: "each"},
			Branch: "main", TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
	})
	intervalSec := 1
	due1 := now + 100
	if _, err := st.UpsertSchedule(context.Background(), model.ScheduleRecord{
		ID: "sch_sk", AgentID: "ag_sk_sch", TenantID: "tnt_sk_sch",
		IntervalSeconds: &intervalSec, Prompt: "tick", NextDueAt: due1, Enabled: true,
	}, now); err != nil {
		t.Fatal(err)
	}

	w1 := spawnM2HelperWorker(t, dir, modelSrv.Server.URL, "wrk-sch-1", 400)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		_, runs, _ := st.ListRuns(context.Background(), "ag_sk_sch", 10)
		if len(runs) >= 1 && runs[0].Status == model.RunStatusCompleted {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	sigkillProcess(t, w1)

	w2 := spawnM2HelperWorker(t, dir, modelSrv.Server.URL, "wrk-sch-2", 400)
	deadline2 := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline2) {
		_, runs, _ := st.ListRuns(context.Background(), "ag_sk_sch", 10)
		if len(runs) >= 2 && runs[0].Status == model.RunStatusCompleted && runs[1].Status == model.RunStatusCompleted {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	sigkillProcess(t, w2)

	_, runs, _ := st.ListRuns(context.Background(), "ag_sk_sch", 10)
	if len(runs) != 2 {
		t.Fatalf("expected exactly 2 interval ticks across SIGKILL, got %d (%+v)", len(runs), runs)
	}
}

type renewFailStore struct {
	store.Store
}

func (r *renewFailStore) RenewAgentLease(_ context.Context, _ model.AgentLease, _ time.Duration, _ int64) (model.AgentLease, error) {
	return model.AgentLease{}, errors.New("injected transient S3 503 during RenewAgentLease")
}

type blockingTool struct {
	cancelledAt chan time.Duration
	started     chan struct{}
}

func (b *blockingTool) Name() string               { return "slow_ctx_tool" }
func (b *blockingTool) Description() string        { return "waits for ctx cancellation" }
func (b *blockingTool) Parameters() map[string]any { return map[string]any{"type": "object"} }
func (b *blockingTool) ReplayPolicy() string       { return "safe" }
func (b *blockingTool) Execute(ctx context.Context, _ engine.ExecutionMeta, _ map[string]any) (string, error) {
	close(b.started)
	t0 := time.Now()
	<-ctx.Done()
	b.cancelledAt <- time.Since(t0)
	return "", ctx.Err()
}

func requireBlockingToolCancelled(t *testing.T, bt *blockingTool) time.Duration {
	t.Helper()
	select {
	case <-bt.started:
	default:
		t.Fatal("blockingTool.Execute never started before run cancellation")
	}
	select {
	case d := <-bt.cancelledAt:
		return d
	default:
		t.Fatal("blockingTool.Execute did not observe ctx cancellation before ExecuteRun returned")
		return 0
	}
}

func TestLeaseRenewalTransientFailureCancelsBeforeTTL(t *testing.T) {
	rawSt := s3store.New(store.NewMemObjectStore())
	seedM2Tenant(t, rawSt, "tnt_rf", 2)
	now := time.Now().UnixMilli()
	_, tokHash := crypto.MintAgentToken("tnt_rf", "ag_rf")
	_, _, _ = rawSt.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_rf", TenantID: "tnt_rf", Key: "rf-ag", Engine: "go-loop",
			Model: "mock/default", Queue: model.QueueModeConfig{Mode: "each"},
			Branch: "main", TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
	})
	_, _ = rawSt.CreateRun(context.Background(), model.RunRecord{
		ID: "run_rf", AgentID: "ag_rf", TenantID: "tnt_rf", Status: model.RunStatusQueued,
		Prompt: "hold lock", MaxSteps: 5, Usage: model.EmptyUsage(), StartedAt: now,
	})

	wrapped := &renewFailStore{Store: rawSt}
	bt := &blockingTool{
		started:     make(chan struct{}),
		cancelledAt: make(chan time.Duration, 1),
	}
	reg := engine.NewRegistry(true)
	reg.Register(bt)

	llmCli := &scriptedLLM{
		handler: func(req llm.Request) llm.Response {
			return llm.Response{
				Provider:   "mock",
				ToolCalls:  []llm.ToolCall{{ID: "tc_rf1", Name: "slow_ctx_tool", ArgumentsJSON: `{}`}},
				StopReason: "toolUse",
			}
		},
	}

	leaseTTL := 320 * time.Millisecond
	eng := &engine.Engine{
		Store: wrapped,
		LLM:   llmCli,
		Tools: reg,
		Cfg: config.Config{
			DefaultModel:       "mock/default",
			AllowMockModels:    true,
			LeaseTTL:           leaseTTL,
			LeaseRenewInterval: 60 * time.Millisecond,
		},
	}

	tStart := time.Now()
	err := eng.ExecuteRun(context.Background(), "ag_rf", "run_rf", "wrk-rf")
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected ExecuteRun to cancel on repeated lease renewal error, got err=%v", err)
	}
	elapsed := time.Since(tStart)
	requireBlockingToolCancelled(t, bt)
	if elapsed >= leaseTTL {
		t.Fatalf("run cancellation took %v (>= leaseTTL %v); must cancel BEFORE TTL expires", elapsed, leaseTTL)
	}
}

type hangingRenewStore struct {
	store.Store
	mu        sync.Mutex
	deadlines []time.Duration
}

func (h *hangingRenewStore) RenewAgentLease(ctx context.Context, _ model.AgentLease, _ time.Duration, _ int64) (model.AgentLease, error) {
	if dl, ok := ctx.Deadline(); ok {
		h.mu.Lock()
		h.deadlines = append(h.deadlines, time.Until(dl))
		h.mu.Unlock()
	} else {
		h.mu.Lock()
		h.deadlines = append(h.deadlines, -1)
		h.mu.Unlock()
	}
	<-ctx.Done()
	return model.AgentLease{}, ctx.Err()
}

func TestLeaseRenewalHangingStoreCancelsBeforeExpiry(t *testing.T) {
	rawSt := s3store.New(store.NewMemObjectStore())
	seedM2Tenant(t, rawSt, "tnt_rh", 2)
	now := time.Now().UnixMilli()
	_, tokHash := crypto.MintAgentToken("tnt_rh", "ag_rh")
	_, _, _ = rawSt.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_rh", TenantID: "tnt_rh", Key: "rh-ag", Engine: "go-loop",
			Model: "mock/default", Queue: model.QueueModeConfig{Mode: "each"},
			Branch: "main", TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
	})
	_, _ = rawSt.CreateRun(context.Background(), model.RunRecord{
		ID: "run_rh", AgentID: "ag_rh", TenantID: "tnt_rh", Status: model.RunStatusQueued,
		Prompt: "hang renew", MaxSteps: 5, Usage: model.EmptyUsage(), StartedAt: now,
	})

	wrapped := &hangingRenewStore{Store: rawSt}
	bt := &blockingTool{
		started:     make(chan struct{}),
		cancelledAt: make(chan time.Duration, 1),
	}
	reg := engine.NewRegistry(true)
	reg.Register(bt)

	llmCli := &scriptedLLM{
		handler: func(req llm.Request) llm.Response {
			return llm.Response{
				Provider:   "mock",
				ToolCalls:  []llm.ToolCall{{ID: "tc_rh1", Name: "slow_ctx_tool", ArgumentsJSON: `{}`}},
				StopReason: "toolUse",
			}
		},
	}

	leaseTTL := 400 * time.Millisecond
	eng := &engine.Engine{
		Store: wrapped,
		LLM:   llmCli,
		Tools: reg,
		Cfg: config.Config{
			DefaultModel:       "mock/default",
			AllowMockModels:    true,
			LeaseTTL:           leaseTTL,
			LeaseRenewInterval: 100 * time.Millisecond,
		},
	}

	tStart := time.Now()
	err := eng.ExecuteRun(context.Background(), "ag_rh", "run_rh", "wrk-rh")
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected ExecuteRun to cancel when RenewAgentLease hangs, got err=%v", err)
	}
	elapsed := time.Since(tStart)
	toolElapsed := requireBlockingToolCancelled(t, bt)
	if elapsed >= leaseTTL {
		t.Fatalf("hanging renew cancellation took %v (>= leaseTTL %v); must cancel before expiry", elapsed, leaseTTL)
	}
	wrapped.mu.Lock()
	deadlines := append([]time.Duration(nil), wrapped.deadlines...)
	wrapped.mu.Unlock()
	if len(deadlines) == 0 {
		t.Fatalf("expected at least 1 RenewAgentLease call")
	}
	if deadlines[0] <= 0 || deadlines[0] > (leaseTTL/3)+30*time.Millisecond {
		t.Fatalf("expected per-call RenewAgentLease deadline <= ~leaseTTL/3 (%v), got %v", leaseTTL/3, deadlines)
	}
	t.Logf("hanging renew canceled run in %v (tool %v), call deadlines=%v", elapsed, toolElapsed, deadlines)
}

func TestLeaseRenewalHangingS3503RetriesRespectsDeadline(t *testing.T) {
	mem := store.NewMemObjectStore()
	bt := &blockingTool{
		started:     make(chan struct{}),
		cancelledAt: make(chan time.Duration, 1),
	}
	var leasePuts atomic.Int64
	var renew503Puts atomic.Int64
	var lastLeaseExpiresAtMs atomic.Int64
	recordHealthyLease := func(key string, body []byte) {
		if !strings.HasSuffix(key, "/lease.json") {
			return
		}
		var ld struct {
			ExpiresAt int64 `json:"expiresAt"`
		}
		if json.Unmarshal(body, &ld) == nil && ld.ExpiresAt > 0 {
			lastLeaseExpiresAtMs.Store(ld.ExpiresAt)
		}
	}
	s3Mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("list-type") == "2" {
			prefix := r.URL.Query().Get("prefix")
			startAfter := r.URL.Query().Get("start-after")
			items, _ := mem.List(r.Context(), prefix, startAfter, 1000)
			w.Header().Set("Content-Type", "application/xml")
			_, _ = fmt.Fprint(w, `<ListBucketResult><IsTruncated>false</IsTruncated>`)
			for _, it := range items {
				_, _ = fmt.Fprintf(w, `<Contents><Key>%s</Key><Size>%d</Size><ETag>%s</ETag></Contents>`, it.Key, it.Size, it.ETag)
			}
			_, _ = fmt.Fprint(w, `</ListBucketResult>`)
			return
		}
		key := strings.TrimPrefix(r.URL.Path, "/bkt/")
		switch r.Method {
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			if strings.HasSuffix(key, "/lease.json") && !strings.Contains(string(body), `"expiresAt":0`) && !strings.Contains(string(body), `"ExpiresAt":0`) {
				n := leasePuts.Add(1)
				toolRunning := false
				select {
				case <-bt.started:
					toolRunning = true
				default:
				}
				if toolRunning && n >= 2 {
					renew503Puts.Add(1)
					// Return slow 503s on renewal to exercise S3ObjectStore retries under renew deadline.
					select {
					case <-r.Context().Done():
					case <-time.After(75 * time.Millisecond):
						w.WriteHeader(http.StatusServiceUnavailable)
					}
					return
				}
			}
			if r.Header.Get("If-None-Match") == "*" {
				meta, err := mem.PutIfNotExists(r.Context(), key, body, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
				recordHealthyLease(key, body)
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
				recordHealthyLease(key, body)
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusOK)
				return
			}
			meta, _ := mem.Put(r.Context(), key, body, r.Header.Get("Content-Type"))
			recordHealthyLease(key, body)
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
			meta, err := mem.Head(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			_ = mem.Delete(r.Context(), key)
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer s3Mock.Close()

	s3Cli := store.NewS3ObjectStore(s3Mock.URL, "bkt", "us-east-1", "ak", "sk")
	st := s3store.New(s3Cli)
	seedM2Tenant(t, st, "tnt_rs3", 2)
	now := time.Now().UnixMilli()
	_, tokHash := crypto.MintAgentToken("tnt_rs3", "ag_rs3")
	_, _, _ = st.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_rs3", TenantID: "tnt_rs3", Key: "rs3-ag", Engine: "go-loop",
			Model: "mock/default", Queue: model.QueueModeConfig{Mode: "each"},
			Branch: "main", TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
	})
	_, _ = st.CreateRun(context.Background(), model.RunRecord{
		ID: "run_rs3", AgentID: "ag_rs3", TenantID: "tnt_rs3", Status: model.RunStatusQueued,
		Prompt: "s3 503 renew", MaxSteps: 5, Usage: model.EmptyUsage(), StartedAt: now,
	})

	reg := engine.NewRegistry(true)
	reg.Register(bt)
	leaseTTL := 800 * time.Millisecond
	eng := &engine.Engine{
		Store: st,
		LLM: &scriptedLLM{
			handler: func(req llm.Request) llm.Response {
				return llm.Response{
					Provider:   "mock",
					ToolCalls:  []llm.ToolCall{{ID: "tc_rs3", Name: "slow_ctx_tool", ArgumentsJSON: `{}`}},
					StopReason: "toolUse",
				}
			},
		},
		Tools: reg,
		Cfg: config.Config{
			DefaultModel:       "mock/default",
			AllowMockModels:    true,
			LeaseTTL:           leaseTTL,
			LeaseRenewInterval: 200 * time.Millisecond,
		},
	}

	tStart := time.Now()
	err := eng.ExecuteRun(context.Background(), "ag_rs3", "run_rs3", "wrk-rs3")
	doneMs := time.Now().UnixMilli()
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected ExecuteRun to cancel on repeated S3 503 lease renewal retries, got err=%v", err)
	}
	elapsed := time.Since(tStart)
	toolElapsed := requireBlockingToolCancelled(t, bt)
	if toolElapsed >= leaseTTL {
		t.Fatalf("blockingTool cancelled in %v (>= leaseTTL %v); must cancel before expiry", toolElapsed, leaseTTL)
	}
	if expMs := lastLeaseExpiresAtMs.Load(); expMs <= 0 || doneMs >= expMs {
		t.Fatalf("S3 503 renew retries finished at %d >= latest granted lease ExpiresAt %d (elapsed %v); must cancel before expiry",
			doneMs, expMs, elapsed)
	}
	if renew503Puts.Load() < 1 || leasePuts.Load() < 2 {
		t.Fatalf("expected at least 1 503 lease renewal PUT hitting S3 mock, got 503s=%d puts=%d", renew503Puts.Load(), leasePuts.Load())
	}
	t.Logf("S3 503 renew retries canceled cleanly in %v after %d lease PUTs", elapsed, leasePuts.Load())
}

func TestOpenRouterPendingCostLifecycleAndModelPriceUnknown(t *testing.T) {
	var genMu sync.Mutex
	genStatus := map[string]int{
		"gen_ok_later": 404,
		"gen_fail_all": 404,
	}
	var genOKPolls atomic.Int64
	var orSrv *httptest.Server
	orSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/generation") {
			id := r.URL.Query().Get("id")
			genMu.Lock()
			st := genStatus[id]
			if id == "gen_ok_later" {
				if genOKPolls.Add(1) >= 2 {
					st = 200
				}
			}
			genMu.Unlock()
			if st == 200 {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"data": map[string]any{"total_cost": 0.0456},
				})
				return
			}
			w.WriteHeader(http.StatusNotFound)
			return
		}
		// /chat/completions
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		msgs, _ := req["messages"].([]any)
		prompt := ""
		if len(msgs) > 0 {
			prompt, _ = msgs[len(msgs)-1].(map[string]any)["content"].(string)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)
		switch {
		case strings.Contains(prompt, "with-cost"):
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      "gen_direct",
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "ok-direct"}}},
				"usage":   map[string]any{"prompt_tokens": 50, "completion_tokens": 10, "cost": 0.0123},
			})
		case strings.Contains(prompt, "missing-then-poll"):
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      "gen_ok_later",
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "ok-pending-resolve"}}},
				"usage":   map[string]any{"prompt_tokens": 50, "completion_tokens": 10}, // NO usage.cost!
			})
		default:
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      "gen_fail_all",
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "ok-fail-all"}}},
				"usage":   map[string]any{"prompt_tokens": 50, "completion_tokens": 10}, // NO usage.cost!
			})
		}
		llm.WriteSSEDone(w, fl)
	}))
	defer orSrv.Close()

	dir := t.TempDir()
	st := openTestFSStore(t, dir)
	seedM2Tenant(t, st, "tnt_or_pend", 4)
	cfg := config.Config{
		StoreBackend:            "fs",
		StoreFSRoot:             dir,
		AllowDevVault:           true,
		DefaultModel:            "openrouter/openai/gpt-6-luna",
		OpenRouterAPIKey:        "sk-or-test",
		OpenRouterBaseURL:       orSrv.URL,
		OpenRouterPricesURL:     orSrv.URL + "/models",
		OpenRouterGenerationURL: orSrv.URL + "/generation",
		PendingCostBaseDelayMs:  5,
		SandboxDriver:           "fake",
		AllowDevFakeSandbox:     true,
		AllowMockModels:         true,
		AllowLoopbackURLs:       true,
		LeaseTTL:                500 * time.Millisecond,
		LeaseRenewInterval:      150 * time.Millisecond,
		WorkerPollInterval:      15 * time.Millisecond,
	}
	vault, _ := crypto.NewVaultKeys("", "", "current", true)
	llmCli := &llm.RouterClient{Cfg: cfg, Store: st, Vault: vault}
	eng := &engine.Engine{
		Store:            st,
		LLM:              llmCli,
		Tools:            engine.NewRegistry(true),
		Broker:           events.NewBroker(),
		Cfg:              cfg,
		OpenRouterPrices: llm.NewOpenRouterPriceTable(cfg.OpenRouterPricesURL, nil, nil),
	}
	runner := engine.NewRunner(eng, "wrk-or", 15*time.Millisecond)
	ctx, cancel := context.WithCancel(context.Background())
	runner.Start(ctx)
	defer func() {
		cancel()
		runner.WaitShutdown()
		_ = st.Close()
	}()

	now := time.Now().UnixMilli()
	_, th := crypto.MintAgentToken("tnt_or_pend", "ag_or_p")
	_, _, _ = st.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_or_p", TenantID: "tnt_or_pend", Key: "or-p", Engine: "go-loop",
			Model: "openrouter/openai/gpt-6-luna", Queue: model.QueueModeConfig{Mode: "each"},
			Branch: "main", TokenHash: th, CreatedAt: now, UpdatedAt: now,
		},
	})

	// 1. Direct reported cost
	_, _ = st.CreateRun(context.Background(), model.RunRecord{
		ID: "run_or_1", AgentID: "ag_or_p", TenantID: "tnt_or_pend", Status: model.RunStatusQueued,
		Prompt: "with-cost", MaxSteps: 5, Usage: model.EmptyUsage(), StartedAt: now,
	})
	runner.Wake()
	r1 := waitRunCond(t, st, "ag_or_p", "run_or_1", func(r *model.RunRecord) bool { return r.Status == model.RunStatusCompleted })
	if r1.Usage.CostUSD != 0.0123 || r1.Usage.CostSource != "openrouter" {
		t.Fatalf("r1 Usage = %+v, want CostUSD=0.0123 openrouter", r1.Usage)
	}

	// 2. Missing usage.cost -> Usage.CostUSD MUST be 0 (not catalog estimate!), settled later via /generation poll!
	_, _ = st.CreateRun(context.Background(), model.RunRecord{
		ID: "run_or_2", AgentID: "ag_or_p", TenantID: "tnt_or_pend", Status: model.RunStatusQueued,
		Prompt: "missing-then-poll", MaxSteps: 5, Usage: model.EmptyUsage(), StartedAt: now + 10,
	})
	runner.Wake()
	r2 := waitRunCond(t, st, "ag_or_p", "run_or_2", func(r *model.RunRecord) bool { return r.Status == model.RunStatusCompleted })
	if r2.Usage.CostUSD != 0 {
		t.Fatalf("r2 must NOT charge catalog estimate when usage.cost missing, got CostUSD=%v", r2.Usage.CostUSD)
	}
	// Wait until background poller settles 0.0456 (total spent = 0.0123 + 0.0456 = 0.0579 -> balance 99.9421).
	pollDeadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(pollDeadline) {
		ten, _ := st.GetTenant(context.Background(), "tnt_or_pend")
		pcs, _ := st.ListPendingCosts(context.Background(), "tnt_or_pend")
		if len(pcs) == 0 && model.RoundUSD(100-ten.BalanceUSD) == 0.0579 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	ten2, _ := st.GetTenant(context.Background(), "tnt_or_pend")
	if model.RoundUSD(100-ten2.BalanceUSD) != 0.0579 {
		t.Fatalf("expected billed total 0.0579 after /generation recovery, got balance=%v", ten2.BalanceUSD)
	}

	// 3. Persistent 404 on /generation marks UnresolvedAt -> next run on same model fails with model_cost_unresolved!
	_, _ = st.CreateRun(context.Background(), model.RunRecord{
		ID: "run_or_3", AgentID: "ag_or_p", TenantID: "tnt_or_pend", Status: model.RunStatusQueued,
		Prompt: "always-fail-gen", MaxSteps: 5, Usage: model.EmptyUsage(), StartedAt: now + 20,
	})
	runner.Wake()
	waitRunCond(t, st, "ag_or_p", "run_or_3", func(r *model.RunRecord) bool { return r.Status == model.RunStatusCompleted })
	unresDeadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(unresDeadline) {
		if pend, _ := st.HasUnresolvedPendingCost(context.Background(), "tnt_or_pend", "openrouter/openai/gpt-6-luna"); pend != nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if pend, _ := st.HasUnresolvedPendingCost(context.Background(), "tnt_or_pend", "openrouter/openai/gpt-6-luna"); pend == nil {
		t.Fatal("expected UnresolvedAt to be populated after persistent /generation 404 failures")
	}

	_, _ = st.CreateRun(context.Background(), model.RunRecord{
		ID: "run_or_4", AgentID: "ag_or_p", TenantID: "tnt_or_pend", Status: model.RunStatusQueued,
		Prompt: "with-cost", MaxSteps: 5, Usage: model.EmptyUsage(), StartedAt: now + 30,
	})
	runner.Wake()
	r4 := waitRunCond(t, st, "ag_or_p", "run_or_4", func(r *model.RunRecord) bool { return r.Status == model.RunStatusFailed })
	if r4.Error == nil || r4.Error.Code != "model_cost_unresolved" {
		t.Fatalf("expected model_cost_unresolved error, got %+v", r4.Error)
	}

	// Clear pending charge -> next run succeeds!
	if err := st.ResolvePendingCost(context.Background(), "tnt_or_pend", "run:run_or_3:turn:1", "clear", nil, "test clear", "admin", time.Now().UnixMilli()); err != nil {
		t.Fatal(err)
	}
	_, _ = st.CreateRun(context.Background(), model.RunRecord{
		ID: "run_or_5", AgentID: "ag_or_p", TenantID: "tnt_or_pend", Status: model.RunStatusQueued,
		Prompt: "with-cost", MaxSteps: 5, Usage: model.EmptyUsage(), StartedAt: now + 40,
	})
	runner.Wake()
	waitRunCond(t, st, "ag_or_p", "run_or_5", func(r *model.RunRecord) bool { return r.Status == model.RunStatusCompleted })

	// 4. Unknown model on platform credits fails with model_price_unknown (no hardcoded default rate!).
	_, thU := crypto.MintAgentToken("tnt_or_pend", "ag_unk")
	_, _, _ = st.UpsertAgent(context.Background(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_unk", TenantID: "tnt_or_pend", Key: "or-unk", Engine: "go-loop",
			Model: "openrouter/unknown-vendor/unpriced-model", Queue: model.QueueModeConfig{Mode: "each"},
			Branch: "main", TokenHash: thU, CreatedAt: now, UpdatedAt: now,
		},
	})
	_, _ = st.CreateRun(context.Background(), model.RunRecord{
		ID: "run_unk", AgentID: "ag_unk", TenantID: "tnt_or_pend", Status: model.RunStatusQueued,
		Prompt: "with-cost", MaxSteps: 5, Usage: model.EmptyUsage(), StartedAt: now + 50,
	})
	runner.Wake()
	rUnk := waitRunCond(t, st, "ag_unk", "run_unk", func(r *model.RunRecord) bool { return r.Status == model.RunStatusFailed })
	if rUnk.Error == nil || rUnk.Error.Code != "model_price_unknown" {
		t.Fatalf("expected model_price_unknown error, got %+v", rUnk.Error)
	}
}

type failLLM struct {
	resp llm.Response
	err  error
}

func (f *failLLM) Stream(_ context.Context, _ llm.Request, _ func(llm.StreamEvent)) (llm.Response, error) {
	return f.resp, f.err
}

func TestCompactionFailsLoudlyAndHonorsBYOK(t *testing.T) {
	ctx := context.Background()
	st := openTestFSStore(t, t.TempDir())
	now := time.Now().UnixMilli()
	_, err := st.CreateTenant(ctx, store.CreateTenantParams{
		TenantID: "tnt_comp", Name: "comp", Tier: "pro", BillingMode: "prepaid",
		InitialCredits: 0, ConcurrencyLimit: 2, RateLimitRPM: 100,
		KeyID: "k_comp", KeyName: "default", KeyPrefix: "cr_live_tnt_comp.", KeyHash: "kh_comp", Now: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, th := crypto.MintAgentToken("tnt_comp", "ag_comp")
	ag, _, _ := st.UpsertAgent(ctx, store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_comp", TenantID: "tnt_comp", Key: "comp-ag", Engine: "go-loop",
			Model: "azure/gpt-6-luna", Queue: model.QueueModeConfig{Mode: "each"},
			Branch: "main", TokenHash: th, CreatedAt: now, UpdatedAt: now,
		},
	})
	lease, _ := st.AcquireAgentLease(ctx, ag.ID, "seed", time.Minute, now)
	_, _ = st.AppendEntryFenced(ctx, lease, model.AgentEntry{
		AgentID: ag.ID, Kind: model.EntryUser, Role: "user", Content: model.StoredMessageContent{Text: "hello"}, CreatedAt: now,
	})
	_ = st.ReleaseAgentLease(ctx, lease)

	// 1. LLM error MUST fail loudly with compaction_failed (no fake "Compacted N messages..." entry).
	_, cErr := engine.CompactHistory(ctx, st, &failLLM{err: errors.New("upstream 502")}, ag, "comp-fail", "", now+10)
	var ae *apierr.Error
	if !errors.As(cErr, &ae) || ae.Code != "compaction_failed" {
		t.Fatalf("expected compaction_failed error, got %v", cErr)
	}
	entries, _ := st.ListAgentEntries(ctx, ag.ID)
	if len(entries) != 1 {
		t.Fatalf("expected no fake compaction entry persisted on failure, got %d entries", len(entries))
	}

	// 2. Successful compaction with BYOK=true honors BYOK and keeps $0 balance at 0!
	billed := 1.25
	res, err := engine.CompactHistory(ctx, st, &failLLM{
		resp: llm.Response{
			Text: "Concise real summary", StopReason: "stop", BYOK: true, Provider: "openai",
			Usage: llm.Usage{InputTokens: 100, OutputTokens: 30, BilledCostUSD: &billed},
		},
	}, ag, "comp-byok", "", now+20)
	if err != nil || res.Summary != "Concise real summary" {
		t.Fatalf("CompactHistory BYOK = (%+v, %v)", res, err)
	}
	ten, _ := st.GetTenant(ctx, "tnt_comp")
	if ten.BalanceUSD != 0 {
		t.Fatalf("BYOK compaction charged platform balance! balance=%v (want 0)", ten.BalanceUSD)
	}
	led, _ := st.ListLedger(ctx, "tnt_comp", 10)
	if len(led) != 1 || led[0].AmountUSD != -1.25 {
		t.Fatalf("expected compaction ledger entry -1.25, got %+v", led)
	}
}
