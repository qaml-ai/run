package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/auth"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

func redactAgentView(ag *model.AgentConfig) model.AgentConfig {
	cp := *ag
	cp.Tools, cp.MCPServers = model.RedactAgentHeaders(ag.Tools, ag.MCPServers)
	return cp
}

func (s *Server) handleUpsertDefinition(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:write"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	slug := strings.TrimSpace(r.PathValue("slug"))
	if slug == "" {
		apierr.WriteJSON(w, apierr.New("invalid_request", "Definition slug is required"))
		return
	}
	var body model.DefinitionConfig
	if err := s.readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if body.Model != "" {
		if err := llm.AssertModelNotRetired(body.Model, s.Cfg.DefaultModel); err != nil {
			apierr.WriteJSON(w, err)
			return
		}
	}
	now := time.Now().UnixMilli()
	body.Slug = slug
	body.TenantID = authCtx.TenantID
	body.CreatedAt = now
	body.UpdatedAt = now
	createOnly := strings.TrimSpace(r.Header.Get("If-None-Match")) == "*"

	def, created, err := s.Store.UpsertDefinition(r.Context(), body, createOnly)
	if err != nil {
		if errors.Is(err, store.ErrConflict) {
			apierr.WriteJSON(w, apierr.New("definition_exists", "Definition already exists"))
			return
		}
		writeStoreErr(w, err, "", "")
		return
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	writeJSON(w, status, def)
}

func (s *Server) handleGetDefinition(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	def, err := s.Store.GetDefinition(r.Context(), authCtx.TenantID, r.PathValue("slug"))
	if err != nil {
		writeStoreErr(w, err, "definition_not_found", "Definition not found")
		return
	}
	writeJSON(w, http.StatusOK, def)
}

func (s *Server) handleListDefinitions(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	defs, err := s.Store.ListDefinitions(r.Context(), authCtx.TenantID)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"definitions": defs})
}

func (s *Server) handleDeleteDefinition(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:write"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	deleted, err := s.Store.DeleteDefinition(r.Context(), authCtx.TenantID, r.PathValue("slug"))
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	if !deleted {
		apierr.WriteJSON(w, apierr.New("definition_not_found", "Definition not found"))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

func (s *Server) handleTranslateDockerfile(w http.ResponseWriter, r *http.Request) {
	if _, err := s.authenticate(r, false, false); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body map[string]any
	if err := s.readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	df, _ := body["dockerfile"].(string)
	if strings.TrimSpace(df) == "" {
		apierr.WriteJSON(w, apierr.New("invalid_request", "`dockerfile` must be the Dockerfile's text"))
		return
	}

	var sysPkgs, pipPkgs, npmPkgs []string
	var envMap = map[string]string{}
	var setupSteps []map[string]any
	var ignored []map[string]any
	var unmapped []map[string]any
	baseRef := ""
	workdir := "/"
	stages := 0

	lines := strings.Split(strings.ReplaceAll(df, "\r\n", "\n"), "\n")
	for idx, rawLine := range lines {
		lineNum := idx + 1
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		parts := strings.Fields(trimmed)
		op := strings.ToUpper(parts[0])
		rest := strings.TrimSpace(strings.TrimPrefix(trimmed, parts[0]))
		switch op {
		case "FROM":
			stages++
			if stages == 1 {
				baseRef = strings.Fields(rest)[0]
			} else {
				unmapped = append(unmapped, map[string]any{"line": lineNum, "instruction": trimmed, "reason": "multi-stage builds are not supported"})
			}
		case "WORKDIR":
			if rest != "" {
				workdir = rest
			}
		case "ENV", "ARG":
			kv := strings.SplitN(strings.ReplaceAll(rest, " ", "="), "=", 2)
			if len(kv) == 2 {
				envMap[strings.TrimSpace(kv[0])] = strings.Trim(strings.TrimSpace(kv[1]), `"'`)
			}
		case "RUN":
			if strings.Contains(rest, "apt-get install") {
				for _, tok := range strings.Fields(rest) {
					if !strings.HasPrefix(tok, "-") && tok != "apt-get" && tok != "install" && tok != "update" && tok != "&&" {
						sysPkgs = append(sysPkgs, tok)
					}
				}
			} else if strings.Contains(rest, "pip install") || strings.Contains(rest, "pip3 install") {
				for _, tok := range strings.Fields(rest) {
					if !strings.HasPrefix(tok, "-") && tok != "pip" && tok != "pip3" && tok != "install" {
						pipPkgs = append(pipPkgs, tok)
					}
				}
			} else if strings.Contains(rest, "npm install -g") {
				for _, tok := range strings.Fields(rest) {
					if !strings.HasPrefix(tok, "-") && tok != "npm" && tok != "install" {
						npmPkgs = append(npmPkgs, tok)
					}
				}
			} else {
				setupSteps = append(setupSteps, map[string]any{"line": lineNum, "command": rest, "cwd": workdir})
			}
		case "EXPOSE", "CMD", "ENTRYPOINT", "HEALTHCHECK", "VOLUME", "LABEL", "STOPSIGNAL", "SHELL":
			ignored = append(ignored, map[string]any{"line": lineNum, "instruction": op, "args": rest})
		default:
			unmapped = append(unmapped, map[string]any{"line": lineNum, "instruction": op, "reason": "instruction has no sandbox translation"})
		}
	}

	pkgs := map[string][]string{}
	if len(sysPkgs) > 0 {
		pkgs["system"] = sysPkgs
	}
	if len(pipPkgs) > 0 {
		pkgs["pip"] = pipPkgs
	}
	if len(npmPkgs) > 0 {
		pkgs["npm"] = npmPkgs
	}
	if ignored == nil {
		ignored = []map[string]any{}
	}
	if unmapped == nil {
		unmapped = []map[string]any{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"sandbox": map[string]any{
			"packages": pkgs,
			"env":      envMap,
			"setup":    setupSteps,
		},
		"unmapped":        unmapped,
		"ignored":         ignored,
		"base":            map[string]any{"ref": baseRef},
		"suggestedLayout": []string{},
	})
}

func (s *Server) handleCreateEnvironment(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:write"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body struct {
		Name       string         `json:"name"`
		Config     map[string]any `json:"config"`
		Networking map[string]any `json:"networking"`
	}
	if err := s.readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if strings.TrimSpace(body.Name) == "" {
		apierr.WriteJSON(w, apierr.New("invalid_environment", "`name` is required"))
		return
	}
	if body.Config == nil {
		body.Config = map[string]any{}
	}
	now := time.Now().UnixMilli()
	rec, err := s.Store.CreateEnvironment(r.Context(), model.EnvironmentRecord{
		ID:         crypto.RandomID("env", 8),
		TenantID:   authCtx.TenantID,
		Name:       strings.TrimSpace(body.Name),
		Config:     body.Config,
		Networking: body.Networking,
		State:      "ready",
		CreatedAt:  now,
		UpdatedAt:  now,
	})
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusCreated, rec)
}

func (s *Server) handleListEnvironments(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	envs, err := s.Store.ListEnvironments(r.Context(), authCtx.TenantID)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"environments": envs})
}

func (s *Server) handleGetEnvironment(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	envRec, err := s.Store.GetEnvironment(r.Context(), authCtx.TenantID, r.PathValue("id"))
	if err != nil {
		writeStoreErr(w, err, "environment_not_found", "Environment not found")
		return
	}
	writeJSON(w, http.StatusOK, envRec)
}

func (s *Server) handleDeleteEnvironment(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:write"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	deleted, err := s.Store.DeleteEnvironment(r.Context(), authCtx.TenantID, r.PathValue("id"))
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	if !deleted {
		apierr.WriteJSON(w, apierr.New("environment_not_found", "Environment not found"))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

func (s *Server) handleUpsertAgent(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:write"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	key := strings.TrimSpace(r.PathValue("key"))
	if key == "" {
		apierr.WriteJSON(w, apierr.New("invalid_request", "Agent key is required"))
		return
	}

	var body struct {
		Engine                 string                 `json:"engine"`
		Model                  string                 `json:"model"`
		ThinkingLevel          string                 `json:"thinkingLevel"`
		KeyScope               *string                `json:"keyScope"`
		Instructions           string                 `json:"instructions"`
		Language               *string                `json:"language"`
		Definition             *string                `json:"definition"`
		Tools                  []model.CustomToolSpec `json:"tools"`
		MCPServers             []model.McpServerSpec  `json:"mcpServers"`
		ToolIdentity           *model.ToolIdentity    `json:"toolIdentity"`
		Builtins               []string               `json:"builtins"`
		BuiltinTools           []string               `json:"builtinTools"`
		ApprovalRequired       []string               `json:"approvalRequired"`
		Skills                 []string               `json:"skills"`
		Queue                  *model.QueueModeConfig `json:"queue"`
		RepoID                 *string                `json:"repoId"`
		Branch                 string                 `json:"branch"`
		SpendLimitUSD          *float64               `json:"spendLimitUsd"`
		IdleTTLSeconds         *int                   `json:"idleTtlSeconds"`
		CompactThresholdTokens *int                   `json:"compactThresholdTokens"`
		Sandbox                *model.SandboxConfig   `json:"sandbox"`
	}
	if err := s.readOptionalJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}

	if body.SpendLimitUSD != nil && *body.SpendLimitUSD < 0 {
		apierr.WriteJSON(w, apierr.New("invalid_spend_limit", "`spendLimitUsd` cannot be negative"))
		return
	}

	// Load referenced definition if specified.
	var def *model.DefinitionConfig
	if body.Definition != nil && strings.TrimSpace(*body.Definition) != "" {
		d, err := s.Store.GetDefinition(r.Context(), authCtx.TenantID, strings.TrimSpace(*body.Definition))
		if err != nil {
			writeStoreErr(w, err, "definition_not_found", "Definition not found")
			return
		}
		def = d
	}

	ten, err := s.Store.GetTenant(r.Context(), authCtx.TenantID)
	if err != nil {
		writeStoreErr(w, err, "tenant_not_found", "Tenant not found")
		return
	}

	rawModel := strings.TrimSpace(body.Model)
	followsDefault := false
	if rawModel == "" && def != nil && def.Model != "" {
		rawModel = def.Model
	}
	if rawModel == "" || rawModel == "camelrun/default" {
		followsDefault = true
		if ten.DefaultModel != nil && *ten.DefaultModel != "" {
			rawModel = *ten.DefaultModel
		} else {
			rawModel = llm.DefaultModelID
		}
	}
	if err := llm.AssertModelNotRetired(rawModel, s.Cfg.DefaultModel); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if _, err := llm.ParseModelRef(rawModel, s.Cfg.DefaultModel); err != nil {
		apierr.WriteJSON(w, err)
		return
	}

	agID := crypto.RandomID("ag", 8)
	rawTok, tokHash := crypto.MintAgentToken(authCtx.TenantID, agID)
	sealedTok, err := crypto.SealSecretBound(rawTok, s.Vault, authCtx.TenantID)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}

	now := time.Now().UnixMilli()
	cfg := model.AgentConfig{
		ID:                     agID,
		TenantID:               authCtx.TenantID,
		Key:                    key,
		Engine:                 "go-loop",
		Model:                  rawModel,
		FollowsDefault:         followsDefault,
		ThinkingLevel:          body.ThinkingLevel,
		KeyScope:               body.KeyScope,
		Instructions:           body.Instructions,
		Language:               body.Language,
		Definition:             body.Definition,
		Tools:                  body.Tools,
		MCPServers:             body.MCPServers,
		ToolIdentity:           body.ToolIdentity,
		Builtins:               body.Builtins,
		BuiltinTools:           body.BuiltinTools,
		ApprovalRequired:       body.ApprovalRequired,
		Skills:                 body.Skills,
		RepoID:                 body.RepoID,
		Branch:                 body.Branch,
		CompactThresholdTokens: body.CompactThresholdTokens,
		Sandbox:                body.Sandbox,
		TokenHash:              tokHash,
		SealedToken:            sealedTok,
		CreatedAt:              now,
		UpdatedAt:              now,
	}
	if cfg.Branch == "" {
		cfg.Branch = "main"
	}
	if body.Queue != nil {
		cfg.Queue = *body.Queue
	} else if def != nil && def.Queue != nil {
		cfg.Queue = *def.Queue
	} else {
		cfg.Queue = model.QueueModeConfig{Mode: "each", WindowMs: 0}
	}
	if body.SpendLimitUSD != nil {
		cfg.SpendLimitUSD = *body.SpendLimitUSD
	} else if def != nil && def.SpendLimitUSD != nil {
		cfg.SpendLimitUSD = *def.SpendLimitUSD
	}
	if body.IdleTTLSeconds != nil {
		cfg.IdleTTLSeconds = *body.IdleTTLSeconds
	} else if def != nil && def.IdleTTLSeconds != nil {
		cfg.IdleTTLSeconds = *def.IdleTTLSeconds
	}
	if def != nil {
		if cfg.Instructions == "" {
			cfg.Instructions = def.Instructions
		}
		if len(cfg.Tools) == 0 {
			cfg.Tools = def.Tools
		}
		if len(cfg.MCPServers) == 0 {
			cfg.MCPServers = def.MCPServers
		}
		if len(cfg.Builtins) == 0 {
			cfg.Builtins = def.Builtins
		}
		if len(cfg.ApprovalRequired) == 0 {
			cfg.ApprovalRequired = def.ApprovalRequired
		}
		if len(cfg.Skills) == 0 {
			cfg.Skills = def.Skills
		}
	}
	if cfg.Tools == nil {
		cfg.Tools = []model.CustomToolSpec{}
	}
	if cfg.MCPServers == nil {
		cfg.MCPServers = []model.McpServerSpec{}
	}
	if cfg.Builtins == nil {
		cfg.Builtins = []string{}
	}
	if cfg.Skills == nil {
		cfg.Skills = []string{}
	}

	createOnly := strings.TrimSpace(r.Header.Get("If-None-Match")) == "*"
	saved, created, err := s.Store.UpsertAgent(r.Context(), store.UpsertAgentParams{
		Config:     cfg,
		CreateOnly: createOnly,
	})
	if err != nil {
		if errors.Is(err, store.ErrConflict) {
			apierr.WriteJSON(w, apierr.WithStatus(http.StatusPreconditionFailed, "agent_exists", "Agent already exists"))
			return
		}
		writeStoreErr(w, err, "", "")
		return
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	writeJSON(w, status, redactAgentView(saved))
}

func (s *Server) handleListAgents(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	q := r.URL.Query()
	var opts store.ListAgentsOptions
	opts.Prefix = q.Get("prefix")
	opts.DefinitionID = q.Get("definition")
	opts.Order = q.Get("order")
	opts.Cursor = q.Get("cursor")
	if lim := q.Get("limit"); lim != "" {
		if n, err := strconv.Atoi(lim); err == nil {
			opts.Limit = n
			opts.Paged = true
		}
	}
	if opts.Cursor != "" {
		opts.Paged = true
	}
	res, err := s.Store.ListAgents(r.Context(), authCtx.TenantID, opts)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"agents":     res.Agents,
		"nextCursor": res.NextCursor,
		"total":      res.Total,
		"counts": map[string]any{
			"total":      res.Total,
			"needsInput": res.CountsNeedsInput,
			"failed":     res.CountsFailed,
		},
	})
}

func (s *Server) resolveAgent(r *http.Request, op string) (auth.Context, *model.AgentConfig, error) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		return auth.Context{}, nil, err
	}
	scope := "agent:read"
	if op != "read" {
		scope = "agent:write"
		if op == "run" || op == "cancel" || op == "input" {
			scope = "agent:run"
		}
	}
	if authCtx.Kind == auth.KindTenant || authCtx.Kind == auth.KindOAuth {
		if err := auth.AssertTenantScope(authCtx, false, scope); err != nil {
			return auth.Context{}, nil, err
		}
	}
	idOrKey := strings.TrimSpace(r.PathValue("idOrKey"))
	ag, err := s.Store.GetAgent(r.Context(), authCtx.TenantID, idOrKey)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return auth.Context{}, nil, apierr.New("agent_not_found", "Agent not found")
		}
		return auth.Context{}, nil, err
	}
	if err := auth.AssertAgentAccess(authCtx, ag.ID, op); err != nil {
		return auth.Context{}, nil, err
	}
	return authCtx, ag, nil
}

func (s *Server) handleGetAgent(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "read")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	writeJSON(w, http.StatusOK, redactAgentView(ag))
}

func (s *Server) handlePatchAgentModel(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "write")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body struct {
		Model         string  `json:"model"`
		ExpectedModel string  `json:"expectedModel"`
		KeyScope      *string `json:"keyScope"`
	}
	if err := s.readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := llm.AssertModelNotRetired(body.Model, s.Cfg.DefaultModel); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if _, err := llm.ParseModelRef(body.Model, s.Cfg.DefaultModel); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	updated, ok, err := s.Store.UpdateAgentModelIfIdle(r.Context(), ag.ID, strings.TrimSpace(body.Model), body.ExpectedModel, body.KeyScope, body.KeyScope != nil, false)
	if err != nil {
		writeStoreErr(w, err, "agent_not_found", "Agent not found")
		return
	}
	if !ok {
		apierr.WriteJSON(w, apierr.New("model_changed", "Agent model CAS conflict"))
		return
	}
	writeJSON(w, http.StatusOK, redactAgentView(updated))
}

func (s *Server) handlePatchAgentSpendLimit(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "write")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body struct {
		SpendLimitUSD         float64  `json:"spendLimitUsd"`
		ExpectedSpendLimitUSD *float64 `json:"expectedSpendLimitUsd"`
	}
	if err := s.readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if body.SpendLimitUSD < 0 {
		apierr.WriteJSON(w, apierr.New("invalid_spend_limit", "`spendLimitUsd` cannot be negative"))
		return
	}
	expected := ag.SpendLimitUSD
	if body.ExpectedSpendLimitUSD != nil {
		expected = *body.ExpectedSpendLimitUSD
	}
	updated, ok, err := s.Store.UpdateAgentSpendLimitIfIdle(r.Context(), ag.ID, body.SpendLimitUSD, expected)
	if err != nil {
		writeStoreErr(w, err, "agent_not_found", "Agent not found")
		return
	}
	if !ok {
		apierr.WriteJSON(w, apierr.New("spend_limit_changed", "Spend limit CAS conflict"))
		return
	}
	writeJSON(w, http.StatusOK, redactAgentView(updated))
}

func (s *Server) handleDeleteAgent(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "write")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	keepRepo := r.URL.Query().Get("keepRepo") == "true"
	now := time.Now().UnixMilli()
	delRec, err := s.Store.BeginAgentDeletion(r.Context(), store.BeginAgentDeletionParams{
		TenantID:   ag.TenantID,
		AgentID:    ag.ID,
		AgentKey:   ag.Key,
		DeletionID: crypto.RandomID("del", 8),
		KeepRepo:   keepRepo,
		Now:        now,
	})
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	payload, _ := json.Marshal(map[string]any{"tenantId": ag.TenantID, "agentId": ag.ID})
	_ = s.Store.EnqueueJob(r.Context(), model.DurableJob{
		ID:          crypto.RandomID("job", 8),
		Kind:        "agent_deletion",
		JobKey:      "del:" + ag.ID,
		PayloadJSON: payload,
		State:       "pending",
		RunAt:       now,
		MaxAttempts: 5,
		CreatedAt:   now,
		UpdatedAt:   now,
	})
	if s.Runner != nil {
		s.Runner.Wake()
		s.Runner.ProcessJobsOnce(r.Context())
	}
	if latest, gErr := s.Store.GetAgentDeletion(r.Context(), ag.TenantID, ag.ID); gErr == nil {
		delRec = latest
	}
	writeJSON(w, http.StatusAccepted, delRec)
}

func (s *Server) handleGetAgentDeletion(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	idOrKey := strings.TrimSpace(r.PathValue("idOrKey"))
	rec, err := s.Store.GetAgentDeletion(r.Context(), authCtx.TenantID, idOrKey)
	if err != nil {
		writeStoreErr(w, err, "deletion_not_found", "Agent deletion record not found")
		return
	}
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleGetHistory(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "read")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	q := r.URL.Query()
	var query store.HistoryQuery
	if a := q.Get("after"); a != "" {
		query.After, _ = strconv.ParseInt(a, 10, 64)
	}
	if b := q.Get("before"); b != "" {
		v, err := strconv.ParseInt(b, 10, 64)
		if err == nil {
			query.Before = &v
		}
	}
	if l := q.Get("limit"); l != "" {
		query.Limit, _ = strconv.Atoi(l)
	}
	page, err := s.Store.GetHistory(r.Context(), ag.ID, query)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"messages":   page.Messages,
		"compaction": page.Compaction,
		"nextAfter":  page.NextAfter,
		"nextBefore": page.NextBefore,
	})
}

func (s *Server) handleImportHistory(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "write")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body struct {
		Messages   []model.StoredMessage  `json:"messages"`
		Append     bool                   `json:"append"`
		Compaction *store.CompactionInput `json:"compaction"`
	}
	if err := s.readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	for _, m := range body.Messages {
		if m.Content.TextRef != nil || len(m.Content.Attachments) > 0 {
			apierr.WriteJSON(w, apierr.New("invalid_request", "Imported messages cannot include client-supplied blob references"))
			return
		}
	}
	imp, already, cnt, err := s.Store.ImportHistory(r.Context(), ag.ID, body.Messages, body.Append, body.Compaction)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"imported":        imp,
		"alreadyImported": already,
		"messageCount":    cnt,
	})
}

func (s *Server) handleCompactHistory(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "write")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body struct {
		CustomPrompt string `json:"customPrompt"`
	}
	if err := s.readOptionalJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var res *engine.CompactResult
	if s.Engine != nil {
		res, err = s.Engine.CompactHistory(r.Context(), ag, "api-compact", body.CustomPrompt, time.Now().UnixMilli())
	} else {
		res, err = engine.CompactHistory(r.Context(), s.Store, s.LLM, ag, "api-compact", body.CustomPrompt, time.Now().UnixMilli())
	}
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleResetContext(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "write")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	seq, err := engine.ResetContext(r.Context(), s.Store, ag, "api-reset", time.Now().UnixMilli())
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"reset": true, "seq": seq})
}

func (s *Server) handleForkAgent(w http.ResponseWriter, r *http.Request) {
	_, src, err := s.resolveAgent(r, "read")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body struct {
		Key          string              `json:"key"`
		AtSeq        *int64              `json:"atSeq"`
		Instructions *string             `json:"instructions"`
		ToolIdentity *model.ToolIdentity `json:"toolIdentity"`
	}
	if err := s.readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	newKey := strings.TrimSpace(body.Key)
	if newKey == "" {
		newKey = crypto.RandomID("agf", 6)
	}
	newID := crypto.RandomID("ag", 8)
	rawTok, tokHash := crypto.MintAgentToken(src.TenantID, newID)
	sealedTok, err := crypto.SealSecretBound(rawTok, s.Vault, src.TenantID)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	forked, err := s.Store.ForkAgent(r.Context(), store.ForkAgentParams{
		SourceTenantID: src.TenantID,
		SourceAgentID:  src.ID,
		NewAgentID:     newID,
		NewKey:         newKey,
		TokenHash:      tokHash,
		SealedToken:    sealedTok,
		AtSeq:          body.AtSeq,
		Instructions:   body.Instructions,
		ToolIdentity:   body.ToolIdentity,
		Now:            time.Now().UnixMilli(),
	})
	if err != nil {
		if errors.Is(err, store.ErrConflict) {
			apierr.WriteJSON(w, apierr.New("agent_exists", "Target fork agent key already exists"))
			return
		}
		writeStoreErr(w, err, "agent_not_found", "Source agent not found")
		return
	}
	writeJSON(w, http.StatusCreated, redactAgentView(forked))
}
