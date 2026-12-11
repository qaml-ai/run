// Package engine implements camelRun's durable crash-safe agent loop,
// conversation journal/compaction, tool execution, and background runner.
package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

// BuildContext constructs provider-ready LLM messages from durable agent_entries,
// honoring the latest compaction or reset marker and repairing dangling tool calls
// so provider requests never fail after a mid-turn crash.
func BuildContext(instructions string, entries []model.AgentEntry) (string, []llm.Message) {
	var resetSeq int64
	var latestCompaction *model.AgentEntry

	for i := range entries {
		e := &entries[i]
		if e.Kind == model.EntryReset && e.Seq > resetSeq {
			resetSeq = e.Seq
			latestCompaction = nil
		}
		if e.Kind == model.EntryCompaction && e.Seq > resetSeq {
			latestCompaction = e
		}
	}

	startAfterSeq := resetSeq
	var msgs []llm.Message
	if latestCompaction != nil {
		headSeq := latestCompaction.Seq
		if latestCompaction.HeadSeq != nil && *latestCompaction.HeadSeq > headSeq {
			headSeq = *latestCompaction.HeadSeq
		}
		if headSeq > startAfterSeq {
			startAfterSeq = headSeq
		}
		if strings.TrimSpace(latestCompaction.Content.Text) != "" {
			msgs = append(msgs, llm.Message{
				Role: "user",
				Text: "[Conversation summary prior to compaction]:\n" + latestCompaction.Content.Text,
			})
		}
	}

	var pendingToolCalls []llm.ToolCall
	flushDanglingTools := func() {
		for _, tc := range pendingToolCalls {
			msgs = append(msgs, llm.Message{
				Role:       "tool",
				ToolCallID: tc.ID,
				ToolName:   tc.Name,
				Text:       "[interrupted: no tool result recorded]",
				IsError:    true,
			})
		}
		pendingToolCalls = nil
	}

	for _, e := range entries {
		if e.Seq <= startAfterSeq {
			continue
		}
		if e.Kind == model.EntryCompaction || e.Kind == model.EntryReset {
			continue
		}
		switch e.Role {
		case "assistant":
			flushDanglingTools()
			var tcs []llm.ToolCall
			for _, tc := range e.Content.ToolCalls {
				tcs = append(tcs, llm.ToolCall{
					ID:            tc.ID,
					Name:          tc.Name,
					ArgumentsJSON: tc.ArgumentsJSON,
					Args:          tc.Args,
				})
				pendingToolCalls = append(pendingToolCalls, llm.ToolCall{
					ID:   tc.ID,
					Name: tc.Name,
				})
			}
			msgs = append(msgs, llm.Message{
				Role:      "assistant",
				Text:      e.Content.Text,
				ToolCalls: tcs,
			})
		case "tool":
			// Remove matched call from pending list.
			filtered := pendingToolCalls[:0]
			for _, pt := range pendingToolCalls {
				if pt.ID != e.Content.ToolCallID {
					filtered = append(filtered, pt)
				}
			}
			pendingToolCalls = filtered
			msgs = append(msgs, llm.Message{
				Role:       "tool",
				ToolCallID: e.Content.ToolCallID,
				ToolName:   e.Content.ToolName,
				Text:       e.Content.Text,
				IsError:    e.Content.IsError,
			})
		case "system":
			flushDanglingTools()
			msgs = append(msgs, llm.Message{
				Role: "user",
				Text: "[System notice]: " + e.Content.Text,
			})
		default: // "user"
			flushDanglingTools()
			msgs = append(msgs, llm.Message{
				Role: "user",
				Text: e.Content.Text,
			})
		}
	}
	flushDanglingTools()

	return instructions, msgs
}

// CompactResult summarizes the outcome of CompactHistory.
type CompactResult struct {
	CompactedMessages int    `json:"compactedMessages"`
	UpToSeq           int64  `json:"upToSeq"`
	Summary           string `json:"summary"`
}

// CompactHistory summarizes an agent's history and records an EntryCompaction marker.
func CompactHistory(ctx context.Context, st store.Store, llmClient llm.Client, ag *model.AgentConfig, ownerID, customPrompt string, now int64) (*CompactResult, error) {
	return compactHistory(ctx, st, llmClient, ag, ownerID, customPrompt, 15*time.Second, 5*time.Second, "", nil, 2000, now, nil, nil)
}

// CompactHistory summarizes an agent's history using the Engine's lease timing and pricing config.
func (e *Engine) CompactHistory(ctx context.Context, ag *model.AgentConfig, ownerID, customPrompt string, now int64) (*CompactResult, error) {
	return compactHistory(ctx, e.Store, e.LLM, ag, ownerID, customPrompt, e.Cfg.LeaseTTL, e.Cfg.LeaseRenewInterval, e.Cfg.DefaultModel, e.priceTable(), e.Cfg.PendingCostBaseDelayMs, now, e.notifySettlementEnqueued, e.notifyJobEnqueued)
}

func compactHistory(
	ctx context.Context,
	st store.Store,
	llmClient llm.Client,
	ag *model.AgentConfig,
	ownerID, customPrompt string,
	leaseTTL, renewInterval time.Duration,
	defaultModel string,
	prices *llm.OpenRouterPriceTable,
	pendingBaseDelayMs int64,
	now int64,
	onSettlementEnqueued func(),
	onJobEnqueued func(),
) (*CompactResult, error) {
	if leaseTTL <= 0 {
		leaseTTL = 15 * time.Second
	}
	var lease model.AgentLease
	var err error
	for attempt := 0; attempt < 5; attempt++ {
		lease, err = st.AcquireAgentLease(ctx, ag.ID, ownerID, leaseTTL, nowMs())
		if !errors.Is(err, store.ErrLeaseHeld) || attempt == 4 {
			break
		}
		activeRunID, _, lErr := st.ListRuns(ctx, ag.ID, 1)
		if lErr != nil || activeRunID != nil {
			break
		}
		t := time.NewTimer(25 * time.Millisecond)
		select {
		case <-ctx.Done():
			t.Stop()
			return nil, ctx.Err()
		case <-t.C:
		}
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = st.ReleaseAgentLease(context.Background(), lease) }()

	compactCtx, cancelCompact, renewDone := startLeaseRenewer(ctx, st, lease, leaseTTL, renewInterval, "", 0)
	defer func() {
		cancelCompact()
		<-renewDone
	}()

	entries, err := st.ListAgentEntries(compactCtx, ag.ID)
	if err != nil {
		return nil, err
	}
	if len(entries) == 0 {
		return &CompactResult{CompactedMessages: 0, UpToSeq: 0, Summary: ""}, nil
	}
	_, msgs := BuildContext("", entries)
	lastSeq := entries[len(entries)-1].Seq

	var transcript strings.Builder
	for _, m := range msgs {
		transcript.WriteString(m.Role)
		transcript.WriteString(": ")
		transcript.WriteString(m.Text)
		transcript.WriteByte('\n')
	}

	prompt := "Summarize the conversation above concisely, preserving key facts, decisions, file paths, and pending tasks."
	if strings.TrimSpace(customPrompt) != "" {
		prompt = customPrompt
	}

	if llmClient == nil {
		return nil, apierr.New("compaction_failed", "Compaction failed: no LLM client configured")
	}
	resp, lErr := llmClient.Stream(compactCtx, llm.Request{
		TenantID:     ag.TenantID,
		Model:        ag.Model,
		KeyScope:     derefStr(ag.KeyScope),
		SystemPrompt: "You are a concise conversation compactor.",
		Messages: []llm.Message{
			{Role: "user", Text: transcript.String() + "\n" + prompt},
		},
		MaxTokens: 1024,
	}, nil)
	if lErr != nil {
		return nil, apierr.New("compaction_failed", fmt.Sprintf("Compaction LLM call failed: %v", lErr))
	}
	summary := strings.TrimSpace(resp.Text)
	if summary == "" {
		return nil, apierr.New("compaction_failed", "Compaction failed: model returned empty summary")
	}

	compEntry := model.AgentEntry{
		AgentID:   ag.ID,
		Kind:      model.EntryCompaction,
		Role:      "system",
		HeadSeq:   &lastSeq,
		Content:   model.StoredMessageContent{Text: summary},
		TokensEst: model.EstimateTokens(summary),
		CreatedAt: now,
	}

	concrete := llm.ConcreteModelID(ag.Model, defaultModel)
	rc := llm.ResolveResponseCost(concrete, defaultModel, resp, prices)
	if rc.Pending {
		var unresPtr *int64
		if rc.GenerationID == nil || *rc.GenerationID == "" {
			tNow := nowMs()
			unresPtr = &tNow
		}
		if pErr := recordPendingCostWithRetry(compactCtx, st, model.PendingCostRecord{
			RefID:           fmt.Sprintf("compact:%s:%d", ag.ID, lastSeq),
			TenantID:        ag.TenantID,
			AgentID:         ag.ID,
			AgentKey:        ag.Key,
			Model:           concrete,
			GenerationID:    rc.GenerationID,
			Actor:           "compaction",
			InputTokens:     resp.Usage.InputTokens,
			OutputTokens:    resp.Usage.OutputTokens,
			CacheReadTokens: resp.Usage.CacheReadTokens,
			Note:            fmt.Sprintf("Compaction for %s", ag.Key),
			CreatedAt:       now,
			UpdatedAt:       now,
			UnresolvedAt:    unresPtr,
		}, pendingBaseDelayMs); pErr != nil {
			return nil, apierr.New("settlement_failed", fmt.Sprintf("Failed to record pending compaction cost: %v", pErr))
		}
		if onJobEnqueued != nil {
			onJobEnqueued()
		}
		if _, err = st.CommitCompactionFenced(compactCtx, lease, compEntry, nil); err != nil {
			return nil, err
		}
	} else if rc.CostUSD > 0 {
		settle := model.SettlementOutboxItem{
			RefID:        fmt.Sprintf("compact:%s:%d", ag.ID, lastSeq),
			TenantID:     ag.TenantID,
			AgentID:      ag.ID,
			AgentKey:     ag.Key,
			Kind:         "compaction",
			Model:        concrete,
			InputTokens:  resp.Usage.InputTokens,
			OutputTokens: resp.Usage.OutputTokens,
			CacheRead:    resp.Usage.CacheReadTokens,
			CostUSD:      rc.CostUSD,
			CostSource:   rc.CostSource,
			BYOK:         resp.BYOK,
			Note:         fmt.Sprintf("Compaction for %s", ag.Key),
			CreatedAt:    now,
		}
		if _, err = st.CommitCompactionFenced(compactCtx, lease, compEntry, &settle); err != nil {
			return nil, err
		}
		// Settle inline best-effort AFTER durable outbox commit; if inline fails,
		// Runner.DrainSettlementsOnce retries idempotently from the committed outbox.
		if _, sErr := st.SettleUsage(context.Background(), settle, nowMs()); sErr == nil {
			_ = st.MarkSettlementDone(context.Background(), settle.RefID, nowMs())
		} else if onSettlementEnqueued != nil {
			onSettlementEnqueued()
		}
	} else {
		if _, err = st.CommitCompactionFenced(compactCtx, lease, compEntry, nil); err != nil {
			return nil, err
		}
	}

	return &CompactResult{
		CompactedMessages: len(msgs),
		UpToSeq:           lastSeq,
		Summary:           summary,
	}, nil
}

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// ResetContext appends an EntryReset marker so future runs start with a clean context window.
func ResetContext(ctx context.Context, st store.Store, ag *model.AgentConfig, ownerID string, now int64) (int64, error) {
	lease, err := st.AcquireAgentLease(ctx, ag.ID, ownerID, 15*time.Second, now)
	if err != nil {
		return 0, err
	}
	defer func() { _ = st.ReleaseAgentLease(context.Background(), lease) }()

	e, err := st.AppendEntryFenced(ctx, lease, model.AgentEntry{
		AgentID:   ag.ID,
		Kind:      model.EntryReset,
		Role:      "system",
		Content:   model.StoredMessageContent{Text: "context_reset"},
		TokensEst: 0,
		CreatedAt: now,
	})
	if err != nil {
		return 0, err
	}
	return e.Seq, nil
}
