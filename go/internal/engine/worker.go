package engine

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/model"
)

// Runner polls for runnable/recovered runs, due settlement outbox entries, and durable jobs.
type Runner struct {
	Engine            *Engine
	WorkerID          string
	PollInterval      time.Duration
	MaxConcurrentRuns int

	wakeCh chan struct{}

	mu       sync.Mutex
	inflight map[string]struct{}
	wg       sync.WaitGroup
}

// NewRunner creates a Runner for e.
func NewRunner(e *Engine, workerID string, pollInterval time.Duration) *Runner {
	if workerID == "" {
		workerID = crypto.RandomID("wrk", 6)
	}
	if pollInterval <= 0 {
		pollInterval = 100 * time.Millisecond
	}
	return &Runner{
		Engine:            e,
		WorkerID:          workerID,
		PollInterval:      pollInterval,
		MaxConcurrentRuns: 16,
		wakeCh:            make(chan struct{}, 1),
		inflight:          make(map[string]struct{}),
	}
}

// Wake hints the background loop to poll immediately without waiting for PollInterval.
func (r *Runner) Wake() {
	select {
	case r.wakeCh <- struct{}{}:
	default:
	}
}

// Start runs the background polling loops until ctx is cancelled, waiting for in-flight runs when WaitShutdown is called.
func (r *Runner) Start(ctx context.Context) {
	go r.runLoop(ctx)
	go r.settlementLoop(ctx)
	go r.jobLoop(ctx)
}

// WaitShutdown blocks until all spawned in-flight run goroutines exit.
func (r *Runner) WaitShutdown() {
	r.wg.Wait()
}

func (r *Runner) runLoop(ctx context.Context) {
	ticker := time.NewTicker(r.PollInterval)
	defer ticker.Stop()
	for {
		r.DispatchOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-r.wakeCh:
		case <-ticker.C:
		}
	}
}

// DispatchOnce claims runnable runs and launches non-duplicate goroutines for each.
func (r *Runner) DispatchOnce(ctx context.Context) {
	r.mu.Lock()
	active := len(r.inflight)
	r.mu.Unlock()
	if active >= r.MaxConcurrentRuns {
		return
	}
	claims, err := r.Engine.Store.ClaimRunnableRuns(ctx, r.MaxConcurrentRuns-active, nowMs())
	if err != nil {
		return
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
}

func (r *Runner) settlementLoop(ctx context.Context) {
	ticker := time.NewTicker(max(200*time.Millisecond, r.PollInterval*5))
	defer ticker.Stop()
	for {
		r.DrainSettlementsOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// DrainSettlementsOnce processes due items in settlement_outbox idempotently.
func (r *Runner) DrainSettlementsOnce(ctx context.Context) {
	due, err := r.Engine.Store.ClaimDueSettlements(ctx, 20, 30*time.Second, nowMs())
	if err != nil {
		return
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
}

func (r *Runner) jobLoop(ctx context.Context) {
	ticker := time.NewTicker(max(200*time.Millisecond, r.PollInterval*5))
	defer ticker.Stop()
	for {
		r.ProcessJobsOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// ProcessJobsOnce claims and runs due background durable jobs (e.g. async agent deletion).
func (r *Runner) ProcessJobsOnce(ctx context.Context) {
	jobs, err := r.Engine.Store.ClaimJobs(ctx, r.WorkerID, 10, 30*time.Second, nowMs())
	if err != nil {
		return
	}
	for _, j := range jobs {
		switch j.Kind {
		case "agent_deletion":
			var payload struct {
				TenantID string `json:"tenantId"`
				AgentID  string `json:"agentId"`
			}
			if err := json.Unmarshal(j.PayloadJSON, &payload); err != nil {
				_ = r.Engine.Store.FailJob(ctx, j.ID, err.Error(), nowMs()+5000, true, nowMs())
				continue
			}
			if err := r.Engine.Store.CompleteAgentDeletion(ctx, payload.TenantID, payload.AgentID, nowMs()); err != nil {
				attempts := j.Attempts + 1
				dead := attempts >= j.MaxAttempts
				_ = r.Engine.Store.FailJob(ctx, j.ID, err.Error(), nowMs()+5000, dead, nowMs())
				continue
			}
			_ = r.Engine.Store.CompleteJob(ctx, j.ID, nowMs())
		default:
			_ = r.Engine.Store.CompleteJob(ctx, j.ID, nowMs())
		}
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
