package events_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

func TestSSEReplayLiveMergeDedupeAndTerminalClose(t *testing.T) {
	st := s3store.New(store.NewMemObjectStore())
	defer st.Close()
	ctx := context.Background()

	now := time.Now().UnixMilli()
	minted := crypto.MintTenantAPIKey("ten_sse")
	if _, err := st.CreateTenant(ctx, store.CreateTenantParams{
		TenantID: "ten_sse", Name: "SSE", Tier: "free", BillingMode: "prepaid",
		KeyID: minted.ID, KeyName: "k", KeyPrefix: minted.Prefix, KeyHash: minted.KeyHash, Now: now,
	}); err != nil {
		t.Fatal(err)
	}
	_, tokHash := crypto.MintAgentToken("ten_sse", "ag_sse")
	if _, _, err := st.UpsertAgent(ctx, store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_sse", TenantID: "ten_sse", Key: "sse-agent", Engine: "pi",
			Model: "azure/gpt-6-luna", TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
		CreateOnly: true,
	}); err != nil {
		t.Fatal(err)
	}

	runID := "run_sse1"
	if _, err := st.CreateRun(ctx, model.RunRecord{
		ID: runID, AgentID: "ag_sse", TenantID: "ten_sse", Status: model.RunStatusRunning,
		Prompt: "hi", StartedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendEvent(ctx, "ag_sse", &runID, "run_started", map[string]any{"runId": runID}, now); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendEvent(ctx, "ag_sse", &runID, "text_delta", map[string]any{"delta": "hel"}, now+1); err != nil {
		t.Fatal(err)
	}

	broker := events.NewBroker()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = events.WriteSSE(w, r, st, broker, "ag_sse", events.SSEOptions{
			After:             0,
			RunID:             runID,
			HeartbeatInterval: 200 * time.Millisecond,
		})
	}))
	defer srv.Close()

	// Publish a duplicate event seq=2 and new live events seq=3,4 after brief delay so replay runs first.
	go func() {
		time.Sleep(40 * time.Millisecond)
		broker.Publish("ag_sse", model.AgentEventRecord{Seq: 2, RunID: &runID, Type: "text_delta", Data: map[string]any{"delta": "dup"}, CreatedAt: now + 1})
		broker.Publish("ag_sse", model.AgentEventRecord{Seq: 3, RunID: &runID, Type: "text_delta", Data: map[string]any{"delta": "lo"}, CreatedAt: now + 2})
		broker.Publish("ag_sse", model.AgentEventRecord{Seq: 4, RunID: &runID, Type: "run_completed", Data: map[string]any{"runId": runID}, CreatedAt: now + 3})
	}()

	resp, err := http.Get(srv.URL)
	if err != nil {
		t.Fatalf("GET SSE: %v", err)
	}
	defer resp.Body.Close()

	var body strings.Builder
	buf := make([]byte, 4096)
	for {
		n, rErr := resp.Body.Read(buf)
		if n > 0 {
			body.Write(buf[:n])
		}
		if rErr != nil {
			break
		}
	}
	raw := body.String()
	if !strings.HasPrefix(raw, ": connected\n\nretry: 100\n\n") {
		t.Fatalf("missing SSE preamble: %q", raw)
	}
	if strings.Contains(raw, `"delta":"dup"`) {
		t.Fatalf("duplicate seq=2 should have been skipped: %s", raw)
	}
	if !strings.Contains(raw, "id: 1\nevent: run_started") ||
		!strings.Contains(raw, "id: 3\nevent: text_delta") ||
		!strings.Contains(raw, "id: 4\nevent: run_completed") {
		t.Fatalf("missing expected events in SSE body:\n%s", raw)
	}

	wsFrame := events.FormatWSFrame(model.AgentEventRecord{Seq: 4, RunID: &runID, Type: "run_completed", CreatedAt: now + 3})
	var parsed map[string]any
	if err := json.Unmarshal(wsFrame, &parsed); err != nil || parsed["type"] != "event" {
		t.Fatalf("FormatWSFrame invalid: %s err=%v", wsFrame, err)
	}
}

type finishingStore struct {
	store.Store
	reads int
}

func (s *finishingStore) GetRun(context.Context, string, string) (*model.RunRecord, error) {
	s.reads++
	status := model.RunStatusRunning
	if s.reads > 1 {
		status = model.RunStatusCompleted
	}
	return &model.RunRecord{Status: status}, nil
}
func (s *finishingStore) GetEvents(_ context.Context, _ string, after int64, latest bool, _ string, limit int) ([]model.AgentEventRecord, int64, error) {
	if latest {
		return nil, 0, nil
	}
	var page []model.AgentEventRecord
	for seq := after + 1; seq <= 101 && len(page) < limit; seq++ {
		kind := "text_delta"
		if seq == 101 {
			kind = "run_completed"
		}
		page = append(page, model.AgentEventRecord{Seq: seq, Type: kind})
	}
	return page, 101, nil
}
func TestSSECompletionDuringReplayDrainsAllPages(t *testing.T) {
	w := httptest.NewRecorder()
	err := events.WriteSSE(w, httptest.NewRequest("GET", "/", nil), &finishingStore{}, events.NewBroker(), "a", events.SSEOptions{RunID: "r"})
	if err != nil || strings.Count(w.Body.String(), "id: ") != 101 || !strings.Contains(w.Body.String(), "event: run_completed") {
		t.Fatal(err, w.Body.Len())
	}
}

func TestWebSocketReplyParity(t *testing.T) {
	h := events.NewWSHub()
	owner, remove := h.RegisterConnection("a", nil)
	replacement, drop := h.RegisterConnection("a", nil)
	defer drop()
	h.RegisterTools("a", owner, []string{"tool"})
	h.RegisterTools("a", owner, nil)
	if !h.CanAnswer("a", owner, owner, "tool") || h.CanAnswer("a", replacement, owner, "tool") {
		t.Fatal("wrong recipient")
	}
	h.RegisterTools("a", replacement, []string{"tool"})
	if !h.CanAnswer("a", replacement, owner, "tool") {
		t.Fatal("registered socket rejected")
	}
	remove()
	if h.CanAnswer("a", owner, owner, "tool") {
		t.Fatal("disconnected socket")
	}
}
