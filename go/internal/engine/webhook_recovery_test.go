package engine_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

// Lose the worker after the assistant response is durable but before
// the terminal CAS publishes completion and enqueues settlement.
type loseTerminalStore struct{ store.Store }

func (s loseTerminalStore) CommitRunTerminalFenced(ctx context.Context, lease model.AgentLease, p store.CommitRunTerminalParams) (*model.AgentEventRecord, error) {
	if p.Status == model.RunStatusCompleted {
		return nil, store.ErrLeaseLost
	}
	return s.Store.CommitRunTerminalFenced(ctx, lease, p)
}

func TestWebhookRecoveryAfterFinalTurn(t *testing.T) {
	ctx := context.Background()
	var posts, turns atomic.Int32
	hook := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		posts.Add(1)
		w.WriteHeader(http.StatusAccepted)
	}))
	defer hook.Close()
	dir := t.TempDir()
	st := openTestFSStore(t, dir)
	defer st.Close()
	tid, aid, rid := seedDurabilityAgent(t, st, "final_hook", []model.CustomToolSpec{{Name: "async_hook", URL: hook.URL, Async: true, Mutating: true}})
	cfg := config.Config{AllowDevVault: true, ToolIdentityIssuer: hook.URL, AllowLoopbackURLs: true}
	signer, err := crypto.NewToolSigner(cfg)
	if err != nil {
		t.Fatal(err)
	}
	cli := &scriptedLLM{handler: func(req llm.Request) llm.Response {
		turns.Add(1)
		cost := 0.001
		resp := llm.Response{Provider: "openrouter", Usage: llm.Usage{BilledCostUSD: &cost, InputTokens: 10, OutputTokens: 5}}
		last := req.Messages[len(req.Messages)-1]
		if last.Role == "tool" {
			resp.Text = "wh-done:" + last.Text
			resp.StopReason = "stop"
		} else {
			resp.ToolCalls = []llm.ToolCall{{ID: "tc_sig_hook", Name: "async_hook", ArgumentsJSON: "{}"}}
			resp.StopReason = "toolUse"
		}
		return resp
	}}
	execute := func(db store.Store, owner string) error {
		tools := engine.NewRegistry(true)
		tools.Signer = signer
		tools.Store = db
		e := &engine.Engine{Store: db, Tools: tools, LLM: cli, Broker: events.NewBroker(), Cfg: cfg}
		return e.ExecuteRun(ctx, aid, rid, owner)
	}
	if err := execute(st, "first"); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixMilli()
	outcome, _, err := st.DeliverParkedSignal(ctx, aid, "tc_sig_hook", tid, rid, model.ParkedSignalPayload{OK: true, Result: json.RawMessage(`{"ci":"green"}`), At: now}, now)
	if err != nil || outcome != "delivered" {
		t.Fatal(outcome, err)
	}
	if err := execute(loseTerminalStore{st}, "second"); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatal(err)
	}
	reopened := openTestFSStore(t, dir)
	defer reopened.Close()
	if err := execute(reopened, "third"); err != nil {
		t.Fatal(err)
	}
	done, err := reopened.GetRun(ctx, aid, rid)
	if err != nil || done.Status != model.RunStatusCompleted || !strings.Contains(done.Text, "green") {
		t.Fatal(done, err)
	}
	if posts.Load() != 1 || turns.Load() != 2 || done.Usage.InputTokens != 20 || len(done.ToolCalls) != 1 {
		t.Fatalf("webhook posts=%d model turns=%d input tokens=%d tool results=%d", posts.Load(), turns.Load(), done.Usage.InputTokens, len(done.ToolCalls))
	}
	waitForUsageSettlement(t, reopened, tid, aid, rid, 2*time.Second)
	ledger, err := reopened.ListLedger(ctx, tid, 20)
	if err != nil {
		t.Fatal(err)
	}
	rows := 0
	for _, entry := range ledger {
		if entry.Kind == "usage" {
			rows++
			if entry.RefID != "run:"+rid || entry.AmountUSD != -0.002 {
				t.Fatalf("unexpected usage charge: %+v", entry)
			}
		}
	}
	if rows != 1 {
		t.Fatalf("usage rows=%d, want 1", rows)
	}
}
