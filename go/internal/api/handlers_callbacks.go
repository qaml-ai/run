package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/auth"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
)

const (
	maxToolCallbackBodyBytes = 1_100_000
	maxParkedResultBytes     = 1_000_000
)

var uuidV4Re = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

func (s *Server) handleJWKS(w http.ResponseWriter, _ *http.Request) {
	if s.Signer == nil {
		apierr.WriteJSON(w, apierr.New("tool_identity_unavailable", "Runtime tool identity is not configured"))
		return
	}
	w.Header().Set("Cache-Control", "public, max-age=300")
	writeJSON(w, http.StatusOK, s.Signer.JWKS())
}

func (s *Server) handleToolCallback(w http.ResponseWriter, r *http.Request) {
	if s.Signer == nil {
		apierr.WriteJSON(w, apierr.New("tool_identity_unavailable", "Runtime tool identity is not configured"))
		return
	}
	hdr := strings.TrimSpace(r.Header.Get("Authorization"))
	if !strings.HasPrefix(strings.ToLower(hdr), "bearer ") {
		apierr.WriteJSON(w, apierr.New("unauthorized", "A callback needs the bearer token sent with the call"))
		return
	}
	tok := strings.TrimSpace(hdr[7:])
	claims, err := s.Signer.VerifyToolCallbackToken(tok)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	pathCallID := r.PathValue("callId")
	if claims.CallID != pathCallID {
		apierr.WriteJSON(w, apierr.New("forbidden", "The token is for another call"))
		return
	}

	raw, err := io.ReadAll(io.LimitReader(r.Body, maxToolCallbackBodyBytes+1))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			apierr.WriteJSON(w, apierr.New("payload_too_large", "Request body exceeds callback size limit"))
			return
		}
		apierr.WriteJSON(w, apierr.New("invalid_request", err.Error()))
		return
	}
	if len(raw) > maxToolCallbackBodyBytes {
		apierr.WriteJSON(w, apierr.New("payload_too_large", "Request body exceeds callback size limit"))
		return
	}

	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil || obj == nil {
		apierr.WriteJSON(w, apierr.New("invalid_request", "The callback body must be JSON"))
		return
	}
	_, hasResult := obj["result"]
	rawErr, hasError := obj["error"]
	if !hasResult && !hasError {
		apierr.WriteJSON(w, apierr.New("invalid_request", `The callback body must be {"result": ...} or {"error": "..."}`))
		return
	}

	now := time.Now().UnixMilli()
	var sig model.ParkedSignalPayload
	sig.At = now
	if hasError && string(rawErr) != "null" && string(rawErr) != "false" {
		var errStr string
		if json.Unmarshal(rawErr, &errStr) != nil {
			errStr = string(rawErr)
		}
		if len(errStr) > 16000 {
			errStr = errStr[:16000]
		}
		sig.OK = false
		sig.Error = errStr
	} else {
		resBytes := obj["result"]
		if len(resBytes) == 0 {
			resBytes = json.RawMessage("null")
		}
		if len(resBytes) > maxParkedResultBytes {
			sig.OK = false
			sig.Error = "Tool result is too large"
		} else {
			sig.OK = true
			sig.Result = resBytes
		}
	}

	runFilter := claims.RunID
	// For workflows, RunID in token was workflowID while ParkedWait stores WorkflowID; check empty RunID if needed.
	outcome, wait, dErr := s.Store.DeliverParkedSignal(r.Context(), claims.AgentID, claims.CallID, claims.TenantID, "", sig, now)
	if dErr != nil {
		writeStoreErr(w, dErr, "", "")
		return
	}
	if wait != nil && wait.RunID != "" && runFilter != "" && wait.RunID != runFilter && wait.WorkflowID != runFilter {
		apierr.WriteJSON(w, apierr.New("forbidden", "The callback does not match the parked call"))
		return
	}

	switch outcome {
	case "delivered":
		if s.Runner != nil {
			s.Runner.Wake()
		}
		writeJSON(w, http.StatusOK, map[string]any{"status": "accepted"})
	case "duplicate":
		writeJSON(w, http.StatusOK, map[string]any{"status": "duplicate"})
	case "rejected":
		apierr.WriteJSON(w, apierr.New("forbidden", "The callback does not match the parked call"))
	default:
		apierr.WriteJSON(w, apierr.New("tool_call_closed", "The call is no longer waiting for a result (it finished, timed out or was cancelled)"))
	}
}

func (s *Server) handleTextRun(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:run"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if s.Cfg.BuilderCutoverTenantID != "" && authCtx.TenantID != s.Cfg.BuilderCutoverTenantID {
		apierr.WriteJSON(w, apierr.New("not_found", "Text runs are unavailable for this tenant"))
		return
	}

	key := strings.ToLower(strings.TrimSpace(r.Header.Get("Idempotency-Key")))
	if key == "" || !uuidV4Re.MatchString(key) {
		apierr.WriteJSON(w, apierr.New("invalid_request", "Text runs require a UUID v4 Idempotency-Key"))
		return
	}

	var body struct {
		Input        string          `json:"input"`
		Instructions string          `json:"instructions"`
		OutputSchema json.RawMessage `json:"outputSchema"`
		TimeoutMs    int             `json:"timeoutMs"`
		Model        string          `json:"model"`
	}
	if err := s.readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if strings.TrimSpace(body.Input) == "" || body.TimeoutMs < 1 || body.TimeoutMs > 60000 {
		apierr.WriteJSON(w, apierr.New("invalid_request", "Text runs need input text and timeoutMs in 1..60000"))
		return
	}

	now := time.Now().UnixMilli()
	if err := s.Store.ClaimTextRunKey(r.Context(), authCtx.TenantID, key, now); err != nil {
		writeStoreErr(w, err, "", "")
		return
	}

	leaseID := crypto.RandomID("srun", 8)
	if err := s.Store.AcquireSlot(r.Context(), authCtx.TenantID, leaseID, leaseID, time.Duration(body.TimeoutMs)*time.Millisecond, now); err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	defer func() {
		_ = s.Store.ReleaseSlot(context.Background(), leaseID)
	}()

	callCtx, cancel := context.WithTimeout(r.Context(), time.Duration(body.TimeoutMs)*time.Millisecond)
	defer cancel()

	concreteModel := llm.ConcreteModelID(body.Model, s.Cfg.DefaultModel)
	resp, lErr := s.LLM.Stream(callCtx, llm.Request{
		TenantID:     authCtx.TenantID,
		Model:        concreteModel,
		SystemPrompt: body.Instructions,
		Messages: []llm.Message{{
			Role: "user",
			Text: body.Input,
		}},
		OutputSchema: body.OutputSchema,
	}, nil)
	if lErr != nil {
		if errors.Is(callCtx.Err(), context.DeadlineExceeded) {
			apierr.WriteJSON(w, apierr.New("deadline_exceeded", "The model exceeded its deadline"))
			return
		}
		writeStoreErr(w, lErr, "", "")
		return
	}

	var output any
	if len(body.OutputSchema) > 0 && json.Valid([]byte(resp.Text)) {
		_ = json.Unmarshal([]byte(resp.Text), &output)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"text":   resp.Text,
		"output": output,
		"model":  concreteModel,
		"usage":  resp.Usage,
	})
}
