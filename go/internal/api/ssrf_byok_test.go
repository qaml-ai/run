package api_test

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/api"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/netguard"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

func setupStrictSSRFServer(t *testing.T, netOpts *netguard.Options) *testEnv {
	t.Helper()
	mem := store.NewMemObjectStore()
	st := s3store.New(mem)
	cfg := config.Config{
		StoreBackend:        "mem",
		BlobBackend:         "mem",
		AdminSecret:         "adm_ssrf_secret",
		AllowDevVault:       true,
		DefaultModel:        "openai/gpt-4o",
		SandboxDriver:       "fake",
		AllowDevFakeSandbox: true,
		AllowMockModels:     true,
		AllowLoopbackURLs:   false,
		LeaseTTL:            5 * time.Second,
		LeaseRenewInterval:  time.Second,
		WorkerPollInterval:  20 * time.Millisecond,
	}
	vault, err := crypto.NewVaultKeys("", "", "current", true)
	if err != nil {
		t.Fatal(err)
	}
	broker := events.NewBroker()
	tools := engine.NewRegistry(false)
	llmClient := &llm.RouterClient{
		Cfg:           cfg,
		Store:         st,
		Vault:         vault,
		TenantNetOpts: netOpts,
	}
	eng := &engine.Engine{Store: st, Blobs: mem, LLM: llmClient, Tools: tools, Broker: broker, Cfg: cfg}
	runner := engine.NewRunner(eng, "ssrf-wrk", 20*time.Millisecond)
	ctx, cancel := context.WithCancel(context.Background())
	runner.Start(ctx)

	apiSrv, err := api.NewServer(cfg, st, mem, vault, llmClient, tools, broker, eng, runner)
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

func TestProviderUpsertRejectsSSRFBaseURL(t *testing.T) {
	env := setupStrictSSRFServer(t, nil)
	base := env.srv.URL

	resp, ten := doReq(t, http.MethodPost, base+"/v2/admin/tenants", "adm_ssrf_secret", nil, map[string]any{
		"name":              "SSRF Test Tenant",
		"initialCreditsUsd": 5.0,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create tenant = %d %+v", resp.StatusCode, ten)
	}
	apiKey := ten["apiKey"].(string)

	badURLs := []string{
		"http://127.0.0.1:8080/v1",
		"https://127.0.0.1/v1",
		"https://10.0.0.7:8080/v1",
		"https://169.254.169.254/latest/meta-data/",
		"https://100.64.0.1/v1",
		"https://[::1]/v1",
		"https://localhost/v1",
		"file:///etc/passwd",
		"ftp://93.184.216.34/v1",
		"http://93.184.216.34/v1",
		"https://93.184.216.34/v1?x=1",
		"https://93.184.216.34/v1?",
		"https://user:pass@93.184.216.34/v1",
		"https://93.184.216.34/v1#frag",
	}

	// Reject on create
	for _, bad := range badURLs {
		r, body := doReq(t, http.MethodPut, base+"/v2/providers/openai", apiKey, nil, map[string]any{
			"apiKey":  "sk-byok",
			"baseUrl": bad,
		})
		if r.StatusCode != http.StatusBadRequest {
			t.Fatalf("create PUT /v2/providers/openai with bad baseUrl %q: got %d (%+v), want 400", bad, r.StatusCode, body)
		}
	}

	// Valid public HTTPS baseUrl succeeds
	r, okBody := doReq(t, http.MethodPut, base+"/v2/providers/openai", apiKey, nil, map[string]any{
		"apiKey":  "sk-byok",
		"baseUrl": "https://93.184.216.34/v1",
	})
	if r.StatusCode != http.StatusOK || okBody["baseUrl"] != "https://93.184.216.34/v1" {
		t.Fatalf("valid PUT /v2/providers/openai = %d %+v", r.StatusCode, okBody)
	}

	// Reject on update too, leaving prior valid baseUrl intact
	for _, bad := range []string{"https://10.0.0.7/v1", "https://169.254.169.254/v1", "http://93.184.216.34/v1"} {
		r, body := doReq(t, http.MethodPut, base+"/v2/providers/openai", apiKey, nil, map[string]any{
			"baseUrl": bad,
		})
		if r.StatusCode != http.StatusBadRequest {
			t.Fatalf("update PUT /v2/providers/openai with bad baseUrl %q: got %d (%+v), want 400", bad, r.StatusCode, body)
		}
	}
	r, got := doReq(t, http.MethodGet, base+"/v2/providers/openai", apiKey, nil, nil)
	if r.StatusCode != http.StatusOK || got["baseUrl"] != "https://93.184.216.34/v1" {
		t.Fatalf("GET /v2/providers/openai after rejected updates = %d %+v", r.StatusCode, got)
	}

	// Clearing baseUrl with empty string succeeds
	r, cleared := doReq(t, http.MethodPut, base+"/v2/providers/openai", apiKey, nil, map[string]any{
		"baseUrl": "",
	})
	if r.StatusCode != http.StatusOK || cleared["baseUrl"] != nil {
		t.Fatalf("clearing baseUrl = %d %+v", r.StatusCode, cleared)
	}
}

func TestRouterClientBYOKSSRFBlocksPrivateDNSRedirectAndCapsError(t *testing.T) {
	var internalHits atomic.Int64
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/redir-https"):
			http.Redirect(w, r, "https://169.254.169.254/latest/meta-data/", http.StatusFound)
		case strings.HasPrefix(r.URL.Path, "/redir"):
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
		case strings.HasPrefix(r.URL.Path, "/err"):
			w.WriteHeader(http.StatusInternalServerError)
			big := strings.Repeat("SECRET_BODY_\x00\x07\r\n", 300)
			_, _ = w.Write([]byte(big))
		default:
			internalHits.Add(1)
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer tlsSrv.Close()

	pool := x509.NewCertPool()
	pool.AddCert(tlsSrv.Certificate())
	tlsAddr := strings.TrimPrefix(tlsSrv.URL, "https://")

	netOpts := &netguard.Options{
		AllowLoopback: false,
		RequireHTTPS:  true,
		TLSConfig: &tls.Config{
			RootCAs:    pool,
			ServerName: "127.0.0.1",
		},
		LookupIPAddr: func(_ context.Context, host string) ([]net.IPAddr, error) {
			switch host {
			case "private-dns.example.com":
				return []net.IPAddr{{IP: net.ParseIP("10.1.2.3")}}, nil
			case "redir.example.com", "err.example.com":
				return []net.IPAddr{{IP: net.ParseIP("93.184.216.34")}}, nil
			default:
				return []net.IPAddr{{IP: net.ParseIP("93.184.216.34")}}, nil
			}
		},
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, tlsAddr)
		},
	}

	env := setupStrictSSRFServer(t, netOpts)
	base := env.srv.URL
	resp, ten := doReq(t, http.MethodPost, base+"/v2/admin/tenants", "adm_ssrf_secret", nil, map[string]any{
		"name":              "BYOK Dial/Redirect Tenant",
		"initialCreditsUsd": 5.0,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create tenant = %d", resp.StatusCode)
	}
	apiKey := ten["apiKey"].(string)
	tenantID := ten["tenantId"].(string)

	// Also verify end-to-end agent run with a stored private-DNS baseUrl is refused at dial.
	_, ag := doReq(t, http.MethodPut, base+"/v2/agents/byok-ssrf", apiKey, nil, map[string]any{
		"model": "openai/gpt-4o",
	})
	_ = ag

	// Case 1: Hostname resolving to 10.1.2.3 (simulate stored URL or DNS flip after upsert)
	if err := env.store.UpsertProviderKey(context.Background(), store.UpsertProviderKeyParams{
		TenantID:  tenantID,
		Scope:     "default",
		Provider:  "openai",
		BaseURL:   "https://private-dns.example.com/v1",
		UpdatedAt: time.Now().UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	rRun1, run1 := doReq(t, http.MethodPost, base+"/v2/agents/byok-ssrf/runs", apiKey, nil, map[string]any{
		"prompt":    "probe 10.x",
		"wait":      true,
		"timeoutMs": 5000,
	})
	if rRun1.StatusCode != http.StatusOK || run1["status"] != "failed" {
		t.Fatalf("expected failed run for 10.x DNS, got %d %+v", rRun1.StatusCode, run1)
	}
	errMap1, _ := run1["error"].(map[string]any)
	if errMap1["code"] != "url_not_allowed" {
		t.Fatalf("expected error code url_not_allowed for 10.x dial block, got %+v", errMap1)
	}
	if internalHits.Load() != 0 {
		t.Fatalf("expected 0 hits on blocked internal target, got %d", internalHits.Load())
	}

	// Case 2: Public endpoint returning 302 to 169.254.169.254 is refused
	if err := env.store.UpsertProviderKey(context.Background(), store.UpsertProviderKeyParams{
		TenantID:  tenantID,
		Scope:     "default",
		Provider:  "openai",
		BaseURL:   "https://redir.example.com/redir",
		UpdatedAt: time.Now().UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	rRun2, run2 := doReq(t, http.MethodPost, base+"/v2/agents/byok-ssrf/runs", apiKey, nil, map[string]any{
		"prompt":    "probe 302 metadata",
		"wait":      true,
		"timeoutMs": 5000,
	})
	if rRun2.StatusCode != http.StatusOK || run2["status"] != "failed" {
		t.Fatalf("expected failed run for 302 metadata redirect, got %d %+v", rRun2.StatusCode, run2)
	}
	errMap2, _ := run2["error"].(map[string]any)
	if errMap2["code"] != "url_not_allowed" {
		t.Fatalf("expected error code url_not_allowed on 302 redirect, got %+v", errMap2)
	}

	// Case 2b: Redirect to HTTPS literal metadata IP is also refused
	if err := env.store.UpsertProviderKey(context.Background(), store.UpsertProviderKeyParams{
		TenantID:  tenantID,
		Scope:     "default",
		Provider:  "openai",
		BaseURL:   "https://redir.example.com/redir-https",
		UpdatedAt: time.Now().UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	rRun2b, run2b := doReq(t, http.MethodPost, base+"/v2/agents/byok-ssrf/runs", apiKey, nil, map[string]any{
		"prompt":    "probe 302 https metadata",
		"wait":      true,
		"timeoutMs": 5000,
	})
	if rRun2b.StatusCode != http.StatusOK || run2b["status"] != "failed" {
		t.Fatalf("expected failed run for 302 https metadata redirect, got %d %+v", rRun2b.StatusCode, run2b)
	}
	errMap2b, _ := run2b["error"].(map[string]any)
	if errMap2b["code"] != "url_not_allowed" {
		t.Fatalf("expected error code url_not_allowed on https 302 redirect, got %+v", errMap2b)
	}

	// Case 3: Upstream 500 error body is capped <= 512 bytes and control chars stripped
	if err := env.store.UpsertProviderKey(context.Background(), store.UpsertProviderKeyParams{
		TenantID:  tenantID,
		Scope:     "default",
		Provider:  "openai",
		BaseURL:   "https://err.example.com/err",
		UpdatedAt: time.Now().UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	rRun3, run3 := doReq(t, http.MethodPost, base+"/v2/agents/byok-ssrf/runs", apiKey, nil, map[string]any{
		"prompt":    "probe error cap",
		"wait":      true,
		"timeoutMs": 5000,
	})
	if rRun3.StatusCode != http.StatusOK || run3["status"] != "failed" {
		t.Fatalf("expected failed run for 500 upstream, got %d %+v", rRun3.StatusCode, run3)
	}
	rawJSON, _ := json.Marshal(run3["error"])
	errMap3, _ := run3["error"].(map[string]any)
	provErr, _ := errMap3["providerError"].(string)
	if len(provErr) == 0 || len(provErr) > 512 {
		t.Fatalf("expected providerError 1..512 bytes, got %d bytes (%s)", len(provErr), rawJSON)
	}
	if strings.ContainsAny(provErr, "\x00\x07\r\n") {
		t.Fatalf("expected control chars stripped from providerError, got %q", provErr)
	}
}
