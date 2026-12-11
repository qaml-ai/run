package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/schedule"
	"github.com/qaml-ai/run/go/internal/store"
)

const defaultReconcileIntervalMs = 2000

// Runner polls for runnable/recovered runs, due settlement outbox entries, and durable timers/jobs.
type Runner struct {
	Engine            *Engine
	WorkerID          string
	PollInterval      time.Duration
	PollMaxInterval   time.Duration
	MaxConcurrentRuns int

	// OnWakeWorkflow resumes a parked or interrupted workflow when its wake job fires.
	OnWakeWorkflow func(ctx context.Context, agentID, workflowID string)

	runWakeCh        chan struct{}
	jobWakeCh        chan struct{}
	settleWakeCh     chan struct{}
	lastReconcile    atomic.Int64
	nextLocalTimerMs atomic.Int64

	mu       sync.Mutex
	inflight map[string]struct{}
	loopWg   sync.WaitGroup
	wg       sync.WaitGroup
}

// NewRunner creates a Runner for e with adaptive idle polling backoff bounded by e.Cfg.WorkerPollMaxInterval.
func NewRunner(e *Engine, workerID string, pollInterval time.Duration) *Runner {
	if workerID == "" {
		workerID = crypto.RandomID("wrk", 6)
	}
	if pollInterval <= 0 {
		pollInterval = 100 * time.Millisecond
	}
	var pollMax time.Duration
	if e != nil && e.Cfg.WorkerPollMaxInterval > 0 {
		pollMax = e.Cfg.WorkerPollMaxInterval
	} else {
		pollMax = min(3*time.Second, max(pollInterval*20, 200*time.Millisecond))
	}
	pollMax = max(pollMax, pollInterval)
	r := &Runner{
		Engine:            e,
		WorkerID:          workerID,
		PollInterval:      pollInterval,
		PollMaxInterval:   pollMax,
		MaxConcurrentRuns: 16,
		runWakeCh:         make(chan struct{}, 1),
		jobWakeCh:         make(chan struct{}, 1),
		settleWakeCh:      make(chan struct{}, 1),
		inflight:          make(map[string]struct{}),
	}
	if e != nil {
		if e.OnSettlementEnqueued == nil {
			e.OnSettlementEnqueued = r.WakeSettlements
		}
		if e.OnJobEnqueued == nil {
			e.OnJobEnqueued = r.Wake
		}
	}
	return r
}

func (r *Runner) effectivePollMax() time.Duration {
	if r.PollMaxInterval > 0 {
		return max(r.PollMaxInterval, r.PollInterval)
	}
	return max(min(3*time.Second, max(r.PollInterval*20, 200*time.Millisecond)), r.PollInterval)
}

func signalWake(ch chan struct{}) {
	if ch == nil {
		return
	}
	select {
	case ch <- struct{}{}:
	default:
	}
}

func sleepOrWake(ctx context.Context, wake <-chan struct{}, d time.Duration) (woken bool, cancelled bool) {
	timer := time.NewTimer(max(time.Millisecond, d))
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false, true
	case <-wake:
		return true, false
	case <-timer.C:
		return false, false
	}
}

// Wake hints the run and job polling loops to poll immediately and reset idle backoff.
func (r *Runner) Wake() {
	signalWake(r.runWakeCh)
	signalWake(r.jobWakeCh)
}

// WakeSettlements hints the settlement outbox loop to drain immediately.
func (r *Runner) WakeSettlements() {
	signalWake(r.settleWakeCh)
}

// NotifyTimerAt records a locally scheduled future timer due timestamp (Unix ms)
// and wakes the job loop so it can sleep precisely until the earliest due timer.
func (r *Runner) NotifyTimerAt(runAtMs int64) {
	if runAtMs > 0 {
		now := nowMs()
		for {
			cur := r.nextLocalTimerMs.Load()
			if cur > now && cur <= runAtMs {
				break
			}
			if r.nextLocalTimerMs.CompareAndSwap(cur, runAtMs) {
				break
			}
		}
	}
	signalWake(r.jobWakeCh)
}

// Start runs the background polling loops until ctx is cancelled, waiting for all loops and in-flight runs when WaitShutdown is called.
func (r *Runner) Start(ctx context.Context) {
	r.loopWg.Add(3)
	go func() { defer r.loopWg.Done(); r.runLoop(ctx) }()
	go func() { defer r.loopWg.Done(); r.settlementLoop(ctx) }()
	go func() { defer r.loopWg.Done(); r.jobLoop(ctx) }()
}

// WaitShutdown blocks until the background polling loops and all spawned in-flight run goroutines exit.
func (r *Runner) WaitShutdown() {
	r.loopWg.Wait()
	r.wg.Wait()
}

// ReconcileOnce repairs crash-stranded active/queued agents, missing runnable markers,
// and missing settlement outbox entries stored transactionally inside agent heads.
func (r *Runner) ReconcileOnce(ctx context.Context) int {
	now := nowMs()
	r.lastReconcile.Store(now)
	n, err := r.Engine.Store.ReconcileActiveAgents(ctx, now)
	if err != nil {
		return 0
	}
	if n > 0 {
		r.Wake()
	}
	return n
}

func (r *Runner) runLoop(ctx context.Context) {
	r.ReconcileOnce(ctx)
	maxBackoff := r.effectivePollMax()
	backoff := r.PollInterval
	for {
		found := r.DispatchOnce(ctx) > 0
		if found {
			backoff = r.PollInterval
		}
		woken, cancelled := sleepOrWake(ctx, r.runWakeCh, backoff)
		if cancelled {
			return
		}
		if woken || found {
			backoff = r.PollInterval
		} else {
			backoff = min(maxBackoff, max(r.PollInterval, backoff)*2)
		}
	}
}

// DispatchOnce claims runnable runs and launches non-duplicate goroutines for each,
// returning the number of claimed runs.
func (r *Runner) DispatchOnce(ctx context.Context) int {
	r.mu.Lock()
	active := len(r.inflight)
	r.mu.Unlock()
	if active >= r.MaxConcurrentRuns {
		return 0
	}
	claims, err := r.Engine.Store.ClaimRunnableRuns(ctx, r.MaxConcurrentRuns-active, nowMs())
	if err != nil {
		return 0
	}
	for _, cl := range claims {
		r.mu.Lock()
		if _, dup := r.inflight[cl.RunID]; dup || len(r.inflight) >= r.MaxConcurrentRuns {
			r.mu.Unlock()
			continue
		}
		r.inflight[cl.RunID] = struct{}{}
		r.mu.Unlock()

		r.wg.Add(1)
		go func(agentID, runID string) {
			defer r.wg.Done()
			defer func() {
				r.mu.Lock()
				delete(r.inflight, runID)
				r.mu.Unlock()
				r.Wake()
			}()
			_ = r.Engine.ExecuteRun(ctx, agentID, runID, r.WorkerID)
		}(cl.AgentID, cl.RunID)
	}
	return len(claims)
}

func (r *Runner) settlementLoop(ctx context.Context) {
	base := max(250*time.Millisecond, r.PollInterval*5)
	maxBackoff := max(5*time.Second, r.effectivePollMax()*2)
	backoff := base
	for {
		found := r.DrainSettlementsOnce(ctx) > 0
		if found {
			backoff = base
		}
		woken, cancelled := sleepOrWake(ctx, r.settleWakeCh, backoff)
		if cancelled {
			return
		}
		if woken || found {
			backoff = base
		} else {
			backoff = min(maxBackoff, backoff*2)
		}
	}
}

func (r *Runner) jobLockTTL() time.Duration {
	d := 30 * time.Second
	if r.Engine != nil && r.Engine.Cfg.LeaseTTL > 0 && r.Engine.Cfg.LeaseTTL*2 < d {
		d = max(500*time.Millisecond, r.Engine.Cfg.LeaseTTL*2)
	}
	return d
}

// DrainSettlementsOnce processes due items in settlement_outbox idempotently, returning the claimed count.
func (r *Runner) DrainSettlementsOnce(ctx context.Context) int {
	due, err := r.Engine.Store.ClaimDueSettlements(ctx, 20, r.jobLockTTL(), nowMs())
	if err != nil {
		return 0
	}
	for _, item := range due {
		if _, err := r.Engine.Store.SettleUsage(ctx, item, nowMs()); err != nil {
			attempts := item.Attempts + 1
			backoffMs := int64(1000) << min(attempts, 6)
			_ = r.Engine.Store.ScheduleSettlementRetry(ctx, item.RefID, attempts, nowMs()+backoffMs)
			continue
		}
		_ = r.Engine.Store.MarkSettlementDone(ctx, item.RefID, nowMs())
	}
	return len(due)
}

type nextTimerDueProvider interface {
	NextKnownTimerDueMs() int64
}

func (r *Runner) nextTimerSleep(backoff, maxBackoff time.Duration) time.Duration {
	now := nowMs()
	var earliest int64
	if local := r.nextLocalTimerMs.Load(); local > 0 {
		if local <= now {
			r.nextLocalTimerMs.CompareAndSwap(local, 0)
		} else {
			earliest = local
		}
	}
	if r.Engine != nil {
		if prov, ok := r.Engine.Store.(nextTimerDueProvider); ok {
			if storeDue := prov.NextKnownTimerDueMs(); storeDue > now && (earliest == 0 || storeDue < earliest) {
				earliest = storeDue
			}
		}
	}
	if earliest > now {
		untilDue := time.Until(time.UnixMilli(earliest)) + 5*time.Millisecond
		return min(maxBackoff, max(5*time.Millisecond, untilDue))
	}
	return min(maxBackoff, max(r.PollInterval, backoff))
}

func (r *Runner) jobLoop(ctx context.Context) {
	maxBackoff := r.effectivePollMax()
	backoff := r.PollInterval
	for {
		reconcileThreshold := max(int64(defaultReconcileIntervalMs), maxBackoff.Milliseconds())
		if nowMs()-r.lastReconcile.Load() >= reconcileThreshold {
			r.ReconcileOnce(ctx)
		}
		found := r.ProcessJobsOnce(ctx) > 0
		if found {
			backoff = r.PollInterval
		}
		waitDur := r.nextTimerSleep(backoff, maxBackoff)
		woken, cancelled := sleepOrWake(ctx, r.jobWakeCh, waitDur)
		if cancelled {
			return
		}
		if woken || found {
			backoff = r.PollInterval
		} else {
			backoff = min(maxBackoff, max(r.PollInterval, backoff)*2)
		}
	}
}

// ProcessJobsOnce claims and runs due background durable jobs (agent deletion, park timeouts,
// MCP task polling, cron/interval schedules, pending OpenRouter cost polling, and workflow wakeups),
// returning the number of jobs claimed.
func (r *Runner) ProcessJobsOnce(ctx context.Context) int {
	jobs, err := r.Engine.Store.ClaimJobs(ctx, r.WorkerID, 10, r.jobLockTTL(), nowMs())
	if err != nil {
		return 0
	}
	for _, j := range jobs {
		switch j.Kind {
		case "agent_deletion":
			var payload struct {
				TenantID string `json:"tenantId"`
				AgentID  string `json:"agentId"`
			}
			if err := json.Unmarshal(j.PayloadJSON, &payload); err != nil {
				_ = r.Engine.Store.FailJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, err.Error(), nowMs()+5000, true, nowMs())
				continue
			}
			if err := r.Engine.Store.CompleteAgentDeletion(ctx, payload.TenantID, payload.AgentID, nowMs()); err != nil {
				attempts := j.Attempts
				dead := attempts >= j.MaxAttempts
				_ = r.Engine.Store.FailJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, err.Error(), nowMs()+5000, dead, nowMs())
				continue
			}
			_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, nowMs())

		case "park_timeout":
			var payload struct {
				AgentID string `json:"agentId"`
				WaitID  string `json:"waitId"`
			}
			if err := json.Unmarshal(j.PayloadJSON, &payload); err != nil {
				_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, nowMs())
				continue
			}
			if exp, _, err := r.Engine.Store.ExpireParkedWait(ctx, payload.AgentID, payload.WaitID, nowMs()); err == nil && exp {
				r.Wake()
			}
			_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, nowMs())

		case "mcp_task_poll":
			r.handleMcpTaskPollJob(ctx, j)

		case "pending_cost_poll":
			r.handlePendingCostPollJob(ctx, j)

		case "schedule_fire":
			r.handleScheduleFireJob(ctx, j)

		case "workflow_wake":
			var payload struct {
				AgentID    string `json:"agentId"`
				WorkflowID string `json:"workflowId"`
			}
			if err := json.Unmarshal(j.PayloadJSON, &payload); err == nil && payload.AgentID != "" && payload.WorkflowID != "" {
				_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, nowMs())
				if r.OnWakeWorkflow != nil {
					wfAgent, wfID := payload.AgentID, payload.WorkflowID
					r.wg.Add(1)
					go func() {
						defer r.wg.Done()
						r.OnWakeWorkflow(ctx, wfAgent, wfID)
					}()
				}
			} else {
				_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, nowMs())
			}

		default:
			_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, nowMs())
		}
	}
	return len(jobs)
}

func (r *Runner) handlePendingCostPollJob(ctx context.Context, j model.DurableJob) {
	now := nowMs()
	var payload struct {
		TenantID string `json:"tenantId"`
		RefID    string `json:"refId"`
	}
	if err := json.Unmarshal(j.PayloadJSON, &payload); err != nil || payload.TenantID == "" || payload.RefID == "" {
		_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
		return
	}
	rec, err := r.Engine.Store.GetPendingCost(ctx, payload.TenantID, payload.RefID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
			return
		}
		_ = r.Engine.Store.FailJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, err.Error(), now+5000, false, now)
		return
	}
	if rec.GenerationID == nil || strings.TrimSpace(*rec.GenerationID) == "" {
		if rec.UnresolvedAt == nil {
			_ = r.Engine.Store.UpdatePendingCostAttempt(ctx, rec.TenantID, rec.RefID, rec.Attempts, "missing OpenRouter generation id", &now, now)
		}
		_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
		return
	}
	genURL := strings.TrimSpace(r.Engine.Cfg.OpenRouterGenerationURL)
	if genURL == "" && r.Engine.Cfg.OpenRouterBaseURL != "" {
		genURL = strings.TrimRight(r.Engine.Cfg.OpenRouterBaseURL, "/") + "/generation"
	}
	cost, retryable, gErr := llm.FetchOpenRouterGenerationCost(ctx, genURL, r.Engine.Cfg.OpenRouterAPIKey, *rec.GenerationID, nil)
	if gErr == nil && cost != nil {
		_, sErr := r.Engine.Store.SettleUsage(ctx, model.SettlementOutboxItem{
			RefID:        rec.RefID,
			TenantID:     rec.TenantID,
			AgentID:      rec.AgentID,
			AgentKey:     rec.AgentKey,
			Kind:         "run",
			Model:        rec.Model,
			InputTokens:  rec.InputTokens,
			OutputTokens: rec.OutputTokens,
			CacheRead:    rec.CacheReadTokens,
			VmMs:         rec.VmMs,
			AgentMs:      rec.AgentMs,
			CostUSD:      *cost,
			CostSource:   "openrouter",
			Note:         rec.Note,
			Actor:        rec.Actor,
			CreatedAt:    now,
		}, now)
		if sErr != nil {
			attempts := rec.Attempts + 1
			_ = r.Engine.Store.UpdatePendingCostAttempt(ctx, rec.TenantID, rec.RefID, attempts, sErr.Error(), nil, now)
			_ = r.Engine.Store.FailJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, sErr.Error(), now+5000, false, now)
			return
		}
		_ = r.Engine.Store.DeletePendingCost(ctx, rec.TenantID, rec.RefID)
		_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
		return
	}
	if ctx.Err() != nil {
		_ = r.Engine.Store.FailJobFenced(context.Background(), j.ID, r.WorkerID, j.ClaimSeq, "", now, false, now)
		return
	}
	attempts := rec.Attempts + 1
	var unresolvedAt *int64
	if attempts >= 7 || !retryable {
		unresolvedAt = &now
	}
	errText := ""
	if gErr != nil {
		errText = gErr.Error()
	}
	_ = r.Engine.Store.UpdatePendingCostAttempt(ctx, rec.TenantID, rec.RefID, attempts, errText, unresolvedAt, now)
	if !retryable || attempts >= j.MaxAttempts {
		_ = r.Engine.Store.FailJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, errText, now, true, now)
		return
	}
	baseMs := r.Engine.Cfg.PendingCostBaseDelayMs
	if baseMs <= 0 {
		baseMs = 2000
	}
	backoff := baseMs << min(attempts-1, 10)
	if backoff > 60*60*1000 {
		backoff = 60 * 60 * 1000
	}
	_ = r.Engine.Store.FailJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, errText, now+backoff, false, now)
}

func (r *Runner) handleScheduleFireJob(ctx context.Context, j model.DurableJob) {
	now := nowMs()
	var payload struct {
		AgentID    string `json:"agentId"`
		TenantID   string `json:"tenantId"`
		ScheduleID string `json:"scheduleId"`
		DueAt      int64  `json:"dueAt"`
	}
	if err := json.Unmarshal(j.PayloadJSON, &payload); err != nil {
		_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
		return
	}
	sched, err := r.Engine.Store.GetSchedule(ctx, payload.AgentID, payload.ScheduleID)
	if err != nil || !sched.Enabled {
		_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
		return
	}
	ag, err := r.Engine.Store.GetAgentByID(ctx, payload.AgentID)
	if err != nil {
		_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
		return
	}

	idempKey := "schedule:" + sched.ID + ":" + strconv.FormatInt(payload.DueAt, 10)
	runID := crypto.RandomID("run", 8)
	billModel := ag.Model
	if created, cErr := r.Engine.Store.CreateRun(ctx, model.RunRecord{
		ID:             runID,
		AgentID:        ag.ID,
		TenantID:       ag.TenantID,
		Actor:          "schedule:" + sched.ID,
		IdempotencyKey: &idempKey,
		Status:         model.RunStatusQueued,
		WhileRunning:   "queue",
		Prompt:         sched.Prompt,
		MaxSteps:       24,
		SpendLimitUSD:  &ag.SpendLimitUSD,
		KeyScope:       ag.KeyScope,
		BillingModel:   &billModel,
		AdmissionState: "admitted",
		Usage:          model.EmptyUsage(),
		StartedAt:      now,
	}); cErr == nil && created != nil {
		if ev, evErr := r.Engine.Store.AppendEvent(ctx, ag.ID, &created.ID, "run_queued", map[string]any{
			"runId":      created.ID,
			"scheduleId": sched.ID,
		}, now); evErr == nil && r.Engine.Broker != nil {
			r.Engine.Broker.Publish(ag.ID, ev)
		}
	}

	if sched.IntervalSeconds == nil && sched.CronExpr == nil {
		_ = r.Engine.Store.AdvanceSchedule(ctx, ag.ID, sched.ID, nil, true, now)
	} else {
		baseTs := max(now, payload.DueAt)
		if nextDue, err := schedule.ComputeNextDue(sched.IntervalSeconds, sched.CronExpr, nil, baseTs, sched.TimeZone); err == nil {
			_ = r.Engine.Store.AdvanceSchedule(ctx, ag.ID, sched.ID, &nextDue, false, now)
		} else {
			_ = r.Engine.Store.AdvanceSchedule(ctx, ag.ID, sched.ID, nil, true, now)
		}
	}
	_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
	r.Wake()
}

func (r *Runner) handleMcpTaskPollJob(ctx context.Context, j model.DurableJob) {
	now := nowMs()
	var payload struct {
		AgentID string `json:"agentId"`
		WaitID  string `json:"waitId"`
	}
	if err := json.Unmarshal(j.PayloadJSON, &payload); err != nil {
		_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
		return
	}
	wait, err := r.Engine.Store.GetParkedWait(ctx, payload.AgentID, payload.WaitID)
	if err != nil || (wait.State != "parked" && wait.State != "pending") {
		_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
		return
	}
	if wait.ExpiresAt > 0 && now >= wait.ExpiresAt {
		if exp, _, _ := r.Engine.Store.ExpireParkedWait(ctx, payload.AgentID, payload.WaitID, now); exp {
			r.Wake()
		}
		_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
		return
	}
	if r.Engine.Tools == nil || r.Engine.Tools.MCP == nil {
		_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
		return
	}
	ag, err := r.Engine.Store.GetAgentByID(ctx, payload.AgentID)
	if err != nil {
		_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
		return
	}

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
	for _, s := range ag.MCPServers {
		if s.Name == detail.McpTask.ServerName {
			spec = s
			break
		}
	}
	if spec.URL == "" {
		spec = model.McpServerSpec{Name: detail.McpTask.ServerName, URL: detail.McpTask.ServerURL}
	}

	tr, err := r.Engine.Tools.MCP.GetTask(ctx, ag, spec, detail.McpTask.SessionID, detail.McpTask.TaskID)
	if err != nil {
		if ctx.Err() != nil {
			// Worker shutting down: immediately unlock job so restarted worker picks it up without 30s lease delay.
			_ = r.Engine.Store.FailJobFenced(context.Background(), j.ID, r.WorkerID, j.ClaimSeq, "", now, false, now)
			return
		}
		attempts := j.Attempts
		backoff := int64(2000) << min(attempts, 6)
		if backoff > 5*60*1000 {
			backoff = 5 * 60 * 1000
		}
		_ = r.Engine.Store.FailJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, err.Error(), now+backoff, attempts >= j.MaxAttempts, now)
		return
	}

	switch tr.Status {
	case "completed":
		resJSON, _ := json.Marshal(tr.ResultText)
		_, _, _ = r.Engine.Store.DeliverParkedSignal(ctx, ag.ID, wait.ID, ag.TenantID, wait.RunID, model.ParkedSignalPayload{
			OK:     !tr.IsError,
			Result: resJSON,
			Error:  tr.ErrorMessage,
			At:     now,
		}, now)
		_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
		r.Wake()
	case "failed", "cancelled":
		msg := tr.ErrorMessage
		if msg == "" {
			msg = fmt.Sprintf("MCP task %s ended with status %s", tr.TaskID, tr.Status)
		}
		_, _, _ = r.Engine.Store.DeliverParkedSignal(ctx, ag.ID, wait.ID, ag.TenantID, wait.RunID, model.ParkedSignalPayload{
			OK:    false,
			Error: msg,
			At:    now,
		}, now)
		_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
		r.Wake()
	case "input_required":
		// Record pending input on ParkedWait and pause polling until caller resolves input via /inputs/:id.
		inputID := wait.InputID
		if inputID == "" || detail.McpTask.PendingInputKey != tr.InputKey {
			inputID = crypto.RandomID("inp", 8)
		}
		var prompt map[string]any
		if tr.InputRequest != nil {
			prompt = map[string]any{
				"mcpTask":     true,
				"tool":        wait.ToolName,
				"taskId":      tr.TaskID,
				"key":         tr.InputKey,
				"question":    tr.InputRequest.Message,
				"mode":        tr.InputRequest.Mode,
				"elicitation": tr.InputRequest,
			}
		} else {
			prompt = map[string]any{
				"mcpTask": true,
				"tool":    wait.ToolName,
				"taskId":  tr.TaskID,
				"key":     tr.InputKey,
			}
		}
		updatedDetail, _ := json.Marshal(map[string]any{
			"source": "mcp_task",
			"mcpTask": map[string]any{
				"serverName":      spec.Name,
				"serverUrl":       spec.URL,
				"remoteName":      detail.McpTask.RemoteName,
				"taskId":          tr.TaskID,
				"sessionId":       tr.SessionID,
				"status":          "input_required",
				"pollIntervalMs":  tr.PollIntervalMs,
				"pendingInputKey": tr.InputKey,
				"prompt":          prompt,
			},
		})
		_, _ = r.Engine.Store.UpdateParkedWait(ctx, ag.ID, wait.ID, func(w *model.ParkedWait) error {
			w.InputID = inputID
			w.Detail = updatedDetail
			w.UpdatedAt = now
			return nil
		})
		if wait.RunID != "" {
			rid := wait.RunID
			ev, _ := r.Engine.Store.AppendEvent(ctx, ag.ID, &rid, "input_required", map[string]any{
				"inputId":    inputID,
				"kind":       "question",
				"toolCallId": wait.ToolCallID,
				"prompt":     prompt,
				"expiresAt":  wait.ExpiresAt,
			}, now)
			r.Engine.publishEvent(ag.ID, ev)
		}
		_ = r.Engine.Store.CompleteJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, now)
	default:
		nextAt := now + tr.PollIntervalMs
		if tr.PollIntervalMs <= 0 {
			nextAt = now + detail.McpTask.PollIntervalMs
		}
		if nextAt <= now {
			nextAt = now + 50
		}
		_ = r.Engine.Store.FailJobFenced(ctx, j.ID, r.WorkerID, j.ClaimSeq, "", nextAt, false, now)
	}
}

// WaitForRun waits up to timeout for runID to settle into a terminal state or input_required.
func (r *Runner) WaitForRun(ctx context.Context, agentID, runID string, timeout time.Duration) (*model.RunRecord, error) {
	if timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}

	var ch <-chan model.AgentEventRecord
	if r.Engine.Broker != nil {
		var unsub func()
		ch, unsub = r.Engine.Broker.Subscribe(agentID)
		defer unsub()
	}
	r.Wake()

	ticker := time.NewTicker(40 * time.Millisecond)
	defer ticker.Stop()
	for {
		rec, err := r.Engine.Store.GetRun(ctx, agentID, runID)
		if err == nil && (rec.Status.IsTerminal() || rec.Status == model.RunStatusInputRequired) {
			return rec, nil
		}
		if err != nil && !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
			return nil, err
		}
		select {
		case <-ctx.Done():
			rec, gErr := r.Engine.Store.GetRun(context.Background(), agentID, runID)
			if gErr == nil {
				return rec, nil
			}
			return nil, ctx.Err()
		case <-ch:
		case <-ticker.C:
		}
	}
}
