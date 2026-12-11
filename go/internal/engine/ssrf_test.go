package engine

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/model"
)

func TestSSRFBlocksPrivateIPsAndLoopbackRedirects(t *testing.T) {
	ctx := context.Background()
	reg := NewRegistry(false)
	RegisterDefaultBuiltins(reg)

	ag := &model.AgentConfig{ID: "ag_ssrf", Builtins: []string{"web"}}
	meta := ExecutionMeta{AgentID: ag.ID, RunID: "run_ssrf", ToolCallID: "tc_1"}

	blockedURLs := []string{
		"http://127.0.0.1:8080/secret",
		"http://169.254.169.254/latest/meta-data/",
		"http://10.0.0.1/internal",
		"http://192.168.1.1/router",
		"http://100.64.0.1/cgnat",
		"http://0.0.0.1/this-net",
		"http://198.18.0.1/benchmark",
		"http://240.0.0.1/reserved",
		"http://[::1]/loopback6",
		"http://[::ffff:127.0.0.1]/v4mapped",
		"http://[64:ff9b::a9fe:a9fe]/nat64",
		"http://localhost/admin",
		"http://metadata.google.internal/computeMetadata/v1/",
		"file:///etc/passwd",
	}
	for _, raw := range blockedURLs {
		_, err := reg.ExecuteRich(ctx, ag, "web_fetch", meta, map[string]any{"url": raw})
		if err == nil || !strings.Contains(err.Error(), "url_not_allowed") {
			t.Fatalf("expected url_not_allowed for %q, got %v", raw, err)
		}
	}

	// Redirect re-validation MUST reject redirecting from a public-looking URL into 127.0.0.1 / metadata IP.
	initReq, _ := http.NewRequest(http.MethodGet, "https://example.com/start", nil)
	for _, target := range []string{"http://127.0.0.1/secret", "http://169.254.169.254/latest/meta-data/", "http://localhost/x"} {
		redirReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
		if err := reg.httpClient.CheckRedirect(redirReq, []*http.Request{initReq}); err == nil || !strings.Contains(err.Error(), "url_not_allowed") {
			t.Fatalf("expected CheckRedirect url_not_allowed for redirect target %q, got %v", target, err)
		}
	}
}

func TestWebSearchReturnsUnavailableError(t *testing.T) {
	ctx := context.Background()
	reg := NewRegistry(false)
	RegisterDefaultBuiltins(reg)

	ag := &model.AgentConfig{ID: "ag_ws", Builtins: []string{"web"}}
	_, err := reg.ExecuteRich(ctx, ag, "web_search", ExecutionMeta{AgentID: ag.ID}, map[string]any{"query": "camelrun"})
	if err == nil {
		t.Fatal("expected web_search to return an explicit unavailable error, got nil")
	}
	ae, ok := err.(*apierr.Error)
	if !ok || ae.Code != "web_search_unavailable" {
		t.Fatalf("expected apierr code web_search_unavailable, got %T (%v)", err, err)
	}
}
