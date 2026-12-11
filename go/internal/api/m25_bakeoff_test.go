package api_test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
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

func newBakeoffS3HTTPServer(bucket string, mem *store.MemObjectStore) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("session") {
			w.Header().Set("Content-Type", "application/xml")
			_, _ = fmt.Fprintf(w, `<CreateSessionResult><Credentials><SessionToken>bo-sess-tok</SessionToken><AccessKeyId>AKBO</AccessKeyId><SecretAccessKey>SKBO</SecretAccessKey><Expiration>%s</Expiration></Credentials></CreateSessionResult>`,
				time.Now().UTC().Add(15*time.Minute).Format(time.RFC3339))
			return
		}
		if r.URL.Query().Get("list-type") == "2" {
			items, _ := mem.List(r.Context(), r.URL.Query().Get("prefix"), r.URL.Query().Get("start-after"), 500)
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
		key := strings.TrimPrefix(r.URL.Path, "/"+bucket+"/")
		switch r.Method {
		case http.MethodPut:
			b, _ := io.ReadAll(r.Body)
			if r.Header.Get("If-None-Match") == "*" {
				meta, err := mem.PutIfNotExists(r.Context(), key, b, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusOK)
				return
			}
			if et := r.Header.Get("If-Match"); et != "" {
				meta, err := mem.PutIfMatch(r.Context(), key, et, b, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusOK)
				return
			}
			meta, _ := mem.Put(r.Context(), key, b, r.Header.Get("Content-Type"))
			w.Header().Set("ETag", meta.ETag)
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			d, meta, err := mem.Get(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.Header().Set("Content-Type", meta.ContentType)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(d)
		case http.MethodHead:
			meta, err := mem.Head(r.Context(), key)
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

func newBakeoffAzureHTTPServer(account, container string, rawKey []byte, mem *store.MemObjectStore) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var msKeys []string
		msVals := map[string]string{}
		for k, vals := range r.Header {
			lk := strings.ToLower(k)
			if strings.HasPrefix(lk, "x-ms-") {
				msKeys = append(msKeys, lk)
				msVals[lk] = strings.TrimSpace(strings.Join(vals, ","))
			}
		}
		sort.Strings(msKeys)
		var ch strings.Builder
		for _, k := range msKeys {
			ch.WriteString(k + ":" + msVals[k] + "\n")
		}
		var cr strings.Builder
		cr.WriteString("/" + account + r.URL.EscapedPath())
		q := r.URL.Query()
		if len(q) > 0 {
			var qk []string
			for k := range q {
				qk = append(qk, strings.ToLower(k))
			}
			sort.Strings(qk)
			for _, k := range qk {
				vals := append([]string(nil), q[k]...)
				sort.Strings(vals)
				cr.WriteString("\n" + k + ":" + strings.Join(vals, ","))
			}
		}
		s2s := strings.Join([]string{
			r.Method, "", "", r.Header.Get("Content-Length"), "", r.Header.Get("Content-Type"), "", "",
			r.Header.Get("If-Match"), r.Header.Get("If-None-Match"), "", r.Header.Get("Range"),
			strings.TrimSuffix(ch.String(), "\n"), cr.String(),
		}, "\n")
		mac := hmac.New(sha256.New, rawKey)
		_, _ = mac.Write([]byte(s2s))
		want := "SharedKey " + account + ":" + base64.StdEncoding.EncodeToString(mac.Sum(nil))
		if r.Header.Get("Authorization") != want {
			w.WriteHeader(http.StatusForbidden)
			return
		}

		if r.URL.Query().Get("comp") == "list" {
			items, _ := mem.List(r.Context(), r.URL.Query().Get("prefix"), "", 500)
			w.Header().Set("Content-Type", "application/xml")
			_, _ = fmt.Fprint(w, `<EnumerationResults><Blobs>`)
			for _, it := range items {
				_, _ = fmt.Fprintf(w, `<Blob><Name>%s</Name><Properties><Content-Length>%d</Content-Length><Etag>%s</Etag></Properties></Blob>`, it.Key, it.Size, it.ETag)
			}
			_, _ = fmt.Fprint(w, `</Blobs><NextMarker></NextMarker></EnumerationResults>`)
			return
		}
		key := strings.TrimPrefix(r.URL.Path, "/"+container+"/")
		switch r.Method {
		case http.MethodPut:
			b, _ := io.ReadAll(r.Body)
			if r.Header.Get("If-None-Match") == "*" {
				meta, err := mem.PutIfNotExists(r.Context(), key, b, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusConflict)
					return
				}
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusCreated)
				return
			}
			if et := r.Header.Get("If-Match"); et != "" {
				meta, err := mem.PutIfMatch(r.Context(), key, et, b, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusCreated)
				return
			}
			meta, _ := mem.Put(r.Context(), key, b, r.Header.Get("Content-Type"))
			w.Header().Set("ETag", meta.ETag)
			w.WriteHeader(http.StatusCreated)
		case http.MethodGet:
			d, meta, err := mem.Get(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.Header().Set("Content-Type", meta.ContentType)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(d)
		case http.MethodHead:
			meta, err := mem.Head(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.Header().Set("Content-Length", strconv.FormatInt(meta.Size, 10))
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			_ = mem.Delete(r.Context(), key)
			w.WriteHeader(http.StatusAccepted)
		}
	}))
}

type bakeoffResult struct {
	name            string
	mode            string
	runs            int
	writeP50Ms      float64
	writeP99Ms      float64
	commitP50Ms     float64
	commitP99Ms     float64
	e2eP50Ms        float64
	e2eP99Ms        float64
	putsPerRun      float64
	condPutsPerRun  float64
	getsPerRun      float64
	headsPerRun     float64
	listsPerRun     float64
	deletesPerRun   float64
	totalOpsPerRun  float64
	peerRPCsPerRun  float64
	bytesUpPerRun   int64
	bytesDownPerRun int64
}

func runBakeoffScenario(t *testing.T, name, mode string, blobs store.ObjectStore, fleetSetup func(cfg config.Config, st *s3store.Store) *fleet.Manager, counters []*store.CountingObjectStore, preFlush func()) bakeoffResult {
	t.Helper()
	const numRuns = 3

	hookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer hookSrv.Close()

	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, body map[string]any, w http.ResponseWriter, fl http.Flusher) {
		rawMsgs, _ := body["messages"].([]any)
		last := rawMsgs[len(rawMsgs)-1].(map[string]any)
		if last["role"] == "tool" {
			llm.WriteSSEChunk(w, fl, map[string]any{
				"id":      crypto.RandomID("gen_bo2", 6),
				"choices": []map[string]any{{"finish_reason": "stop", "delta": map[string]any{"content": "done"}}},
				"usage":   map[string]any{"prompt_tokens": 100, "completion_tokens": 25, "cost": 0.01},
			})
			llm.WriteSSEDone(w, fl)
			return
		}
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id": crypto.RandomID("gen_bo1", 6),
			"choices": []map[string]any{{
				"finish_reason": "tool_calls",
				"delta": map[string]any{
					"tool_calls": []map[string]any{{
						"index": 0, "id": crypto.RandomID("tc_bo", 6), "type": "function",
						"function": map[string]any{"name": "echo_op", "arguments": `{"x":1}`},
					}},
				},
			}},
			"usage": map[string]any{"prompt_tokens": 100, "completion_tokens": 25, "cost": 0.01},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	cfg := config.Config{
		AdminSecret:            "adm_bo",
		AllowDevVault:          true,
		DefaultModel:           "azure/gpt-6-luna",
		SandboxDriver:          "fake",
		AllowLoopbackURLs:      true,
		AllowMockModels:        true,
		OpenRouterAPIKey:       "sk-or-bo",
		OpenRouterBaseURL:      modelSrv.Server.URL,
		OpenRouterPricesURL:    modelSrv.Server.URL + "/models",
		WorkerID:               "bo-" + name,
		LeaseTTL:               5 * time.Second,
		LeaseRenewInterval:     2 * time.Second,
		WorkerPollInterval:     100 * time.Millisecond,
		DurabilityMode:         "bucket",
		FleetSecret:            testFleetSecret,
		FleetDataDir:           filepath.Join(t.TempDir(), "wal"),
		FleetReplicationFactor: 1,
		FleetNodeTTL:           10 * time.Second,
		FleetHeartbeatInterval: time.Second,
		FleetClockSkew:         30 * time.Second,
	}

	vault, _ := crypto.NewVaultKeys("", "", "", true)
	st := s3store.New(blobs)
	var fleetMgr *fleet.Manager
	if fleetSetup != nil {
		cfg.DurabilityMode = "fleet"
		fleetMgr = fleetSetup(cfg, st)
	}

	broker := events.NewBroker()
	tools := engine.NewRegistry(true)
	llmCli := &llm.RouterClient{Cfg: cfg, Store: st, Vault: vault}
	eng := &engine.Engine{Store: st, LLM: llmCli, Tools: tools, Broker: broker, Cfg: cfg}
	runner := engine.NewRunner(eng, cfg.WorkerID, cfg.WorkerPollInterval)
	srv, err := api.NewServer(cfg, st, blobs, vault, llmCli, tools, broker, eng, runner)
	if err != nil {
		t.Fatalf("NewServer %s: %v", name, err)
	}
	srv.Fleet = fleetMgr
	httpSrv := httptest.NewServer(srv.Handler())
	defer httpSrv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	if fleetMgr != nil {
		fleetMgr.Start(ctx)
		defer fleetMgr.Close()
	}
	runner.Start(ctx)
	defer func() {
		cancel()
		runner.WaitShutdown()
	}()

	_, tenRes := httpJSON(t, http.MethodPost, httpSrv.URL+"/v2/admin/tenants", "adm_bo", nil, map[string]any{
		"name": "Bakeoff " + name, "initialCreditsUsd": 50.0,
	})
	tenID := tenRes["tenantId"].(string)
	apiKey := tenRes["apiKey"].(string)
	httpJSON(t, http.MethodPut, httpSrv.URL+"/v2/agents/bo-ag", apiKey, nil, map[string]any{
		"model": "openrouter/openai/gpt-6-luna",
		"tools": []map[string]any{{"name": "echo_op", "url": hookSrv.URL, "async": false, "mutating": false, "readOnly": true}},
	})
	if preFlush != nil {
		preFlush()
	}

	// Reset counters after setup so numbers measure steady-state runs only!
	for _, c := range counters {
		c.Reset()
	}

	e2eLats := make([]float64, 0, numRuns)
	for i := 0; i < numRuns; i++ {
		t0 := time.Now()
		stR, rr := httpJSON(t, http.MethodPost, httpSrv.URL+"/v2/agents/bo-ag/runs", apiKey, nil, map[string]any{
			"prompt": fmt.Sprintf("bench-%d", i), "wait": true, "timeoutMs": 10000,
		})
		if stR != 200 || rr["status"] != "completed" {
			t.Fatalf("%s (%s) run %d failed: %d %+v", name, mode, i, stR, rr)
		}
		runner.DrainSettlementsOnce(ctx)
		e2eLats = append(e2eLats, float64(time.Since(t0).Microseconds())/1000.0)
	}
	if preFlush != nil {
		preFlush()
	}

	wantSpent := model.RoundUSD(0.02 * float64(numRuns))
	billDeadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(billDeadline) {
		runner.DrainSettlementsOnce(ctx)
		if tenCur, tErr := st.GetTenant(ctx, tenID); tErr == nil && model.RoundUSD(50.0-tenCur.BalanceUSD) == wantSpent {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	tenFinal, _ := st.GetTenant(ctx, tenID)
	if model.RoundUSD(50.0-tenFinal.BalanceUSD) != wantSpent {
		t.Fatalf("%s billing mismatch: got %v want %v", name, model.RoundUSD(50.0-tenFinal.BalanceUSD), wantSpent)
	}

	var totStats store.ObjectStoreStats
	var writeLats []float64
	for _, c := range counters {
		cs := c.Stats()
		totStats.Puts += cs.Puts
		totStats.PutIfNotExists += cs.PutIfNotExists
		totStats.PutIfMatch += cs.PutIfMatch
		totStats.Gets += cs.Gets
		totStats.Heads += cs.Heads
		totStats.Lists += cs.Lists
		totStats.Deletes += cs.Deletes
		totStats.BytesUploaded += cs.BytesUploaded
		totStats.BytesDownloaded += cs.BytesDownloaded
		writeLats = append(writeLats, c.WriteLatenciesMs()...)
	}
	writeP50, writeP99 := store.Percentiles(writeLats)
	commitP50, commitP99 := writeP50, writeP99
	var peerRPCs int64
	if fleetMgr != nil {
		fs := fleetMgr.Replicator.Stats()
		commitP50, commitP99 = store.Percentiles(fs.CommitLatenciesMs)
		peerRPCs = fs.PeerAcks
	}
	e2eP50, e2eP99 := store.Percentiles(e2eLats)
	fRuns := float64(numRuns)

	return bakeoffResult{
		name:            name,
		mode:            mode,
		runs:            numRuns,
		writeP50Ms:      writeP50,
		writeP99Ms:      writeP99,
		commitP50Ms:     commitP50,
		commitP99Ms:     commitP99,
		e2eP50Ms:        e2eP50,
		e2eP99Ms:        e2eP99,
		putsPerRun:      float64(totStats.Puts) / fRuns,
		condPutsPerRun:  float64(totStats.PutIfNotExists+totStats.PutIfMatch) / fRuns,
		getsPerRun:      float64(totStats.Gets) / fRuns,
		headsPerRun:     float64(totStats.Heads) / fRuns,
		listsPerRun:     float64(totStats.Lists) / fRuns,
		deletesPerRun:   float64(totStats.Deletes) / fRuns,
		totalOpsPerRun:  float64(totStats.TotalOps()) / fRuns,
		peerRPCsPerRun:  float64(peerRPCs) / fRuns,
		bytesUpPerRun:   totStats.BytesUploaded / numRuns,
		bytesDownPerRun: totStats.BytesDownloaded / numRuns,
	}
}

func TestM25StorageBakeOff(t *testing.T) {
	azureKeyRaw := []byte("0123456789abcdef0123456789abcdef")
	azureKeyB64 := base64.StdEncoding.EncodeToString(azureKeyRaw)

	type profileSpec struct {
		label string
		s3Std store.LatencyProfile
		r2    store.LatencyProfile
		exp   store.LatencyProfile
		azZRS store.LatencyProfile
		azLRS store.LatencyProfile
	}
	profiles := []profileSpec{
		{label: "local_mock"},
		{
			label: "simulated_cloud_rtt",
			s3Std: store.LatencyProfile{Name: "s3_standard", Put: 25 * time.Millisecond, CondPut: 25 * time.Millisecond, Get: 12 * time.Millisecond, Head: 10 * time.Millisecond, List: 20 * time.Millisecond, Delete: 15 * time.Millisecond},
			r2:    store.LatencyProfile{Name: "cloudflare_r2", Put: 40 * time.Millisecond, CondPut: 40 * time.Millisecond, Get: 18 * time.Millisecond, Head: 15 * time.Millisecond, List: 25 * time.Millisecond, Delete: 25 * time.Millisecond},
			exp:   store.LatencyProfile{Name: "s3_express", Put: 4 * time.Millisecond, CondPut: 4 * time.Millisecond, Get: 2 * time.Millisecond, Head: 2 * time.Millisecond, List: 5 * time.Millisecond, Delete: 3 * time.Millisecond},
			azZRS: store.LatencyProfile{Name: "azure_prem_zrs", Put: 8 * time.Millisecond, CondPut: 8 * time.Millisecond, Get: 4 * time.Millisecond, Head: 4 * time.Millisecond, List: 10 * time.Millisecond, Delete: 6 * time.Millisecond},
			azLRS: store.LatencyProfile{Name: "azure_prem_lrs", Put: 5 * time.Millisecond, CondPut: 5 * time.Millisecond, Get: 3 * time.Millisecond, Head: 3 * time.Millisecond, List: 8 * time.Millisecond, Delete: 4 * time.Millisecond},
		},
	}

	for _, pf := range profiles {
		// (a1) S3 Standard Bucket
		memStd := store.NewMemObjectStore()
		srvStd := newBakeoffS3HTTPServer("bo-std", memStd)
		cStd := store.NewCountingObjectStore(store.NewS3ObjectStore(srvStd.URL, "bo-std", "us-east-1", "ak", "sk"), pf.s3Std)
		resStd := runBakeoffScenario(t, "s3_standard", pf.label, cStd, nil, []*store.CountingObjectStore{cStd}, nil)
		srvStd.Close()

		// (a2) Cloudflare R2 Bucket
		memR2 := store.NewMemObjectStore()
		srvR2 := newBakeoffS3HTTPServer("bo-r2", memR2)
		cR2 := store.NewCountingObjectStore(store.NewS3ObjectStore(srvR2.URL, "bo-r2", "auto", "ak", "sk"), pf.r2)
		resR2 := runBakeoffScenario(t, "cloudflare_r2", pf.label, cR2, nil, []*store.CountingObjectStore{cR2}, nil)
		srvR2.Close()

		// (b) S3 Express One Zone alone
		memExp := store.NewMemObjectStore()
		srvExp := newBakeoffS3HTTPServer("bo--use1-az4--x-s3", memExp)
		expClient := store.NewS3ExpressObjectStore(store.S3ExpressConfig{
			Endpoint: srvExp.URL, Bucket: "bo--use1-az4--x-s3", Region: "us-east-1", AZID: "use1-az4", AccessKey: "ak", SecretKey: "sk",
		})
		cExp := store.NewCountingObjectStore(expClient, pf.exp)
		resExp := runBakeoffScenario(t, "s3_express_az", pf.label, cExp, nil, []*store.CountingObjectStore{cExp}, nil)
		srvExp.Close()

		// (c1) Tiered Express -> Standard (Async + sync billing)
		memTHot1, memTCold1 := store.NewMemObjectStore(), store.NewMemObjectStore()
		srvTHot1 := newBakeoffS3HTTPServer("hot--use1-az4--x-s3", memTHot1)
		srvTCold1 := newBakeoffS3HTTPServer("cold-std", memTCold1)
		cTHot1 := store.NewCountingObjectStore(store.NewS3ExpressObjectStore(store.S3ExpressConfig{Endpoint: srvTHot1.URL, Bucket: "hot--use1-az4--x-s3", Region: "us-east-1", AZID: "use1-az4", AccessKey: "ak", SecretKey: "sk"}), pf.exp)
		cTCold1 := store.NewCountingObjectStore(store.NewS3ObjectStore(srvTCold1.URL, "cold-std", "us-east-1", "ak", "sk"), pf.s3Std)
		tAsync := store.NewTieredObjectStore(store.TieredConfig{Hot: cTHot1, Cold: cTCold1, Mode: store.PromoteAsync, PromoteInterval: 40 * time.Millisecond, BillingSync: true})
		resTierAsync := runBakeoffScenario(t, "tiered_async", pf.label, tAsync, nil, []*store.CountingObjectStore{cTHot1, cTCold1}, func() {
			_ = tAsync.Flush(context.Background())
		})
		tAsync.Close()
		srvTHot1.Close()
		srvTCold1.Close()

		// (c2) Tiered Express -> Standard (Sync)
		memTHot2, memTCold2 := store.NewMemObjectStore(), store.NewMemObjectStore()
		srvTHot2 := newBakeoffS3HTTPServer("hot2--use1-az4--x-s3", memTHot2)
		srvTCold2 := newBakeoffS3HTTPServer("cold2-std", memTCold2)
		cTHot2 := store.NewCountingObjectStore(store.NewS3ExpressObjectStore(store.S3ExpressConfig{Endpoint: srvTHot2.URL, Bucket: "hot2--use1-az4--x-s3", Region: "us-east-1", AZID: "use1-az4", AccessKey: "ak", SecretKey: "sk"}), pf.exp)
		cTCold2 := store.NewCountingObjectStore(store.NewS3ObjectStore(srvTCold2.URL, "cold2-std", "us-east-1", "ak", "sk"), pf.s3Std)
		tSync := store.NewTieredObjectStore(store.TieredConfig{Hot: cTHot2, Cold: cTCold2, Mode: store.PromoteSync, BillingSync: true})
		resTierSync := runBakeoffScenario(t, "tiered_sync", pf.label, tSync, nil, []*store.CountingObjectStore{cTHot2, cTCold2}, nil)
		tSync.Close()
		srvTHot2.Close()
		srvTCold2.Close()

		// (d) Fleet Mode: Real Peer HTTP fsync WAL + S3 Standard bucket
		memFl := store.NewMemObjectStore()
		srvFlBkt := newBakeoffS3HTTPServer("bo-fleet", memFl)
		cFlBkt := store.NewCountingObjectStore(store.NewS3ObjectStore(srvFlBkt.URL, "bo-fleet", "us-east-1", "ak", "sk"), pf.s3Std)
		walPeer, _ := fleet.NewWALStore(filepath.Join(t.TempDir(), "bo-peer-wal"))
		repPeer := fleet.NewReplicator(config.Config{DurabilityMode: "fleet", FleetSecret: testFleetSecret, FleetClockSkew: 30 * time.Second}, cFlBkt, walPeer, fleet.NewRegistry(cFlBkt, "bo-peer", "", "az2", 30*time.Second, time.Second))
		peerHTTPSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/internal/fleet/replicate":
				repPeer.HandleReplicate(w, r)
			case "/internal/fleet/wal":
				repPeer.HandleGetWAL(w, r)
			case "/internal/fleet/ack-uploaded":
				repPeer.HandleAckUploaded(w, r)
			}
		}))
		_ = fleet.NewRegistry(memFl, "bo-peer", peerHTTPSrv.URL, "az2", 30*time.Second, time.Second).RegisterOnce(context.Background())
		var flMgrRef *fleet.Manager
		resFleet := runBakeoffScenario(t, "fleet_s3_std", pf.label, cFlBkt, func(cfg config.Config, st *s3store.Store) *fleet.Manager {
			mgr, err := fleet.NewManager(cfg, cFlBkt, "bo-owner")
			if err != nil {
				t.Fatal(err)
			}
			st.SetFleetHooks(mgr.Replicator)
			flMgrRef = mgr
			return mgr
		}, []*store.CountingObjectStore{cFlBkt}, func() {
			if flMgrRef != nil {
				_ = flMgrRef.Replicator.FlushAgent(context.Background(), "bo-ag")
			}
		})
		peerHTTPSrv.Close()
		srvFlBkt.Close()

		// (e1) Azure Blob Premium ZRS
		memAzZ := store.NewMemObjectStore()
		srvAzZ := newBakeoffAzureHTTPServer("boacct", "state", azureKeyRaw, memAzZ)
		azZ, _ := store.NewAzureBlobObjectStore(store.AzureBlobConfig{Endpoint: srvAzZ.URL, Account: "boacct", Key: azureKeyB64, Container: "state", Redundancy: "zrs"})
		cAzZ := store.NewCountingObjectStore(azZ, pf.azZRS)
		resAzZ := runBakeoffScenario(t, "azure_prem_zrs", pf.label, cAzZ, nil, []*store.CountingObjectStore{cAzZ}, nil)
		srvAzZ.Close()

		// (e2) Azure Blob Premium LRS
		memAzL := store.NewMemObjectStore()
		srvAzL := newBakeoffAzureHTTPServer("boacct", "state", azureKeyRaw, memAzL)
		azL, _ := store.NewAzureBlobObjectStore(store.AzureBlobConfig{Endpoint: srvAzL.URL, Account: "boacct", Key: azureKeyB64, Container: "state", Redundancy: "lrs"})
		cAzL := store.NewCountingObjectStore(azL, pf.azLRS)
		resAzL := runBakeoffScenario(t, "azure_prem_lrs", pf.label, cAzL, nil, []*store.CountingObjectStore{cAzL}, nil)
		srvAzL.Close()

		for _, r := range []bakeoffResult{resStd, resR2, resExp, resTierAsync, resTierSync, resFleet, resAzZ, resAzL} {
			t.Logf("BAKEOFF_METRIC profile=%s backend=%s write_p50_ms=%.2f write_p99_ms=%.2f commit_p50_ms=%.2f commit_p99_ms=%.2f e2e_p50_ms=%.2f e2e_p99_ms=%.2f puts=%.1f cond_puts=%.1f gets=%.1f heads=%.1f lists=%.1f deletes=%.1f total_ops=%.1f peer_rpcs=%.1f bytes_up=%d bytes_down=%d",
				r.mode, r.name, r.writeP50Ms, r.writeP99Ms, r.commitP50Ms, r.commitP99Ms, r.e2eP50Ms, r.e2eP99Ms,
				r.putsPerRun, r.condPutsPerRun, r.getsPerRun, r.headsPerRun, r.listsPerRun, r.deletesPerRun, r.totalOpsPerRun, r.peerRPCsPerRun,
				r.bytesUpPerRun, r.bytesDownPerRun)
		}
	}
}
