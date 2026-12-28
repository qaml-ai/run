// Package api implements the camelRun v2 HTTP REST, SSE, and WebSocket API surface.
package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/auth"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/fleet"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/mcpclient"
	"github.com/qaml-ai/run/go/internal/sandbox"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/workflow"
)

// Server serves the /v2 REST API, SSE streams, and WebSockets.
type Server struct {
	Cfg          config.Config
	Store        store.Store
	Blobs        store.ObjectStore
	Vault        crypto.VaultKeys
	LLM          llm.Client
	Tools        *engine.Registry
	Broker       *events.Broker
	Engine       *engine.Engine
	Runner       *engine.Runner
	Signer       *crypto.ToolSigner
	WSHub        *events.WSHub
	MCP          *mcpclient.Client
	Sandbox      sandbox.Driver
	Workflows    *workflow.Engine
	Fleet        *fleet.Manager
	StartedAt    time.Time
	wsMu         sync.Mutex
	wsWg         sync.WaitGroup
	shuttingDown atomic.Bool
}

// NewServer constructs an API Server and wires M2 subsystems (Signer, Sandbox, WSHub, MCP, Builtins, Workflows).
func NewServer(
	cfg config.Config,
	st store.Store,
	blobs store.ObjectStore,
	vault crypto.VaultKeys,
	llmClient llm.Client,
	tools *engine.Registry,
	broker *events.Broker,
	eng *engine.Engine,
	runner *engine.Runner,
) (*Server, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	if tools == nil {
		tools = engine.NewRegistry(cfg.AllowLoopbackURLs)
	}
	signer := tools.Signer
	if signer == nil {
		if cfg.ToolIdentityIssuer == "" {
			cfg.ToolIdentityIssuer = "http://127.0.0.1:8080/v2"
		}
		if s, err := crypto.NewToolSigner(cfg); err == nil {
			signer = s
		}
	}
	wsHub := tools.WSHub
	if wsHub == nil {
		wsHub = events.NewWSHub()
	}
	mcpCli := tools.MCP
	if mcpCli == nil {
		mcpCli = mcpclient.New(cfg.AllowLoopbackURLs, signer)
	}
	sb := tools.Sandbox
	if sb == nil {
		var err error
		sb, err = sandbox.NewDriver(cfg)
		if err != nil {
			return nil, err
		}
	}
	if eng != nil {
		if eng.Blobs == nil {
			eng.Blobs = blobs
		}
		if eng.OpenRouterPrices == nil {
			eng.OpenRouterPrices = llm.NewOpenRouterPriceTable(cfg.OpenRouterPricesURL, blobs, nil)
		}
	}

	tools.Store = st
	tools.Signer = signer
	tools.WSHub = wsHub
	tools.MCP = mcpCli
	tools.Sandbox = sb
	if tools.MaxToolOutputBytes <= 0 && cfg.ToolOutputMaxBytes > 0 {
		tools.MaxToolOutputBytes = cfg.ToolOutputMaxBytes
	}
	if runner != nil {
		tools.WakeFn = runner.Wake
	}
	engine.RegisterDefaultBuiltins(tools)

	wfEng := workflow.NewEngine(st, eng, runner, tools, sb, mcpCli, wsHub, signer, broker, cfg)
	tools.Workflows = wfEng
	if runner != nil {
		runner.OnWakeWorkflow = wfEng.WakeWorkflow
	}

	return &Server{
		Cfg:       cfg,
		Store:     st,
		Blobs:     blobs,
		Vault:     vault,
		LLM:       llmClient,
		Tools:     tools,
		Broker:    broker,
		Engine:    eng,
		Runner:    runner,
		Signer:    signer,
		WSHub:     wsHub,
		MCP:       mcpCli,
		Sandbox:   sb,
		Workflows: wfEng,
		StartedAt: time.Now().UTC(),
	}, nil
}

// Shutdown marks the server shutting down, closes live WebSockets, and waits for active WS handlers to exit cleanly.
func (s *Server) Shutdown() {
	if s == nil {
		return
	}
	s.wsMu.Lock()
	s.shuttingDown.Store(true)
	s.wsMu.Unlock()
	if s.WSHub != nil {
		s.WSHub.CloseAll()
	}
	s.wsWg.Wait()
	if s.Workflows != nil {
		s.Workflows.Close()
	}
}

func (s *Server) checkModelBillingAdmission(ctx context.Context, tenantID string, keyScope *string, rawModel string) error {
	concrete := llm.ConcreteModelID(rawModel, s.Cfg.DefaultModel)
	ref, err := llm.ParseModelRef(concrete, s.Cfg.DefaultModel)
	if err != nil || ref.IsMock {
		return nil
	}
	scope := "default"
	if keyScope != nil && strings.TrimSpace(*keyScope) != "" {
		scope = strings.TrimSpace(*keyScope)
	}
	if s.Store != nil && tenantID != "" {
		for _, cand := range ref.Candidates {
			if _, gErr := s.Store.GetProviderKey(ctx, tenantID, scope, cand); gErr == nil {
				return nil // BYOK call
			}
		}
		if pend, pErr := s.Store.HasUnresolvedPendingCost(ctx, tenantID, concrete); pErr == nil && pend != nil {
			return apierr.New("model_cost_unresolved", "Model '"+concrete+"' is temporarily suspended while a prior OpenRouter charge is unresolved")
		}
	}
	var prices *llm.OpenRouterPriceTable
	if s.Engine != nil {
		prices = s.Engine.OpenRouterPrices
	}
	if llm.ModelPriceStatus(concrete, s.Cfg.DefaultModel, prices) == "unknown" {
		return apierr.New("model_price_unknown", "Model '"+concrete+"' has no known price")
	}
	return nil
}

// Handler returns the configured HTTP handler with all v2 routes registered.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()

	// Health & metadata
	mux.HandleFunc("GET /healthz", s.handleHealth)
	mux.HandleFunc("GET /v2", s.handleHealth)
	mux.HandleFunc("GET /v2/health", s.handleHealth)
	mux.HandleFunc("GET /v2/version", s.handleVersion)
	mux.HandleFunc("GET /v2/.well-known/jwks.json", s.handleJWKS)
	mux.HandleFunc("POST /v2/tool-callbacks/{callId}", s.handleToolCallback)

	// Tenants, auth, settings, tokens, providers, models, billing
	mux.HandleFunc("POST /v2/tenants", s.handleCreateTenantPublic)
	mux.HandleFunc("POST /v2/admin/tenants", s.handleCreateTenantAdmin)
	mux.HandleFunc("GET /v2/me", s.handleMe)
	mux.HandleFunc("GET /v2/settings", s.handleGetSettings)
	mux.HandleFunc("PATCH /v2/settings", s.handlePatchSettings)
	mux.HandleFunc("POST /v2/tokens", s.handleCreateToken)
	mux.HandleFunc("GET /v2/tokens", s.handleListTokens)
	mux.HandleFunc("DELETE /v2/tokens/{id}", s.handleDeleteToken)

	mux.HandleFunc("GET /v2/providers", s.handleListProviders)
	mux.HandleFunc("PUT /v2/providers/{provider}", s.handleUpsertProvider)
	mux.HandleFunc("GET /v2/providers/{provider}", s.handleGetProvider)
	mux.HandleFunc("DELETE /v2/providers/{provider}", s.handleDeleteProvider)
	mux.HandleFunc("GET /v2/key-scopes/{scope}/providers", s.handleListProviders)
	mux.HandleFunc("PUT /v2/key-scopes/{scope}/providers/{provider}", s.handleUpsertProvider)
	mux.HandleFunc("GET /v2/key-scopes/{scope}/providers/{provider}", s.handleGetProvider)
	mux.HandleFunc("DELETE /v2/key-scopes/{scope}/providers/{provider}", s.handleDeleteProvider)
	mux.HandleFunc("DELETE /v2/key-scopes/{scope}", s.handleDeleteKeyScope)
	mux.HandleFunc("GET /v2/models", s.handleListModels)

	mux.HandleFunc("POST /v2/billing/credits", s.handleAdminAddCredits)
	mux.HandleFunc("GET /v2/billing", s.handleGetBilling)

	// Definitions, environments, Dockerfile helper
	mux.HandleFunc("PUT /v2/definitions/{slug}", s.handleUpsertDefinition)
	mux.HandleFunc("GET /v2/definitions", s.handleListDefinitions)
	mux.HandleFunc("GET /v2/definitions/{slug}", s.handleGetDefinition)
	mux.HandleFunc("DELETE /v2/definitions/{slug}", s.handleDeleteDefinition)
	mux.HandleFunc("POST /v2/sandbox/dockerfile", s.handleTranslateDockerfile)
	mux.HandleFunc("POST /v2/environments", s.handleCreateEnvironment)
	mux.HandleFunc("GET /v2/environments", s.handleListEnvironments)
	mux.HandleFunc("GET /v2/environments/{id}", s.handleGetEnvironment)
	mux.HandleFunc("DELETE /v2/environments/{id}", s.handleDeleteEnvironment)

	// Agents, history, lifecycle
	mux.HandleFunc("PUT /v2/agents/{key}", s.handleUpsertAgent)
	mux.HandleFunc("GET /v2/agents", s.handleListAgents)
	mux.HandleFunc("GET /v2/agents/{idOrKey}", s.handleGetAgent)
	mux.HandleFunc("PATCH /v2/agents/{idOrKey}/model", s.handlePatchAgentModel)
	mux.HandleFunc("PATCH /v2/agents/{idOrKey}/spend-limit", s.handlePatchAgentSpendLimit)
	mux.HandleFunc("DELETE /v2/agents/{idOrKey}", s.handleDeleteAgent)
	mux.HandleFunc("GET /v2/agents/{idOrKey}/deletion", s.handleGetAgentDeletion)

	mux.HandleFunc("GET /v2/agents/{idOrKey}/history", s.handleGetHistory)
	mux.HandleFunc("POST /v2/agents/{idOrKey}/import-history", s.handleImportHistory)
	mux.HandleFunc("POST /v2/agents/{idOrKey}/compact", s.handleCompactHistory)
	mux.HandleFunc("POST /v2/agents/{idOrKey}/reset-context", s.handleResetContext)
	mux.HandleFunc("POST /v2/agents/{idOrKey}/fork", s.handleForkAgent)

	// Runs, steers, inputs, SSE & WebSocket streaming
	mux.HandleFunc("POST /v2/agents/{idOrKey}/runs", s.handleStartRun)
	mux.HandleFunc("GET /v2/agents/{idOrKey}/runs", s.handleListRuns)
	mux.HandleFunc("GET /v2/agents/{idOrKey}/runs/{runId}", s.handleGetRun)
	mux.HandleFunc("POST /v2/agents/{idOrKey}/runs/{runId}/cancel", s.handleCancelRun)
	mux.HandleFunc("POST /v2/agents/{idOrKey}/abort", s.handleAbortRuns)
	mux.HandleFunc("GET /v2/agents/{idOrKey}/events", s.handleEvents)
	mux.HandleFunc("GET /v2/agents/{idOrKey}/ws", s.handleWS)
	mux.HandleFunc("GET /v2/agents/{idOrKey}/inputs", s.handleListInputs)
	mux.HandleFunc("POST /v2/agents/{idOrKey}/inputs/{inputId}", s.handleRespondInput)
	mux.HandleFunc("POST /v2/runs", s.handleStatelessRun)
	mux.HandleFunc("POST /v2/runs/text", s.handleTextRun)

	// Skills
	mux.HandleFunc("GET /v2/skills", s.handleListSkills)
	mux.HandleFunc("PUT /v2/skills/{slug...}", s.handleUpsertSkill)
	mux.HandleFunc("GET /v2/skills/{slug...}", s.handleGetSkill)
	mux.HandleFunc("DELETE /v2/skills/{slug...}", s.handleDeleteSkill)

	// Schedules
	mux.HandleFunc("POST /v2/agents/{idOrKey}/schedules", s.handleCreateSchedule)
	mux.HandleFunc("GET /v2/agents/{idOrKey}/schedules", s.handleListSchedules)
	mux.HandleFunc("DELETE /v2/agents/{idOrKey}/schedules/{scheduleId}", s.handleDeleteSchedule)

	// Workflows (agent-scoped & managed-host)
	mux.HandleFunc("POST /v2/agents/{idOrKey}/workflows", s.handleStartAgentWorkflow)
	mux.HandleFunc("GET /v2/agents/{idOrKey}/workflows", s.handleListAgentWorkflows)
	mux.HandleFunc("GET /v2/agents/{idOrKey}/workflows/{workflowId}", s.handleGetAgentWorkflow)
	mux.HandleFunc("POST /v2/agents/{idOrKey}/workflows/{workflowId}/cancel", s.handleCancelAgentWorkflow)
	mux.HandleFunc("POST /v2/agents/{idOrKey}/workflows/{workflowId}/resume", s.handleResumeAgentWorkflow)
	mux.HandleFunc("POST /v2/workflows", s.handleStartWorkflow)
	mux.HandleFunc("POST /v2/workflows/validate", s.handleValidateWorkflow)
	mux.HandleFunc("GET /v2/workflows/{handle}", s.handleGetWorkflowByHandle)
	mux.HandleFunc("POST /v2/workflows/{handle}/cancel", s.handleCancelWorkflowByHandle)

	return s.withCORS(s.withMaxBodyBytes(s.withPeerHopGuard(mux)))
}

const defaultMaxRequestBodyBytes int64 = 8 * 1024 * 1024

func (s *Server) maxRequestBodyBytes() int64 {
	if s != nil && s.Cfg.MaxRequestBodyBytes > 0 {
		return s.Cfg.MaxRequestBodyBytes
	}
	return defaultMaxRequestBodyBytes
}

func (s *Server) withMaxBodyBytes(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Body != nil && r.Body != http.NoBody {
			r.Body = http.MaxBytesReader(w, r.Body, s.maxRequestBodyBytes())
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Idempotency-Key, If-None-Match, Last-Event-ID, X-Admin-Key, X-Tenant-Id")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) authenticate(r *http.Request, allowAdmin, allowQueryToken bool) (auth.Context, error) {
	return auth.AuthenticateRequest(r.Context(), r, s.Store, auth.ParseOptions{
		AllowQueryToken: allowQueryToken,
		AllowAdmin:      allowAdmin,
		AdminSecret:     s.Cfg.AdminSecret,
		AdminTenantID:   strings.TrimSpace(r.Header.Get("X-Tenant-Id")),
	})
}

func (s *Server) requireAdmin(r *http.Request) error {
	if strings.TrimSpace(s.Cfg.AdminSecret) == "" {
		return apierr.New("unauthorized", "Admin endpoint disabled")
	}
	adminKey := strings.TrimSpace(r.Header.Get("X-Admin-Key"))
	if adminKey == "" {
		authz := strings.TrimSpace(r.Header.Get("Authorization"))
		if strings.HasPrefix(strings.ToLower(authz), "bearer ") {
			adminKey = strings.TrimSpace(authz[7:])
		}
	}
	if adminKey == "" || !crypto.ConstantTimeEqual(adminKey, s.Cfg.AdminSecret) {
		return apierr.New("unauthorized", "Invalid admin secret")
	}
	return nil
}

func (s *Server) readJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return apierr.New("invalid_json", "Request body is required")
	}
	defer r.Body.Close()
	limit := s.maxRequestBodyBytes()
	raw, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return apierr.New("payload_too_large", "Request body exceeds maximum size limit")
		}
		return apierr.New("invalid_json", err.Error())
	}
	if int64(len(raw)) > limit {
		return apierr.New("payload_too_large", "Request body exceeds maximum size limit")
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return apierr.New("invalid_json", "Empty JSON body")
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	if err := dec.Decode(dst); err != nil {
		if errors.Is(err, io.EOF) {
			return apierr.New("invalid_json", "Empty JSON body")
		}
		return apierr.New("invalid_json", err.Error())
	}
	return nil
}

func (s *Server) readOptionalJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return nil
	}
	defer r.Body.Close()
	limit := s.maxRequestBodyBytes()
	raw, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return apierr.New("payload_too_large", "Request body exceeds maximum size limit")
		}
		return apierr.New("invalid_json", err.Error())
	}
	if int64(len(raw)) > limit {
		return apierr.New("payload_too_large", "Request body exceeds maximum size limit")
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return apierr.New("invalid_json", err.Error())
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeStoreErr(w http.ResponseWriter, err error, notFoundCode, notFoundMsg string) {
	var ae *apierr.Error
	if errors.As(err, &ae) {
		apierr.WriteJSON(w, ae)
		return
	}
	if errors.Is(err, store.ErrNotFound) {
		if notFoundCode == "" {
			notFoundCode = "not_found"
		}
		apierr.WriteJSON(w, apierr.New(notFoundCode, notFoundMsg))
		return
	}
	if errors.Is(err, store.ErrConflict) {
		apierr.WriteJSON(w, apierr.New("conflict", err.Error()))
		return
	}
	if errors.Is(err, store.ErrLeaseHeld) || errors.Is(err, store.ErrLeaseLost) {
		apierr.WriteJSON(w, apierr.New("agent_busy", err.Error()))
		return
	}
	apierr.WriteJSON(w, apierr.New("internal_error", err.Error()))
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if err := s.Store.Ping(r.Context()); err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"ok":    false,
			"error": err.Error(),
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"service": "camelrun-go",
		"storage": s.Cfg.StoreBackend,
	})
}

func (s *Server) handleVersion(w http.ResponseWriter, _ *http.Request) {
	commit := s.Cfg.CommitSHA
	if commit == "" {
		commit = "dev"
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"service":     "camelrun-worker-v2",
		"version_id":  nil,
		"commit":      commit,
		"tag":         commit,
		"uploaded_at": s.StartedAt.Format(time.RFC3339),
	})
}
