package s3store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

func leaseMatchesHead(h *agentHead, lease model.AgentLease) bool {
	if lease.Epoch <= 0 || lease.OwnerID == "" {
		return false
	}
	return h.FenceEpoch == lease.Epoch && h.FenceOwner == lease.OwnerID
}

func (s *Store) casHeadFenced(ctx context.Context, lease model.AgentLease, mutate func(*agentHead) error) (agentHead, error) {
	if s.fleet != nil && s.fleet.Enabled() {
		for attempt := 0; attempt < 16; attempt++ {
			h, etag, err := s.readAgentHead(ctx, lease.AgentID)
			if errors.Is(err, store.ErrObjectNotFound) {
				s.fleet.InvalidateAgent(lease.AgentID)
				return agentHead{}, store.ErrLeaseLost
			}
			if err != nil {
				return agentHead{}, err
			}
			if !leaseMatchesHead(&h, lease) {
				s.fleet.InvalidateAgent(lease.AgentID)
				return agentHead{}, store.ErrLeaseLost
			}
			if err := mutate(&h); err != nil {
				return agentHead{}, err
			}
			b, err := json.Marshal(h)
			if err != nil {
				return agentHead{}, err
			}
			_, cErr := s.fleet.CommitFenced(ctx, FleetCommitBatch{
				AgentID:      lease.AgentID,
				OwnerID:      lease.OwnerID,
				Epoch:        lease.Epoch,
				ExpectedETag: etag,
				HeadKey:      agentHeadKey(lease.AgentID),
				HeadBody:     b,
				EntrySeq:     h.EntrySeq,
				EventSeq:     h.EventSeq,
				UpdatedAt:    h.UpdatedAt,
			})
			if cErr == nil {
				return h, nil
			}
			if errors.Is(cErr, store.ErrLeaseLost) {
				s.fleet.InvalidateAgent(lease.AgentID)
				return agentHead{}, store.ErrLeaseLost
			}
			if errors.Is(cErr, store.ErrPreconditionFailed) || errors.Is(cErr, store.ErrConflict) {
				backoffCAS(ctx, attempt)
				continue
			}
			return agentHead{}, cErr
		}
		return agentHead{}, store.ErrConflict
	}

	var fenceErr error
	h, err := casJSON[agentHead](ctx, s.blobs, agentHeadKey(lease.AgentID), nil, func(doc *agentHead) error {
		if !leaseMatchesHead(doc, lease) {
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
	fleetEnabled := s.fleet != nil && s.fleet.Enabled()
	for attempt := 0; attempt < 8; attempt++ {
		h, etag, err := s.readAgentHead(ctx, lease.AgentID)
		if errors.Is(err, store.ErrObjectNotFound) {
			if fleetEnabled {
				s.fleet.InvalidateAgent(lease.AgentID)
			}
			return nil, store.ErrLeaseLost
		}
		if err != nil {
			return nil, err
		}
		if !leaseMatchesHead(&h, lease) {
			if fleetEnabled {
				s.fleet.InvalidateAgent(lease.AgentID)
			}
			return nil, store.ErrLeaseLost
		}

		var fleetSegs []FleetSegmentBlob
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
			segKey := fmt.Sprintf("agents/%s/journal/e%010d/seg_%010d_%010d_%s.json",
				lease.AgentID, lease.Epoch, firstSeq, seq, crypto.RandomID("j", 3))
			segBytes, mErr := json.Marshal(committed)
			if mErr != nil {
				return nil, mErr
			}
			if fleetEnabled {
				fleetSegs = append(fleetSegs, FleetSegmentBlob{Key: segKey, Body: segBytes})
			} else {
				if _, pErr := s.blobs.PutIfNotExists(ctx, segKey, segBytes, "application/json"); pErr != nil && !errors.Is(pErr, store.ErrPreconditionFailed) {
					return nil, pErr
				}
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

		if len(h.Segments) > 32 {
			rollN := len(h.Segments) - 16
			toArchive := append([]journalSegmentRef(nil), h.Segments[:rollN]...)
			manKey := fmt.Sprintf("agents/%s/journal/e%010d/manifest_%010d_%010d_%s.json",
				lease.AgentID, lease.Epoch, toArchive[0].FirstSeq, toArchive[len(toArchive)-1].LastSeq, crypto.RandomID("jm", 3))
			man := journalManifestDoc{
				PrevKey:  h.JournalArchiveKey,
				FirstSeq: toArchive[0].FirstSeq,
				LastSeq:  toArchive[len(toArchive)-1].LastSeq,
				Segments: toArchive,
			}
			manBytes, mErr := json.Marshal(man)
			if mErr != nil {
				return nil, mErr
			}
			if fleetEnabled {
				fleetSegs = append(fleetSegs, FleetSegmentBlob{Key: manKey, Body: manBytes})
			} else {
				if _, pErr := s.blobs.PutIfNotExists(ctx, manKey, manBytes, "application/json"); pErr != nil && !errors.Is(pErr, store.ErrPreconditionFailed) {
					return nil, pErr
				}
			}
			h.JournalArchiveKey = manKey
			h.Segments = append([]journalSegmentRef(nil), h.Segments[rollN:]...)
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
		if fleetEnabled {
			_, cErr := s.fleet.CommitFenced(ctx, FleetCommitBatch{
				AgentID:      lease.AgentID,
				OwnerID:      lease.OwnerID,
				Epoch:        lease.Epoch,
				ExpectedETag: etag,
				Segments:     fleetSegs,
				HeadKey:      agentHeadKey(lease.AgentID),
				HeadBody:     b,
				EntrySeq:     h.EntrySeq,
				EventSeq:     h.EventSeq,
				UpdatedAt:    h.UpdatedAt,
			})
			if cErr == nil {
				return committed, nil
			}
			if errors.Is(cErr, store.ErrLeaseLost) {
				s.fleet.InvalidateAgent(lease.AgentID)
				return nil, store.ErrLeaseLost
			}
			if errors.Is(cErr, store.ErrPreconditionFailed) || errors.Is(cErr, store.ErrConflict) {
				backoffCAS(ctx, attempt)
				continue
			}
			return nil, cErr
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
	if cur, _, err := s.readAgentHead(ctx, lease.AgentID); err == nil && !leaseMatchesHead(&cur, lease) {
		if fleetEnabled {
			s.fleet.InvalidateAgent(lease.AgentID)
		}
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
	h, _, err := s.readAgentHead(ctx, lease.AgentID)
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, nil, store.ErrLeaseLost
	}
	if err != nil {
		return nil, nil, err
	}
	if !leaseMatchesHead(&h, lease) {
		return nil, nil, store.ErrLeaseLost
	}

	var queuedDoc *runStorageDoc
	for i := range h.QueuedRuns {
		if h.QueuedRuns[i].ID == runID && h.QueuedRuns[i].Status == model.RunStatusQueued {
			cp := h.QueuedRuns[i]
			queuedDoc = &cp
			break
		}
	}
	if queuedDoc == nil {
		return nil, nil, nil
	}

	var slotTok string
	if ptr, _, sErr := getJSON[slotPtrDoc](ctx, s.blobs, slotPtrKey(runID)); sErr == nil {
		slotTok = ptr.Token
	}

	var toAdd []model.AgentEntry
	if prompt != "" && !queuedDoc.UserEntryRecorded {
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
		ev = model.AgentEventRecord{}
		promoted = nil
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
				stored := toRunStorageDocPreservingMeta(r, qd, true)
				if slotTok != "" {
					stored.SlotToken = slotTok
				}
				if len(toAdd) > 0 {
					stored.UserEntryRecorded = true
				}
				doc.ActiveRun = &stored
				promoted = &stored
				upsertRunSummaryDoc(doc, stored)
				continue
			}
			remainQ = append(remainQ, qd)
		}
		if !found {
			return nil
		}
		doc.QueuedRuns = remainQ
		ev = appendHeadEvent(doc, &runID, "run_started", map[string]any{"runId": runID}, now)
		doc.UpdatedAt = now
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	if promoted != nil {
		_, _ = putJSON(ctx, s.blobs, "run_agent_idx/"+runID+".json", agentKeyPtrDoc{AgentID: lease.AgentID})
		_ = s.putRunArchiveMonotonic(ctx, lease.AgentID, *promoted)
	}
	_ = s.flushEventsIfNeeded(ctx, lease.AgentID, &lease)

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
	_, err := s.casHeadFenced(ctx, lease, func(h *agentHead) error {
		if len(step.ArgsJSON) == 0 {
			step.ArgsJSON = json.RawMessage(`{}`)
		}
		h.Steps = append(h.Steps, step)
		h.UpdatedAt = step.UpdatedAt
		return nil
	})
	if err == nil {
		_, _ = putJSON(ctx, s.blobs, "run_agent_idx/"+step.RunID+".json", agentKeyPtrDoc{AgentID: lease.AgentID})
	}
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
			stored := toRunStorageDocPreservingMeta(r, *h.ActiveRun, true)
			h.ActiveRun = &stored
			upsertRunSummaryDoc(h, stored)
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
			stored := toRunStorageDocPreservingMeta(r, *h.ActiveRun, true)
			h.ActiveRun = &stored
			upsertRunSummaryDoc(h, stored)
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
	h, _, err := s.readAgentHead(ctx, lease.AgentID)
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrLeaseLost
	}
	if err != nil {
		return nil, err
	}
	if !leaseMatchesHead(&h, lease) {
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

// ParkRunForInputFenced atomically transitions ActiveRun -> InputRuns inside the fenced CAS FIRST,
// and ONLY AFTER the CAS succeeds archives the run, deletes old runnable marker, and releases old slot token.
func (s *Store) ParkRunForInputFenced(ctx context.Context, lease model.AgentLease, p store.ParkRunForInputParams) (*model.AgentEventRecord, error) {
	var ev model.AgentEventRecord
	var parkedDoc *runStorageDoc
	var oldRunnableKey, oldSlotToken string

	_, err := s.casHeadFenced(ctx, lease, func(h *agentHead) error {
		ev = model.AgentEventRecord{}
		parkedDoc = nil
		oldRunnableKey = ""
		oldSlotToken = ""
		if h.ActiveRun == nil || h.ActiveRun.ID != p.RunID {
			return nil
		}
		prev := *h.ActiveRun
		oldRunnableKey = prev.RunnableKey
		oldSlotToken = prev.SlotToken
		r := prev.toModel()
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
		stored := toRunStorageDocPreservingMeta(r, prev, true)
		stored.RunnableKey = ""
		stored.SlotToken = ""
		h.InputRuns = append(h.InputRuns, stored)
		h.ActiveRun = nil
		upsertRunSummaryDoc(h, stored)
		parkedDoc = &stored
		ev = appendHeadEvent(h, &p.RunID, "input_required", map[string]any{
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
		_ = s.putRunArchiveMonotonic(ctx, lease.AgentID, *parkedDoc)
		if oldRunnableKey != "" {
			_ = s.blobs.Delete(ctx, oldRunnableKey)
		}
		_ = s.releaseSlotWithToken(ctx, parkedDoc.ID, oldSlotToken)
	}
	_ = s.flushEventsIfNeeded(ctx, lease.AgentID, &lease)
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
	var oldRunnableKey, oldSlotToken string

	_, err := s.casHeadFenced(ctx, lease, func(h *agentHead) error {
		ev = model.AgentEventRecord{}
		finalRun = nil
		finalDoc = nil
		followerDocs = followerDocs[:0]
		oldRunnableKey = ""
		oldSlotToken = ""

		var prevDoc *runStorageDoc
		if h.ActiveRun != nil && h.ActiveRun.ID == p.RunID {
			cp := *h.ActiveRun
			prevDoc = &cp
		} else {
			for i := range h.QueuedRuns {
				if h.QueuedRuns[i].ID == p.RunID {
					cp := h.QueuedRuns[i]
					prevDoc = &cp
					h.QueuedRuns = append(h.QueuedRuns[:i], h.QueuedRuns[i+1:]...)
					break
				}
			}
		}
		if prevDoc == nil {
			return nil
		}
		cur := prevDoc.toModel()
		if cur.Status.IsTerminal() {
			return nil
		}
		oldRunnableKey = prevDoc.RunnableKey
		oldSlotToken = prevDoc.SlotToken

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
			alreadyQueued := false
			for _, ps := range h.PendingSettlements {
				if ps.RefID == p.Settlement.RefID {
					alreadyQueued = true
					break
				}
			}
			if !alreadyQueued {
				h.PendingSettlements = append(h.PendingSettlements, *p.Settlement)
			}
		}
		cur.NormalizeSlices()
		finalRun = &cur
		stored := toRunStorageDocPreservingMeta(cur, *prevDoc, true)
		stored.RunnableKey = ""
		stored.SlotToken = ""
		finalDoc = &stored
		h.ActiveRun = nil
		upsertRunSummaryDoc(h, stored)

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
				fd := toRunStorageDocPreservingMeta(fr, h.RunSummaries[i], true)
				h.RunSummaries[i] = fd
				followerDocs = append(followerDocs, fd)
			}
		}

		if p.ClearCrashStrike {
			h.CrashStrikes = 0
			h.CrashStrikesAt = 0
		}
		ev = appendHeadEvent(h, &p.RunID, p.EventType, p.EventData, p.Now)
		h.UpdatedAt = p.Now
		return nil
	})
	if err != nil {
		return nil, err
	}
	if finalRun == nil {
		return nil, nil
	}

	// Materialize settlement outbox AFTER the atomic head CAS (already durable inside h.PendingSettlements!)
	if p.Settlement != nil {
		if _, oErr := putJSONIfNotExists(ctx, s.blobs, settlementOutboxKey(p.Settlement.RefID), settlementOutboxDoc{
			Item: *p.Settlement,
		}); oErr != nil && !errors.Is(oErr, store.ErrPreconditionFailed) {
			return nil, oErr
		}
	}

	_ = s.putRunArchiveMonotonic(ctx, lease.AgentID, *finalDoc)
	for _, fr := range followerDocs {
		_ = s.putRunArchiveMonotonic(ctx, lease.AgentID, fr)
	}
	if oldRunnableKey != "" {
		_ = s.blobs.Delete(ctx, oldRunnableKey)
	}
	_ = s.blobs.Delete(ctx, runnableKey(finalRun.StartedAt, lease.AgentID, finalRun.ID))
	_ = s.releaseSlotWithToken(ctx, finalRun.ID, oldSlotToken)

	if agDoc, _, gErr := getJSON[agentConfigDoc](ctx, s.blobs, agentConfigKey(lease.AgentID)); gErr == nil {
		ag := agDoc.toModel()
		_ = s.syncAgentIdx(ctx, ag, finalRun)
	}
	_ = s.flushEventsIfNeeded(ctx, lease.AgentID, &lease)

	if ev.Seq == 0 {
		return nil, nil
	}
	return &ev, nil
}
