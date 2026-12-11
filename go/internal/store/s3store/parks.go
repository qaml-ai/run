package s3store

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

func agentParkKey(agentID, waitID string) string {
	return "agents/" + agentID + "/parks/" + waitID + ".json"
}

func agentParkInputIdxKey(agentID, inputID string) string {
	return "agents/" + agentID + "/park_inputs/" + inputID + ".json"
}

func childWaiterKey(childRunID string) string {
	return "child_waiters/" + childRunID + ".json"
}

func textRunKey(tenantID, key string) string {
	return "tenants/" + tenantID + "/text_runs/" + hashHex(key) + ".json"
}

func parkJobID(waitID string) string {
	return "park_" + waitID
}

type parkInputPtrDoc struct {
	WaitID string `json:"waitId"`
}

func (s *Store) MarkParkedWait(ctx context.Context, wait model.ParkedWait) error {
	if wait.State == "" {
		wait.State = "pending"
	}
	if wait.CreatedAt == 0 {
		wait.CreatedAt = wait.UpdatedAt
	}
	if _, err := putJSONIfNotExists(ctx, s.blobs, agentParkKey(wait.AgentID, wait.ID), wait); err != nil {
		if errors.Is(err, store.ErrPreconditionFailed) {
			return nil
		}
		return err
	}
	if wait.InputID != "" {
		_, _ = putJSON(ctx, s.blobs, agentParkInputIdxKey(wait.AgentID, wait.InputID), parkInputPtrDoc{WaitID: wait.ID})
	}
	return nil
}

func (s *Store) GetParkedWait(ctx context.Context, agentID, waitID string) (*model.ParkedWait, error) {
	w, _, err := getJSON[model.ParkedWait](ctx, s.blobs, agentParkKey(agentID, waitID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &w, nil
}

func (s *Store) GetParkedWaitByInputID(ctx context.Context, agentID, inputID string) (*model.ParkedWait, error) {
	ptr, _, err := getJSON[parkInputPtrDoc](ctx, s.blobs, agentParkInputIdxKey(agentID, inputID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return s.GetParkedWait(ctx, agentID, ptr.WaitID)
}

func (s *Store) ListParkedWaits(ctx context.Context, agentID string) ([]model.ParkedWait, error) {
	metas, err := s.blobs.List(ctx, "agents/"+agentID+"/parks/", "", 500)
	if err != nil {
		return nil, err
	}
	var out []model.ParkedWait
	for _, m := range metas {
		w, _, gErr := getJSON[model.ParkedWait](ctx, s.blobs, m.Key)
		if gErr == nil {
			out = append(out, w)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt < out[j].CreatedAt
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func (s *Store) ClearParkedWait(ctx context.Context, agentID, waitID string, keepTombstone bool) error {
	_ = s.CompleteJob(ctx, parkJobID(waitID), 0)
	if keepTombstone {
		_, _ = casJSON[model.ParkedWait](ctx, s.blobs, agentParkKey(agentID, waitID), nil, func(w *model.ParkedWait) error {
			if w.InputID != "" {
				_ = s.blobs.Delete(ctx, agentParkInputIdxKey(agentID, w.InputID))
			}
			if w.State == "pending" || w.State == "parked" {
				w.State = "cancelled"
			}
			return nil
		})
		return nil
	}
	if w, _, gErr := getJSON[model.ParkedWait](ctx, s.blobs, agentParkKey(agentID, waitID)); gErr == nil && w.InputID != "" {
		_ = s.blobs.Delete(ctx, agentParkInputIdxKey(agentID, w.InputID))
	}
	_ = s.blobs.Delete(ctx, agentParkKey(agentID, waitID))
	return nil
}

func (s *Store) UpdateParkedWait(ctx context.Context, agentID, waitID string, mutate func(*model.ParkedWait) error) (*model.ParkedWait, error) {
	var oldInputID string
	updated, err := casJSON[model.ParkedWait](ctx, s.blobs, agentParkKey(agentID, waitID), nil, func(w *model.ParkedWait) error {
		oldInputID = w.InputID
		return mutate(w)
	})
	if err != nil {
		return nil, err
	}
	if updated.InputID != "" && updated.InputID != oldInputID {
		_, _ = putJSON(ctx, s.blobs, agentParkInputIdxKey(agentID, updated.InputID), parkInputPtrDoc{WaitID: updated.ID})
	}
	return &updated, nil
}

func (s *Store) ParkRunForWaitFenced(ctx context.Context, lease model.AgentLease, p store.ParkRunForWaitParams) (*model.ParkedSignalPayload, *model.AgentEventRecord, error) {
	// Fast check before touching slot/queue: did signal already arrive?
	if curW, _, gErr := getJSON[model.ParkedWait](ctx, s.blobs, agentParkKey(lease.AgentID, p.WaitID)); gErr == nil {
		if curW.State == "answered" && curW.Signal != nil {
			cp := *curW.Signal
			return &cp, nil, nil
		}
	}

	// Verify fence and remove runnable queue entry + release concurrency slot BEFORE transitioning
	// ParkedWait to "parked". That guarantees a fast callback arriving during park cannot have
	// its newly written runnable queue entry overwritten by our Delete(runnableKey).
	var tenantID string
	var startedAt int64
	if preHead, _, gErr := getJSON[agentHead](ctx, s.blobs, agentHeadKey(lease.AgentID)); gErr == nil {
		if preHead.FenceEpoch != lease.Epoch {
			return nil, nil, store.ErrLeaseLost
		}
		tenantID = preHead.TenantID
		if preHead.ActiveRun != nil && preHead.ActiveRun.ID == p.RunID {
			startedAt = preHead.ActiveRun.StartedAt
			_ = s.blobs.Delete(ctx, runnableKey(startedAt, lease.AgentID, p.RunID))
			_ = s.ReleaseSlot(ctx, p.RunID)
		}
	}

	// Enqueue durable wake timer before marking ParkedWait as "parked".
	jobKind := p.PollJobKind
	runAt := p.NextPollAt
	if jobKind == "" {
		jobKind = "park_timeout"
		runAt = p.ExpiresAt
	}
	if runAt <= 0 {
		runAt = p.ExpiresAt
	}
	if runAt > 0 {
		payload, _ := json.Marshal(map[string]any{
			"agentId":    lease.AgentID,
			"runId":      p.RunID,
			"waitId":     p.WaitID,
			"toolCallId": p.ToolCallID,
		})
		_ = s.EnqueueJob(ctx, model.DurableJob{
			ID:          parkJobID(p.WaitID),
			Kind:        jobKind,
			JobKey:      jobKind + ":" + p.WaitID,
			PayloadJSON: payload,
			State:       "pending",
			RunAt:       runAt,
			MaxAttempts: 10,
			CreatedAt:   p.Now,
			UpdatedAt:   p.Now,
		})
	}

	var ev model.AgentEventRecord
	var parkedDoc *runStorageDoc

	_, err := s.casHeadFenced(ctx, lease, func(h *agentHead) error {
		if h.ActiveRun == nil || h.ActiveRun.ID != p.RunID {
			return nil
		}
		tenantID = h.TenantID
		r := h.ActiveRun.toModel()
		startedAt = r.StartedAt
		r.Usage = p.Usage
		r.AgentSegStartedAt = nil
		wid := p.WaitID
		r.ActiveParkID = &wid
		r.ParkKind = p.Kind
		r.NormalizeSlices()
		stored := toRunStorageDoc(r)
		*h.ActiveRun = stored
		upsertRunSummary(h, r)
		parkedDoc = &stored
		ev = s.appendHeadEvent(ctx, h, &p.RunID, "tool_call_parked", map[string]any{
			"runId":      p.RunID,
			"waitId":     p.WaitID,
			"kind":       p.Kind,
			"toolCallId": p.ToolCallID,
			"toolName":   p.ToolName,
			"expiresAt":  p.ExpiresAt,
		}, p.Now)
		h.UpdatedAt = p.Now
		return nil
	})
	if err != nil {
		_ = s.CompleteJob(ctx, parkJobID(p.WaitID), p.Now)
		return nil, nil, err
	}
	if parkedDoc != nil {
		_, _ = putJSON(ctx, s.blobs, agentRunObjKey(lease.AgentID, parkedDoc.ID), *parkedDoc)
	}

	// Atomically transition ParkedWait from "pending" -> "parked". If DeliverParkedSignal
	// already delivered an answer in the window above, roll back ActiveParkID + re-acquire slot!
	var already *model.ParkedSignalPayload
	_, wErr := casJSON[model.ParkedWait](ctx, s.blobs, agentParkKey(lease.AgentID, p.WaitID), func() *model.ParkedWait {
		return &model.ParkedWait{
			ID:         p.WaitID,
			Kind:       p.Kind,
			State:      "parked",
			TenantID:   tenantID,
			AgentID:    lease.AgentID,
			RunID:      p.RunID,
			StepID:     p.StepID,
			ToolCallID: p.ToolCallID,
			ToolName:   p.ToolName,
			ExpiresAt:  p.ExpiresAt,
			NextPollAt: p.NextPollAt,
			CreatedAt:  p.Now,
			UpdatedAt:  p.Now,
		}
	}, func(w *model.ParkedWait) error {
		if w.State == "answered" && w.Signal != nil {
			cp := *w.Signal
			already = &cp
			return nil
		}
		if w.State == "pending" {
			w.State = "parked"
			w.RunID = p.RunID
			if p.StepID != "" {
				w.StepID = p.StepID
			}
			if p.ToolCallID != "" {
				w.ToolCallID = p.ToolCallID
			}
			if p.ToolName != "" {
				w.ToolName = p.ToolName
			}
			if p.ExpiresAt > 0 {
				w.ExpiresAt = p.ExpiresAt
			}
			if p.NextPollAt > 0 {
				w.NextPollAt = p.NextPollAt
			}
			w.UpdatedAt = p.Now
		}
		return nil
	})
	if wErr != nil {
		return nil, nil, wErr
	}
	if already != nil {
		_ = s.CompleteJob(ctx, parkJobID(p.WaitID), p.Now)
		_ = s.ClearRunParkFenced(ctx, lease, p.RunID)
		if tenantID != "" {
			_ = s.AcquireSlot(ctx, tenantID, p.RunID, lease.AgentID, 10*time.Minute, p.Now)
		}
		return already, nil, nil
	}

	if ev.Seq == 0 {
		return nil, nil, nil
	}
	return nil, &ev, nil
}

func (s *Store) ClearRunParkFenced(ctx context.Context, lease model.AgentLease, runID string) error {
	var runDoc *runStorageDoc
	_, err := s.casHeadFenced(ctx, lease, func(h *agentHead) error {
		if h.ActiveRun == nil || h.ActiveRun.ID != runID {
			return nil
		}
		r := h.ActiveRun.toModel()
		r.ActiveParkID = nil
		r.ParkKind = ""
		stored := toRunStorageDoc(r)
		*h.ActiveRun = stored
		upsertRunSummary(h, r)
		runDoc = &stored
		return nil
	})
	if err != nil {
		return err
	}
	if runDoc != nil {
		_, _ = putJSON(ctx, s.blobs, agentRunObjKey(lease.AgentID, runDoc.ID), *runDoc)
	}
	return nil
}

func (s *Store) DeliverParkedSignal(ctx context.Context, agentID, waitID, tenantID, runID string, sig model.ParkedSignalPayload, now int64) (string, *model.ParkedWait, error) {
	outcome := "closed"
	var outWait *model.ParkedWait

	w, err := casJSON[model.ParkedWait](ctx, s.blobs, agentParkKey(agentID, waitID), nil, func(cur *model.ParkedWait) error {
		if tenantID != "" && cur.TenantID != "" && cur.TenantID != tenantID {
			outcome = "rejected"
			return store.ErrConflict
		}
		if runID != "" && cur.RunID != "" && cur.RunID != runID {
			outcome = "rejected"
			return store.ErrConflict
		}
		switch cur.State {
		case "answered":
			outcome = "duplicate"
			cp := *cur
			outWait = &cp
			return nil
		case "expired", "cancelled":
			outcome = "closed"
			cp := *cur
			outWait = &cp
			return nil
		case "pending", "parked":
			if cur.ExpiresAt > 0 && now > cur.ExpiresAt {
				cur.State = "expired"
				cur.UpdatedAt = now
				outcome = "closed"
				cp := *cur
				outWait = &cp
				return nil
			}
			cur.State = "answered"
			cpSig := sig
			cur.Signal = &cpSig
			cur.UpdatedAt = now
			outcome = "delivered"
			cp := *cur
			outWait = &cp
			return nil
		default:
			outcome = "closed"
			return nil
		}
	})
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return "not_found", nil, nil
		}
		if outcome == "rejected" {
			return "rejected", nil, nil
		}
		return outcome, outWait, err
	}

	if outcome == "delivered" {
		_ = s.CompleteJob(ctx, parkJobID(waitID), now)
		_ = s.wakeWaitTarget(ctx, &w, now)
	}
	return outcome, &w, nil
}

func (s *Store) ExpireParkedWait(ctx context.Context, agentID, waitID string, now int64) (bool, *model.ParkedWait, error) {
	expired := false
	w, err := casJSON[model.ParkedWait](ctx, s.blobs, agentParkKey(agentID, waitID), nil, func(cur *model.ParkedWait) error {
		if cur.State != "parked" && cur.State != "pending" {
			return nil
		}
		cur.State = "expired"
		cur.UpdatedAt = now
		expired = true
		return nil
	})
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return false, nil, nil
		}
		return false, nil, err
	}
	if expired {
		_ = s.CompleteJob(ctx, parkJobID(waitID), now)
		_ = s.wakeWaitTarget(ctx, &w, now)
	}
	return expired, &w, nil
}

func (s *Store) FailParkedWaitsBySocket(ctx context.Context, agentID, socketID, errMsg string, now int64) (int, error) {
	waits, err := s.ListParkedWaits(ctx, agentID)
	if err != nil {
		return 0, err
	}
	if errMsg == "" {
		errMsg = "Tool WebSocket closed before client answered"
	}
	count := 0
	for _, w := range waits {
		if w.Kind != "ws_tool" || w.SocketID != socketID || (w.State != "parked" && w.State != "pending") {
			continue
		}
		outcome, _, dErr := s.DeliverParkedSignal(ctx, agentID, w.ID, "", "", model.ParkedSignalPayload{
			OK:    false,
			Error: errMsg,
			At:    now,
		}, now)
		if dErr == nil && outcome == "delivered" {
			count++
		}
	}
	return count, nil
}

func (s *Store) wakeWaitTarget(ctx context.Context, w *model.ParkedWait, now int64) error {
	if w == nil {
		return nil
	}
	if w.WorkflowID != "" {
		payload, _ := json.Marshal(map[string]any{
			"agentId":    w.AgentID,
			"workflowId": w.WorkflowID,
			"waitId":     w.ID,
		})
		return s.EnqueueJob(ctx, model.DurableJob{
			ID:          "wfwake_" + w.WorkflowID + "_" + w.ID,
			Kind:        "workflow_wake",
			JobKey:      "workflow_wake:" + w.WorkflowID,
			PayloadJSON: payload,
			State:       "pending",
			RunAt:       now,
			MaxAttempts: 5,
			CreatedAt:   now,
			UpdatedAt:   now,
		})
	}
	if w.RunID != "" {
		run, err := s.GetRun(ctx, w.AgentID, w.RunID)
		if err == nil && !run.Status.IsTerminal() {
			// Ensure expired lease isn't blocking ClaimRunnableRuns; active lease is already released on park.
			_, _ = putJSON(ctx, s.blobs, runnableKey(run.StartedAt, w.AgentID, w.RunID), runnableQueueDoc{
				AgentID:   w.AgentID,
				RunID:     w.RunID,
				StartedAt: run.StartedAt,
			})
		}
	}
	return nil
}

func (s *Store) RegisterChildRunWaiter(ctx context.Context, childRunID string, ref store.ChildWaiterRef) error {
	_, err := putJSON(ctx, s.blobs, childWaiterKey(childRunID), ref)
	return err
}

func (s *Store) PopChildRunWaiter(ctx context.Context, childRunID string) (*store.ChildWaiterRef, error) {
	ref, _, err := getJSON[store.ChildWaiterRef](ctx, s.blobs, childWaiterKey(childRunID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_ = s.blobs.Delete(ctx, childWaiterKey(childRunID))
	return &ref, nil
}

func (s *Store) ClaimTextRunKey(ctx context.Context, tenantID, key string, now int64) error {
	_, err := putJSONIfNotExists(ctx, s.blobs, textRunKey(tenantID, key), map[string]any{
		"key":       key,
		"createdAt": now,
	})
	if errors.Is(err, store.ErrPreconditionFailed) {
		return apierr.New("duplicate_request", "Duplicate text run Idempotency-Key")
	}
	return err
}
