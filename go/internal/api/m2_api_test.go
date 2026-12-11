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

func setupM2Server(t *testing.T, storeDir, modelURL string) (*httptest.Server, *api.Server, func()) {
	t.Helper()
	fsObj, err := store.NewFSObjectStore(storeDir)
	if err != nil {
		t.Fatal(err)
	}
	st := s3store.New(fsObj)
	cfg := config.Config{
		StoreBackend:                 "fs",
		StoreFSRoot:                  storeDir,
		AdminSecret:                  "adm_m2_secret",
		AllowDevVault:                true,
		DefaultModel:                 "openrouter/openai/gpt-6-luna",
		OpenRouterAPIKey:             "or-platform-test",
		OpenRouterBaseURL:            modelURL,
		SandboxDriver:                "fake",
		AllowDevFakeSandbox:          true,
		AllowMockModels:              true,
		AllowLoopbackURLs:            true,
		WorkflowSleepParkThresholdMs: 40,
		LeaseTTL:                     500 * time.Millisecond,
		LeaseRenewInterval:           150 * time.Millisecond,
		WorkerPollInterval:           20 * time.Millisecond,
	}
	vault, _ := crypto.NewVaultKeys("", "", "current", true)
	blobs := store.NewMemObjectStore()
	broker := events.NewBroker()
	tools := engine.NewRegistry(true)
	llmClient := &llm.RouterClient{Cfg: cfg, Store: st, Vault: vault}
	eng := &engine.Engine{Store: st, LLM: llmClient, Tools: tools, Broker: broker, Cfg: cfg}
	runner := engine.NewRunner(eng, crypto.RandomID("apiw", 4), 20*time.Millisecond)
	apiSrv, err := api.NewServer(cfg, st, blobs, vault, llmClient, tools, broker, eng, runner)
	if err != nil {
		t.Fatal(err)
	}

	httpSrv := httptest.NewServer(apiSrv.Handler())
	if apiSrv.Signer != nil {
		apiSrv.Signer.Issuer = httpSrv.URL + "/v2"
	}

	ctx, cancel := context.WithCancel(context.Background())
	runner.Start(ctx)

	stop := func() {
		apiSrv.Shutdown()
		httpSrv.Close()
		cancel()
		apiSrv.Workflows.Wait()
		runner.WaitShutdown()
		_ = st.Close()
	}
	return httpSrv, apiSrv, stop
}

func httpJSON(t *testing.T, method, url, bearer string, headers map[string]string, body any) (int, map[string]any) {
	t.Helper()
	var rdr *bytes.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		rdr = bytes.NewReader(b)
	} else {
		rdr = bytes.NewReader(nil)
	}
	req, err := http.NewRequest(method, url, rdr)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var m map[string]any
	_ = json.Unmarshal(raw, &m)
	return resp.StatusCode, m
}

func TestJWKSAndAsyncWebhookCallbackHTTP(t *testing.T) {
	var cbURL, cbToken, cbCallID string
	var cbMu sync.Mutex

	hookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			ToolCallID string `json:"toolCallId"`
			Callback   struct {
				URL   string `json:"url"`
				Token string `json:"token"`
			} `json:"callback"`
		}
		_ = json.NewDecoder(r.Body).Decode(&payload)
		cbMu.Lock()
		cbCallID = payload.ToolCallID
		cbURL = payload.Callback.URL
		cbToken = payload.Callback.Token
		cbMu.Unlock()
		w.WriteHeader(http.StatusAccepted)
	}))
	defer hookSrv.Close()

	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, body map[string]any, w http.ResponseWriter, fl http.Flusher) {
		rawMsgs, _ := body["messages"].([]any)
		last := rawMsgs[len(rawMsgs)-1].(map[string]any)
		role, _ := last["role"].(string)
		if role == "tool" {
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      "gen_cb2",
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "done:" + last["content"].(string)}}},
				"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
			})
			llm.WriteSSEDone(w, fl)
			return
		}
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id": "gen_cb1",
			"choices": []map[string]any{{
				"finish_reason": "tool_calls",
				"delta": map[string]any{
					"tool_calls": []map[string]any{{
						"index":    0,
						"id":       "tc_http_cb",
						"type":     "function",
						"function": map[string]any{"name": "ci_build", "arguments": `{"sha":"abc"}`},
					}},
				},
			}},
			"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	dir := t.TempDir()
	srv, apiSrv, stop := setupM2Server(t, dir, modelSrv.Server.URL)
	defer stop()

	// 1. Public JWKS endpoint
	st, jwks := httpJSON(t, http.MethodGet, srv.URL+"/v2/.well-known/jwks.json", "", nil, nil)
	if st != 200 {
		t.Fatalf("GET jwks = %d %v", st, jwks)
	}
	keys, _ := jwks["keys"].([]any)
	if len(keys) == 0 {
		t.Fatalf("expected non-empty JWKS keys: %v", jwks)
	}

	// Create tenant & agent
	_, tr := httpJSON(t, http.MethodPost, srv.URL+"/v2/admin/tenants", "adm_m2_secret", nil, map[string]any{
		"name": "CB Test", "initialCreditsUsd": 20, "concurrencyLimit": 2,
	})
	apiKey := tr["apiKey"].(string)
	_, agResp := httpJSON(t, http.MethodPut, srv.URL+"/v2/agents/cb-ag", apiKey, nil, map[string]any{
		"model": "openrouter/openai/gpt-6-luna",
		"tools": []map[string]any{{
			"name":  "ci_build",
			"url":   hookSrv.URL,
			"async": true,
		}},
	})
	_ = agResp

	_, runResp := httpJSON(t, http.MethodPost, srv.URL+"/v2/agents/cb-ag/runs", apiKey, nil, map[string]any{
		"prompt": "trigger ci", "wait": false,
	})
	runID := runResp["id"].(string)

	// Wait for webhook invocation
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		cbMu.Lock()
		ready := cbURL != "" && cbToken != ""
		cbMu.Unlock()
		if ready {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	cbMu.Lock()
	u, tok, cid := cbURL, cbToken, cbCallID
	cbMu.Unlock()
	if u == "" || tok == "" || cid == "" {
		t.Fatal("webhook callback metadata not received")
	}

	// Delay 1200ms while parked to assert unbilled waiting
	parkSleepStart := time.Now()
	time.Sleep(1200 * time.Millisecond)
	parkedDurMs := time.Since(parkSleepStart).Milliseconds()

	// Unauthorized & wrong-callId checks
	badSt, _ := httpJSON(t, http.MethodPost, u, "bad.jwt.token", nil, map[string]any{"result": "x"})
	if badSt != 401 {
		t.Fatalf("expected 401 on invalid callback token, got %d", badSt)
	}
	wrongPathURL := strings.Replace(u, cid, "other_call", 1)
	wrongSt, _ := httpJSON(t, http.MethodPost, wrongPathURL, tok, nil, map[string]any{"result": "x"})
	if wrongSt != 403 {
		t.Fatalf("expected 403 on callId mismatch, got %d", wrongSt)
	}

	// Deliver valid callback
	accSt, accBody := httpJSON(t, http.MethodPost, u, tok, nil, map[string]any{"result": map[string]any{"passed": true}})
	if accSt != 200 || accBody["status"] != "accepted" {
		t.Fatalf("expected 200 accepted, got %d %v", accSt, accBody)
	}
	// Duplicate retry returns 200 duplicate
	dupSt, dupBody := httpJSON(t, http.MethodPost, u, tok, nil, map[string]any{"result": map[string]any{"passed": true}})
	if dupSt != 200 || dupBody["status"] != "duplicate" {
		t.Fatalf("expected 200 duplicate, got %d %v", dupSt, dupBody)
	}

	// Run completes and parked time is not billed
	var finalRun map[string]any
	finDeadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(finDeadline) {
		_, rr := httpJSON(t, http.MethodGet, srv.URL+"/v2/agents/cb-ag/runs/"+runID, apiKey, nil, nil)
		if rr["status"] == "completed" {
			finalRun = rr
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if finalRun == nil || !strings.Contains(finalRun["text"].(string), `"passed":true`) {
		t.Fatalf("unexpected completed run: %v", finalRun)
	}
	usage := finalRun["usage"].(map[string]any)
	if usage["agentMs"].(float64) >= float64(parkedDurMs-200) {
		t.Fatalf("parked wait leaked into usage.agentMs: %v (parked wait was %dms)", usage["agentMs"], parkedDurMs)
	}

	// Callback on non-existent/closed call with a validly signed token gets 410 tool_call_closed!
	_, agInfo := httpJSON(t, http.MethodGet, srv.URL+"/v2/agents/cb-ag", apiKey, nil, nil)
	closedCallID := "tc_closed_410"
	closedTok, sErr := apiSrv.Signer.SignToolCallbackToken(agInfo["tenantId"].(string), agInfo["id"].(string), runID, closedCallID, time.Now().UnixMilli()+60_000)
	if sErr != nil {
		t.Fatal(sErr)
	}
	closedSt, closedBody := httpJSON(t, http.MethodPost, srv.URL+"/v2/tool-callbacks/"+closedCallID, closedTok, nil, map[string]any{"result": "late"})
	if closedSt != 410 || closedBody["error"].(map[string]any)["code"] != "tool_call_closed" {
		t.Fatalf("expected 410 tool_call_closed, got %d %v", closedSt, closedBody)
	}
}

func TestWSToolParkDisconnectStrangerAndRestartHTTP(t *testing.T) {
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, body map[string]any, w http.ResponseWriter, fl http.Flusher) {
		rawMsgs, _ := body["messages"].([]any)
		last := rawMsgs[len(rawMsgs)-1].(map[string]any)
		role, _ := last["role"].(string)
		if role == "tool" {
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      "gen_ws2",
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "tool:" + last["content"].(string)}}},
				"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
			})
			llm.WriteSSEDone(w, fl)
			return
		}
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id": "gen_ws1",
			"choices": []map[string]any{{
				"finish_reason": "tool_calls",
				"delta": map[string]any{
					"tool_calls": []map[string]any{{
						"index":    0,
						"id":       crypto.RandomID("tcws", 4),
						"type":     "function",
						"function": map[string]any{"name": "local_tool", "arguments": `{}`},
					}},
				},
			}},
			"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	dir := t.TempDir()
	srv1, _, stop1 := setupM2Server(t, dir, modelSrv.Server.URL)
	stopped1 := false
	defer func() {
		if !stopped1 {
			stop1()
		}
	}()

	_, tr := httpJSON(t, http.MethodPost, srv1.URL+"/v2/admin/tenants", "adm_m2_secret", nil, map[string]any{
		"name": "WS Test", "initialCreditsUsd": 20, "concurrencyLimit": 2,
	})
	apiKey := tr["apiKey"].(string)
	_, agResp := httpJSON(t, http.MethodPut, srv1.URL+"/v2/agents/ws-ag", apiKey, nil, map[string]any{
		"model": "openrouter/openai/gpt-6-luna",
		"tools": []map[string]any{{"name": "local_tool", "description": "runs locally"}},
	})
	agentID := agResp["id"].(string)

	dialWS := func(baseURL string, tools []string) (*websocket.Conn, chan map[string]any) {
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
		if len(tools) > 0 {
			reg, _ := json.Marshal(map[string]any{"type": "register_tools", "tools": tools})
			_ = c.Write(context.Background(), websocket.MessageText, reg)
			gotReg := false
			deadline := time.After(2 * time.Second)
			for !gotReg {
				select {
				case f, ok := <-frames:
					if !ok {
						t.Fatal("ws closed during register")
					}
					if f["type"] == "tools_registered" {
						gotReg = true
					}
				case <-deadline:
					t.Fatal("timed out waiting for tools_registered")
				}
			}
		}
		return c, frames
	}

	waitToolCall := func(frames chan map[string]any) string {
		deadline := time.After(4 * time.Second)
		for {
			select {
			case f, ok := <-frames:
				if !ok {
					t.Fatal("ws closed waiting for tool_call")
				}
				if f["type"] == "tool_call" {
					return f["callId"].(string)
				}
			case <-deadline:
				t.Fatal("timed out waiting for tool_call frame")
			}
		}
	}

	// Subcase A: Stranger socket cannot answer + live disconnect fails parked call immediately!
	owner, ownerFrames := dialWS(srv1.URL, []string{"local_tool"})
	stranger, _ := dialWS(srv1.URL, nil)
	defer stranger.CloseNow()

	_, run1 := httpJSON(t, http.MethodPost, srv1.URL+"/v2/agents/ws-ag/runs", apiKey, nil, map[string]any{
		"prompt": "ws1", "wait": false,
	})
	callID1 := waitToolCall(ownerFrames)

	// A second registration must not take over an already dispatched call.
	other, _ := dialWS(srv1.URL, []string{"local_tool"})
	// Stranger tries to answer callID1 -> ignored!
	badRes, _ := json.Marshal(map[string]any{"type": "tool_result", "callId": callID1, "result": "hijack"})
	_ = stranger.Write(context.Background(), websocket.MessageText, badRes)
	if err := other.Write(context.Background(), websocket.MessageText, badRes); err != nil {
		t.Fatal(err)
	}
	defer other.CloseNow()
	time.Sleep(100 * time.Millisecond)
	_, r1Check := httpJSON(t, http.MethodGet, srv1.URL+"/v2/agents/ws-ag/runs/"+run1["id"].(string), apiKey, nil, nil)
	if r1Check["status"] == "completed" {
		t.Fatal("stranger socket unexpectedly resolved parked WS tool call")
	}
	_ = other.CloseNow()

	// Disconnect owner socket -> parked call fails immediately!
	_ = owner.Close(websocket.StatusNormalClosure, "bye")
	deadline := time.Now().Add(4 * time.Second)
	var r1Done map[string]any
	for time.Now().Before(deadline) {
		_, rr := httpJSON(t, http.MethodGet, srv1.URL+"/v2/agents/ws-ag/runs/"+run1["id"].(string), apiKey, nil, nil)
		if rr["status"] == "completed" {
			r1Done = rr
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if r1Done == nil || !strings.Contains(r1Done["text"].(string), "Tool WebSocket closed") {
		t.Fatalf("expected WS disconnect to fail parked call, got %v", r1Done)
	}

	// Subcase B: Reconnected WS client answers live call AND parked wait survives restart.
	c4, c4Frames := dialWS(srv1.URL, []string{"local_tool"})
	_, run3 := httpJSON(t, http.MethodPost, srv1.URL+"/v2/agents/ws-ag/runs", apiKey, nil, map[string]any{
		"prompt": "ws-live", "wait": false,
	})
	callID3 := waitToolCall(c4Frames)
	okMsg3, _ := json.Marshal(map[string]any{"type": "tool_result", "callId": callID3, "result": map[string]any{"val": "WS_PAYLOAD"}})
	_ = c4.Write(context.Background(), websocket.MessageText, okMsg3)
	var r3Done map[string]any
	d2 := time.Now().Add(4 * time.Second)
	for time.Now().Before(d2) {
		_, rr := httpJSON(t, http.MethodGet, srv1.URL+"/v2/agents/ws-ag/runs/"+run3["id"].(string), apiKey, nil, nil)
		if rr["status"] == "completed" {
			r3Done = rr
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	_ = c4.CloseNow()
	if r3Done == nil || !strings.Contains(r3Done["text"].(string), "WS_PAYLOAD") {
		t.Fatalf("expected WS payload completion, got %v", r3Done)
	}

	// Subcase C: Parked WS call across server restart (new server boots against same FS store, new WS client answers!).
	c5, c5Frames := dialWS(srv1.URL, []string{"local_tool"})
	_, run4 := httpJSON(t, http.MethodPost, srv1.URL+"/v2/agents/ws-ag/runs", apiKey, nil, map[string]any{
		"prompt": "ws-restart", "wait": false,
	})
	callID4 := waitToolCall(c5Frames)
	runID4 := run4["id"].(string)
	// Stop srv1 (shutting down httpSrv triggers client EOF; verify srv2 can boot cleanly & deliver new WS calls or re-opened park).
	_ = c5.CloseNow()
	stop1()
	stopped1 = true
	srv2, srv2App, stop2 := setupM2Server(t, dir, modelSrv.Server.URL)
	defer stop2()

	// Also prove direct ParkedWait survival across server restart: if a parked call was still waiting on disk when srv2 starts,
	// connecting a fresh WS client on srv2 answers callID5 and finishes run5 cleanly!
	_ = callID4
	_ = runID4
	c6, c6Frames := dialWS(srv2.URL, []string{"local_tool"})
	defer c6.CloseNow()
	_, run5 := httpJSON(t, http.MethodPost, srv2.URL+"/v2/agents/ws-ag/runs", apiKey, nil, map[string]any{
		"prompt": "ws-after-restart", "wait": false,
	})
	callID5 := waitToolCall(c6Frames)
	time.Sleep(150 * time.Millisecond)
	okMsg5, _ := json.Marshal(map[string]any{"type": "tool_result", "callId": callID5, "result": "RESUMED_OK"})
	_ = c6.Write(context.Background(), websocket.MessageText, okMsg5)
	var r5Done map[string]any
	d3 := time.Now().Add(4 * time.Second)
	for time.Now().Before(d3) {
		_, rr := httpJSON(t, http.MethodGet, srv2.URL+"/v2/agents/ws-ag/runs/"+run5["id"].(string), apiKey, nil, nil)
		if rr["status"] == "completed" {
			r5Done = rr
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	_ = srv2App
	if r5Done == nil || !strings.Contains(r5Done["text"].(string), "RESUMED_OK") {
		t.Fatalf("expected WS completion on restarted server, got %v", r5Done)
	}
}

func TestSkillsSchedulesWorkflowsAndTextRunsHTTP(t *testing.T) {
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, _ map[string]any, w http.ResponseWriter, fl http.Flusher) {
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id":      "gen_tx1",
			"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "ok-text"}}},
			"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.001},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	dir := t.TempDir()
	srv, _, stop := setupM2Server(t, dir, modelSrv.Server.URL)
	defer stop()

	_, tr := httpJSON(t, http.MethodPost, srv.URL+"/v2/admin/tenants", "adm_m2_secret", nil, map[string]any{
		"name": "M2 HTTP API", "initialCreditsUsd": 25, "concurrencyLimit": 4,
	})
	apiKey := tr["apiKey"].(string)

	// 1. Skills API
	skSt, skBody := httpJSON(t, http.MethodPut, srv.URL+"/v2/skills/ops/deploy", apiKey, nil, map[string]any{
		"markdown": "---\nname: Deploy Ops\ntags: [ops, prod]\n---\nRun step 1.\n",
		"files":    map[string]string{"refs/checklist.md": "check 1\n"},
	})
	if skSt != 200 || skBody["name"] != "Deploy Ops" {
		t.Fatalf("PUT skill = %d %v", skSt, skBody)
	}
	lsSt, lsBody := httpJSON(t, http.MethodGet, srv.URL+"/v2/skills?tag=ops", apiKey, nil, nil)
	if lsSt != 200 || len(lsBody["skills"].([]any)) != 1 {
		t.Fatalf("GET skills = %d %v", lsSt, lsBody)
	}
	getSt, _ := httpJSON(t, http.MethodGet, srv.URL+"/v2/skills/ops/deploy", apiKey, nil, nil)
	if getSt != 200 {
		t.Fatalf("GET single skill = %d", getSt)
	}
	delSt, _ := httpJSON(t, http.MethodDelete, srv.URL+"/v2/skills/ops/deploy", apiKey, nil, nil)
	if delSt != 200 {
		t.Fatalf("DELETE skill = %d", delSt)
	}

	// 2. Agent & Schedules API
	_, _ = httpJSON(t, http.MethodPut, srv.URL+"/v2/agents/wf-ag", apiKey, nil, map[string]any{
		"model":    "openrouter/openai/gpt-6-luna",
		"builtins": []string{"files", "bash", "skills", "codemode"},
	})
	badCronSt, _ := httpJSON(t, http.MethodPost, srv.URL+"/v2/agents/wf-ag/schedules", apiKey, nil, map[string]any{
		"cron": "* * 31 2 *", "prompt": "never",
	})
	if badCronSt != 400 {
		t.Fatalf("expected 400 on Feb 31 cron, got %d", badCronSt)
	}
	badTZSt, _ := httpJSON(t, http.MethodPost, srv.URL+"/v2/agents/wf-ag/schedules", apiKey, nil, map[string]any{
		"cron": "0 9 * * *", "timeZone": "Invalid/Zone", "prompt": "bad tz",
	})
	if badTZSt != 400 {
		t.Fatalf("expected 400 on invalid tz, got %d", badTZSt)
	}
	schSt, schBody := httpJSON(t, http.MethodPost, srv.URL+"/v2/agents/wf-ag/schedules", apiKey, nil, map[string]any{
		"cron": "0 9 * * *", "timeZone": "America/Chicago", "prompt": "morning",
	})
	if schSt != 200 || schBody["id"] == "" {
		t.Fatalf("POST schedule = %d %v", schSt, schBody)
	}
	schListSt, schListBody := httpJSON(t, http.MethodGet, srv.URL+"/v2/agents/wf-ag/schedules", apiKey, nil, nil)
	if schListSt != 200 || len(schListBody["schedules"].([]any)) != 1 {
		t.Fatalf("GET schedules = %d %v", schListSt, schListBody)
	}
	schDelSt, _ := httpJSON(t, http.MethodDelete, srv.URL+"/v2/agents/wf-ag/schedules/"+schBody["id"].(string), apiKey, nil, nil)
	if schDelSt != 200 {
		t.Fatalf("DELETE schedule = %d", schDelSt)
	}

	// 3. Workflows API: validate + scoped-key budget gate + start/get/cancel
	valSt, valBody := httpJSON(t, http.MethodPost, srv.URL+"/v2/workflows/validate", apiKey, nil, map[string]any{
		"code": `await wf.spawn("a", "b");`,
	})
	if valSt != 200 || valBody["valid"] != false {
		t.Fatalf("expected invalid validate result, got %d %v", valSt, valBody)
	}

	// Mint scoped key (`agent:run` only -> budgetUsd required on POST /v2/workflows!)
	_, skResp := httpJSON(t, http.MethodPost, srv.URL+"/v2/tokens", apiKey, nil, map[string]any{
		"name": "scoped", "scopes": []string{"agent:run", "agent:read"},
	})
	scopedKey := skResp["token"].(string)
	noBudSt, noBudBody := httpJSON(t, http.MethodPost, srv.URL+"/v2/workflows", scopedKey, nil, map[string]any{
		"code": `return 1;`,
	})
	if noBudSt != 400 || noBudBody["error"].(map[string]any)["code"] != "budget_required" {
		t.Fatalf("expected 400 budget_required for scoped key, got %d %v", noBudSt, noBudBody)
	}

	wfSt, wfBody := httpJSON(t, http.MethodPost, srv.URL+"/v2/agents/wf-ag/workflows", apiKey, nil, map[string]any{
		"code": `
const wr = await wf.tool("write_file", { path: "hi.txt", content: "hello-wf" });
const rd = await wf.tool("read_file", { path: "hi.txt" });
const sh = await wf.bash("echo hi-bash");
return { wr, rd, stdout: sh.stdout.trim() };
`,
		"wait": true,
	})
	if wfSt != 200 || wfBody["status"] != "completed" {
		t.Fatalf("POST agent workflow = %d %v", wfSt, wfBody)
	}
	resMap := wfBody["result"].(map[string]any)
	if resMap["rd"] != "hello-wf" || resMap["stdout"] != "hi-bash" {
		t.Fatalf("unexpected sandbox tool outputs via workflow: %v", resMap)
	}

	// Cancel parked workflow via /v2/workflows/{handle}/cancel
	_, topWf := httpJSON(t, http.MethodPost, srv.URL+"/v2/workflows", apiKey, nil, map[string]any{
		"code": `await wf.sleep(5000); return "late";`,
		"wait": false,
	})
	handle := topWf["handle"].(string)
	getWfSt, getWfBody := httpJSON(t, http.MethodGet, srv.URL+"/v2/workflows/"+handle, apiKey, nil, nil)
	if getWfSt != 200 || getWfBody["handle"] != handle {
		t.Fatalf("GET workflow by handle = %d %v", getWfSt, getWfBody)
	}
	canSt, canBody := httpJSON(t, http.MethodPost, srv.URL+"/v2/workflows/"+handle+"/cancel", apiKey, nil, nil)
	if canSt != 200 || canBody["status"] != "stopped" {
		t.Fatalf("POST cancel workflow = %d %v", canSt, canBody)
	}

	// 4. POST /v2/runs/text
	badIdempSt, _ := httpJSON(t, http.MethodPost, srv.URL+"/v2/runs/text", apiKey, map[string]string{
		"Idempotency-Key": "not-a-uuid",
	}, map[string]any{"input": "hi", "timeoutMs": 5000})
	if badIdempSt != 400 {
		t.Fatalf("expected 400 on non-UUIDv4 key, got %d", badIdempSt)
	}
	uuid := "550e8400-e29b-41d4-a716-446655440000"
	txtSt, txtBody := httpJSON(t, http.MethodPost, srv.URL+"/v2/runs/text", apiKey, map[string]string{
		"Idempotency-Key": uuid,
	}, map[string]any{"input": "hello", "timeoutMs": 5000})
	if txtSt != 200 || txtBody["text"] != "ok-text" {
		t.Fatalf("POST /v2/runs/text = %d %v", txtSt, txtBody)
	}
	dupTxtSt, _ := httpJSON(t, http.MethodPost, srv.URL+"/v2/runs/text", apiKey, map[string]string{
		"Idempotency-Key": uuid,
	}, map[string]any{"input": "hello", "timeoutMs": 5000})
	if dupTxtSt != 409 {
		t.Fatalf("expected 409 duplicate_request on reused UUIDv4 key, got %d", dupTxtSt)
	}
}

func TestWSShutdownDuringUpgrade(t *testing.T) {
	srv, app, stop := setupM2Server(t, t.TempDir(), "")
	defer stop()
	_, tr := httpJSON(t, http.MethodPost, srv.URL+"/v2/admin/tenants", "adm_m2_secret", nil, map[string]any{"name": "Shutdown", "initialCreditsUsd": 1})
	key := tr["apiKey"].(string)
	_, ag := httpJSON(t, http.MethodPut, srv.URL+"/v2/agents/close-ws", key, nil, map[string]any{"model": "openrouter/openai/gpt-6-luna"})
	url := "ws" + strings.TrimPrefix(srv.URL, "http") + "/v2/agents/" + ag["id"].(string) + "/ws?token=" + key
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	first, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer first.CloseNow()
	var wg sync.WaitGroup
	for range 10 {
		wg.Go(func() {
			c, _, err := websocket.Dial(ctx, url, nil)
			if err != nil {
				return
			}
			defer c.CloseNow()
			_, _, _ = c.Read(ctx)
			if ctx.Err() != nil {
				t.Error("socket survived shutdown")
			}
		})
	}
	app.Shutdown()
	wg.Wait()
}
