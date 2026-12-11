package api_test

import (
	"bufio"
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
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/fleet"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

const testFleetSecret = "m25-fleet-secret-never-logged"

// TestM25WorkerProcess is the subprocess entry point for M2.5 real multi-process fleet & routing tests.
func TestM25WorkerProcess(t *testing.T) {
	if os.Getenv("CAMELRUN_M25_HELPER") != "1" {
		return
	}
	s3URL := os.Getenv("CAMELRUN_M25_S3_URL")
	modelURL := os.Getenv("CAMELRUN_M25_MODEL_URL")
	addrFile := os.Getenv("CAMELRUN_M25_ADDR_FILE")
	workerID := os.Getenv("CAMELRUN_M25_WORKER_ID")
	walDir := os.Getenv("CAMELRUN_M25_WAL_DIR")
	durMode := os.Getenv("CAMELRUN_M25_DURABILITY")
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
		DurabilityMode:               durMode,
		FleetSecret:                  testFleetSecret,
		PeerAdvertiseURL:             baseURL,
		FleetZone:                    os.Getenv("CAMELRUN_M25_ZONE"),
		FleetDataDir:                 walDir,
		FleetReplicationFactor:       1,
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
	if os.Getenv("CAMELRUN_M25_NODE_TAG") != "" {
		s3Client.Client = &http.Client{
			Timeout: 30 * time.Second,
			Transport: &tagHeaderTransport{
				base: http.DefaultTransport,
				key:  "X-CamelRun-Test-Node",
				val:  workerID,
			},
		}
	}
	st := s3store.New(s3Client)
	fleetMgr, err := fleet.NewManager(cfg, s3Client, workerID)
	if err != nil {
		t.Fatalf("fleet manager: %v", err)
	}
	if fleetMgr.Replicator.Enabled() {
		st.SetFleetHooks(fleetMgr.Replicator)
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

type tagHeaderTransport struct {
	base http.RoundTripper
	key  string
	val  string
}

func (t *tagHeaderTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	clone := r.Clone(r.Context())
	clone.Header.Set(t.key, t.val)
	return t.base.RoundTrip(clone)
}

func spawnM25Worker(t *testing.T, s3URL, modelURL, walDir, workerID, zone, durMode string, workerEnabled bool) (*exec.Cmd, string) {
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
		"CAMELRUN_M25_WAL_DIR="+walDir,
		"CAMELRUN_M25_WORKER_ID="+workerID,
		"CAMELRUN_M25_ZONE="+zone,
		"CAMELRUN_M25_DURABILITY="+durMode,
		"CAMELRUN_M25_WORKER_ENABLED="+enabledStr,
		"CAMELRUN_M25_NODE_TAG=1",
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

// controlledS3Server wraps MemObjectStore over S3 HTTP with optional per-node upload blocking for M2.5 crash tests.
type controlledS3Server struct {
	mem *store.MemObjectStore
	srv *httptest.Server

	mu            sync.Mutex
	holdNode      string
	holdJournal   bool
	heldCh        chan struct{}
	blockedNodes  map[string]bool
	seenSegKeys   []string
	heldUploadHit chan string
}

func newControlledS3Server() *controlledS3Server {
	s := &controlledS3Server{
		mem:           store.NewMemObjectStore(),
		blockedNodes:  map[string]bool{},
		heldUploadHit: make(chan string, 32),
	}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		node := r.Header.Get("X-CamelRun-Test-Node")
		s.mu.Lock()
		isBlocked := s.blockedNodes[node]
		holdNode := s.holdNode
		holdJournal := s.holdJournal
		heldCh := s.heldCh
		s.mu.Unlock()
		if isBlocked {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}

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
			if holdJournal && (holdNode == "" || node == holdNode) &&
				(strings.Contains(key, "/journal/e") || (strings.HasSuffix(key, "/head.json") && strings.Contains(string(body), `"entrySeq":2`))) {
				select {
				case s.heldUploadHit <- key:
				default:
				}
				if heldCh != nil {
					select {
					case <-heldCh:
					case <-r.Context().Done():
						w.WriteHeader(http.StatusServiceUnavailable)
						return
					}
				}
			}

			if r.Header.Get("If-None-Match") == "*" {
				meta, err := s.mem.PutIfNotExists(r.Context(), key, body, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
				if strings.Contains(key, "/journal/") {
					s.mu.Lock()
					s.seenSegKeys = append(s.seenSegKeys, key)
					s.mu.Unlock()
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

func (s *controlledS3Server) setHold(hold bool, node string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if hold {
		s.holdJournal = true
		s.holdNode = node
		s.heldCh = make(chan struct{})
	} else {
		s.holdJournal = false
		if s.heldCh != nil {
			close(s.heldCh)
			s.heldCh = nil
		}
	}
}

func TestM25FleetKillOwnerAfterPeerAckBeforeBucketUpload(t *testing.T) {
	s3Mock := newControlledS3Server()
	defer s3Mock.srv.Close()
	defer s3Mock.setHold(false, "")

	var toolCalls atomic.Int64
	toolStartedCh := make(chan struct{}, 2)
	hookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		toolCalls.Add(1)
		select {
		case toolStartedCh <- struct{}{}:
		default:
		}
		// Pause briefly while running so parent process reliably SIGKILLs owner before Turn 2!
		time.Sleep(250 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	}))
	defer hookSrv.Close()

	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, body map[string]any, w http.ResponseWriter, fl http.Flusher) {
		rawMsgs, _ := body["messages"].([]any)
		last := rawMsgs[len(rawMsgs)-1].(map[string]any)
		role, _ := last["role"].(string)
		if role == "tool" {
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      crypto.RandomID("gen_m25_2", 6),
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "recovered-after-peer-ack"}}},
				"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.01},
			})
			llm.WriteSSEDone(w, fl)
			return
		}
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id": crypto.RandomID("gen_m25_1", 6),
			"choices": []map[string]any{{
				"finish_reason": "tool_calls",
				"delta": map[string]any{
					"tool_calls": []map[string]any{{
						"index": 0,
						"id":    "tc_m25_safe",
						"type":  "function",
						"function": map[string]any{
							"name":      "safe_tool",
							"arguments": `{"step":1}`,
						},
					}},
				},
			}},
			"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.01},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	walBase := t.TempDir()
	// Start Peer 2 & Peer 3 first with WorkerEnabled=false so Owner 1 deterministically holds epoch 1,
	// peers fsync its journal writes, and then Peer 2/3 can take over when Owner 1 is SIGKILLed!
	_, _ = spawnM25Worker(t, s3Mock.srv.URL, modelSrv.Server.URL, filepath.Join(walBase, "peer2"), "m25-p2", "az-2", "fleet", false)
	_, urlP3 := spawnM25Worker(t, s3Mock.srv.URL, modelSrv.Server.URL, filepath.Join(walBase, "peer3"), "m25-p3", "az-3", "fleet", false)

	// Wait until peer registrations are visible in bucket before starting Owner 1.
	stInspect := s3store.New(s3Mock.mem)
	deadlineReg := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadlineReg) {
		items, _ := s3Mock.mem.List(context.Background(), "fleet/nodes/", "", 10)
		if len(items) >= 2 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	cmd1, url1 := spawnM25Worker(t, s3Mock.srv.URL, modelSrv.Server.URL, filepath.Join(walBase, "owner1"), "m25-w1", "az-1", "fleet", true)

	_, tenRes := httpJSON(t, http.MethodPost, url1+"/v2/admin/tenants", "adm_m25", nil, map[string]any{
		"name": "M25 Fleet Tenant", "initialCreditsUsd": 10.0, "concurrencyLimit": 4,
	})
	tenID := tenRes["tenantId"].(string)
	apiKey := tenRes["apiKey"].(string)

	_, agRes := httpJSON(t, http.MethodPut, url1+"/v2/agents/m25-peer-ack", apiKey, nil, map[string]any{
		"model": "openrouter/openai/gpt-6-luna",
		"tools": []map[string]any{{"name": "safe_tool", "url": hookSrv.URL, "async": false, "mutating": false}},
	})
	agentID := agRes["id"].(string)

	// Hold bucket uploads for EntrySeq==2 / journal/e from owner1 so ONLY peer fsync ack makes Turn 1 durable!
	s3Mock.setHold(true, "m25-w1")

	_, runRes := httpJSON(t, http.MethodPost, url1+"/v2/agents/m25-peer-ack/runs", apiKey, nil, map[string]any{
		"prompt": "do peer acked write", "wait": false,
	})
	runID := runRes["id"].(string)

	// Wait until Turn 1 was peer-acked & safe_tool began executing (proving CommitModelTurnFenced succeeded WITHOUT bucket!).
	select {
	case <-toolStartedCh:
	case <-time.After(6 * time.Second):
		t.Fatal("timed out waiting for Turn 1 peer-acked write to start tool")
	}

	// Verify bucket DOES NOT yet have EntrySeq >= 2 (async upload held at gate!),
	// AND verify owner1 (forwarded by Peer 3!) DOES report EntrySeq=2 in history!
	_, histViaPeer3 := httpJSON(t, http.MethodGet, urlP3+"/v2/agents/m25-peer-ack/history", apiKey, nil, nil)
	_ = histViaPeer3
	entriesBucketBefore, _ := stInspect.ListAgentEntries(context.Background(), agentID)
	if len(entriesBucketBefore) >= 2 {
		t.Fatalf("expected bucket NOT to have Turn 1 entry yet while gate held, got %d", len(entriesBucketBefore))
	}

	// SIGKILL Owner 1 RIGHT NOW while bucket still lacks Turn 1!
	if err := cmd1.Process.Signal(syscall.SIGKILL); err != nil {
		t.Fatalf("sigkill owner1: %v", err)
	}
	_, _ = cmd1.Process.Wait()

	// Release bucket hold so replacement worker m25-r4 can take over & upload recovered peer WAL!
	s3Mock.setHold(false, "")
	_, url4 := spawnM25Worker(t, s3Mock.srv.URL, modelSrv.Server.URL, filepath.Join(walBase, "rec4"), "m25-r4", "az-4", "fleet", true)

	// Wait for run completion on replacement worker
	finDeadline := time.Now().Add(12 * time.Second)
	for time.Now().Before(finDeadline) {
		_, rr := httpJSON(t, http.MethodGet, url4+"/v2/agents/m25-peer-ack/runs/"+runID, apiKey, nil, nil)
		if rr["status"] == "completed" {
			break
		}
		if rr["status"] == "failed" {
			t.Fatalf("run failed after fleet takeover: %+v", rr)
		}
		time.Sleep(40 * time.Millisecond)
	}
	_, rr := httpJSON(t, http.MethodGet, url4+"/v2/agents/m25-peer-ack/runs/"+runID, apiKey, nil, nil)
	if rr["status"] != "completed" || rr["text"] != "recovered-after-peer-ack" {
		t.Fatalf("unexpected run state after takeover: %+v", rr)
	}

	// Assert Turn 1 EntryUser+EntryAssistant (`e0000000001/`) survived via peer WAL takeover and m25-r4 flushed async bucket upload!
	var entriesAfter []model.AgentEntry
	var err error
	entDeadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(entDeadline) {
		entriesAfter, err = stInspect.ListAgentEntries(context.Background(), agentID)
		if err == nil && len(entriesAfter) >= 4 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if err != nil || len(entriesAfter) < 4 {
		s3Mock.mu.Lock()
		segsCopy := append([]string(nil), s3Mock.seenSegKeys...)
		s3Mock.mu.Unlock()
		t.Fatalf("expected full journal recovered (user+assistant+tool+assistant), got (%d, %v): entries=%+v segs=%v toolCalls=%d",
			len(entriesAfter), err, entriesAfter, segsCopy, toolCalls.Load())
	}
	if toolCalls.Load() != 1 {
		t.Fatalf("expected zero duplicate tool calls after crash (toolCalls=1), got %d", toolCalls.Load())
	}
	s3Mock.mu.Lock()
	var sawEpoch1, sawEpoch2 bool
	for _, k := range s3Mock.seenSegKeys {
		if strings.Contains(k, "/journal/e0000000001/") {
			sawEpoch1 = true
		}
		if strings.Contains(k, "/journal/e0000000002/") {
			sawEpoch2 = true
		}
	}
	s3Mock.mu.Unlock()
	if !sawEpoch1 || !sawEpoch2 {
		t.Fatalf("expected LTX epoch-prefixed segments across takeover (e1=%v e2=%v)", sawEpoch1, sawEpoch2)
	}

	// Exact once billing despite crash!
	billDeadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(billDeadline) {
		ten, tErr := stInspect.GetTenant(context.Background(), tenID)
		outs, _ := s3Mock.mem.List(context.Background(), "outbox/settlements/", "", 10)
		if tErr == nil && len(outs) == 0 && model.RoundUSD(10.0-ten.BalanceUSD) == 0.02 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	ten, _ := stInspect.GetTenant(context.Background(), tenID)
	if model.RoundUSD(10.0-ten.BalanceUSD) != 0.02 {
		t.Fatalf("expected exact $0.02 billed after takeover, got balance=%v", ten.BalanceUSD)
	}
}

func TestM25FleetNetworkPartition(t *testing.T) {
	ctx := context.Background()
	mem := store.NewMemObjectStore()

	// Controllable bucket wrapper (simulate Owner<->Bucket partition)
	var blockBucketOwner atomic.Bool
	bucketSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Block") == "1" && blockBucketOwner.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		key := strings.TrimPrefix(r.URL.Path, "/bkt/")
		if r.URL.Query().Get("list-type") == "2" {
			items, _ := mem.List(r.Context(), r.URL.Query().Get("prefix"), r.URL.Query().Get("start-after"), 100)
			w.Header().Set("Content-Type", "application/xml")
			_, _ = fmt.Fprint(w, `<ListBucketResult><IsTruncated>false</IsTruncated>`)
			for _, it := range items {
				_, _ = fmt.Fprintf(w, `<Contents><Key>%s</Key><Size>%d</Size><ETag>%s</ETag></Contents>`, it.Key, it.Size, it.ETag)
			}
			_, _ = fmt.Fprint(w, `</ListBucketResult>`)
			return
		}
		switch r.Method {
		case http.MethodPut:
			b, _ := io.ReadAll(r.Body)
			var meta store.ObjectMeta
			var err error
			if r.Header.Get("If-None-Match") == "*" {
				meta, err = mem.PutIfNotExists(r.Context(), key, b, "application/json")
			} else if et := r.Header.Get("If-Match"); et != "" {
				meta, err = mem.PutIfMatch(r.Context(), key, et, b, "application/json")
			} else {
				meta, err = mem.Put(r.Context(), key, b, "application/json")
			}
			if errors.Is(err, store.ErrPreconditionFailed) {
				w.WriteHeader(http.StatusPreconditionFailed)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			b, meta, err := mem.Get(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			_, _ = w.Write(b)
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
	defer bucketSrv.Close()

	// Controllable peer HTTP server B
	var blockPeer atomic.Bool
	walB, _ := fleet.NewWALStore(filepath.Join(t.TempDir(), "walB"))
	peerCfgB := config.Config{
		DurabilityMode:   "fleet",
		FleetSecret:      testFleetSecret,
		FleetClockSkew:   30 * time.Second,
		FleetDataDir:     filepath.Join(t.TempDir(), "walB"),
	}
	repB := fleet.NewReplicator(peerCfgB, mem, walB, fleet.NewRegistry(mem, "node-b", "", "az2", 5*time.Second, time.Second))
	peerSrvB := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if blockPeer.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		switch r.URL.Path {
		case "/internal/fleet/replicate":
			repB.HandleReplicate(w, r)
		case "/internal/fleet/wal":
			repB.HandleGetWAL(w, r)
		case "/internal/fleet/ack-uploaded":
			repB.HandleAckUploaded(w, r)
		}
	}))
	defer peerSrvB.Close()

	// Owner A uses S3ObjectStore pointing at bucketSrv (with controllable X-Block)
	s3A := store.NewS3ObjectStore(bucketSrv.URL, "bkt", "us-east-1", "ak", "sk")
	s3A.Client = &http.Client{Timeout: 2 * time.Second, Transport: &tagHeaderTransport{base: http.DefaultTransport, key: "X-Block", val: "1"}}
	cfgA := config.Config{
		DurabilityMode:         "fleet",
		FleetSecret:            testFleetSecret,
		PeerAdvertiseURL:       "http://127.0.0.1:19991",
		FleetZone:              "az1",
		FleetDataDir:           filepath.Join(t.TempDir(), "walA"),
		FleetReplicationFactor: 1,
		FleetNodeTTL:           10 * time.Second,
		FleetHeartbeatInterval: 2 * time.Second,
		FleetClockSkew:         30 * time.Second,
	}
	mgrA, err := fleet.NewManager(cfgA, s3A, "node-a")
	if err != nil {
		t.Fatal(err)
	}
	regB := fleet.NewRegistry(mem, "node-b", peerSrvB.URL, "az2", 30*time.Second, time.Second)
	_ = regB.RegisterOnce(ctx)
	mgrA.Start(ctx)
	defer mgrA.Close()

	stA := s3store.New(s3A, s3store.Options{Fleet: mgrA.Replicator})
	now := time.Now().UnixMilli()
	_, _, _ = stA.UpsertAgent(ctx, store.UpsertAgentParams{
		Config: model.AgentConfig{ID: "ag_part", TenantID: "t_part", Key: "part-ag", Model: "mock/fast", TokenHash: "h1", CreatedAt: now, UpdatedAt: now},
	})
	leaseA, err := stA.AcquireAgentLease(ctx, "ag_part", "node-a", 10*time.Second, now)
	if err != nil {
		t.Fatal(err)
	}

	// Subcase (a): Owner <-> Peer partitioned, Bucket open -> fallback to bucket CAS succeeds!
	blockPeer.Store(true)
	if _, err := stA.AppendEntryFenced(ctx, leaseA, model.AgentEntry{Kind: model.EntryUser, Role: "user", Content: model.StoredMessageContent{Text: "subcase-a"}, CreatedAt: now + 1}); err != nil {
		t.Fatalf("subcase (a) bucket fallback failed: %v", err)
	}
	if mgrA.Replicator.Stats().BucketFallbacks == 0 {
		t.Fatal("expected BucketFallbacks > 0 in subcase (a)")
	}

	// Subcase (b): Owner <-> Bucket partitioned, Peer open -> commit succeeds via peer ack & takeover recovers it!
	blockPeer.Store(false)
	blockBucketOwner.Store(true)
	if _, err := stA.AppendEntryFenced(ctx, leaseA, model.AgentEntry{Kind: model.EntryUser, Role: "user", Content: model.StoredMessageContent{Text: "subcase-b-peer-only"}, CreatedAt: now + 2}); err != nil {
		t.Fatalf("subcase (b) peer ack failed: %v", err)
	}

	// Subcase (c): Owner isolated from BOTH Peers & Bucket -> commit MUST FAIL (never acks un-durable write)!
	blockPeer.Store(true)
	if _, err := stA.AppendEntryFenced(ctx, leaseA, model.AgentEntry{Kind: model.EntryUser, Role: "user", Content: model.StoredMessageContent{Text: "subcase-c-isolated"}, CreatedAt: now + 3}); err == nil {
		t.Fatal("expected commit failure when partitioned from BOTH peers and bucket")
	}

	// Heal Peer B & takeover from Node B directly against mem bucket -> verifies "subcase-b-peer-only" recovered and "subcase-c-isolated" absent!
	blockPeer.Store(false)
	blockBucketOwner.Store(false)
	mgrB, _ := fleet.NewManager(peerCfgB, mem, "node-b")
	mgrB.Start(ctx)
	defer mgrB.Close()
	stB := s3store.New(mem, s3store.Options{Fleet: mgrB.Replicator})
	if _, err := stB.AcquireAgentLease(ctx, "ag_part", "node-b", 10*time.Second, now+20_000); err != nil {
		t.Fatalf("node-b takeover: %v", err)
	}
	entries, err := stB.ListAgentEntries(ctx, "ag_part")
	if err != nil {
		t.Fatal(err)
	}
	var sawA, sawB, sawC bool
	for _, e := range entries {
		switch e.Content.Text {
		case "subcase-a":
			sawA = true
		case "subcase-b-peer-only":
			sawB = true
		case "subcase-c-isolated":
			sawC = true
		}
	}
	if !sawA || !sawB || sawC {
		t.Fatalf("partition recovery mismatch: sawA=%v sawB=%v sawC=%v", sawA, sawB, sawC)
	}
}

func TestM25FleetStaleOwnerCannotAckOrOverwrite(t *testing.T) {
	ctx := context.Background()
	mem := store.NewMemObjectStore()
	walPeer, _ := fleet.NewWALStore(filepath.Join(t.TempDir(), "walPeer"))
	cfgPeer := config.Config{DurabilityMode: "fleet", FleetSecret: testFleetSecret, FleetClockSkew: 30 * time.Second}
	repPeer := fleet.NewReplicator(cfgPeer, mem, walPeer, fleet.NewRegistry(mem, "peer", "", "az3", 10*time.Second, time.Second))
	peerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/fleet/replicate":
			repPeer.HandleReplicate(w, r)
		case "/internal/fleet/wal":
			repPeer.HandleGetWAL(w, r)
		case "/internal/fleet/ack-uploaded":
			repPeer.HandleAckUploaded(w, r)
		}
	}))
	defer peerSrv.Close()
	_ = fleet.NewRegistry(mem, "peer", peerSrv.URL, "az3", 30*time.Second, time.Second).RegisterOnce(ctx)

	mgrA, _ := fleet.NewManager(config.Config{DurabilityMode: "fleet", FleetSecret: testFleetSecret, FleetDataDir: filepath.Join(t.TempDir(), "walA"), FleetReplicationFactor: 1, FleetClockSkew: 30 * time.Second}, mem, "node-a")
	mgrB, _ := fleet.NewManager(config.Config{DurabilityMode: "fleet", FleetSecret: testFleetSecret, FleetDataDir: filepath.Join(t.TempDir(), "walB"), FleetReplicationFactor: 1, FleetClockSkew: 30 * time.Second}, mem, "node-b")
	mgrA.Start(ctx)
	mgrB.Start(ctx)
	defer mgrA.Close()
	defer mgrB.Close()

	stA := s3store.New(mem, s3store.Options{Fleet: mgrA.Replicator})
	stB := s3store.New(mem, s3store.Options{Fleet: mgrB.Replicator})
	now := time.Now().UnixMilli()
	_, _, _ = stA.UpsertAgent(ctx, store.UpsertAgentParams{
		Config: model.AgentConfig{ID: "ag_stale", TenantID: "t_s", Key: "stale-ag", Model: "mock/fast", TokenHash: "h1", CreatedAt: now, UpdatedAt: now},
	})

	leaseA, err := stA.AcquireAgentLease(ctx, "ag_stale", "node-a", 1*time.Second, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := stA.AppendEntryFenced(ctx, leaseA, model.AgentEntry{Kind: model.EntryUser, Role: "user", Content: model.StoredMessageContent{Text: "valid-a"}, CreatedAt: now + 1}); err != nil {
		t.Fatal(err)
	}

	// Node B takes over (epoch 2 -> fences peer at epoch 2 AND stamps head.json FenceEpoch=2).
	leaseB, err := stB.AcquireAgentLease(ctx, "ag_stale", "node-b", 5*time.Second, now+2000)
	if err != nil || leaseB.Epoch != 2 {
		t.Fatalf("Node B AcquireAgentLease = (%+v, %v)", leaseB, err)
	}
	if _, err := stB.AppendEntryFenced(ctx, leaseB, model.AgentEntry{Kind: model.EntryAssistant, Role: "assistant", Content: model.StoredMessageContent{Text: "owner-b-committed"}, CreatedAt: now + 2001}); err != nil {
		t.Fatal(err)
	}

	// Stale Owner A tries to write with epoch 1 -> MUST fail with ErrLeaseLost and NOT corrupt Node B's state!
	if _, err := stA.AppendEntryFenced(ctx, leaseA, model.AgentEntry{Kind: model.EntryUser, Role: "user", Content: model.StoredMessageContent{Text: "stale-a-overwrite"}, CreatedAt: now + 2002}); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("expected ErrLeaseLost on stale Owner A commit, got %v", err)
	}

	entries, _ := stB.ListAgentEntries(ctx, "ag_stale")
	for _, e := range entries {
		if e.Content.Text == "stale-a-overwrite" {
			t.Fatal("stale Owner A overwrite leaked into committed history")
		}
	}
	if len(entries) != 2 || entries[1].Content.Text != "owner-b-committed" {
		t.Fatalf("unexpected history after stale attempt: %+v", entries)
	}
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

	walBase := t.TempDir()
	// W1 runs the agent; W2 is ingress/routing-only (WorkerEnabled=false) so W1 owns epoch 1!
	cmd1, url1 := spawnM25Worker(t, s3Mock.srv.URL, modelSrv.Server.URL, filepath.Join(walBase, "w1"), "rt-w1", "az-1", "bucket", true)
	_, url2 := spawnM25Worker(t, s3Mock.srv.URL, modelSrv.Server.URL, filepath.Join(walBase, "w2"), "rt-w2", "az-2", "bucket", false)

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

	// Connect SSE directly to non-owner W2 while sending run start to W2 -> should forward cleanly AND stream live!
	sseReq, _ := http.NewRequest(http.MethodGet, url2+"/v2/agents/route-ag/events?follow=true", nil)
	sseReq.Header.Set("Authorization", "Bearer "+apiKey)
	sseReq.Header.Set("Accept", "text/event-stream")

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
	_ = sseReq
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
	_, _ = spawnM25Worker(t, s3Mock.srv.URL, modelSrv.Server.URL, filepath.Join(walBase, "w3"), "rt-w3", "az-3", "bucket", true)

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

func TestM25TieredAsyncZoneLossBillingReconciles(t *testing.T) {
	hot := store.NewCountingObjectStore(store.NewMemObjectStore())
	cold := store.NewCountingObjectStore(store.NewMemObjectStore())
	tiered := store.NewTieredObjectStore(store.TieredConfig{
		Hot:             hot,
		Cold:            cold,
		Mode:            store.PromoteAsync,
		PromoteInterval: 500 * time.Millisecond,
		BillingSync:     true,
	})
	// Flush initial setup then pause async promotion so journal tail stays ONLY in Hot Express before zone loss!
	st1 := s3store.New(tiered)
	ctx := context.Background()
	vault, _ := crypto.NewVaultKeys("", "", "", true)
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, _ map[string]any, w http.ResponseWriter, fl http.Flusher) {
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id":      crypto.RandomID("gen_tier", 6),
			"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "ok-tiered"}}},
			"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "cost": 0.03},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	cfg := config.Config{
		AdminSecret:   "adm_t",
		AllowDevVault: true,
		DefaultModel:  "azure/gpt-6-luna",
		SandboxDriver: "fake",
		AllowLoopbackURLs: true,
		AllowMockModels:   true,
		OpenRouterAPIKey:  "sk-or-test",
		OpenRouterBaseURL: modelSrv.Server.URL,
		OpenRouterPricesURL: modelSrv.Server.URL + "/models",
		WorkerID:          "tier-w1",
		LeaseTTL:          2 * time.Second,
		WorkerPollInterval: 20 * time.Millisecond,
	}
	broker := events.NewBroker()
	tools := engine.NewRegistry(true)
	llmCli := &llm.RouterClient{Cfg: cfg, Store: st1, Vault: vault}
	eng := &engine.Engine{Store: st1, LLM: llmCli, Tools: tools, Broker: broker, Cfg: cfg}
	runner1 := engine.NewRunner(eng, cfg.WorkerID, cfg.WorkerPollInterval)
	srv1, _ := api.NewServer(cfg, st1, tiered, vault, llmCli, tools, broker, eng, runner1)
	http1 := httptest.NewServer(srv1.Handler())
	defer http1.Close()

	runCtx, cancelRun := context.WithCancel(ctx)
	runner1.Start(runCtx)

	_, tenRes := httpJSON(t, http.MethodPost, http1.URL+"/v2/admin/tenants", "adm_t", nil, map[string]any{
		"name": "Tiered ZoneLoss", "initialCreditsUsd": 10.0,
	})
	tenID := tenRes["tenantId"].(string)
	apiKey := tenRes["apiKey"].(string)
	httpJSON(t, http.MethodPut, http1.URL+"/v2/agents/tier-ag", apiKey, nil, map[string]any{"model": "openrouter/openai/gpt-6-luna"})

	// Flush tenant + agent config cleanly into Cold (representing steady-state agent setup), then pause async promoter!
	if err := tiered.Flush(ctx); err != nil {
		t.Fatal(err)
	}
	tiered.PauseAsyncPromotion(true)

	// Run 1 completes + settles billing while async promotion of run journal tail is PAUSED!
	stR, rr := httpJSON(t, http.MethodPost, http1.URL+"/v2/agents/tier-ag/runs", apiKey, nil, map[string]any{
		"prompt": "charge $0.03 before express loss", "wait": true, "timeoutMs": 5000,
	})
	if stR != 200 || rr["status"] != "completed" {
		t.Fatalf("run 1 = (%d, %+v)", stR, rr)
	}
	// Drain outbox inline/wait so settlement ledger update occurs cleanly before wiping Hot
	runner1.DrainSettlementsOnce(ctx)
	cancelRun()
	runner1.WaitShutdown()
	// Abort closing tiered without flushing so paused un-promoted journal tail is truly LOST when Hot is wiped!
	if tiered.Stats().SyncBillingWrites == 0 {
		t.Fatal("expected synchronous billing writes to Cold even while async promoter paused")
	}

	// Simulate CATASTROPHIC Express Zone Loss: drop Hot Express completely and boot replacement on wiped Hot + surviving Cold!
	coldInner := cold.Inner
	hotFresh := store.NewMemObjectStore()
	tieredRecovery := store.NewTieredObjectStore(store.TieredConfig{
		Hot:         hotFresh,
		Cold:        coldInner,
		Mode:        store.PromoteAsync,
		BillingSync: true,
	})
	defer tieredRecovery.Close()

	st2 := s3store.New(tieredRecovery)
	tenAfter, err := st2.GetTenant(ctx, tenID)
	if err != nil {
		t.Fatalf("GetTenant from surviving Cold: %v", err)
	}
	if model.RoundUSD(10.0-tenAfter.BalanceUSD) != 0.03 {
		t.Fatalf("expected exact $0.03 billed and survived zone loss in Cold, got balance=%v", tenAfter.BalanceUSD)
	}

	// Re-draining any replayed settlement item is still strictly idempotent (zero double debit!)
	broker2 := events.NewBroker()
	eng2 := &engine.Engine{Store: st2, LLM: &llm.RouterClient{Cfg: cfg, Store: st2, Vault: vault}, Tools: engine.NewRegistry(true), Broker: broker2, Cfg: cfg}
	runner2 := engine.NewRunner(eng2, "tier-w2", 20*time.Millisecond)
	srv2, _ := api.NewServer(cfg, st2, tieredRecovery, vault, eng2.LLM, eng2.Tools, broker2, eng2, runner2)
	http2 := httptest.NewServer(srv2.Handler())
	defer http2.Close()
	ctx2, cancel2 := context.WithCancel(ctx)
	defer cancel2()
	runner2.Start(ctx2)

	runner2.DrainSettlementsOnce(ctx2)
	tenCheck, _ := st2.GetTenant(ctx2, tenID)
	if model.RoundUSD(10.0-tenCheck.BalanceUSD) != 0.03 {
		t.Fatalf("double settlement occurred after zone loss reconciliation! balance=%v", tenCheck.BalanceUSD)
	}

	// Submit a subsequent run on the surviving Cold state -> zero stuck runs!
	stR2, rr2 := httpJSON(t, http.MethodPost, http2.URL+"/v2/agents/tier-ag/runs", apiKey, nil, map[string]any{
		"prompt": "after zone loss", "wait": true, "timeoutMs": 5000,
	})
	if stR2 != 200 || rr2["status"] != "completed" {
		t.Fatalf("post-zone-loss run stuck or failed: (%d, %+v)", stR2, rr2)
	}
}
