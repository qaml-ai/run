package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/qaml-ai/run/go/internal/api"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

// TestM2RealWSSIGKILLHelperProcess runs an independent OS HTTP+WS server process for SIGKILL WS recovery tests.
func TestM2RealWSSIGKILLHelperProcess(t *testing.T) {
	if os.Getenv("CAMELRUN_M2_WS_HELPER") != "1" {
		return
	}
	storeDir := os.Getenv("CAMELRUN_TEST_STORE_DIR")
	modelURL := os.Getenv("CAMELRUN_TEST_MODEL_URL")
	addrFile := os.Getenv("CAMELRUN_M2_WS_ADDR_FILE")
	workerID := os.Getenv("CAMELRUN_TEST_WORKER_ID")

	fsObj, err := store.NewFSObjectStore(storeDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "fs store: %v\n", err)
		os.Exit(2)
	}
	st := s3store.New(fsObj)
	defer st.Close()

	cfg := config.Config{
		StoreBackend:            "fs",
		StoreFSRoot:             storeDir,
		AdminSecret:             "adm_ws_sigkill",
		AllowDevVault:           true,
		DefaultModel:            "openrouter/openai/gpt-6-luna",
		OpenRouterAPIKey:        "or-ws-test",
		OpenRouterBaseURL:       modelURL,
		OpenRouterPricesURL:     modelURL + "/models",
		OpenRouterGenerationURL: modelURL + "/generation",
		SandboxDriver:           "fake",
		AllowDevFakeSandbox:     true,
		AllowMockModels:         true,
		AllowLoopbackURLs:       true,
		LeaseTTL:                400 * time.Millisecond,
		LeaseRenewInterval:      100 * time.Millisecond,
		WorkerPollInterval:      20 * time.Millisecond,
	}
	vault, _ := crypto.NewVaultKeys("", "", "current", true)
	blobs := store.NewMemObjectStore()
	broker := events.NewBroker()
	tools := engine.NewRegistry(true)
	llmClient := &llm.RouterClient{Cfg: cfg, Store: st, Vault: vault}
	eng := &engine.Engine{Store: st, LLM: llmClient, Tools: tools, Broker: broker, Cfg: cfg}
	runner := engine.NewRunner(eng, workerID, 20*time.Millisecond)
	apiSrv, err := api.NewServer(cfg, st, blobs, vault, llmClient, tools, broker, eng, runner)
	if err != nil {
		fmt.Fprintf(os.Stderr, "NewServer: %v\n", err)
		os.Exit(2)
	}
	httpSrv := httptest.NewServer(apiSrv.Handler())
	if apiSrv.Signer != nil {
		apiSrv.Signer.Issuer = httpSrv.URL + "/v2"
	}
	runner.Start(context.Background())

	if err := os.WriteFile(addrFile, []byte(httpSrv.URL), 0o600); err != nil {
		fmt.Fprintf(os.Stderr, "write addr file: %v\n", err)
		os.Exit(2)
	}
	select {}
}

func spawnM2WSServer(t *testing.T, storeDir, modelURL, workerID string) (*exec.Cmd, string) {
	t.Helper()
	addrFile := filepath.Join(t.TempDir(), "addr.txt")
	cmd := exec.Command(os.Args[0], "-test.run=^TestM2RealWSSIGKILLHelperProcess$")
	cmd.Env = append(os.Environ(),
		"CAMELRUN_M2_WS_HELPER=1",
		"CAMELRUN_TEST_STORE_DIR="+storeDir,
		"CAMELRUN_TEST_MODEL_URL="+modelURL,
		"CAMELRUN_M2_WS_ADDR_FILE="+addrFile,
		"CAMELRUN_TEST_WORKER_ID="+workerID,
	)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatalf("spawn WS helper: %v", err)
	}
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
			_, _ = cmd.Process.Wait()
		}
	})
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if b, err := os.ReadFile(addrFile); err == nil && strings.TrimSpace(string(b)) != "" {
			return cmd, strings.TrimSpace(string(b))
		}
		time.Sleep(15 * time.Millisecond)
	}
	_ = cmd.Process.Kill()
	t.Fatal("WS helper server did not publish listen address in time")
	return nil, ""
}

func TestM2RealSIGKILLWebSocketServerRestart(t *testing.T) {
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, body map[string]any, w http.ResponseWriter, fl http.Flusher) {
		rawMsgs, _ := body["messages"].([]any)
		last := rawMsgs[len(rawMsgs)-1].(map[string]any)
		if last["role"] == "tool" {
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      "gen_wss2",
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "ws-ok:" + last["content"].(string)}}},
				"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
			})
			llm.WriteSSEDone(w, fl)
			return
		}
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id": "gen_wss1",
			"choices": []map[string]any{{
				"finish_reason": "tool_calls",
				"delta": map[string]any{
					"tool_calls": []map[string]any{{
						"index": 0, "id": crypto.RandomID("tcws", 4), "type": "function",
						"function": map[string]any{"name": "local_tool", "arguments": `{}`},
					}},
				},
			}},
			"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	storeDir := t.TempDir()
	cmd1, baseURL1 := spawnM2WSServer(t, storeDir, modelSrv.Server.URL, "ws-srv-1")

	_, tr := httpJSON(t, http.MethodPost, baseURL1+"/v2/admin/tenants", "adm_ws_sigkill", nil, map[string]any{
		"name": "WS SIGKILL", "initialCreditsUsd": 25, "concurrencyLimit": 2,
	})
	apiKey := tr["apiKey"].(string)
	_, agResp := httpJSON(t, http.MethodPut, baseURL1+"/v2/agents/ws-sk-ag", apiKey, nil, map[string]any{
		"model": "openrouter/openai/gpt-6-luna",
		"tools": []map[string]any{{"name": "local_tool", "description": "local ws tool"}},
	})
	agentID := agResp["id"].(string)

	dialWS := func(baseURL string) (*websocket.Conn, chan map[string]any) {
		wsURL := "ws" + strings.TrimPrefix(baseURL, "http") + "/v2/agents/" + agentID + "/ws?token=" + apiKey
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		c, _, err := websocket.Dial(ctx, wsURL, nil)
		cancel()
		if err != nil {
			t.Fatalf("Dial WS: %v", err)
		}
		frames := make(chan map[string]any, 16)
		go func() {
			for {
				_, data, err := c.Read(context.Background())
				if err != nil {
					close(frames)
					return
				}
				var m map[string]any
				if json.Unmarshal(data, &m) == nil {
					frames <- m
				}
			}
		}()
		reg, _ := json.Marshal(map[string]any{"type": "register_tools", "tools": []string{"local_tool"}})
		_ = c.Write(context.Background(), websocket.MessageText, reg)
		deadline := time.After(3 * time.Second)
		for {
			select {
			case f, ok := <-frames:
				if !ok {
					t.Fatal("ws closed during register_tools")
				}
				if f["type"] == "tools_registered" {
					return c, frames
				}
			case <-deadline:
				t.Fatal("timed out waiting for tools_registered")
			}
		}
	}

	c1, f1 := dialWS(baseURL1)
	defer c1.CloseNow()
	_, r1 := httpJSON(t, http.MethodPost, baseURL1+"/v2/agents/ws-sk-ag/runs", apiKey, nil, map[string]any{
		"prompt": "run-on-s1", "wait": false,
	})
	run1ID := r1["id"].(string)

	// Wait until server 1 delivers tool_call and parks run1ID.
	deadline := time.After(4 * time.Second)
	for {
		select {
		case f, ok := <-f1:
			if !ok {
				t.Fatal("f1 closed")
			}
			if f["type"] == "tool_call" {
				goto killS1
			}
		case <-deadline:
			t.Fatal("timed out waiting for tool_call on server 1")
		}
	}

killS1:
	// Abruptly SIGKILL server process 1 while WS client is parked (NO graceful disconnect!)
	_ = cmd1.Process.Signal(syscall.SIGKILL)
	_, _ = cmd1.Process.Wait()

	// Boot server process 2 against the SAME FSObjectStore!
	cmd2, baseURL2 := spawnM2WSServer(t, storeDir, modelSrv.Server.URL, "ws-srv-2")
	defer func() {
		_ = cmd2.Process.Signal(syscall.SIGKILL)
		_, _ = cmd2.Process.Wait()
	}()

	// Cancel stranded run1 from server 1 so slot/agent clears cleanly, connect new WS on server 2, and complete run2!
	_, _ = httpJSON(t, http.MethodPost, baseURL2+"/v2/agents/ws-sk-ag/runs/"+run1ID+"/cancel", apiKey, nil, nil)

	c2, f2 := dialWS(baseURL2)
	defer c2.CloseNow()
	_, r2 := httpJSON(t, http.MethodPost, baseURL2+"/v2/agents/ws-sk-ag/runs", apiKey, nil, map[string]any{
		"prompt": "run-on-s2", "wait": false,
	})
	var callID2 string
	d2 := time.After(4 * time.Second)
	for callID2 == "" {
		select {
		case f, ok := <-f2:
			if !ok {
				t.Fatal("f2 closed")
			}
			if f["type"] == "tool_call" {
				callID2 = f["callId"].(string)
			}
		case <-d2:
			t.Fatal("timed out waiting for tool_call on server 2")
		}
	}
	resMsg, _ := json.Marshal(map[string]any{"type": "tool_result", "callId": callID2, "result": "SURVIVED_SIGKILL"})
	_ = c2.Write(context.Background(), websocket.MessageText, resMsg)

	finDeadline := time.Now().Add(5 * time.Second)
	var doneRun map[string]any
	for time.Now().Before(finDeadline) {
		_, rr := httpJSON(t, http.MethodGet, baseURL2+"/v2/agents/ws-sk-ag/runs/"+r2["id"].(string), apiKey, nil, nil)
		if rr["status"] == "completed" {
			doneRun = rr
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if doneRun == nil || !strings.Contains(doneRun["text"].(string), "SURVIVED_SIGKILL") {
		t.Fatalf("expected WS completion after server SIGKILL restart, got %+v", doneRun)
	}
}
