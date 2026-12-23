package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

func recordPendingCostWithRetry(ctx context.Context, st store.Store, rec model.PendingCostRecord, baseDelayMs int64) error {
	var lastErr error
	backoffs := []time.Duration{50 * time.Millisecond, 150 * time.Millisecond}
	for attempt := 0; attempt < 3; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		_, err := st.RecordPendingCost(ctx, rec, baseDelayMs)
		if err == nil {
			return nil
		}
		lastErr = err
		if attempt < len(backoffs) {
			t := time.NewTimer(backoffs[attempt])
			select {
			case <-ctx.Done():
				t.Stop()
				return ctx.Err()
			case <-t.C:
			}
		}
	}
	return lastErr
}

const crashStrikeWindowMs = 10 * 60 * 1000

// Engine executes durable, lease-fenced agent runs.
type Engine struct {
	Store                store.Store
	Blobs                store.ObjectStore
	LLM                  llm.Client
	Tools                *Registry
	Broker               *events.Broker
	Cfg                  config.Config
	OpenRouterPrices     *llm.OpenRouterPriceTable
	OnSettlementEnqueued func()
	OnJobEnqueued        func()
}

func (e *Engine) blobStore() store.ObjectStore {
	if e != nil && e.Blobs != nil {
		return e.Blobs
	}
	type objectStorer interface {
		ObjectStore() store.ObjectStore
	}
	if e != nil {
		if os, ok := e.Store.(objectStorer); ok {
			return os.ObjectStore()
		}
	}
	return nil
}

func (e *Engine) blobSpillBytes() int {
	if e != nil && e.Cfg.BlobSpillBytes > 0 {
		return e.Cfg.BlobSpillBytes
	}
	return defaultBlobSpillBytes
}

func (e *Engine) toolOutputMaxBytes() int {
	if e != nil && e.Cfg.ToolOutputMaxBytes > 0 {
		return e.Cfg.ToolOutputMaxBytes
	}
	return defaultToolOutputMaxBytes
}

func (e *Engine) rehydrateOpts(tenantID string) RehydrateOptions {
	if e == nil {
		return RehydrateOptions{TenantID: tenantID}
	}
	return RehydrateOptions{
		TenantID:          tenantID,
		ActiveImageWindow: e.Cfg.ActiveImageWindow,
		HasImageWindow:    e.Cfg.ActiveImageWindow > 0,
		MaxRehydrateBytes: e.Cfg.MaxRehydrateBytes,
		RecentTextWindow:  defaultRecentTextWindow,
	}
}

func (e *Engine) prepareToolResultForCommit(ctx context.Context, ag *model.AgentConfig, rawText string, atts []model.RunAttachment) (string, *model.BlobRef, []model.BlobRef, error) {
	cappedText, truncated := CapToolOutput(rawText, e.toolOutputMaxBytes())
	blobs := e.blobStore()
	if blobs == nil {
		return cappedText, nil, nil, nil
	}
	tenantID := ""
	agentID := ""
	if ag != nil {
		tenantID = ag.TenantID
		agentID = ag.ID
	}
	maxInline := e.Cfg.MaxRequestBodyBytes
	if maxInline <= 0 {
		maxInline = 8 * 1024 * 1024
	}
	var attRefs []model.BlobRef
	for _, a := range atts {
		ref, sErr := SpillAttachment(ctx, blobs, tenantID, agentID, a, maxInline)
		if sErr != nil {
			return "", nil, nil, sErr
		}
		attRefs = append(attRefs, ref)
	}
	storedText, textRef, err := SpillTextIfLarge(ctx, blobs, tenantID, agentID, cappedText, e.blobSpillBytes(), truncated)
	if err != nil {
		return "", nil, nil, err
	}
	return storedText, textRef, attRefs, nil
}

func (e *Engine) notifySettlementEnqueued() {
	if e != nil && e.OnSettlementEnqueued != nil {
		e.OnSettlementEnqueued()
	}
}

func (e *Engine) notifyJobEnqueued() {
	if e != nil && e.OnJobEnqueued != nil {
		e.OnJobEnqueued()
	}
}

func (e *Engine) priceTable() *llm.OpenRouterPriceTable {
	return e.OpenRouterPrices
}

func (e *Engine) isPlatformBilled(ctx context.Context, ag *model.AgentConfig, run *model.RunRecord, concreteModel string) bool {
	ref, err := llm.ParseModelRef(concreteModel, e.Cfg.DefaultModel)
	if err != nil || ref.IsMock {
		return false
	}
	scope := "default"
	if run != nil && run.KeyScope != nil && strings.TrimSpace(*run.KeyScope) != "" {
		scope = strings.TrimSpace(*run.KeyScope)
	} else if ag != nil && ag.KeyScope != nil && strings.TrimSpace(*ag.KeyScope) != "" {
		scope = strings.TrimSpace(*ag.KeyScope)
	}
	if e.Store != nil && ag != nil && ag.TenantID != "" {
		for _, cand := range ref.Candidates {
			if _, gErr := e.Store.GetProviderKey(ctx, ag.TenantID, scope, cand); gErr == nil {
				return false
			}
		}
	}
	return true
}

func (e *Engine) modelContextWindow(ctx context.Context, ag *model.AgentConfig, run *model.RunRecord, concreteModel string) int {
	var declared map[string]model.DeclaredModelSpec
	if ref, err := llm.ParseModelRef(concreteModel, e.Cfg.DefaultModel); err == nil && !ref.IsMock && e.Store != nil && ag != nil && ag.TenantID != "" {
		scope := "default"
		if run != nil && run.KeyScope != nil && strings.TrimSpace(*run.KeyScope) != "" {
			scope = strings.TrimSpace(*run.KeyScope)
		} else if ag.KeyScope != nil && strings.TrimSpace(*ag.KeyScope) != "" {
			scope = strings.TrimSpace(*ag.KeyScope)
		}
		for _, cand := range ref.Candidates {
			if pk, gErr := e.Store.GetProviderKey(ctx, ag.TenantID, scope, cand); gErr == nil && strings.TrimSpace(pk.ModelsJSON) != "" {
				var parsed map[string]model.DeclaredModelSpec
				if json.Unmarshal([]byte(pk.ModelsJSON), &parsed) == nil && len(parsed) > 0 {
					declared = parsed
					break
				}
			}
		}
	}
	return llm.LookupModelContextWindow(concreteModel, e.Cfg.DefaultModel, declared)
}

func startLeaseRenewer(parentCtx context.Context, st store.Store, lease model.AgentLease, leaseTTL, renewEvery time.Duration, runID string, slotTTL time.Duration) (context.Context, context.CancelFunc, <-chan struct{}) {
	if leaseTTL <= 0 {
		leaseTTL = 15 * time.Second
	}
	if renewEvery <= 0 {
		renewEvery = max(25*time.Millisecond, leaseTTL/3)
	}
	if slotTTL <= 0 {
		slotTTL = 10 * time.Minute
	}
	safetyMargin := min(1*time.Second, max(70*time.Millisecond, leaseTTL/8))
	maxCallTimeout := min(max(25*time.Millisecond, leaseTTL/3), 5*time.Second)
	retryEvery := min(renewEvery, max(15*time.Millisecond, leaseTTL/8))

	nextWait := func(expMs int64) time.Duration {
		untilDeadline := time.Until(time.UnixMilli(expMs - safetyMargin.Milliseconds()))
		if untilDeadline <= 0 {
			return 0
		}
		return max(10*time.Millisecond, min(renewEvery, untilDeadline/3))
	}

	runCtx, cancelRun := context.WithCancel(parentCtx)
	var expiresAtMs atomic.Int64
	exp := lease.ExpiresAt
	if exp <= 0 {
		exp = nowMs() + leaseTTL.Milliseconds()
	}
	expiresAtMs.Store(exp)

	var wdWg sync.WaitGroup
	wdWg.Add(1)
	go func() {
		defer wdWg.Done()
		for {
			deadlineMs := expiresAtMs.Load() - safetyMargin.Milliseconds()
			remaining := time.Until(time.UnixMilli(deadlineMs))
			if remaining <= 0 {
				cancelRun()
				return
			}
			t := time.NewTimer(remaining)
			select {
			case <-runCtx.Done():
				t.Stop()
				return
			case <-t.C:
			}
			// Re-check in case a renewal landed just as the timer fired.
			if nowMs() >= expiresAtMs.Load()-safetyMargin.Milliseconds() {
				cancelRun()
				return
			}
		}
	}()

	done := make(chan struct{})
	go func() {
		defer func() {
			cancelRun()
			wdWg.Wait()
			close(done)
		}()
		curLease := lease
		waitDur := nextWait(exp)
		for {
			if waitDur > 0 {
				timer := time.NewTimer(waitDur)
				select {
				case <-runCtx.Done():
					timer.Stop()
					return
				case <-timer.C:
				}
			} else if runCtx.Err() != nil {
				return
			}
			now := nowMs()
			remainingMs := curLease.ExpiresAt - safetyMargin.Milliseconds() - now
			if remainingMs <= 0 {
				cancelRun()
				return
			}
			callTimeout := min(maxCallTimeout, time.Duration(remainingMs)*time.Millisecond)
			callCtx, callCancel := context.WithTimeout(runCtx, callTimeout)
			nextLease, rErr := st.RenewAgentLease(callCtx, curLease, leaseTTL, now)
			callCancel()
			if rErr != nil {
				if errors.Is(rErr, store.ErrLeaseLost) {
					cancelRun()
					return
				}
				// Transient/timeout renewal failure: retry rapidly until close to expiry, then abort.
				if errors.Is(rErr, context.DeadlineExceeded) && nowMs()+15 < curLease.ExpiresAt-safetyMargin.Milliseconds() {
					waitDur = 5 * time.Millisecond
					continue
				}
				if nowMs()+retryEvery.Milliseconds() >= curLease.ExpiresAt-safetyMargin.Milliseconds() {
					cancelRun()
					return
				}
				waitDur = retryEvery
				continue
			}
			curLease = nextLease
			expiresAtMs.Store(curLease.ExpiresAt)
			waitDur = nextWait(curLease.ExpiresAt)
			if runID != "" {
				slotRem := curLease.ExpiresAt - safetyMargin.Milliseconds() - nowMs()
				if slotRem > 0 {
					slotCtx, slotCancel := context.WithTimeout(runCtx, min(maxCallTimeout, time.Duration(slotRem)*time.Millisecond))
					_ = st.RenewSlot(slotCtx, runID, slotTTL, now)
					slotCancel()
				}
			}
		}
	}()
	return runCtx, cancelRun, done
}

func (e *Engine) appendFencedEvent(ctx context.Context, lease model.AgentLease, runID *string, typ string, data map[string]any, now int64) error {
	ev, err := e.Store.AppendEventFenced(ctx, lease, runID, typ, data, now)
	if err != nil {
		return err
	}
	e.publishEvent(lease.AgentID, ev)
	return nil
}

func nowMs() int64 {
	return time.Now().UnixMilli()
}

// ExecuteRun acquires a single-writer agent lease, recovers any crashed turn/tool steps,
// and drives the run until completion, input parking, cancellation, or failure.
func (e *Engine) ExecuteRun(ctx context.Context, agentID, runID, ownerID string) error {
	run, err := e.Store.GetRun(ctx, agentID, runID)
	if err != nil {
		return err
	}
	if run.Status.IsTerminal() || run.Status == model.RunStatusInputRequired {
		return nil
	}

	ag, err := e.Store.GetAgentByID(ctx, agentID)
	if err != nil {
		return err
	}
	ten, err := e.Store.GetTenant(ctx, ag.TenantID)
	if err != nil {
		return err
	}

	leaseTTL := e.Cfg.LeaseTTL
	if leaseTTL <= 0 {
		leaseTTL = 15 * time.Second
	}
	renewEvery := e.Cfg.LeaseRenewInterval
	if renewEvery <= 0 {
		renewEvery = leaseTTL / 3
	}

	lease, err := e.Store.AcquireAgentLease(ctx, agentID, ownerID, leaseTTL, nowMs())
	if err != nil {
		return err
	}

	slotTTL := 10 * time.Minute
	if leaseTTL > 0 && leaseTTL*4 < slotTTL {
		slotTTL = max(2*time.Second, leaseTTL*4)
	}
	runCtx, cancelRun, renewDone := startLeaseRenewer(ctx, e.Store, lease, leaseTTL, renewEvery, runID, slotTTL)
	var releaseOnce sync.Once
	releaseLease := func() {
		releaseOnce.Do(func() {
			cancelRun()
			<-renewDone
			relCtx, relCancel := context.WithTimeout(context.Background(), min(5*time.Second, max(time.Second, leaseTTL)))
			defer relCancel()
			_ = e.Store.ReleaseAgentLease(relCtx, lease)
		})
	}
	defer releaseLease()

	// Re-read authoritative run state AFTER AcquireAgentLease.
	run, err = e.Store.GetRun(runCtx, agentID, runID)
	if err != nil {
		return err
	}
	if run.Status.IsTerminal() || run.Status == model.RunStatusInputRequired {
		return nil
	}

	concreteModel := llm.ConcreteModelID(ag.Model, e.Cfg.DefaultModel)
	billingModel := concreteModel
	if run.BillingModel != nil && *run.BillingModel != "" {
		billingModel = *run.BillingModel
	} else if ten.DefaultModel != nil && ag.FollowsDefault {
		concreteModel = llm.ConcreteModelID(*ten.DefaultModel, e.Cfg.DefaultModel)
		billingModel = concreteModel
	}

	accUsage := run.Usage
	segStartedAt := nowMs()

	if run.Status == model.RunStatusRunning {
		// The final turn and terminal state are separate fenced writes. Never
		// ask the model for another turn after it has already finished.
		if run.FinalTurnCommitted {
			return e.completeRun(runCtx, lease, ag, run, billingModel, releaseLease)
		}
		if run.ActiveParkID != nil && *run.ActiveParkID != "" {
			resumed, pErr := e.resumeFromParkedWait(runCtx, lease, ag, run, &accUsage, releaseLease)
			if pErr != nil {
				return pErr
			}
			if !resumed {
				return nil
			}
			segStartedAt = nowMs()
			run, err = e.Store.GetRun(runCtx, agentID, runID)
			if err != nil {
				return err
			}
		} else {
			strikes, err := e.Store.BumpAgentCrashStrikesFenced(runCtx, lease, crashStrikeWindowMs, nowMs())
			if err != nil {
				return err
			}
			if strikes >= 3 {
				return e.failRunTerminal(runCtx, lease, ag, run, &accUsage, segStartedAt, "recovery_crash_loop",
					"Agent aborted after 3 consecutive crashes during run recovery", "", false, releaseLease)
			}
			if err := e.recoverInflightSteps(runCtx, lease, ag, runID); err != nil {
				return err
			}
			if err := e.appendFencedEvent(runCtx, lease, &runID, "run_resumed", map[string]any{"runId": runID, "strikes": strikes}, nowMs()); err != nil {
				return err
			}
		}
	}

	if run.Status == model.RunStatusQueued {
		if err := e.Store.AcquireSlot(runCtx, ten.ID, runID, ag.ID, slotTTL, nowMs()); err != nil {
			var ae *apierr.Error
			if errors.As(err, &ae) {
				if ae.Code == "concurrency_limit_exceeded" {
					// Tenant concurrency slots full: leave run durably queued until a slot frees.
					return nil
				}
				return e.failRunTerminal(runCtx, lease, ag, run, &accUsage, segStartedAt, ae.Code, ae.Message, "", false, releaseLease)
			}
			return err
		}
		_, ev, err := e.Store.BeginRunFenced(runCtx, lease, runID, run.Prompt, billingModel, nowMs())
		if err != nil {
			return err
		}
		if ev != nil {
			e.publishEvent(ag.ID, *ev)
		}
		_ = e.Store.MarkFirstAPIKeyRun(runCtx, ten.ID, nowMs())
	}

	maxSteps := run.MaxSteps
	if maxSteps <= 0 {
		maxSteps = 24
	}
	spendLimit := ag.SpendLimitUSD
	if run.SpendLimitUSD != nil {
		spendLimit = *run.SpendLimitUSD
	}

	// Reload steps to derive step_index monotonic counter & check completed turns.
	allSteps, err := e.Store.ListRunSteps(runCtx, runID)
	if err != nil {
		return err
	}
	nextStepIdx := 0
	modelTurnsDone := 0
	for _, st := range allSteps {
		if st.StepIndex >= nextStepIdx {
			nextStepIdx = st.StepIndex + 1
		}
		if st.Kind == "model_call" && st.Status == "completed" {
			modelTurnsDone++
		}
	}

	for {
		if runCtx.Err() != nil {
			return runCtx.Err()
		}
		latestRun, err := e.Store.GetRun(runCtx, agentID, runID)
		if err != nil {
			return err
		}
		if latestRun.Status.IsTerminal() || latestRun.Status == model.RunStatusInputRequired {
			return nil
		}

		// Execute any pending tool_call steps before next model call.
		steps, err := e.Store.ListRunSteps(runCtx, runID)
		if err != nil {
			return err
		}
		var pendingTools []model.RunStep
		for _, st := range steps {
			if st.Kind == "tool_call" && st.Status == "pending" {
				pendingTools = append(pendingTools, st)
			}
		}
		for _, toolStep := range pendingTools {
			parked, err := e.executeToolStep(runCtx, lease, ag, latestRun, &accUsage, &segStartedAt, toolStep)
			if err != nil {
				return err
			}
			if parked {
				return nil
			}
		}

		// Drain mid-run steer messages at postTools boundary.
		steers, err := e.Store.DrainSteersFenced(runCtx, lease, runID, nowMs())
		if err != nil {
			return err
		}
		if len(steers) > 0 {
			if err := e.appendFencedEvent(runCtx, lease, &runID, "steer_applied", map[string]any{
				"runId": runID,
				"count": len(steers),
			}, nowMs()); err != nil {
				return err
			}
		}

		// Real-spend spendLimitUsd check (AGENTS.md: never block before real spend arrives).
		if spendLimit > 0 && accUsage.CostUSD > 0 && accUsage.CostUSD >= spendLimit {
			return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt,
				"spend_limit_exceeded",
				fmt.Sprintf("Run spend limit reached ($%.6f >= $%.6f)", accUsage.CostUSD, spendLimit),
				"", false, releaseLease)
		}

		if modelTurnsDone >= maxSteps {
			return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt,
				"max_steps_exceeded",
				fmt.Sprintf("Exceeded maximum turns (%d)", maxSteps),
				"", false, releaseLease)
		}

		entries, err := e.Store.ListActiveAgentEntries(runCtx, ag.ID)
		if err != nil {
			return err
		}
		sysPrompt, llmMsgs, rErr := BuildContextWithRehydration(runCtx, e.blobStore(), ag.Instructions, entries, e.rehydrateOpts(ag.TenantID))
		if rErr != nil {
			if errors.Is(rErr, store.ErrObjectNotFound) || errors.Is(rErr, ErrInvalidBlobRef) {
				return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt,
					"internal_error", rErr.Error(), "", false, releaseLease)
			}
			return rErr
		}
		toolSchemas := e.Tools.BuildSchemas(runCtx, ag)

		if e.isPlatformBilled(runCtx, ag, latestRun, concreteModel) {
			if pend, pErr := e.Store.HasUnresolvedPendingCost(runCtx, ag.TenantID, billingModel); pErr == nil && pend != nil {
				return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt,
					"model_cost_unresolved",
					fmt.Sprintf("Model '%s' is temporarily suspended because prior charge '%s' could not be resolved", concreteModel, pend.RefID),
					"", false, releaseLease)
			}
			if llm.ModelPriceStatus(concreteModel, e.Cfg.DefaultModel, e.priceTable()) == "unknown" {
				return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt,
					"model_price_unknown",
					fmt.Sprintf("Model '%s' has no known price", concreteModel),
					"", false, releaseLease)
			}
		}

		ctxWin := e.modelContextWindow(runCtx, ag, latestRun, concreteModel)
		thresholdTok := autoCompactThresholdTokens(e.Cfg, ag, ctxWin)
		estTokens := EstimateContextTokens(sysPrompt, llmMsgs, toolSchemas)
		estBytes := EstimateContextBytes(sysPrompt, llmMsgs, toolSchemas)
		needsCompact := !e.Cfg.AutoCompactDisabled &&
			((thresholdTok > 0 && estTokens > thresholdTok) || (e.Cfg.AutoCompactMaxBytes > 0 && estBytes > e.Cfg.AutoCompactMaxBytes))
		if needsCompact && e.LLM != nil {
			keyScopeCompact := derefStr(ag.KeyScope)
			if latestRun.KeyScope != nil {
				keyScopeCompact = *latestRun.KeyScope
			}
			_, compEv, cErr := e.compactHistoryWithLease(runCtx, ag, lease, concreteModel, keyScopeCompact, "", nowMs(), &runID)
			if cErr != nil {
				var ae *apierr.Error
				if errors.As(cErr, &ae) {
					return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt,
						ae.Code, ae.Message, ae.ProviderError, false, releaseLease)
				}
				if errors.Is(cErr, store.ErrObjectNotFound) || errors.Is(cErr, ErrInvalidBlobRef) {
					return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt,
						"internal_error", cErr.Error(), "", false, releaseLease)
				}
				return cErr
			}
			if compEv != nil {
				e.publishEvent(ag.ID, *compEv)
			}
			entries, err = e.Store.ListActiveAgentEntries(runCtx, ag.ID)
			if err != nil {
				return err
			}
			sysPrompt, llmMsgs, rErr = BuildContextWithRehydration(runCtx, e.blobStore(), ag.Instructions, entries, e.rehydrateOpts(ag.TenantID))
			if rErr != nil {
				if errors.Is(rErr, store.ErrObjectNotFound) || errors.Is(rErr, ErrInvalidBlobRef) {
					return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt,
						"internal_error", rErr.Error(), "", false, releaseLease)
				}
				return rErr
			}
			estTokens = EstimateContextTokens(sysPrompt, llmMsgs, toolSchemas)
			estBytes = EstimateContextBytes(sysPrompt, llmMsgs, toolSchemas)
			if (thresholdTok > 0 && estTokens > thresholdTok) || (e.Cfg.AutoCompactMaxBytes > 0 && estBytes > e.Cfg.AutoCompactMaxBytes) {
				return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt,
					"context_too_large",
					fmt.Sprintf("Active context (%d est tokens, %d bytes) exceeds compaction threshold (%d tokens) even after compaction",
						estTokens, estBytes, thresholdTok),
					"", false, releaseLease)
			}
		}

		modelStepID := crypto.RandomID("stp", 8)
		stepNow := nowMs()
		modelStep := model.RunStep{
			ID:           modelStepID,
			RunID:        runID,
			AgentID:      ag.ID,
			StepIndex:    nextStepIdx,
			Kind:         "model_call",
			Status:       "running",
			ReplayPolicy: "safe",
			Attempts:     1,
			CreatedAt:    stepNow,
			UpdatedAt:    stepNow,
		}
		nextStepIdx++
		if err := e.Store.CreateRunStepFenced(runCtx, lease, modelStep); err != nil {
			return err
		}

		keyScope := ""
		if latestRun.KeyScope != nil {
			keyScope = *latestRun.KeyScope
		} else if ag.KeyScope != nil {
			keyScope = *ag.KeyScope
		}

		resp, lErr := e.LLM.Stream(runCtx, llm.Request{
			TenantID:      ag.TenantID,
			Model:         concreteModel,
			KeyScope:      keyScope,
			SystemPrompt:  sysPrompt,
			Messages:      llmMsgs,
			Tools:         toolSchemas,
			ThinkingLevel: ag.ThinkingLevel,
			OutputSchema:  latestRun.OutputSchema,
		}, func(se llm.StreamEvent) {
			if se.Type == "text_delta" && se.Delta != "" && runCtx.Err() == nil {
				e.publishEvent(ag.ID, model.AgentEventRecord{
					Seq:       0,
					RunID:     &runID,
					Type:      "text_delta",
					Data:      map[string]any{"runId": runID, "delta": se.Delta},
					CreatedAt: nowMs(),
				})
			}
		})
		if lErr != nil {
			if runCtx.Err() != nil {
				return runCtx.Err()
			}
			modelStep.Status = "failed"
			modelStep.ErrorText = lErr.Error()
			modelStep.UpdatedAt = nowMs()
			_ = e.Store.UpdateRunStepFenced(context.Background(), lease, modelStep)

			code := "model_error"
			provErr := ""
			var ae *apierr.Error
			if errors.As(lErr, &ae) {
				code = ae.Code
				provErr = ae.ProviderError
			}
			hasPartialUsage := strings.TrimSpace(resp.Usage.GenerationID) != "" ||
				resp.Usage.InputTokens > 0 ||
				resp.Usage.OutputTokens > 0 ||
				(resp.Usage.BilledCostUSD != nil && *resp.Usage.BilledCostUSD > 0)
			if hasPartialUsage {
				rc := llm.ResolveResponseCost(concreteModel, e.Cfg.DefaultModel, resp, e.priceTable())
				accUsage.InputTokens += resp.Usage.InputTokens
				accUsage.OutputTokens += resp.Usage.OutputTokens
				accUsage.CacheReadTokens += resp.Usage.CacheReadTokens
				accUsage.CacheWriteTokens += resp.Usage.CacheWriteTokens
				accUsage.BYOK = resp.BYOK
				if rc.Pending {
					nowPend := nowMs()
					var unresPtr *int64
					if rc.GenerationID == nil || *rc.GenerationID == "" {
						unresPtr = &nowPend
					}
					failedTurn := modelTurnsDone + 1
					if pErr := recordPendingCostWithRetry(runCtx, e.Store, model.PendingCostRecord{
						RefID:           fmt.Sprintf("run:%s:turn:%d", runID, failedTurn),
						TenantID:        ag.TenantID,
						AgentID:         ag.ID,
						AgentKey:        ag.Key,
						RunID:           runID,
						Model:           billingModel,
						GenerationID:    rc.GenerationID,
						Actor:           latestRun.Actor,
						InputTokens:     resp.Usage.InputTokens,
						OutputTokens:    resp.Usage.OutputTokens,
						CacheReadTokens: resp.Usage.CacheReadTokens,
						Note:            fmt.Sprintf("Run %s turn %d pending OpenRouter cost (%s)", runID, failedTurn, code),
						CreatedAt:       nowPend,
						UpdatedAt:       nowPend,
						UnresolvedAt:    unresPtr,
					}, e.Cfg.PendingCostBaseDelayMs); pErr != nil {
						return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt,
							"settlement_failed", fmt.Sprintf("Failed to record pending model cost after %s: %v", code, pErr), provErr, false, releaseLease)
					}
					e.notifyJobEnqueued()
				} else if rc.CostUSD > 0 {
					accUsage.CostUSD = model.RoundUSD(accUsage.CostUSD + rc.CostUSD)
					accUsage.CostSource = llm.MergeCostSource(accUsage.CostSource, rc.CostSource)
				}
			}
			return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt, code, lErr.Error(), provErr, false, releaseLease)
		}

		modelTurnsDone++
		rc := llm.ResolveResponseCost(concreteModel, e.Cfg.DefaultModel, resp, e.priceTable())
		accUsage.InputTokens += resp.Usage.InputTokens
		accUsage.OutputTokens += resp.Usage.OutputTokens
		accUsage.CacheReadTokens += resp.Usage.CacheReadTokens
		accUsage.CacheWriteTokens += resp.Usage.CacheWriteTokens
		accUsage.BYOK = resp.BYOK
		accUsage.AgentMs += nowMs() - segStartedAt
		segStartedAt = nowMs()

		if rc.Pending {
			nowPend := nowMs()
			var unresPtr *int64
			if rc.GenerationID == nil || *rc.GenerationID == "" {
				unresPtr = &nowPend
			}
			if pErr := recordPendingCostWithRetry(runCtx, e.Store, model.PendingCostRecord{
				RefID:           fmt.Sprintf("run:%s:turn:%d", runID, modelTurnsDone),
				TenantID:        ag.TenantID,
				AgentID:         ag.ID,
				AgentKey:        ag.Key,
				RunID:           runID,
				Model:           billingModel,
				GenerationID:    rc.GenerationID,
				Actor:           latestRun.Actor,
				InputTokens:     resp.Usage.InputTokens,
				OutputTokens:    resp.Usage.OutputTokens,
				CacheReadTokens: resp.Usage.CacheReadTokens,
				Note:            fmt.Sprintf("Run %s turn %d pending OpenRouter cost", runID, modelTurnsDone),
				CreatedAt:       nowPend,
				UpdatedAt:       nowPend,
				UnresolvedAt:    unresPtr,
			}, e.Cfg.PendingCostBaseDelayMs); pErr != nil {
				return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt,
					"settlement_failed", fmt.Sprintf("Failed to record pending model cost: %v", pErr), "", false, releaseLease)
			}
			e.notifyJobEnqueued()
		} else if rc.Unknown && !resp.BYOK {
			return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt,
				"model_price_unknown", fmt.Sprintf("Model '%s' has no known price", concreteModel), "", false, releaseLease)
		} else {
			accUsage.CostUSD = model.RoundUSD(accUsage.CostUSD + rc.CostUSD)
			accUsage.CostSource = llm.MergeCostSource(accUsage.CostSource, rc.CostSource)
		}

		modelTCs := make([]model.ToolCallInvocation, 0, len(resp.ToolCalls))
		newPendingSteps := make([]model.RunStep, 0, len(resp.ToolCalls))
		stepTs := nowMs()
		for _, tc := range resp.ToolCalls {
			argsRaw := []byte(tc.ArgumentsJSON)
			if len(argsRaw) == 0 && len(tc.Args) > 0 {
				argsRaw, _ = json.Marshal(tc.Args)
			}
			if len(argsRaw) == 0 {
				argsRaw = []byte("{}")
			}
			argsStr := tc.ArgumentsJSON
			if argsStr == "" {
				argsStr = string(argsRaw)
			}
			modelTCs = append(modelTCs, model.ToolCallInvocation{
				ID:            tc.ID,
				Name:          tc.Name,
				ArgumentsJSON: argsStr,
				Args:          tc.Args,
			})
			newPendingSteps = append(newPendingSteps, model.RunStep{
				ID:           crypto.RandomID("stp", 8),
				RunID:        runID,
				AgentID:      ag.ID,
				StepIndex:    nextStepIdx,
				Kind:         "tool_call",
				ToolCallID:   tc.ID,
				ToolName:     tc.Name,
				ArgsJSON:     argsRaw,
				Status:       "pending",
				ReplayPolicy: e.Tools.ReplayPolicy(ag, tc.Name),
				CreatedAt:    stepTs,
				UpdatedAt:    stepTs,
			})
			nextStepIdx++
		}

		if _, err := e.Store.CommitModelTurnFenced(runCtx, lease, store.CommitModelTurnParams{
			RunID:         runID,
			StepID:        modelStepID,
			AssistantText: resp.Text,
			ToolCalls:     modelTCs,
			StopReason:    resp.StopReason,
			ErrorMessage:  resp.ErrorMessage,
			Usage:         accUsage,
			PendingTools:  newPendingSteps,
			Now:           nowMs(),
		}); err != nil {
			return err
		}

		if len(newPendingSteps) > 0 {
			// Check runaway spend (~2x limit) before embarking on another tool wave.
			if spendLimit > 0 && accUsage.CostUSD >= 2*spendLimit {
				return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt,
					"spend_limit_exceeded",
					fmt.Sprintf("Run spend exceeded 2x limit ($%.6f >= $%.6f)", accUsage.CostUSD, 2*spendLimit),
					"", false, releaseLease)
			}
			continue
		}

		final := *latestRun
		final.Text, final.Usage = resp.Text, accUsage
		return e.completeRun(runCtx, lease, ag, &final, billingModel, releaseLease)
	}
}

// completeRun uses only the committed turn's data for both normal and recovered completion.
func (e *Engine) completeRun(ctx context.Context, lease model.AgentLease, ag *model.AgentConfig, run *model.RunRecord, billingModel string, releaseLease func()) error {
	runID, accUsage := run.ID, run.Usage
	var outJSON json.RawMessage
	if len(run.OutputSchema) > 0 && strings.TrimSpace(run.Text) != "" && json.Valid([]byte(run.Text)) {
		outJSON = json.RawMessage(run.Text)
	}
	var settle *model.SettlementOutboxItem
	if accUsage.CostUSD > 0 {
		settle = &model.SettlementOutboxItem{
			RefID:        "run:" + runID,
			TenantID:     ag.TenantID,
			AgentID:      ag.ID,
			AgentKey:     ag.Key,
			Kind:         "run",
			Model:        billingModel,
			InputTokens:  accUsage.InputTokens,
			OutputTokens: accUsage.OutputTokens,
			CacheRead:    accUsage.CacheReadTokens,
			VmMs:         accUsage.VmMs,
			AgentMs:      accUsage.AgentMs,
			CostUSD:      accUsage.CostUSD,
			CostSource:   accUsage.CostSource,
			BYOK:         accUsage.BYOK,
			Note:         fmt.Sprintf("Run %s (%s)", runID, billingModel),
			Actor:        run.Actor,
			CreatedAt:    nowMs(),
		}
	}

	termEv, err := e.Store.CommitRunTerminalFenced(ctx, lease, store.CommitRunTerminalParams{
		RunID:            runID,
		Status:           model.RunStatusCompleted,
		Text:             run.Text,
		OutputJSON:       outJSON,
		Usage:            accUsage,
		Settlement:       settle,
		EventType:        "run_completed",
		EventData:        map[string]any{"runId": runID, "text": run.Text, "usage": accUsage},
		ClearCrashStrike: true,
		Now:              nowMs(),
	})
	if err != nil {
		return err
	}
	releaseLease()
	if termEv != nil {
		e.publishEvent(ag.ID, *termEv)
	}
	if settle != nil {
		e.settleInlineBestEffort(settle)
	}
	e.notifyChildWaiter(ag, runID, string(model.RunStatusCompleted), run.Text, "")
	return nil
}

func (e *Engine) recoverInflightSteps(ctx context.Context, lease model.AgentLease, ag *model.AgentConfig, runID string) error {
	steps, err := e.Store.ListRunSteps(ctx, runID)
	if err != nil {
		return err
	}
	now := nowMs()
	for _, st := range steps {
		if st.Status != "running" {
			continue
		}
		switch st.Kind {
		case "tool_call":
			if st.ReplayPolicy == "safe" {
				st.Status = "pending"
				st.UpdatedAt = now
				if err := e.Store.UpdateRunStepFenced(ctx, lease, st); err != nil {
					return err
				}
			} else {
				// Fail closed on unsafe side-effecting tool crash so it never executes twice!
				errMsg := "[interrupted: process terminated during unsafe tool execution; not re-executed]"
				if _, err := e.Store.CommitToolResultFenced(ctx, lease, store.CommitToolResultParams{
					RunID:       runID,
					StepID:      st.ID,
					StepStatus:  "interrupted",
					ToolCallID:  st.ToolCallID,
					ToolName:    st.ToolName,
					ResultText:  errMsg,
					IsError:     true,
					ErrorText:   "tool_interrupted",
					ToolSummary: model.ToolCallSummary{ID: st.ToolCallID, Name: st.ToolName, OK: false},
					Now:         now,
				}); err != nil {
					return err
				}
				ev, _ := e.Store.AppendEventFenced(ctx, lease, &runID, "tool_call_finished", map[string]any{
					"runId":       runID,
					"toolCallId":  st.ToolCallID,
					"toolName":    st.ToolName,
					"ok":          false,
					"interrupted": true,
				}, now)
				e.publishEvent(ag.ID, ev)
			}
		case "model_call":
			st.Status = "interrupted"
			st.ErrorText = "model_call_interrupted"
			st.UpdatedAt = now
			if err := e.Store.UpdateRunStepFenced(ctx, lease, st); err != nil {
				return err
			}
		}
	}
	return nil
}

func (e *Engine) resumeFromParkedWait(ctx context.Context, lease model.AgentLease, ag *model.AgentConfig, run *model.RunRecord, accUsage *model.RunUsage, beforePublish func()) (bool, error) {
	waitID := *run.ActiveParkID
	wait, err := e.Store.GetParkedWait(ctx, ag.ID, waitID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			_ = e.Store.ClearRunParkFenced(ctx, lease, run.ID)
			return true, nil
		}
		return false, err
	}
	if wait.State == "parked" || wait.State == "pending" {
		return false, nil
	}

	// Re-acquire tenant concurrency slot before resuming execution.
	slotTTL := 10 * time.Minute
	if e.Cfg.LeaseTTL > 0 && e.Cfg.LeaseTTL*4 < slotTTL {
		slotTTL = max(2*time.Second, e.Cfg.LeaseTTL*4)
	}
	if sErr := e.Store.AcquireSlot(ctx, ag.TenantID, run.ID, ag.ID, slotTTL, nowMs()); sErr != nil {
		var ae *apierr.Error
		if errors.As(sErr, &ae) && (ae.Code == "insufficient_credits" || ae.Code == "monthly_cap_exceeded") {
			_ = e.failRunTerminal(ctx, lease, ag, run, accUsage, nowMs(), ae.Code, ae.Message, "", false, beforePublish)
			return false, nil
		}
		// Concurrency busy: leave park answered and retry on next poll.
		return false, nil
	}

	resText, isErr, errText := formatWaitSignalOutcome(wait)
	stepID := wait.StepID
	toolCallID := wait.ToolCallID
	toolName := wait.ToolName
	if stepID == "" {
		steps, _ := e.Store.ListRunSteps(ctx, run.ID)
		for _, st := range steps {
			if st.ToolCallID == toolCallID {
				stepID = st.ID
				if toolName == "" {
					toolName = st.ToolName
				}
				break
			}
		}
	}

	stepStatus := "completed"
	if isErr {
		stepStatus = "failed"
	}
	storedText, textRef, attRefs, sErr := e.prepareToolResultForCommit(ctx, ag, resText, nil)
	if sErr != nil {
		return false, sErr
	}
	if _, err := e.Store.CommitToolResultFenced(ctx, lease, store.CommitToolResultParams{
		RunID:       run.ID,
		StepID:      stepID,
		StepStatus:  stepStatus,
		ToolCallID:  toolCallID,
		ToolName:    toolName,
		ResultText:  storedText,
		TextRef:     textRef,
		Attachments: attRefs,
		IsError:     isErr,
		ErrorText:   errText,
		ToolSummary: model.ToolCallSummary{ID: toolCallID, Name: toolName, OK: !isErr},
		Now:         nowMs(),
	}); err != nil {
		return false, err
	}
	if err := e.Store.ClearRunParkFenced(ctx, lease, run.ID); err != nil {
		return false, err
	}
	finEv, _ := e.Store.AppendEventFenced(ctx, lease, &run.ID, "tool_call_finished", map[string]any{
		"runId":      run.ID,
		"toolCallId": toolCallID,
		"toolName":   toolName,
		"ok":         !isErr,
		"resumed":    true,
	}, nowMs())
	e.publishEvent(ag.ID, finEv)
	_ = e.Store.ClearParkedWait(ctx, ag.ID, waitID, true)
	return true, nil
}

func formatWaitSignalOutcome(wait *model.ParkedWait) (resText string, isErr bool, errText string) {
	if wait.State == "expired" {
		msg := fmt.Sprintf("Timed out waiting for %s (%s)", wait.ToolName, wait.ToolCallID)
		return msg, true, "tool_timeout"
	}
	if wait.State == "cancelled" {
		msg := fmt.Sprintf("Cancelled %s (%s)", wait.ToolName, wait.ToolCallID)
		return msg, true, "cancelled"
	}
	if wait.Signal == nil {
		return "null", false, ""
	}
	if !wait.Signal.OK {
		msg := wait.Signal.Error
		if msg == "" {
			msg = "Tool failed"
		}
		return msg, true, msg
	}
	if len(wait.Signal.Result) == 0 {
		return "null", false, ""
	}
	// If scalar JSON string, unwrap cleanly or preserve JSON representation matching TS.
	var strVal string
	if json.Unmarshal(wait.Signal.Result, &strVal) == nil && !strings.HasPrefix(strings.TrimSpace(string(wait.Signal.Result)), "{") && !strings.HasPrefix(strings.TrimSpace(string(wait.Signal.Result)), "[") {
		return strVal, false, ""
	}
	return string(wait.Signal.Result), false, ""
}

func formatInputAnswerOutcome(ans any) (resText string, isErr bool, errText string) {
	m, ok := ans.(map[string]any)
	if !ok {
		b, _ := json.Marshal(ans)
		return string(b), false, ""
	}
	payload := m["answer"]
	if payload == nil && m["message"] != nil && m["message"] != "" {
		payload = m["message"]
	}
	if pm, isMap := payload.(map[string]any); isMap {
		if ie, _ := pm["is_error"].(bool); ie {
			if errStr, ok := pm["error"].(string); ok && errStr != "" {
				return errStr, true, errStr
			}
			if content, ok := pm["content"]; ok {
				b, _ := json.Marshal(content)
				return string(b), true, string(b)
			}
			return "Client tool error", true, "client_tool_error"
		}
	}
	if s, ok := payload.(string); ok {
		return s, false, ""
	}
	b, _ := json.Marshal(payload)
	return string(b), false, ""
}

func (e *Engine) executeToolStep(ctx context.Context, lease model.AgentLease, ag *model.AgentConfig, run *model.RunRecord, accUsage *model.RunUsage, segStartedAt *int64, st model.RunStep) (parked bool, err error) {
	var argsMap map[string]any
	if len(st.ArgsJSON) > 0 {
		_ = json.Unmarshal(st.ArgsJSON, &argsMap)
	}
	if argsMap == nil {
		argsMap = map[string]any{}
	}

	var matched *model.PendingInputView
	for i := range run.Inputs {
		if run.Inputs[i].ToolCallID == st.ToolCallID {
			matched = &run.Inputs[i]
			break
		}
	}

	// If ask_human or client:true input has already been resolved, commit its answer directly without re-executing!
	if matched != nil && (st.ToolName == "ask_human" || matched.Prompt["clientTool"] == true) {
		var resText, errText string
		var isErr bool
		stepStatus := "completed"
		switch matched.Status {
		case "denied":
			isErr = true
			stepStatus = "failed"
			resText = "Tool declined by caller"
			errText = "client_tool_declined"
		case "expired":
			isErr = true
			stepStatus = "failed"
			resText = "Timed out waiting for input"
			errText = "input_expired"
		case "answered":
			resText, isErr, errText = formatInputAnswerOutcome(matched.Answer)
			if isErr {
				stepStatus = "failed"
			}
		default:
			return true, nil
		}
		storedText, textRef, attRefs, sErr := e.prepareToolResultForCommit(ctx, ag, resText, nil)
		if sErr != nil {
			return false, sErr
		}
		if _, cErr := e.Store.CommitToolResultFenced(ctx, lease, store.CommitToolResultParams{
			RunID:       run.ID,
			StepID:      st.ID,
			StepStatus:  stepStatus,
			ToolCallID:  st.ToolCallID,
			ToolName:    st.ToolName,
			ResultText:  storedText,
			TextRef:     textRef,
			Attachments: attRefs,
			IsError:     isErr,
			ErrorText:   errText,
			ToolSummary: model.ToolCallSummary{ID: st.ToolCallID, Name: st.ToolName, OK: !isErr},
			Now:         nowMs(),
		}); cErr != nil {
			return false, cErr
		}
		finEv, _ := e.Store.AppendEventFenced(ctx, lease, &run.ID, "tool_call_finished", map[string]any{
			"runId":      run.ID,
			"toolCallId": st.ToolCallID,
			"toolName":   st.ToolName,
			"ok":         !isErr,
		}, nowMs())
		e.publishEvent(ag.ID, finEv)
		return false, nil
	}

	// Check approval requirement before executing tool.
	needsApproval := slices.Contains(ag.ApprovalRequired, st.ToolName)
	for _, ct := range ag.Tools {
		if ct.Name == st.ToolName && ct.RequiresApproval {
			needsApproval = true
			break
		}
	}
	if needsApproval {
		if matched == nil {
			accUsage.AgentMs += max(0, nowMs()-*segStartedAt)
			*segStartedAt = nowMs()
			ev, pErr := e.Store.ParkRunForInputFenced(ctx, lease, store.ParkRunForInputParams{
				RunID:      run.ID,
				InputID:    crypto.RandomID("inp", 8),
				ToolCallID: st.ToolCallID,
				Kind:       "approval",
				Prompt:     map[string]any{"tool": st.ToolName, "args": argsMap},
				ExpiresAt:  nowMs() + 24*3600*1000,
				Usage:      *accUsage,
				Now:        nowMs(),
			})
			if pErr != nil {
				return false, pErr
			}
			if ev != nil {
				e.publishEvent(ag.ID, *ev)
			}
			return true, nil
		}
		if matched.Status == "denied" {
			_, err := e.Store.CommitToolResultFenced(ctx, lease, store.CommitToolResultParams{
				RunID:       run.ID,
				StepID:      st.ID,
				StepStatus:  "failed",
				ToolCallID:  st.ToolCallID,
				ToolName:    st.ToolName,
				ResultText:  "Tool execution denied",
				IsError:     true,
				ErrorText:   "tool_denied",
				ToolSummary: model.ToolCallSummary{ID: st.ToolCallID, Name: st.ToolName, OK: false},
				Now:         nowMs(),
			})
			return false, err
		}
	}

	// Intent-before-exec durable state transition.
	st.Status = "running"
	st.Attempts++
	st.UpdatedAt = nowMs()
	if err := e.Store.UpdateRunStepFenced(ctx, lease, st); err != nil {
		return false, err
	}
	startEv, _ := e.Store.AppendEventFenced(ctx, lease, &run.ID, "tool_call_started", map[string]any{
		"runId":        run.ID,
		"toolCallId":   st.ToolCallID,
		"toolName":     st.ToolName,
		"replayPolicy": st.ReplayPolicy,
	}, nowMs())
	e.publishEvent(ag.ID, startEv)

	execRes, execErr := e.Tools.ExecuteRich(ctx, ag, st.ToolName, ExecutionMeta{
		TenantID:   ag.TenantID,
		AgentID:    ag.ID,
		RunID:      run.ID,
		StepID:     st.ID,
		ToolCallID: st.ToolCallID,
		Actor:      run.Actor,
	}, argsMap)
	if execRes.VmMs > 0 {
		accUsage.VmMs += execRes.VmMs
	}

	if execErr == nil && execRes.Park != nil {
		// Pause active billing clock BEFORE parking!
		accUsage.AgentMs += max(0, nowMs()-*segStartedAt)
		*segStartedAt = nowMs()

		if execRes.Park.Kind == "human_input" {
			// Reset step to "pending" before parking so input resume executes the answer-commit path.
			st.Status = "pending"
			st.UpdatedAt = nowMs()
			if err := e.Store.UpdateRunStepFenced(ctx, lease, st); err != nil {
				return false, err
			}
			ev, pErr := e.Store.ParkRunForInputFenced(ctx, lease, store.ParkRunForInputParams{
				RunID:      run.ID,
				InputID:    crypto.RandomID("inp", 8),
				ToolCallID: st.ToolCallID,
				Kind:       execRes.Park.InputKind,
				Prompt:     execRes.Park.InputPrompt,
				ExpiresAt:  execRes.Park.ExpiresAt,
				Usage:      *accUsage,
				Now:        nowMs(),
			})
			if pErr != nil {
				return false, pErr
			}
			if ev != nil {
				e.publishEvent(ag.ID, *ev)
			}
			return true, nil
		}

		already, pEv, pErr := e.Store.ParkRunForWaitFenced(ctx, lease, store.ParkRunForWaitParams{
			RunID:       run.ID,
			WaitID:      execRes.Park.WaitID,
			Kind:        execRes.Park.Kind,
			StepID:      st.ID,
			ToolCallID:  st.ToolCallID,
			ToolName:    st.ToolName,
			ExpiresAt:   execRes.Park.ExpiresAt,
			NextPollAt:  execRes.Park.NextPollAt,
			PollJobKind: execRes.Park.PollJobKind,
			Usage:       *accUsage,
			Now:         nowMs(),
		})
		if pErr != nil {
			return false, pErr
		}
		if already != nil {
			// Early signal arrived before we parked: consume synchronously and continue!
			tmpWait := &model.ParkedWait{
				Kind:       execRes.Park.Kind,
				State:      "answered",
				ToolCallID: st.ToolCallID,
				ToolName:   st.ToolName,
				Signal:     already,
			}
			resText, isErr, errText := formatWaitSignalOutcome(tmpWait)
			stepStatus := "completed"
			if isErr {
				stepStatus = "failed"
			}
			storedText, textRef, attRefs, sErr := e.prepareToolResultForCommit(ctx, ag, resText, nil)
			if sErr != nil {
				return false, sErr
			}
			if _, cErr := e.Store.CommitToolResultFenced(ctx, lease, store.CommitToolResultParams{
				RunID:       run.ID,
				StepID:      st.ID,
				StepStatus:  stepStatus,
				ToolCallID:  st.ToolCallID,
				ToolName:    st.ToolName,
				ResultText:  storedText,
				TextRef:     textRef,
				Attachments: attRefs,
				IsError:     isErr,
				ErrorText:   errText,
				ToolSummary: model.ToolCallSummary{ID: st.ToolCallID, Name: st.ToolName, OK: !isErr},
				Now:         nowMs(),
			}); cErr != nil {
				return false, cErr
			}
			finEv, _ := e.Store.AppendEventFenced(ctx, lease, &run.ID, "tool_call_finished", map[string]any{
				"runId":      run.ID,
				"toolCallId": st.ToolCallID,
				"toolName":   st.ToolName,
				"ok":         !isErr,
			}, nowMs())
			e.publishEvent(ag.ID, finEv)
			return false, nil
		}
		if pEv != nil {
			e.publishEvent(ag.ID, *pEv)
		}
		return true, nil
	}

	stepStatus := "completed"
	errText := ""
	isErr := execRes.IsError
	resText := execRes.Text
	if execErr != nil {
		isErr = true
		stepStatus = "failed"
		errText = execErr.Error()
		if resText == "" {
			resText = errText
		}
	} else if isErr {
		stepStatus = "failed"
		errText = "nonzero_exit"
	}
	storedText, textRef, attRefs, sErr := e.prepareToolResultForCommit(ctx, ag, resText, execRes.Attachments)
	if sErr != nil {
		return false, sErr
	}
	if _, err := e.Store.CommitToolResultFenced(ctx, lease, store.CommitToolResultParams{
		RunID:       run.ID,
		StepID:      st.ID,
		StepStatus:  stepStatus,
		ToolCallID:  st.ToolCallID,
		ToolName:    st.ToolName,
		ResultText:  storedText,
		TextRef:     textRef,
		Attachments: attRefs,
		IsError:     isErr,
		ErrorText:   errText,
		ToolSummary: model.ToolCallSummary{ID: st.ToolCallID, Name: st.ToolName, OK: !isErr},
		Now:         nowMs(),
	}); err != nil {
		return false, err
	}

	finEv, _ := e.Store.AppendEventFenced(ctx, lease, &run.ID, "tool_call_finished", map[string]any{
		"runId":      run.ID,
		"toolCallId": st.ToolCallID,
		"toolName":   st.ToolName,
		"ok":         !isErr,
	}, nowMs())
	e.publishEvent(ag.ID, finEv)
	return false, nil
}

func (e *Engine) failRunTerminal(ctx context.Context, lease model.AgentLease, ag *model.AgentConfig, run *model.RunRecord, accUsage *model.RunUsage, segStartedAt int64, code, msg, provErr string, clearStrikes bool, beforePublish func()) error {
	accUsage.AgentMs += max(0, nowMs()-segStartedAt)
	billingModel := llm.ConcreteModelID(ag.Model, e.Cfg.DefaultModel)
	if run.BillingModel != nil && *run.BillingModel != "" {
		billingModel = *run.BillingModel
	}
	var settle *model.SettlementOutboxItem
	if accUsage.CostUSD > 0 {
		settle = &model.SettlementOutboxItem{
			RefID:        "run:" + run.ID,
			TenantID:     ag.TenantID,
			AgentID:      ag.ID,
			AgentKey:     ag.Key,
			Kind:         "run",
			Model:        billingModel,
			InputTokens:  accUsage.InputTokens,
			OutputTokens: accUsage.OutputTokens,
			CacheRead:    accUsage.CacheReadTokens,
			VmMs:         accUsage.VmMs,
			AgentMs:      accUsage.AgentMs,
			CostUSD:      accUsage.CostUSD,
			CostSource:   accUsage.CostSource,
			BYOK:         accUsage.BYOK,
			Note:         fmt.Sprintf("Run %s (%s)", run.ID, code),
			Actor:        run.Actor,
			CreatedAt:    nowMs(),
		}
	}
	errShape := &model.RunErrorShape{Code: code, Message: msg, ProviderError: provErr}
	ev, err := e.Store.CommitRunTerminalFenced(ctx, lease, store.CommitRunTerminalParams{
		RunID:            run.ID,
		Status:           model.RunStatusFailed,
		Text:             run.Text,
		Usage:            *accUsage,
		Error:            errShape,
		Settlement:       settle,
		EventType:        "run_failed",
		EventData:        map[string]any{"runId": run.ID, "error": errShape, "usage": accUsage},
		ClearCrashStrike: clearStrikes,
		Now:              nowMs(),
	})
	if err != nil {
		return err
	}
	if beforePublish != nil {
		beforePublish()
	}
	if ev != nil {
		e.publishEvent(ag.ID, *ev)
	}
	if settle != nil {
		e.settleInlineBestEffort(settle)
	}
	e.notifyChildWaiter(ag, run.ID, string(model.RunStatusFailed), "", msg)
	return nil
}

func (e *Engine) notifyChildWaiter(ag *model.AgentConfig, childRunID, status, text, errMsg string) {
	ref, err := e.Store.PopChildRunWaiter(context.Background(), childRunID)
	if err != nil || ref == nil {
		return
	}
	now := nowMs()
	payload, _ := json.Marshal(map[string]any{
		"runId":        childRunID,
		"childAgentId": ag.ID,
		"childKey":     ag.Key,
		"status":       status,
		"text":         text,
		"error":        errMsg,
	})
	sig := model.ParkedSignalPayload{
		OK:     status == string(model.RunStatusCompleted),
		Result: payload,
		Error:  errMsg,
		At:     now,
	}
	_, _, _ = e.Store.DeliverParkedSignal(context.Background(), ref.ParentAgentID, ref.WaitID, ref.ParentTenantID, ref.ParentRunID, sig, now)
	if e.Tools != nil && e.Tools.WakeFn != nil {
		e.Tools.WakeFn()
	}
}

func (e *Engine) settleInlineBestEffort(item *model.SettlementOutboxItem) {
	if _, err := e.Store.SettleUsage(context.Background(), *item, nowMs()); err == nil {
		_ = e.Store.MarkSettlementDone(context.Background(), item.RefID, nowMs())
		return
	}
	e.notifySettlementEnqueued()
}

func (e *Engine) publishEvent(agentID string, ev model.AgentEventRecord) {
	if e.Broker != nil && ev.Type != "" {
		e.Broker.Publish(agentID, ev)
	}
}
