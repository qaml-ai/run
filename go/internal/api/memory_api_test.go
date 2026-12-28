package api_test

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/api"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

func setupSmallLimitServer(t *testing.T, maxReqBytes int64) (*httptest.Server, string) {
	t.Helper()
	mem := store.NewMemObjectStore()
	st := s3store.New(mem)
	cfg := config.Config{
		StoreBackend:        "mem",
		BlobBackend:         "mem",
		AdminSecret:         "adm_lim",
		AllowDevVault:       true,
		DefaultModel:        "azure/gpt-6-luna",
		SandboxDriver:       "fake",
		AllowDevFakeSandbox: true,
		AllowMockModels:     true,
		AllowLoopbackURLs:   true,
		MaxRequestBodyBytes: maxReqBytes,
		LeaseTTL:            5 * time.Second,
		LeaseRenewInterval:  time.Second,
		WorkerPollInterval:  20 * time.Millisecond,
	}
	vault, _ := crypto.NewVaultKeys("", "", "current", true)
	broker := events.NewBroker()
	tools := engine.NewRegistry(true)
	llmClient := &llm.RouterClient{Cfg: cfg, Store: st, Vault: vault}
	eng := &engine.Engine{Store: st, Blobs: mem, LLM: llmClient, Tools: tools, Broker: broker, Cfg: cfg}
	runner := engine.NewRunner(eng, "wrk-lim", 20*time.Millisecond)
	ctx, cancel := context.WithCancel(context.Background())
	runner.Start(ctx)

	srv, err := api.NewServer(cfg, st, mem, vault, llmClient, tools, broker, eng, runner)
	if err != nil {
		t.Fatal(err)
	}
	httpSrv := httptest.NewServer(srv.Handler())
	t.Cleanup(func() {
		srv.Shutdown()
		httpSrv.Close()
		cancel()
		runner.WaitShutdown()
		_ = st.Close()
	})
	_, ten := doReq(t, http.MethodPost, httpSrv.URL+"/v2/admin/tenants", "adm_lim", nil, map[string]any{
		"name": "Limit Tenant", "initialCreditsUsd": 5.0,
	})
	return httpSrv, ten["apiKey"].(string)
}

func TestMaxBytesReaderReturns413OnOversizedBodies(t *testing.T) {
	srv, apiKey := setupSmallLimitServer(t, 4096)

	resp, agBody := doReq(t, http.MethodPut, srv.URL+"/v2/agents/lim-ag", apiKey, nil, map[string]any{
		"model": "mock/echo",
	})
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		t.Fatalf("create small agent = %d %+v", resp.StatusCode, agBody)
	}

	bigPad := strings.Repeat("A", 5000)
	cases := []struct {
		method string
		path   string
		body   map[string]any
	}{
		{http.MethodPost, "/v2/agents/lim-ag/runs", map[string]any{"prompt": bigPad}},
		{http.MethodPut, "/v2/agents/lim-ag", map[string]any{"instructions": bigPad}},
		{http.MethodPut, "/v2/skills/big-skill", map[string]any{"name": "big", "markdown": bigPad}},
	}
	for _, tc := range cases {
		r, body := doReq(t, tc.method, srv.URL+tc.path, apiKey, nil, tc.body)
		if r.StatusCode != http.StatusRequestEntityTooLarge {
			t.Fatalf("%s %s oversized body: got %d (%+v), want 413", tc.method, tc.path, r.StatusCode, body)
		}
		errObj, _ := body["error"].(map[string]any)
		if errObj == nil || errObj["code"] != "payload_too_large" {
			t.Fatalf("%s %s expected payload_too_large error, got %+v", tc.method, tc.path, body)
		}
	}
}

func TestRunWithImageAttachmentsEndToEnd(t *testing.T) {
	var sawImageURL atomic.Bool
	modelSrv := llm.NewFakeHTTPModelServer(func(_ int, reqBody map[string]any, w http.ResponseWriter, fl http.Flusher) {
		rawMsgs, _ := reqBody["messages"].([]any)
		for _, item := range rawMsgs {
			m, _ := item.(map[string]any)
			if m == nil || m["role"] != "user" {
				continue
			}
			if parts, ok := m["content"].([]any); ok {
				for _, p := range parts {
					pm, _ := p.(map[string]any)
					if pm != nil && pm["type"] == "image_url" {
						iu, _ := pm["image_url"].(map[string]any)
						if iu != nil {
							if urlStr, _ := iu["url"].(string); strings.HasPrefix(urlStr, "data:image/png;base64,") {
								sawImageURL.Store(true)
							}
						}
					}
				}
			}
		}
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id":    "chatcmpl_img",
			"model": "openai/gpt-6-luna",
			"choices": []map[string]any{{
				"index":         0,
				"delta":         map[string]any{"content": "looks like a 1x1 pixel"},
				"finish_reason": "stop",
			}},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer modelSrv.Close()

	env := setupTestServer(t, modelSrv.Server.URL)
	_, ten := doReq(t, http.MethodPost, env.srv.URL+"/v2/admin/tenants", "adm_test_secret", nil, map[string]any{
		"name": "Image Tenant", "initialCreditsUsd": 5.0,
	})
	apiKey := ten["apiKey"].(string)

	_, agRes := doReq(t, http.MethodPut, env.srv.URL+"/v2/agents/img-ag", apiKey, nil, map[string]any{
		"model": "openrouter/openai/gpt-6-luna",
	})
	agID := agRes["id"].(string)

	png1x1 := "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
	if _, err := base64.StdEncoding.DecodeString(png1x1); err != nil {
		t.Fatal(err)
	}

	r, runRes := doReq(t, http.MethodPost, env.srv.URL+"/v2/agents/img-ag/runs", apiKey, nil, map[string]any{
		"prompt": "describe this picture",
		"wait":   true,
		"attachments": []map[string]any{
			{
				"type":      "image",
				"mediaType": "image/png",
				"filename":  "pixel.png",
				"data":      png1x1,
			},
		},
	})
	if r.StatusCode != http.StatusOK || runRes["status"] != "completed" {
		t.Fatalf("image run failed: %d %+v", r.StatusCode, runRes)
	}
	if !sawImageURL.Load() {
		t.Fatal("expected fake model server to receive multimodal image_url data URI")
	}

	entries, err := env.store.ListAgentEntries(context.Background(), agID)
	if err != nil {
		t.Fatal(err)
	}
	foundRef := false
	for _, e := range entries {
		if e.Role == "user" && len(e.Content.Attachments) == 1 && strings.HasPrefix(e.Content.Attachments[0].Key, "tenants/") {
			foundRef = true
		}
	}
	if !foundRef {
		t.Fatalf("expected user journal entry to hold offloaded BlobRef attachment, got %+v", entries)
	}
}

type apiSpyObjectStore struct {
	store.ObjectStore
	mu      sync.Mutex
	getKeys []string
}

func (s *apiSpyObjectStore) Get(ctx context.Context, key string) ([]byte, store.ObjectMeta, error) {
	s.mu.Lock()
	s.getKeys = append(s.getKeys, key)
	s.mu.Unlock()
	return s.ObjectStore.Get(ctx, key)
}

func (s *apiSpyObjectStore) ResetGets() {
	s.mu.Lock()
	s.getKeys = nil
	s.mu.Unlock()
}

func (s *apiSpyObjectStore) GetKeys() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := make([]string, len(s.getKeys))
	copy(cp, s.getKeys)
	return cp
}

func setupSpyAPIServer(t *testing.T) (*httptest.Server, *apiSpyObjectStore, string) {
	t.Helper()
	spy := &apiSpyObjectStore{ObjectStore: store.NewMemObjectStore()}
	st := s3store.New(spy)
	cfg := config.Config{
		StoreBackend:        "mem",
		BlobBackend:         "mem",
		AdminSecret:         "adm_spy",
		AllowDevVault:       true,
		DefaultModel:        "azure/gpt-6-luna",
		SandboxDriver:       "fake",
		AllowDevFakeSandbox: true,
		AllowMockModels:     true,
		AllowLoopbackURLs:   true,
		LeaseTTL:            5 * time.Second,
		LeaseRenewInterval:  time.Second,
		WorkerPollInterval:  20 * time.Millisecond,
	}
	vault, _ := crypto.NewVaultKeys("", "", "current", true)
	broker := events.NewBroker()
	tools := engine.NewRegistry(true)
	llmClient := &llm.RouterClient{Cfg: cfg, Store: st, Vault: vault}
	eng := &engine.Engine{Store: st, Blobs: spy, LLM: llmClient, Tools: tools, Broker: broker, Cfg: cfg}
	runner := engine.NewRunner(eng, "wrk-spy", 20*time.Millisecond)
	ctx, cancel := context.WithCancel(context.Background())
	runner.Start(ctx)

	srv, err := api.NewServer(cfg, st, spy, vault, llmClient, tools, broker, eng, runner)
	if err != nil {
		t.Fatal(err)
	}
	httpSrv := httptest.NewServer(srv.Handler())
	t.Cleanup(func() {
		srv.Shutdown()
		httpSrv.Close()
		cancel()
		runner.WaitShutdown()
		_ = st.Close()
	})
	return httpSrv, spy, cfg.AdminSecret
}

func TestImportHistoryRejectsClientSuppliedBlobRefs(t *testing.T) {
	srvURL, spy, adm := setupSpyAPIServer(t)
	_, tenVictim := doReq(t, http.MethodPost, srvURL.URL+"/v2/admin/tenants", adm, nil, map[string]any{
		"name": "Victim Tenant", "initialCreditsUsd": 5.0,
	})
	_, tenAttacker := doReq(t, http.MethodPost, srvURL.URL+"/v2/admin/tenants", adm, nil, map[string]any{
		"name": "Attacker Tenant", "initialCreditsUsd": 5.0,
	})
	victimKey := tenVictim["apiKey"].(string)
	victimID := tenVictim["tenantId"].(string)
	attackerKey := tenAttacker["apiKey"].(string)

	_, vicAg := doReq(t, http.MethodPut, srvURL.URL+"/v2/agents/vic-ag", victimKey, nil, map[string]any{"model": "mock/echo"})
	vicAgID := vicAg["id"].(string)
	_, attAg := doReq(t, http.MethodPut, srvURL.URL+"/v2/agents/att-ag", attackerKey, nil, map[string]any{"model": "mock/echo"})
	_ = attAg

	foreignBlobKey := "tenants/" + victimID + "/agents/" + vicAgID + "/blobs/" + strings.Repeat("a", 64)
	victimHeadKey := "agents/" + vicAgID + "/head.json"
	_, _ = spy.ObjectStore.Put(context.Background(), foreignBlobKey, []byte("TOP SECRET VICTIM BLOB"), "text/plain")

	cases := []struct {
		name    string
		content map[string]any
	}{
		{
			name: "foreign_tenant_textRef",
			content: map[string]any{
				"text": "preview",
				"textRef": map[string]any{
					"key":       foreignBlobKey,
					"sha256":    strings.Repeat("a", 64),
					"sizeBytes": 22,
				},
			},
		},
		{
			name: "victim_head_json_textRef",
			content: map[string]any{
				"text": "preview",
				"textRef": map[string]any{
					"key":       victimHeadKey,
					"sha256":    strings.Repeat("b", 64),
					"sizeBytes": 100,
				},
			},
		},
		{
			name: "client_supplied_attachments",
			content: map[string]any{
				"text": "see image",
				"attachments": []map[string]any{{
					"key":       foreignBlobKey,
					"sha256":    strings.Repeat("a", 64),
					"sizeBytes": 22,
					"mediaType": "image/png",
				}},
			},
		},
	}

	for _, tc := range cases {
		r, body := doReq(t, http.MethodPost, srvURL.URL+"/v2/agents/att-ag/import-history", attackerKey, nil, map[string]any{
			"messages": []map[string]any{{
				"seq":     1,
				"role":    "user",
				"content": tc.content,
			}},
		})
		if r.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s: got status %d (%+v), want 400", tc.name, r.StatusCode, body)
		}
		errObj, _ := body["error"].(map[string]any)
		if errObj == nil || errObj["code"] != "invalid_request" {
			t.Fatalf("%s: expected invalid_request, got %+v", tc.name, body)
		}
	}

	// Run attacker agent and prove victim keys are never touched on spy ObjectStore.
	spy.ResetGets()
	r, runBody := doReq(t, http.MethodPost, srvURL.URL+"/v2/agents/att-ag/runs", attackerKey, nil, map[string]any{
		"prompt": "hello",
		"wait":   true,
	})
	if r.StatusCode != http.StatusOK || runBody["status"] != "completed" {
		t.Fatalf("attacker run failed: %d %+v", r.StatusCode, runBody)
	}
	for _, k := range spy.GetKeys() {
		if k == foreignBlobKey || k == victimHeadKey {
			t.Fatalf("attacker run accessed forbidden victim key %s", k)
		}
	}
}

func TestPromptDoesNotRewriteInlineDataURLs(t *testing.T) {
	srvURL, _, adm := setupSpyAPIServer(t)
	_, ten := doReq(t, http.MethodPost, srvURL.URL+"/v2/admin/tenants", adm, nil, map[string]any{
		"name": "DataURL Prompt Tenant", "initialCreditsUsd": 5.0,
	})
	apiKey := ten["apiKey"].(string)
	_, _ = doReq(t, http.MethodPut, srvURL.URL+"/v2/agents/dataurl-prompt-ag", apiKey, nil, map[string]any{"model": "mock/echo"})

	literalPrompt := `<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="> and data:application/pdf;base64,JVBERi0xLjQKJeLjz9M=`
	r, runBody := doReq(t, http.MethodPost, srvURL.URL+"/v2/agents/dataurl-prompt-ag/runs", apiKey, nil, map[string]any{
		"prompt": literalPrompt,
		"wait":   true,
	})
	if r.StatusCode != http.StatusOK || runBody["status"] != "completed" {
		t.Fatalf("run failed: %d %+v", r.StatusCode, runBody)
	}
	rHist, histBody := doReq(t, http.MethodGet, srvURL.URL+"/v2/agents/dataurl-prompt-ag/history", apiKey, nil, nil)
	if rHist.StatusCode != http.StatusOK {
		t.Fatalf("history failed: %d %+v", rHist.StatusCode, histBody)
	}
	msgs, _ := histBody["messages"].([]any)
	if len(msgs) == 0 {
		t.Fatalf("expected history messages, got %+v", histBody)
	}
	first, _ := msgs[0].(map[string]any)
	content, _ := first["content"].(map[string]any)
	if content == nil || content["text"] != literalPrompt {
		t.Fatalf("expected literal data-URL prompt preserved byte-for-byte, got %+v", content)
	}
	if atts, ok := content["attachments"].([]any); ok && len(atts) > 0 {
		t.Fatalf("expected 0 attachments extracted from prompt text, got %+v", atts)
	}
}
