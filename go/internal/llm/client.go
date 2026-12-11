// Package llm defines pluggable streaming LLM clients, model alias/retirement
// resolution, cost estimation, and OpenAI/OpenRouter wire protocols.
package llm

import (
	"context"
	"encoding/json"
)

// Client is a pluggable streaming model transport (fake, OpenAI/OpenRouter HTTP SSE, etc.).
type Client interface {
	Stream(ctx context.Context, req Request, onEvent func(StreamEvent)) (Response, error)
}

// Request represents a normalized multi-turn chat/tool completion call.
type Request struct {
	TenantID      string
	Model         string
	KeyScope      string
	SystemPrompt  string
	Messages      []Message
	Tools         []ToolSchema
	ThinkingLevel string
	MaxTokens     int
	Temperature   *float64
	OutputSchema  json.RawMessage
}

// ContentImage represents an inline image attachment sent to a multimodal LLM.
type ContentImage struct {
	MediaType string
	Data      string // base64 payload without data: prefix
	Filename  string
}

// Message represents a system/user/assistant/tool message in provider-neutral form.
type Message struct {
	Role       string
	Text       string
	Images     []ContentImage
	ToolCalls  []ToolCall
	ToolCallID string
	ToolName   string
	IsError    bool
}

// ToolCall represents an assistant-requested tool invocation.
type ToolCall struct {
	ID            string         `json:"id"`
	Name          string         `json:"name"`
	ArgumentsJSON string         `json:"argumentsJson"`
	Args          map[string]any `json:"args,omitempty"`
}

// ToolSchema describes a callable tool passed in a model request.
type ToolSchema struct {
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	Parameters  map[string]any `json:"parameters,omitempty"`
}

// ToolCallDelta emits incremental tool call arguments while streaming.
type ToolCallDelta struct {
	Index          int    `json:"index"`
	ID             string `json:"id,omitempty"`
	Name           string `json:"name,omitempty"`
	ArgumentsDelta string `json:"argumentsDelta,omitempty"`
}

// StreamEvent carries incremental streaming tokens or completion metadata.
type StreamEvent struct {
	Type     string         // "text_delta" | "tool_call_delta" | "done"
	Delta    string         // populated for "text_delta"
	ToolCall *ToolCallDelta // populated for "tool_call_delta"
	Response *Response      // populated for "done"
}

// Usage captures token counts and at-cost billing attribution from a single model call.
type Usage struct {
	InputTokens      int64    `json:"inputTokens"`
	OutputTokens     int64    `json:"outputTokens"`
	CacheReadTokens  int64    `json:"cacheReadTokens,omitempty"`
	CacheWriteTokens int64    `json:"cacheWriteTokens,omitempty"`
	BilledCostUSD    *float64 `json:"billedCostUsd,omitempty"`
	CostSource       string   `json:"costSource,omitempty"` // "openrouter" | "estimate"
	GenerationID     string   `json:"generationId,omitempty"`
}

// Response is the final normalized outcome of a streaming LLM call.
type Response struct {
	Text         string
	ToolCalls    []ToolCall
	StopReason   string // "stop" | "toolUse" | "length" | "error"
	ErrorMessage string
	Model        string
	Provider     string // "openrouter" | "openai" | "mock"
	Usage        Usage
	BYOK         bool
}
