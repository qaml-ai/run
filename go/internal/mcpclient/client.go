// Package mcpclient implements external MCP Streamable HTTP / JSON-RPC 2.0 tool discovery,
// synchronous tool calls, and MCP Tasks (`io.modelcontextprotocol/tasks`, protocol 2026-07-28).
package mcpclient

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/netguard"
)

const (
	ProtocolVersion20260728 = "2026-07-28"
	McpTasksExtensionID     = "io.modelcontextprotocol/tasks"

	DefaultTaskTTLMs  = 24 * 60 * 60 * 1000
	DefaultPollMs     = 5000
	DefaultMinPollMs  = 1000
	MaxPollMs         = 60000
	MaxTaskResultByte = 1_000_000
)

// DiscoveredTool describes one tool exposed by an external MCP server.
type DiscoveredTool struct {
	QualifiedName       string
	RemoteName          string
	Description         string
	InputSchema         map[string]any
	Server              model.McpServerSpec
	ServerSupportsTasks bool
	ToolTaskSupport     string // "" | "forbidden" | "optional" | "required"
	ProtocolVersion     string
	SessionID           string
}

// InputRequest describes an MCP task elicitation or approval pause (`input_required`).
type InputRequest struct {
	Method          string         `json:"method"` // "agent-runtime/approval" | "elicitation/create"
	Mode            string         `json:"mode,omitempty"`
	Message         string         `json:"message,omitempty"`
	RequestedSchema map[string]any `json:"requestedSchema,omitempty"`
	URL             string         `json:"url,omitempty"`
	ElicitationID   string         `json:"elicitationId,omitempty"`
}

// TaskResult represents a live or terminal MCP Task state returned by `tools/call` or `tasks/get`.
type TaskResult struct {
	TaskID         string
	SessionID      string
	Status         string // "working" | "input_required" | "completed" | "failed" | "cancelled"
	StatusMessage  string
	PollIntervalMs int64
	TTLMs          int64
	ResultText     string
	IsError        bool
	ErrorMessage   string
	InputKey       string
	InputRequest   *InputRequest
	Images         []model.RunAttachment
}

// CallOutcome is returned by CallTool: either an immediate result or a background MCP Task.
type CallOutcome struct {
	ImmediateText string
	IsError       bool
	Images        []model.RunAttachment
	Task          *TaskResult
}

// Client talks to external MCP HTTP servers with SSRF validation and optional EdDSA tool identity.
type Client struct {
	AllowLoopbackURLs bool
	MinPollIntervalMs int64
	MaxResponseBytes  int64
	Signer            *crypto.ToolSigner
	HTTP              *http.Client
	netOpts           netguard.Options
	reqSeq            atomic.Int64
}

// New creates an MCP Client with SSRF-protected HTTP transport (dial-time IP pinning and redirect checks).
func New(allowLoopback bool, signer *crypto.ToolSigner) *Client {
	return NewWithOptions(netguard.Options{
		AllowLoopback: allowLoopback,
		Timeout:       30 * time.Second,
	}, signer)
}

// NewWithOptions creates an MCP Client using custom netguard SSRF options (useful for testing DNS/dial interception).
func NewWithOptions(opts netguard.Options, signer *crypto.ToolSigner) *Client {
	if opts.Timeout <= 0 {
		opts.Timeout = 30 * time.Second
	}
	return &Client{
		AllowLoopbackURLs: opts.AllowLoopback,
		MinPollIntervalMs: DefaultMinPollMs,
		Signer:            signer,
		HTTP:              netguard.NewSafeHTTPClient(opts),
		netOpts:           opts,
	}
}

func (c *Client) effectiveNetOpts() netguard.Options {
	opts := c.netOpts
	opts.AllowLoopback = c.AllowLoopbackURLs
	if opts.Timeout <= 0 {
		opts.Timeout = 30 * time.Second
	}
	return opts
}

func (c *Client) clampPollMs(raw int64) int64 {
	if raw <= 0 {
		raw = DefaultPollMs
	}
	minMs := c.MinPollIntervalMs
	if minMs <= 0 {
		minMs = DefaultMinPollMs
	}
	if raw < minMs {
		return minMs
	}
	if raw > MaxPollMs {
		return MaxPollMs
	}
	return raw
}

func normalizeTTLMs(raw int64) int64 {
	if raw <= 0 {
		return DefaultTaskTTLMs
	}
	if raw < 50 {
		return 50
	}
	if raw > DefaultTaskTTLMs {
		return DefaultTaskTTLMs
	}
	return raw
}

// ValidateURL checks that serverURL is http/https and not pointing at private/loopback/reserved targets unless AllowLoopbackURLs is set.
func (c *Client) ValidateURL(rawURL string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return c.ValidateURLWithCtx(ctx, rawURL)
}

// ValidateURLWithCtx validates rawURL using ctx for DNS resolution.
func (c *Client) ValidateURLWithCtx(ctx context.Context, rawURL string) error {
	return netguard.ValidateURL(ctx, rawURL, c.effectiveNetOpts())
}

// IsOwnerMutating reports whether owner config marks this MCP tool mutating.
// Untrusted server ToolAnnotations are intentionally ignored (matching codemode-park-policy.ts).
func IsOwnerMutating(spec model.McpServerSpec, remoteName string) bool {
	qualified := spec.Name + "__" + remoteName
	for _, m := range spec.MutatingTools {
		if m == "*" || m == remoteName || m == qualified {
			return true
		}
	}
	return false
}

// IsOwnerSafe reports whether owner config explicitly marks this MCP tool safe/read-only/idempotent.
func IsOwnerSafe(spec model.McpServerSpec, remoteName string) bool {
	if IsOwnerMutating(spec, remoteName) {
		return false
	}
	qualified := spec.Name + "__" + remoteName
	for _, r := range spec.ReadOnlyTools {
		if r == "*" || r == remoteName || r == qualified {
			return true
		}
	}
	for _, r := range spec.IdempotentTools {
		if r == "*" || r == remoteName || r == qualified {
			return true
		}
	}
	return false
}

func (c *Client) rpc(ctx context.Context, ag *model.AgentConfig, spec model.McpServerSpec, sessionID, runID, callID, method string, params any) (map[string]any, string, error) {
	if err := c.ValidateURLWithCtx(ctx, spec.URL); err != nil {
		return nil, sessionID, err
	}
	id := c.reqSeq.Add(1)
	reqBody, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  params,
	})
	if err != nil {
		return nil, sessionID, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, spec.URL, bytes.NewReader(reqBody))
	if err != nil {
		return nil, sessionID, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("MCP-Protocol-Version", ProtocolVersion20260728)
	if sessionID != "" {
		req.Header.Set("Mcp-Session-Id", sessionID)
	}
	for k, v := range spec.Headers {
		req.Header.Set(k, v)
	}
	if spec.Auth != nil && spec.Auth.Type == "runtime" && c.Signer != nil && ag != nil {
		aud := spec.Audience
		if aud == "" {
			if u, pErr := url.Parse(spec.URL); pErr == nil {
				aud = u.Scheme + "://" + u.Host + u.Path
			}
		}
		if tok, sErr := c.Signer.SignToolIdentity(ag, aud, runID, callID, ""); sErr == nil {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}

	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, sessionID, err
	}
	defer resp.Body.Close()

	if nextSID := strings.TrimSpace(resp.Header.Get("Mcp-Session-Id")); nextSID != "" {
		sessionID = nextSID
	}
	maxResp := c.MaxResponseBytes
	if maxResp <= 0 {
		maxResp = 2 * 1024 * 1024
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResp+1))
	if err != nil {
		return nil, sessionID, err
	}
	if int64(len(raw)) > maxResp {
		return nil, sessionID, fmt.Errorf("mcp_response_too_large: MCP response exceeded %d bytes", maxResp)
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, sessionID, fmt.Errorf("mcp_auth_expired: MCP server HTTP %d", resp.StatusCode)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, sessionID, fmt.Errorf("MCP HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}

	var rpcResp struct {
		ID     *int64         `json:"id"`
		Result map[string]any `json:"result"`
		Error  *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &rpcResp); err != nil {
		return nil, sessionID, fmt.Errorf("invalid MCP JSON-RPC response: %w", err)
	}
	if rpcResp.ID != nil && *rpcResp.ID != id {
		return nil, sessionID, fmt.Errorf("MCP response id mismatch")
	}
	if rpcResp.Error != nil {
		return nil, sessionID, fmt.Errorf("MCP error (%d): %s", rpcResp.Error.Code, rpcResp.Error.Message)
	}
	return rpcResp.Result, sessionID, nil
}

// DiscoverTools initializes an MCP session (with stateless fallback) and lists allowed tools.
func (c *Client) DiscoverTools(ctx context.Context, ag *model.AgentConfig, spec model.McpServerSpec) ([]DiscoveredTool, error) {
	sessionID := ""
	supportsTasks := false

	initRes, sid, initErr := c.rpc(ctx, ag, spec, "", "", "", "initialize", map[string]any{
		"protocolVersion": ProtocolVersion20260728,
		"capabilities": map[string]any{
			"tasks": map[string]any{
				"requests": map[string]any{
					"tools": map[string]any{"call": map[string]any{}},
				},
			},
		},
		"clientInfo": map[string]any{"name": "camelrun-go", "version": "2.0"},
	})
	if initErr == nil {
		sessionID = sid
		if caps, ok := initRes["capabilities"].(map[string]any); ok {
			if tasks, ok := caps["tasks"].(map[string]any); ok {
				if reqs, ok := tasks["requests"].(map[string]any); ok {
					if tc, ok := reqs["tools"].(map[string]any); ok {
						if _, hasCall := tc["call"]; hasCall {
							supportsTasks = true
						}
					}
				} else {
					supportsTasks = true
				}
			}
		}
	}

	listRes, sid, err := c.rpc(ctx, ag, spec, sessionID, "", "", "tools/list", map[string]any{})
	if err != nil {
		return nil, err
	}
	sessionID = sid

	rawTools, _ := listRes["tools"].([]any)
	allow := toSet(spec.AllowTools)
	deny := toSet(spec.DenyTools)

	var out []DiscoveredTool
	for _, item := range rawTools {
		tm, ok := item.(map[string]any)
		if !ok {
			continue
		}
		name, _ := tm["name"].(string)
		if name == "" {
			continue
		}
		if len(allow) > 0 && !allow[name] {
			continue
		}
		if deny[name] {
			continue
		}
		desc, _ := tm["description"].(string)
		schema, _ := tm["inputSchema"].(map[string]any)
		if schema == nil {
			schema = map[string]any{"type": "object"}
		}
		taskSup := ""
		if execMap, ok := tm["execution"].(map[string]any); ok {
			taskSup, _ = execMap["taskSupport"].(string)
		}
		out = append(out, DiscoveredTool{
			QualifiedName:       spec.Name + "__" + name,
			RemoteName:          name,
			Description:         desc,
			InputSchema:         schema,
			Server:              spec,
			ServerSupportsTasks: supportsTasks,
			ToolTaskSupport:     taskSup,
			ProtocolVersion:     ProtocolVersion20260728,
			SessionID:           sessionID,
		})
	}
	return out, nil
}

// CallTool invokes a remote MCP tool, requesting task augmentation when callerCanPark and supported.
func (c *Client) CallTool(ctx context.Context, ag *model.AgentConfig, tool DiscoveredTool, runID, callID string, args map[string]any, callerCanPark bool) (*CallOutcome, error) {
	if !callerCanPark && tool.ToolTaskSupport == "required" {
		return nil, fmt.Errorf("mcp_task_unsupported: MCP tool %q requires async task execution", tool.QualifiedName)
	}
	params := map[string]any{
		"name":      tool.RemoteName,
		"arguments": args,
	}
	useTask := tool.ServerSupportsTasks && tool.ToolTaskSupport != "forbidden" && callerCanPark
	if useTask {
		params["task"] = map[string]any{"ttl": DefaultTaskTTLMs}
	}

	res, sid, err := c.rpc(ctx, ag, tool.Server, tool.SessionID, runID, callID, "tools/call", params)
	if err != nil {
		return nil, err
	}
	if sid != "" {
		tool.SessionID = sid
	}

	if taskObj, ok := res["task"].(map[string]any); ok {
		tr := c.parseTaskObj(taskObj, tool.SessionID)
		return &CallOutcome{Task: tr}, nil
	}

	txt, imgs, isErr := ExtractCallToolOutputWithImages(res)
	return &CallOutcome{ImmediateText: txt, IsError: isErr, Images: imgs}, nil
}

// GetTask polls `tasks/get` for current MCP task progress/completion/inputRequests.
func (c *Client) GetTask(ctx context.Context, ag *model.AgentConfig, spec model.McpServerSpec, sessionID, taskID string) (*TaskResult, error) {
	res, sid, err := c.rpc(ctx, ag, spec, sessionID, "", "", "tasks/get", map[string]any{"taskId": taskID})
	if err != nil {
		return nil, err
	}
	if taskObj, ok := res["task"].(map[string]any); ok {
		return c.parseTaskObj(taskObj, sid), nil
	}
	return c.parseTaskObj(res, sid), nil
}

// UpdateTask answers an `input_required` elicitation/approval on a remote MCP task via `tasks/update`.
func (c *Client) UpdateTask(ctx context.Context, ag *model.AgentConfig, spec model.McpServerSpec, sessionID, taskID, inputKey, action string, content any) (*TaskResult, error) {
	respObj := map[string]any{"action": action}
	if content != nil {
		respObj["content"] = content
	}
	res, sid, err := c.rpc(ctx, ag, spec, sessionID, "", "", "tasks/update", map[string]any{
		"taskId": taskID,
		"inputResponses": map[string]any{
			inputKey: map[string]any{
				"response": respObj,
			},
		},
	})
	if err != nil {
		return nil, err
	}
	if taskObj, ok := res["task"].(map[string]any); ok {
		return c.parseTaskObj(taskObj, sid), nil
	}
	return c.parseTaskObj(res, sid), nil
}

// CancelTask attempts cooperative remote task cancellation (`tasks/cancel`).
func (c *Client) CancelTask(ctx context.Context, ag *model.AgentConfig, spec model.McpServerSpec, sessionID, taskID string) error {
	_, _, err := c.rpc(ctx, ag, spec, sessionID, "", "", "tasks/cancel", map[string]any{"taskId": taskID})
	return err
}

func (c *Client) parseTaskObj(obj map[string]any, sid string) *TaskResult {
	tr := &TaskResult{
		SessionID: sid,
	}
	tr.TaskID, _ = obj["taskId"].(string)
	tr.Status, _ = obj["status"].(string)
	if tr.Status == "" {
		tr.Status = "working"
	}
	tr.StatusMessage, _ = obj["statusMessage"].(string)
	if pi, ok := obj["pollIntervalMs"].(float64); ok {
		tr.PollIntervalMs = c.clampPollMs(int64(pi))
	} else if pi, ok := obj["pollInterval"].(float64); ok {
		tr.PollIntervalMs = c.clampPollMs(int64(pi))
	} else {
		tr.PollIntervalMs = c.clampPollMs(0)
	}
	if ttl, ok := obj["ttl"].(float64); ok {
		tr.TTLMs = normalizeTTLMs(int64(ttl))
	} else if ttl, ok := obj["ttlMs"].(float64); ok {
		tr.TTLMs = normalizeTTLMs(int64(ttl))
	} else {
		tr.TTLMs = DefaultTaskTTLMs
	}

	if resObj, ok := obj["result"].(map[string]any); ok {
		tr.ResultText, tr.Images, tr.IsError = ExtractCallToolOutputWithImages(resObj)
	}
	if errObj, ok := obj["error"].(map[string]any); ok {
		msg, _ := errObj["message"].(string)
		if msg == "" {
			b, _ := json.Marshal(errObj)
			msg = string(b)
		}
		tr.IsError = true
		tr.ErrorMessage = msg
	}
	if irs, ok := obj["inputRequests"].(map[string]any); ok && len(irs) > 0 {
		for k, rawReq := range irs {
			rm, ok := rawReq.(map[string]any)
			if !ok {
				continue
			}
			method, _ := rm["method"].(string)
			req := &InputRequest{Method: method}
			if params, ok := rm["params"].(map[string]any); ok {
				req.Mode, _ = params["mode"].(string)
				req.Message, _ = params["message"].(string)
				req.RequestedSchema, _ = params["requestedSchema"].(map[string]any)
				req.URL, _ = params["url"].(string)
				req.ElicitationID, _ = params["elicitationId"].(string)
			}
			tr.InputKey = k
			tr.InputRequest = req
			break
		}
	}
	return tr
}

// ExtractCallToolOutput formats MCP `tools/call` `result` into text matching camelRun.
func ExtractCallToolOutput(res map[string]any) (string, bool) {
	txt, _, isErr := ExtractCallToolOutputWithImages(res)
	return txt, isErr
}

// ExtractCallToolOutputWithImages extracts bounded text output and structured image attachments from an MCP `tools/call` result.
func ExtractCallToolOutputWithImages(res map[string]any) (string, []model.RunAttachment, bool) {
	isErr, _ := res["isError"].(bool)
	truncNote := fmt.Sprintf("\n[truncated: output exceeded %d byte limit]", MaxTaskResultByte)
	if content, ok := res["content"].([]any); ok && len(content) > 0 {
		var parts []string
		var images []model.RunAttachment
		for _, item := range content {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			typ, _ := m["type"].(string)
			if typ == "image" {
				if dataStr, ok := m["data"].(string); ok && strings.TrimSpace(dataStr) != "" {
					mt, _ := m["mimeType"].(string)
					if strings.TrimSpace(mt) == "" {
						mt = "image/png"
					}
					fn, _ := m["filename"].(string)
					images = append(images, model.RunAttachment{
						Type:      "image",
						MediaType: mt,
						Data:      strings.TrimSpace(dataStr),
						Filename:  fn,
					})
					parts = append(parts, fmt.Sprintf("[image attachment (%s)]", mt))
					continue
				}
			}
			if txt, ok := m["text"].(string); ok {
				parts = append(parts, txt)
			} else {
				b, _ := json.Marshal(m)
				parts = append(parts, string(b))
			}
		}
		joined := strings.Join(parts, "\n")
		if len(joined) > MaxTaskResultByte {
			joined = joined[:MaxTaskResultByte] + truncNote
		}
		return joined, images, isErr
	}
	b, _ := json.Marshal(res)
	s := string(b)
	if len(s) > MaxTaskResultByte {
		s = s[:MaxTaskResultByte] + truncNote
	}
	return s, nil, isErr
}

func toSet(items []string) map[string]bool {
	if len(items) == 0 {
		return nil
	}
	m := make(map[string]bool, len(items))
	for _, s := range items {
		m[s] = true
	}
	return m
}
