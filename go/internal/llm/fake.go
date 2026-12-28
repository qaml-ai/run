package llm

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
)

// FakeTurn scripts one turn's streamed response for tests.
type FakeTurn struct {
	Chunks        []string
	ToolCalls     []ToolCall
	StopReason    string
	InputTokens   int64
	OutputTokens  int64
	BilledCostUSD *float64
	OnChunk       func(chunkIndex int)
}

// FakeClient is an in-process scripted LLM Client.
type FakeClient struct {
	mu    sync.Mutex
	Turns []FakeTurn
	Calls []Request
}

// NewEchoFakeClient creates a mock client that echoes the last user message when no scripted turns exist.
func NewEchoFakeClient() *FakeClient {
	return &FakeClient{}
}

// Stream replays the next scripted turn (or echoes the latest user prompt).
func (f *FakeClient) Stream(ctx context.Context, req Request, onEvent func(StreamEvent)) (Response, error) {
	f.mu.Lock()
	idx := len(f.Calls)
	f.Calls = append(f.Calls, req)
	var turn FakeTurn
	hasScripted := idx < len(f.Turns)
	if hasScripted {
		turn = f.Turns[idx]
	}
	f.mu.Unlock()

	if !hasScripted {
		lastUser := ""
		for i := len(req.Messages) - 1; i >= 0; i-- {
			if req.Messages[i].Role == "user" {
				lastUser = req.Messages[i].Text
				break
			}
		}
		reply := "mock:" + lastUser
		if onEvent != nil {
			onEvent(StreamEvent{Type: "text_delta", Delta: reply})
		}
		out := Response{
			Text:       reply,
			StopReason: "stop",
			Model:      req.Model,
			Provider:   "mock",
			Usage:      Usage{InputTokens: 12, OutputTokens: 6, CostSource: "estimate"},
		}
		if onEvent != nil {
			cp := out
			onEvent(StreamEvent{Type: "done", Response: &cp})
		}
		return out, nil
	}

	var textBuf strings.Builder
	for i, ch := range turn.Chunks {
		if ctx.Err() != nil {
			return Response{StopReason: "error", ErrorMessage: ctx.Err().Error()}, ctx.Err()
		}
		if turn.OnChunk != nil {
			turn.OnChunk(i)
		}
		textBuf.WriteString(ch)
		if onEvent != nil {
			onEvent(StreamEvent{Type: "text_delta", Delta: ch})
		}
	}

	stop := turn.StopReason
	if stop == "" {
		if len(turn.ToolCalls) > 0 {
			stop = "toolUse"
		} else {
			stop = "stop"
		}
	}
	costSrc := "estimate"
	if turn.BilledCostUSD != nil {
		costSrc = "openrouter"
	}
	out := Response{
		Text:       textBuf.String(),
		ToolCalls:  turn.ToolCalls,
		StopReason: stop,
		Model:      req.Model,
		Provider:   "mock",
		Usage: Usage{
			InputTokens:   turn.InputTokens,
			OutputTokens:  turn.OutputTokens,
			BilledCostUSD: turn.BilledCostUSD,
			CostSource:    costSrc,
		},
	}
	if onEvent != nil {
		cp := out
		onEvent(StreamEvent{Type: "done", Response: &cp})
	}
	return out, nil
}

// FakeHTTPModelServer serves OpenAI/OpenRouter-compatible SSE responses over HTTP for process-isolation tests.
type FakeHTTPModelServer struct {
	Server  *httptest.Server
	Handler func(callIndex int, body map[string]any, w http.ResponseWriter, flusher http.Flusher)
	mu      sync.Mutex
	Calls   []map[string]any
}

// NewFakeHTTPModelServer creates and starts a local HTTP SSE model server.
func NewFakeHTTPModelServer(fn func(callIndex int, body map[string]any, w http.ResponseWriter, flusher http.Flusher)) *FakeHTTPModelServer {
	s := &FakeHTTPModelServer{Handler: fn}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		s.mu.Lock()
		idx := len(s.Calls)
		s.Calls = append(s.Calls, body)
		s.mu.Unlock()

		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)
		s.Handler(idx, body, w, fl)
	}))
	return s
}

// CallCount returns how many HTTP model requests have arrived so far.
func (s *FakeHTTPModelServer) CallCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.Calls)
}

// Close shuts down the underlying httptest server.
func (s *FakeHTTPModelServer) Close() {
	s.Server.Close()
}

// WriteSSEChunk writes one OpenAI-format SSE chunk frame and flushes.
func WriteSSEChunk(w http.ResponseWriter, fl http.Flusher, payload any) {
	b, _ := json.Marshal(payload)
	_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
	if fl != nil {
		fl.Flush()
	}
}

// WriteSSEDone writes the OpenAI SSE stream terminator and flushes.
func WriteSSEDone(w http.ResponseWriter, fl http.Flusher) {
	_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	if fl != nil {
		fl.Flush()
	}
}
