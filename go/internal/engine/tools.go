package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
)

// ExecutionMeta provides per-call metadata passed to tool implementations.
type ExecutionMeta struct {
	TenantID   string
	AgentID    string
	RunID      string
	ToolCallID string
}

// Tool is an executable agent tool with a declared crash-recovery replay policy.
type Tool interface {
	Name() string
	Description() string
	Parameters() map[string]any
	ReplayPolicy() string // "safe" (idempotent/read-only) | "unsafe" (fail closed on mid-exec crash)
	Execute(ctx context.Context, meta ExecutionMeta, args map[string]any) (string, error)
}

// Registry resolves built-in Go tools and agent-configured HTTP webhook tools.
type Registry struct {
	mu                sync.RWMutex
	builtins          map[string]Tool
	allowLoopbackURLs bool
	httpClient        *http.Client
}

// NewRegistry creates a tool Registry.
func NewRegistry(allowLoopbackURLs bool) *Registry {
	return &Registry{
		builtins:          make(map[string]Tool),
		allowLoopbackURLs: allowLoopbackURLs,
		httpClient:        &http.Client{Timeout: 30 * time.Second},
	}
}

// Register registers a named built-in Tool.
func (r *Registry) Register(t Tool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.builtins[t.Name()] = t
}

// BuildSchemas returns all LLM ToolSchemas enabled for ag.
func (r *Registry) BuildSchemas(ag *model.AgentConfig) []llm.ToolSchema {
	var schemas []llm.ToolSchema
	seen := make(map[string]bool)

	for _, ct := range ag.Tools {
		seen[ct.Name] = true
		schemas = append(schemas, llm.ToolSchema{
			Name:        ct.Name,
			Description: ct.Description,
			Parameters:  ct.Parameters,
		})
	}

	r.mu.RLock()
	defer r.mu.RUnlock()
	allowedBuiltins := make(map[string]bool)
	for _, b := range ag.Builtins {
		allowedBuiltins[b] = true
	}
	for _, b := range ag.BuiltinTools {
		allowedBuiltins[b] = true
	}
	for name, bt := range r.builtins {
		if len(allowedBuiltins) > 0 && !allowedBuiltins[name] && !allowedBuiltins["*"] {
			continue
		}
		if seen[name] {
			continue
		}
		schemas = append(schemas, llm.ToolSchema{
			Name:        bt.Name(),
			Description: bt.Description(),
			Parameters:  bt.Parameters(),
		})
	}
	return schemas
}

// ReplayPolicy resolves whether toolName is "safe" (idempotent) or "unsafe" (fail closed).
func (r *Registry) ReplayPolicy(ag *model.AgentConfig, toolName string) string {
	for _, ct := range ag.Tools {
		if ct.Name == toolName {
			// Default custom webhooks to "unsafe" unless explicitly marked ReadOnly && !Mutating.
			if ct.ReadOnly && !ct.Mutating {
				return "safe"
			}
			return "unsafe"
		}
	}
	r.mu.RLock()
	bt, ok := r.builtins[toolName]
	r.mu.RUnlock()
	if ok {
		if bt.ReplayPolicy() == "safe" {
			return "safe"
		}
		return "unsafe"
	}
	return "unsafe"
}

// Execute invokes either an agent CustomToolSpec HTTP webhook or a registered built-in Tool.
func (r *Registry) Execute(ctx context.Context, ag *model.AgentConfig, toolName string, meta ExecutionMeta, args map[string]any) (string, error) {
	for _, ct := range ag.Tools {
		if ct.Name == toolName {
			if ct.Client {
				return "", fmt.Errorf("client tool %q requires client websocket connection", toolName)
			}
			if ct.URL == "" {
				return "", fmt.Errorf("custom tool %q has no webhook URL", toolName)
			}
			return r.executeWebhook(ctx, ct, meta, args)
		}
	}

	r.mu.RLock()
	bt, ok := r.builtins[toolName]
	r.mu.RUnlock()
	if ok {
		return bt.Execute(ctx, meta, args)
	}
	return "", fmt.Errorf("unknown tool %q", toolName)
}

func (r *Registry) executeWebhook(ctx context.Context, spec model.CustomToolSpec, meta ExecutionMeta, args map[string]any) (string, error) {
	if err := r.validateURL(spec.URL); err != nil {
		return "", err
	}
	payload := map[string]any{
		"toolCallId": meta.ToolCallID,
		"agentId":    meta.AgentID,
		"runId":      meta.RunID,
		"tenantId":   meta.TenantID,
		"tool":       spec.Name,
		"arguments":  args,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, spec.URL, bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range spec.Headers {
		req.Header.Set(k, v)
	}
	resp, err := r.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if err != nil {
		return "", err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return string(body), fmt.Errorf("webhook HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return string(body), nil
}

func (r *Registry) validateURL(rawURL string) error {
	u, err := url.Parse(rawURL)
	if err != nil {
		return fmt.Errorf("url_not_allowed: invalid URL: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("url_not_allowed: unsupported scheme %q", u.Scheme)
	}
	if r.allowLoopbackURLs {
		return nil
	}
	host := u.Hostname()
	if strings.EqualFold(host, "localhost") {
		return fmt.Errorf("url_not_allowed: loopback host forbidden")
	}
	if ip := net.ParseIP(host); ip != nil {
		if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() {
			return fmt.Errorf("url_not_allowed: private/loopback IP %s forbidden", host)
		}
	}
	return nil
}
