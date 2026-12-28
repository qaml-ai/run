package api_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/api"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

const scaleOutIssuer = "http://camelrun-scaleout.local/v2"

// TestScaleOutWorkerProcess runs one independent Go worker/API OS process against the
// shared HTTP SigV4 S3 mock server during TestMultiWorkerScaleOutOverHTTPS3.
func TestScaleOutWorkerProcess(t *testing.T) {
	if os.Getenv("CAMELRUN_SCALEOUT_HELPER") != "1" {
		return
	}
	s3URL := os.Getenv("CAMELRUN_SCALEOUT_S3_URL")
	modelURL := os.Getenv("CAMELRUN_SCALEOUT_MODEL_URL")
	addrFile := os.Getenv("CAMELRUN_SCALEOUT_ADDR_FILE")
	workerID := os.Getenv("CAMELRUN_SCALEOUT_WORKER_ID")

	blobs := store.NewS3ObjectStore(s3URL, "camelrun-scaleout", "us-east-1", "test-ak", "test-sk")
	st := s3store.New(blobs)
	defer st.Close()

	cfg := config.Config{
		StoreBackend:            "s3",
		S3Endpoint:              s3URL,
		S3Bucket:                "camelrun-scaleout",
		S3Region:                "us-east-1",
		S3AccessKey:             "test-ak",
		S3SecretKey:             "test-sk",
		AdminSecret:             "adm_scaleout",
		AllowDevVault:           true,
		ToolIdentityIssuer:      scaleOutIssuer,
		DefaultModel:            "openrouter/openai/gpt-6-luna",
		OpenRouterAPIKey:        "or-scaleout",
		OpenRouterBaseURL:       modelURL,
		OpenRouterPricesURL:     modelURL + "/models",
		OpenRouterGenerationURL: modelURL + "/generation",
		SandboxDriver:           "fake",
		AllowDevFakeSandbox:     true,
		SandboxDir:              t.TempDir(),
		AllowMockModels:         true,
		AllowLoopbackURLs:       true,
		LeaseTTL:                600 * time.Millisecond,
		LeaseRenewInterval:      180 * time.Millisecond,
		WorkerPollInterval:      20 * time.Millisecond,
	}
	vault, _ := crypto.NewVaultKeys("", "", "current", true)
	broker := events.NewBroker()
	tools := engine.NewRegistry(true)
	llmClient := &llm.RouterClient{Cfg: cfg, Store: st, Vault: vault}
	eng := &engine.Engine{Store: st, LLM: llmClient, Tools: tools, Broker: broker, Cfg: cfg}
	runner := engine.NewRunner(eng, workerID, 20*time.Millisecond)
	runner.MaxConcurrentRuns = 16

	apiSrv, err := api.NewServer(cfg, st, blobs, vault, llmClient, tools, broker, eng, runner)
	if err != nil {
		fmt.Fprintf(os.Stderr, "scaleout NewServer: %v\n", err)
		os.Exit(2)
	}
	httpSrv := httptest.NewServer(apiSrv.Handler())
	runner.Start(context.Background())

	if err := os.WriteFile(addrFile, []byte(httpSrv.URL), 0o600); err != nil {
		fmt.Fprintf(os.Stderr, "scaleout write addr: %v\n", err)
		os.Exit(2)
	}
	select {}
}

type scaleOutS3Server struct {
	srv      *httptest.Server
	mem      *store.MemObjectStore
	limitMax int

	mu                   sync.Mutex
	maxObservedBusy      int
	concurrencyViolation int
	runnablePrefixes     map[string]int64
	timerPrefixes        map[string]int64
	enqueuedAt           map[string]time.Time
	claimedSeen          map[string]bool
	claimLatencies       []time.Duration
}

func newScaleOutS3Server(concLimit int) *scaleOutS3Server {
	s := &scaleOutS3Server{
		mem:              store.NewMemObjectStore(),
		limitMax:         concLimit,
		runnablePrefixes: make(map[string]int64),
		timerPrefixes:    make(map[string]int64),
		enqueuedAt:       make(map[string]time.Time),
		claimedSeen:      make(map[string]bool),
	}

	inspectPut := func(key string, body []byte) {
		switch {
		case strings.HasPrefix(key, "queue/runnable/"):
			var q struct {
				RunID string `json:"runId"`
			}
			if json.Unmarshal(body, &q) == nil && q.RunID != "" {
				s.mu.Lock()
				if _, exists := s.enqueuedAt[q.RunID]; !exists {
					s.enqueuedAt[q.RunID] = time.Now()
				}
				s.mu.Unlock()
			}
		case strings.HasPrefix(key, "agents/") && strings.HasSuffix(key, "/head.json"):
			var h struct {
				ActiveRun *struct {
					ID     string `json:"id"`
					Status string `json:"status"`
				} `json:"activeRun"`
			}
			if json.Unmarshal(body, &h) == nil && h.ActiveRun != nil && h.ActiveRun.Status == "running" {
				s.mu.Lock()
				if t0, ok := s.enqueuedAt[h.ActiveRun.ID]; ok && !s.claimedSeen[h.ActiveRun.ID] {
					s.claimedSeen[h.ActiveRun.ID] = true
					s.claimLatencies = append(s.claimLatencies, time.Since(t0))
				}
				s.mu.Unlock()
			}
		case strings.HasPrefix(key, "tenants/") && strings.HasSuffix(key, "/concurrency.json"):
			var cd struct {
				ActiveSlots map[string]struct {
					AgentID   string `json:"agentId"`
					ExpiresAt int64  `json:"expiresAt"`
				} `json:"activeSlots"`
			}
			if json.Unmarshal(body, &cd) == nil {
				now := time.Now().UnixMilli()
				busy := make(map[string]bool, len(cd.ActiveSlots))
				for _, sl := range cd.ActiveSlots {
					if sl.ExpiresAt > now {
						busy[sl.AgentID] = true
					}
				}
				n := len(busy)
				s.mu.Lock()
				if n > s.maxObservedBusy {
					s.maxObservedBusy = n
				}
				if s.limitMax > 0 && n > s.limitMax {
					s.concurrencyViolation++
				}
				s.mu.Unlock()
			}
		}
	}

	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 ") {
			http.Error(w, "missing sigv4", http.StatusForbidden)
			return
		}
		if r.Method == http.MethodGet && strings.TrimSuffix(r.URL.Path, "/") == "/camelrun-scaleout" && r.URL.Query().Get("list-type") == "2" {
			prefix := r.URL.Query().Get("prefix")
			startAfter := r.URL.Query().Get("start-after")
			lim, _ := strconv.Atoi(r.URL.Query().Get("max-keys"))

			if strings.HasPrefix(prefix, "queue/runnable/") {
				s.mu.Lock()
				s.runnablePrefixes[prefix]++
				s.mu.Unlock()
			} else if strings.HasPrefix(prefix, "timers/") {
				s.mu.Lock()
				s.timerPrefixes[prefix]++
				s.mu.Unlock()
			}

			items, _ := s.mem.List(r.Context(), prefix, startAfter, lim)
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

		key := strings.TrimPrefix(r.URL.Path, "/camelrun-scaleout/")
		switch r.Method {
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			if r.Header.Get("If-None-Match") == "*" {
				meta, err := s.mem.PutIfNotExists(r.Context(), key, body, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
				inspectPut(key, body)
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusOK)
				return
			}
			if etag := r.Header.Get("If-Match"); etag != "" {
				meta, err := s.mem.PutIfMatch(r.Context(), key, etag, body, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
				inspectPut(key, body)
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusOK)
				return
			}
			meta, _ := s.mem.Put(r.Context(), key, body, r.Header.Get("Content-Type"))
			inspectPut(key, body)
			w.Header().Set("ETag", meta.ETag)
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			data, meta, err := s.mem.Get(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.Header().Set("Content-Type", meta.ContentType)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
		case http.MethodHead:
			_, meta, err := s.mem.Get(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.Header().Set("Content-Length", strconv.FormatInt(meta.Size, 10))
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			_ = s.mem.Delete(r.Context(), key)
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	return s
}

func spawnScaleOutWorker(t *testing.T, s3URL, modelURL, workerID string) (*exec.Cmd, string) {
	t.Helper()
	addrFile := filepath.Join(t.TempDir(), workerID+".addr")
	cmd := exec.Command(os.Args[0], "-test.run=^TestScaleOutWorkerProcess$")
	cmd.Env = append(os.Environ(),
		"CAMELRUN_SCALEOUT_HELPER=1",
		"CAMELRUN_SCALEOUT_S3_URL="+s3URL,
		"CAMELRUN_SCALEOUT_MODEL_URL="+modelURL,
		"CAMELRUN_SCALEOUT_ADDR_FILE="+addrFile,
		"CAMELRUN_SCALEOUT_WORKER_ID="+workerID,
	)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatalf("start scaleout worker %s: %v", workerID, err)
	}
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
			_, _ = cmd.Process.Wait()
		}
	})
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		if b, err := os.ReadFile(addrFile); err == nil && strings.TrimSpace(string(b)) != "" {
			return cmd, strings.TrimSpace(string(b))
		}
		time.Sleep(15 * time.Millisecond)
	}
	_ = cmd.Process.Kill()
	t.Fatalf("scaleout worker %s did not publish listen addr in time", workerID)
	return nil, ""
}

func TestMultiWorkerScaleOutOverHTTPS3(t *testing.T) {
	const (
		numWorkers       = 4
		concurrencyLimit = 8
		numSyncRuns      = 20
		numAsyncRuns     = 20
		numTimeoutRuns   = 7
		numScheduleRuns  = 7
		totalRuns        = numSyncRuns + numAsyncRuns + numTimeoutRuns + numScheduleRuns // 54
	)

	s3Mock := newScaleOutS3Server(concurrencyLimit)
	defer s3Mock.srv.Close()

	// Track live worker HTTP base URLs so async webhook callbacks can target ANY live worker!
	var workersMu sync.Mutex
	type workerHandle struct {
		id  string
		cmd *exec.Cmd
		url string
	}
	workers := make([]*workerHandle, numWorkers)
	liveURLs := func() []string {
		workersMu.Lock()
		defer workersMu.Unlock()
		var urls []string
		for _, w := range workers {
			if w != nil && w.url != "" {
				urls = append(urls, w.url)
			}
		}
		return urls
	}

	var toolMu sync.Mutex
	toolExecCounts := map[string]int{}
	toolKindByID := map[string]string{}

	hookClient := &http.Client{Timeout: 5 * time.Second}
	hookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			ToolCallID string         `json:"toolCallId"`
			Tool       string         `json:"tool"`
			Arguments  map[string]any `json:"arguments"`
			Callback   struct {
				URL   string `json:"url"`
				Token string `json:"token"`
			} `json:"callback"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		toolMu.Lock()
		toolExecCounts[body.ToolCallID]++
		toolKindByID[body.ToolCallID] = body.Tool
		toolMu.Unlock()

		switch body.Tool {
		case "sync_op":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "callId": body.ToolCallID})
		case "async_cb_op":
			w.WriteHeader(http.StatusAccepted)
			callID := body.ToolCallID
			tok := body.Callback.Token
			go func() {
				time.Sleep(120 * time.Millisecond)
				payload, _ := json.Marshal(map[string]any{"result": map[string]any{"asyncOk": true, "callId": callID}})
				for attempt := 0; attempt < 25; attempt++ {
					urls := liveURLs()
					if len(urls) == 0 {
						time.Sleep(25 * time.Millisecond)
						continue
					}
					targetBase := urls[attempt%len(urls)]
					req, _ := http.NewRequest(http.MethodPost, targetBase+"/v2/tool-callbacks/"+url.PathEscape(callID), bytes.NewReader(payload))
					req.Header.Set("Content-Type", "application/json")
					req.Header.Set("Authorization", "Bearer "+tok)
					resp, err := hookClient.Do(req)
					if err == nil {
						resp.Body.Close()
						if resp.StatusCode == http.StatusOK {
							return
						}
					}
					time.Sleep(30 * time.Millisecond)
				}
			}()
		case "timeout_op":
			// Never send callback -> durable park_timeout timer expires and wakes the run!
			w.WriteHeader(http.StatusAccepted)
		}
	}))
	defer hookSrv.Close()

	var tcSeq atomic.Int64
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, body map[string]any, w http.ResponseWriter, fl http.Flusher) {
		rawMsgs, _ := body["messages"].([]any)
		last := rawMsgs[len(rawMsgs)-1].(map[string]any)
		role, _ := last["role"].(string)
		content, _ := last["content"].(string)

		if role == "tool" {
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      crypto.RandomID("gen_s2", 6),
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "done:" + content}}},
				"usage":   map[string]any{"prompt_tokens": 20, "completion_tokens": 10, "cost": 0.01},
			})
			llm.WriteSSEDone(w, fl)
			return
		}

		var toolName, argsJSON string
		switch {
		case strings.HasPrefix(content, "kind:sync"):
			toolName = "sync_op"
			argsJSON = `{"mode":"sync"}`
		case strings.HasPrefix(content, "kind:async"):
			toolName = "async_cb_op"
			argsJSON = `{"mode":"async"}`
		case strings.HasPrefix(content, "kind:timeout"):
			toolName = "timeout_op"
			argsJSON = `{"mode":"timeout"}`
		default:
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      crypto.RandomID("gen_sched", 6),
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "sched:" + content}}},
				"usage":   map[string]any{"prompt_tokens": 20, "completion_tokens": 10, "cost": 0.01},
			})
			llm.WriteSSEDone(w, fl)
			return
		}

		tcID := fmt.Sprintf("tc_so_%d", tcSeq.Add(1))
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id": crypto.RandomID("gen_s1", 6),
			"choices": []map[string]any{{
				"finish_reason": "tool_calls",
				"delta": map[string]any{
					"tool_calls": []map[string]any{{
						"index": 0,
						"id":    tcID,
						"type":  "function",
						"function": map[string]any{
							"name":      toolName,
							"arguments": argsJSON,
						},
					}},
				},
			}},
			"usage": map[string]any{"prompt_tokens": 20, "completion_tokens": 10, "cost": 0.01},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	// Boot N=4 separate Go OS worker processes!
	for i := 0; i < numWorkers; i++ {
		wid := fmt.Sprintf("so-w%d-0", i)
		cmd, baseURL := spawnScaleOutWorker(t, s3Mock.srv.URL, modelSrv.Server.URL, wid)
		workers[i] = &workerHandle{id: wid, cmd: cmd, url: baseURL}
	}

	httpReqOnLive := func(idx int, method, path, tok string, body any) (int, map[string]any) {
		for try := 0; try < 12; try++ {
			urls := liveURLs()
			if len(urls) == 0 {
				time.Sleep(25 * time.Millisecond)
				continue
			}
			base := urls[(idx+try)%len(urls)]
			var rdr io.Reader
			if body != nil {
				b, _ := json.Marshal(body)
				rdr = bytes.NewReader(b)
			}
			req, _ := http.NewRequest(method, base+path, rdr)
			if body != nil {
				req.Header.Set("Content-Type", "application/json")
			}
			if tok != "" {
				req.Header.Set("Authorization", "Bearer "+tok)
			}
			resp, err := hookClient.Do(req)
			if err != nil {
				time.Sleep(25 * time.Millisecond)
				continue
			}
			raw, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			var m map[string]any
			_ = json.Unmarshal(raw, &m)
			return resp.StatusCode, m
		}
		t.Fatalf("%s %s failed across live workers", method, path)
		return 0, nil
	}

	// Bootstrap tenant (`ConcurrencyLimit: 8`, high credits & RPM) via worker 0.
	stTen, tr := httpReqOnLive(0, http.MethodPost, "/v2/admin/tenants", "adm_scaleout", map[string]any{
		"name": "ScaleOut Tenant", "initialCreditsUsd": 100.0, "concurrencyLimit": concurrencyLimit, "rateLimitRpm": 10000,
	})
	if stTen != 201 {
		t.Fatalf("POST admin tenant = %d %v", stTen, tr)
	}
	tenID := tr["tenantId"].(string)
	apiKey := tr["apiKey"].(string)

	type agentSpec struct {
		idx       int
		agentKey  string
		agentID   string
		kind      string // "sync" | "async" | "timeout" | "schedule"
		runID     string
		scheduled bool
	}

	specs := make([]*agentSpec, 0, totalRuns)
	for i := 0; i < totalRuns; i++ {
		kind := "schedule"
		var toolsSpec []map[string]any
		switch {
		case i < numSyncRuns:
			kind = "sync"
			toolsSpec = []map[string]any{{"name": "sync_op", "url": hookSrv.URL, "async": false, "mutating": true}}
		case i < numSyncRuns+numAsyncRuns:
			kind = "async"
			toolsSpec = []map[string]any{{"name": "async_cb_op", "url": hookSrv.URL, "async": true, "mutating": true, "callbackTimeoutMs": 20000}}
		case i < numSyncRuns+numAsyncRuns+numTimeoutRuns:
			kind = "timeout"
			toolsSpec = []map[string]any{{"name": "timeout_op", "url": hookSrv.URL, "async": true, "mutating": true, "callbackTimeoutMs": 1000}}
		default:
			kind = "schedule"
		}
		key := fmt.Sprintf("so-%s-%02d", kind, i)
		stAg, agRes := httpReqOnLive(i, http.MethodPut, "/v2/agents/"+key, apiKey, map[string]any{
			"model": "openrouter/openai/gpt-6-luna",
			"tools": toolsSpec,
		})
		if stAg != 200 && stAg != 201 {
			t.Fatalf("PUT agent %s = %d %v", key, stAg, agRes)
		}
		specs = append(specs, &agentSpec{
			idx:       i,
			agentKey:  key,
			agentID:   agRes["id"].(string),
			kind:      kind,
			scheduled: kind == "schedule",
		})
	}

	// Create 7 due schedules first so timers fire into the concurrency storm alongside the 47 runs.
	tStart := time.Now()
	for _, sp := range specs {
		if !sp.scheduled {
			continue
		}
		stSch, schRes := httpReqOnLive(sp.idx, http.MethodPost, "/v2/agents/"+sp.agentKey+"/schedules", apiKey, map[string]any{
			"runAt":   time.Now().UnixMilli() + 80 + int64((sp.idx%7)*20),
			"prompt":  fmt.Sprintf("cron-%d", sp.idx),
			"enabled": true,
		})
		if stSch != 200 && stSch != 201 {
			t.Fatalf("POST schedule %s = %d %v", sp.agentKey, stSch, schRes)
		}
	}

	// Submit all 47 API runs concurrently across workers, backing off cleanly on 429 concurrency_limit_exceeded!
	var submitWg sync.WaitGroup
	for _, sp := range specs {
		if sp.scheduled {
			continue
		}
		submitWg.Add(1)
		go func(s *agentSpec) {
			defer submitWg.Done()
			for attempt := 0; attempt < 400; attempt++ {
				stR, res := httpReqOnLive(s.idx+attempt, http.MethodPost, "/v2/agents/"+s.agentKey+"/runs", apiKey, map[string]any{
					"prompt":         fmt.Sprintf("kind:%s id:%d", s.kind, s.idx),
					"idempotencyKey": fmt.Sprintf("so-%s-%02d", s.kind, s.idx),
					"wait":           false,
				})
				if stR == 202 || stR == 201 || stR == 200 {
					s.runID = res["id"].(string)
					return
				}
				time.Sleep(time.Duration(25+rand.Intn(35)) * time.Millisecond)
			}
			t.Errorf("timed out submitting run for %s", s.agentKey)
		}(sp)
	}

	// Random SIGKILL + replacement worker chaos loop!
	chaosDone := make(chan struct{})
	var killsDone atomic.Int64
	go func() {
		defer close(chaosDone)
		rng := rand.New(rand.NewSource(42))
		for killRound := 1; killRound <= 3; killRound++ {
			time.Sleep(450 * time.Millisecond)
			slot := rng.Intn(numWorkers)

			workersMu.Lock()
			victim := workers[slot]
			// Mark victim URL unavailable for client submission retries right as we SIGKILL it.
			victimCmd := victim.cmd
			workers[slot] = &workerHandle{id: victim.id, cmd: victimCmd, url: ""}
			workersMu.Unlock()

			if victimCmd != nil && victimCmd.Process != nil {
				_ = victimCmd.Process.Signal(syscall.SIGKILL)
				_, _ = victimCmd.Process.Wait()
			}
			killsDone.Add(1)

			newID := fmt.Sprintf("so-w%d-%d", slot, killRound)
			newCmd, newURL := spawnScaleOutWorker(t, s3Mock.srv.URL, modelSrv.Server.URL, newID)
			workersMu.Lock()
			workers[slot] = &workerHandle{id: newID, cmd: newCmd, url: newURL}
			workersMu.Unlock()
		}
	}()

	submitWg.Wait()
	<-chaosDone

	// Wait for ALL 54 runs to reach terminal completed state.
	var totalCost float64
	var wallElapsed time.Duration
	deadline := time.Now().Add(45 * time.Second)
	for {
		allDone := true
		for _, sp := range specs {
			if sp.scheduled && sp.runID == "" {
				stL, listRes := httpReqOnLive(sp.idx, http.MethodGet, "/v2/agents/"+sp.agentKey+"/runs?limit=5", apiKey, nil)
				if stL == 200 {
					if arr, ok := listRes["runs"].([]any); ok && len(arr) > 0 {
						r0 := arr[0].(map[string]any)
						sp.runID = r0["id"].(string)
					}
				}
			}
			if sp.runID == "" {
				allDone = false
				continue
			}
			stG, runRes := httpReqOnLive(sp.idx, http.MethodGet, "/v2/agents/"+sp.agentKey+"/runs/"+sp.runID, apiKey, nil)
			if stG != 200 {
				allDone = false
				continue
			}
			status, _ := runRes["status"].(string)
			if status == "failed" || status == "cancelled" {
				t.Fatalf("run %s (%s) ended in %s: %+v", sp.runID, sp.kind, status, runRes)
			}
			if status != "completed" {
				allDone = false
			}
		}
		if allDone {
			wallElapsed = time.Since(tStart)
			break
		}
		if time.Now().After(deadline) {
			var pending []string
			var details []string
			for _, sp := range specs {
				_, rr := httpReqOnLive(sp.idx, http.MethodGet, "/v2/agents/"+sp.agentKey+"/runs/"+sp.runID, apiKey, nil)
				if rr["status"] != "completed" {
					pending = append(pending, fmt.Sprintf("%s(%s):%s=%v", sp.agentKey, sp.kind, sp.runID, rr["status"]))
					hb, _, _ := s3Mock.mem.Get(context.Background(), "agents/"+sp.agentID+"/head.json")
					lb, _, _ := s3Mock.mem.Get(context.Background(), "agents/"+sp.agentID+"/lease.json")
					details = append(details, fmt.Sprintf("%s lease=%s headLen=%d", sp.agentID, string(lb), len(hb)))
				}
			}
			cb, _, _ := s3Mock.mem.Get(context.Background(), "tenants/"+tenID+"/concurrency.json")
			qms, _ := s3Mock.mem.List(context.Background(), "queue/runnable/", "", 100)
			t.Fatalf("timed out waiting for all %d runs to complete; unfinished=%v details=%v conc=%s queuedMarkers=%d", totalRuns, pending, details, string(cb), len(qms))
		}
		time.Sleep(50 * time.Millisecond)
	}

	// Verify exact cost sum + wait for settlement outbox to drain completely.
	for _, sp := range specs {
		_, rr := httpReqOnLive(sp.idx, http.MethodGet, "/v2/agents/"+sp.agentKey+"/runs/"+sp.runID, apiKey, nil)
		usage := rr["usage"].(map[string]any)
		totalCost = model.RoundUSD(totalCost + usage["costUsd"].(float64))
	}

	stDirect := s3store.New(s3Mock.mem)
	billDeadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(billDeadline) {
		outs, _ := s3Mock.mem.List(context.Background(), "outbox/settlements/", "", 100)
		ten, tErr := stDirect.GetTenant(context.Background(), tenID)
		if tErr == nil && len(outs) == 0 && model.RoundUSD(100.0-ten.BalanceUSD) == totalCost {
			break
		}
		time.Sleep(40 * time.Millisecond)
	}

	tenFinal, err := stDirect.GetTenant(context.Background(), tenID)
	if err != nil {
		t.Fatal(err)
	}
	// Assert strictly one usage ledger entry per run!
	ledEntries, err := stDirect.ListLedger(context.Background(), tenID, 200)
	if err != nil {
		t.Fatal(err)
	}
	refCounts := map[string]int{}
	for _, le := range ledEntries {
		if le.Kind == "usage" {
			refCounts[le.RefID]++
		}
	}
	if model.RoundUSD(100.0-tenFinal.BalanceUSD) != totalCost {
		var extra []string
		known := map[string]bool{}
		for _, sp := range specs {
			known["run:"+sp.runID] = true
		}
		for _, le := range ledEntries {
			if le.Kind == "usage" && (!known[le.RefID] || refCounts[le.RefID] > 1) {
				extra = append(extra, fmt.Sprintf("%s=%.4f(cnt=%d)", le.RefID, le.AmountUSD, refCounts[le.RefID]))
			}
		}
		t.Fatalf("billing mismatch: spent=%v vs expected totalCost=%v (balance=%v, usageEntries=%d, extra=%v)",
			model.RoundUSD(100.0-tenFinal.BalanceUSD), totalCost, tenFinal.BalanceUSD, len(refCounts), extra)
	}
	for _, sp := range specs {
		if refCounts["run:"+sp.runID] != 1 {
			t.Fatalf("expected strictly 1 ledger settlement for run:%s, got %d", sp.runID, refCounts["run:"+sp.runID])
		}
	}

	// Assert strictly-once / at-most-once execution for every invoked tool call (zero duplicate tool calls!)
	expectedToolRuns := numSyncRuns + numAsyncRuns + numTimeoutRuns
	interruptedCount := 0
	for _, sp := range specs {
		if sp.kind == "schedule" {
			continue
		}
		evs, _, _ := stDirect.GetEvents(context.Background(), sp.agentID, 0, false, sp.runID, 200)
		for _, ev := range evs {
			if ev.Type == "tool_call_finished" {
				if inter, ok := ev.Data["interrupted"].(bool); ok && inter {
					if tcID, _ := ev.Data["toolCallId"].(string); tcID != "" {
						toolMu.Lock()
						c := toolExecCounts[tcID]
						toolMu.Unlock()
						if c == 0 {
							interruptedCount++
						}
					}
				}
			}
		}
	}
	toolMu.Lock()
	if len(toolExecCounts)+interruptedCount != expectedToolRuns {
		t.Fatalf("expected %d tool calls (executed=%d + fail-closed interrupted=%d), got mismatch", expectedToolRuns, len(toolExecCounts), interruptedCount)
	}
	for tcID, cnt := range toolExecCounts {
		if cnt != 1 {
			t.Fatalf("tool call %s (%s) executed %d times (want strictly 1)", tcID, toolKindByID[tcID], cnt)
		}
	}
	toolMu.Unlock()

	// Assert concurrency limit NEVER exceeded on ANY committed concurrency.json write!
	s3Mock.mu.Lock()
	maxBusy := s3Mock.maxObservedBusy
	viol := s3Mock.concurrencyViolation
	runShards := len(s3Mock.runnablePrefixes)
	tmrShards := len(s3Mock.timerPrefixes)
	lats := append([]time.Duration(nil), s3Mock.claimLatencies...)
	s3Mock.mu.Unlock()

	if viol != 0 || maxBusy > concurrencyLimit {
		t.Fatalf("concurrency limit %d violated! maxObservedBusy=%d violations=%d", concurrencyLimit, maxBusy, viol)
	}
	if runShards < 2 || tmrShards < 2 {
		t.Fatalf("expected sharded prefixes for runnable (%d shards) and timers (%d shards)", runShards, tmrShards)
	}

	// Verify full ordered event + SSE replay from DIFFERENT live workers across sampled run types!
	urls := liveURLs()
	if len(urls) < 2 {
		t.Fatalf("expected >= 2 live workers for cross-worker event checks, got %d", len(urls))
	}
	sampleAgents := map[string]*agentSpec{}
	for _, sp := range specs {
		if _, exists := sampleAgents[sp.kind]; !exists {
			sampleAgents[sp.kind] = sp
		}
	}
	for kind, sp := range sampleAgents {
		// 1) Read JSON events from one live worker
		workerA := urls[0]
		workerB := urls[1]
		reqJSON, _ := http.NewRequest(http.MethodGet, workerA+"/v2/agents/"+sp.agentKey+"/events?limit=200", nil)
		reqJSON.Header.Set("Authorization", "Bearer "+apiKey)
		respJSON, err := hookClient.Do(reqJSON)
		if err != nil {
			t.Fatalf("GET JSON events (%s): %v", kind, err)
		}
		var evPage struct {
			Events []model.AgentEventRecord `json:"events"`
		}
		_ = json.NewDecoder(respJSON.Body).Decode(&evPage)
		respJSON.Body.Close()
		if len(evPage.Events) < 3 {
			t.Fatalf("expected >= 3 events for %s (%s), got %d", sp.agentKey, kind, len(evPage.Events))
		}
		hasCompleted := false
		for idx, ev := range evPage.Events {
			if ev.Seq != int64(idx+1) {
				t.Fatalf("out-of-order / gapped event seq on %s: idx=%d seq=%d", sp.agentKey, idx, ev.Seq)
			}
			if ev.Type == "run_completed" {
				hasCompleted = true
			}
		}
		if !hasCompleted {
			t.Fatalf("missing run_completed in %s events read from workerA", sp.agentKey)
		}

		// 2) Stream SSE replay from a DIFFERENT live worker (workerB)
		reqSSE, _ := http.NewRequest(http.MethodGet, workerB+"/v2/agents/"+sp.agentKey+"/events?runId="+url.QueryEscape(sp.runID), nil)
		reqSSE.Header.Set("Authorization", "Bearer "+apiKey)
		reqSSE.Header.Set("Accept", "text/event-stream")
		respSSE, err := hookClient.Do(reqSSE)
		if err != nil {
			t.Fatalf("GET SSE events (%s): %v", kind, err)
		}
		var sseSeqs []int64
		var sseTypes []string
		sc := bufio.NewScanner(respSSE.Body)
		for sc.Scan() {
			line := sc.Text()
			if strings.HasPrefix(line, "data:") {
				var ev model.AgentEventRecord
				if json.Unmarshal([]byte(strings.TrimSpace(strings.TrimPrefix(line, "data:"))), &ev) == nil && ev.Seq > 0 {
					sseSeqs = append(sseSeqs, ev.Seq)
					sseTypes = append(sseTypes, ev.Type)
				}
			}
		}
		respSSE.Body.Close()
		if len(sseSeqs) != len(evPage.Events) {
			t.Fatalf("SSE replay from workerB got %d events vs %d JSON events from workerA (%s)", len(sseSeqs), len(evPage.Events), sp.agentKey)
		}
		for i := range sseSeqs {
			if sseSeqs[i] != evPage.Events[i].Seq || sseTypes[i] != evPage.Events[i].Type {
				t.Fatalf("workerB SSE event[%d]=(%d,%s) != workerA JSON (%d,%s)", i, sseSeqs[i], sseTypes[i], evPage.Events[i].Seq, evPage.Events[i].Type)
			}
		}
	}

	sort.Slice(lats, func(i, j int) bool { return lats[i] < lats[j] })
	var p50Ms, p99Ms float64
	if len(lats) > 0 {
		p50Ms = float64(lats[len(lats)/2].Microseconds()) / 1000.0
		p99Idx := (len(lats) * 99) / 100
		if p99Idx >= len(lats) {
			p99Idx = len(lats) - 1
		}
		p99Ms = float64(lats[p99Idx].Microseconds()) / 1000.0
	}
	runsPerSec := float64(totalRuns) / wallElapsed.Seconds()
	t.Logf("SCALEOUT_METRICS workers=%d kills=%d runs=%d wall_ms=%d throughput_runs_per_s=%.2f claim_samples=%d p50_claim_ms=%.2f p99_claim_ms=%.2f max_busy=%d/%d runnable_shards=%d timer_shards=%d",
		numWorkers, killsDone.Load(), totalRuns, wallElapsed.Milliseconds(), runsPerSec, len(lats), p50Ms, p99Ms, maxBusy, concurrencyLimit, runShards, tmrShards)
}
