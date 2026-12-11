package llm

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/netguard"
	"github.com/qaml-ai/run/go/internal/store"
)

const maxProviderErrorBytes = 512

func sanitizeProviderError(raw []byte) string {
	var b strings.Builder
	b.Grow(min(len(raw), maxProviderErrorBytes))
	s := string(raw)
	for _, r := range s {
		if r == '\r' || r == '\n' || r == '\t' {
			r = ' '
		} else if r < 0x20 || r == 0x7f {
			continue
		}
		if r == utf8.RuneError {
			continue
		}
		b.WriteRune(r)
	}
	cleaned := strings.TrimSpace(b.String())
	if len(cleaned) <= maxProviderErrorBytes {
		return cleaned
	}
	limit := maxProviderErrorBytes - 3
	out := cleaned[:limit]
	for len(out) > 0 && !utf8.ValidString(out) {
		out = out[:len(out)-1]
	}
	return out + "..."
}

// OpenAICompatClient streams chat completions from any OpenAI/OpenRouter-compatible endpoint.
type OpenAICompatClient struct {
	BaseURL        string
	APIKey         string
	Headers        map[string]string
	HTTPClient     *http.Client
	IsOpenRouter   bool
	BYOK           bool
	MaxStreamBytes int64
	MaxOutputBytes int
}

type openAIChatReq struct {
	Model          string           `json:"model"`
	Messages       []map[string]any `json:"messages"`
	Tools          []map[string]any `json:"tools,omitempty"`
	Stream         bool             `json:"stream"`
	StreamOptions  map[string]any   `json:"stream_options,omitempty"`
	MaxTokens      int              `json:"max_tokens,omitempty"`
	Temperature    *float64         `json:"temperature,omitempty"`
	ResponseFormat map[string]any   `json:"response_format,omitempty"`
}

// Stream sends a streaming chat-completions request and converts chunks into StreamEvents.
func (c *OpenAICompatClient) Stream(ctx context.Context, req Request, onEvent func(StreamEvent)) (Response, error) {
	httpClient := c.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 5 * time.Minute}
	}

	msgs := make([]map[string]any, 0, len(req.Messages)+1)
	if req.SystemPrompt != "" {
		msgs = append(msgs, map[string]any{"role": "system", "content": req.SystemPrompt})
	}
	var pendingToolImages []ContentImage
	flushToolImages := func() {
		if len(pendingToolImages) == 0 {
			return
		}
		parts := []map[string]any{
			{"type": "text", "text": "[Attached images from tool output]"},
		}
		for _, img := range pendingToolImages {
			mt := strings.TrimSpace(img.MediaType)
			if mt == "" {
				mt = "image/png"
			}
			parts = append(parts, map[string]any{
				"type": "image_url",
				"image_url": map[string]any{
					"url": "data:" + mt + ";base64," + img.Data,
				},
			})
		}
		msgs = append(msgs, map[string]any{
			"role":    "user",
			"content": parts,
		})
		pendingToolImages = nil
	}
	for _, m := range req.Messages {
		if m.Role != "tool" {
			flushToolImages()
		}
		item := map[string]any{"role": m.Role}
		switch m.Role {
		case "assistant":
			item["content"] = m.Text
			if len(m.ToolCalls) > 0 {
				tcs := make([]map[string]any, 0, len(m.ToolCalls))
				for _, tc := range m.ToolCalls {
					args := tc.ArgumentsJSON
					if args == "" && tc.Args != nil {
						b, _ := json.Marshal(tc.Args)
						args = string(b)
					}
					if args == "" {
						args = "{}"
					}
					tcs = append(tcs, map[string]any{
						"id":   tc.ID,
						"type": "function",
						"function": map[string]any{
							"name":      tc.Name,
							"arguments": args,
						},
					})
				}
				item["tool_calls"] = tcs
			}
		case "tool":
			item["tool_call_id"] = m.ToolCallID
			contentText := m.Text
			if len(m.Images) > 0 {
				pendingToolImages = append(pendingToolImages, m.Images...)
				note := fmt.Sprintf("[attached %d image(s)]", len(m.Images))
				if contentText == "" {
					contentText = note
				} else if !strings.Contains(contentText, note) {
					contentText += "\n" + note
				}
			}
			item["content"] = contentText
		default:
			if len(m.Images) > 0 && m.Role == "user" {
				parts := make([]map[string]any, 0, len(m.Images)+1)
				if m.Text != "" {
					parts = append(parts, map[string]any{
						"type": "text",
						"text": m.Text,
					})
				}
				for _, img := range m.Images {
					mt := strings.TrimSpace(img.MediaType)
					if mt == "" {
						mt = "image/png"
					}
					parts = append(parts, map[string]any{
						"type": "image_url",
						"image_url": map[string]any{
							"url": "data:" + mt + ";base64," + img.Data,
						},
					})
				}
				item["content"] = parts
			} else {
				item["content"] = m.Text
			}
		}
		msgs = append(msgs, item)
	}
	flushToolImages()

	var tools []map[string]any
	for _, t := range req.Tools {
		params := t.Parameters
		if params == nil {
			params = map[string]any{"type": "object", "properties": map[string]any{}}
		}
		tools = append(tools, map[string]any{
			"type": "function",
			"function": map[string]any{
				"name":        t.Name,
				"description": t.Description,
				"parameters":  params,
			},
		})
	}

	payload := openAIChatReq{
		Model:         req.Model,
		Messages:      msgs,
		Tools:         tools,
		Stream:        true,
		StreamOptions: map[string]any{"include_usage": true},
		MaxTokens:     req.MaxTokens,
		Temperature:   req.Temperature,
	}
	if len(req.OutputSchema) > 0 && string(req.OutputSchema) != "null" {
		var schemaObj any
		if json.Unmarshal(req.OutputSchema, &schemaObj) == nil {
			payload.ResponseFormat = map[string]any{
				"type": "json_schema",
				"json_schema": map[string]any{
					"name":   "response",
					"strict": true,
					"schema": schemaObj,
				},
			}
		}
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return Response{}, err
	}

	endpoint := strings.TrimRight(c.BaseURL, "/") + "/chat/completions"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return Response{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "text/event-stream")
	if c.APIKey != "" {
		httpReq.Header.Set("Authorization", "Bearer "+c.APIKey)
	}
	for k, v := range c.Headers {
		httpReq.Header.Set(k, v)
	}

	resp, err := httpClient.Do(httpReq)
	if err != nil {
		if strings.Contains(err.Error(), "url_not_allowed") {
			blockedErr := apierr.New("url_not_allowed", "Provider baseUrl is blocked by egress policy")
			return Response{StopReason: "error", ErrorMessage: blockedErr.Message}, blockedErr
		}
		return Response{StopReason: "error", ErrorMessage: err.Error()}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		rawErr, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		sanitized := sanitizeProviderError(rawErr)
		apiErr := apierr.New("model_error", fmt.Sprintf("Model provider HTTP %d: %s", resp.StatusCode, sanitized))
		apiErr.ProviderError = sanitized
		return Response{StopReason: "error", ErrorMessage: apiErr.Message}, apiErr
	}

	type tcAcc struct {
		id   string
		name strings.Builder
		args strings.Builder
	}
	accMap := make(map[int]*tcAcc)

	provider := "openai"
	if c.IsOpenRouter {
		provider = "openrouter"
	}
	const defaultMaxStreamBytes int64 = 512 << 20
	const defaultMaxOutputBytes = 4 << 20
	const maxSSELineBytes = 1 << 20

	maxOutputBytes := c.MaxOutputBytes
	if maxOutputBytes <= 0 {
		maxOutputBytes = defaultMaxOutputBytes
	}
	maxStreamBytes := c.MaxStreamBytes
	if maxStreamBytes <= 0 {
		maxStreamBytes = max(defaultMaxStreamBytes, int64(maxOutputBytes)*128)
	}

	var textBuf strings.Builder
	accumulatedOutputBytes := 0
	out := Response{Model: req.Model, Provider: provider, StopReason: "stop", BYOK: c.BYOK}
	partialErrResp := func(err error) (Response, error) {
		out.Text = textBuf.String()
		out.StopReason = "error"
		out.ErrorMessage = err.Error()
		return out, err
	}

	lr := &io.LimitedReader{R: resp.Body, N: maxStreamBytes + 1}
	scanner := bufio.NewScanner(lr)
	scanner.Buffer(make([]byte, 0, 64*1024), maxSSELineBytes)
	for scanner.Scan() {
		line := scanner.Text()
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			break
		}
		if data == "" {
			continue
		}
		var chunk struct {
			ID      string `json:"id"`
			Model   string `json:"model"`
			Choices []struct {
				FinishReason string `json:"finish_reason"`
				Delta        struct {
					Content   string `json:"content"`
					ToolCalls []struct {
						Index    int    `json:"index"`
						ID       string `json:"id"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
			Usage *struct {
				PromptTokens        int64    `json:"prompt_tokens"`
				CompletionTokens    int64    `json:"completion_tokens"`
				Cost                *float64 `json:"cost"`
				PromptTokensDetails *struct {
					CachedTokens int64 `json:"cached_tokens"`
				} `json:"prompt_tokens_details"`
			} `json:"usage"`
		}
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			continue
		}
		if chunk.ID != "" && out.Usage.GenerationID == "" {
			out.Usage.GenerationID = chunk.ID
		}
		if chunk.Model != "" {
			out.Model = chunk.Model
		}
		if chunk.Usage != nil {
			out.Usage.InputTokens = chunk.Usage.PromptTokens
			out.Usage.OutputTokens = chunk.Usage.CompletionTokens
			if chunk.Usage.PromptTokensDetails != nil {
				out.Usage.CacheReadTokens = chunk.Usage.PromptTokensDetails.CachedTokens
			}
			if chunk.Usage.Cost != nil {
				v := *chunk.Usage.Cost
				out.Usage.BilledCostUSD = &v
				out.Usage.CostSource = "openrouter"
			}
		}
		if len(chunk.Choices) > 0 {
			ch := chunk.Choices[0]
			if ch.Delta.Content != "" {
				accumulatedOutputBytes += len(ch.Delta.Content)
				if accumulatedOutputBytes > maxOutputBytes {
					return partialErrResp(apierr.New("runaway_output", fmt.Sprintf("Model output exceeded %d byte limit", maxOutputBytes)))
				}
				textBuf.WriteString(ch.Delta.Content)
				if onEvent != nil {
					onEvent(StreamEvent{Type: "text_delta", Delta: ch.Delta.Content})
				}
			}
			for _, tcd := range ch.Delta.ToolCalls {
				if tcd.Index < 0 {
					return partialErrResp(apierr.New("model_error", "Negative tool call index"))
				}
				// Empty deltas must not allocate a new accumulator.
				if _, seen := accMap[tcd.Index]; !seen && tcd.ID == "" && tcd.Function.Name == "" && tcd.Function.Arguments == "" {
					continue
				}
				accumulatedOutputBytes += len(tcd.ID) + len(tcd.Function.Name) + len(tcd.Function.Arguments)
				if accumulatedOutputBytes > maxOutputBytes {
					return partialErrResp(apierr.New("runaway_output", fmt.Sprintf("Model output exceeded %d byte limit", maxOutputBytes)))
				}
				acc, exists := accMap[tcd.Index]
				if !exists {
					acc = &tcAcc{}
					accMap[tcd.Index] = acc
				}
				if tcd.ID != "" {
					acc.id = tcd.ID
				}
				if tcd.Function.Name != "" {
					acc.name.WriteString(tcd.Function.Name)
				}
				if tcd.Function.Arguments != "" {
					acc.args.WriteString(tcd.Function.Arguments)
				}
				if onEvent != nil {
					onEvent(StreamEvent{
						Type: "tool_call_delta",
						ToolCall: &ToolCallDelta{
							Index:          tcd.Index,
							ID:             tcd.ID,
							Name:           tcd.Function.Name,
							ArgumentsDelta: tcd.Function.Arguments,
						},
					})
				}
			}
			switch ch.FinishReason {
			case "tool_calls":
				out.StopReason = "toolUse"
			case "length":
				out.StopReason = "length"
			case "stop":
				out.StopReason = "stop"
			}
		}
	}
	if err := scanner.Err(); err != nil {
		if errors.Is(err, bufio.ErrTooLong) {
			return partialErrResp(apierr.New("runaway_output", fmt.Sprintf("Model SSE line exceeded %d byte limit", maxSSELineBytes)))
		}
		return partialErrResp(err)
	}
	if lr.N <= 0 {
		return partialErrResp(apierr.New("runaway_output", fmt.Sprintf("Model SSE stream exceeded %d byte limit", maxStreamBytes)))
	}

	out.Text = textBuf.String()
	// Provider indices can be sparse. Iterate only the calls received.
	for _, i := range slices.Sorted(maps.Keys(accMap)) {
		acc := accMap[i]
		id := acc.id
		if id == "" {
			id = fmt.Sprintf("call_%d", uint64(i)+1)
		}
		rawArgs := strings.TrimSpace(acc.args.String())
		if rawArgs == "" {
			rawArgs = "{}"
		}
		var parsed map[string]any
		_ = json.Unmarshal([]byte(rawArgs), &parsed)
		out.ToolCalls = append(out.ToolCalls, ToolCall{
			ID:            id,
			Name:          acc.name.String(),
			ArgumentsJSON: rawArgs,
			Args:          parsed,
		})
	}
	if len(out.ToolCalls) > 0 && out.StopReason == "stop" {
		out.StopReason = "toolUse"
	}
	if onEvent != nil {
		cp := out
		onEvent(StreamEvent{Type: "done", Response: &cp})
	}
	return out, nil
}

// RouterClient selects mock, tenant BYOK, or platform credentials dynamically per request.
type RouterClient struct {
	Cfg           config.Config
	Store         store.Store
	Vault         crypto.VaultKeys
	Mock          Client
	BaseHTTP      *http.Client
	TenantHTTP    *http.Client
	TenantNetOpts *netguard.Options

	tenantHTTPOnce sync.Once
	safeTenantHTTP *http.Client
}

func (r *RouterClient) tenantHTTPClient() *http.Client {
	if r.TenantHTTP != nil {
		return r.TenantHTTP
	}
	r.tenantHTTPOnce.Do(func() {
		opts := netguard.Options{
			AllowLoopback: r.Cfg.AllowLoopbackURLs,
			RequireHTTPS:  !r.Cfg.AllowLoopbackURLs,
			Timeout:       5 * time.Minute,
		}
		if r.TenantNetOpts != nil {
			opts = *r.TenantNetOpts
			if opts.Timeout <= 0 {
				opts.Timeout = 5 * time.Minute
			}
		}
		r.safeTenantHTTP = netguard.NewSafeHTTPClient(opts)
	})
	return r.safeTenantHTTP
}

// Stream resolves the target provider credentials and executes the streaming call.
func (r *RouterClient) Stream(ctx context.Context, req Request, onEvent func(StreamEvent)) (Response, error) {
	if err := AssertModelNotRetired(req.Model, r.Cfg.DefaultModel); err != nil {
		return Response{}, err
	}
	ref, err := ParseModelRef(req.Model, r.Cfg.DefaultModel)
	if err != nil {
		return Response{}, err
	}
	if ref.IsMock {
		if !r.Cfg.AllowMockModels {
			return Response{}, apierr.New("model_unavailable", "Mock models are disabled")
		}
		if r.Mock == nil {
			r.Mock = NewEchoFakeClient()
		}
		return r.Mock.Stream(ctx, req, onEvent)
	}

	// Check tenant BYOK/scoped credentials first.
	scope := strings.TrimSpace(req.KeyScope)
	if scope == "" {
		scope = "default"
	}
	if r.Store != nil && req.TenantID != "" {
		for _, cand := range ref.Candidates {
			row, getErr := r.Store.GetProviderKey(ctx, req.TenantID, scope, cand)
			if getErr != nil {
				continue
			}
			apiKey := ""
			if row.SealedAPIKey != "" {
				opened, err := openTenantSecret(row.SealedAPIKey, req.TenantID, r.Vault)
				if err != nil {
					return Response{}, apierr.New("vault_key_missing", err.Error())
				}
				apiKey = opened
			}
			var aliases map[string]string
			_ = json.Unmarshal([]byte(row.ModelAliasesJSON), &aliases)
			modelID := ref.ModelID
			if target, ok := aliases[modelID]; ok && target != "" {
				modelID = target
			}
			var sealedHdrs map[string]string
			_ = json.Unmarshal([]byte(row.SealedHeadersJSON), &sealedHdrs)
			hdrs := make(map[string]string, len(sealedHdrs))
			for k, sv := range sealedHdrs {
				if v, err := openTenantSecret(sv, req.TenantID, r.Vault); err == nil {
					hdrs[k] = v
				}
			}
			baseURL := row.BaseURL
			httpCli := r.BaseHTTP
			if baseURL != "" {
				httpCli = r.tenantHTTPClient()
			} else {
				baseURL = defaultProviderBaseURL(cand, r.Cfg)
			}
			client := &OpenAICompatClient{
				BaseURL:      baseURL,
				APIKey:       apiKey,
				Headers:      hdrs,
				HTTPClient:   httpCli,
				IsOpenRouter: cand == "openrouter",
				BYOK:         apiKey != "",
			}
			reqCopy := req
			reqCopy.Model = modelID
			return client.Stream(ctx, reqCopy, onEvent)
		}
	}

	// Platform fallback keys (OpenRouter / OpenAI / Azure-via-OpenAI/OpenRouter).
	if (ref.Provider == "openrouter" || ref.Provider == "azure") && r.Cfg.OpenRouterAPIKey != "" {
		mID := ref.ModelID
		if ref.Provider == "azure" {
			mID = "openai/" + ref.ModelID
		}
		client := &OpenAICompatClient{
			BaseURL:      r.Cfg.OpenRouterBaseURL,
			APIKey:       r.Cfg.OpenRouterAPIKey,
			HTTPClient:   r.BaseHTTP,
			IsOpenRouter: true,
		}
		reqCopy := req
		reqCopy.Model = mID
		return client.Stream(ctx, reqCopy, onEvent)
	}
	if (ref.Provider == "openai" || ref.Provider == "azure") && r.Cfg.OpenAIAPIKey != "" {
		client := &OpenAICompatClient{
			BaseURL:    r.Cfg.OpenAIBaseURL,
			APIKey:     r.Cfg.OpenAIAPIKey,
			HTTPClient: r.BaseHTTP,
		}
		reqCopy := req
		reqCopy.Model = ref.ModelID
		return client.Stream(ctx, reqCopy, onEvent)
	}

	// Unconfigured model in dev/test with AllowMockModels and explicit mock fallback disabled:
	return Response{}, apierr.New("missing_provider_key", fmt.Sprintf("No API key configured for provider %q", ref.Provider))
}

func openTenantSecret(sealed, tenantID string, keys crypto.VaultKeys) (string, error) {
	if strings.HasPrefix(sealed, "b") {
		return crypto.OpenSecretBound(sealed, keys, tenantID)
	}
	return crypto.OpenSecret(sealed, keys)
}

func defaultProviderBaseURL(provider string, cfg config.Config) string {
	switch provider {
	case "openrouter":
		return cfg.OpenRouterBaseURL
	case "openai", "openai-responses":
		return cfg.OpenAIBaseURL
	default:
		return cfg.OpenAIBaseURL
	}
}
