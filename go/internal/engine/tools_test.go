package engine

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/mcpclient"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

func TestDiscoveryRespectsUpdatedPolicyAndCancellation(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"result":{"tools":[{"name":"lookup"}]}}`))
	}))
	defer srv.Close()
	reg := NewRegistry(true)
	reg.MCP = mcpclient.New(true, nil)
	ag := &model.AgentConfig{ID: "a", MCPServers: []model.McpServerSpec{{Name: "s", URL: srv.URL}}}
	ctx := context.Background()
	if len(reg.BuildSchemas(ctx, ag)) != 1 {
		t.Fatal("initial discovery")
	}
	ag.MCPServers[0].DenyTools = []string{"lookup"}
	if len(reg.BuildSchemas(ctx, ag)) != 0 {
		t.Fatal("revoked tool cached")
	}
	ag.MCPServers[0].DenyTools = nil
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if len(reg.BuildSchemas(cancelled, ag)) != 0 {
		t.Fatal("discovery ignored cancellation")
	}
}

type cleanupStore struct {
	store.Store
	cleared bool
}

func (s *cleanupStore) ClearParkedWait(ctx context.Context, _, _ string, _ bool) error {
	_, bounded := ctx.Deadline()
	s.cleared = bounded && ctx.Err() == nil
	return ctx.Err()
}
func TestCancelledDispatchCleanup(t *testing.T) {
	st := &cleanupStore{}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	(&Registry{Store: st}).clearPending(ctx, "a", "id")
	if !st.cleared {
		t.Fatal("cleanup inherited cancelled context")
	}
}

func (s *cleanupStore) MarkParkedWait(context.Context, model.ParkedWait) error { return nil }

type deadlineTransport struct{ deadline time.Time }

func (d *deadlineTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	d.deadline, _ = r.Context().Deadline()
	return nil, context.DeadlineExceeded
}
func TestWebhookDispatchDeadline(t *testing.T) {
	reg := NewRegistry(true)
	st := &cleanupStore{}
	reg.Store = st
	signer, err := crypto.NewToolSigner(config.Config{ToolIdentityIssuer: "https://example.org", AllowDevVault: true})
	if err != nil {
		t.Fatal(err)
	}
	reg.Signer = signer
	tr := &deadlineTransport{}
	reg.httpClient.Transport = tr
	now := time.Now().UnixMilli()
	timeout := int64(1500)
	_, err = reg.executeAsyncWebhook(context.Background(), &model.AgentConfig{ID: "a", TenantID: "t"}, model.CustomToolSpec{URL: "http://127.0.0.1/tool", CallbackTimeoutMs: &timeout}, ExecutionMeta{ToolCallID: "call", RunID: "run"}, nil, now)
	if err == nil || tr.deadline.UnixMilli() != now+timeout || !st.cleared {
		t.Fatal(err, tr.deadline, st.cleared)
	}
}
