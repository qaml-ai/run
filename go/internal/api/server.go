// Package api implements the camelRun v2 HTTP REST, SSE, and WebSocket API surface.
package api

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/auth"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/store"
)

// Server serves the /v2 REST API, SSE streams, and WebSockets.
type Server struct {
	Cfg       config.Config
	Store     store.Store
	Blobs     store.ObjectStore
	Vault     crypto.VaultKeys
	LLM       llm.Client
	Tools     *engine.Registry
	Broker    *events.Broker
	Engine    *engine.Engine
	Runner    *engine.Runner
	StartedAt time.Time
}

// NewServer constructs an API Server from its runtime dependencies.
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
) *Server {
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
		StartedAt: time.Now().UTC(),
	}
}

// Handler returns the configured HTTP handler with all v2 routes registered.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()

	// Health & metadata
	mux.HandleFunc("GET /healthz", s.handleHealth)
	mux.HandleFunc("GET /v2", s.handleHealth)
	mux.HandleFunc("GET /v2/health", s.handleHealth)
	mux.HandleFunc("GET /v2/version", s.handleVersion)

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

	return s.withCORS(mux)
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

func readJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return apierr.New("invalid_json", "Request body is required")
	}
	defer r.Body.Close()
	dec := json.NewDecoder(io.LimitReader(r.Body, 4*1024*1024))
	if err := dec.Decode(dst); err != nil {
		if errors.Is(err, io.EOF) {
			return apierr.New("invalid_json", "Empty JSON body")
		}
		return apierr.New("invalid_json", err.Error())
	}
	return nil
}

func readOptionalJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return nil
	}
	defer r.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(r.Body, 4*1024*1024))
	if err != nil {
		return err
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
