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
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/mcpclient"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/sandbox"
	"github.com/qaml-ai/run/go/internal/store"
)

const (
	defaultAsyncWebhookTimeoutMs = 60 * 60 * 1000
	minAsyncWebhookTimeoutMs     = 1_000
	maxAsyncWebhookTimeoutMs     = 24 * 60 * 60 * 1000
	callbackTokenGraceMs         = 60 * 1000
	wsToolCallTimeoutMs          = 5 * 60 * 1000
	defaultHumanInputTTLMs       = 14 * 24 * 60 * 60 * 1000
	defaultDelegateWaitTimeoutMs = 6 * 60 * 60 * 1000
)

// ExecutionMeta provides per-call metadata passed to tool implementations.
type ExecutionMeta struct {
	TenantID   string
	AgentID    string
	RunID      string
	StepID     string
	ToolCallID string
	Actor      string
}

// ParkInstruction instructs the run/workflow engine to park execution until an external signal or timer arrives.
type ParkInstruction struct {
	WaitID      string
	Kind        string // "webhook_tool" | "ws_tool" | "mcp_task" | "child_run" | "human_input"
	ToolName    string
	InputKind   string // "approval" | "question"
	InputPrompt map[string]any
	ExpiresAt   int64
	NextPollAt  int64
	PollJobKind string
	ChildRunID  string
}

// ExecResult captures tool output, sandbox duration, or an unpinned park instruction.
type ExecResult struct {
	Text    string
	IsError bool
	VmMs    int64
	Park    *ParkInstruction
}

// Tool is an executable agent tool with a declared crash-recovery replay policy.
type Tool interface {
	Name() string
	Description() string
	Parameters() map[string]any
	ReplayPolicy() string // "safe" (idempotent/read-only) | "unsafe" (fail closed on mid-exec crash)
	Execute(ctx context.Context, meta ExecutionMeta, args map[string]any) (string, error)
}

// RichTool is optionally implemented by built-in tools that emit VmMs metrics or ParkInstruction.
type RichTool interface {
	Tool
	ExecuteRich(ctx context.Context, ag *model.AgentConfig, meta ExecutionMeta, args map[string]any) (ExecResult, error)
}

// WorkflowRunnerCallback decouples built-in `codemode` execution from importing package workflow directly.
type WorkflowRunnerCallback interface {
	RunSyncOrPark(ctx context.Context, ag *model.AgentConfig, code string, opts map[string]any) (string, error)
}

type registeredEntry struct {
	tool  Tool
	suite string // "" for direct/custom test registrations, non-empty for camelRun suites ("files", "bash", ...)
}

// Registry resolves built-in Go tools, sandbox tools, skills, delegation, MCP servers, and HTTP/WS custom tools.
type Registry struct {
	mu                sync.RWMutex
	builtins          map[string]registeredEntry
	allowLoopbackURLs bool
	httpClient        *http.Client

	Store     store.Store
	Sandbox   sandbox.Driver
	WSHub     *events.WSHub
	MCP       *mcpclient.Client
	Signer    *crypto.ToolSigner
	WakeFn    func()
	Workflows WorkflowRunnerCallback

	mcpMu    sync.RWMutex
	mcpCache map[string][]mcpclient.DiscoveredTool
}

// NewRegistry creates a tool Registry with SSRF-protected outbound HTTP transport.
func NewRegistry(allowLoopbackURLs bool) *Registry {
	reg := &Registry{
		builtins:          make(map[string]registeredEntry),
		allowLoopbackURLs: allowLoopbackURLs,
		mcpCache:          make(map[string][]mcpclient.DiscoveredTool),
	}
	reg.httpClient = reg.newSafeHTTPClient(30 * time.Second)
	return reg
}

func isForbiddenIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if v4 := ip.To4(); v4 != nil {
		ip = v4
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() || ip.IsMulticast() {
		return true
	}
	// Block CGNAT 100.64.0.0/10 as well.
	if v4 := ip.To4(); v4 != nil && v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127 {
		return true
	}
	return false
}

func isForbiddenHostname(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".localhost") || strings.HasSuffix(h, ".local") || strings.HasSuffix(h, ".internal") {
		return true
	}
	return false
}

func (r *Registry) resolveAndValidateIPs(ctx context.Context, host string) ([]net.IPAddr, error) {
	if isForbiddenHostname(host) {
		return nil, fmt.Errorf("url_not_allowed: internal/loopback host forbidden (%s)", host)
	}
	if ip := net.ParseIP(host); ip != nil {
		if isForbiddenIP(ip) {
			return nil, fmt.Errorf("url_not_allowed: private/loopback IP %s forbidden", host)
		}
		return []net.IPAddr{{IP: ip}}, nil
	}
	ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, fmt.Errorf("url_not_allowed: DNS lookup failed for %q: %w", host, err)
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("url_not_allowed: no addresses resolved for %q", host)
	}
	for _, ipa := range ips {
		if isForbiddenIP(ipa.IP) {
			return nil, fmt.Errorf("url_not_allowed: resolved private/loopback IP %s forbidden", ipa.IP.String())
		}
	}
	return ips, nil
}

func (r *Registry) newSafeHTTPClient(timeout time.Duration) *http.Client {
	baseDialer := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	tr := &http.Transport{
		Proxy: nil, // prevent proxy bypass when enforcing egress IP rules
	}
	if r.allowLoopbackURLs {
		tr.Proxy = http.ProxyFromEnvironment
		tr.DialContext = baseDialer.DialContext
	} else {
		tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, fmt.Errorf("url_not_allowed: invalid dial address %q: %w", addr, err)
			}
			ips, err := r.resolveAndValidateIPs(ctx, host)
			if err != nil {
				return nil, err
			}
			return baseDialer.DialContext(ctx, network, net.JoinHostPort(ips[0].IP.String(), port))
		}
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return fmt.Errorf("url_not_allowed: too many redirects")
			}
			if req.URL != nil {
				if err := r.validateURLWithCtx(req.Context(), req.URL.String()); err != nil {
					return err
				}
			}
			return nil
		},
	}
}

// Register registers a direct/test Tool (always available unless filtered out explicitly).
func (r *Registry) Register(t Tool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.builtins[t.Name()] = registeredEntry{tool: t, suite: ""}
}

// RegisterSuite registers built-in tools belonging to a named suite (e.g. "files", "bash", "web", "human", "delegate", "skills", "history", "tool_search", "codemode").
// Suite tools are enabled only when requested via AgentConfig.Builtins or AgentConfig.BuiltinTools (including "*").
func (r *Registry) RegisterSuite(suite string, tools ...Tool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, t := range tools {
		r.builtins[t.Name()] = registeredEntry{tool: t, suite: suite}
	}
}

func (r *Registry) discoverMCP(ctx context.Context, ag *model.AgentConfig) []mcpclient.DiscoveredTool {
	if r.MCP == nil || len(ag.MCPServers) == 0 {
		return nil
	}
	var all []mcpclient.DiscoveredTool
	for _, spec := range ag.MCPServers {
		cacheKey := ag.ID + "|" + spec.Name + "|" + spec.URL
		r.mcpMu.RLock()
		cached, ok := r.mcpCache[cacheKey]
		r.mcpMu.RUnlock()
		if ok {
			all = append(all, cached...)
			continue
		}
		tools, err := r.MCP.DiscoverTools(ctx, ag, spec)
		if err != nil {
			continue
		}
		r.mcpMu.Lock()
		r.mcpCache[cacheKey] = tools
		r.mcpMu.Unlock()
		all = append(all, tools...)
	}
	return all
}

// HasBuiltinEnabled reports whether suite or tool name is enabled on ag.
func HasBuiltinEnabled(ag *model.AgentConfig, nameOrSuite string) bool {
	if slices.Contains(ag.Builtins, "*") || slices.Contains(ag.BuiltinTools, "*") {
		return true
	}
	return slices.Contains(ag.Builtins, nameOrSuite) || slices.Contains(ag.BuiltinTools, nameOrSuite)
}

// BuildSchemas returns all LLM ToolSchemas enabled for ag.
func (r *Registry) BuildSchemas(ag *model.AgentConfig) []llm.ToolSchema {
	var schemas []llm.ToolSchema
	seen := make(map[string]bool)

	hasToolSearch := HasBuiltinEnabled(ag, "tool_search")

	for _, ct := range ag.Tools {
		if ct.Deferred && hasToolSearch {
			continue
		}
		seen[ct.Name] = true
		schemas = append(schemas, llm.ToolSchema{
			Name:        ct.Name,
			Description: ct.Description,
			Parameters:  ct.Parameters,
		})
	}

	r.mu.RLock()
	allowedBuiltins := make(map[string]bool)
	for _, b := range ag.Builtins {
		allowedBuiltins[b] = true
	}
	for _, b := range ag.BuiltinTools {
		allowedBuiltins[b] = true
	}
	entries := make([]registeredEntry, 0, len(r.builtins))
	for _, ent := range r.builtins {
		entries = append(entries, ent)
	}
	r.mu.RUnlock()

	for _, ent := range entries {
		name := ent.tool.Name()
		if seen[name] {
			continue
		}
		if ent.suite != "" {
			if !allowedBuiltins["*"] && !allowedBuiltins[ent.suite] && !allowedBuiltins[name] {
				continue
			}
		} else {
			if len(allowedBuiltins) > 0 && !allowedBuiltins[name] && !allowedBuiltins["*"] {
				continue
			}
		}
		seen[name] = true
		schemas = append(schemas, llm.ToolSchema{
			Name:        name,
			Description: ent.tool.Description(),
			Parameters:  ent.tool.Parameters(),
		})
	}

	if r.MCP != nil && len(ag.MCPServers) > 0 {
		mcpTools := r.discoverMCP(context.Background(), ag)
		for _, mt := range mcpTools {
			deferred := mt.Server.Deferred != nil && *mt.Server.Deferred
			if deferred && hasToolSearch {
				continue
			}
			if seen[mt.QualifiedName] {
				continue
			}
			seen[mt.QualifiedName] = true
			schemas = append(schemas, llm.ToolSchema{
				Name:        mt.QualifiedName,
				Description: mt.Description,
				Parameters:  mt.InputSchema,
			})
		}
	}

	return schemas
}

// ReplayPolicy resolves whether toolName is "safe" (idempotent) or "unsafe" (fail closed).
func (r *Registry) ReplayPolicy(ag *model.AgentConfig, toolName string) string {
	for _, ct := range ag.Tools {
		if ct.Name == toolName {
			if ct.ReadOnly && !ct.Mutating {
				return "safe"
			}
			return "unsafe"
		}
	}
	if strings.Contains(toolName, "__") {
		for _, srv := range ag.MCPServers {
			prefix := srv.Name + "__"
			if strings.HasPrefix(toolName, prefix) {
				bare := strings.TrimPrefix(toolName, prefix)
				if mcpclient.IsOwnerSafe(srv, bare) {
					return "safe"
				}
				return "unsafe"
			}
		}
	}
	r.mu.RLock()
	ent, ok := r.builtins[toolName]
	r.mu.RUnlock()
	if ok {
		if ent.tool.ReplayPolicy() == "safe" {
			return "safe"
		}
		return "unsafe"
	}
	return "unsafe"
}

// Execute invokes a tool and returns its text output (compat wrapper over ExecuteRich).
func (r *Registry) Execute(ctx context.Context, ag *model.AgentConfig, toolName string, meta ExecutionMeta, args map[string]any) (string, error) {
	res, err := r.ExecuteRich(ctx, ag, toolName, meta, args)
	return res.Text, err
}

// ExecuteRich invokes an agent CustomToolSpec (sync/async webhook, WS local tool, client tool),
// external MCP tool/task, or registered built-in Tool, optionally returning VmMs or ParkInstruction.
func (r *Registry) ExecuteRich(ctx context.Context, ag *model.AgentConfig, toolName string, meta ExecutionMeta, args map[string]any) (ExecResult, error) {
	for _, ct := range ag.Tools {
		if ct.Name == toolName {
			return r.executeCustomTool(ctx, ag, ct, meta, args)
		}
	}

	if r.MCP != nil && strings.Contains(toolName, "__") && len(ag.MCPServers) > 0 {
		mcpTools := r.discoverMCP(ctx, ag)
		for _, mt := range mcpTools {
			if mt.QualifiedName == toolName {
				return r.executeMCPTool(ctx, ag, mt, meta, args)
			}
		}
	}

	r.mu.RLock()
	ent, ok := r.builtins[toolName]
	r.mu.RUnlock()
	if ok {
		if rt, isRich := ent.tool.(RichTool); isRich {
			return rt.ExecuteRich(ctx, ag, meta, args)
		}
		txt, err := ent.tool.Execute(ctx, meta, args)
		return ExecResult{Text: txt}, err
	}
	return ExecResult{}, fmt.Errorf("unknown tool %q", toolName)
}

func (r *Registry) executeCustomTool(ctx context.Context, ag *model.AgentConfig, ct model.CustomToolSpec, meta ExecutionMeta, args map[string]any) (ExecResult, error) {
	now := time.Now().UnixMilli()

	// WebSocket local tool if URL is unset or WS client explicitly registered the tool.
	if ct.URL == "" {
		if r.WSHub != nil && r.WSHub.HasTool(ag.ID, ct.Name) {
			return r.dispatchWSTool(ctx, ag, ct, meta, args, now)
		}
		if ct.Client {
			return ExecResult{
				Park: &ParkInstruction{
					WaitID:    meta.ToolCallID,
					Kind:      "human_input",
					ToolName:  ct.Name,
					InputKind: "question",
					InputPrompt: map[string]any{
						"clientTool": true,
						"tool":       ct.Name,
						"args":       args,
					},
					ExpiresAt: now + defaultHumanInputTTLMs,
				},
			}, nil
		}
		return ExecResult{}, fmt.Errorf("No connected WebSocket registered tool '%s'", ct.Name)
	}

	if ct.Async {
		return r.executeAsyncWebhook(ctx, ag, ct, meta, args, now)
	}
	txt, err := r.executeWebhook(ctx, ct, meta, args)
	return ExecResult{Text: txt}, err
}

func (r *Registry) dispatchWSTool(ctx context.Context, ag *model.AgentConfig, ct model.CustomToolSpec, meta ExecutionMeta, args map[string]any, now int64) (ExecResult, error) {
	if r.Store == nil || r.WSHub == nil {
		return ExecResult{}, fmt.Errorf("websocket tool runtime unavailable")
	}
	expiresAt := now + wsToolCallTimeoutMs
	_, err := r.WSHub.DispatchToolCall(ag.ID, ct.Name, meta.RunID, meta.ToolCallID, args, func(socketID string) error {
		detail, _ := json.Marshal(map[string]any{"socket": socketID, "tool": ct.Name})
		return r.Store.MarkParkedWait(ctx, model.ParkedWait{
			ID:         meta.ToolCallID,
			Kind:       "ws_tool",
			State:      "pending",
			TenantID:   ag.TenantID,
			AgentID:    ag.ID,
			RunID:      meta.RunID,
			StepID:     meta.StepID,
			ToolCallID: meta.ToolCallID,
			ToolName:   ct.Name,
			SocketID:   socketID,
			ExpiresAt:  expiresAt,
			Detail:     detail,
			CreatedAt:  now,
			UpdatedAt:  now,
		})
	})
	if err != nil {
		_ = r.Store.ClearParkedWait(ctx, ag.ID, meta.ToolCallID, false)
		return ExecResult{}, err
	}
	return ExecResult{
		Park: &ParkInstruction{
			WaitID:     meta.ToolCallID,
			Kind:       "ws_tool",
			ToolName:   ct.Name,
			ExpiresAt:  expiresAt,
			NextPollAt: expiresAt,
		},
	}, nil
}

func asyncWebhookTimeoutMs(spec model.CustomToolSpec) int64 {
	if spec.CallbackTimeoutMs == nil || *spec.CallbackTimeoutMs <= 0 {
		return defaultAsyncWebhookTimeoutMs
	}
	ms := *spec.CallbackTimeoutMs
	if ms < minAsyncWebhookTimeoutMs {
		return minAsyncWebhookTimeoutMs
	}
	if ms > maxAsyncWebhookTimeoutMs {
		return maxAsyncWebhookTimeoutMs
	}
	return ms
}

func (r *Registry) executeAsyncWebhook(ctx context.Context, ag *model.AgentConfig, spec model.CustomToolSpec, meta ExecutionMeta, args map[string]any, now int64) (ExecResult, error) {
	if err := r.validateURL(spec.URL); err != nil {
		return ExecResult{}, err
	}
	if r.Signer == nil || r.Store == nil {
		return ExecResult{}, fmt.Errorf("tool_identity_unavailable: async webhook callback signing not configured")
	}

	timeoutMs := asyncWebhookTimeoutMs(spec)
	expiresAt := now + timeoutMs
	cbTok, err := r.Signer.SignToolCallbackToken(ag.TenantID, ag.ID, meta.RunID, meta.ToolCallID, expiresAt+callbackTokenGraceMs)
	if err != nil {
		return ExecResult{}, err
	}
	cbURL := r.Signer.CallbackURL(meta.ToolCallID)

	// CRITICAL: Record pending park BEFORE firing HTTP POST so a fast callback arriving before
	// the HTTP response is captured durably without race loss!
	if err := r.Store.MarkParkedWait(ctx, model.ParkedWait{
		ID:         meta.ToolCallID,
		Kind:       "webhook_tool",
		State:      "pending",
		TenantID:   ag.TenantID,
		AgentID:    ag.ID,
		RunID:      meta.RunID,
		StepID:     meta.StepID,
		ToolCallID: meta.ToolCallID,
		ToolName:   spec.Name,
		ExpiresAt:  expiresAt,
		CreatedAt:  now,
		UpdatedAt:  now,
	}); err != nil {
		return ExecResult{}, err
	}

	payload := map[string]any{
		"toolCallId": meta.ToolCallID,
		"agentId":    meta.AgentID,
		"runId":      meta.RunID,
		"tenantId":   meta.TenantID,
		"tool":       spec.Name,
		"arguments":  args,
		"callback": map[string]any{
			"url":       cbURL,
			"token":     cbTok,
			"method":    "POST",
			"expiresAt": expiresAt,
		},
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		_ = r.Store.ClearParkedWait(ctx, ag.ID, meta.ToolCallID, false)
		return ExecResult{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, spec.URL, bytes.NewReader(raw))
	if err != nil {
		_ = r.Store.ClearParkedWait(ctx, ag.ID, meta.ToolCallID, false)
		return ExecResult{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range spec.Headers {
		req.Header.Set(k, v)
	}
	resp, err := r.httpClient.Do(req)
	if err != nil {
		_ = r.Store.ClearParkedWait(ctx, ag.ID, meta.ToolCallID, false)
		return ExecResult{}, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if err != nil {
		_ = r.Store.ClearParkedWait(ctx, ag.ID, meta.ToolCallID, false)
		return ExecResult{}, err
	}
	if resp.StatusCode == http.StatusAccepted {
		return ExecResult{
			Park: &ParkInstruction{
				WaitID:     meta.ToolCallID,
				Kind:       "webhook_tool",
				ToolName:   spec.Name,
				ExpiresAt:  expiresAt,
				NextPollAt: expiresAt,
			},
		}, nil
	}
	_ = r.Store.ClearParkedWait(ctx, ag.ID, meta.ToolCallID, false)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ExecResult{Text: string(body), IsError: true}, fmt.Errorf("Webhook tool '%s' returned HTTP %d: %s", spec.Name, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return ExecResult{Text: string(body)}, nil
}

func (r *Registry) executeMCPTool(ctx context.Context, ag *model.AgentConfig, mt mcpclient.DiscoveredTool, meta ExecutionMeta, args map[string]any) (ExecResult, error) {
	out, err := r.MCP.CallTool(ctx, ag, mt, meta.RunID, meta.ToolCallID, args, r.Store != nil)
	if err != nil {
		return ExecResult{}, err
	}
	if out.Task != nil && r.Store != nil {
		now := time.Now().UnixMilli()
		expiresAt := now + out.Task.TTLMs
		nextPollAt := now + out.Task.PollIntervalMs
		if out.Task.Status == "input_required" {
			nextPollAt = now + 10
		}
		detail, _ := json.Marshal(map[string]any{
			"source": "mcp_task",
			"mcpTask": map[string]any{
				"serverName":      mt.Server.Name,
				"serverUrl":       mt.Server.URL,
				"remoteName":      mt.RemoteName,
				"taskId":          out.Task.TaskID,
				"sessionId":       out.Task.SessionID,
				"protocolVersion": mt.ProtocolVersion,
				"status":          out.Task.Status,
				"pollIntervalMs":  out.Task.PollIntervalMs,
				"ttlMs":           out.Task.TTLMs,
			},
		})
		if mErr := r.Store.MarkParkedWait(ctx, model.ParkedWait{
			ID:         meta.ToolCallID,
			Kind:       "mcp_task",
			State:      "pending",
			TenantID:   ag.TenantID,
			AgentID:    ag.ID,
			RunID:      meta.RunID,
			StepID:     meta.StepID,
			ToolCallID: meta.ToolCallID,
			ToolName:   mt.QualifiedName,
			ExpiresAt:  expiresAt,
			NextPollAt: nextPollAt,
			Detail:     detail,
			CreatedAt:  now,
			UpdatedAt:  now,
		}); mErr != nil {
			return ExecResult{}, mErr
		}
		return ExecResult{
			Park: &ParkInstruction{
				WaitID:      meta.ToolCallID,
				Kind:        "mcp_task",
				ToolName:    mt.QualifiedName,
				ExpiresAt:   expiresAt,
				NextPollAt:  nextPollAt,
				PollJobKind: "mcp_task_poll",
			},
		}, nil
	}
	if out.IsError {
		return ExecResult{Text: out.ImmediateText, IsError: true}, fmt.Errorf("%s", out.ImmediateText)
	}
	return ExecResult{Text: out.ImmediateText}, nil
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
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return r.validateURLWithCtx(ctx, rawURL)
}

func (r *Registry) validateURLWithCtx(ctx context.Context, rawURL string) error {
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
	_, err = r.resolveAndValidateIPs(ctx, u.Hostname())
	return err
}
