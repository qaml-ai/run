package llm_test

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/llm"
)

func TestModelAliasRetirementAndCost(t *testing.T) {
	if got := llm.ConcreteModelID("", ""); got != llm.DefaultModelID {
		t.Fatalf("empty default = %q", got)
	}
	if got := llm.ConcreteModelID("camelrun/default", "azure/gpt-6-luna"); got != "azure/gpt-6-luna" {
		t.Fatalf("camelrun/default = %q", got)
	}
	if got := llm.ExpandModelAlias("camelrun/fast", "azure/gpt-6-luna"); got != "openrouter/meta/muse-ember" {
		t.Fatalf("camelrun/fast = %q", got)
	}
	ref, err := llm.ParseModelRef("claude-haiku-5-5", "azure/gpt-6-luna")
	if err != nil || ref.Provider != "anthropic" || ref.ModelID != "claude-haiku-5-5" {
		t.Fatalf("ParseModelRef bare claude = %+v err=%v", ref, err)
	}
	if _, err := llm.ParseModelRef("some-unknown-bare-model", "azure/gpt-6-luna"); err == nil {
		t.Fatal("expected model_provider_required error")
	} else {
		var ae *apierr.Error
		if !errors.As(err, &ae) || ae.Code != "model_provider_required" || ae.Status != 400 {
			t.Fatalf("unexpected err: %v", err)
		}
	}
	if err := llm.AssertModelNotRetired("anthropic/claude-3-5-haiku-latest", ""); err == nil {
		t.Fatal("expected model_retired error")
	} else {
		var ae *apierr.Error
		if !errors.As(err, &ae) || ae.Code != "model_retired" || ae.Replacement != "anthropic/claude-haiku-5-5" {
			t.Fatalf("unexpected retired err: %+v", ae)
		}
	}

	billed := 0.0042
	rcBilled := llm.ResolveResponseCost("openrouter/meta/muse-ember", "azure/gpt-6-luna", llm.Response{
		Provider: "openrouter",
		Model:    "meta/muse-ember",
		Usage:    llm.Usage{InputTokens: 1000, OutputTokens: 500, BilledCostUSD: &billed},
	}, nil)
	if rcBilled.Pending || rcBilled.Unknown || rcBilled.CostUSD != 0.0042 || rcBilled.CostSource != "openrouter" {
		t.Fatalf("ResolveResponseCost billed = %+v", rcBilled)
	}
	est, estOK := llm.ComputeCatalogEstimateUSD("azure/gpt-6-luna", "", llm.Usage{InputTokens: 1_000_000, OutputTokens: 1_000_000}, nil)
	if !estOK || est != 0.60 {
		t.Fatalf("ComputeCatalogEstimateUSD estimate = (%v, %v), want (0.6, true)", est, estOK)
	}

	// Unknown model never falls back to a hardcoded default price.
	rcUnk := llm.ResolveResponseCost("openai/unknown-future-model", "azure/gpt-6-luna", llm.Response{
		Provider: "openai",
		Model:    "unknown-future-model",
		Usage:    llm.Usage{InputTokens: 1000, OutputTokens: 500},
	}, nil)
	if !rcUnk.Unknown || rcUnk.CostUSD != 0 {
		t.Fatalf("ResolveResponseCost unknown = %+v, want Unknown=true CostUSD=0", rcUnk)
	}
	if st := llm.ModelPriceStatus("openrouter/openai/gpt-6-luna", "azure/gpt-6-luna", nil); st != "priced" {
		t.Fatalf("ModelPriceStatus priced = %q", st)
	}
	if st := llm.ModelPriceStatus("openrouter/meta/muse-ember-1.1:free", "azure/gpt-6-luna", nil); st != "free" {
		t.Fatalf("ModelPriceStatus free = %q", st)
	}
	if st := llm.ModelPriceStatus("openrouter/unknown/custom-model", "azure/gpt-6-luna", nil); st != "unknown" {
		t.Fatalf("ModelPriceStatus unknown = %q", st)
	}

	// OpenRouter platform response without usage.cost stays Pending instead of billing catalog estimate!
	rcPend := llm.ResolveResponseCost("openrouter/openai/gpt-6-luna", "azure/gpt-6-luna", llm.Response{
		Provider: "openrouter",
		Model:    "openai/gpt-6-luna",
		Usage:    llm.Usage{InputTokens: 1000, OutputTokens: 500, GenerationID: "gen_miss"},
	}, nil)
	if !rcPend.Pending || rcPend.CostUSD != 0 || rcPend.GenerationID == nil || *rcPend.GenerationID != "gen_miss" {
		t.Fatalf("ResolveResponseCost pending = %+v", rcPend)
	}
	// OpenRouter free model is never pending.
	rcFree := llm.ResolveResponseCost("openrouter/meta/muse-ember-1.1:free", "azure/gpt-6-luna", llm.Response{
		Provider: "openrouter",
		Usage:    llm.Usage{InputTokens: 1000, OutputTokens: 500},
	}, nil)
	if rcFree.Pending || rcFree.CostUSD != 0 || rcFree.CostSource != "openrouter" {
		t.Fatalf("ResolveResponseCost free = %+v", rcFree)
	}
	if m := llm.MergeCostSource("openrouter", "estimate"); m != "estimate" {
		t.Fatalf("MergeCostSource = %q, want estimate", m)
	}
}

func TestOpenAICompatSSETextAndToolCalls(t *testing.T) {
	srv := llm.NewFakeHTTPModelServer(func(_ int, _ map[string]any, w http.ResponseWriter, fl http.Flusher) {
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id":    "gen_123",
			"model": "openai/gpt-6-luna",
			"choices": []map[string]any{{
				"delta": map[string]any{"content": "Let me check "},
			}},
		})
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id": "gen_123",
			"choices": []map[string]any{{
				"delta": map[string]any{
					"content": "that.",
					"tool_calls": []map[string]any{{
						"index": 0,
						"id":    "call_abc",
						"function": map[string]any{
							"name":      "lookup_",
							"arguments": `{"k":`,
						},
					}},
				},
			}},
		})
		llm.WriteSSEChunk(w, fl, map[string]any{
			"id": "gen_123",
			"choices": []map[string]any{{
				"finish_reason": "tool_calls",
				"delta": map[string]any{
					"tool_calls": []map[string]any{{
						"index": 0,
						"function": map[string]any{
							"name":      "user",
							"arguments": `"u1"}`,
						},
					}},
				},
			}},
			"usage": map[string]any{
				"prompt_tokens":     100,
				"completion_tokens": 25,
				"cost":              0.00123,
			},
		})
		llm.WriteSSEDone(w, fl)
	})
	defer srv.Close()

	client := &llm.OpenAICompatClient{
		BaseURL:      srv.Server.URL,
		APIKey:       "sk-test",
		IsOpenRouter: true,
	}
	var deltas strings.Builder
	resp, err := client.Stream(context.Background(), llm.Request{
		Model:    "openai/gpt-6-luna",
		Messages: []llm.Message{{Role: "user", Text: "find u1"}},
	}, func(ev llm.StreamEvent) {
		if ev.Type == "text_delta" {
			deltas.WriteString(ev.Delta)
		}
	})
	if err != nil {
		t.Fatalf("Stream: %v", err)
	}
	if resp.Text != "Let me check that." || deltas.String() != "Let me check that." {
		t.Fatalf("Text/deltas = %q / %q", resp.Text, deltas.String())
	}
	if resp.StopReason != "toolUse" || len(resp.ToolCalls) != 1 {
		t.Fatalf("StopReason=%q ToolCalls=%+v", resp.StopReason, resp.ToolCalls)
	}
	if tc := resp.ToolCalls[0]; tc.ID != "call_abc" || tc.Name != "lookup_user" || tc.Args["k"] != "u1" {
		t.Fatalf("unexpected ToolCall: %+v", tc)
	}
	if resp.Usage.BilledCostUSD == nil || *resp.Usage.BilledCostUSD != 0.00123 || resp.Usage.GenerationID != "gen_123" {
		t.Fatalf("unexpected Usage: %+v", resp.Usage)
	}
}
