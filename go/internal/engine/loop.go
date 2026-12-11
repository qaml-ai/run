package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

const crashStrikeWindowMs = 10 * 60 * 1000

// Engine executes durable, lease-fenced agent runs.
type Engine struct {
	Store  store.Store
	LLM    llm.Client
	Tools  *Registry
	Broker *events.Broker
	Cfg    config.Config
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
	defer func() {
		_ = e.Store.ReleaseAgentLease(context.Background(), lease)
	}()

	runCtx, cancelRun := context.WithCancel(ctx)
	defer cancelRun()

	// Background lease + slot renewal cancels runCtx immediately if lease ownership is fenced away.
	renewDone := make(chan struct{})
	go func() {
		defer close(renewDone)
		ticker := time.NewTicker(renewEvery)
		defer ticker.Stop()
		curLease := lease
		for {
			select {
			case <-runCtx.Done():
				return
			case <-ticker.C:
				now := nowMs()
				nextLease, rErr := e.Store.RenewAgentLease(runCtx, curLease, leaseTTL, now)
				if rErr != nil {
					if errors.Is(rErr, store.ErrLeaseLost) {
						cancelRun()
					}
					return
				}
				curLease = nextLease
				_ = e.Store.RenewSlot(runCtx, runID, 10*time.Minute, now)
			}
		}
	}()
	defer func() {
		cancelRun()
		<-renewDone
	}()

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
		strikes, err := e.Store.BumpAgentCrashStrikesFenced(runCtx, lease, crashStrikeWindowMs, nowMs())
		if err != nil {
			return err
		}
		if strikes >= 3 {
			return e.failRunTerminal(runCtx, lease, ag, run, &accUsage, segStartedAt, "recovery_crash_loop",
				"Agent aborted after 3 consecutive crashes during run recovery", "", false)
		}
		if err := e.recoverInflightSteps(runCtx, lease, ag, runID); err != nil {
			return err
		}
		ev, _ := e.Store.AppendEvent(runCtx, ag.ID, &runID, "run_resumed", map[string]any{"runId": runID, "strikes": strikes}, nowMs())
		e.publishEvent(ag.ID, ev)
	}

	if run.Status == model.RunStatusQueued {
		if err := e.Store.AcquireSlot(runCtx, ten.ID, runID, ag.ID, 10*time.Minute, nowMs()); err != nil {
			var ae *apierr.Error
			if errors.As(err, &ae) {
				return e.failRunTerminal(runCtx, lease, ag, run, &accUsage, segStartedAt, ae.Code, ae.Message, "", false)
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
			parked, err := e.executeToolStep(runCtx, lease, ag, latestRun, &accUsage, toolStep)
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
			ev, _ := e.Store.AppendEvent(runCtx, ag.ID, &runID, "steer_applied", map[string]any{
				"runId": runID,
				"count": len(steers),
			}, nowMs())
			e.publishEvent(ag.ID, ev)
		}

		// Real-spend spendLimitUsd check (AGENTS.md: never block before real spend arrives).
		if spendLimit > 0 && accUsage.CostUSD > 0 && accUsage.CostUSD >= spendLimit {
			return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt,
				"spend_limit_exceeded",
				fmt.Sprintf("Run spend limit reached ($%.6f >= $%.6f)", accUsage.CostUSD, spendLimit),
				"", false)
		}

		if modelTurnsDone >= maxSteps {
			return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt,
				"max_steps_exceeded",
				fmt.Sprintf("Exceeded maximum turns (%d)", maxSteps),
				"", false)
		}

		entries, err := e.Store.ListAgentEntries(runCtx, ag.ID)
		if err != nil {
			return err
		}
		sysPrompt, llmMsgs := BuildContext(ag.Instructions, entries)
		toolSchemas := e.Tools.BuildSchemas(ag)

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
			if se.Type == "text_delta" && se.Delta != "" {
				if seq, sErr := e.Store.ReserveEventSeq(runCtx, ag.ID); sErr == nil {
					e.publishEvent(ag.ID, model.AgentEventRecord{
						Seq:       seq,
						RunID:     &runID,
						Type:      "text_delta",
						Data:      map[string]any{"runId": runID, "delta": se.Delta},
						CreatedAt: nowMs(),
					})
				}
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
			return e.failRunTerminal(runCtx, lease, ag, latestRun, &accUsage, segStartedAt, code, lErr.Error(), provErr, false)
		}

		modelTurnsDone++
		turnCost, turnCostSrc := llm.ComputeCostUSD(concreteModel, resp.Usage)
		accUsage.InputTokens += resp.Usage.InputTokens
		accUsage.OutputTokens += resp.Usage.OutputTokens
		accUsage.CacheReadTokens += resp.Usage.CacheReadTokens
		accUsage.CacheWriteTokens += resp.Usage.CacheWriteTokens
		accUsage.CostUSD = model.RoundUSD(accUsage.CostUSD + turnCost)
		if turnCostSrc == "openrouter" || accUsage.CostSource == "" {
			accUsage.CostSource = turnCostSrc
		}
		accUsage.BYOK = resp.BYOK
		accUsage.AgentMs += nowMs() - segStartedAt
		segStartedAt = nowMs()

		modelTCs := make([]model.ToolCallInvocation, 0, len(resp.ToolCalls))
		newPendingSteps := make([]model.RunStep, 0, len(resp.ToolCalls))
		stepTs := nowMs()
		for _, tc := range resp.ToolCalls {
			argsRaw := []byte(tc.ArgumentsJSON)
			if len(argsRaw) == 0 {
				argsRaw = []byte("{}")
			}
			modelTCs = append(modelTCs, model.ToolCallInvocation{
				ID:            tc.ID,
				Name:          tc.Name,
				ArgumentsJSON: tc.ArgumentsJSON,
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
					"", false)
			}
			continue
		}

		// Final assistant turn (no pending tools) -> atomically complete + enqueue settlement.
		var outJSON json.RawMessage
		if len(latestRun.OutputSchema) > 0 && strings.TrimSpace(resp.Text) != "" && json.Valid([]byte(resp.Text)) {
			outJSON = json.RawMessage(resp.Text)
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
				Actor:        latestRun.Actor,
				CreatedAt:    nowMs(),
			}
		}

		termEv, err := e.Store.CommitRunTerminalFenced(runCtx, lease, store.CommitRunTerminalParams{
			RunID:            runID,
			Status:           model.RunStatusCompleted,
			Text:             resp.Text,
			OutputJSON:       outJSON,
			Usage:            accUsage,
			Settlement:       settle,
			EventType:        "run_completed",
			EventData:        map[string]any{"runId": runID, "text": resp.Text, "usage": accUsage},
			ClearCrashStrike: true,
			Now:              nowMs(),
		})
		if err != nil {
			return err
		}
		if termEv != nil {
			e.publishEvent(ag.ID, *termEv)
		}
		if settle != nil {
			e.settleInlineBestEffort(settle)
		}
		return nil
	}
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
				ev, _ := e.Store.AppendEvent(ctx, ag.ID, &runID, "tool_call_finished", map[string]any{
					"runId":      runID,
					"toolCallId": st.ToolCallID,
					"toolName":   st.ToolName,
					"ok":         false,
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

func (e *Engine) executeToolStep(ctx context.Context, lease model.AgentLease, ag *model.AgentConfig, run *model.RunRecord, accUsage *model.RunUsage, st model.RunStep) (parked bool, err error) {
	var argsMap map[string]any
	if len(st.ArgsJSON) > 0 {
		_ = json.Unmarshal(st.ArgsJSON, &argsMap)
	}
	if argsMap == nil {
		argsMap = map[string]any{}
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
		var matched *model.PendingInputView
		for i := range run.Inputs {
			if run.Inputs[i].ToolCallID == st.ToolCallID {
				matched = &run.Inputs[i]
				break
			}
		}
		if matched == nil {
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
	startEv, _ := e.Store.AppendEvent(ctx, ag.ID, &run.ID, "tool_call_started", map[string]any{
		"runId":        run.ID,
		"toolCallId":   st.ToolCallID,
		"toolName":     st.ToolName,
		"replayPolicy": st.ReplayPolicy,
	}, nowMs())
	e.publishEvent(ag.ID, startEv)

	resText, execErr := e.Tools.Execute(ctx, ag, st.ToolName, ExecutionMeta{
		TenantID:   ag.TenantID,
		AgentID:    ag.ID,
		RunID:      run.ID,
		ToolCallID: st.ToolCallID,
	}, argsMap)

	stepStatus := "completed"
	errText := ""
	isErr := false
	if execErr != nil {
		isErr = true
		stepStatus = "failed"
		errText = execErr.Error()
		if resText == "" {
			resText = errText
		}
	}
	if _, err := e.Store.CommitToolResultFenced(ctx, lease, store.CommitToolResultParams{
		RunID:       run.ID,
		StepID:      st.ID,
		StepStatus:  stepStatus,
		ToolCallID:  st.ToolCallID,
		ToolName:    st.ToolName,
		ResultText:  resText,
		IsError:     isErr,
		ErrorText:   errText,
		ToolSummary: model.ToolCallSummary{ID: st.ToolCallID, Name: st.ToolName, OK: !isErr},
		Now:         nowMs(),
	}); err != nil {
		return false, err
	}

	finEv, _ := e.Store.AppendEvent(ctx, ag.ID, &run.ID, "tool_call_finished", map[string]any{
		"runId":      run.ID,
		"toolCallId": st.ToolCallID,
		"toolName":   st.ToolName,
		"ok":         !isErr,
	}, nowMs())
	e.publishEvent(ag.ID, finEv)
	return false, nil
}

func (e *Engine) failRunTerminal(ctx context.Context, lease model.AgentLease, ag *model.AgentConfig, run *model.RunRecord, accUsage *model.RunUsage, segStartedAt int64, code, msg, provErr string, clearStrikes bool) error {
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
	if ev != nil {
		e.publishEvent(ag.ID, *ev)
	}
	if settle != nil {
		e.settleInlineBestEffort(settle)
	}
	return nil
}

func (e *Engine) settleInlineBestEffort(item *model.SettlementOutboxItem) {
	if _, err := e.Store.SettleUsage(context.Background(), *item, nowMs()); err == nil {
		_ = e.Store.MarkSettlementDone(context.Background(), item.RefID, nowMs())
	}
}

func (e *Engine) publishEvent(agentID string, ev model.AgentEventRecord) {
	if e.Broker != nil && ev.Seq > 0 {
		e.Broker.Publish(agentID, ev)
	}
}
