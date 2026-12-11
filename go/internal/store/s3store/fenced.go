package s3store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

func (s *Store) casHeadFenced(ctx context.Context, lease model.AgentLease, mutate func(*agentHead) error) (agentHead, error) {
	var fenceErr error
	h, err := casJSON[agentHead](ctx, s.blobs, agentHeadKey(lease.AgentID), nil, func(doc *agentHead) error {
		if doc.FenceEpoch != lease.Epoch {
			fenceErr = store.ErrLeaseLost
			return fenceErr
		}
		return mutate(doc)
	})
	if err != nil {
		if fenceErr != nil {
			return agentHead{}, fenceErr
		}
		if errors.Is(err, store.ErrNotFound) {
			return agentHead{}, store.ErrLeaseLost
		}
		return agentHead{}, err
	}
	return h, nil
}

func (s *Store) appendEntriesFenced(ctx context.Context, lease model.AgentLease, entriesToAdd []model.AgentEntry, extraMutate func(*agentHead) error) ([]model.AgentEntry, error) {
	for attempt := 0; attempt < 8; attempt++ {
		h, etag, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(lease.AgentID))
		if errors.Is(err, store.ErrObjectNotFound) {
			return nil, store.ErrLeaseLost
		}
		if err != nil {
			return nil, err
		}
		if h.FenceEpoch != lease.Epoch {
			return nil, store.ErrLeaseLost
		}

		committed := make([]model.AgentEntry, 0, len(entriesToAdd))
		if len(entriesToAdd) > 0 {
			firstSeq := h.EntrySeq + 1
			seq := h.EntrySeq
			for _, e := range entriesToAdd {
				seq++
				e.ID = seq
				e.Seq = seq
				e.AgentID = lease.AgentID
				committed = append(committed, e)
			}
			segKey := fmt.Sprintf("agents/%s/journal/seg_%010d_%010d_e%d.json", lease.AgentID, firstSeq, seq, lease.Epoch)
			if _, pErr := putJSON(ctx, s.blobs, segKey, committed); pErr != nil {
				return nil, pErr
			}
			h.Segments = append(h.Segments, journalSegmentRef{
				Key:      segKey,
				FirstSeq: firstSeq,
				LastSeq:  seq,
				Epoch:    lease.Epoch,
				Count:    len(committed),
			})
			h.EntrySeq = seq
		}

		if extraMutate != nil {
			if mErr := extraMutate(&h); mErr != nil {
				return nil, mErr
			}
		}

		b, err := json.Marshal(h)
		if err != nil {
			return nil, err
		}
		if _, pErr := s.blobs.PutIfMatch(ctx, agentHeadKey(lease.AgentID), etag, b, "application/json"); pErr != nil {
			if errors.Is(pErr, store.ErrPreconditionFailed) {
				backoffCAS(ctx, attempt)
				continue
			}
			return nil, pErr
		}
		return committed, nil
	}
	if cur, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(lease.AgentID)); err == nil && cur.FenceEpoch != lease.Epoch {
		return nil, store.ErrLeaseLost
	}
	return nil, store.ErrConflict
}

func (s *Store) BumpAgentCrashStrikesFenced(ctx context.Context, lease model.AgentLease, windowMs int64, now int64) (int, error) {
	var strikes int
	_, err := s.casHeadFenced(ctx, lease, func(h *agentHead) error {
		if h.CrashStrikesAt > 0 && now-h.CrashStrikesAt <= windowMs {
			strikes = h.CrashStrikes + 1
		} else {
			strikes = 1
		}
		h.CrashStrikes = strikes
		h.CrashStrikesAt = now
		h.UpdatedAt = now
		return nil
	})
	return strikes, err
}

func (s *Store) ClearAgentCrashStrikesFenced(ctx context.Context, lease model.AgentLease) error {
	_, err := s.casHeadFenced(ctx, lease, func(h *agentHead) error {
		h.CrashStrikes = 0
		h.CrashStrikesAt = 0
		return nil
	})
	return err
}

func (s *Store) BeginRunFenced(ctx context.Context, lease model.AgentLease, runID, prompt, billingModel string, now int64) (*model.AgentEntry, *model.AgentEventRecord, error) {
	_, _ = putJSON(ctx, s.blobs, "run_agent_idx/"+runID+".json", agentKeyPtrDoc{AgentID: lease.AgentID})

	h, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(lease.AgentID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, nil, store.ErrLeaseLost
	}
	if err != nil {
		return nil, nil, err
	}
	if h.FenceEpoch != lease.Epoch {
		return nil, nil, store.ErrLeaseLost
	}

	var isQueued bool
	for _, q := range h.QueuedRuns {
		if q.ID == runID && q.Status == model.RunStatusQueued {
			isQueued = true
			break
		}
	}
	if !isQueued {
		return nil, nil, nil
	}

	hasUserEntry := false
	if prompt != "" {
		existingEntries, _ := s.loadAllAgentEntries(ctx, &h)
		for _, e := range existingEntries {
			if e.RunID != nil && *e.RunID == runID && e.Kind == model.EntryUser {
				hasUserEntry = true
				break
			}
		}
	}

	var toAdd []model.AgentEntry
	if prompt != "" && !hasUserEntry {
		toAdd = append(toAdd, model.AgentEntry{
			RunID:     &runID,
			Kind:      model.EntryUser,
			Role:      "user",
			Content:   model.StoredMessageContent{Text: prompt},
			TokensEst: model.EstimateTokens(prompt),
			CreatedAt: now,
		})
	}

	var ev model.AgentEventRecord
	var promoted *runStorageDoc
	entries, err := s.appendEntriesFenced(ctx, lease, toAdd, func(doc *agentHead) error {
		var remainQ []runStorageDoc
		found := false
		for _, qd := range doc.QueuedRuns {
			if qd.ID == runID && qd.Status == model.RunStatusQueued {
				found = true
				r := qd.toModel()
				r.Status = model.RunStatusRunning
				seg := now
				r.AgentSegStartedAt = &seg
				if r.BillingModel == nil && billingModel != "" {
					bm := billingModel
					r.BillingModel = &bm
				}
				stored := toRunStorageDoc(r)
				doc.ActiveRun = &stored
				promoted = &stored
				upsertRunSummary(doc, r)
				continue
			}
			remainQ = append(remainQ, qd)
		}
		if !found {
			return nil
		}
		doc.QueuedRuns = remainQ
		ev = s.appendHeadEvent(ctx, doc, &runID, "run_started", map[string]any{"runId": runID}, now)
		doc.UpdatedAt = now
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	if promoted != nil {
		_, _ = putJSON(ctx, s.blobs, agentRunObjKey(lease.AgentID, runID), *promoted)
	}
	var entryPtr *model.AgentEntry
	if len(entries) > 0 {
		entryPtr = &entries[0]
	}
	var evPtr *model.AgentEventRecord
	if ev.Seq > 0 {
		evPtr = &ev
	}
	return entryPtr, evPtr, nil
}

func (s *Store) CreateRunStepFenced(ctx context.Context, lease model.AgentLease, step model.RunStep) error {
	_, _ = putJSON(ctx, s.blobs, "run_agent_idx/"+step.RunID+".json", agentKeyPtrDoc{AgentID: lease.AgentID})
	_, err := s.casHeadFenced(ctx, lease, func(h *agentHead) error {
		if len(step.ArgsJSON) == 0 {
			step.ArgsJSON = json.RawMessage(`{}`)
		}
		h.Steps = append(h.Steps, step)
		h.UpdatedAt = step.UpdatedAt
		return nil
	})
	return err
}

func (s *Store) UpdateRunStepFenced(ctx context.Context, lease model.AgentLease, step model.RunStep) error {
	_, err := s.casHeadFenced(ctx, lease, func(h *agentHead) error {
		for i := range h.Steps {
			if h.Steps[i].ID == step.ID {
				h.Steps[i].Status = step.Status
				h.Steps[i].Attempts = step.Attempts
				if len(step.ResultJSON) > 0 {
					h.Steps[i].ResultJSON = step.ResultJSON
				}
				h.Steps[i].ErrorText = step.ErrorText
				h.Steps[i].UpdatedAt = step.UpdatedAt
				h.UpdatedAt = step.UpdatedAt
				return nil
			}
		}
		return nil
	})
	return err
}

func (s *Store) CommitModelTurnFenced(ctx context.Context, lease model.AgentLease, p store.CommitModelTurnParams) (*model.AgentEntry, error) {
	content := model.StoredMessageContent{
		Text:         p.AssistantText,
		ToolCalls:    p.ToolCalls,
		StopReason:   p.StopReason,
		ErrorMessage: p.ErrorMessage,
	}
	entries, err := s.appendEntriesFenced(ctx, lease, []model.AgentEntry{{
		RunID:     &p.RunID,
		Kind:      model.EntryAssistant,
		Role:      "assistant",
		Content:   content,
		TokensEst: model.EstimateTokens(p.AssistantText),
		CreatedAt: p.Now,
	}}, func(h *agentHead) error {
		for i := range h.Steps {
			if h.Steps[i].ID == p.StepID {
				h.Steps[i].Status = "completed"
				h.Steps[i].UpdatedAt = p.Now
				break
			}
		}
		for _, pt := range p.PendingTools {
			if len(pt.ArgsJSON) == 0 {
				pt.ArgsJSON = json.RawMessage(`{}`)
			}
			pt.Attempts = 0
			h.Steps = append(h.Steps, pt)
		}
		if h.ActiveRun != nil && h.ActiveRun.ID == p.RunID {
			r := h.ActiveRun.toModel()
			r.Text = p.AssistantText
			r.Usage = p.Usage
			stored := toRunStorageDoc(r)
			h.ActiveRun = &stored
			upsertRunSummary(h, r)
		}
		h.UpdatedAt = p.Now
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &entries[0], nil
}

func (s *Store) CommitToolResultFenced(ctx context.Context, lease model.AgentLease, p store.CommitToolResultParams) (*model.AgentEntry, error) {
	resRaw, _ := json.Marshal(map[string]any{"text": p.ResultText, "isError": p.IsError})
	entries, err := s.appendEntriesFenced(ctx, lease, []model.AgentEntry{{
		RunID: &p.RunID,
		Kind:  model.EntryToolResult,
		Role:  "tool",
		Content: model.StoredMessageContent{
			Text:       p.ResultText,
			ToolCallID: p.ToolCallID,
			ToolName:   p.ToolName,
			IsError:    p.IsError,
		},
		TokensEst: model.EstimateTokens(p.ResultText),
		CreatedAt: p.Now,
	}}, func(h *agentHead) error {
		for i := range h.Steps {
			if h.Steps[i].ID == p.StepID {
				h.Steps[i].Status = p.StepStatus
				h.Steps[i].ResultJSON = json.RawMessage(resRaw)
				h.Steps[i].ErrorText = p.ErrorText
				h.Steps[i].UpdatedAt = p.Now
				break
			}
		}
		if h.ActiveRun != nil && h.ActiveRun.ID == p.RunID {
			r := h.ActiveRun.toModel()
			r.ToolCalls = append(r.ToolCalls, p.ToolSummary)
			stored := toRunStorageDoc(r)
			h.ActiveRun = &stored
			upsertRunSummary(h, r)
		}
		h.UpdatedAt = p.Now
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &entries[0], nil
}

func (s *Store) DrainSteersFenced(ctx context.Context, lease model.AgentLease, runID string, now int64) ([]model.AgentEntry, error) {
	h, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(lease.AgentID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrLeaseLost
	}
	if err != nil {
		return nil, err
	}
	if h.FenceEpoch != lease.Epoch {
		return nil, store.ErrLeaseLost
	}

	var unconsumed []model.AgentSteer
	for _, st := range h.Steers {
		if st.RunID == runID && st.ConsumedAt == nil {
			unconsumed = append(unconsumed, st)
		}
	}
	if len(unconsumed) == 0 {
		return nil, nil
	}

	var toAdd []model.AgentEntry
	steerIDs := make(map[int64]bool, len(unconsumed))
	for _, sr := range unconsumed {
		rid := sr.SteerRunID
		steerIDs[sr.ID] = true
		toAdd = append(toAdd, model.AgentEntry{
			RunID:     &rid,
			Kind:      model.EntryUser,
			Role:      "user",
			Content:   model.StoredMessageContent{Text: sr.Prompt},
			TokensEst: model.EstimateTokens(sr.Prompt),
			CreatedAt: now,
		})
	}

	return s.appendEntriesFenced(ctx, lease, toAdd, func(doc *agentHead) error {
		var remain []model.AgentSteer
		for _, st := range doc.Steers {
			if steerIDs[st.ID] {
				continue
			}
			remain = append(remain, st)
		}
		doc.Steers = remain
		doc.UpdatedAt = now
		return nil
	})
}

func (s *Store) ParkRunForInputFenced(ctx context.Context, lease model.AgentLease, p store.ParkRunForInputParams) (*model.AgentEventRecord, error) {
	// Pre-flight read to remove runnable queue marker and release concurrency slot BEFORE
	// publishing `input_required` on agentHead (prevents RespondToInput / CountBusyAgents races).
	if preHead, _, gErr := getJSON[agentHead](ctx, s.blobs, agentHeadKey(lease.AgentID)); gErr == nil {
		if preHead.FenceEpoch != lease.Epoch {
			return nil, store.ErrLeaseLost
		}
		if preHead.ActiveRun != nil && preHead.ActiveRun.ID == p.RunID {
			_ = s.blobs.Delete(ctx, runnableKey(preHead.ActiveRun.StartedAt, lease.AgentID, p.RunID))
			_ = s.ReleaseSlot(ctx, p.RunID)
		}
	}

	var ev model.AgentEventRecord
	var parkedDoc *runStorageDoc

	_, err := s.casHeadFenced(ctx, lease, func(h *agentHead) error {
		if h.ActiveRun == nil || h.ActiveRun.ID != p.RunID {
			return nil
		}
		r := h.ActiveRun.toModel()
		r.Status = model.RunStatusInputRequired
		r.AgentSegStartedAt = nil
		r.Usage = p.Usage
		already := false
		for _, in := range r.Inputs {
			if in.ID == p.InputID || (in.ToolCallID == p.ToolCallID && in.Status == "pending") {
				already = true
				break
			}
		}
		if !already {
			r.Inputs = append(r.Inputs, model.PendingInputView{
				ID:         p.InputID,
				RunID:      p.RunID,
				ToolCallID: p.ToolCallID,
				Kind:       p.Kind,
				Prompt:     p.Prompt,
				Status:     "pending",
				ExpiresAt:  p.ExpiresAt,
			})
		}
		r.NormalizeSlices()
		stored := toRunStorageDoc(r)
		h.InputRuns = append(h.InputRuns, stored)
		h.ActiveRun = nil
		upsertRunSummary(h, r)
		parkedDoc = &stored
		ev = s.appendHeadEvent(ctx, h, &p.RunID, "input_required", map[string]any{
			"inputId":    p.InputID,
			"kind":       p.Kind,
			"toolCallId": p.ToolCallID,
			"prompt":     p.Prompt,
			"expiresAt":  p.ExpiresAt,
		}, p.Now)
		h.UpdatedAt = p.Now
		return nil
	})
	if err != nil {
		return nil, err
	}
	if parkedDoc != nil {
		_, _ = putJSON(ctx, s.blobs, agentRunObjKey(lease.AgentID, parkedDoc.ID), *parkedDoc)
		_ = s.blobs.Delete(ctx, runnableKey(parkedDoc.StartedAt, lease.AgentID, parkedDoc.ID))
		_ = s.ReleaseSlot(ctx, parkedDoc.ID)
	}
	if ev.Seq == 0 {
		return nil, nil
	}
	return &ev, nil
}

func (s *Store) AppendEntryFenced(ctx context.Context, lease model.AgentLease, entry model.AgentEntry) (model.AgentEntry, error) {
	entries, err := s.appendEntriesFenced(ctx, lease, []model.AgentEntry{entry}, nil)
	if err != nil {
		return model.AgentEntry{}, err
	}
	return entries[0], nil
}

func (s *Store) CommitRunTerminalFenced(ctx context.Context, lease model.AgentLease, p store.CommitRunTerminalParams) (*model.AgentEventRecord, error) {
	var ev model.AgentEventRecord
	var finalRun *model.RunRecord
	var finalDoc *runStorageDoc
	var followerDocs []runStorageDoc

	_, err := s.casHeadFenced(ctx, lease, func(h *agentHead) error {
		var cur *model.RunRecord
		if h.ActiveRun != nil && h.ActiveRun.ID == p.RunID {
			m := h.ActiveRun.toModel()
			cur = &m
		} else {
			for i := range h.QueuedRuns {
				if h.QueuedRuns[i].ID == p.RunID {
					m := h.QueuedRuns[i].toModel()
					cur = &m
					h.QueuedRuns = append(h.QueuedRuns[:i], h.QueuedRuns[i+1:]...)
					break
				}
			}
		}
		if cur == nil || cur.Status.IsTerminal() {
			return nil
		}

		cur.Status = p.Status
		cur.Text = p.Text
		if len(p.OutputJSON) > 0 && string(p.OutputJSON) != "null" {
			var parsed any
			if json.Unmarshal(p.OutputJSON, &parsed) == nil {
				cur.Output = parsed
			}
		}
		cur.Usage = p.Usage
		cur.Error = p.Error
		cur.AgentSegStartedAt = nil
		ended := p.Now
		cur.EndedAt = &ended
		if p.Settlement != nil {
			enq := p.Now
			cur.SettlementEnqueuedAt = &enq
		}
		cur.NormalizeSlices()
		finalRun = cur
		stored := toRunStorageDoc(*cur)
		finalDoc = &stored
		h.ActiveRun = nil
		upsertRunSummary(h, *cur)

		var keepSteps []model.RunStep
		for _, st := range h.Steps {
			if st.RunID != p.RunID {
				keepSteps = append(keepSteps, st)
			}
		}
		h.Steps = keepSteps

		for i := range h.RunSummaries {
			if h.RunSummaries[i].BatchedInto != nil && *h.RunSummaries[i].BatchedInto == p.RunID && !h.RunSummaries[i].Status.IsTerminal() {
				fr := h.RunSummaries[i].toModel()
				fr.Status = p.Status
				fr.Text = p.Text
				fr.Output = cur.Output
				fr.Error = p.Error
				fr.EndedAt = &ended
				fd := toRunStorageDoc(fr)
				h.RunSummaries[i] = fd
				followerDocs = append(followerDocs, fd)
			}
		}

		if p.ClearCrashStrike {
			h.CrashStrikes = 0
			h.CrashStrikesAt = 0
		}
		ev = s.appendHeadEvent(ctx, h, &p.RunID, p.EventType, p.EventData, p.Now)
		h.UpdatedAt = p.Now
		return nil
	})
	if err != nil {
		return nil, err
	}
	if finalRun == nil {
		return nil, nil
	}

	// Write settlement outbox BEFORE deleting runnable queue marker so crash never loses billing!
	if p.Settlement != nil {
		if _, oErr := putJSONIfNotExists(ctx, s.blobs, settlementOutboxKey(p.Settlement.RefID), settlementOutboxDoc{
			Item: *p.Settlement,
		}); oErr != nil && !errors.Is(oErr, store.ErrPreconditionFailed) {
			return nil, oErr
		}
	}

	_, _ = putJSON(ctx, s.blobs, agentRunObjKey(lease.AgentID, finalDoc.ID), *finalDoc)
	for _, fr := range followerDocs {
		_, _ = putJSON(ctx, s.blobs, agentRunObjKey(lease.AgentID, fr.ID), fr)
	}
	_ = s.blobs.Delete(ctx, runnableKey(finalRun.StartedAt, lease.AgentID, finalRun.ID))
	_ = s.ReleaseSlot(ctx, finalRun.ID)

	if agDoc, _, gErr := getJSON[agentConfigDoc](ctx, s.blobs, agentConfigKey(lease.AgentID)); gErr == nil {
		ag := agDoc.toModel()
		_ = s.syncAgentIdx(ctx, ag, finalRun)
	}

	if ev.Seq == 0 {
		return nil, nil
	}
	return &ev, nil
}
