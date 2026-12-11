package api

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/auth"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

func (s *Server) handleStartRun(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "run")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if ag.Deleting {
		apierr.WriteJSON(w, apierr.New("agent_deleting", "Agent is being deleted"))
		return
	}

	var body struct {
		Prompt           string          `json:"prompt"`
		Input            string          `json:"input"`
		WhileRunning     string          `json:"whileRunning"`
		IdempotencyKey   string          `json:"idempotencyKey"`
		Wait             bool            `json:"wait"`
		TimeoutMs        int64           `json:"timeoutMs"`
		MaxSteps         int             `json:"maxSteps"`
		SpendLimitUSD    *float64        `json:"spendLimitUsd"`
		OutputSchema     json.RawMessage `json:"outputSchema"`
		KeyScope         *string         `json:"keyScope"`
		Actor            string          `json:"actor"`
		SupersedesInputs *bool           `json:"supersedesInputs"`
	}
	if err := readOptionalJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	prompt := body.Prompt
	if prompt == "" {
		prompt = body.Input
	}
	idemp := strings.TrimSpace(body.IdempotencyKey)
	if idemp == "" {
		idemp = strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	}
	var idempPtr *string
	if idemp != "" {
		idempPtr = &idemp
	}
	if idemp != "" {
		if existing, gErr := s.Store.GetRunByIdempotencyKey(r.Context(), ag.ID, idemp); gErr == nil {
			if body.Wait && !existing.Status.IsTerminal() && existing.Status != model.RunStatusInputRequired {
				timeout := 30 * time.Second
				if body.TimeoutMs > 0 {
					timeout = time.Duration(body.TimeoutMs) * time.Millisecond
				}
				existing, _ = s.Runner.WaitForRun(r.Context(), ag.ID, existing.ID, timeout)
			}
			writeJSON(w, http.StatusOK, existing)
			return
		}
	}

	now := time.Now().UnixMilli()
	if err := s.Store.CheckRateLimit(r.Context(), ag.TenantID, "runs", 1, now); err != nil {
		writeStoreErr(w, err, "", "")
		return
	}

	whileRunning := body.WhileRunning
	if whileRunning == "" {
		whileRunning = "queue"
	}

	activeRunID, _, err := s.Store.ListRuns(r.Context(), ag.ID, 1)
	if err == nil && activeRunID != nil {
		switch whileRunning {
		case "reject":
			apierr.WriteJSON(w, apierr.New("agent_busy", "Agent already has an active run"))
			return
		case "steer":
			followerID := crypto.RandomID("run", 8)
			actor := strings.TrimSpace(body.Actor)
			if actor == "" {
				actor = "api"
			}
			batchedInto := *activeRunID
			follower, qErr := s.Store.QueueSteer(r.Context(), model.AgentSteer{
				AgentID:    ag.ID,
				RunID:      *activeRunID,
				SteerRunID: followerID,
				Prompt:     prompt,
				Actor:      actor,
				CreatedAt:  now,
			}, model.RunRecord{
				ID:             followerID,
				AgentID:        ag.ID,
				TenantID:       ag.TenantID,
				Actor:          actor,
				IdempotencyKey: idempPtr,
				Prompt:         prompt,
				BatchedInto:    &batchedInto,
				Usage:          model.EmptyUsage(),
				StartedAt:      now,
			})
			if qErr != nil {
				writeStoreErr(w, qErr, "", "")
				return
			}
			s.Runner.Wake()
			if body.Wait {
				timeout := 30 * time.Second
				if body.TimeoutMs > 0 {
					timeout = time.Duration(body.TimeoutMs) * time.Millisecond
				}
				_, _ = s.Runner.WaitForRun(r.Context(), ag.ID, *activeRunID, timeout)
				if latest, gErr := s.Store.GetRun(r.Context(), ag.ID, follower.ID); gErr == nil {
					follower = latest
				}
				writeJSON(w, http.StatusOK, follower)
				return
			}
			writeJSON(w, http.StatusAccepted, follower)
			return
		}
	}

	activeBusy, limit, _, cErr := s.Store.CountBusyAgents(r.Context(), ag.TenantID, now)
	if cErr == nil && limit > 0 && activeBusy >= limit {
		apierr.WriteJSON(w, apierr.New("concurrency_limit_exceeded", "Tenant active agent concurrency limit exceeded"))
		return
	}

	supersedes := true
	if body.SupersedesInputs != nil {
		supersedes = *body.SupersedesInputs
	}
	actor := strings.TrimSpace(body.Actor)
	if actor == "" {
		actor = "api"
	}
	runID := crypto.RandomID("run", 8)
	billModel := llm.ConcreteModelID(ag.Model, s.Cfg.DefaultModel)
	rec, err := s.Store.CreateRun(r.Context(), model.RunRecord{
		ID:               runID,
		AgentID:          ag.ID,
		TenantID:         ag.TenantID,
		Actor:            actor,
		IdempotencyKey:   idempPtr,
		Status:           model.RunStatusQueued,
		WhileRunning:     whileRunning,
		Prompt:           prompt,
		OutputSchema:     body.OutputSchema,
		MaxSteps:         body.MaxSteps,
		SpendLimitUSD:    body.SpendLimitUSD,
		KeyScope:         body.KeyScope,
		BillingModel:     &billModel,
		SupersedesInputs: supersedes,
		AdmissionState:   "admitted",
		Usage:            model.EmptyUsage(),
		StartedAt:        now,
	})
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	if ev, evErr := s.Store.AppendEvent(r.Context(), ag.ID, &rec.ID, "run_queued", map[string]any{"runId": rec.ID}, now); evErr == nil {
		s.Broker.Publish(ag.ID, ev)
	}
	s.Runner.Wake()

	if body.Wait {
		timeout := 30 * time.Second
		if body.TimeoutMs > 0 {
			timeout = time.Duration(body.TimeoutMs) * time.Millisecond
		}
		finalRec, wErr := s.Runner.WaitForRun(r.Context(), ag.ID, rec.ID, timeout)
		if wErr != nil {
			writeStoreErr(w, wErr, "", "")
			return
		}
		writeJSON(w, http.StatusOK, finalRec)
		return
	}
	writeJSON(w, http.StatusAccepted, rec)
}

func (s *Server) handleListRuns(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "read")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	limit := 64
	if l := r.URL.Query().Get("limit"); l != "" {
		if n, err := strconv.Atoi(l); err == nil {
			limit = n
		}
	}
	activeID, runs, err := s.Store.ListRuns(r.Context(), ag.ID, limit)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"activeRunId": activeID,
		"runs":        runs,
	})
}

func (s *Server) handleGetRun(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "read")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	key := r.PathValue("runId")
	var rec *model.RunRecord
	if r.URL.Query().Get("by") == "idempotency-key" {
		rec, err = s.Store.GetRunByIdempotencyKey(r.Context(), ag.ID, key)
	} else {
		rec, err = s.Store.GetRun(r.Context(), ag.ID, key)
	}
	if err != nil {
		writeStoreErr(w, err, "run_not_found", "Run not found")
		return
	}
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleCancelRun(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "cancel")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	runID := r.PathValue("runId")
	now := time.Now().UnixMilli()
	rec, err := s.Store.CancelRun(r.Context(), ag.ID, runID, now)
	if err != nil {
		writeStoreErr(w, err, "run_not_found", "Run not found")
		return
	}
	s.Broker.Publish(ag.ID, model.AgentEventRecord{
		Seq:       now, // Live wake notification; durable sequence already appended in CancelRun.
		RunID:     &runID,
		Type:      "run_cancelled",
		Data:      map[string]any{"runId": runID},
		CreatedAt: now,
	})
	s.Runner.Wake()
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleAbortRuns(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "cancel")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body struct {
		KeepQueued      bool `json:"keepQueued"`
		SupersedeInputs bool `json:"supersedeInputs"`
	}
	if err := readOptionalJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	now := time.Now().UnixMilli()
	cancelled, err := s.Store.AbortRuns(r.Context(), ag.ID, body.KeepQueued, body.SupersedeInputs, now)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	if cancelled == nil {
		cancelled = []string{}
	}
	for _, rid := range cancelled {
		ridCopy := rid
		s.Broker.Publish(ag.ID, model.AgentEventRecord{
			Seq:       now,
			RunID:     &ridCopy,
			Type:      "run_cancelled",
			Data:      map[string]any{"runId": ridCopy},
			CreatedAt: now,
		})
	}
	s.Runner.Wake()
	writeJSON(w, http.StatusOK, map[string]any{"cancelled": cancelled})
}

func (s *Server) handleEvents(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "read")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	q := r.URL.Query()
	var after int64
	if a := q.Get("after"); a != "" && a != "latest" {
		after, _ = strconv.ParseInt(a, 10, 64)
	}
	if lastID := strings.TrimSpace(r.Header.Get("Last-Event-ID")); lastID != "" {
		if n, err := strconv.ParseInt(lastID, 10, 64); err == nil && n > after {
			after = n
		}
	}
	runID := strings.TrimSpace(q.Get("runId"))
	isSSE := q.Get("format") == "sse" || strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/event-stream")
	if isSSE {
		follow := q.Get("follow") == "true" || runID != ""
		if q.Get("after") == "latest" {
			_, head, _ := s.Store.GetEvents(r.Context(), ag.ID, 0, true, runID, 0)
			after = head
		}
		_ = events.WriteSSE(w, r, s.Store, s.Broker, ag.ID, events.SSEOptions{
			After:  after,
			RunID:  runID,
			Follow: follow,
		})
		return
	}

	limit := 200
	if l := q.Get("limit"); l != "" {
		if n, err := strconv.Atoi(l); err == nil {
			limit = n
		}
	}
	evs, nextAfter, err := s.Store.GetEvents(r.Context(), ag.ID, after, q.Get("after") == "latest", runID, limit)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"events":    evs,
		"nextAfter": nextAfter,
	})
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, true)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if authCtx.Kind == auth.KindTenant || authCtx.Kind == auth.KindOAuth {
		if err := auth.AssertTenantScope(authCtx, false, "agent:read"); err != nil {
			apierr.WriteJSON(w, err)
			return
		}
	}
	idOrKey := strings.TrimSpace(r.PathValue("idOrKey"))
	ag, err := s.Store.GetAgent(r.Context(), authCtx.TenantID, idOrKey)
	if err != nil {
		writeStoreErr(w, err, "agent_not_found", "Agent not found")
		return
	}
	if err := auth.AssertAgentAccess(authCtx, ag.ID, "read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer conn.CloseNow()

	ch, unsub := s.Broker.Subscribe(ag.ID)
	defer unsub()

	ctx := conn.CloseRead(r.Context())
	for {
		select {
		case <-ctx.Done():
			_ = conn.Close(websocket.StatusNormalClosure, "closed")
			return
		case ev := <-ch:
			frame := events.FormatWSFrame(ev)
			if err := conn.Write(ctx, websocket.MessageText, frame); err != nil {
				return
			}
		}
	}
}

func (s *Server) handleListInputs(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "read")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	runs, err := s.Store.ListPendingInputRuns(r.Context(), ag.ID)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	inputs := []model.PendingInputView{}
	for _, run := range runs {
		for _, inp := range run.Inputs {
			if inp.Status == "pending" {
				inputs = append(inputs, inp)
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"inputs": inputs})
}

func (s *Server) handleRespondInput(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "input")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	inputID := strings.TrimSpace(r.PathValue("inputId"))
	var body struct {
		Approved *bool  `json:"approved"`
		Answer   any    `json:"answer"`
		Message  string `json:"message"`
		Actor    string `json:"actor"`
		Wait     bool   `json:"wait"`
		TimeoutMs int64 `json:"timeoutMs"`
	}
	if err := readOptionalJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	actor := strings.TrimSpace(body.Actor)
	if actor == "" {
		actor = "api"
	}
	now := time.Now().UnixMilli()
	run, err := s.Store.RespondToInput(r.Context(), ag.ID, inputID, store.RespondInputParams{
		Approved: body.Approved,
		Answer:   body.Answer,
		Message:  body.Message,
		Actor:    actor,
		Now:      now,
	})
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	s.Broker.Publish(ag.ID, model.AgentEventRecord{
		Seq:       now,
		RunID:     &run.ID,
		Type:      "input_resolved",
		Data:      map[string]any{"id": inputID, "runId": run.ID},
		CreatedAt: now,
	})
	s.Runner.Wake()

	if body.Wait {
		timeout := 30 * time.Second
		if body.TimeoutMs > 0 {
			timeout = time.Duration(body.TimeoutMs) * time.Millisecond
		}
		finalRec, wErr := s.Runner.WaitForRun(r.Context(), ag.ID, run.ID, timeout)
		if wErr != nil {
			writeStoreErr(w, wErr, "", "")
			return
		}
		writeJSON(w, http.StatusOK, finalRec)
		return
	}
	writeJSON(w, http.StatusOK, run)
}

func (s *Server) handleStatelessRun(w http.ResponseWriter, r *http.Request) {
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
		Model         string                 `json:"model"`
		Instructions  string                 `json:"instructions"`
		Prompt        string                 `json:"prompt"`
		Input         string                 `json:"input"`
		Tools         []model.CustomToolSpec `json:"tools"`
		MaxSteps      int                    `json:"maxSteps"`
		SpendLimitUSD float64                `json:"spendLimitUsd"`
		OutputSchema  json.RawMessage        `json:"outputSchema"`
		KeyScope      *string                `json:"keyScope"`
		Wait          *bool                  `json:"wait"`
		TimeoutMs     int64                  `json:"timeoutMs"`
	}
	if err := readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	prompt := body.Prompt
	if prompt == "" {
		prompt = body.Input
	}
	if strings.TrimSpace(body.Model) != "" {
		if err := llm.AssertModelNotRetired(body.Model, s.Cfg.DefaultModel); err != nil {
			apierr.WriteJSON(w, err)
			return
		}
	}
	rawModel := llm.ConcreteModelID(body.Model, s.Cfg.DefaultModel)
	now := time.Now().UnixMilli()
	agID := crypto.RandomID("ag", 8)
	rawTok, tokHash := crypto.MintAgentToken(authCtx.TenantID, agID)
	sealedTok, _ := crypto.SealSecretBound(rawTok, s.Vault, authCtx.TenantID)

	tools := body.Tools
	if tools == nil {
		tools = []model.CustomToolSpec{}
	}
	ag, _, err := s.Store.UpsertAgent(r.Context(), store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID:            agID,
			TenantID:      authCtx.TenantID,
			Key:           "stateless-" + agID,
			Engine:        "go-loop",
			Model:         rawModel,
			KeyScope:      body.KeyScope,
			Instructions:  body.Instructions,
			Tools:         tools,
			MCPServers:    []model.McpServerSpec{},
			Builtins:      []string{},
			Skills:        []string{},
			Queue:         model.QueueModeConfig{Mode: "each", WindowMs: 0},
			Branch:        "main",
			SpendLimitUSD: body.SpendLimitUSD,
			TokenHash:     tokHash,
			SealedToken:   sealedTok,
			CreatedAt:     now,
			UpdatedAt:     now,
		},
		CreateOnly: true,
	})
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}

	runID := crypto.RandomID("run", 8)
	rec, err := s.Store.CreateRun(r.Context(), model.RunRecord{
		ID:             runID,
		AgentID:        ag.ID,
		TenantID:       ag.TenantID,
		Actor:          "api",
		Status:         model.RunStatusQueued,
		WhileRunning:   "queue",
		Prompt:         prompt,
		OutputSchema:   body.OutputSchema,
		MaxSteps:       body.MaxSteps,
		KeyScope:       body.KeyScope,
		BillingModel:   &rawModel,
		AdmissionState: "admitted",
		Usage:          model.EmptyUsage(),
		StartedAt:      now,
	})
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	s.Runner.Wake()

	shouldWait := true
	if body.Wait != nil {
		shouldWait = *body.Wait
	}
	if shouldWait {
		timeout := 60 * time.Second
		if body.TimeoutMs > 0 {
			timeout = time.Duration(body.TimeoutMs) * time.Millisecond
		}
		finalRec, wErr := s.Runner.WaitForRun(r.Context(), ag.ID, rec.ID, timeout)
		if wErr != nil {
			writeStoreErr(w, wErr, "", "")
			return
		}
		writeJSON(w, http.StatusOK, finalRec)
		return
	}
	writeJSON(w, http.StatusAccepted, rec)
}
