package engine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/mcpclient"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/netguard"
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

// ExecResult captures tool output, attachments, sandbox duration, or an unpinned park instruction.
type ExecResult struct {
	Text        string
	Attachments []model.RunAttachment
	IsError     bool
	VmMs        int64
	Park        *ParkInstruction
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

	Store              store.Store
	Sandbox            sandbox.Driver
	WSHub              *events.WSHub
	MCP                *mcpclient.Client
	Signer             *crypto.ToolSigner
	WakeFn             func()
	Workflows          WorkflowRunnerCallback
	MaxToolOutputBytes int

	mcpMu    sync.RWMutex
	mcpCache map[[2]string]mcpDiscovery
}

func (r *Registry) maxToolOutputBytes() int {
	if r != nil && r.MaxToolOutputBytes > 0 {
		return r.MaxToolOutputBytes
	}
	return 1 << 20
}

// NewRegistry creates a tool Registry with SSRF-protected outbound HTTP transport.
func NewRegistry(allowLoopbackURLs bool) *Registry {
	reg := &Registry{
		builtins:          make(map[string]registeredEntry),
		allowLoopbackURLs: allowLoopbackURLs,
		mcpCache:          make(map[[2]string]mcpDiscovery),
	}
	reg.httpClient = reg.newSafeHTTPClient(30 * time.Second)
	return reg
}

func isForbiddenIP(ip net.IP) bool {
	return netguard.IsForbiddenIP(ip)
}

func (r *Registry) newSafeHTTPClient(timeout time.Duration) *http.Client {
	return netguard.NewSafeHTTPClient(netguard.Options{
		AllowLoopback: r.allowLoopbackURLs,
		Timeout:       timeout,
	})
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

type mcpDiscovery struct {
	fingerprint [32]byte
	tools       []mcpclient.DiscoveredTool
}

func (r *Registry) discoverMCP(ctx context.Context, ag *model.AgentConfig) []mcpclient.DiscoveredTool {
	if r.MCP == nil || len(ag.MCPServers) == 0 {
		return nil
	}
	var all []mcpclient.DiscoveredTool
	for _, spec := range ag.MCPServers {
		if ctx.Err() != nil {
			break
		}
		// Sessions, credentials and tool filters must change together.
		cacheKey := [2]string{ag.ID, spec.Name}
		raw, _ := json.Marshal(spec)
		fingerprint := sha256.Sum256(raw)
		r.mcpMu.RLock()
		cached, ok := r.mcpCache[cacheKey]
		r.mcpMu.RUnlock()
		if ok && cached.fingerprint == fingerprint {
			all = append(all, cached.tools...)
			continue
		}
		tools, err := r.MCP.DiscoverTools(ctx, ag, spec)
		if err != nil {
			continue
		}
		r.mcpMu.Lock()
		r.mcpCache[cacheKey] = mcpDiscovery{fingerprint, tools}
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
func (r *Registry) BuildSchemas(ctx context.Context, ag *model.AgentConfig) []llm.ToolSchema {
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
		mcpTools := r.discoverMCP(ctx, ag)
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

// Failed dispatch must clean up even if the request was cancelled.
func (r *Registry) clearPending(ctx context.Context, agentID, callID string) {
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	_ = r.Store.ClearParkedWait(cleanup, agentID, callID, false)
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
		r.clearPending(ctx, ag.ID, meta.ToolCallID)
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
	ctx, cancel := context.WithDeadline(ctx, time.UnixMilli(expiresAt))
	defer cancel()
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
		r.clearPending(ctx, ag.ID, meta.ToolCallID)
		return ExecResult{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, spec.URL, bytes.NewReader(raw))
	if err != nil {
		r.clearPending(ctx, ag.ID, meta.ToolCallID)
		return ExecResult{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range spec.Headers {
		req.Header.Set(k, v)
	}
	resp, err := r.httpClient.Do(req)
	if err != nil {
		r.clearPending(ctx, ag.ID, meta.ToolCallID)
		return ExecResult{}, err
	}
	defer resp.Body.Close()

	limit := min(512*1024, r.maxToolOutputBytes())
	body, err := io.ReadAll(io.LimitReader(resp.Body, int64(limit)+1))
	if err != nil {
		r.clearPending(ctx, ag.ID, meta.ToolCallID)
		return ExecResult{}, err
	}
	if len(body) > limit {
		body = append(body[:limit], []byte(fmt.Sprintf("\n[truncated: output exceeded %d byte limit]", limit))...)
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
	r.clearPending(ctx, ag.ID, meta.ToolCallID)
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
		return ExecResult{Text: out.ImmediateText, Attachments: out.Images, IsError: true}, fmt.Errorf("%s", out.ImmediateText)
	}
	return ExecResult{Text: out.ImmediateText, Attachments: out.Images}, nil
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

	limit := min(512*1024, r.maxToolOutputBytes())
	body, err := io.ReadAll(io.LimitReader(resp.Body, int64(limit)+1))
	if err != nil {
		return "", err
	}
	if len(body) > limit {
		body = append(body[:limit], []byte(fmt.Sprintf("\n[truncated: output exceeded %d byte limit]", limit))...)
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
	return netguard.ValidateURL(ctx, rawURL, netguard.Options{
		AllowLoopback: r.allowLoopbackURLs,
	})
}
