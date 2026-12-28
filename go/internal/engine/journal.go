// Package engine implements camelRun's durable crash-safe agent loop,
// conversation journal/compaction, tool execution, and background runner.
package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

const (
	maxCompactTranscriptBytes = 512 * 1024
	imageEstBytesPerImage     = 4000 // ~1000 tokens at 4 bytes/token
)

// BuildContext constructs provider-ready LLM messages from durable agent_entries,
// honoring the latest compaction or reset marker and repairing dangling tool calls
// so provider requests never fail after a mid-turn crash.
func BuildContext(instructions string, entries []model.AgentEntry) (string, []llm.Message) {
	return buildMessagesFromEntries(instructions, entries, func(e model.AgentEntry) (string, []llm.ContentImage) {
		text := e.Content.Text
		if e.Content.TextRef != nil {
			if text == "" {
				text = e.Content.TextRef.Preview
			}
			note := fmt.Sprintf("[offloaded output omitted: %dB sha256=%s]", e.Content.TextRef.SizeBytes, shortSHA(e.Content.TextRef.SHA256))
			if text == "" {
				text = note
			} else {
				text += "\n" + note
			}
		}
		for _, att := range e.Content.Attachments {
			label := att.Filename
			if label == "" {
				label = att.MediaType
			}
			note := fmt.Sprintf("[attachment: %s (%s, %dB) sha256=%s]", label, att.MediaType, att.SizeBytes, shortSHA(att.SHA256))
			if text == "" {
				text = note
			} else {
				text += "\n" + note
			}
		}
		return text, nil
	})
}

// CompactResult summarizes the outcome of CompactHistory.
type CompactResult struct {
	CompactedMessages int    `json:"compactedMessages"`
	UpToSeq           int64  `json:"upToSeq"`
	Summary           string `json:"summary"`
}

// EstimateContextBytes returns a fast approximate byte count for active context messages, tool schemas, and images.
func EstimateContextBytes(sysPrompt string, msgs []llm.Message, tools []llm.ToolSchema) int {
	total := len(sysPrompt)
	for _, m := range msgs {
		total += len(m.Text) + len(m.ToolCallID) + len(m.ToolName)
		for _, tc := range m.ToolCalls {
			total += len(tc.Name) + len(tc.ArgumentsJSON) + 16
			if tc.ArgumentsJSON == "" && tc.Args != nil {
				if b, err := json.Marshal(tc.Args); err == nil {
					total += len(b)
				}
			}
		}
		total += len(m.Images) * imageEstBytesPerImage
	}
	if len(tools) > 0 {
		if b, err := json.Marshal(tools); err == nil {
			total += len(b)
		}
	}
	return total
}

// EstimateContextTokens estimates prompt token usage for the active context window.
func EstimateContextTokens(sysPrompt string, msgs []llm.Message, tools []llm.ToolSchema) int {
	n := EstimateContextBytes(sysPrompt, msgs, tools)
	if n <= 0 {
		return 0
	}
	return (n + 3) / 4
}

func autoCompactThresholdTokens(cfg config.Config, ag *model.AgentConfig, contextWindow int) int {
	if cfg.AutoCompactDisabled {
		return 0
	}
	ratio := cfg.AutoCompactRatio
	if ratio <= 0 || ratio > 1 {
		ratio = 0.80
	}
	if contextWindow <= 0 {
		contextWindow = 128000
	}
	threshold := int(float64(contextWindow) * ratio)
	tighten := func(cand int) {
		if cand > 0 && (threshold <= 0 || cand < threshold) {
			threshold = cand
		}
	}
	if ag != nil && ag.CompactThresholdTokens != nil && *ag.CompactThresholdTokens > 0 {
		tighten(*ag.CompactThresholdTokens)
	}
	if cfg.AutoCompactMaxTokens > 0 {
		tighten(cfg.AutoCompactMaxTokens)
	}
	if cfg.AutoCompactMaxBytes > 0 {
		tighten(max(1, (cfg.AutoCompactMaxBytes+3)/4))
	}
	return threshold
}

func storeBlobStore(st store.Store) store.ObjectStore {
	type objectStorer interface {
		ObjectStore() store.ObjectStore
	}
	if os, ok := st.(objectStorer); ok {
		return os.ObjectStore()
	}
	return nil
}

// CompactHistory summarizes an agent's history and records an EntryCompaction marker.
func CompactHistory(ctx context.Context, st store.Store, llmClient llm.Client, ag *model.AgentConfig, ownerID, customPrompt string, now int64) (*CompactResult, error) {
	return compactHistory(ctx, st, storeBlobStore(st), llmClient, ag, ownerID, customPrompt, 15*time.Second, 5*time.Second, "", nil, 2000, now, nil, nil)
}

// CompactHistory summarizes an agent's history using the Engine's lease timing and pricing config.
func (e *Engine) CompactHistory(ctx context.Context, ag *model.AgentConfig, ownerID, customPrompt string, now int64) (*CompactResult, error) {
	return compactHistory(ctx, e.Store, e.blobStore(), e.LLM, ag, ownerID, customPrompt, e.Cfg.LeaseTTL, e.Cfg.LeaseRenewInterval, e.Cfg.DefaultModel, e.priceTable(), e.Cfg.PendingCostBaseDelayMs, now, e.notifySettlementEnqueued, e.notifyJobEnqueued)
}

func (e *Engine) compactHistoryWithLease(ctx context.Context, ag *model.AgentConfig, lease model.AgentLease, modelOverride, keyScopeOverride, customPrompt string, now int64, runID *string) (*CompactResult, *model.AgentEventRecord, error) {
	return compactHistoryWithLease(ctx, e.Store, e.blobStore(), e.LLM, ag, lease, modelOverride, keyScopeOverride, customPrompt, e.Cfg.DefaultModel, e.priceTable(), e.Cfg.PendingCostBaseDelayMs, now, e.notifySettlementEnqueued, e.notifyJobEnqueued, runID)
}

func compactHistory(
	ctx context.Context,
	st store.Store,
	blobs store.ObjectStore,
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

	res, _, err := compactHistoryWithLease(compactCtx, st, blobs, llmClient, ag, lease, "", "", customPrompt, defaultModel, prices, pendingBaseDelayMs, now, onSettlementEnqueued, onJobEnqueued, nil)
	return res, err
}

func compactHistoryWithLease(
	ctx context.Context,
	st store.Store,
	blobs store.ObjectStore,
	llmClient llm.Client,
	ag *model.AgentConfig,
	lease model.AgentLease,
	modelOverride, keyScopeOverride, customPrompt string,
	defaultModel string,
	prices *llm.OpenRouterPriceTable,
	pendingBaseDelayMs int64,
	now int64,
	onSettlementEnqueued func(),
	onJobEnqueued func(),
	runID *string,
) (*CompactResult, *model.AgentEventRecord, error) {
	entries, err := st.ListActiveAgentEntries(ctx, ag.ID)
	if err != nil {
		return nil, nil, err
	}
	if len(entries) == 0 {
		return &CompactResult{CompactedMessages: 0, UpToSeq: 0, Summary: ""}, nil, nil
	}
	var msgs []llm.Message
	if blobs != nil {
		var rErr error
		_, msgs, rErr = BuildContextWithRehydration(ctx, blobs, "", entries, RehydrateOptions{
			TenantID:     ag.TenantID,
			UserTextOnly: true,
		})
		if rErr != nil {
			return nil, nil, rErr
		}
	} else {
		_, msgs = BuildContext("", entries)
	}
	lastSeq := entries[len(entries)-1].Seq

	var transcript strings.Builder
	for _, m := range msgs {
		transcript.WriteString(m.Role)
		transcript.WriteString(": ")
		txt := m.Text
		if txt == "" && len(m.ToolCalls) > 0 {
			var names []string
			for _, tc := range m.ToolCalls {
				names = append(names, tc.Name)
			}
			txt = "[tool calls: " + strings.Join(names, ", ") + "]"
		}
		transcript.WriteString(txt)
		transcript.WriteByte('\n')
	}
	transcriptText := transcript.String()
	if len(transcriptText) > maxCompactTranscriptBytes {
		transcriptText = "[...earlier transcript truncated...]\n" + transcriptText[len(transcriptText)-maxCompactTranscriptBytes:]
	}

	prompt := "Summarize the conversation above concisely, preserving key facts, decisions, file paths, and pending tasks."
	if strings.TrimSpace(customPrompt) != "" {
		prompt = customPrompt
	}

	if llmClient == nil {
		return nil, nil, apierr.New("compaction_failed", "Compaction failed: no LLM client configured")
	}
	targetModel := ag.Model
	if strings.TrimSpace(modelOverride) != "" {
		targetModel = modelOverride
	}
	keyScope := derefStr(ag.KeyScope)
	if strings.TrimSpace(keyScopeOverride) != "" {
		keyScope = keyScopeOverride
	}
	resp, lErr := llmClient.Stream(ctx, llm.Request{
		TenantID:     ag.TenantID,
		Model:        targetModel,
		KeyScope:     keyScope,
		SystemPrompt: "You are a concise conversation compactor.",
		Messages: []llm.Message{
			{Role: "user", Text: transcriptText + "\n" + prompt},
		},
		MaxTokens: 1024,
	}, nil)
	if lErr != nil {
		return nil, nil, apierr.New("compaction_failed", fmt.Sprintf("Compaction LLM call failed: %v", lErr))
	}
	summary := strings.TrimSpace(resp.Text)
	if summary == "" {
		return nil, nil, apierr.New("compaction_failed", "Compaction failed: model returned empty summary")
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

	concrete := llm.ConcreteModelID(targetModel, defaultModel)
	rc := llm.ResolveResponseCost(concrete, defaultModel, resp, prices)
	if rc.Pending {
		var unresPtr *int64
		if rc.GenerationID == nil || *rc.GenerationID == "" {
			tNow := nowMs()
			unresPtr = &tNow
		}
		if pErr := recordPendingCostWithRetry(ctx, st, model.PendingCostRecord{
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
			return nil, nil, apierr.New("settlement_failed", fmt.Sprintf("Failed to record pending compaction cost: %v", pErr))
		}
		if onJobEnqueued != nil {
			onJobEnqueued()
		}
		if _, err = st.CommitCompactionFenced(ctx, lease, compEntry, nil); err != nil {
			return nil, nil, err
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
		if _, err = st.CommitCompactionFenced(ctx, lease, compEntry, &settle); err != nil {
			return nil, nil, err
		}
		// Settle inline best-effort AFTER durable outbox commit; if inline fails,
		// Runner.DrainSettlementsOnce retries idempotently from the committed outbox.
		if _, sErr := st.SettleUsage(context.Background(), settle, nowMs()); sErr == nil {
			_ = st.MarkSettlementDone(context.Background(), settle.RefID, nowMs())
		} else if onSettlementEnqueued != nil {
			onSettlementEnqueued()
		}
	} else {
		if _, err = st.CommitCompactionFenced(ctx, lease, compEntry, nil); err != nil {
			return nil, nil, err
		}
	}

	evData := map[string]any{
		"compactedMessages": len(msgs),
		"upToSeq":           lastSeq,
		"automatic":         runID != nil,
	}
	if runID != nil && *runID != "" {
		evData["runId"] = *runID
	}
	var evPtr *model.AgentEventRecord
	if ev, evErr := st.AppendEventFenced(ctx, lease, runID, "context_compacted", evData, now); evErr == nil && ev.Seq > 0 {
		evPtr = &ev
	}

	return &CompactResult{
		CompactedMessages: len(msgs),
		UpToSeq:           lastSeq,
		Summary:           summary,
	}, evPtr, nil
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
