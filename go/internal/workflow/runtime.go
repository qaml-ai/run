package workflow

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/grafana/sobek"
	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/mcpclient"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/sandbox"
	"github.com/qaml-ai/run/go/internal/store"
)

// StartOptions configures starting a durable JS workflow on an agent.
type StartOptions struct {
	Code           string      `json:"code"`
	IdempotencyKey string      `json:"idempotencyKey,omitempty"`
	Wait           bool        `json:"wait"`
	Name           string      `json:"name,omitempty"`
	Description    *string     `json:"description,omitempty"`
	Phases         []PhaseSpec `json:"phases,omitempty"`
	BudgetUSD      *float64    `json:"budgetUsd,omitempty"`
	SpendLimitUSD  *float64    `json:"spendLimitUsd,omitempty"`
	PauseOnBudget  bool        `json:"pauseOnBudget,omitempty"`
	TimeoutSeconds int         `json:"timeoutSeconds,omitempty"`
	MaxChildren    int         `json:"maxChildren,omitempty"`
	Actor          string      `json:"actor,omitempty"`
	NotifyWebhook  string      `json:"notifyWebhook,omitempty"`
	Scope          string      `json:"scope,omitempty"`
}

// ResumeOptions configures manual resumption of a parked or idle workflow.
type ResumeOptions struct {
	BudgetUSD *float64 `json:"budgetUsd,omitempty"`
	Manual    bool     `json:"-"`
}

// Engine executes, parks, and deterministically replays JS workflows on Sobek + S3 CAS.
type Engine struct {
	Store                store.Store
	RunEngine            *engine.Engine
	Runner               *engine.Runner
	Tools                *engine.Registry
	Sandbox              sandbox.Driver
	MCP                  *mcpclient.Client
	WSHub                *events.WSHub
	Signer               *crypto.ToolSigner
	Broker               *events.Broker
	Cfg                  config.Config
	SleepParkThresholdMs int64

	wakeMu    sync.Mutex
	active    map[string]struct{} // agentID:workflowID currently executing in memory
	attemptWg sync.WaitGroup
}

// Wait blocks until all background workflow execution goroutines have exited.
func (e *Engine) Wait() {
	e.attemptWg.Wait()
}

// NewEngine creates a workflow Engine.
func NewEngine(
	st store.Store,
	runEng *engine.Engine,
	runner *engine.Runner,
	tools *engine.Registry,
	sb sandbox.Driver,
	mcpCli *mcpclient.Client,
	wsHub *events.WSHub,
	signer *crypto.ToolSigner,
	broker *events.Broker,
	cfg config.Config,
) *Engine {
	thresh := cfg.WorkflowSleepParkThresholdMs
	if thresh <= 0 {
		thresh = DefaultSleepParkMs
	}
	return &Engine{
		Store:                st,
		RunEngine:            runEng,
		Runner:               runner,
		Tools:                tools,
		Sandbox:              sb,
		MCP:                  mcpCli,
		WSHub:                wsHub,
		Signer:               signer,
		Broker:               broker,
		Cfg:                  cfg,
		SleepParkThresholdMs: thresh,
		active:               make(map[string]struct{}),
	}
}

func (e *Engine) sleepThresholdMs() int64 {
	if e.SleepParkThresholdMs > 0 {
		return e.SleepParkThresholdMs
	}
	if e.Cfg.WorkflowSleepParkThresholdMs > 0 {
		return e.Cfg.WorkflowSleepParkThresholdMs
	}
	return DefaultSleepParkMs
}

func randomUint32() uint32 {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return binary.LittleEndian.Uint32(b[:])
}

// RunSyncOrPark implements engine.WorkflowRunnerCallback for the `codemode` builtin tool.
func (e *Engine) RunSyncOrPark(ctx context.Context, ag *model.AgentConfig, code string, opts map[string]any) (string, error) {
	so := StartOptions{Code: code, Wait: true, Scope: "codemode"}
	if v, ok := opts["name"].(string); ok {
		so.Name = v
	}
	rec, err := e.StartWorkflow(ctx, ag, so)
	if err != nil {
		return "", err
	}
	b, _ := json.Marshal(rec)
	return string(b), nil
}

// StartWorkflow creates and runs (or parks) a durable workflow on ag.
func (e *Engine) StartWorkflow(ctx context.Context, ag *model.AgentConfig, opts StartOptions) (*model.WorkflowRecord, error) {
	val := Validate(ValidateOptions{
		Code:           opts.Code,
		Name:           opts.Name,
		Description:    opts.Description,
		Phases:         opts.Phases,
		IdempotencyKey: opts.IdempotencyKey,
		BudgetUSD:      opts.BudgetUSD,
	})
	if !val.Valid {
		msg := val.Errors[0].Message
		if val.Errors[0].FixHint != "" {
			msg += " (" + val.Errors[0].FixHint + ")"
		}
		return nil, apierr.New("invalid_request", msg)
	}

	budget := opts.BudgetUSD
	if budget == nil && opts.SpendLimitUSD != nil {
		budget = opts.SpendLimitUSD
	}
	now := time.Now().UnixMilli()
	wfID := crypto.RandomID("wf", 8)
	scope := opts.Scope
	if scope == "" {
		scope = fmt.Sprintf("workflow:%s:%s", ag.Key, wfID)
	}

	var idempPtr *string
	if strings.TrimSpace(opts.IdempotencyKey) != "" {
		k := strings.TrimSpace(opts.IdempotencyKey)
		idempPtr = &k
	}
	var phases []model.WorkflowPhase
	for idx, p := range opts.Phases {
		pid := p.ID
		if pid == "" {
			pid = fmt.Sprintf("phase_%d", idx)
		}
		phases = append(phases, model.WorkflowPhase{
			ID:          pid,
			Name:        p.Name,
			Description: p.Description,
			Status:      "pending",
		})
	}

	timeoutSec := opts.TimeoutSeconds
	if timeoutSec <= 0 {
		timeoutSec = 3600
	}
	maxChildren := opts.MaxChildren
	if maxChildren <= 0 || maxChildren > MaxChildrenHard {
		maxChildren = MaxChildrenHard
	}

	rec := model.WorkflowRecord{
		WorkflowID:       wfID,
		Scope:            scope,
		Name:             opts.Name,
		Description:      opts.Description,
		Phases:           phases,
		Status:           model.WorkflowStatusRunning,
		Logs:             []string{},
		StartedAt:        now,
		TenantID:         ag.TenantID,
		AgentID:          ag.ID,
		IdempotencyKey:   idempPtr,
		Code:             opts.Code,
		CodeHash:         crypto.SHA256Hex(opts.Code),
		PreludeHash:      "v1-sobek",
		StartedAtVirtual: now,
		Seed:             randomUint32(),
		AttemptEpoch:     1,
		BudgetUSD:        budget,
		PauseOnBudget:    opts.PauseOnBudget,
		TimeoutSeconds:   timeoutSec,
		MaxChildren:      maxChildren,
		Actor:            opts.Actor,
		NotifyWebhook:    opts.NotifyWebhook,
		StepCache:        map[string]model.WorkflowJournalEntry{},
		Journal:          []model.WorkflowJournalEntry{},
	}

	created, isNew, err := e.Store.CreateWorkflow(ctx, rec)
	if err != nil {
		return nil, err
	}
	if !isNew {
		return created, nil
	}

	if opts.Wait {
		e.executeAttempt(ctx, ag, created)
		return e.Store.GetWorkflow(ctx, ag.ID, created.WorkflowID)
	}

	e.attemptWg.Add(1)
	go func() {
		defer e.attemptWg.Done()
		e.executeAttempt(context.Background(), ag, created)
	}()
	// Briefly yield so fast synchronous scripts/parks settle if immediate.
	time.Sleep(15 * time.Millisecond)
	return e.Store.GetWorkflow(ctx, ag.ID, created.WorkflowID)
}

// WakeWorkflow is wired onto Runner.OnWakeWorkflow to resume parked workflows when timers or external signals complete.
func (e *Engine) WakeWorkflow(ctx context.Context, agentID, workflowID string) {
	_, _ = e.ResumeWorkflow(ctx, agentID, workflowID, ResumeOptions{Manual: false})
}

// ResumeWorkflow consumes resolved ParkedWaits for workflowID, bumps AttemptEpoch, and deterministically replays.
func (e *Engine) ResumeWorkflow(ctx context.Context, agentID, workflowID string, opts ResumeOptions) (*model.WorkflowRecord, error) {
	ag, err := e.Store.GetAgentByID(ctx, agentID)
	if err != nil {
		return nil, err
	}
	wf, err := e.Store.GetWorkflow(ctx, agentID, workflowID)
	if err != nil {
		return nil, err
	}
	if wf.Status.IsTerminal() {
		return wf, nil
	}

	now := time.Now().UnixMilli()
	waits, _ := e.Store.ListParkedWaits(ctx, agentID)

	var newlyResolved []model.ParkedWait
	var stillParked int
	for _, w := range waits {
		if w.WorkflowID != workflowID {
			continue
		}
		if w.State == "parked" || w.State == "pending" {
			if w.ExpiresAt > 0 && now >= w.ExpiresAt {
				w.State = "expired"
				w.UpdatedAt = now
				_, _, _ = e.Store.ExpireParkedWait(ctx, agentID, w.ID, now)
				newlyResolved = append(newlyResolved, w)
			} else {
				stillParked++
			}
			continue
		}
		if w.State == "answered" || w.State == "expired" {
			newlyResolved = append(newlyResolved, w)
		}
	}

	if !opts.Manual && wf.Status == model.WorkflowStatusParked && len(newlyResolved) == 0 && stillParked > 0 {
		return wf, nil
	}

	var bumped *model.WorkflowRecord
	var limitExceeded bool
	bumped, err = e.Store.UpdateWorkflowCAS(ctx, agentID, workflowID, wf.AttemptEpoch, func(cur *model.WorkflowRecord) error {
		if cur.Status.IsTerminal() {
			return nil
		}
		// Only auto-crash recovery (previous status == running) increments crash ResumeCount.
		if !opts.Manual && cur.Status == model.WorkflowStatusRunning {
			cur.ResumeCount++
			cur.ResumedAt = &now
			if cur.ResumeCount > MaxResumeAttempts {
				limitExceeded = true
				cur.Status = model.WorkflowStatusFailed
				ended := now
				cur.EndedAt = &ended
				cur.Error = &model.WorkflowError{
					Code:    "workflow_resume_limit",
					Message: fmt.Sprintf("Workflow exceeded maximum automatic resume attempts (%d)", MaxResumeAttempts),
				}
				return nil
			}
		}
		if opts.BudgetUSD != nil {
			b := *opts.BudgetUSD
			cur.BudgetUSD = &b
		}
		if cur.StepCache == nil {
			cur.StepCache = map[string]model.WorkflowJournalEntry{}
		}
		// Resolve completed/expired ParkedWaits into StepCache + Journal before replay.
		for _, rw := range newlyResolved {
			var outcomeJSON json.RawMessage
			isErr := false
			errMsg := ""
			stepKind := waitKindToStepKind(rw.Kind)

			if rw.State == "expired" {
				if rw.Kind == "timer" {
					// Timer expiration IS successful sleep completion!
					outcomeJSON, _ = json.Marshal(map[string]any{"wokeAt": rw.UpdatedAt, "ok": true})
				} else {
					isErr = true
					errMsg = fmt.Sprintf("Timed out waiting for %s (%s)", rw.Kind, rw.StepKey)
				}
			} else if rw.Signal != nil {
				if !rw.Signal.OK {
					isErr = true
					errMsg = rw.Signal.Error
					if errMsg == "" {
						errMsg = "Step failed"
					}
				} else {
					outcomeJSON = rw.Signal.Result
				}
			}
			if _, exists := cur.StepCache[rw.StepKey]; !exists || cur.StepCache[rw.StepKey].Kind == stepKind {
				seq := int64(len(cur.Journal) + 1)
				entry := model.WorkflowJournalEntry{
					DeliverySeq:  seq,
					CallID:       seq,
					DeliveredAt:  rw.UpdatedAt,
					StepKey:      rw.StepKey,
					Kind:         stepKind,
					Outcome:      outcomeJSON,
					IsError:      isErr,
					ErrorMessage: errMsg,
				}
				cur.StepCache[rw.StepKey] = entry
				cur.Journal = append(cur.Journal, entry)
			}
		}

		cur.AttemptEpoch++
		cur.Status = model.WorkflowStatusRunning
		cur.Waiting = nil
		return nil
	})
	if err != nil {
		return nil, err
	}
	for _, rw := range newlyResolved {
		_ = e.Store.ClearParkedWait(ctx, agentID, rw.ID, true)
	}
	if limitExceeded || bumped.Status.IsTerminal() {
		return bumped, nil
	}

	if opts.Manual {
		e.attemptWg.Add(1)
		go func() {
			defer e.attemptWg.Done()
			e.executeAttempt(context.Background(), ag, bumped)
		}()
	} else {
		e.executeAttempt(ctx, ag, bumped)
	}
	return e.Store.GetWorkflow(ctx, agentID, workflowID)
}

func waitKindToStepKind(wk string) string {
	switch wk {
	case "timer":
		return "sleep"
	case "human_input":
		return "human"
	case "child_run":
		return "run"
	default:
		return "tool"
	}
}

// CancelWorkflow stops an active or parked workflow, cancelling open waits and remote MCP tasks.
func (e *Engine) CancelWorkflow(ctx context.Context, agentID, workflowID string) (*model.WorkflowRecord, error) {
	now := time.Now().UnixMilli()
	waits, _ := e.Store.ListParkedWaits(ctx, agentID)
	ag, _ := e.Store.GetAgentByID(ctx, agentID)

	for _, w := range waits {
		if w.WorkflowID != workflowID {
			continue
		}
		if w.Kind == "mcp_task" && e.MCP != nil && ag != nil && (w.State == "parked" || w.State == "pending") {
			var d struct {
				McpTask struct {
					ServerName string `json:"serverName"`
					ServerURL  string `json:"serverUrl"`
					TaskID     string `json:"taskId"`
					SessionID  string `json:"sessionId"`
				} `json:"mcpTask"`
			}
			_ = json.Unmarshal(w.Detail, &d)
			var spec model.McpServerSpec
			for _, s := range ag.MCPServers {
				if s.Name == d.McpTask.ServerName {
					spec = s
					break
				}
			}
			if spec.URL == "" {
				spec.URL = d.McpTask.ServerURL
			}
			if spec.URL != "" && d.McpTask.TaskID != "" {
				_ = e.MCP.CancelTask(ctx, ag, spec, d.McpTask.SessionID, d.McpTask.TaskID)
			}
		}
		_ = e.Store.ClearParkedWait(ctx, agentID, w.ID, false)
	}

	return e.Store.UpdateWorkflowCAS(ctx, agentID, workflowID, 0, func(cur *model.WorkflowRecord) error {
		if cur.Status.IsTerminal() {
			return nil
		}
		ended := now
		cur.AttemptEpoch++
		cur.Status = model.WorkflowStatusStopped
		cur.EndedAt = &ended
		cur.Waiting = nil
		return nil
	})
}

// ---------------------------------------------------------------------------
// Single-Goroutine Sobek VM Owner Loop with Deterministic Replay & Parking
// ---------------------------------------------------------------------------

type wfStepCompletion struct {
	stepKey     string
	kind        string
	resolve     func(any) error
	reject      func(any) error
	outcomeJSON json.RawMessage
	isErr       bool
	errMsg      string
	deliveredAt int64
	seq         int64
	isCached    bool
	costUSD     float64
	diverged    bool
}

type wfParkWaitRequest struct {
	wait    model.ParkedWait
	pollJob string
}

func (e *Engine) executeAttempt(ctx context.Context, ag *model.AgentConfig, wf *model.WorkflowRecord) {
	lockKey := ag.ID + ":" + wf.WorkflowID
	e.wakeMu.Lock()
	if _, dup := e.active[lockKey]; dup {
		e.wakeMu.Unlock()
		return
	}
	e.active[lockKey] = struct{}{}
	e.wakeMu.Unlock()
	defer func() {
		e.wakeMu.Lock()
		delete(e.active, lockKey)
		e.wakeMu.Unlock()
	}()

	epoch := wf.AttemptEpoch
	virtualClockMs := wf.StartedAtVirtual
	if virtualClockMs == 0 {
		virtualClockMs = wf.StartedAt
	}

	rt := sobek.New()
	rt.SetFieldNameMapper(sobek.TagFieldNameMapper("json", true))

	var (
		logs           []string
		stepsExecuted  = 0
		cachedSteps    = 0
		totalCostUSD   = wf.CostUSD
		stepCache      = copyStepCache(wf.StepCache)
		journal        = append([]model.WorkflowJournalEntry(nil), wf.Journal...)
		phases         = append([]model.WorkflowPhase(nil), wf.Phases...)
		callCounter    int64
		inflightLive   int
		cachedPending  []wfStepCompletion
		parkRequests   []wfParkWaitRequest
		divergenceErr  string
		budgetPauseReq bool
		budgetFailMsg  string
		doneCh         = make(chan wfStepCompletion, 64)
	)

	existingWaits, _ := e.Store.ListParkedWaits(ctx, ag.ID)
	existingByStepKey := make(map[string]model.ParkedWait)
	for _, w := range existingWaits {
		if w.WorkflowID == wf.WorkflowID && (w.State == "parked" || w.State == "pending") {
			existingByStepKey[w.StepKey] = w
		}
	}

	nextJournalSeq := func() int64 {
		var mx int64
		for _, j := range journal {
			if j.DeliverySeq > mx {
				mx = j.DeliverySeq
			}
		}
		return mx + 1
	}

	appendJournal := func(entry model.WorkflowJournalEntry) {
		stepCache[entry.StepKey] = entry
		journal = append(journal, entry)
		_, _ = e.Store.UpdateWorkflowCAS(ctx, ag.ID, wf.WorkflowID, epoch, func(cur *model.WorkflowRecord) error {
			cur.StepCache = copyStepCache(stepCache)
			cur.Journal = append([]model.WorkflowJournalEntry(nil), journal...)
			cur.CostUSD = model.RoundUSD(totalCostUSD)
			cur.StepsExecuted = stepsExecuted
			cur.CachedSteps = cachedSteps
			cur.Logs = append([]string(nil), logs...)
			cur.Phases = append([]model.WorkflowPhase(nil), phases...)
			return nil
		})
	}

	// Host functions exposed to Sobek JS prelude (called ONLY on this single owner goroutine!).
	_ = rt.Set("__wfNow", func() int64 {
		return virtualClockMs
	})
	_ = rt.Set("__wfSeed", int64(wf.Seed))
	_ = rt.Set("__wfLog", func(call sobek.FunctionCall) sobek.Value {
		var parts []string
		for _, a := range call.Arguments {
			parts = append(parts, a.String())
		}
		if len(logs) < 500 {
			logs = append(logs, strings.Join(parts, " "))
		}
		return sobek.Undefined()
	})
	_ = rt.Set("__wfSupportedMethods", SupportedMethods)
	_ = rt.Set("__wfHints", wfHintMethods)

	_ = rt.Set("__wfStepCheck", func(stepKey string) map[string]any {
		if ent, ok := stepCache[stepKey]; ok && ent.Kind == "step" {
			cachedSteps++
			if ent.DeliveredAt > virtualClockMs {
				virtualClockMs = ent.DeliveredAt
			}
			var val any
			if len(ent.Outcome) > 0 {
				_ = json.Unmarshal(ent.Outcome, &val)
			}
			return map[string]any{"found": true, "value": val}
		}
		return map[string]any{"found": false}
	})
	_ = rt.Set("__wfStepSave", func(stepKey string, val any) {
		b, _ := json.Marshal(val)
		now := time.Now().UnixMilli()
		seq := nextJournalSeq()
		stepsExecuted++
		appendJournal(model.WorkflowJournalEntry{
			DeliverySeq: seq,
			CallID:      seq,
			DeliveredAt: now,
			StepKey:     stepKey,
			Kind:        "step",
			Outcome:     b,
		})
	})

	_ = rt.Set("__wfPhaseBegin", func(name string) string {
		now := time.Now().UnixMilli()
		for i := range phases {
			if phases[i].ID == name || phases[i].Name == name {
				phases[i].Status = "running"
				if phases[i].StartedAt == nil {
					t := now
					phases[i].StartedAt = &t
				}
				return phases[i].ID
			}
		}
		pid := fmt.Sprintf("phase_%d", len(phases))
		t := now
		phases = append(phases, model.WorkflowPhase{
			ID:        pid,
			Name:      name,
			Status:    "running",
			StartedAt: &t,
		})
		return pid
	})
	_ = rt.Set("__wfPhaseEnd", func(pid string) {
		now := time.Now().UnixMilli()
		for i := range phases {
			if phases[i].ID == pid {
				phases[i].Status = "completed"
				t := now
				phases[i].EndedAt = &t
				return
			}
		}
	})

	_ = rt.Set("__wfHostCall", func(kind string, payload map[string]any) *sobek.Promise {
		p, resolve, reject := rt.NewPromise()
		callCounter++
		stepKey, _ := payload["stepKey"].(string)
		normKind := strings.TrimPrefix(kind, "wf:")

		// Replay check!
		if cached, ok := stepCache[stepKey]; ok {
			if cached.Kind != normKind {
				cachedPending = append(cachedPending, wfStepCompletion{
					stepKey:  stepKey,
					kind:     normKind,
					resolve:  resolve,
					reject:   reject,
					isErr:    true,
					errMsg:   fmt.Sprintf("workflow_replay_divergence: step %q expected kind %q, got %q", stepKey, cached.Kind, normKind),
					diverged: true,
					isCached: true,
					seq:      cached.DeliverySeq,
				})
				return p
			}
			// Check for unfinished inflight mutating step crash marker.
			if cached.DeliveredAt == 0 && cached.ErrorMessage == "__inflight__" {
				retryAllowed := false
				if optsMap, _ := payload["opts"].(map[string]any); optsMap != nil {
					retryAllowed, _ = optsMap["retryOnResume"].(bool)
				}
				if !retryAllowed {
					cachedPending = append(cachedPending, wfStepCompletion{
						stepKey:  stepKey,
						kind:     normKind,
						resolve:  resolve,
						reject:   reject,
						isErr:    true,
						errMsg:   fmt.Sprintf("wf.%s (%s) was in flight when the worker restarted and is not retry-safe", normKind, stepKey),
						isCached: true,
						seq:      cached.DeliverySeq,
					})
					return p
				}
				delete(stepCache, stepKey)
			} else {
				cachedSteps++
				cachedPending = append(cachedPending, wfStepCompletion{
					stepKey:     stepKey,
					kind:        normKind,
					resolve:     resolve,
					reject:      reject,
					outcomeJSON: cached.Outcome,
					isErr:       cached.IsError,
					errMsg:      cached.ErrorMessage,
					deliveredAt: cached.DeliveredAt,
					seq:         cached.DeliverySeq,
					isCached:    true,
				})
				return p
			}
		}

		// Check if step already has an open ParkedWait (e.g. partial parallel resume).
		if ew, exists := existingByStepKey[stepKey]; exists {
			parkRequests = append(parkRequests, wfParkWaitRequest{wait: ew})
			return p
		}

		// Live execution!
		switch normKind {
		case "sleep":
			msFloat, _ := payload["ms"].(float64)
			switch v := payload["ms"].(type) {
			case int64:
				msFloat = float64(v)
			case int:
				msFloat = float64(v)
			}
			reqMs := int64(msFloat)
			if reqMs < 0 {
				reqMs = 0
			}
			if reqMs > e.sleepThresholdMs() {
				now := time.Now().UnixMilli()
				waitID := crypto.RandomID("wait", 8)
				expiresAt := now + reqMs
				parkRequests = append(parkRequests, wfParkWaitRequest{
					wait: model.ParkedWait{
						ID:         waitID,
						Kind:       "timer",
						State:      "parked",
						TenantID:   ag.TenantID,
						AgentID:    ag.ID,
						WorkflowID: wf.WorkflowID,
						StepKey:    stepKey,
						ToolName:   "wf.sleep",
						ExpiresAt:  expiresAt,
						CreatedAt:  now,
						UpdatedAt:  now,
					},
					pollJob: "park_timeout",
				})
				return p
			}
			inflightLive++
			go func(dMs int64, sKey string) {
				if dMs > 0 {
					select {
					case <-time.After(time.Duration(dMs) * time.Millisecond):
					case <-ctx.Done():
					}
				}
				now := time.Now().UnixMilli()
				outB, _ := json.Marshal(map[string]any{"wokeAt": now, "ok": true})
				doneCh <- wfStepCompletion{
					stepKey:     sKey,
					kind:        "sleep",
					resolve:     resolve,
					reject:      reject,
					outcomeJSON: outB,
					deliveredAt: now,
				}
			}(reqMs, stepKey)
			return p

		case "human":
			now := time.Now().UnixMilli()
			promptStr, _ := payload["prompt"].(string)
			timeoutSec := 86400
			if om, _ := payload["opts"].(map[string]any); om != nil {
				if ts, ok := om["timeoutSeconds"].(float64); ok && ts > 0 {
					timeoutSec = int(ts)
				}
			}
			inpID := crypto.RandomID("inp", 8)
			waitID := crypto.RandomID("wait", 8)
			expiresAt := now + int64(timeoutSec)*1000
			detail, _ := json.Marshal(map[string]any{
				"prompt": map[string]any{"question": promptStr, "workflowId": wf.WorkflowID, "stepKey": stepKey},
			})
			parkRequests = append(parkRequests, wfParkWaitRequest{
				wait: model.ParkedWait{
					ID:         waitID,
					Kind:       "human_input",
					State:      "parked",
					TenantID:   ag.TenantID,
					AgentID:    ag.ID,
					WorkflowID: wf.WorkflowID,
					StepKey:    stepKey,
					ToolName:   "wf.askHuman",
					InputID:    inpID,
					Actor:      wf.Actor,
					ExpiresAt:  expiresAt,
					Detail:     detail,
					CreatedAt:  now,
					UpdatedAt:  now,
				},
				pollJob: "park_timeout",
			})
			return p

		case "tool":
			tName, _ := payload["name"].(string)
			tArgs, _ := payload["args"].(map[string]any)
			if tArgs == nil {
				tArgs = map[string]any{}
			}
			if e.Tools.ReplayPolicy(ag, tName) == "unsafe" {
				seq := nextJournalSeq()
				appendJournal(model.WorkflowJournalEntry{
					DeliverySeq:  seq,
					CallID:       callCounter,
					DeliveredAt:  0,
					StepKey:      stepKey,
					Kind:         "tool",
					ErrorMessage: "__inflight__",
				})
			}
			inflightLive++
			callID := crypto.RandomID("call", 8)
			go func(sKey, name, cid string, args map[string]any) {
				execRes, err := e.Tools.ExecuteRich(ctx, ag, name, engine.ExecutionMeta{
					TenantID:   ag.TenantID,
					AgentID:    ag.ID,
					RunID:      wf.WorkflowID,
					StepID:     sKey,
					ToolCallID: cid,
					Actor:      wf.Actor,
				}, args)
				now := time.Now().UnixMilli()
				if err == nil && execRes.Park != nil {
					// Promote parked tool call into workflow wait!
					if w, wErr := e.Store.GetParkedWait(ctx, ag.ID, execRes.Park.WaitID); wErr == nil {
						w.WorkflowID = wf.WorkflowID
						w.RunID = ""
						w.StepKey = sKey
						w.State = "parked"
						_, _ = e.Store.UpdateParkedWait(ctx, ag.ID, w.ID, func(pw *model.ParkedWait) error {
							*pw = *w
							return nil
						})
					} else {
						_ = e.Store.MarkParkedWait(ctx, model.ParkedWait{
							ID:         execRes.Park.WaitID,
							Kind:       execRes.Park.Kind,
							State:      "parked",
							TenantID:   ag.TenantID,
							AgentID:    ag.ID,
							WorkflowID: wf.WorkflowID,
							StepKey:    sKey,
							ToolCallID: cid,
							ToolName:   name,
							ExpiresAt:  execRes.Park.ExpiresAt,
							NextPollAt: execRes.Park.NextPollAt,
							CreatedAt:  now,
							UpdatedAt:  now,
						})
					}
					doneCh <- wfStepCompletion{
						stepKey:     sKey,
						kind:        "tool",
						resolve:     resolve,
						reject:      reject,
						deliveredAt: 0,
						errMsg:      "__PARK__:" + execRes.Park.WaitID + ":" + execRes.Park.PollJobKind,
					}
					return
				}
				var outB json.RawMessage
				isErr := execRes.IsError || err != nil
				errMsg := ""
				if err != nil {
					errMsg = err.Error()
				} else if json.Valid([]byte(execRes.Text)) {
					outB = json.RawMessage(execRes.Text)
				} else {
					outB, _ = json.Marshal(execRes.Text)
				}
				doneCh <- wfStepCompletion{
					stepKey:     sKey,
					kind:        "tool",
					resolve:     resolve,
					reject:      reject,
					outcomeJSON: outB,
					isErr:       isErr,
					errMsg:      errMsg,
					deliveredAt: now,
				}
			}(stepKey, tName, callID, tArgs)
			return p

		case "bash":
			cmdStr, _ := payload["command"].(string)
			optsMap, _ := payload["opts"].(map[string]any)
			seq := nextJournalSeq()
			appendJournal(model.WorkflowJournalEntry{
				DeliverySeq:  seq,
				CallID:       callCounter,
				DeliveredAt:  0,
				StepKey:      stepKey,
				Kind:         "bash",
				ErrorMessage: "__inflight__",
			})
			inflightLive++
			go func(sKey, command string, o map[string]any) {
				now := time.Now().UnixMilli()
				if e.Sandbox == nil {
					doneCh <- wfStepCompletion{stepKey: sKey, kind: "bash", resolve: resolve, reject: reject, isErr: true, errMsg: "sandbox not configured", deliveredAt: now}
					return
				}
				timeoutSec := 60
				if ts, ok := o["timeoutSeconds"].(float64); ok && ts > 0 {
					timeoutSec = int(ts)
				}
				res, err := e.Sandbox.Exec(ctx, ag, sandbox.ExecRequest{
					AgentID:        ag.ID,
					Command:        command,
					TimeoutSeconds: timeoutSec,
				})
				now = time.Now().UnixMilli()
				if err != nil {
					doneCh <- wfStepCompletion{stepKey: sKey, kind: "bash", resolve: resolve, reject: reject, isErr: true, errMsg: err.Error(), deliveredAt: now}
					return
				}
				outB, _ := json.Marshal(res)
				doneCh <- wfStepCompletion{
					stepKey:     sKey,
					kind:        "bash",
					resolve:     resolve,
					reject:      reject,
					outcomeJSON: outB,
					isErr:       res.ExitCode != 0,
					errMsg:      res.Stderr,
					deliveredAt: now,
				}
			}(stepKey, cmdStr, optsMap)
			return p

		case "commit":
			msgStr, _ := payload["message"].(string)
			now := time.Now().UnixMilli()
			outB, _ := json.Marshal(map[string]any{"committed": true, "message": msgStr})
			seq := nextJournalSeq()
			stepsExecuted++
			appendJournal(model.WorkflowJournalEntry{
				DeliverySeq: seq,
				CallID:      callCounter,
				DeliveredAt: now,
				StepKey:     stepKey,
				Kind:        "commit",
				Outcome:     outB,
			})
			cachedPending = append(cachedPending, wfStepCompletion{
				stepKey:     stepKey,
				kind:        "commit",
				resolve:     resolve,
				reject:      reject,
				outcomeJSON: outB,
				deliveredAt: now,
				seq:         seq,
			})
			return p

		case "agent", "run":
			inflightLive++
			go func(sKey, nKind string, pl map[string]any) {
				targetAg := ag
				if nKind == "run" {
					if tKey, ok := pl["target"].(string); ok && tKey != "" {
						if found, gErr := e.Store.GetAgent(ctx, ag.TenantID, tKey); gErr == nil {
							targetAg = found
						}
					} else if tm, ok := pl["target"].(map[string]any); ok {
						if tKey, ok := tm["key"].(string); ok && tKey != "" {
							if found, gErr := e.Store.GetAgent(ctx, ag.TenantID, tKey); gErr == nil {
								targetAg = found
							}
						}
					}
				}
				promptStr, _ := pl["prompt"].(string)
				now := time.Now().UnixMilli()
				runID := crypto.RandomID("run", 8)
				billModel := targetAg.Model
				var lim *float64
				if wf.BudgetUSD != nil && *wf.BudgetUSD > 0 {
					v := *wf.BudgetUSD * 2
					lim = &v
				}
				created, err := e.Store.CreateRun(ctx, model.RunRecord{
					ID:             runID,
					AgentID:        targetAg.ID,
					TenantID:       targetAg.TenantID,
					Actor:          "workflow:" + wf.WorkflowID,
					Status:         model.RunStatusQueued,
					WhileRunning:   "queue",
					Prompt:         promptStr,
					MaxSteps:       24,
					SpendLimitUSD:  lim,
					KeyScope:       targetAg.KeyScope,
					BillingModel:   &billModel,
					AdmissionState: "admitted",
					Usage:          model.EmptyUsage(),
					StartedAt:      now,
				})
				if err != nil {
					doneCh <- wfStepCompletion{stepKey: sKey, kind: nKind, resolve: resolve, reject: reject, isErr: true, errMsg: err.Error(), deliveredAt: now}
					return
				}
				if e.Runner != nil {
					e.Runner.Wake()
				}
				finalRun, err := e.Runner.WaitForRun(ctx, targetAg.ID, created.ID, time.Duration(wf.TimeoutSeconds)*time.Second)
				now = time.Now().UnixMilli()
				if err != nil {
					doneCh <- wfStepCompletion{stepKey: sKey, kind: nKind, resolve: resolve, reject: reject, isErr: true, errMsg: err.Error(), deliveredAt: now}
					return
				}
				outB, _ := json.Marshal(finalRun)
				isErr := finalRun.Status == model.RunStatusFailed || finalRun.Status == model.RunStatusCancelled
				errMsg := ""
				if finalRun.Error != nil {
					errMsg = finalRun.Error.Message
				}
				doneCh <- wfStepCompletion{
					stepKey:     sKey,
					kind:        nKind,
					resolve:     resolve,
					reject:      reject,
					outcomeJSON: outB,
					isErr:       isErr,
					errMsg:      errMsg,
					deliveredAt: now,
					costUSD:     finalRun.Usage.CostUSD,
				}
			}(stepKey, normKind, payload)
			return p
		}

		_ = reject(fmt.Sprintf("unsupported workflow method %s", kind))
		return p
	})

	// Run prelude + user script synchronously to launch root async IIFE!
	fullScript := workflowPreludeJS + "\n" + wf.Code + "\n})();\n"
	resVal, runErr := rt.RunString(fullScript)
	if runErr != nil {
		e.failAttempt(ctx, ag.ID, wf.WorkflowID, epoch, "script_error", runErr.Error(), logs, stepsExecuted, cachedSteps, totalCostUSD, phases)
		return
	}

	outerPromise, isProm := resVal.Export().(*sobek.Promise)
	if !isProm {
		b, _ := json.Marshal(resVal.Export())
		var exported any
		_ = json.Unmarshal(b, &exported)
		e.completeAttempt(ctx, ag.ID, wf.WorkflowID, epoch, exported, logs, stepsExecuted, cachedSteps, totalCostUSD, phases)
		return
	}

	applyCompletion := func(c wfStepCompletion) {
		if c.diverged {
			divergenceErr = c.errMsg
			return
		}
		if c.deliveredAt > virtualClockMs {
			virtualClockMs = c.deliveredAt
		}
		if c.isErr {
			_ = c.reject(c.errMsg)
			return
		}
		var val any
		if len(c.outcomeJSON) > 0 {
			_ = json.Unmarshal(c.outcomeJSON, &val)
		}
		_ = c.resolve(val)
	}

	wallDeadline := time.Duration(wf.TimeoutSeconds) * time.Second
	if wallDeadline <= 0 || wallDeadline > time.Duration(MaxWorkflowWallMs)*time.Millisecond {
		wallDeadline = time.Duration(MaxWorkflowWallMs) * time.Millisecond
	}
	wallTimer := time.NewTimer(wallDeadline)
	defer wallTimer.Stop()

	for {
		// 1. Drain any deterministic cached replay steps sorted by DeliverySeq.
		if len(cachedPending) > 0 {
			sort.Slice(cachedPending, func(i, j int) bool {
				return cachedPending[i].seq < cachedPending[j].seq
			})
			batch := cachedPending
			cachedPending = nil
			for _, item := range batch {
				applyCompletion(item)
				if divergenceErr != "" {
					e.failAttempt(ctx, ag.ID, wf.WorkflowID, epoch, "workflow_replay_divergence", divergenceErr, logs, stepsExecuted, cachedSteps, totalCostUSD, phases)
					return
				}
			}
			continue
		}

		// 2. Check if root async function settled!
		switch outerPromise.State() {
		case sobek.PromiseStateFulfilled:
			var val any
			if r := outerPromise.Result(); r != nil {
				b, _ := json.Marshal(r.Export())
				_ = json.Unmarshal(b, &val)
			}
			if wf.BudgetUSD != nil && *wf.BudgetUSD > 0 && wf.PauseOnBudget && budgetPauseReq {
				e.pauseIdleBudget(ctx, ag.ID, wf.WorkflowID, epoch, logs, stepsExecuted, cachedSteps, totalCostUSD, phases)
				return
			}
			e.completeAttempt(ctx, ag.ID, wf.WorkflowID, epoch, val, logs, stepsExecuted, cachedSteps, totalCostUSD, phases)
			return
		case sobek.PromiseStateRejected:
			errMsg := "workflow rejected"
			if r := outerPromise.Result(); r != nil {
				if obj, ok := r.(*sobek.Object); ok {
					if msgVal := obj.Get("message"); msgVal != nil && !sobek.IsUndefined(msgVal) {
						errMsg = msgVal.String()
					} else {
						errMsg = r.String()
					}
				} else {
					errMsg = r.String()
				}
			}
			code := "workflow_failed"
			if strings.Contains(errMsg, "workflow_replay_divergence") {
				code = "workflow_replay_divergence"
			} else if strings.Contains(errMsg, "workflow_budget_exceeded") {
				code = "workflow_budget_exceeded"
			}
			e.failAttempt(ctx, ag.ID, wf.WorkflowID, epoch, code, errMsg, logs, stepsExecuted, cachedSteps, totalCostUSD, phases)
			return
		}

		if budgetFailMsg != "" {
			e.failAttempt(ctx, ag.ID, wf.WorkflowID, epoch, "workflow_budget_exceeded", budgetFailMsg, logs, stepsExecuted, cachedSteps, totalCostUSD, phases)
			return
		}
		if budgetPauseReq {
			e.pauseIdleBudget(ctx, ag.ID, wf.WorkflowID, epoch, logs, stepsExecuted, cachedSteps, totalCostUSD, phases)
			return
		}

		// 3. Park barrier: if all live steps have settled and >= 1 durable park wait is pending, persist and exit!
		if inflightLive == 0 {
			if len(parkRequests) > 0 {
				e.commitParkBarrier(ctx, ag.ID, wf.WorkflowID, epoch, parkRequests, stepCache, journal, logs, stepsExecuted, cachedSteps, totalCostUSD, phases)
				return
			}
			e.failAttempt(ctx, ag.ID, wf.WorkflowID, epoch, "workflow_stalled", "Workflow promise remained pending with no active steps or waits", logs, stepsExecuted, cachedSteps, totalCostUSD, phases)
			return
		}

		// 4. Wait for one live async step completion, context cancellation, or wall timeout.
		select {
		case <-ctx.Done():
			return
		case <-wallTimer.C:
			e.failAttempt(ctx, ag.ID, wf.WorkflowID, epoch, "deadline_exceeded", "Workflow timed out", logs, stepsExecuted, cachedSteps, totalCostUSD, phases)
			return
		case comp := <-doneCh:
			inflightLive--
			if strings.HasPrefix(comp.errMsg, "__PARK__:") {
				delete(stepCache, comp.stepKey)
				parts := strings.SplitN(strings.TrimPrefix(comp.errMsg, "__PARK__:"), ":", 2)
				waitID := parts[0]
				pollKind := ""
				if len(parts) > 1 {
					pollKind = parts[1]
				}
				if pw, wErr := e.Store.GetParkedWait(ctx, ag.ID, waitID); wErr == nil {
					parkRequests = append(parkRequests, wfParkWaitRequest{wait: *pw, pollJob: pollKind})
				}
				continue
			}

			stepsExecuted++
			if comp.costUSD > 0 {
				totalCostUSD = model.RoundUSD(totalCostUSD + comp.costUSD)
			}
			seq := nextJournalSeq()
			comp.seq = seq
			appendJournal(model.WorkflowJournalEntry{
				DeliverySeq:  seq,
				CallID:       seq,
				DeliveredAt:  comp.deliveredAt,
				StepKey:      comp.stepKey,
				Kind:         comp.kind,
				Outcome:      comp.outcomeJSON,
				IsError:      comp.isErr,
				ErrorMessage: comp.errMsg,
			})

			if wf.BudgetUSD != nil && *wf.BudgetUSD > 0 {
				if totalCostUSD >= 2*(*wf.BudgetUSD) {
					budgetFailMsg = fmt.Sprintf("workflow_budget_exceeded: spend $%.6f reached 2x budget $%.6f", totalCostUSD, 2*(*wf.BudgetUSD))
					continue
				}
				if wf.PauseOnBudget && totalCostUSD >= *wf.BudgetUSD {
					budgetPauseReq = true
					continue
				}
			}

			applyCompletion(comp)
			if divergenceErr != "" {
				e.failAttempt(ctx, ag.ID, wf.WorkflowID, epoch, "workflow_replay_divergence", divergenceErr, logs, stepsExecuted, cachedSteps, totalCostUSD, phases)
				return
			}
		}
	}
}

func copyStepCache(in map[string]model.WorkflowJournalEntry) map[string]model.WorkflowJournalEntry {
	out := make(map[string]model.WorkflowJournalEntry, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func (e *Engine) commitParkBarrier(
	ctx context.Context,
	agentID, workflowID string,
	epoch int64,
	reqs []wfParkWaitRequest,
	stepCache map[string]model.WorkflowJournalEntry,
	journal []model.WorkflowJournalEntry,
	logs []string,
	stepsExecuted, cachedSteps int,
	costUSD float64,
	phases []model.WorkflowPhase,
) {
	now := time.Now().UnixMilli()
	parkedKeys := make(map[string]bool, len(reqs))
	var summaries []model.WorkflowWaitSummary
	for _, rq := range reqs {
		parkedKeys[rq.wait.StepKey] = true
		delete(stepCache, rq.wait.StepKey)
		_ = e.Store.MarkParkedWait(ctx, rq.wait)
		runAt := rq.wait.NextPollAt
		kind := rq.pollJob
		if kind == "" {
			kind = "park_timeout"
		}
		if runAt <= 0 {
			runAt = rq.wait.ExpiresAt
		}
		if runAt > 0 {
			payload, _ := json.Marshal(map[string]any{
				"agentId":    agentID,
				"workflowId": workflowID,
				"waitId":     rq.wait.ID,
			})
			_ = e.Store.EnqueueJob(ctx, model.DurableJob{
				ID:          "park_" + rq.wait.ID,
				Kind:        kind,
				JobKey:      kind + ":" + rq.wait.ID,
				PayloadJSON: payload,
				State:       "pending",
				RunAt:       runAt,
				MaxAttempts: 10,
				CreatedAt:   now,
				UpdatedAt:   now,
			})
		}
		var promptMap map[string]any
		if len(rq.wait.Detail) > 0 {
			var d struct {
				Prompt map[string]any `json:"prompt"`
			}
			_ = json.Unmarshal(rq.wait.Detail, &d)
			promptMap = d.Prompt
		}
		summaries = append(summaries, model.WorkflowWaitSummary{
			ID:        rq.wait.ID,
			Kind:      rq.wait.Kind,
			StepKey:   rq.wait.StepKey,
			ToolName:  rq.wait.ToolName,
			ExpiresAt: rq.wait.ExpiresAt,
			Prompt:    promptMap,
		})
	}
	if e.Runner != nil {
		e.Runner.Wake()
	}

	var filteredJournal []model.WorkflowJournalEntry
	for _, je := range journal {
		if parkedKeys[je.StepKey] && je.ErrorMessage == "__inflight__" {
			continue
		}
		filteredJournal = append(filteredJournal, je)
	}

	_, _ = e.Store.UpdateWorkflowCAS(ctx, agentID, workflowID, epoch, func(cur *model.WorkflowRecord) error {
		cur.Status = model.WorkflowStatusParked
		cur.ParkCount++
		cur.Waiting = summaries
		cur.StepCache = copyStepCache(stepCache)
		cur.Journal = filteredJournal
		cur.Logs = append([]string(nil), logs...)
		cur.StepsExecuted = stepsExecuted
		cur.CachedSteps = cachedSteps
		cur.CostUSD = model.RoundUSD(costUSD)
		cur.Phases = append([]model.WorkflowPhase(nil), phases...)
		return nil
	})
}

func (e *Engine) pauseIdleBudget(
	ctx context.Context,
	agentID, workflowID string,
	epoch int64,
	logs []string,
	stepsExecuted, cachedSteps int,
	costUSD float64,
	phases []model.WorkflowPhase,
) {
	_, _ = e.Store.UpdateWorkflowCAS(ctx, agentID, workflowID, epoch, func(cur *model.WorkflowRecord) error {
		cur.Status = model.WorkflowStatusIdle
		cur.Logs = append([]string(nil), logs...)
		cur.StepsExecuted = stepsExecuted
		cur.CachedSteps = cachedSteps
		cur.CostUSD = model.RoundUSD(costUSD)
		cur.Phases = append([]model.WorkflowPhase(nil), phases...)
		return nil
	})
}

func (e *Engine) completeAttempt(
	ctx context.Context,
	agentID, workflowID string,
	epoch int64,
	result any,
	logs []string,
	stepsExecuted, cachedSteps int,
	costUSD float64,
	phases []model.WorkflowPhase,
) {
	now := time.Now().UnixMilli()
	_, _ = e.Store.UpdateWorkflowCAS(ctx, agentID, workflowID, epoch, func(cur *model.WorkflowRecord) error {
		cur.Status = model.WorkflowStatusCompleted
		cur.Result = result
		cur.Output = result
		cur.Logs = append([]string(nil), logs...)
		cur.StepsExecuted = stepsExecuted
		cur.CachedSteps = cachedSteps
		cur.CostUSD = model.RoundUSD(costUSD)
		cur.Phases = append([]model.WorkflowPhase(nil), phases...)
		cur.Waiting = nil
		cur.EndedAt = &now
		cur.Error = nil
		return nil
	})
}

func (e *Engine) failAttempt(
	ctx context.Context,
	agentID, workflowID string,
	epoch int64,
	code, msg string,
	logs []string,
	stepsExecuted, cachedSteps int,
	costUSD float64,
	phases []model.WorkflowPhase,
) {
	now := time.Now().UnixMilli()
	_, _ = e.Store.UpdateWorkflowCAS(ctx, agentID, workflowID, epoch, func(cur *model.WorkflowRecord) error {
		if cur.Status.IsTerminal() {
			return nil
		}
		cur.Status = model.WorkflowStatusFailed
		cur.Logs = append([]string(nil), logs...)
		cur.StepsExecuted = stepsExecuted
		cur.CachedSteps = cachedSteps
		cur.CostUSD = model.RoundUSD(costUSD)
		cur.Phases = append([]model.WorkflowPhase(nil), phases...)
		cur.Waiting = nil
		cur.EndedAt = &now
		cur.Error = &model.WorkflowError{Code: code, Message: msg}
		return nil
	})
}

const workflowPreludeJS = `
(async function() {
  const __origDate = Date;
  Date = function(...args) {
    if (args.length === 0) return new __origDate(__wfNow());
    return new __origDate(...args);
  };
  Date.prototype = __origDate.prototype;
  Date.now = () => __wfNow();
  Date.UTC = __origDate.UTC;
  Date.parse = __origDate.parse;

  Math.random = (function(a) {
    return function() {
      a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  })(__wfSeed >>> 0);

  const console = {
    log: (...args) => __wfLog(args.map(a => typeof a === "object" ? JSON.stringify(a) : String(a)).join(" ")),
    warn: (...args) => __wfLog(args.map(a => typeof a === "object" ? JSON.stringify(a) : String(a)).join(" ")),
    error: (...args) => __wfLog(args.map(a => typeof a === "object" ? JSON.stringify(a) : String(a)).join(" ")),
  };

  const __scopeSeq = Object.create(null);
  const __nextStepKey = (boundScope, op, explicitKey) => {
    if (explicitKey) return String(explicitKey);
    const k = boundScope || "__root";
    const idx = __scopeSeq[k] || 0;
    __scopeSeq[k] = idx + 1;
    return (boundScope ? boundScope + "/s" : "s") + idx + ":" + op;
  };
  const __splitStepKey = (opts) => {
    if (!opts || typeof opts !== "object" || !("stepKey" in opts)) return [undefined, opts || {}];
    const copy = Object.assign({}, opts);
    const sk = copy.stepKey;
    delete copy.stepKey;
    return [sk, copy];
  };

  const __makeWfRaw = (boundScope) => ({
    sleep: (ms = 0, opts = {}) => {
      const [sk, rest] = __splitStepKey(opts);
      return __wfHostCall("wf:sleep", { stepKey: __nextStepKey(boundScope, "sleep", sk), ms: Number(ms) || 0, opts: rest });
    },
    tool: (name, args = {}, opts = {}) => {
      const [sk, rest] = __splitStepKey(opts);
      return __wfHostCall("wf:tool", { stepKey: __nextStepKey(boundScope, "tool:" + String(name), sk), name: String(name), args: args || {}, opts: rest });
    },
    bash: (command, opts = {}) => {
      const [sk, rest] = __splitStepKey(opts);
      return __wfHostCall("wf:bash", { stepKey: __nextStepKey(boundScope, "bash", sk), command: String(command), opts: rest });
    },
    commit: (message = "checkpoint", opts = {}) => {
      const [sk, rest] = __splitStepKey(opts);
      return __wfHostCall("wf:commit", { stepKey: __nextStepKey(boundScope, "commit", sk), message: String(message), opts: rest });
    },
    agent: (prompt, opts = {}) => {
      const [sk, rest] = __splitStepKey(opts);
      return __wfHostCall("wf:agent", { stepKey: __nextStepKey(boundScope, "agent", sk), prompt: String(prompt), opts: rest });
    },
    run: (target, prompt, opts = {}) => {
      const [sk, rest] = __splitStepKey(opts);
      return __wfHostCall("wf:run", { stepKey: __nextStepKey(boundScope, "run", sk), target, prompt: String(prompt), opts: rest });
    },
    askHuman: (prompt, opts = {}) => {
      const [sk, rest] = __splitStepKey(opts);
      return __wfHostCall("wf:human", { stepKey: __nextStepKey(boundScope, "human", sk), prompt: String(prompt), opts: rest });
    },
    step: async (name, fn) => {
      const stepKey = __nextStepKey(boundScope, "step:" + String(name));
      const hit = __wfStepCheck(stepKey);
      if (hit && hit.found) return hit.value;
      const childWf = __makeWf(stepKey);
      const val = await fn(childWf);
      __wfStepSave(stepKey, val);
      return val;
    },
    phase: async (nameOrId, fn) => {
      const pid = __wfPhaseBegin(String(nameOrId));
      const phaseScope = __nextStepKey(boundScope, "phase:" + String(nameOrId));
      try {
        return await fn(__makeWf(phaseScope));
      } finally {
        __wfPhaseEnd(pid);
      }
    },
    map: async (items, fn, opts = {}) => {
      if (!Array.isArray(items)) throw new Error("wf.map expects an array");
      const mapScope = __nextStepKey(boundScope, "map");
      const conc = (opts && opts.concurrency > 0) ? Math.min(Number(opts.concurrency), 64) : 10;
      const settle = Boolean(opts && opts.settle === true);
      const results = new Array(items.length);
      let next = 0;
      const worker = async () => {
        while (true) {
          const i = next++;
          if (i >= items.length) return;
          const itemWf = __makeWf(mapScope + ".i" + i);
          try {
            const v = await fn(items[i], i, itemWf);
            results[i] = settle ? { ok: true, value: v } : v;
          } catch (err) {
            if (settle) {
              results[i] = { ok: false, error: { message: err instanceof Error ? err.message : String(err) } };
            } else {
              throw err;
            }
          }
        }
      };
      const nWorkers = Math.min(conc, Math.max(1, items.length));
      await Promise.all(Array.from({ length: nWorkers }, () => worker()));
      return results;
    },
    parallel: async (tasks, opts = {}) => {
      if (!Array.isArray(tasks)) throw new Error("wf.parallel expects an array");
      const pScope = __nextStepKey(boundScope, "parallel");
      const settle = Boolean(opts && opts.settle === true);
      return Promise.all(tasks.map(async (item, i) => {
        const branchWf = __makeWf(pScope + ".b" + i);
        try {
          let v;
          if (typeof item === "function") v = await item(i, branchWf);
          else if (typeof item === "string") v = await branchWf.agent(item);
          else if (item && typeof item === "object" && "prompt" in item) v = await branchWf.agent(item.prompt, item);
          else v = item;
          return settle ? { ok: true, value: v } : v;
        } catch (err) {
          if (settle) {
            return { ok: false, error: { message: err instanceof Error ? err.message : String(err) } };
          }
          throw err;
        }
      }));
    },
  });

  const __makeWf = (boundScope) => new Proxy(__makeWfRaw(boundScope), {
    get(target, prop, receiver) {
      if (typeof prop !== "string" || prop in target || prop === "then" || prop === "toJSON" || prop in Object.prototype) {
        return Reflect.get(target, prop, receiver);
      }
      const hint = __wfHints[prop];
      throw new TypeError("wf." + prop + " is not a workflow method" + (hint ? ": " + hint : ""));
    }
  });

  const wf = __makeWf("");
  const camelrun = wf;
`
