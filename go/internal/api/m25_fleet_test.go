package api_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/api"
	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/fleet"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

const testFleetSecret = "m25-fleet-secret-at-least-32-bytes!"

// TestM25WorkerProcess is the subprocess entry point for real multi-process owner routing tests.
func TestM25WorkerProcess(t *testing.T) {
	if os.Getenv("CAMELRUN_M25_HELPER") != "1" {
		return
	}
	s3URL := os.Getenv("CAMELRUN_M25_S3_URL")
	modelURL := os.Getenv("CAMELRUN_M25_MODEL_URL")
	addrFile := os.Getenv("CAMELRUN_M25_ADDR_FILE")
	workerID := os.Getenv("CAMELRUN_M25_WORKER_ID")
	workerEn := os.Getenv("CAMELRUN_M25_WORKER_ENABLED") != "0"

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	baseURL := "http://" + ln.Addr().String()

	cfg := config.Config{
		StoreBackend:                 "s3",
		BlobBackend:                  "s3",
		S3Endpoint:                   s3URL,
		S3Bucket:                     "camelrun-m25",
		S3Region:                     "us-east-1",
		S3AccessKey:                  "ak",
		S3SecretKey:                  "sk",
		AdminSecret:                  "adm_m25",
		AllowDevVault:                true,
		ToolIdentityIssuer:           "http://camelrun-m25.local/v2",
		DefaultModel:                 "azure/gpt-6-luna",
		SandboxDriver:                "fake",
		AllowDevFakeSandbox:          true,
		AllowLoopbackURLs:            true,
		AllowMockModels:              true,
		OpenRouterAPIKey:             "sk-or-test",
		OpenRouterBaseURL:            modelURL,
		OpenRouterPricesURL:          modelURL + "/models",
		WorkerEnabled:                workerEn,
		WorkerID:                     workerID,
		LeaseTTL:                     500 * time.Millisecond,
		LeaseRenewInterval:           150 * time.Millisecond,
		WorkerPollInterval:           25 * time.Millisecond,
		WorkflowSleepParkThresholdMs: 5000,
		FleetSecret:                  testFleetSecret,
		PeerAdvertiseURL:             baseURL,
		FleetNodeTTL:                 8 * time.Second,
		FleetHeartbeatInterval:       100 * time.Millisecond,
		FleetClockSkew:               30 * time.Second,
		OwnerRoutingEnabled:          true,
	}

	vault, err := crypto.NewVaultKeys("", "", "", true)
	if err != nil {
		t.Fatalf("vault: %v", err)
	}
	s3Client := store.NewS3ObjectStore(cfg.S3Endpoint, cfg.S3Bucket, cfg.S3Region, cfg.S3AccessKey, cfg.S3SecretKey)
	st := s3store.New(s3Client)
	fleetMgr, err := fleet.NewManager(cfg, s3Client, workerID)
	if err != nil {
		t.Fatalf("fleet manager: %v", err)
	}

	broker := events.NewBroker()
	tools := engine.NewRegistry(true)
	llmCli := &llm.RouterClient{Cfg: cfg, Store: st, Vault: vault}
	eng := &engine.Engine{Store: st, LLM: llmCli, Tools: tools, Broker: broker, Cfg: cfg}
	runner := engine.NewRunner(eng, cfg.WorkerID, cfg.WorkerPollInterval)
	srv, err := api.NewServer(cfg, st, s3Client, vault, llmCli, tools, broker, eng, runner)
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srv.Fleet = fleetMgr

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	fleetMgr.Start(ctx)
	if cfg.WorkerEnabled {
		runner.Start(ctx)
	}

	httpSrv := &http.Server{Handler: srv.Handler()}
	go func() { _ = httpSrv.Serve(ln) }()
	if err := os.WriteFile(addrFile, []byte(baseURL), 0o600); err != nil {
		t.Fatalf("write addr: %v", err)
	}

	time.Sleep(45 * time.Second)
	cancel()
	srv.Shutdown()
	_ = httpSrv.Close()
	runner.WaitShutdown()
	fleetMgr.Close()
}

func spawnM25Worker(t *testing.T, s3URL, modelURL, workerID string, workerEnabled bool) (*exec.Cmd, string) {
	t.Helper()
	addrFile := filepath.Join(t.TempDir(), workerID+".addr")
	enabledStr := "1"
	if !workerEnabled {
		enabledStr = "0"
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestM25WorkerProcess$")
	cmd.Env = append(os.Environ(),
		"CAMELRUN_M25_HELPER=1",
		"CAMELRUN_M25_S3_URL="+s3URL,
		"CAMELRUN_M25_MODEL_URL="+modelURL,
		"CAMELRUN_M25_ADDR_FILE="+addrFile,
		"CAMELRUN_M25_WORKER_ID="+workerID,
		"CAMELRUN_M25_WORKER_ENABLED="+enabledStr,
	)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatalf("start worker %s: %v", workerID, err)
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
	t.Fatalf("worker %s did not publish addr", workerID)
	return nil, ""
}

// controlledS3Server wraps MemObjectStore over S3 HTTP for multi-process routing tests.
type controlledS3Server struct {
	mem *store.MemObjectStore
	srv *httptest.Server
}

func newControlledS3Server() *controlledS3Server {
	s := &controlledS3Server{
		mem: store.NewMemObjectStore(),
	}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("list-type") == "2" {
			prefix := r.URL.Query().Get("prefix")
			startAfter := r.URL.Query().Get("start-after")
			maxKeys := 1000
			if mk := r.URL.Query().Get("max-keys"); mk != "" {
				_, _ = fmt.Sscanf(mk, "%d", &maxKeys)
			}
			items, _ := s.mem.List(r.Context(), prefix, startAfter, maxKeys)
			w.Header().Set("Content-Type", "application/xml")
			_, _ = fmt.Fprint(w, `<ListBucketResult><IsTruncated>false</IsTruncated>`)
			for _, it := range items {
				_, _ = fmt.Fprintf(w, `<Contents><Key>%s</Key><Size>%d</Size><ETag>%s</ETag></Contents>`, it.Key, it.Size, it.ETag)
			}
			_, _ = fmt.Fprint(w, `</ListBucketResult>`)
			return
		}

		key := strings.TrimPrefix(r.URL.Path, "/camelrun-m25/")
		if r.Method == http.MethodPut {
			body, _ := io.ReadAll(r.Body)
			if r.Header.Get("If-None-Match") == "*" {
				meta, err := s.mem.PutIfNotExists(r.Context(), key, body, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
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
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusOK)
				return
			}
			meta, _ := s.mem.Put(r.Context(), key, body, r.Header.Get("Content-Type"))
			w.Header().Set("ETag", meta.ETag)
			w.WriteHeader(http.StatusOK)
			return
		}

		switch r.Method {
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
			meta, err := s.mem.Head(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			_ = s.mem.Delete(r.Context(), key)
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	return s
}

func TestM25OwnerRoutingAndSSEProxyFallback(t *testing.T) {
	s3Mock := newControlledS3Server()
	defer s3Mock.srv.Close()

	// Stream two chunks slowly during Turn 1 so client observes live proxied SSE from Owner W1 before SIGKILL!
	chunk1Sent := make(chan struct{}, 2)
	holdStream := make(chan struct{})
	var closeHold sync.Once
	defer closeHold.Do(func() { close(holdStream) })

	var turn atomic.Int64
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, body map[string]any, w http.ResponseWriter, fl http.Flusher) {
		n := turn.Add(1)
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id":      fmt.Sprintf("gen_route_%d", n),
			"choices": []map[string]any{{"finish_reason": nil, "delta": map[string]any{"content": "stream-part-1 "}}},
		})
		select {
		case chunk1Sent <- struct{}{}:
		default:
		}
		if n == 1 {
			// Pause Turn 1 on W1 until test has read live proxied SSE via W2 and SIGKILLs W1!
			<-holdStream
			return
		}
		// Turn 2 on replacement worker completes immediately!
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id":      fmt.Sprintf("gen_route_done_%d", n),
			"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "stream-part-2-done"}}},
			"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 10, "cost": 0.01},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	// W1 runs the agent; W2 is ingress/routing-only (WorkerEnabled=false) so W1 owns epoch 1!
	cmd1, url1 := spawnM25Worker(t, s3Mock.srv.URL, modelSrv.Server.URL, "rt-w1", true)
	_, url2 := spawnM25Worker(t, s3Mock.srv.URL, modelSrv.Server.URL, "rt-w2", false)

	// Wait for both node registrations
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		items, _ := s3Mock.mem.List(context.Background(), "fleet/nodes/", "", 10)
		if len(items) >= 2 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	// Verify forged X-CamelRun-Peer-Hop is rejected with 403/401!
	forgedReq, _ := http.NewRequest(http.MethodGet, url2+"/v2/health", nil)
	forgedReq.Header.Set(fleet.HeaderPeerHop, "1")
	forgedReq.Header.Set(fleet.HeaderPeerNode, "evil-node")
	forgedReq.Header.Set(fleet.HeaderPeerTimestamp, fmt.Sprintf("%d", time.Now().UnixMilli()))
	forgedReq.Header.Set(fleet.HeaderPeerNonce, "forgednonce")
	forgedReq.Header.Set(fleet.HeaderPeerBodyHash, fleet.BodySHA256(nil))
	forgedReq.Header.Set(fleet.HeaderPeerSignature, "deadbeef")
	forgedResp, err := http.DefaultClient.Do(forgedReq)
	if err != nil {
		t.Fatal(err)
	}
	forgedResp.Body.Close()
	if forgedResp.StatusCode != http.StatusForbidden && forgedResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 403/401 on forged peer hop, got %d", forgedResp.StatusCode)
	}

	_, tenRes := httpJSON(t, http.MethodPost, url1+"/v2/admin/tenants", "adm_m25", nil, map[string]any{
		"name": "Route Tenant", "initialCreditsUsd": 5.0,
	})
	apiKey := tenRes["apiKey"].(string)
	httpJSON(t, http.MethodPut, url1+"/v2/agents/route-ag", apiKey, nil, map[string]any{"model": "openrouter/openai/gpt-6-luna"})

	// Send run start to non-owner W2 -> should forward cleanly to owner W1!
	_, runRes := httpJSON(t, http.MethodPost, url2+"/v2/agents/route-ag/runs", apiKey, nil, map[string]any{
		"prompt": "stream routed", "wait": false,
	})
	runID := runRes["id"].(string)

	// Wait for W1 to start Turn 1 and hold lease before connecting SSE to W2 so W2 proxies to W1!
	select {
	case <-chunk1Sent:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for W1 Turn 1 chunk 1")
	}

	// Open SSE against non-owner W2 (targeted at runID): must see X-CamelRun-Owner-Proxied=1!
	sseRunReq, _ := http.NewRequest(http.MethodGet, url2+"/v2/agents/route-ag/events?runId="+url.QueryEscape(runID), nil)
	sseRunReq.Header.Set("Authorization", "Bearer "+apiKey)
	sseRunReq.Header.Set("Accept", "text/event-stream")
	sseResp, err := (&http.Client{Timeout: 0}).Do(sseRunReq)
	if err != nil {
		t.Fatalf("GET SSE via W2: %v", err)
	}
	defer sseResp.Body.Close()
	if sseResp.Header.Get("X-CamelRun-Owner-Proxied") != "1" {
		t.Fatalf("expected X-CamelRun-Owner-Proxied=1 when streaming via non-owner W2, got %q", sseResp.Header.Get("X-CamelRun-Owner-Proxied"))
	}

	lineCh := make(chan string, 128)
	go func() {
		sc := bufio.NewScanner(sseResp.Body)
		for sc.Scan() {
			lineCh <- sc.Text()
		}
		close(lineCh)
	}()

	// Wait until at least run_started arrived via proxy stream from W1, then SIGKILL W1 mid-stream!
	sawStarted := false
	readDeadline := time.After(5 * time.Second)
	for !sawStarted {
		select {
		case ln, ok := <-lineCh:
			if !ok {
				t.Fatal("SSE closed unexpectedly before W1 kill")
			}
			if strings.Contains(ln, `"run_started"`) {
				sawStarted = true
			}
		case <-readDeadline:
			t.Fatal("timed out waiting for run_started over owner-routed SSE")
		}
	}

	// Release Turn 2 gate and SIGKILL Owner W1 mid-stream -> spawn replacement W3 so run recovers in S3 -> W2 SSE stream MUST seamlessly fall back to S3 replay and emit run_completed!
	closeHold.Do(func() { close(holdStream) })
	_ = cmd1.Process.Signal(syscall.SIGKILL)
	_, _ = cmd1.Process.Wait()
	_, _ = spawnM25Worker(t, s3Mock.srv.URL, modelSrv.Server.URL, "rt-w3", true)

	sawCompleted := false
	finDeadline := time.After(12 * time.Second)
	for !sawCompleted {
		select {
		case ln, ok := <-lineCh:
			if !ok {
				t.Fatal("SSE closed before emitting run_completed after S3 fallback")
			}
			if strings.Contains(ln, `"run_completed"`) {
				sawCompleted = true
			}
		case <-finDeadline:
			t.Fatal("timed out waiting for run_completed after SSE owner-proxy fallback to S3")
		}
	}
}

type routingTestNode struct {
	srv      *api.Server
	st       *s3store.Store
	fleetMgr *fleet.Manager
	url      string
}

func newRoutingTestNode(t *testing.T, mem *store.MemObjectStore, modelURL, nodeID string, workerEnabled bool) *routingTestNode {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	baseURL := "http://" + ln.Addr().String()
	cfg := config.Config{
		StoreBackend:                 "s3",
		BlobBackend:                  "mem",
		AdminSecret:                  "adm_m25",
		AllowDevVault:                true,
		ToolIdentityIssuer:           "http://camelrun-m25.local/v2",
		DefaultModel:                 "azure/gpt-6-luna",
		SandboxDriver:                "fake",
		AllowDevFakeSandbox:          true,
		AllowLoopbackURLs:            true,
		AllowMockModels:              true,
		OpenRouterAPIKey:             "sk-or-test",
		OpenRouterBaseURL:            modelURL,
		OpenRouterPricesURL:          modelURL + "/models",
		WorkerEnabled:                workerEnabled,
		WorkerID:                     nodeID,
		LeaseTTL:                     2 * time.Second,
		LeaseRenewInterval:           500 * time.Millisecond,
		WorkerPollInterval:           25 * time.Millisecond,
		WorkflowSleepParkThresholdMs: 5000,
		FleetSecret:                  testFleetSecret,
		PeerAdvertiseURL:             baseURL,
		FleetNodeTTL:                 10 * time.Second,
		FleetHeartbeatInterval:       200 * time.Millisecond,
		FleetClockSkew:               30 * time.Second,
		OwnerRoutingEnabled:          true,
	}
	vault, err := crypto.NewVaultKeys("", "", "", true)
	if err != nil {
		t.Fatalf("vault: %v", err)
	}
	st := s3store.New(mem)
	fleetMgr, err := fleet.NewManager(cfg, mem, nodeID)
	if err != nil {
		t.Fatalf("fleetMgr %s: %v", nodeID, err)
	}
	broker := events.NewBroker()
	tools := engine.NewRegistry(true)
	llmCli := &llm.RouterClient{Cfg: cfg, Store: st, Vault: vault}
	eng := &engine.Engine{Store: st, LLM: llmCli, Tools: tools, Broker: broker, Cfg: cfg}
	runner := engine.NewRunner(eng, cfg.WorkerID, cfg.WorkerPollInterval)
	srv, err := api.NewServer(cfg, st, mem, vault, llmCli, tools, broker, eng, runner)
	if err != nil {
		t.Fatalf("NewServer %s: %v", nodeID, err)
	}
	srv.Fleet = fleetMgr

	ctx, cancel := context.WithCancel(context.Background())
	fleetMgr.Start(ctx)
	if cfg.WorkerEnabled {
		runner.Start(ctx)
	}
	httpSrv := &http.Server{Handler: srv.Handler()}
	go func() { _ = httpSrv.Serve(ln) }()

	t.Cleanup(func() {
		cancel()
		srv.Shutdown()
		_ = httpSrv.Close()
		runner.WaitShutdown()
		fleetMgr.Close()
	})
	return &routingTestNode{srv: srv, st: st, fleetMgr: fleetMgr, url: baseURL}
}

func registerPeerNodeInStore(t *testing.T, mem *store.MemObjectStore, nodeID, peerURL string) {
	t.Helper()
	now := time.Now().UnixMilli()
	b, _ := json.Marshal(fleet.NodeRecord{
		NodeID:    nodeID,
		URL:       peerURL,
		UpdatedAt: now,
		ExpiresAt: now + 30_000,
	})
	if _, err := mem.Put(context.Background(), "fleet/nodes/"+nodeID+".json", b, "application/json"); err != nil {
		t.Fatalf("put peer node %s: %v", nodeID, err)
	}
}

func assertAPIErrorResponse(t *testing.T, stCode int, body map[string]any, wantStatus int, wantCode string) {
	t.Helper()
	if stCode != wantStatus {
		t.Fatalf("expected status %d, got %d body=%+v", wantStatus, stCode, body)
	}
	errObj, _ := body["error"].(map[string]any)
	if gotCode, _ := errObj["code"].(string); gotCode != wantCode {
		t.Fatalf("expected error.code=%q, got %q body=%+v", wantCode, gotCode, body)
	}
}

func TestOwnerRoutingForwardTimeoutDoesNotDuplicateRun(t *testing.T) {
	mem := store.NewMemObjectStore()
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, _ map[string]any, w http.ResponseWriter, fl http.Flusher) {
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id":      "gen_ok",
			"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "ok"}}},
			"usage":   map[string]any{"prompt_tokens": 5, "completion_tokens": 5, "cost": 0.01},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	// Even with WorkerEnabled=true, nodeA must NOT execute locally after forwarding may have reached remote owner!
	nodeA := newRoutingTestNode(t, mem, modelSrv.Server.URL, "node-a", true)
	nodeA.fleetMgr.Router.Client.Timeout = 120 * time.Millisecond

	var slowHits atomic.Int64
	releaseSlow := make(chan struct{})
	defer close(releaseSlow)
	slowOwner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		slowHits.Add(1)
		select {
		case <-releaseSlow:
		case <-time.After(350 * time.Millisecond):
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer slowOwner.Close()
	registerPeerNodeInStore(t, mem, "owner-slow", slowOwner.URL)

	_, tenRes := httpJSON(t, http.MethodPost, nodeA.url+"/v2/admin/tenants", "adm_m25", nil, map[string]any{
		"name": "Timeout Tenant", "initialCreditsUsd": 5.0,
	})
	apiKey := tenRes["apiKey"].(string)
	_, agRes := httpJSON(t, http.MethodPut, nodeA.url+"/v2/agents/ag-timeout", apiKey, nil, map[string]any{
		"model": "openrouter/openai/gpt-6-luna",
	})
	agID := agRes["id"].(string)
	if _, err := nodeA.st.AcquireAgentLease(context.Background(), agID, "owner-slow", 10*time.Second, time.Now().UnixMilli()); err != nil {
		t.Fatalf("acquire lease: %v", err)
	}

	reqBody, _ := json.Marshal(map[string]any{
		"prompt": "do not duplicate", "idempotencyKey": "idem-timeout-1",
	})
	req, _ := http.NewRequest(http.MethodPost, nodeA.url+"/v2/agents/ag-timeout/runs", bytes.NewReader(reqBody))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("post runs: %v", err)
	}
	defer resp.Body.Close()
	var parsed map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&parsed)
	assertAPIErrorResponse(t, resp.StatusCode, parsed, http.StatusServiceUnavailable, "owner_unavailable")
	if resp.Header.Get("Retry-After") == "" {
		t.Fatalf("expected Retry-After header on owner_unavailable 503")
	}
	if slowHits.Load() != 1 {
		t.Fatalf("expected 1 forward attempt to slow owner, got %d", slowHits.Load())
	}

	_, runs, err := nodeA.st.ListRuns(context.Background(), agID, 20)
	if err != nil {
		t.Fatalf("ListRuns: %v", err)
	}
	if len(runs) != 0 {
		t.Fatalf("expected 0 runs created locally after ambiguous forward timeout, got %d: %+v", len(runs), runs)
	}

	// Safe client retry with same Idempotency-Key once node-b owns the agent routes to node-b and produces 1 run.
	nodeB := newRoutingTestNode(t, mem, modelSrv.Server.URL, "node-b", true)
	nodeB.fleetMgr.Nodes.RegisterOnce(context.Background())
	_ = mem.Delete(context.Background(), "agents/"+agID+"/lease.json")
	if _, err := nodeB.st.AcquireAgentLease(context.Background(), agID, "node-b", 10*time.Second, time.Now().UnixMilli()); err != nil {
		t.Fatalf("acquire lease node-b: %v", err)
	}
	stRetry1, run1 := httpJSON(t, http.MethodPost, nodeA.url+"/v2/agents/ag-timeout/runs", apiKey, map[string]string{"Idempotency-Key": "idem-timeout-1"}, map[string]any{
		"prompt": "do not duplicate",
	})
	stRetry2, run2 := httpJSON(t, http.MethodPost, nodeA.url+"/v2/agents/ag-timeout/runs", apiKey, map[string]string{"Idempotency-Key": "idem-timeout-1"}, map[string]any{
		"prompt": "do not duplicate",
	})
	if (stRetry1 != http.StatusOK && stRetry1 != http.StatusAccepted) || stRetry2 != http.StatusOK || run1["id"] != run2["id"] {
		t.Fatalf("expected idempotent retry to return same single run: (%d,%+v) (%d,%+v)", stRetry1, run1, stRetry2, run2)
	}
	_, runs, _ = nodeA.st.ListRuns(context.Background(), agID, 20)
	if len(runs) != 1 {
		t.Fatalf("expected exactly 1 run after retries, got %d", len(runs))
	}
}

func TestOwnerRouting502ReturnsNonRetryable504WithoutKeyAnd503WithKey(t *testing.T) {
	mem := store.NewMemObjectStore()
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, _ map[string]any, w http.ResponseWriter, fl http.Flusher) {
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id":      "gen_502",
			"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "ok"}}},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	nodeA := newRoutingTestNode(t, mem, modelSrv.Server.URL, "node-a-502", true)
	badOwner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer badOwner.Close()
	registerPeerNodeInStore(t, mem, "owner-502", badOwner.URL)

	_, tenRes := httpJSON(t, http.MethodPost, nodeA.url+"/v2/admin/tenants", "adm_m25", nil, map[string]any{
		"name": "502 Tenant", "initialCreditsUsd": 5.0,
	})
	apiKey := tenRes["apiKey"].(string)
	_, agRes := httpJSON(t, http.MethodPut, nodeA.url+"/v2/agents/ag-502", apiKey, nil, map[string]any{
		"model": "openrouter/openai/gpt-6-luna",
	})
	agID := agRes["id"].(string)
	if _, err := nodeA.st.AcquireAgentLease(context.Background(), agID, "owner-502", 10*time.Second, time.Now().UnixMilli()); err != nil {
		t.Fatalf("acquire lease: %v", err)
	}

	// Without Idempotency-Key -> non-retryable 504 owner_outcome_unknown, NO Retry-After.
	req, _ := http.NewRequest(http.MethodPost, nodeA.url+"/v2/agents/ag-502/runs", strings.NewReader(`{"prompt":"no dup on 502"}`))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST runs: %v", err)
	}
	defer resp.Body.Close()
	var parsed map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&parsed)
	assertAPIErrorResponse(t, resp.StatusCode, parsed, http.StatusGatewayTimeout, "owner_outcome_unknown")
	if resp.Header.Get("Retry-After") != "" {
		t.Fatalf("expected NO Retry-After on non-retryable 504, got %q", resp.Header.Get("Retry-After"))
	}
	_, runs, _ := nodeA.st.ListRuns(context.Background(), agID, 10)
	if len(runs) != 0 {
		t.Fatalf("expected 0 runs after 502 forward failure, got %d", len(runs))
	}

	// With Idempotency-Key -> retryable 503 owner_unavailable with Retry-After.
	reqKey, _ := http.NewRequest(http.MethodPost, nodeA.url+"/v2/agents/ag-502/runs", strings.NewReader(`{"prompt":"no dup on 502"}`))
	reqKey.Header.Set("Authorization", "Bearer "+apiKey)
	reqKey.Header.Set("Content-Type", "application/json")
	reqKey.Header.Set("Idempotency-Key", "idem-502-safe")
	respKey, err := http.DefaultClient.Do(reqKey)
	if err != nil {
		t.Fatalf("POST runs with key: %v", err)
	}
	defer respKey.Body.Close()
	var parsedKey map[string]any
	_ = json.NewDecoder(respKey.Body).Decode(&parsedKey)
	assertAPIErrorResponse(t, respKey.StatusCode, parsedKey, http.StatusServiceUnavailable, "owner_unavailable")
	if respKey.Header.Get("Retry-After") == "" {
		t.Fatalf("expected Retry-After on 503 with Idempotency-Key")
	}

	// Idempotent read GET falls back locally and succeeds.
	stGet, _ := httpJSON(t, http.MethodGet, nodeA.url+"/v2/agents/ag-502/runs", apiKey, nil, nil)
	if stGet != 200 {
		t.Fatalf("expected GET runs local fallback 200, got %d", stGet)
	}
}

func TestOwnerRoutingWaitOver10sSingleRun(t *testing.T) {
	t.Parallel()

	t.Run("busy_two_node_wait_over_10s", func(t *testing.T) {
		t.Parallel()
		mem := store.NewMemObjectStore()
		r1Entered := make(chan struct{}, 1)
		var callN atomic.Int64
		modelSrv := llm.NewFakeHTTPModelServer(func(_ int, _ map[string]any, w http.ResponseWriter, fl http.Flusher) {
			n := callN.Add(1)
			if n == 1 {
				select {
				case r1Entered <- struct{}{}:
				default:
				}
				time.Sleep(10200 * time.Millisecond)
			}
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      fmt.Sprintf("gen_wait10_%d", n),
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": fmt.Sprintf("reply-%d", n)}}},
				"usage":   map[string]any{"prompt_tokens": 5, "completion_tokens": 5, "cost": 0.01},
			})
			llm.WriteSSEDone(w, fl)
		})
		defer modelSrv.Close()

		ownerNode := newRoutingTestNode(t, mem, modelSrv.Server.URL, "node-owner-10s", true)
		nonOwner := newRoutingTestNode(t, mem, modelSrv.Server.URL, "node-nonowner-10s", false)

		// Wait for both nodes to register in fleet/nodes/
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			items, _ := mem.List(context.Background(), "fleet/nodes/", "", 10)
			if len(items) >= 2 {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}

		_, tenRes := httpJSON(t, http.MethodPost, ownerNode.url+"/v2/admin/tenants", "adm_m25", nil, map[string]any{
			"name": "Wait10s Tenant", "initialCreditsUsd": 5.0,
		})
		apiKey := tenRes["apiKey"].(string)
		_, agRes := httpJSON(t, http.MethodPut, ownerNode.url+"/v2/agents/ag-wait-10s", apiKey, nil, map[string]any{
			"model": "openrouter/openai/gpt-6-luna",
		})
		agID := agRes["id"].(string)

		// Start R1 on ownerNode (holds lease for >10s).
		stR1, r1 := httpJSON(t, http.MethodPost, ownerNode.url+"/v2/agents/ag-wait-10s/runs", apiKey, nil, map[string]any{
			"prompt": "hold lease 10s", "wait": false,
		})
		if stR1 != http.StatusAccepted {
			t.Fatalf("start R1 = %d %+v", stR1, r1)
		}
		select {
		case <-r1Entered:
		case <-time.After(4 * time.Second):
			t.Fatal("timed out waiting for R1 to enter model call on owner")
		}

		// Send wait=true run WITHOUT Idempotency-Key to nonOwner while R1 holds lease >10s.
		start := time.Now()
		cli := &http.Client{Timeout: 25 * time.Second}
		req, _ := http.NewRequest(http.MethodPost, nonOwner.url+"/v2/agents/ag-wait-10s/runs", strings.NewReader(`{"prompt":"queued behind R1","wait":true,"timeoutMs":20000}`))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		resp, err := cli.Do(req)
		if err != nil {
			t.Fatalf("wait=true routed POST /runs: %v", err)
		}
		defer resp.Body.Close()
		var r2 map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&r2)
		if resp.StatusCode != http.StatusOK || r2["status"] != "completed" || r2["text"] != "reply-2" {
			t.Fatalf("expected 200 completed reply-2 after >10s wait, got %d %+v", resp.StatusCode, r2)
		}
		if elapsed := time.Since(start); elapsed < 9*time.Second {
			t.Fatalf("expected wait to block behind >10s owner run, finished too fast in %v", elapsed)
		}
		_, runs, err := ownerNode.st.ListRuns(context.Background(), agID, 20)
		if err != nil || len(runs) != 2 {
			t.Fatalf("expected exactly 2 runs (R1 + single R2), got %d err=%v", len(runs), err)
		}
	})

	t.Run("slow_owner_http_hold_over_10s", func(t *testing.T) {
		t.Parallel()
		mem := store.NewMemObjectStore()
		modelSrv := llm.NewFakeHTTPModelServer(func(_ int, _ map[string]any, w http.ResponseWriter, fl http.Flusher) {
			llm.WriteSSEDone(w, fl)
		})
		defer modelSrv.Close()

		nodeA := newRoutingTestNode(t, mem, modelSrv.Server.URL, "node-slow-10s", false)
		var hits atomic.Int64
		slowOwner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			time.Sleep(10200 * time.Millisecond)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"id":"run_slow_ok","status":"completed","text":"slow-ok"}`))
		}))
		defer slowOwner.Close()
		registerPeerNodeInStore(t, mem, "owner-slow-10s", slowOwner.URL)

		_, tenRes := httpJSON(t, http.MethodPost, nodeA.url+"/v2/admin/tenants", "adm_m25", nil, map[string]any{
			"name": "SlowHTTP Tenant", "initialCreditsUsd": 5.0,
		})
		apiKey := tenRes["apiKey"].(string)
		_, agRes := httpJSON(t, http.MethodPut, nodeA.url+"/v2/agents/ag-slow-http-10s", apiKey, nil, map[string]any{
			"model": "openrouter/openai/gpt-6-luna",
		})
		agID := agRes["id"].(string)
		if _, err := nodeA.st.AcquireAgentLease(context.Background(), agID, "owner-slow-10s", 20*time.Second, time.Now().UnixMilli()); err != nil {
			t.Fatalf("acquire lease: %v", err)
		}

		cli := &http.Client{Timeout: 25 * time.Second}
		req, _ := http.NewRequest(http.MethodPost, nodeA.url+"/v2/agents/ag-slow-http-10s/runs", strings.NewReader(`{"prompt":"hold 10.2s","wait":true,"timeoutMs":20000}`))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		resp, err := cli.Do(req)
		if err != nil {
			t.Fatalf("POST runs to slow HTTP owner: %v", err)
		}
		defer resp.Body.Close()
		var body map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&body)
		if resp.StatusCode != http.StatusOK || body["id"] != "run_slow_ok" || body["status"] != "completed" {
			t.Fatalf("expected 200 completed after 10.2s hold (no 8s timeout), got %d %+v", resp.StatusCode, body)
		}
		if hits.Load() != 1 {
			t.Fatalf("expected exactly 1 forward hit, got %d", hits.Load())
		}
	})
}

func TestOwnerRoutingDialError503VsOutcomeUnknown504(t *testing.T) {
	t.Parallel()
	mem := store.NewMemObjectStore()
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, _ map[string]any, w http.ResponseWriter, fl http.Flusher) {
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	nodeA := newRoutingTestNode(t, mem, modelSrv.Server.URL, "node-a-dial-vs-504", true)

	_, tenRes := httpJSON(t, http.MethodPost, nodeA.url+"/v2/admin/tenants", "adm_m25", nil, map[string]any{
		"name": "DialVs504 Tenant", "initialCreditsUsd": 5.0,
	})
	apiKey := tenRes["apiKey"].(string)
	_, agRes := httpJSON(t, http.MethodPut, nodeA.url+"/v2/agents/ag-dial-vs-504", apiKey, nil, map[string]any{
		"model": "openrouter/openai/gpt-6-luna",
	})
	agID := agRes["id"].(string)

	// 1. Dial error (closed localhost port) without Idempotency-Key -> retryable 503 owner_unavailable with Retry-After.
	deadLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadURL := "http://" + deadLn.Addr().String()
	_ = deadLn.Close()
	registerPeerNodeInStore(t, mem, "owner-dead-dial", deadURL)
	if _, err := nodeA.st.AcquireAgentLease(context.Background(), agID, "owner-dead-dial", 10*time.Second, time.Now().UnixMilli()); err != nil {
		t.Fatalf("acquire lease: %v", err)
	}

	reqDial, _ := http.NewRequest(http.MethodPost, nodeA.url+"/v2/agents/ag-dial-vs-504/runs", strings.NewReader(`{"prompt":"dial error"}`))
	reqDial.Header.Set("Authorization", "Bearer "+apiKey)
	reqDial.Header.Set("Content-Type", "application/json")
	respDial, err := http.DefaultClient.Do(reqDial)
	if err != nil {
		t.Fatalf("dial test request: %v", err)
	}
	var bodyDial map[string]any
	_ = json.NewDecoder(respDial.Body).Decode(&bodyDial)
	respDial.Body.Close()
	assertAPIErrorResponse(t, respDial.StatusCode, bodyDial, http.StatusServiceUnavailable, "owner_unavailable")
	if respDial.Header.Get("Retry-After") == "" {
		t.Fatalf("expected Retry-After on dial failure 503")
	}
	if !apierr.Codes["owner_unavailable"].Retryable {
		t.Fatal("owner_unavailable must remain Retryable=true")
	}

	// 2. Outcome unknown (owner accepts request, holds past timeout without Idempotency-Key) -> non-retryable 504 owner_outcome_unknown.
	nodeA.fleetMgr.Router.Client.Timeout = 100 * time.Millisecond
	releaseHold := make(chan struct{})
	defer close(releaseHold)
	slowOwner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		select {
		case <-releaseHold:
		case <-time.After(400 * time.Millisecond):
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer slowOwner.Close()
	registerPeerNodeInStore(t, mem, "owner-unknown-504", slowOwner.URL)
	_ = mem.Delete(context.Background(), "agents/"+agID+"/lease.json")
	if _, err := nodeA.st.AcquireAgentLease(context.Background(), agID, "owner-unknown-504", 10*time.Second, time.Now().UnixMilli()); err != nil {
		t.Fatalf("acquire lease 504: %v", err)
	}

	req504, _ := http.NewRequest(http.MethodPost, nodeA.url+"/v2/agents/ag-dial-vs-504/runs", strings.NewReader(`{"prompt":"timeout no key"}`))
	req504.Header.Set("Authorization", "Bearer "+apiKey)
	req504.Header.Set("Content-Type", "application/json")
	resp504, err := http.DefaultClient.Do(req504)
	if err != nil {
		t.Fatalf("504 test request: %v", err)
	}
	var body504 map[string]any
	_ = json.NewDecoder(resp504.Body).Decode(&body504)
	resp504.Body.Close()
	assertAPIErrorResponse(t, resp504.StatusCode, body504, http.StatusGatewayTimeout, "owner_outcome_unknown")
	if resp504.Header.Get("Retry-After") != "" {
		t.Fatalf("expected NO Retry-After on 504 owner_outcome_unknown, got %q", resp504.Header.Get("Retry-After"))
	}
	if apierr.Codes["owner_outcome_unknown"].Retryable {
		t.Fatal("owner_outcome_unknown MUST have Retryable=false")
	}
	_, runs, _ := nodeA.st.ListRuns(context.Background(), agID, 10)
	if len(runs) != 0 {
		t.Fatalf("expected 0 local runs after 504 outcome-unknown, got %d", len(runs))
	}

	// 3. Same timeout WITH Idempotency-Key -> retryable 503 owner_unavailable with Retry-After.
	reqKey, _ := http.NewRequest(http.MethodPost, nodeA.url+"/v2/agents/ag-dial-vs-504/runs", strings.NewReader(`{"prompt":"timeout with key"}`))
	reqKey.Header.Set("Authorization", "Bearer "+apiKey)
	reqKey.Header.Set("Content-Type", "application/json")
	reqKey.Header.Set("Idempotency-Key", "idem-timeout-safe")
	respKey, err := http.DefaultClient.Do(reqKey)
	if err != nil {
		t.Fatalf("timeout with key request: %v", err)
	}
	var bodyKey map[string]any
	_ = json.NewDecoder(respKey.Body).Decode(&bodyKey)
	respKey.Body.Close()
	assertAPIErrorResponse(t, respKey.StatusCode, bodyKey, http.StatusServiceUnavailable, "owner_unavailable")
	if respKey.Header.Get("Retry-After") == "" {
		t.Fatalf("expected Retry-After on 503 with Idempotency-Key")
	}
}

func TestOwnerRoutingStaleHeaderFallsBackOnlyWhenUnownedOrLocal(t *testing.T) {
	mem := store.NewMemObjectStore()
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, _ map[string]any, w http.ResponseWriter, fl http.Flusher) {
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id":      "gen_stale",
			"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "ok-local"}}},
			"usage":   map[string]any{"prompt_tokens": 5, "completion_tokens": 5, "cost": 0.01},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	nodeA := newRoutingTestNode(t, mem, modelSrv.Server.URL, "node-a-stale", true)
	var returnStaleOwner atomic.Bool
	returnStaleOwner.Store(true)
	staleOwner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if returnStaleOwner.Load() {
			// Also flip S3 lease to a DIFFERENT remote owner ("owner-c") before replying stale -> nodeA must NOT execute locally!
			w.Header().Set(fleet.HeaderOwnerStale, "1")
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer staleOwner.Close()
	registerPeerNodeInStore(t, mem, "owner-stale", staleOwner.URL)
	registerPeerNodeInStore(t, mem, "owner-c", staleOwner.URL)

	_, tenRes := httpJSON(t, http.MethodPost, nodeA.url+"/v2/admin/tenants", "adm_m25", nil, map[string]any{
		"name": "Stale Tenant", "initialCreditsUsd": 5.0,
	})
	apiKey := tenRes["apiKey"].(string)
	_, agRes := httpJSON(t, http.MethodPut, nodeA.url+"/v2/agents/ag-stale-route", apiKey, nil, map[string]any{
		"model": "openrouter/openai/gpt-6-luna",
	})
	agID := agRes["id"].(string)

	// Step 1: nodeA caches owner-stale, then lease moves to another remote node (owner-c).
	lease, err := nodeA.st.AcquireAgentLease(context.Background(), agID, "owner-stale", 10*time.Second, time.Now().UnixMilli())
	if err != nil {
		t.Fatalf("acquire lease: %v", err)
	}
	// Warm nodeA's owner cache via idempotent GET, then switch lease in S3 to owner-c behind nodeA's back.
	_, _ = httpJSON(t, http.MethodGet, nodeA.url+"/v2/agents/ag-stale-route/runs", apiKey, nil, nil)
	_ = nodeA.st.ReleaseAgentLease(context.Background(), lease)
	if _, err := nodeA.st.AcquireAgentLease(context.Background(), agID, "owner-c", 10*time.Second, time.Now().UnixMilli()); err != nil {
		t.Fatalf("acquire lease owner-c: %v", err)
	}

	stCode, body := httpJSON(t, http.MethodPost, nodeA.url+"/v2/agents/ag-stale-route/runs", apiKey, nil, map[string]any{
		"prompt": "still remotely owned",
	})
	assertAPIErrorResponse(t, stCode, body, http.StatusServiceUnavailable, "owner_unavailable")
	_, runs, _ := nodeA.st.ListRuns(context.Background(), agID, 10)
	if len(runs) != 0 {
		t.Fatalf("expected 0 runs while still remotely owned by owner-c, got %d", len(runs))
	}

	// Step 2: Once lease is released (unowned), stale response allows safe local fallback.
	_ = mem.Delete(context.Background(), "agents/"+agID+"/lease.json")
	stOK, runOK := httpJSON(t, http.MethodPost, nodeA.url+"/v2/agents/ag-stale-route/runs", apiKey, nil, map[string]any{
		"prompt": "now unowned fallback ok", "wait": true, "timeoutMs": 5000,
	})
	if stOK != 200 || runOK["status"] != "completed" {
		t.Fatalf("expected local fallback success when unowned after stale owner, got (%d, %+v)", stOK, runOK)
	}
}

func TestOwnerRoutingRejectsOver4MiBWith413(t *testing.T) {
	mem := store.NewMemObjectStore()
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, _ map[string]any, w http.ResponseWriter, fl http.Flusher) {
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	nodeA := newRoutingTestNode(t, mem, modelSrv.Server.URL, "node-a-413", false)
	nodeA.srv.Cfg.MaxRequestBodyBytes = 4 * 1024 * 1024
	var ownerHits atomic.Int64
	remoteOwner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		ownerHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer remoteOwner.Close()
	registerPeerNodeInStore(t, mem, "owner-big", remoteOwner.URL)

	_, tenRes := httpJSON(t, http.MethodPost, nodeA.url+"/v2/admin/tenants", "adm_m25", nil, map[string]any{
		"name": "BigBody Tenant", "initialCreditsUsd": 5.0,
	})
	apiKey := tenRes["apiKey"].(string)
	_, agRes := httpJSON(t, http.MethodPut, nodeA.url+"/v2/agents/ag-big", apiKey, nil, map[string]any{
		"model": "openrouter/openai/gpt-6-luna",
	})
	agID := agRes["id"].(string)
	if _, err := nodeA.st.AcquireAgentLease(context.Background(), agID, "owner-big", 10*time.Second, time.Now().UnixMilli()); err != nil {
		t.Fatalf("acquire lease: %v", err)
	}

	oversized := append([]byte(`{"prompt":"`), bytes.Repeat([]byte("a"), 4*1024*1024+64)...)
	oversized = append(oversized, []byte(`"}`)...)

	// 1. Forwarder path must return 413 without truncating or forwarding.
	req, _ := http.NewRequest(http.MethodPost, nodeA.url+"/v2/agents/ag-big/runs", bytes.NewReader(oversized))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("oversized request: %v", err)
	}
	defer resp.Body.Close()
	var body map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&body)
	assertAPIErrorResponse(t, resp.StatusCode, body, http.StatusRequestEntityTooLarge, "payload_too_large")
	if ownerHits.Load() != 0 {
		t.Fatalf("expected remote owner not to be called for >4MiB payload, got %d hits", ownerHits.Load())
	}

	// 2. Peer-hop guard must also return 413 on >4MiB peer requests.
	peerReq, _ := http.NewRequest(http.MethodPost, nodeA.url+"/v2/agents/ag-big/runs", bytes.NewReader(oversized))
	peerReq.Header.Set(fleet.HeaderPeerHop, "1")
	peerResp, err := http.DefaultClient.Do(peerReq)
	if err != nil {
		t.Fatalf("oversized peer request: %v", err)
	}
	defer peerResp.Body.Close()
	var peerBody map[string]any
	_ = json.NewDecoder(peerResp.Body).Decode(&peerBody)
	assertAPIErrorResponse(t, peerResp.StatusCode, peerBody, http.StatusRequestEntityTooLarge, "payload_too_large")
}
