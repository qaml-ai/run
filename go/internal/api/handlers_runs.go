package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/auth"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/fleet"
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
	if s.forwardRunWaitToOwnerIfRemote(w, r, ag.ID) {
		return
	}
	if ag.Deleting {
		apierr.WriteJSON(w, apierr.New("agent_deleting", "Agent is being deleted"))
		return
	}

	var body struct {
		Prompt           string                `json:"prompt"`
		Input            string                `json:"input"`
		Attachments      []model.RunAttachment `json:"attachments"`
		WhileRunning     string                `json:"whileRunning"`
		IdempotencyKey   string                `json:"idempotencyKey"`
		Wait             bool                  `json:"wait"`
		TimeoutMs        int64                 `json:"timeoutMs"`
		MaxSteps         int                   `json:"maxSteps"`
		SpendLimitUSD    *float64              `json:"spendLimitUsd"`
		OutputSchema     json.RawMessage       `json:"outputSchema"`
		KeyScope         *string               `json:"keyScope"`
		Actor            string                `json:"actor"`
		SupersedesInputs *bool                 `json:"supersedesInputs"`
	}
	if err := s.readOptionalJSON(r, &body); err != nil {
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
			spilledPrompt, textRef, attRefs, spErr := s.spillRunInput(r.Context(), ag.TenantID, ag.ID, prompt, body.Attachments)
			if spErr != nil {
				apierr.WriteJSON(w, spErr)
				return
			}
			followerID := crypto.RandomID("run", 8)
			actor := strings.TrimSpace(body.Actor)
			if actor == "" {
				actor = "api"
			}
			batchedInto := *activeRunID
			follower, qErr := s.Store.QueueSteer(r.Context(), model.AgentSteer{
				AgentID:     ag.ID,
				RunID:       *activeRunID,
				SteerRunID:  followerID,
				Prompt:      spilledPrompt,
				TextRef:     textRef,
				Attachments: attRefs,
				Actor:       actor,
				CreatedAt:   now,
			}, model.RunRecord{
				ID:             followerID,
				AgentID:        ag.ID,
				TenantID:       ag.TenantID,
				Actor:          actor,
				IdempotencyKey: idempPtr,
				Prompt:         spilledPrompt,
				TextRef:        textRef,
				Attachments:    attRefs,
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
	keyScope := body.KeyScope
	if keyScope == nil {
		keyScope = ag.KeyScope
	}
	if admErr := s.checkModelBillingAdmission(r.Context(), ag.TenantID, keyScope, billModel); admErr != nil {
		apierr.WriteJSON(w, admErr)
		return
	}
	spilledPrompt, textRef, attRefs, spErr := s.spillRunInput(r.Context(), ag.TenantID, ag.ID, prompt, body.Attachments)
	if spErr != nil {
		apierr.WriteJSON(w, spErr)
		return
	}
	rec, err := s.Store.CreateRun(r.Context(), model.RunRecord{
		ID:               runID,
		AgentID:          ag.ID,
		TenantID:         ag.TenantID,
		Actor:            actor,
		IdempotencyKey:   idempPtr,
		Status:           model.RunStatusQueued,
		WhileRunning:     whileRunning,
		Prompt:           spilledPrompt,
		TextRef:          textRef,
		Attachments:      attRefs,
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
	if s.forwardToOwnerIfRemote(w, r, ag.ID) {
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
	if s.forwardToOwnerIfRemote(w, r, ag.ID) {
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
	if s.forwardToOwnerIfRemote(w, r, ag.ID) {
		return
	}
	runID := r.PathValue("runId")
	now := time.Now().UnixMilli()
	rec, err := s.Store.CancelRun(r.Context(), ag.ID, runID, now)
	if err != nil {
		writeStoreErr(w, err, "run_not_found", "Run not found")
		return
	}
	if evs, _, gErr := s.Store.GetEvents(r.Context(), ag.ID, 0, false, runID, 200); gErr == nil && len(evs) > 0 {
		s.Broker.Publish(ag.ID, evs[len(evs)-1])
	}
	s.Runner.Wake()
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleAbortRuns(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "cancel")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if s.forwardToOwnerIfRemote(w, r, ag.ID) {
		return
	}
	var body struct {
		KeepQueued      bool `json:"keepQueued"`
		SupersedeInputs bool `json:"supersedeInputs"`
	}
	if err := s.readOptionalJSON(r, &body); err != nil {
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
		if evs, _, gErr := s.Store.GetEvents(r.Context(), ag.ID, 0, false, rid, 200); gErr == nil && len(evs) > 0 {
			s.Broker.Publish(ag.ID, evs[len(evs)-1])
		}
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
		headersSent := false
		if r.Header.Get(fleet.HeaderPeerHop) != "" {
			if s.Fleet != nil && s.Fleet.Nodes != nil {
				ownerID, _, _, _ := s.Fleet.Nodes.ResolveAgentOwner(r.Context(), ag.ID)
				if ownerID != s.Fleet.Nodes.SelfID() {
					w.Header().Set(fleet.HeaderOwnerStale, "1")
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
			}
		} else if s.Fleet != nil && s.Fleet.Router != nil && s.Fleet.Router.Enabled() {
			handled, sent, lastSeq := s.Fleet.Router.TryProxySSE(w, r, ag.ID, after)
			if handled {
				return
			}
			headersSent = sent
			after = lastSeq
		}
		if q.Get("after") == "latest" && !headersSent {
			_, head, _ := s.Store.GetEvents(r.Context(), ag.ID, 0, true, runID, 0)
			after = head
		}
		_ = events.WriteSSE(w, r, s.Store, s.Broker, ag.ID, events.SSEOptions{
			After:       after,
			RunID:       runID,
			Follow:      follow,
			SkipHeaders: headersSent,
		})
		return
	}
	if s.forwardToOwnerIfRemote(w, r, ag.ID) {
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
	s.wsMu.Lock()
	if s.shuttingDown.Load() {
		s.wsMu.Unlock()
		_ = conn.CloseNow()
		return
	}
	s.wsWg.Add(1)
	s.wsMu.Unlock()
	defer s.wsWg.Done()
	defer conn.CloseNow()

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	outboxCh := make(chan []byte, 64)
	sendFrame := func(frame []byte) error {
		select {
		case outboxCh <- frame:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		default:
			return errors.New("WebSocket outbox full")
		}
	}

	var sockID string
	if s.WSHub != nil {
		var unregister func()
		sockID, unregister = s.WSHub.RegisterConnection(ag.ID, sendFrame, func() {
			cancel()
			_ = conn.CloseNow()
		})
		defer func() {
			unregister()
			if !s.shuttingDown.Load() {
				_, _ = s.Store.FailParkedWaitsBySocket(context.Background(), ag.ID, sockID, "Tool WebSocket closed before client answered", time.Now().UnixMilli())
				if s.Runner != nil {
					s.Runner.Wake()
				}
			}
		}()
	}

	// Shutdown may have taken its CloseAll snapshot before registration.
	if s.shuttingDown.Load() {
		return
	}
	ch, unsub := s.Broker.Subscribe(ag.ID)
	defer unsub()

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-ctx.Done():
				return
			case frame := <-outboxCh:
				if err := conn.Write(ctx, websocket.MessageText, frame); err != nil {
					cancel()
					return
				}
			case ev := <-ch:
				frame := events.FormatWSFrame(ev)
				if err := conn.Write(ctx, websocket.MessageText, frame); err != nil {
					cancel()
					return
				}
			}
		}
	}()

	for {
		_, data, rErr := conn.Read(ctx)
		if rErr != nil {
			cancel()
			break
		}
		var msg struct {
			Type   string          `json:"type"`
			Tools  []string        `json:"tools"`
			CallID string          `json:"callId"`
			Result json.RawMessage `json:"result"`
			Error  any             `json:"error"`
		}
		if json.Unmarshal(data, &msg) != nil {
			continue
		}
		switch msg.Type {
		case "register_tools":
			if s.WSHub != nil && sockID != "" {
				s.WSHub.RegisterTools(ag.ID, sockID, msg.Tools)
			}
			ack, _ := json.Marshal(map[string]any{
				"type":  "tools_registered",
				"tools": msg.Tools,
			})
			if err := sendFrame(ack); err != nil {
				cancel()
			}
		case "tool_result":
			if msg.CallID == "" {
				continue
			}
			wait, gErr := s.Store.GetParkedWait(ctx, ag.ID, msg.CallID)
			if gErr != nil || wait.Kind != "ws_tool" {
				continue
			}
			if s.WSHub != nil && !s.WSHub.CanAnswer(ag.ID, sockID, wait.SocketID, wait.ToolName) {
				continue
			}
			now := time.Now().UnixMilli()
			var sig model.ParkedSignalPayload
			sig.At = now
			if msg.Error != nil && msg.Error != false {
				errStr, ok := msg.Error.(string)
				if !ok {
					b, _ := json.Marshal(msg.Error)
					errStr = string(b)
				}
				if len(errStr) > 16000 {
					errStr = errStr[:16000]
				}
				sig.OK = false
				sig.Error = errStr
			} else {
				resRaw := msg.Result
				if len(resRaw) == 0 {
					resRaw = json.RawMessage("null")
				}
				if len(resRaw) > maxParkedResultBytes {
					sig.OK = false
					sig.Error = "Tool result is too large"
				} else {
					sig.OK = true
					sig.Result = resRaw
				}
			}
			outcome, _, _ := s.Store.DeliverParkedSignal(ctx, ag.ID, msg.CallID, wait.TenantID, wait.RunID, sig, now)
			if outcome == "delivered" && s.Runner != nil {
				s.Runner.Wake()
			}
		}
	}
	wg.Wait()
	_ = conn.Close(websocket.StatusNormalClosure, "closed")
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
	if s.forwardRunWaitToOwnerIfRemote(w, r, ag.ID) {
		return
	}
	inputID := strings.TrimSpace(r.PathValue("inputId"))
	var body struct {
		Approved  *bool  `json:"approved"`
		Answer    any    `json:"answer"`
		Message   string `json:"message"`
		Actor     string `json:"actor"`
		Wait      bool   `json:"wait"`
		TimeoutMs int64  `json:"timeoutMs"`
	}
	if err := s.readOptionalJSON(r, &body); err != nil {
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
		var ae *apierr.Error
		if errors.As(err, &ae) && ae.Code == "input_not_found" {
			if handled, hStatus, hBody, hErr := s.respondParkedInput(r.Context(), ag, inputID, actor, body.Approved, body.Answer, body.Message, now); handled {
				if hErr != nil {
					writeStoreErr(w, hErr, "", "")
					return
				}
				writeJSON(w, hStatus, hBody)
				return
			}
		}
		writeStoreErr(w, err, "", "")
		return
	}
	if evs, _, gErr := s.Store.GetEvents(r.Context(), ag.ID, 0, false, run.ID, 200); gErr == nil && len(evs) > 0 {
		s.Broker.Publish(ag.ID, evs[len(evs)-1])
	}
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
		Attachments   []model.RunAttachment  `json:"attachments"`
		Tools         []model.CustomToolSpec `json:"tools"`
		MaxSteps      int                    `json:"maxSteps"`
		SpendLimitUSD float64                `json:"spendLimitUsd"`
		OutputSchema  json.RawMessage        `json:"outputSchema"`
		KeyScope      *string                `json:"keyScope"`
		Wait          *bool                  `json:"wait"`
		TimeoutMs     int64                  `json:"timeoutMs"`
	}
	if err := s.readJSON(r, &body); err != nil {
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
	if admErr := s.checkModelBillingAdmission(r.Context(), authCtx.TenantID, body.KeyScope, rawModel); admErr != nil {
		apierr.WriteJSON(w, admErr)
		return
	}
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

	spilledPrompt, textRef, attRefs, spErr := s.spillRunInput(r.Context(), ag.TenantID, ag.ID, prompt, body.Attachments)
	if spErr != nil {
		apierr.WriteJSON(w, spErr)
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
		Prompt:         spilledPrompt,
		TextRef:        textRef,
		Attachments:    attRefs,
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

func (s *Server) respondParkedInput(
	ctx context.Context,
	ag *model.AgentConfig,
	inputID, actor string,
	approved *bool,
	answer any,
	message string,
	now int64,
) (handled bool, status int, respBody any, err error) {
	wait, gErr := s.Store.GetParkedWaitByInputID(ctx, ag.ID, inputID)
	if gErr != nil || wait == nil {
		return false, 0, nil, nil
	}
	if wait.State != "parked" && wait.State != "pending" {
		return true, 0, nil, apierr.New("input_already_resolved", "Input is already resolved")
	}
	if wait.ExpiresAt > 0 && now > wait.ExpiresAt {
		return true, 0, nil, apierr.New("input_expired", "Input has expired")
	}

	if wait.Kind == "human_input" {
		isDenied := approved != nil && !*approved
		var sig model.ParkedSignalPayload
		sig.At = now
		if isDenied {
			sig.OK = false
			sig.Error = "Human input declined"
		} else {
			payload := map[string]any{
				"approved": approved,
				"answer":   answer,
				"message":  message,
				"actor":    actor,
				"at":       now,
			}
			b, _ := json.Marshal(payload)
			sig.OK = true
			sig.Result = b
		}
		_, _, dErr := s.Store.DeliverParkedSignal(ctx, ag.ID, wait.ID, ag.TenantID, "", sig, now)
		if dErr != nil {
			return true, 0, nil, dErr
		}
		if s.Runner != nil {
			s.Runner.Wake()
		}
		return true, http.StatusOK, map[string]any{"ok": true, "inputId": inputID, "workflowId": wait.WorkflowID}, nil
	}

	if wait.Kind == "mcp_task" && s.MCP != nil {
		var detail struct {
			McpTask struct {
				ServerName      string `json:"serverName"`
				ServerURL       string `json:"serverUrl"`
				RemoteName      string `json:"remoteName"`
				TaskID          string `json:"taskId"`
				SessionID       string `json:"sessionId"`
				PollIntervalMs  int64  `json:"pollIntervalMs"`
				PendingInputKey string `json:"pendingInputKey"`
			} `json:"mcpTask"`
		}
		_ = json.Unmarshal(wait.Detail, &detail)
		var spec model.McpServerSpec
		for _, srv := range ag.MCPServers {
			if srv.Name == detail.McpTask.ServerName {
				spec = srv
				break
			}
		}
		if spec.URL == "" {
			spec = model.McpServerSpec{Name: detail.McpTask.ServerName, URL: detail.McpTask.ServerURL}
		}

		action := "accept"
		if approved != nil && !*approved {
			action = "decline"
		}
		var content any
		if answer != nil {
			content = answer
		} else if message != "" {
			content = map[string]any{"message": message}
		}
		tr, uErr := s.MCP.UpdateTask(ctx, ag, spec, detail.McpTask.SessionID, detail.McpTask.TaskID, detail.McpTask.PendingInputKey, action, content)
		if uErr != nil {
			return true, 0, nil, uErr
		}

		if tr.Status == "completed" {
			resJSON, _ := json.Marshal(tr.ResultText)
			_, _, _ = s.Store.DeliverParkedSignal(ctx, ag.ID, wait.ID, ag.TenantID, wait.RunID, model.ParkedSignalPayload{
				OK:     !tr.IsError,
				Result: resJSON,
				Error:  tr.ErrorMessage,
				At:     now,
			}, now)
			if s.Runner != nil {
				s.Runner.Wake()
			}
			return true, http.StatusOK, map[string]any{"ok": true, "inputId": inputID, "status": "completed"}, nil
		}

		// Update wait back to working and schedule immediate poll!
		updatedDetail, _ := json.Marshal(map[string]any{
			"source": "mcp_task",
			"mcpTask": map[string]any{
				"serverName":     spec.Name,
				"serverUrl":      spec.URL,
				"remoteName":     detail.McpTask.RemoteName,
				"taskId":         tr.TaskID,
				"sessionId":      tr.SessionID,
				"status":         "working",
				"pollIntervalMs": detail.McpTask.PollIntervalMs,
			},
		})
		_, _ = s.Store.UpdateParkedWait(ctx, ag.ID, wait.ID, func(w *model.ParkedWait) error {
			w.InputID = ""
			w.Detail = updatedDetail
			w.UpdatedAt = now
			return nil
		})
		pollPayload, _ := json.Marshal(map[string]any{"agentId": ag.ID, "waitId": wait.ID})
		_ = s.Store.CompleteJob(ctx, "park_"+wait.ID, now)
		_ = s.Store.EnqueueJob(ctx, model.DurableJob{
			ID:          "park_" + wait.ID,
			Kind:        "mcp_task_poll",
			JobKey:      "mcp_task_poll:" + wait.ID,
			PayloadJSON: pollPayload,
			State:       "pending",
			RunAt:       now + 10,
			MaxAttempts: 10,
			CreatedAt:   now,
			UpdatedAt:   now,
		})
		if s.Runner != nil {
			s.Runner.Wake()
		}
		if wait.RunID != "" {
			if runRec, gErr := s.Store.GetRun(ctx, ag.ID, wait.RunID); gErr == nil {
				return true, http.StatusOK, runRec, nil
			}
		}
		return true, http.StatusOK, map[string]any{"ok": true, "inputId": inputID, "status": tr.Status}, nil
	}
	return false, 0, nil, nil
}

func (s *Server) blobStore() store.ObjectStore {
	if s != nil && s.Blobs != nil {
		return s.Blobs
	}
	type objectStorer interface {
		ObjectStore() store.ObjectStore
	}
	if s != nil {
		if os, ok := s.Store.(objectStorer); ok {
			return os.ObjectStore()
		}
	}
	return nil
}

func (s *Server) blobSpillBytes() int {
	if s != nil && s.Cfg.BlobSpillBytes > 0 {
		return s.Cfg.BlobSpillBytes
	}
	return 32 * 1024
}

func (s *Server) spillRunInput(ctx context.Context, tenantID, agentID, prompt string, atts []model.RunAttachment) (string, *model.BlobRef, []model.BlobRef, error) {
	blobs := s.blobStore()
	if blobs == nil {
		if len(atts) > 0 {
			return "", nil, nil, apierr.New("invalid_attachments", "Blob object store is not configured for attachments")
		}
		return prompt, nil, nil, nil
	}
	maxAtt := s.maxRequestBodyBytes()
	var attRefs []model.BlobRef
	for _, a := range atts {
		ref, aErr := engine.SpillAttachment(ctx, blobs, tenantID, agentID, a, maxAtt)
		if aErr != nil {
			return "", nil, nil, aErr
		}
		attRefs = append(attRefs, ref)
	}
	storedPrompt, textRef, err := engine.SpillTextIfLarge(ctx, blobs, tenantID, agentID, prompt, s.blobSpillBytes(), false)
	if err != nil {
		return "", nil, nil, err
	}
	return storedPrompt, textRef, attRefs, nil
}
