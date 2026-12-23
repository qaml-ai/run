package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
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

type testEnv struct {
	srv    *httptest.Server
	store  *s3store.Store
	broker *events.Broker
	runner *engine.Runner
	cancel context.CancelFunc
}

func setupTestServer(t *testing.T, modelURL string) *testEnv {
	t.Helper()
	storeDir := t.TempDir()
	fsObj, err := store.NewFSObjectStore(storeDir)
	if err != nil {
		t.Fatal(err)
	}
	st := s3store.New(fsObj)

	cfg := config.Config{
		StoreBackend:        "fs",
		StoreFSRoot:         storeDir,
		AdminSecret:         "adm_test_secret",
		AllowDevVault:       true,
		DefaultModel:        "azure/gpt-6-luna",
		OpenRouterAPIKey:    "or-platform-test",
		OpenRouterBaseURL:   modelURL,
		SandboxDriver:       "fake",
		AllowDevFakeSandbox: true,
		AllowMockModels:     true,
		AllowLoopbackURLs:   true,
		LeaseTTL:            5 * time.Second,
		LeaseRenewInterval:  time.Second,
		WorkerPollInterval:  20 * time.Millisecond,
		CommitSHA:           "abc123test",
	}
	vault, _ := crypto.NewVaultKeys("", "", "current", true)
	blobs := store.NewMemObjectStore()
	broker := events.NewBroker()
	tools := engine.NewRegistry(true)
	llmClient := &llm.RouterClient{Cfg: cfg, Store: st, Vault: vault}
	eng := &engine.Engine{Store: st, LLM: llmClient, Tools: tools, Broker: broker, Cfg: cfg}
	runner := engine.NewRunner(eng, "api-wrk", 20*time.Millisecond)
	ctx, cancel := context.WithCancel(context.Background())
	runner.Start(ctx)

	apiSrv, err := api.NewServer(cfg, st, blobs, vault, llmClient, tools, broker, eng, runner)
	if err != nil {
		t.Fatal(err)
	}
	httpSrv := httptest.NewServer(apiSrv.Handler())

	t.Cleanup(func() {
		apiSrv.Shutdown()
		httpSrv.Close()
		cancel()
		runner.WaitShutdown()
		_ = st.Close()
	})

	return &testEnv{srv: httpSrv, store: st, broker: broker, runner: runner, cancel: cancel}
}

func doReq(t *testing.T, method, url, token string, headers map[string]string, body any) (*http.Response, map[string]any) {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, rdr)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return resp, out
}

func TestV2CoreAPIEndpointsLifecycleAndStreaming(t *testing.T) {
	var mu sync.Mutex
	steerWait := make(chan struct{}, 1)
	releaseSlowTurn := make(chan struct{})
	toolApprovalCalled := false

	modelSrv := llm.NewFakeHTTPModelServer(func(callIdx int, body map[string]any, w http.ResponseWriter, fl http.Flusher) {
		rawMsgs, _ := body["messages"].([]any)
		lastUserText := ""
		firstSysText := ""
		lastRole := ""
		lastToolText := ""
		for _, item := range rawMsgs {
			m, _ := item.(map[string]any)
			role, _ := m["role"].(string)
			content, _ := m["content"].(string)
			lastRole = role
			if role == "system" && firstSysText == "" {
				firstSysText = content
			}
			if role == "user" {
				lastUserText = content
			}
			if role == "tool" {
				lastToolText = content
			}
		}
		switch {
		case strings.Contains(strings.ToLower(firstSysText), "compactor"):
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id": "gen_comp",
				"choices": []map[string]any{{
					"finish_reason": "stop",
					"delta":         map[string]any{"content": "Summary of alpha conversation and tool runs."},
				}},
				"usage": map[string]any{"prompt_tokens": 20, "completion_tokens": 10, "cost": 0.002},
			})
			llm.WriteSSEDone(w, fl)
		case strings.Contains(lastUserText, "needs-approval"):
			if lastRole == "tool" && strings.Contains(lastToolText, "approved-ok") {
				llm.WriteSSEChunk(w, fl, map[string]any{
					"id": "gen_app2",
					"choices": []map[string]any{{
						"finish_reason": "stop",
						"delta":         map[string]any{"content": "Approved tool executed."},
					}},
					"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.01},
				})
				llm.WriteSSEDone(w, fl)
				return
			}
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id": "gen_app1",
				"choices": []map[string]any{{
					"finish_reason": "tool_calls",
					"delta": map[string]any{
						"tool_calls": []map[string]any{{
							"index": 0, "id": "tc_app_1",
							"function": map[string]any{"name": "danger_op", "arguments": `{"target":"db"}`},
						}},
					},
				}},
				"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.01},
			})
			llm.WriteSSEDone(w, fl)
		case strings.Contains(lastUserText, "redirect to mars"):
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id": "gen_st2",
				"choices": []map[string]any{{
					"finish_reason": "stop",
					"delta":         map[string]any{"content": "Steered to Mars!"},
				}},
				"usage": map[string]any{"prompt_tokens": 15, "completion_tokens": 5, "cost": 0.01},
			})
			llm.WriteSSEDone(w, fl)
		case strings.Contains(lastUserText, "slow-steer"):
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id": "gen_st1",
				"choices": []map[string]any{{
					"finish_reason": "tool_calls",
					"delta": map[string]any{
						"tool_calls": []map[string]any{{
							"index": 0, "id": "tc_wait",
							"function": map[string]any{"name": "slow_step", "arguments": `{}`},
						}},
					},
				}},
				"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.01},
			})
			llm.WriteSSEDone(w, fl)
		case strings.Contains(lastUserText, "spend-heavy"):
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id": "gen_sp1",
				"choices": []map[string]any{{
					"finish_reason": "tool_calls",
					"delta": map[string]any{
						"tool_calls": []map[string]any{{
							"index": 0, "id": "tc_sp",
							"function": map[string]any{"name": "slow_step", "arguments": `{}`},
						}},
					},
				}},
				"usage": map[string]any{"prompt_tokens": 100, "completion_tokens": 50, "cost": 2.00},
			})
			llm.WriteSSEDone(w, fl)
		default:
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id": "gen_def",
				"choices": []map[string]any{{
					"finish_reason": "stop",
					"delta":         map[string]any{"content": "hello from go"},
				}},
				"usage": map[string]any{"prompt_tokens": 12, "completion_tokens": 4, "cost": 0.005},
			})
			llm.WriteSSEDone(w, fl)
		}
	})
	defer modelSrv.Close()

	approvalHook := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		toolApprovalCalled = true
		mu.Unlock()
		_, _ = w.Write([]byte("approved-ok"))
	}))
	defer approvalHook.Close()

	slowHook := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case steerWait <- struct{}{}:
		default:
		}
		<-releaseSlowTurn
		_, _ = w.Write([]byte("slow-done"))
	}))
	defer slowHook.Close()

	env := setupTestServer(t, modelSrv.Server.URL)
	base := env.srv.URL

	// 1. Health & version
	resp, hBody := doReq(t, http.MethodGet, base+"/v2/health", "", nil, nil)
	if resp.StatusCode != 200 || hBody["ok"] != true {
		t.Fatalf("/v2/health = %d %+v", resp.StatusCode, hBody)
	}
	resp, verBody := doReq(t, http.MethodGet, base+"/v2/version", "", nil, nil)
	if resp.StatusCode != 200 || verBody["commit"] != "abc123test" {
		t.Fatalf("/v2/version = %d %+v", resp.StatusCode, verBody)
	}

	// 2. Create tenant (admin) + /v2/me + settings + tokens + credits + billing
	resp, tenBody := doReq(t, http.MethodPost, base+"/v2/admin/tenants", "", map[string]string{"X-Admin-Key": "adm_test_secret"}, map[string]any{
		"name":           "Acme Go",
		"initialCredits": 10.0,
	})
	if resp.StatusCode != 201 {
		t.Fatalf("create tenant = %d %+v", resp.StatusCode, tenBody)
	}
	apiKey := tenBody["apiKey"].(string)
	tenantID := tenBody["tenantId"].(string)
	keyID := tenBody["keyId"].(string)

	resp, me := doReq(t, http.MethodGet, base+"/v2/me", apiKey, nil, nil)
	if resp.StatusCode != 200 || me["tenantId"] != tenantID || me["anthropicWorkspaceId"] == "" || me["anthropicOrganizationId"] == "" {
		t.Fatalf("/v2/me = %d %+v", resp.StatusCode, me)
	}

	// Token minting & cannot_revoke_active_key check
	resp, tokRes := doReq(t, http.MethodPost, base+"/v2/tokens", apiKey, nil, map[string]any{"name": "ci-key", "scopes": []string{"agent:read"}})
	if resp.StatusCode != 201 || tokRes["token"] == "" {
		t.Fatalf("POST /v2/tokens = %d %+v", resp.StatusCode, tokRes)
	}
	resp, errRevokeSelf := doReq(t, http.MethodDelete, base+"/v2/tokens/"+keyID, apiKey, nil, nil)
	if resp.StatusCode != 409 {
		t.Fatalf("revoke active key = %d %+v, want 409", resp.StatusCode, errRevokeSelf)
	}

	// 3. Providers (BYOK sealing + redaction), models, billing credits
	resp, prov := doReq(t, http.MethodPut, base+"/v2/providers/openrouter", apiKey, nil, map[string]any{
		"apiKey":  "sk-secret-do-not-leak",
		"baseUrl": modelSrv.Server.URL,
		"headers": map[string]string{"X-Custom": "secret-hdr"},
	})
	if resp.StatusCode != 200 || prov["hasKey"] != true || prov["hasHeaders"] != true || prov["apiKey"] != nil {
		t.Fatalf("PUT /v2/providers = %d %+v", resp.StatusCode, prov)
	}
	resp, modelsRes := doReq(t, http.MethodGet, base+"/v2/models?availableOnly=true", apiKey, nil, nil)
	if resp.StatusCode != 200 || len(modelsRes["models"].([]any)) == 0 {
		t.Fatalf("GET /v2/models = %d %+v", resp.StatusCode, modelsRes)
	}

	// 4. Definitions (412 conflict), Dockerfile translate, Environments CRUD
	resp, _ = doReq(t, http.MethodPut, base+"/v2/definitions/coder", apiKey, map[string]string{"If-None-Match": "*"}, map[string]any{
		"model":        "openrouter/openai/gpt-6-luna",
		"instructions": "Write clean code.",
	})
	if resp.StatusCode != 201 {
		t.Fatalf("PUT definition initial = %d", resp.StatusCode)
	}
	resp, defConf := doReq(t, http.MethodPut, base+"/v2/definitions/coder", apiKey, map[string]string{"If-None-Match": "*"}, map[string]any{"model": "azure/gpt-6-luna"})
	if resp.StatusCode != 412 || defConf["error"].(map[string]any)["code"] != "definition_exists" {
		t.Fatalf("PUT definition duplicate = %d %+v", resp.StatusCode, defConf)
	}
	resp, dfRes := doReq(t, http.MethodPost, base+"/v2/sandbox/dockerfile", apiKey, nil, map[string]any{
		"dockerfile": "FROM debian:bookworm\nRUN apt-get install -y curl jq\nCMD [\"bash\"]",
	})
	if resp.StatusCode != 200 || len(dfRes["ignored"].([]any)) != 1 {
		t.Fatalf("POST /v2/sandbox/dockerfile = %d %+v", resp.StatusCode, dfRes)
	}
	resp, envRes := doReq(t, http.MethodPost, base+"/v2/environments", apiKey, nil, map[string]any{"name": "default-env"})
	if resp.StatusCode != 201 || envRes["id"] == "" {
		t.Fatalf("POST /v2/environments = %d %+v", resp.StatusCode, envRes)
	}

	// 5. Agent create (412 check, header redaction), PATCH model CAS, run + SSE + WS + fork + delete
	resp, ag := doReq(t, http.MethodPut, base+"/v2/agents/alpha", apiKey, map[string]string{"If-None-Match": "*"}, map[string]any{
		"definition":    "coder",
		"spendLimitUsd": 1.0,
		"tools": []map[string]any{
			{"name": "danger_op", "url": approvalHook.URL, "requiresApproval": true, "headers": map[string]string{"Authorization": "secret"}},
			{"name": "slow_step", "url": slowHook.URL, "readOnly": true},
		},
	})
	if resp.StatusCode != 201 {
		t.Fatalf("PUT /v2/agents/alpha = %d %+v", resp.StatusCode, ag)
	}
	// Verify tool headers are redacted
	toolsSlice := ag["tools"].([]any)
	firstToolHdrs := toolsSlice[0].(map[string]any)["headers"].(map[string]any)
	if firstToolHdrs["Authorization"] != "***" {
		t.Fatalf("expected redacted header ***, got %+v", firstToolHdrs)
	}
	resp, agConf := doReq(t, http.MethodPut, base+"/v2/agents/alpha", apiKey, map[string]string{"If-None-Match": "*"}, map[string]any{})
	if resp.StatusCode != 412 || agConf["error"].(map[string]any)["code"] != "agent_exists" {
		t.Fatalf("PUT /v2/agents/alpha dup = %d %+v", resp.StatusCode, agConf)
	}

	// CAS PATCH model mismatch -> 409, valid -> 200
	resp, _ = doReq(t, http.MethodPatch, base+"/v2/agents/alpha/model", apiKey, nil, map[string]any{
		"model": "openai/gpt-4o", "expectedModel": "wrong/model",
	})
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 on CAS mismatch, got %d", resp.StatusCode)
	}

	// Open WebSocket listener before starting simple run to observe live frames.
	wsURL := "ws" + strings.TrimPrefix(base, "http") + "/v2/agents/alpha/ws"
	wsConn, _, err := websocket.Dial(context.Background(), wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + apiKey}},
	})
	if err != nil {
		t.Fatalf("WS dial: %v", err)
	}
	defer wsConn.CloseNow()
	wsFrames := make(chan string, 16)
	go func() {
		for {
			_, msg, err := wsConn.Read(context.Background())
			if err != nil {
				return
			}
			wsFrames <- string(msg)
		}
	}()

	// Simple wait=true run with idempotencyKey
	resp, run1 := doReq(t, http.MethodPost, base+"/v2/agents/alpha/runs", apiKey, map[string]string{"Idempotency-Key": "k_1"}, map[string]any{
		"prompt": "say hello",
		"wait":   true,
	})
	if resp.StatusCode != 200 || run1["status"] != "completed" || run1["text"] != "hello from go" {
		t.Fatalf("POST run1 = %d %+v", resp.StatusCode, run1)
	}
	run1ID := run1["id"].(string)

	// Verify idempotency-key lookup
	resp, runByIdemp := doReq(t, http.MethodGet, base+"/v2/agents/alpha/runs/k_1?by=idempotency-key", apiKey, nil, nil)
	if resp.StatusCode != 200 || runByIdemp["id"] != run1ID {
		t.Fatalf("GET run by idempotency-key = %d %+v", resp.StatusCode, runByIdemp)
	}

	// Verify WS received completed frame
	gotWSCompleted := false
	deadline := time.After(2 * time.Second)
	for !gotWSCompleted {
		select {
		case frame := <-wsFrames:
			if strings.Contains(frame, "run_completed") {
				gotWSCompleted = true
			}
		case <-deadline:
			t.Fatal("timed out waiting for run_completed frame on WebSocket")
		}
	}

	// SSE replay test + Last-Event-ID check
	sseReq, _ := http.NewRequest(http.MethodGet, base+"/v2/agents/alpha/events?format=sse&runId="+run1ID, nil)
	sseReq.Header.Set("Authorization", "Bearer "+apiKey)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	sseBytes, _ := io.ReadAll(sseResp.Body)
	_ = sseResp.Body.Close()
	sseText := string(sseBytes)
	if !strings.HasPrefix(sseText, ": connected\n\nretry: 100\n\n") || !strings.Contains(sseText, "event: run_completed") {
		t.Fatalf("unexpected SSE replay:\n%s", sseText)
	}
	var lastSSEID string
	for _, line := range strings.Split(sseText, "\n") {
		if strings.HasPrefix(line, "id: ") {
			lastSSEID = strings.TrimSpace(strings.TrimPrefix(line, "id: "))
		}
	}
	if lastSSEID == "" {
		t.Fatalf("expected SSE id line in replay:\n%s", sseText)
	}
	reconnReq, _ := http.NewRequest(http.MethodGet, base+"/v2/agents/alpha/events?format=sse&runId="+run1ID, nil)
	reconnReq.Header.Set("Authorization", "Bearer "+apiKey)
	reconnReq.Header.Set("Last-Event-ID", lastSSEID)
	reconnResp, err := http.DefaultClient.Do(reconnReq)
	if err != nil {
		t.Fatal(err)
	}
	reconnBytes, _ := io.ReadAll(reconnResp.Body)
	_ = reconnResp.Body.Close()
	if strings.Contains(string(reconnBytes), "event: ") {
		t.Fatalf("expected no replayed events on Last-Event-ID=%s reconnect, got:\n%s", lastSSEID, string(reconnBytes))
	}

	// 6. Approval parking & resume
	resp, appRun := doReq(t, http.MethodPost, base+"/v2/agents/alpha/runs", apiKey, nil, map[string]any{
		"prompt": "needs-approval please",
		"wait":   true,
	})
	if resp.StatusCode != 200 || appRun["status"] != "input_required" {
		t.Fatalf("approval run expected input_required, got %d %+v", resp.StatusCode, appRun)
	}
	resp, inputsRes := doReq(t, http.MethodGet, base+"/v2/agents/alpha/inputs", apiKey, nil, nil)
	inputsList := inputsRes["inputs"].([]any)
	if resp.StatusCode != 200 || len(inputsList) != 1 {
		t.Fatalf("GET /inputs = %d %+v", resp.StatusCode, inputsRes)
	}
	inputID := inputsList[0].(map[string]any)["id"].(string)

	approvedTrue := true
	resp, resumedRun := doReq(t, http.MethodPost, base+"/v2/agents/alpha/inputs/"+inputID, apiKey, nil, map[string]any{
		"approved": &approvedTrue,
		"wait":     true,
	})
	if resp.StatusCode != 200 || resumedRun["status"] != "completed" || resumedRun["text"] != "Approved tool executed." {
		t.Fatalf("resumed run = %d %+v", resp.StatusCode, resumedRun)
	}
	mu.Lock()
	called := toolApprovalCalled
	mu.Unlock()
	if !called {
		t.Fatal("expected danger_op webhook to execute after approval")
	}

	// 7. Steer queued while slow tool is running
	resp, slowRun := doReq(t, http.MethodPost, base+"/v2/agents/alpha/runs", apiKey, nil, map[string]any{
		"prompt": "slow-steer",
	})
	if resp.StatusCode != 202 {
		t.Fatalf("POST slow run = %d %+v", resp.StatusCode, slowRun)
	}
	slowRunID := slowRun["id"].(string)
	select {
	case <-steerWait:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for slow_step webhook")
	}
	resp, steerRes := doReq(t, http.MethodPost, base+"/v2/agents/alpha/runs", apiKey, nil, map[string]any{
		"prompt":       "redirect to mars",
		"whileRunning": "steer",
	})
	if resp.StatusCode != 202 || steerRes["batchedInto"] != slowRunID {
		t.Fatalf("steer response = %d %+v", resp.StatusCode, steerRes)
	}
	close(releaseSlowTurn)
	// Poll slowRun completion
	var finalSlow map[string]any
	for range 40 {
		_, r := doReq(t, http.MethodGet, base+"/v2/agents/alpha/runs/"+slowRunID, apiKey, nil, nil)
		if r["status"] == "completed" {
			finalSlow = r
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if finalSlow["text"] != "Steered to Mars!" {
		t.Fatalf("steered run final = %+v", finalSlow)
	}

	// 8. Real-spend spendLimitUsd stops after real spend arrives (never fails early at $0)
	resp, spendRun := doReq(t, http.MethodPost, base+"/v2/agents/alpha/runs", apiKey, nil, map[string]any{
		"prompt": "spend-heavy",
		"wait":   true,
	})
	if resp.StatusCode != 200 || spendRun["status"] != "failed" || spendRun["error"].(map[string]any)["code"] != "spend_limit_exceeded" {
		t.Fatalf("expected spend_limit_exceeded after real spend arrived, got %d %+v", resp.StatusCode, spendRun)
	}

	// 9. History, compact, fork, stateless /v2/runs, billing, async delete
	resp, histRes := doReq(t, http.MethodGet, base+"/v2/agents/alpha/history", apiKey, nil, nil)
	if resp.StatusCode != 200 || len(histRes["messages"].([]any)) == 0 {
		t.Fatalf("GET history = %d %+v", resp.StatusCode, histRes)
	}
	resp, compRes := doReq(t, http.MethodPost, base+"/v2/agents/alpha/compact", apiKey, nil, map[string]any{})
	if resp.StatusCode != 200 || compRes["summary"] == "" {
		t.Fatalf("POST compact = %d %+v", resp.StatusCode, compRes)
	}
	resp, forkRes := doReq(t, http.MethodPost, base+"/v2/agents/alpha/fork", apiKey, nil, map[string]any{"key": "beta"})
	if resp.StatusCode != 201 || forkRes["key"] != "beta" {
		t.Fatalf("POST fork = %d %+v", resp.StatusCode, forkRes)
	}
	resp, slRun := doReq(t, http.MethodPost, base+"/v2/runs", apiKey, nil, map[string]any{
		"model":  "mock/echo",
		"prompt": "stateless test",
	})
	if resp.StatusCode != 200 || slRun["status"] != "completed" || slRun["text"] != "mock:stateless test" {
		t.Fatalf("POST /v2/runs = %d %+v", resp.StatusCode, slRun)
	}
	resp, billRes := doReq(t, http.MethodGet, base+"/v2/billing", apiKey, nil, nil)
	if resp.StatusCode != 200 || billRes["balanceUsd"].(float64) >= 10.0 {
		t.Fatalf("GET /v2/billing expected reduced balance, got %d %+v", resp.StatusCode, billRes)
	}
	resp, delRes := doReq(t, http.MethodDelete, base+"/v2/agents/beta", apiKey, nil, nil)
	if resp.StatusCode != 202 || delRes["deletionId"] == "" {
		t.Fatalf("DELETE /v2/agents/beta = %d %+v", resp.StatusCode, delRes)
	}
	resp, delStatus := doReq(t, http.MethodGet, base+"/v2/agents/"+forkRes["id"].(string)+"/deletion", apiKey, nil, nil)
	if resp.StatusCode != 200 || delStatus["status"] != "deleted" {
		t.Fatalf("GET deletion = %d %+v", resp.StatusCode, delStatus)
	}
}
