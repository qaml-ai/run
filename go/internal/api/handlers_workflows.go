package api

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/auth"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/workflow"
)

func workflowHTTPStatus(st model.WorkflowStatus) int {
	switch st {
	case model.WorkflowStatusRunning, model.WorkflowStatusParked, model.WorkflowStatusIdle:
		return http.StatusAccepted
	case model.WorkflowStatusFailed:
		return http.StatusUnprocessableEntity
	default:
		return http.StatusOK
	}
}

func workflowBudgetRequired(authCtx auth.Context) bool {
	if authCtx.Kind == auth.KindAgent {
		return true
	}
	// Scoped API keys (anything narrower than "*") must specify budgetUsd.
	if len(authCtx.Scopes) > 0 && authCtx.Scopes[0] != "*" {
		return true
	}
	return false
}

func (s *Server) handleStartAgentWorkflow(w http.ResponseWriter, r *http.Request) {
	authCtx, ag, err := s.resolveAgent(r, "run")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body workflow.StartOptions
	if err := s.readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if body.Actor != "" && authCtx.Kind != auth.KindTenant {
		apierr.WriteJSON(w, apierr.New("forbidden", "A tenant credential is required to set the workflow actor"))
		return
	}
	rec, err := s.Workflows.StartWorkflow(r.Context(), ag, body)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, workflowHTTPStatus(rec.Status), rec)
}

func (s *Server) handleListAgentWorkflows(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "read")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	limit := 50
	if l := r.URL.Query().Get("limit"); l != "" {
		if n, err := strconv.Atoi(l); err == nil && n > 0 {
			limit = n
		}
	}
	status := strings.TrimSpace(r.URL.Query().Get("status"))
	list, err := s.Store.ListWorkflows(r.Context(), ag.ID, status, limit)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"workflows": list})
}

func (s *Server) handleGetAgentWorkflow(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "read")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	wfID := strings.TrimSpace(r.PathValue("workflowId"))
	rec, err := s.Store.GetWorkflow(r.Context(), ag.ID, wfID)
	if err != nil {
		writeStoreErr(w, err, "workflow_not_found", "Workflow not found")
		return
	}
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleCancelAgentWorkflow(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "run")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	wfID := strings.TrimSpace(r.PathValue("workflowId"))
	rec, err := s.Workflows.CancelWorkflow(r.Context(), ag.ID, wfID)
	if err != nil {
		writeStoreErr(w, err, "workflow_not_found", "Workflow not found")
		return
	}
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleResumeAgentWorkflow(w http.ResponseWriter, r *http.Request) {
	authCtx, ag, err := s.resolveAgent(r, "run")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body struct {
		BudgetUSD *float64 `json:"budgetUsd"`
		HasBudget bool     `json:"-"`
	}
	if err := s.readOptionalJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if workflowBudgetRequired(authCtx) && body.BudgetUSD != nil && *body.BudgetUSD <= 0 {
		apierr.WriteJSON(w, apierr.New("budget_required", "`budgetUsd` must be positive for scoped credentials"))
		return
	}
	wfID := strings.TrimSpace(r.PathValue("workflowId"))
	rec, err := s.Workflows.ResumeWorkflow(r.Context(), ag.ID, wfID, workflow.ResumeOptions{
		BudgetUSD: body.BudgetUSD,
		Manual:    true,
	})
	if err != nil {
		writeStoreErr(w, err, "workflow_not_found", "Workflow not found")
		return
	}
	writeJSON(w, workflowHTTPStatus(rec.Status), rec)
}

func workflowHostKeyForRepo(repo string) string {
	repo = strings.TrimSpace(repo)
	if repo == "" {
		return "workflow-host"
	}
	repo = strings.TrimPrefix(repo, "https://github.com/")
	repo = strings.TrimSuffix(repo, ".git")
	repo = strings.ReplaceAll(repo, "/", "--")
	return "coder-" + repo
}

func (s *Server) handleValidateWorkflow(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:run"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body workflow.ValidateOptions
	if err := s.readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	res := s.Workflows.Validate(r.Context(), body)
	if workflowBudgetRequired(authCtx) && (body.BudgetUSD == nil || *body.BudgetUSD <= 0) {
		res.Valid = false
		res.Errors = append(res.Errors, workflow.Issue{
			Code:    "budget_required",
			Message: "`budgetUsd` (> 0) is required for scoped API keys and agent tokens",
			FixHint: "set budgetUsd to the maximum USD this workflow may spend",
		})
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleStartWorkflow(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:run"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body struct {
		workflow.StartOptions
		Repo  string `json:"repo"`
		Model string `json:"model"`
	}
	if err := s.readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if workflowBudgetRequired(authCtx) && (body.BudgetUSD == nil || *body.BudgetUSD <= 0) {
		apierr.WriteJSON(w, apierr.New("budget_required", "`budgetUsd` (> 0) is required for scoped API keys"))
		return
	}

	hostKey := workflowHostKeyForRepo(body.Repo)
	ag, err := s.Store.GetAgent(r.Context(), authCtx.TenantID, hostKey)
	if err != nil {
		if err := auth.AssertTenantScope(authCtx, false, "agent:admin"); err != nil {
			apierr.WriteJSON(w, err)
			return
		}
		now := time.Now().UnixMilli()
		agID := crypto.RandomID("ag", 8)
		rawTok, tokHash := crypto.MintAgentToken(authCtx.TenantID, agID)
		sealedTok, _ := crypto.SealSecretBound(rawTok, s.Vault, authCtx.TenantID)
		m := llm.ConcreteModelID(body.Model, s.Cfg.DefaultModel)
		builtins := []string{}
		if body.Repo != "" {
			builtins = []string{"files", "bash", "codemode"}
		}
		ag, _, err = s.Store.UpsertAgent(r.Context(), store.UpsertAgentParams{
			Config: model.AgentConfig{
				ID:          agID,
				TenantID:    authCtx.TenantID,
				Key:         hostKey,
				Engine:      "go-loop",
				Model:       m,
				Builtins:    builtins,
				Tools:       []model.CustomToolSpec{},
				MCPServers:  []model.McpServerSpec{},
				Skills:      []string{},
				Queue:       model.QueueModeConfig{Mode: "each", WindowMs: 0},
				Branch:      "main",
				TokenHash:   tokHash,
				SealedToken: sealedTok,
				CreatedAt:   now,
				UpdatedAt:   now,
			},
			CreateOnly: false,
		})
		if err != nil {
			writeStoreErr(w, err, "", "")
			return
		}
	}

	rec, err := s.Workflows.StartWorkflow(r.Context(), ag, body.StartOptions)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	handle := fmt.Sprintf("workflow:%s:%s", ag.Key, rec.WorkflowID)
	writeJSON(w, workflowHTTPStatus(rec.Status), map[string]any{
		"handle":   handle,
		"taskId":   handle,
		"agentKey": ag.Key,
		"workflow": rec,
		"status":   rec.Status,
	})
}

func parseWorkflowHandle(raw string) (agentKey, wfID string, err error) {
	parts := strings.Split(strings.TrimSpace(raw), ":")
	if len(parts) != 3 || parts[0] != "workflow" || parts[1] == "" || parts[2] == "" {
		return "", "", apierr.New("invalid_task_id", "Expected a workflow handle: workflow:<agentKey>:<workflowId>")
	}
	return parts[1], parts[2], nil
}

func (s *Server) handleGetWorkflowByHandle(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	agentKey, wfID, err := parseWorkflowHandle(r.PathValue("handle"))
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	ag, err := s.Store.GetAgent(r.Context(), authCtx.TenantID, agentKey)
	if err != nil {
		writeStoreErr(w, err, "agent_not_found", "Agent not found")
		return
	}
	rec, err := s.Store.GetWorkflow(r.Context(), ag.ID, wfID)
	if err != nil {
		writeStoreErr(w, err, "workflow_not_found", "Workflow not found")
		return
	}
	handle := fmt.Sprintf("workflow:%s:%s", ag.Key, rec.WorkflowID)
	writeJSON(w, http.StatusOK, map[string]any{
		"handle":   handle,
		"taskId":   handle,
		"agentKey": ag.Key,
		"workflow": rec,
		"status":   rec.Status,
	})
}

func (s *Server) handleCancelWorkflowByHandle(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:run"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	agentKey, wfID, err := parseWorkflowHandle(r.PathValue("handle"))
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	ag, err := s.Store.GetAgent(r.Context(), authCtx.TenantID, agentKey)
	if err != nil {
		writeStoreErr(w, err, "agent_not_found", "Agent not found")
		return
	}
	rec, err := s.Workflows.CancelWorkflow(r.Context(), ag.ID, wfID)
	if err != nil {
		writeStoreErr(w, err, "workflow_not_found", "Workflow not found")
		return
	}
	writeJSON(w, http.StatusOK, rec)
}
