package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/sandbox"
	"github.com/qaml-ai/run/go/internal/store"
)

const (
	skillReadMaxLines   = 400
	skillReadMaxBytes   = 24 * 1024
	skillSearchMaxBytes = 12 * 1024
)

// RegisterDefaultBuiltins registers all standard camelRun built-in tool suites on reg.
func RegisterDefaultBuiltins(reg *Registry) {
	reg.RegisterSuite("files",
		&sbTool{reg: reg, name: "read_file", desc: "Read a UTF-8 file from the agent workspace.", policy: "safe",
			params: objSchema(map[string]any{"path": strProp("Relative path"), "offset": intProp("1-based start line"), "limit": intProp("Max lines")}, "path"),
			fn:     execReadFile,
		},
		&sbTool{reg: reg, name: "write_file", desc: "Write or overwrite a file in the agent workspace.", policy: "unsafe",
			params: objSchema(map[string]any{"path": strProp("Relative path"), "content": strProp("File contents")}, "path", "content"),
			fn:     execWriteFile,
		},
		&sbTool{reg: reg, name: "edit_file", desc: "Replace an exact string match in a workspace file.", policy: "unsafe",
			params: objSchema(map[string]any{"path": strProp("Relative path"), "old_string": strProp("Exact text to replace"), "new_string": strProp("Replacement text")}, "path", "old_string", "new_string"),
			fn:     execEditFile,
		},
		&sbTool{reg: reg, name: "list_files", desc: "List files and directories inside the agent workspace.", policy: "safe",
			params: objSchema(map[string]any{"path": strProp("Relative directory path (default '.')")}),
			fn:     execListFiles,
		},
		&sbTool{reg: reg, name: "grep", desc: "Search workspace files for a pattern string.", policy: "safe",
			params: objSchema(map[string]any{"pattern": strProp("Substring to match"), "path": strProp("Directory or file relative path")}, "pattern"),
			fn:     execGrepFiles,
		},
	)

	reg.RegisterSuite("bash",
		&sbTool{reg: reg, name: "bash", desc: "Execute a shell command in the agent sandbox workspace.", policy: "unsafe",
			params: objSchema(map[string]any{"command": strProp("Shell command"), "workdir": strProp("Relative working directory"), "timeoutSeconds": intProp("Command timeout in seconds (max 1170)")}, "command"),
			fn:     execBash,
		},
	)

	reg.RegisterSuite("web",
		&sbTool{reg: reg, name: "web_fetch", desc: "Fetch HTTP/HTTPS content with SSRF validation.", policy: "safe",
			params: objSchema(map[string]any{"url": strProp("HTTP/HTTPS URL to fetch")}, "url"),
			fn:     execWebFetch,
		},
		&sbTool{reg: reg, name: "web_search", desc: "Search the web (when configured) or return search query diagnostics.", policy: "safe",
			params: objSchema(map[string]any{"query": strProp("Search query")}, "query"),
			fn:     execWebSearch,
		},
	)

	reg.RegisterSuite("human",
		&sbTool{reg: reg, name: "ask_human", desc: "Pause execution and ask a human user a question or for input.", policy: "unsafe",
			params: objSchema(map[string]any{"question": strProp("Question to ask"), "timeoutSeconds": intProp("Optional expiry timeout seconds")}, "question"),
			fn:     execAskHuman,
		},
	)

	reg.RegisterSuite("delegate",
		&sbTool{reg: reg, name: "delegate", desc: "Delegate a task to a child agent and wait for its completion.", policy: "unsafe",
			params: objSchema(map[string]any{
				"agentKey":      strProp("Target agent key (or ephemeral subagent key if omitted)"),
				"prompt":        strProp("Task prompt for the child agent"),
				"model":         strProp("Optional model override for new child agent"),
				"instructions":  strProp("Optional instructions for new child agent"),
				"spendLimitUsd": map[string]any{"type": "number", "description": "Optional spend cap for the child run"},
			}, "prompt"),
			fn: execDelegate,
		},
	)

	reg.RegisterSuite("skills",
		&sbTool{reg: reg, name: "read_skill", desc: "Read SKILL.md or a reference file from a configured tenant skill.", policy: "safe",
			params: objSchema(map[string]any{"skill": strProp("Skill slug"), "file": strProp("Reference path (default SKILL.md)"), "startLine": intProp("1-based start line"), "limit": intProp("Max lines (up to 400)")}, "skill"),
			fn:     execReadSkill,
		},
		&sbTool{reg: reg, name: "search_skills", desc: "Search configured tenant skills for a query string.", policy: "safe",
			params: objSchema(map[string]any{"query": strProp("Search text"), "maxResults": intProp("Max results")}, "query"),
			fn:     execSearchSkills,
		},
	)

	reg.RegisterSuite("history",
		&sbTool{reg: reg, name: "search_history", desc: "Search previous conversation history messages for this agent.", policy: "safe",
			params: objSchema(map[string]any{"query": strProp("Substring to search"), "limit": intProp("Max matching entries")}, "query"),
			fn:     execSearchHistory,
		},
	)

	reg.RegisterSuite("tool_search",
		&sbTool{reg: reg, name: "tool_search", desc: "Search deferred custom tools and MCP tools to inspect their parameter schemas.", policy: "safe",
			params: objSchema(map[string]any{"query": strProp("Search text for tool name or description")}, "query"),
			fn:     execToolSearch,
		},
	)

	reg.RegisterSuite("codemode",
		&sbTool{reg: reg, name: "codemode", desc: "Run a JavaScript orchestration script using the deterministic wf API.", policy: "unsafe",
			params: objSchema(map[string]any{"code": strProp("Async JS body with wf in scope")}, "code"),
			fn:     execCodemode,
		},
	)
}

type richToolFunc func(ctx context.Context, reg *Registry, ag *model.AgentConfig, meta ExecutionMeta, args map[string]any) (ExecResult, error)

type sbTool struct {
	reg    *Registry
	name   string
	desc   string
	params map[string]any
	policy string
	fn     richToolFunc
}

func (t *sbTool) Name() string               { return t.name }
func (t *sbTool) Description() string        { return t.desc }
func (t *sbTool) Parameters() map[string]any { return t.params }
func (t *sbTool) ReplayPolicy() string       { return t.policy }
func (t *sbTool) Execute(ctx context.Context, meta ExecutionMeta, args map[string]any) (string, error) {
	res, err := t.fn(ctx, t.reg, &model.AgentConfig{ID: meta.AgentID, TenantID: meta.TenantID}, meta, args)
	return res.Text, err
}
func (t *sbTool) ExecuteRich(ctx context.Context, ag *model.AgentConfig, meta ExecutionMeta, args map[string]any) (ExecResult, error) {
	return t.fn(ctx, t.reg, ag, meta, args)
}

func strProp(desc string) map[string]any {
	return map[string]any{"type": "string", "description": desc}
}

func intProp(desc string) map[string]any {
	return map[string]any{"type": "integer", "description": desc}
}

func objSchema(props map[string]any, req ...string) map[string]any {
	s := map[string]any{
		"type":       "object",
		"properties": props,
	}
	if len(req) > 0 {
		s["required"] = req
	}
	return s
}

func argString(args map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := args[k].(string); ok {
			return v
		}
	}
	return ""
}

func argInt(args map[string]any, def int, keys ...string) int {
	for _, k := range keys {
		switch v := args[k].(type) {
		case int:
			return v
		case int64:
			return int(v)
		case float64:
			return int(v)
		}
	}
	return def
}

func execReadFile(ctx context.Context, reg *Registry, ag *model.AgentConfig, _ ExecutionMeta, args map[string]any) (ExecResult, error) {
	if reg.Sandbox == nil {
		return ExecResult{}, fmt.Errorf("sandbox driver is not configured")
	}
	path := argString(args, "path", "file")
	if path == "" {
		return ExecResult{}, fmt.Errorf("path is required")
	}
	raw, err := reg.Sandbox.ReadFile(ctx, ag, path)
	if err != nil {
		return ExecResult{}, err
	}
	offset := argInt(args, 1, "offset", "startLine")
	limit := argInt(args, 0, "limit")
	if offset > 1 || limit > 0 {
		lines := strings.Split(string(raw), "\n")
		start := max(0, offset-1)
		if start > len(lines) {
			start = len(lines)
		}
		end := len(lines)
		if limit > 0 && start+limit < end {
			end = start + limit
		}
		return ExecResult{Text: strings.Join(lines[start:end], "\n")}, nil
	}
	return ExecResult{Text: string(raw)}, nil
}

func execWriteFile(ctx context.Context, reg *Registry, ag *model.AgentConfig, _ ExecutionMeta, args map[string]any) (ExecResult, error) {
	if reg.Sandbox == nil {
		return ExecResult{}, fmt.Errorf("sandbox driver is not configured")
	}
	path := argString(args, "path", "file")
	content := argString(args, "content")
	if path == "" {
		return ExecResult{}, fmt.Errorf("path is required")
	}
	if err := reg.Sandbox.WriteFile(ctx, ag, path, []byte(content)); err != nil {
		return ExecResult{}, err
	}
	b, _ := json.Marshal(map[string]any{"ok": true, "path": path, "bytes": len(content)})
	return ExecResult{Text: string(b)}, nil
}

func execEditFile(ctx context.Context, reg *Registry, ag *model.AgentConfig, _ ExecutionMeta, args map[string]any) (ExecResult, error) {
	if reg.Sandbox == nil {
		return ExecResult{}, fmt.Errorf("sandbox driver is not configured")
	}
	path := argString(args, "path", "file")
	oldStr := argString(args, "old_string", "oldText")
	newStr := argString(args, "new_string", "newText")
	if path == "" || oldStr == "" {
		return ExecResult{}, fmt.Errorf("path and old_string are required")
	}
	raw, err := reg.Sandbox.ReadFile(ctx, ag, path)
	if err != nil {
		return ExecResult{}, err
	}
	text := string(raw)
	if !strings.Contains(text, oldStr) {
		return ExecResult{}, fmt.Errorf("old_string not found in %s", path)
	}
	replaced := strings.Replace(text, oldStr, newStr, 1)
	if err := reg.Sandbox.WriteFile(ctx, ag, path, []byte(replaced)); err != nil {
		return ExecResult{}, err
	}
	return ExecResult{Text: fmt.Sprintf("Edited %s", path)}, nil
}

func execListFiles(ctx context.Context, reg *Registry, ag *model.AgentConfig, _ ExecutionMeta, args map[string]any) (ExecResult, error) {
	if reg.Sandbox == nil {
		return ExecResult{}, fmt.Errorf("sandbox driver is not configured")
	}
	path := argString(args, "path")
	ents, err := reg.Sandbox.ListDir(ctx, ag, path)
	if err != nil {
		return ExecResult{}, err
	}
	b, _ := json.Marshal(map[string]any{"entries": ents})
	return ExecResult{Text: string(b)}, nil
}

func execGrepFiles(ctx context.Context, reg *Registry, ag *model.AgentConfig, _ ExecutionMeta, args map[string]any) (ExecResult, error) {
	if reg.Sandbox == nil {
		return ExecResult{}, fmt.Errorf("sandbox driver is not configured")
	}
	pattern := argString(args, "pattern", "query")
	if pattern == "" {
		return ExecResult{}, fmt.Errorf("pattern is required")
	}
	base := argString(args, "path")
	var matches []string
	var walk func(rel string)
	walk = func(rel string) {
		if len(matches) >= 100 {
			return
		}
		ents, err := reg.Sandbox.ListDir(ctx, ag, rel)
		if err != nil {
			raw, rErr := reg.Sandbox.ReadFile(ctx, ag, rel)
			if rErr == nil {
				for idx, line := range strings.Split(string(raw), "\n") {
					if strings.Contains(line, pattern) {
						matches = append(matches, fmt.Sprintf("%s:%d:%s", rel, idx+1, line))
						if len(matches) >= 100 {
							return
						}
					}
				}
			}
			return
		}
		for _, ent := range ents {
			if ent.IsDir {
				walk(ent.Path)
			} else {
				raw, rErr := reg.Sandbox.ReadFile(ctx, ag, ent.Path)
				if rErr != nil {
					continue
				}
				for idx, line := range strings.Split(string(raw), "\n") {
					if strings.Contains(line, pattern) {
						matches = append(matches, fmt.Sprintf("%s:%d:%s", ent.Path, idx+1, line))
						if len(matches) >= 100 {
							return
						}
					}
				}
			}
		}
	}
	walk(base)
	b, _ := json.Marshal(map[string]any{"matches": matches})
	return ExecResult{Text: string(b)}, nil
}

func execBash(ctx context.Context, reg *Registry, ag *model.AgentConfig, meta ExecutionMeta, args map[string]any) (ExecResult, error) {
	if reg.Sandbox == nil {
		return ExecResult{}, fmt.Errorf("sandbox driver is not configured")
	}
	cmd := argString(args, "command", "cmd")
	if strings.TrimSpace(cmd) == "" {
		return ExecResult{}, fmt.Errorf("command is required")
	}
	res, err := reg.Sandbox.Exec(ctx, ag, sandbox.ExecRequest{
		AgentID:        ag.ID,
		Command:        cmd,
		Workdir:        argString(args, "workdir"),
		TimeoutSeconds: argInt(args, 60, "timeoutSeconds", "timeout"),
		ExecID:         meta.StepID,
	})
	if err != nil {
		return ExecResult{VmMs: res.DurationMs}, err
	}
	b, _ := json.Marshal(res)
	return ExecResult{Text: string(b), VmMs: res.DurationMs, IsError: res.ExitCode != 0}, nil
}

func execWebFetch(ctx context.Context, reg *Registry, _ *model.AgentConfig, _ ExecutionMeta, args map[string]any) (ExecResult, error) {
	rawURL := argString(args, "url")
	if rawURL == "" {
		return ExecResult{}, fmt.Errorf("url is required")
	}
	if err := reg.validateURL(rawURL); err != nil {
		return ExecResult{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return ExecResult{}, err
	}
	resp, err := reg.httpClient.Do(req)
	if err != nil {
		return ExecResult{}, err
	}
	defer resp.Body.Close()
	limit := min(256*1024, reg.maxToolOutputBytes())
	body, err := io.ReadAll(io.LimitReader(resp.Body, int64(limit)+1))
	if err != nil {
		return ExecResult{}, err
	}
	if len(body) > limit {
		body = append(body[:limit], []byte(fmt.Sprintf("\n[truncated: output exceeded %d byte limit]", limit))...)
	}
	b, _ := json.Marshal(map[string]any{
		"status":      resp.StatusCode,
		"contentType": resp.Header.Get("Content-Type"),
		"body":        string(body),
	})
	return ExecResult{Text: string(b)}, nil
}

func execWebSearch(_ context.Context, _ *Registry, _ *model.AgentConfig, _ ExecutionMeta, _ map[string]any) (ExecResult, error) {
	return ExecResult{}, apierr.New("web_search_unavailable", "web_search is unavailable: no external search provider configured in this runtime")
}

func execAskHuman(_ context.Context, _ *Registry, _ *model.AgentConfig, meta ExecutionMeta, args map[string]any) (ExecResult, error) {
	q := argString(args, "question", "prompt", "message")
	if strings.TrimSpace(q) == "" {
		return ExecResult{}, fmt.Errorf("question is required")
	}
	timeoutSec := argInt(args, 0, "timeoutSeconds")
	ttlMs := int64(defaultHumanInputTTLMs)
	if timeoutSec > 0 {
		ttlMs = int64(timeoutSec) * 1000
	}
	now := time.Now().UnixMilli()
	return ExecResult{
		Park: &ParkInstruction{
			WaitID:    meta.ToolCallID,
			Kind:      "human_input",
			ToolName:  "ask_human",
			InputKind: "question",
			InputPrompt: map[string]any{
				"question": q,
			},
			ExpiresAt: now + ttlMs,
		},
	}, nil
}

func execDelegate(ctx context.Context, reg *Registry, ag *model.AgentConfig, meta ExecutionMeta, args map[string]any) (ExecResult, error) {
	if reg.Store == nil {
		return ExecResult{}, fmt.Errorf("store unavailable for delegate")
	}
	prompt := argString(args, "prompt", "input")
	if strings.TrimSpace(prompt) == "" {
		return ExecResult{}, fmt.Errorf("prompt is required")
	}
	targetKey := argString(args, "agentKey", "agent")
	if targetKey == "" {
		targetKey = fmt.Sprintf("%s--sub-%s", ag.Key, meta.ToolCallID)
	}

	now := time.Now().UnixMilli()
	childAg, err := reg.Store.GetAgent(ctx, ag.TenantID, targetKey)
	if err != nil {
		// Auto-provision child agent reusing parent defaults if not yet created.
		childID := crypto.RandomID("ag", 8)
		rawTok, tokHash := crypto.MintAgentToken(ag.TenantID, childID)
		_ = rawTok
		childModel := argString(args, "model")
		if childModel == "" {
			childModel = ag.Model
		}
		childInst := argString(args, "instructions")
		if childInst == "" {
			childInst = ag.Instructions
		}
		childAg, _, err = reg.Store.UpsertAgent(ctx, store.UpsertAgentParams{
			Config: model.AgentConfig{
				ID:             childID,
				TenantID:       ag.TenantID,
				Key:            targetKey,
				Engine:         ag.Engine,
				Model:          childModel,
				KeyScope:       ag.KeyScope,
				Instructions:   childInst,
				Tools:          []model.CustomToolSpec{},
				MCPServers:     []model.McpServerSpec{},
				Builtins:       ag.Builtins,
				BuiltinTools:   ag.BuiltinTools,
				Skills:         ag.Skills,
				Queue:          model.QueueModeConfig{Mode: "each", WindowMs: 0},
				Branch:         "main",
				SpendLimitUSD:  ag.SpendLimitUSD,
				IdleTTLSeconds: ag.IdleTTLSeconds,
				TokenHash:      tokHash,
				CreatedAt:      now,
				UpdatedAt:      now,
			},
			CreateOnly: false,
		})
		if err != nil {
			return ExecResult{}, err
		}
	}

	// AGENTS.md rule: NEVER reserve parent budget up front or start a child/parallel run with $0 limit!
	// Only set explicit SpendLimitUSD if caller specified a positive cap.
	var childLimit *float64
	if rawLim, ok := args["spendLimitUsd"].(float64); ok && rawLim > 0 {
		v := rawLim
		childLimit = &v
	} else if ag.SpendLimitUSD > 0 {
		v := ag.SpendLimitUSD
		childLimit = &v
	}

	childRunID := crypto.RandomID("run", 8)
	billModel := childAg.Model
	if err := reg.Store.MarkParkedWait(ctx, model.ParkedWait{
		ID:         meta.ToolCallID,
		Kind:       "child_run",
		State:      "pending",
		TenantID:   ag.TenantID,
		AgentID:    ag.ID,
		RunID:      meta.RunID,
		StepID:     meta.StepID,
		ToolCallID: meta.ToolCallID,
		ToolName:   "delegate",
		ExpiresAt:  now + defaultDelegateWaitTimeoutMs,
		CreatedAt:  now,
		UpdatedAt:  now,
	}); err != nil {
		return ExecResult{}, err
	}

	if err := reg.Store.RegisterChildRunWaiter(ctx, childRunID, store.ChildWaiterRef{
		ParentAgentID:  ag.ID,
		ParentTenantID: ag.TenantID,
		ParentRunID:    meta.RunID,
		WaitID:         meta.ToolCallID,
	}); err != nil {
		return ExecResult{}, err
	}

	if _, err := reg.Store.CreateRun(ctx, model.RunRecord{
		ID:             childRunID,
		AgentID:        childAg.ID,
		TenantID:       childAg.TenantID,
		Actor:          "delegate:" + ag.Key,
		Status:         model.RunStatusQueued,
		WhileRunning:   "queue",
		Prompt:         prompt,
		MaxSteps:       24,
		SpendLimitUSD:  childLimit,
		KeyScope:       childAg.KeyScope,
		BillingModel:   &billModel,
		AdmissionState: "admitted",
		Usage:          model.EmptyUsage(),
		StartedAt:      now,
	}); err != nil {
		_ = reg.Store.ClearParkedWait(ctx, ag.ID, meta.ToolCallID, false)
		return ExecResult{}, err
	}
	if reg.WakeFn != nil {
		reg.WakeFn()
	}

	return ExecResult{
		Park: &ParkInstruction{
			WaitID:     meta.ToolCallID,
			Kind:       "child_run",
			ToolName:   "delegate",
			ChildRunID: childRunID,
			ExpiresAt:  now + defaultDelegateWaitTimeoutMs,
		},
	}, nil
}

func execReadSkill(ctx context.Context, reg *Registry, ag *model.AgentConfig, _ ExecutionMeta, args map[string]any) (ExecResult, error) {
	if reg.Store == nil {
		return ExecResult{}, fmt.Errorf("store unavailable for read_skill")
	}
	slug := argString(args, "skill", "slug")
	if slug == "" {
		return ExecResult{}, fmt.Errorf("skill is required")
	}
	if !skillAllowedForAgent(ag, slug) {
		return ExecResult{}, fmt.Errorf("skill %q is not enabled on this agent", slug)
	}
	sk, err := reg.Store.GetSkill(ctx, ag.TenantID, slug)
	if err != nil {
		return ExecResult{}, err
	}
	file := argString(args, "file")
	content := sk.Markdown
	fileName := "SKILL.md"
	if file != "" && !strings.EqualFold(file, "SKILL.md") {
		fc, ok := sk.Files[file]
		if !ok {
			return ExecResult{}, fmt.Errorf("file %q not found in skill %q", file, slug)
		}
		content = fc
		fileName = file
	}

	startLine := max(1, argInt(args, 1, "startLine"))
	limit := argInt(args, skillReadMaxLines, "limit")
	if limit <= 0 || limit > skillReadMaxLines {
		limit = skillReadMaxLines
	}

	lines := strings.Split(content, "\n")
	totalLines := len(lines)
	sIdx := min(totalLines, startLine-1)
	eIdx := min(totalLines, sIdx+limit)
	chunk := strings.Join(lines[sIdx:eIdx], "\n")
	truncated := eIdx < totalLines
	if len(chunk) > skillReadMaxBytes {
		chunk = chunk[:skillReadMaxBytes]
		truncated = true
	}

	avail := make([]string, 0, len(sk.Files)+1)
	avail = append(avail, "SKILL.md")
	for k := range sk.Files {
		avail = append(avail, k)
	}
	b, _ := json.Marshal(map[string]any{
		"skill":          sk.Slug,
		"name":           sk.Name,
		"file":           fileName,
		"startLine":      sIdx + 1,
		"endLine":        eIdx,
		"totalLines":     totalLines,
		"truncated":      truncated,
		"availableFiles": avail,
		"content":        chunk,
	})
	return ExecResult{Text: string(b)}, nil
}

func execSearchSkills(ctx context.Context, reg *Registry, ag *model.AgentConfig, _ ExecutionMeta, args map[string]any) (ExecResult, error) {
	if reg.Store == nil {
		return ExecResult{}, fmt.Errorf("store unavailable for search_skills")
	}
	query := strings.ToLower(strings.TrimSpace(argString(args, "query", "q")))
	maxRes := argInt(args, 12, "maxResults")
	if maxRes <= 0 || maxRes > 30 {
		maxRes = 12
	}
	summaries, err := reg.Store.ListSkills(ctx, ag.TenantID, "", "")
	if err != nil {
		return ExecResult{}, err
	}
	type matchItem struct {
		Skill   string `json:"skill"`
		File    string `json:"file"`
		Line    int    `json:"line"`
		Snippet string `json:"snippet"`
	}
	var results []matchItem
	usedBytes := 0
	truncated := false
	for _, sm := range summaries {
		if !skillAllowedForAgent(ag, sm.Slug) {
			continue
		}
		sk, gErr := reg.Store.GetSkill(ctx, ag.TenantID, sm.Slug)
		if gErr != nil {
			continue
		}
		scanText := func(file, txt string) {
			for idx, line := range strings.Split(txt, "\n") {
				if query == "" || strings.Contains(strings.ToLower(line), query) {
					if len(results) >= maxRes || usedBytes+len(line) > skillSearchMaxBytes {
						truncated = true
						return
					}
					results = append(results, matchItem{Skill: sk.Slug, File: file, Line: idx + 1, Snippet: line})
					usedBytes += len(line)
				}
			}
		}
		scanText("SKILL.md", sk.Markdown)
		for fn, body := range sk.Files {
			scanText(fn, body)
		}
	}
	b, _ := json.Marshal(map[string]any{
		"query":        query,
		"totalMatches": len(results),
		"truncated":    truncated,
		"results":      results,
	})
	return ExecResult{Text: string(b)}, nil
}

func skillAllowedForAgent(ag *model.AgentConfig, slug string) bool {
	if len(ag.Skills) == 0 {
		return false
	}
	for _, sel := range ag.Skills {
		if sel == "*" || sel == slug {
			return true
		}
		if matched, err := filepath.Match(sel, slug); err == nil && matched {
			return true
		}
		if strings.HasSuffix(sel, "/**") && strings.HasPrefix(slug, strings.TrimSuffix(sel, "**")) {
			return true
		}
	}
	return false
}

func execSearchHistory(ctx context.Context, reg *Registry, ag *model.AgentConfig, _ ExecutionMeta, args map[string]any) (ExecResult, error) {
	if reg.Store == nil {
		return ExecResult{}, fmt.Errorf("store unavailable for search_history")
	}
	q := strings.ToLower(strings.TrimSpace(argString(args, "query", "q")))
	limit := argInt(args, 20, "limit")
	entries, err := reg.Store.ListAgentEntries(ctx, ag.ID)
	if err != nil {
		return ExecResult{}, err
	}
	type histMatch struct {
		Seq  int64  `json:"seq"`
		Role string `json:"role"`
		Text string `json:"text"`
	}
	var out []histMatch
	for _, e := range entries {
		if q == "" || strings.Contains(strings.ToLower(e.Content.Text), q) {
			out = append(out, histMatch{Seq: e.Seq, Role: e.Role, Text: e.Content.Text})
			if len(out) >= limit {
				break
			}
		}
	}
	b, _ := json.Marshal(map[string]any{"matches": out})
	return ExecResult{Text: string(b)}, nil
}

func execToolSearch(ctx context.Context, reg *Registry, ag *model.AgentConfig, _ ExecutionMeta, args map[string]any) (ExecResult, error) {
	q := strings.ToLower(strings.TrimSpace(argString(args, "query", "q")))
	type foundTool struct {
		Name        string         `json:"name"`
		Description string         `json:"description"`
		Parameters  map[string]any `json:"parameters"`
	}
	var found []foundTool
	for _, ct := range ag.Tools {
		if !ct.Deferred {
			continue
		}
		if q == "" || strings.Contains(strings.ToLower(ct.Name), q) || strings.Contains(strings.ToLower(ct.Description), q) {
			found = append(found, foundTool{Name: ct.Name, Description: ct.Description, Parameters: ct.Parameters})
		}
	}
	for _, mt := range reg.discoverMCP(ctx, ag) {
		if q == "" || strings.Contains(strings.ToLower(mt.QualifiedName), q) || strings.Contains(strings.ToLower(mt.Description), q) {
			found = append(found, foundTool{Name: mt.QualifiedName, Description: mt.Description, Parameters: mt.InputSchema})
		}
	}
	b, _ := json.Marshal(map[string]any{"tools": found})
	return ExecResult{Text: string(b)}, nil
}

func execCodemode(ctx context.Context, reg *Registry, ag *model.AgentConfig, _ ExecutionMeta, args map[string]any) (ExecResult, error) {
	if reg.Workflows == nil {
		return ExecResult{}, fmt.Errorf("workflow engine is not configured")
	}
	code := argString(args, "code")
	if strings.TrimSpace(code) == "" {
		return ExecResult{}, fmt.Errorf("code is required")
	}
	res, err := reg.Workflows.RunSyncOrPark(ctx, ag, code, args)
	return ExecResult{Text: res}, err
}
