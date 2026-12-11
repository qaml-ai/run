package s3store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

type journalSegmentRef struct {
	Key      string `json:"key"`
	FirstSeq int64  `json:"firstSeq"`
	LastSeq  int64  `json:"lastSeq"`
	Epoch    int64  `json:"epoch"`
	Count    int    `json:"count"`
}

type eventSegmentRef struct {
	Key      string `json:"key"`
	FirstSeq int64  `json:"firstSeq"`
	LastSeq  int64  `json:"lastSeq"`
}

type inputStorageDoc struct {
	model.PendingInputView
	Answer any `json:"answer,omitempty"`
}

// runStorageDoc preserves model.RunRecord fields marked `json:"-"` across S3 JSON serialization.
type runStorageDoc struct {
	model.RunRecord
	TenantID             string            `json:"tenantId"`
	WhileRunning         string            `json:"whileRunning,omitempty"`
	Prompt               string            `json:"prompt,omitempty"`
	OutputSchema         json.RawMessage   `json:"outputSchema,omitempty"`
	MaxSteps             int               `json:"maxSteps,omitempty"`
	SpendLimitUSD        *float64          `json:"spendLimitUsd,omitempty"`
	KeyScope             *string           `json:"keyScope,omitempty"`
	BillingModel         *string           `json:"billingModel,omitempty"`
	AgentSegStartedAt    *int64            `json:"agentSegStartedAt,omitempty"`
	SupersedesInputs     bool              `json:"supersedesInputs,omitempty"`
	AdmissionState       string            `json:"admissionState,omitempty"`
	SettlementEnqueuedAt *int64            `json:"settlementEnqueuedAt,omitempty"`
	ActiveParkID         *string           `json:"activeParkId,omitempty"`
	ParkKind             string            `json:"parkKind,omitempty"`
	InputDocs            []inputStorageDoc `json:"inputDocs,omitempty"`
}

func toRunStorageDoc(r model.RunRecord) runStorageDoc {
	r.NormalizeSlices()
	var inDocs []inputStorageDoc
	for _, in := range r.Inputs {
		inDocs = append(inDocs, inputStorageDoc{
			PendingInputView: in,
			Answer:           in.Answer,
		})
	}
	return runStorageDoc{
		RunRecord:            r,
		TenantID:             r.TenantID,
		WhileRunning:         r.WhileRunning,
		Prompt:               r.Prompt,
		OutputSchema:         r.OutputSchema,
		MaxSteps:             r.MaxSteps,
		SpendLimitUSD:        r.SpendLimitUSD,
		KeyScope:             r.KeyScope,
		BillingModel:         r.BillingModel,
		AgentSegStartedAt:    r.AgentSegStartedAt,
		SupersedesInputs:     r.SupersedesInputs,
		AdmissionState:       r.AdmissionState,
		SettlementEnqueuedAt: r.SettlementEnqueuedAt,
		ActiveParkID:         r.ActiveParkID,
		ParkKind:             r.ParkKind,
		InputDocs:            inDocs,
	}
}

func (d runStorageDoc) toModel() model.RunRecord {
	r := d.RunRecord
	r.TenantID = d.TenantID
	r.WhileRunning = d.WhileRunning
	r.Prompt = d.Prompt
	r.OutputSchema = d.OutputSchema
	r.MaxSteps = d.MaxSteps
	r.SpendLimitUSD = d.SpendLimitUSD
	r.KeyScope = d.KeyScope
	r.BillingModel = d.BillingModel
	r.AgentSegStartedAt = d.AgentSegStartedAt
	r.SupersedesInputs = d.SupersedesInputs
	r.AdmissionState = d.AdmissionState
	r.SettlementEnqueuedAt = d.SettlementEnqueuedAt
	r.ActiveParkID = d.ActiveParkID
	r.ParkKind = d.ParkKind
	if len(d.InputDocs) > 0 {
		r.Inputs = make([]model.PendingInputView, 0, len(d.InputDocs))
		for _, id := range d.InputDocs {
			v := id.PendingInputView
			v.Answer = id.Answer
			r.Inputs = append(r.Inputs, v)
		}
	}
	r.NormalizeSlices()
	return r
}

type agentHead struct {
	AgentID        string                   `json:"agentId"`
	TenantID       string                   `json:"tenantId"`
	FenceEpoch     int64                    `json:"fenceEpoch"`
	EntrySeq       int64                    `json:"entrySeq"`
	EventSeq       int64                    `json:"eventSeq"`
	Segments       []journalSegmentRef      `json:"segments"`
	EventSegments  []eventSegmentRef        `json:"eventSegments"`
	InlineEvents   []model.AgentEventRecord `json:"inlineEvents"`
	ActiveRun      *runStorageDoc           `json:"activeRun,omitempty"`
	QueuedRuns     []runStorageDoc          `json:"queuedRuns,omitempty"`
	InputRuns      []runStorageDoc          `json:"inputRuns,omitempty"`
	Steps          []model.RunStep          `json:"steps,omitempty"`
	Steers         []model.AgentSteer       `json:"steers,omitempty"`
	RunSummaries   []runStorageDoc          `json:"runSummaries,omitempty"`
	SteerSeq       int64                    `json:"steerSeq"`
	CrashStrikes   int                      `json:"crashStrikes"`
	CrashStrikesAt int64                    `json:"crashStrikesAt"`
	UpdatedAt      int64                    `json:"updatedAt"`
}

type idempRunRef struct {
	RunID string `json:"runId"`
}

type runnableQueueDoc struct {
	AgentID   string `json:"agentId"`
	RunID     string `json:"runId"`
	StartedAt int64  `json:"startedAt"`
}

type slotDoc struct {
	TenantID  string `json:"tenantId"`
	RunID     string `json:"runId"`
	AgentID   string `json:"agentId"`
	ExpiresAt int64  `json:"expiresAt"`
}

type slotPtrDoc struct {
	TenantID string `json:"tenantId"`
	AgentID  string `json:"agentId"`
}

type rateBucketDoc struct {
	Tokens       float64 `json:"tokens"`
	LastRefillMs int64   `json:"lastRefillMs"`
}

func runnableKey(startedAt int64, agentID, runID string) string {
	return fmt.Sprintf("queue/runnable/%013d_%s_%s.json", startedAt, agentID, runID)
}

func slotKey(tid, runID string) string { return "tenants/" + tid + "/slots/" + runID + ".json" }
func slotPtrKey(runID string) string   { return "slots_by_run/" + runID + ".json" }
func rateBucketKey(tid, b string) string {
	return "tenants/" + tid + "/ratelimit/" + urlSafe(b) + ".json"
}

func (s *Store) appendHeadEvent(ctx context.Context, h *agentHead, runID *string, typ string, data map[string]any, now int64) model.AgentEventRecord {
	h.EventSeq++
	if data == nil {
		data = map[string]any{}
	}
	ev := model.AgentEventRecord{
		Seq:       h.EventSeq,
		RunID:     runID,
		Type:      typ,
		Data:      data,
		CreatedAt: now,
	}
	h.InlineEvents = append(h.InlineEvents, ev)
	if len(h.InlineEvents) >= s.journalBatchEvents {
		firstSeq := h.InlineEvents[0].Seq
		lastSeq := h.InlineEvents[len(h.InlineEvents)-1].Seq
		segKey := fmt.Sprintf("agents/%s/events/seg_%010d_%010d_e%d_%d.json", h.AgentID, firstSeq, lastSeq, h.FenceEpoch, now)
		if _, err := putJSON(ctx, s.blobs, segKey, h.InlineEvents); err == nil {
			h.EventSegments = append(h.EventSegments, eventSegmentRef{
				Key:      segKey,
				FirstSeq: firstSeq,
				LastSeq:  lastSeq,
			})
			if len(h.EventSegments) > 32 {
				h.EventSegments = h.EventSegments[len(h.EventSegments)-32:]
			}
			h.InlineEvents = nil
		}
	}
	return ev
}

func upsertRunSummary(h *agentHead, r model.RunRecord) {
	doc := toRunStorageDoc(r)
	for i := range h.RunSummaries {
		if h.RunSummaries[i].ID == doc.ID {
			h.RunSummaries[i] = doc
			return
		}
	}
	h.RunSummaries = append([]runStorageDoc{doc}, h.RunSummaries...)
	if len(h.RunSummaries) > 100 {
		h.RunSummaries = h.RunSummaries[:100]
	}
}

func (s *Store) findRunInHead(h *agentHead, runID string) (*model.RunRecord, bool) {
	if h.ActiveRun != nil && h.ActiveRun.ID == runID {
		m := h.ActiveRun.toModel()
		return &m, true
	}
	for i := range h.QueuedRuns {
		if h.QueuedRuns[i].ID == runID {
			m := h.QueuedRuns[i].toModel()
			return &m, true
		}
	}
	for i := range h.InputRuns {
		if h.InputRuns[i].ID == runID {
			m := h.InputRuns[i].toModel()
			return &m, true
		}
	}
	for i := range h.RunSummaries {
		if h.RunSummaries[i].ID == runID {
			m := h.RunSummaries[i].toModel()
			return &m, true
		}
	}
	return nil, false
}

func (s *Store) CheckRateLimit(ctx context.Context, tenantID, bucketKey string, cost float64, now int64) error {
	ten, err := s.GetTenant(ctx, tenantID)
	if err != nil {
		return err
	}
	rpm := float64(ten.RateLimitRPM)
	if rpm <= 0 {
		return nil
	}
	refillPerMs := rpm / 60_000.0
	var rlErr error
	_, err = casJSON[rateBucketDoc](ctx, s.blobs, rateBucketKey(tenantID, bucketKey), func() *rateBucketDoc {
		return &rateBucketDoc{Tokens: rpm, LastRefillMs: now}
	}, func(b *rateBucketDoc) error {
		elapsed := max(int64(0), now-b.LastRefillMs)
		b.Tokens = min(rpm, b.Tokens+float64(elapsed)*refillPerMs)
		b.LastRefillMs = now
		if b.Tokens < cost {
			rlErr = apierr.New("rate_limited", "Tenant rate limit exceeded")
			return rlErr
		}
		b.Tokens -= cost
		return nil
	})
	if rlErr != nil {
		return rlErr
	}
	return err
}

func (s *Store) CountBusyAgents(ctx context.Context, tenantID string, now int64) (int, int, int, error) {
	ten, err := s.GetTenant(ctx, tenantID)
	if err != nil {
		return 0, 0, 0, err
	}
	metas, err := s.blobs.List(ctx, "tenants/"+tenantID+"/slots/", "", 1000)
	if err != nil {
		return 0, 0, 0, err
	}
	agents := make(map[string]bool)
	for _, m := range metas {
		sl, _, gErr := getJSON[slotDoc](ctx, s.blobs, m.Key)
		if gErr != nil {
			continue
		}
		if sl.ExpiresAt <= now {
			_ = s.blobs.Delete(ctx, m.Key)
			_ = s.blobs.Delete(ctx, slotPtrKey(sl.RunID))
			continue
		}
		agents[sl.AgentID] = true
	}
	return len(agents), ten.ConcurrencyLimit, 0, nil
}

func (s *Store) AcquireSlot(ctx context.Context, tenantID, runID, agentID string, ttl time.Duration, now int64) error {
	ten, err := s.GetTenant(ctx, tenantID)
	if err != nil {
		return err
	}
	metas, err := s.blobs.List(ctx, "tenants/"+tenantID+"/slots/", "", 1000)
	if err != nil {
		return err
	}
	busyAgents := make(map[string]bool)
	alreadyHolding := false
	for _, m := range metas {
		sl, _, gErr := getJSON[slotDoc](ctx, s.blobs, m.Key)
		if gErr != nil {
			continue
		}
		if sl.ExpiresAt <= now {
			_ = s.blobs.Delete(ctx, m.Key)
			_ = s.blobs.Delete(ctx, slotPtrKey(sl.RunID))
			continue
		}
		busyAgents[sl.AgentID] = true
		if sl.AgentID == agentID {
			alreadyHolding = true
		}
	}
	if !alreadyHolding && ten.ConcurrencyLimit > 0 && len(busyAgents) >= ten.ConcurrencyLimit {
		return apierr.New("concurrency_limit_exceeded", "Tenant concurrency limit reached")
	}
	exp := now + ttl.Milliseconds()
	if _, err := putJSON(ctx, s.blobs, slotKey(tenantID, runID), slotDoc{
		TenantID: tenantID, RunID: runID, AgentID: agentID, ExpiresAt: exp,
	}); err != nil {
		return err
	}
	_, err = putJSON(ctx, s.blobs, slotPtrKey(runID), slotPtrDoc{TenantID: tenantID, AgentID: agentID})
	return err
}

func (s *Store) RenewSlot(ctx context.Context, runID string, ttl time.Duration, now int64) error {
	ptr, _, err := getJSON[slotPtrDoc](ctx, s.blobs, slotPtrKey(runID))
	if err != nil {
		return nil
	}
	_, _ = casJSON[slotDoc](ctx, s.blobs, slotKey(ptr.TenantID, runID), nil, func(sl *slotDoc) error {
		sl.ExpiresAt = now + ttl.Milliseconds()
		return nil
	})
	return nil
}

func (s *Store) ReleaseSlot(ctx context.Context, runID string) error {
	ptr, _, err := getJSON[slotPtrDoc](ctx, s.blobs, slotPtrKey(runID))
	if err == nil {
		_ = s.blobs.Delete(ctx, slotKey(ptr.TenantID, runID))
	}
	_ = s.blobs.Delete(ctx, slotPtrKey(runID))
	return nil
}

func (s *Store) CreateRun(ctx context.Context, run model.RunRecord) (*model.RunRecord, error) {
	run.NormalizeSlices()
	if run.WhileRunning == "" {
		run.WhileRunning = "queue"
	}
	if run.AdmissionState == "" {
		run.AdmissionState = "admitted"
	}
	if run.IdempotencyKey != nil && *run.IdempotencyKey != "" {
		ikKey := agentIdempKey(run.AgentID, hashHex(*run.IdempotencyKey))
		if _, err := putJSONIfNotExists(ctx, s.blobs, ikKey, idempRunRef{RunID: run.ID}); err != nil {
			if errors.Is(err, store.ErrPreconditionFailed) {
				existing, _, gErr := getJSON[idempRunRef](ctx, s.blobs, ikKey)
				if gErr == nil && existing.RunID != "" {
					return s.GetRun(ctx, run.AgentID, existing.RunID)
				}
				return nil, store.ErrConflict
			}
			return nil, err
		}
	}

	var supersededArchived []runStorageDoc
	runDoc := toRunStorageDoc(run)
	_, err := casJSON[agentHead](ctx, s.blobs, agentHeadKey(run.AgentID), func() *agentHead {
		return &agentHead{AgentID: run.AgentID, TenantID: run.TenantID}
	}, func(h *agentHead) error {
		if run.SupersedesInputs && len(h.InputRuns) > 0 {
			ended := run.StartedAt
			errShape := &model.RunErrorShape{Code: "superseded", Message: "Superseded by new message"}
			for _, idoc := range h.InputRuns {
				ir := idoc.toModel()
				ir.Status = model.RunStatusCancelled
				ir.EndedAt = &ended
				ir.Error = errShape
				for j := range ir.Inputs {
					if ir.Inputs[j].Status == "pending" {
						ir.Inputs[j].Status = "superseded"
					}
				}
				upsertRunSummary(h, ir)
				supersededArchived = append(supersededArchived, toRunStorageDoc(ir))
			}
			h.InputRuns = nil
		}
		h.QueuedRuns = append(h.QueuedRuns, runDoc)
		upsertRunSummary(h, run)
		h.UpdatedAt = run.StartedAt
		return nil
	})
	if err != nil {
		return nil, err
	}
	_, _ = putJSON(ctx, s.blobs, "run_agent_idx/"+run.ID+".json", agentKeyPtrDoc{AgentID: run.AgentID})
	for _, sr := range supersededArchived {
		_, _ = putJSON(ctx, s.blobs, agentRunObjKey(run.AgentID, sr.ID), sr)
	}
	if _, err := putJSON(ctx, s.blobs, agentRunObjKey(run.AgentID, run.ID), runDoc); err != nil {
		return nil, err
	}
	if _, err := putJSON(ctx, s.blobs, runnableKey(run.StartedAt, run.AgentID, run.ID), runnableQueueDoc{
		AgentID: run.AgentID, RunID: run.ID, StartedAt: run.StartedAt,
	}); err != nil {
		return nil, err
	}
	return s.GetRun(ctx, run.AgentID, run.ID)
}

func (s *Store) GetRun(ctx context.Context, agentID, runID string) (*model.RunRecord, error) {
	if h, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID)); err == nil {
		if r, ok := s.findRunInHead(&h, runID); ok {
			return r, nil
		}
	}
	doc, _, err := getJSON[runStorageDoc](ctx, s.blobs, agentRunObjKey(agentID, runID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	m := doc.toModel()
	return &m, nil
}

func (s *Store) GetRunByIdempotencyKey(ctx context.Context, agentID, key string) (*model.RunRecord, error) {
	ref, _, err := getJSON[idempRunRef](ctx, s.blobs, agentIdempKey(agentID, hashHex(key)))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return s.GetRun(ctx, agentID, ref.RunID)
}

func (s *Store) ListRuns(ctx context.Context, agentID string, limit int) (*string, []model.RunRecord, error) {
	if limit <= 0 || limit > 100 {
		limit = 64
	}
	h, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, []model.RunRecord{}, nil
	}
	if err != nil {
		return nil, nil, err
	}
	var activePtr *string
	if h.ActiveRun != nil && h.ActiveRun.BatchedInto == nil && h.ActiveRun.Status == model.RunStatusRunning {
		v := h.ActiveRun.ID
		activePtr = &v
	}

	runs := make([]model.RunRecord, 0, len(h.RunSummaries))
	for _, rs := range h.RunSummaries {
		runs = append(runs, rs.toModel())
	}
	sort.Slice(runs, func(i, j int) bool {
		if runs[i].StartedAt != runs[j].StartedAt {
			return runs[i].StartedAt > runs[j].StartedAt
		}
		return runs[i].ID > runs[j].ID
	})
	if len(runs) > limit {
		runs = runs[:limit]
	}
	return activePtr, runs, nil
}

func (s *Store) QueueSteer(ctx context.Context, steer model.AgentSteer, followerRun model.RunRecord) (*model.RunRecord, error) {
	followerRun.NormalizeSlices()
	followerRun.Status = model.RunStatusRunning
	followerRun.WhileRunning = "steer"
	followerRun.AdmissionState = "admitted"
	if followerRun.IdempotencyKey != nil && *followerRun.IdempotencyKey != "" {
		_, _ = putJSONIfNotExists(ctx, s.blobs, agentIdempKey(followerRun.AgentID, hashHex(*followerRun.IdempotencyKey)), idempRunRef{RunID: followerRun.ID})
	}
	_, err := casJSON[agentHead](ctx, s.blobs, agentHeadKey(followerRun.AgentID), func() *agentHead {
		return &agentHead{AgentID: followerRun.AgentID, TenantID: followerRun.TenantID}
	}, func(h *agentHead) error {
		h.SteerSeq++
		steer.ID = h.SteerSeq
		h.Steers = append(h.Steers, steer)
		upsertRunSummary(h, followerRun)
		h.UpdatedAt = steer.CreatedAt
		return nil
	})
	if err != nil {
		return nil, err
	}
	_, _ = putJSON(ctx, s.blobs, agentRunObjKey(followerRun.AgentID, followerRun.ID), toRunStorageDoc(followerRun))
	return s.GetRun(ctx, followerRun.AgentID, followerRun.ID)
}

func (s *Store) CancelRun(ctx context.Context, agentID, runID string, now int64) (*model.RunRecord, error) {
	var casErr error
	var cancelledRuns []runStorageDoc
	var removedRunnableKeys []string
	var clearParkIDs []string
	var targetRun *model.RunRecord

	_, err := casJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID), nil, func(h *agentHead) error {
		cur, ok := s.findRunInHead(h, runID)
		if !ok {
			casErr = store.ErrNotFound
			return casErr
		}
		if cur.Status.IsTerminal() {
			casErr = apierr.New("run_changed", fmt.Sprintf("Run %s is already %s", runID, cur.Status))
			return casErr
		}
		errShape := &model.RunErrorShape{Code: "cancelled", Message: "Run was cancelled"}

		markCancel := func(r *model.RunRecord) {
			if r.ActiveParkID != nil && *r.ActiveParkID != "" {
				clearParkIDs = append(clearParkIDs, *r.ActiveParkID)
				r.ActiveParkID = nil
				r.ParkKind = ""
			}
			r.Status = model.RunStatusCancelled
			r.EndedAt = &now
			r.Error = errShape
			for j := range r.Inputs {
				if r.Inputs[j].Status == "pending" {
					r.Inputs[j].Status = "cancelled"
				}
			}
			upsertRunSummary(h, *r)
			cancelledRuns = append(cancelledRuns, toRunStorageDoc(*r))
			removedRunnableKeys = append(removedRunnableKeys, runnableKey(r.StartedAt, agentID, r.ID))
		}

		if h.ActiveRun != nil && h.ActiveRun.ID == runID {
			cp := h.ActiveRun.toModel()
			markCancel(&cp)
			targetRun = &cp
			h.ActiveRun = nil
		}
		var remainQ []runStorageDoc
		for _, qd := range h.QueuedRuns {
			if qd.ID == runID || (qd.BatchedInto != nil && *qd.BatchedInto == runID) {
				cp := qd.toModel()
				markCancel(&cp)
				if cp.ID == runID {
					targetRun = &cp
				}
				continue
			}
			remainQ = append(remainQ, qd)
		}
		h.QueuedRuns = remainQ

		var remainI []runStorageDoc
		for _, id := range h.InputRuns {
			if id.ID == runID {
				cp := id.toModel()
				markCancel(&cp)
				targetRun = &cp
				continue
			}
			remainI = append(remainI, id)
		}
		h.InputRuns = remainI

		for i := range h.RunSummaries {
			if h.RunSummaries[i].BatchedInto != nil && *h.RunSummaries[i].BatchedInto == runID && !h.RunSummaries[i].Status.IsTerminal() {
				cp := h.RunSummaries[i].toModel()
				cp.Status = model.RunStatusCancelled
				cp.EndedAt = &now
				cp.Error = errShape
				h.RunSummaries[i] = toRunStorageDoc(cp)
				cancelledRuns = append(cancelledRuns, h.RunSummaries[i])
			}
		}
		s.appendHeadEvent(ctx, h, &runID, "run_cancelled", map[string]any{
			"runId": runID,
			"error": errShape,
		}, now)
		h.UpdatedAt = now
		return nil
	})
	if err != nil {
		if casErr != nil {
			return nil, casErr
		}
		return nil, err
	}
	for _, r := range cancelledRuns {
		_, _ = putJSON(ctx, s.blobs, agentRunObjKey(agentID, r.ID), r)
		_ = s.ReleaseSlot(ctx, r.ID)
	}
	for _, rk := range removedRunnableKeys {
		_ = s.blobs.Delete(ctx, rk)
	}
	for _, pid := range clearParkIDs {
		_ = s.ClearParkedWait(ctx, agentID, pid, false)
	}
	for _, r := range cancelledRuns {
		if ref, _ := s.PopChildRunWaiter(ctx, r.ID); ref != nil {
			sig := model.ParkedSignalPayload{OK: false, Error: "Child run cancelled", At: now}
			_, _, _ = s.DeliverParkedSignal(ctx, ref.ParentAgentID, ref.WaitID, ref.ParentTenantID, ref.ParentRunID, sig, now)
		}
	}
	if targetRun != nil {
		return targetRun, nil
	}
	return s.GetRun(ctx, agentID, runID)
}

func (s *Store) AbortRuns(ctx context.Context, agentID string, keepQueued, supersedeInputs bool, now int64) ([]string, error) {
	var cancelled []string
	var cancelledDocs []runStorageDoc
	var removeRunnables []string
	var clearParkIDs []string

	_, err := casJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID), nil, func(h *agentHead) error {
		errShape := &model.RunErrorShape{Code: "aborted", Message: "Run was aborted"}
		abortOne := func(d runStorageDoc) {
			r := d.toModel()
			if r.ActiveParkID != nil && *r.ActiveParkID != "" {
				clearParkIDs = append(clearParkIDs, *r.ActiveParkID)
				r.ActiveParkID = nil
				r.ParkKind = ""
			}
			r.Status = model.RunStatusCancelled
			r.EndedAt = &now
			r.Error = errShape
			if supersedeInputs {
				for j := range r.Inputs {
					if r.Inputs[j].Status == "pending" {
						r.Inputs[j].Status = "cancelled"
					}
				}
			}
			upsertRunSummary(h, r)
			cancelled = append(cancelled, r.ID)
			cancelledDocs = append(cancelledDocs, toRunStorageDoc(r))
			removeRunnables = append(removeRunnables, runnableKey(r.StartedAt, agentID, r.ID))
			rid := r.ID
			s.appendHeadEvent(ctx, h, &rid, "run_cancelled", map[string]any{"runId": r.ID, "error": errShape}, now)
		}

		if h.ActiveRun != nil {
			abortOne(*h.ActiveRun)
			h.ActiveRun = nil
		}
		if !keepQueued {
			for _, q := range h.QueuedRuns {
				abortOne(q)
			}
			h.QueuedRuns = nil
		}
		if supersedeInputs {
			for _, ir := range h.InputRuns {
				abortOne(ir)
			}
			h.InputRuns = nil
		}
		h.UpdatedAt = now
		return nil
	})
	if errors.Is(err, store.ErrNotFound) {
		return []string{}, nil
	}
	if err != nil {
		return nil, err
	}
	for _, d := range cancelledDocs {
		_, _ = putJSON(ctx, s.blobs, agentRunObjKey(agentID, d.ID), d)
		_ = s.ReleaseSlot(ctx, d.ID)
	}
	for _, rk := range removeRunnables {
		_ = s.blobs.Delete(ctx, rk)
	}
	for _, pid := range clearParkIDs {
		_ = s.ClearParkedWait(ctx, agentID, pid, false)
	}
	for _, d := range cancelledDocs {
		if ref, _ := s.PopChildRunWaiter(ctx, d.ID); ref != nil {
			sig := model.ParkedSignalPayload{OK: false, Error: "Child run aborted", At: now}
			_, _, _ = s.DeliverParkedSignal(ctx, ref.ParentAgentID, ref.WaitID, ref.ParentTenantID, ref.ParentRunID, sig, now)
		}
	}
	return cancelled, nil
}

func (s *Store) ListPendingInputRuns(ctx context.Context, agentID string) ([]model.RunRecord, error) {
	h, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return []model.RunRecord{}, nil
	}
	if err != nil {
		return nil, err
	}
	out := make([]model.RunRecord, 0, len(h.InputRuns))
	for _, id := range h.InputRuns {
		out = append(out, id.toModel())
	}
	if waits, wErr := s.ListParkedWaits(ctx, agentID); wErr == nil {
		for _, w := range waits {
			if w.State != "parked" || w.InputID == "" {
				continue
			}
			var detail struct {
				Prompt  map[string]any `json:"prompt"`
				McpTask struct {
					Status string         `json:"status"`
					Prompt map[string]any `json:"prompt"`
				} `json:"mcpTask"`
			}
			_ = json.Unmarshal(w.Detail, &detail)
			prompt := detail.Prompt
			if w.Kind == "mcp_task" {
				if detail.McpTask.Status != "input_required" {
					continue
				}
				prompt = detail.McpTask.Prompt
			}
			out = append(out, model.RunRecord{
				ID:      w.RunID,
				AgentID: agentID,
				Status:  model.RunStatusInputRequired,
				Inputs: []model.PendingInputView{{
					ID:         w.InputID,
					RunID:      w.RunID,
					ToolCallID: w.ToolCallID,
					Kind:       "question",
					Prompt:     prompt,
					Status:     "pending",
					ExpiresAt:  w.ExpiresAt,
				}},
			})
		}
	}
	return out, nil
}

func (s *Store) RespondToInput(ctx context.Context, agentID, inputID string, p store.RespondInputParams) (*model.RunRecord, error) {
	var casErr error
	var updatedRun *model.RunRecord

	_, err := casJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID), nil, func(h *agentHead) error {
		for idx := range h.InputRuns {
			r := h.InputRuns[idx].toModel()
			for j := range r.Inputs {
				in := &r.Inputs[j]
				if in.ID != inputID {
					continue
				}
				if in.Status != "pending" {
					casErr = apierr.New("input_already_resolved", fmt.Sprintf("Input '%s' is already %s", inputID, in.Status))
					return casErr
				}
				if in.ExpiresAt > 0 && p.Now > in.ExpiresAt {
					in.Status = "expired"
					h.InputRuns[idx] = toRunStorageDoc(r)
					casErr = apierr.New("input_expired", "Input has expired")
					return casErr
				}
				newStatus := "answered"
				if p.Approved != nil && !*p.Approved {
					newStatus = "denied"
				}
				in.Status = newStatus
				in.Answer = map[string]any{
					"approved": p.Approved,
					"answer":   p.Answer,
					"message":  p.Message,
					"actor":    p.Actor,
					"at":       p.Now,
				}
				r.Status = model.RunStatusQueued
				r.AdmissionState = "admitted"
				updatedRun = &r
				h.QueuedRuns = append(h.QueuedRuns, toRunStorageDoc(r))
				h.InputRuns = append(h.InputRuns[:idx], h.InputRuns[idx+1:]...)
				upsertRunSummary(h, r)
				rid := r.ID
				s.appendHeadEvent(ctx, h, &rid, "input_resolved", map[string]any{
					"id":     inputID,
					"runId":  r.ID,
					"status": newStatus,
				}, p.Now)
				h.UpdatedAt = p.Now
				return nil
			}
		}
		casErr = apierr.New("input_not_found", fmt.Sprintf("Input '%s' not found", inputID))
		return casErr
	})
	if err != nil {
		if casErr != nil {
			return nil, casErr
		}
		return nil, err
	}
	if updatedRun != nil {
		_, _ = putJSON(ctx, s.blobs, agentRunObjKey(agentID, updatedRun.ID), toRunStorageDoc(*updatedRun))
		_, _ = putJSON(ctx, s.blobs, runnableKey(updatedRun.StartedAt, agentID, updatedRun.ID), runnableQueueDoc{
			AgentID: agentID, RunID: updatedRun.ID, StartedAt: updatedRun.StartedAt,
		})
	}
	return updatedRun, nil
}

func (s *Store) ListRunSteps(ctx context.Context, runID string) ([]model.RunStep, error) {
	ptr, _, err := getJSON[agentKeyPtrDoc](ctx, s.blobs, "run_agent_idx/"+runID+".json")
	if errors.Is(err, store.ErrObjectNotFound) {
		return []model.RunStep{}, nil
	}
	if err != nil {
		return nil, err
	}
	h, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(ptr.AgentID))
	if err != nil {
		return []model.RunStep{}, nil
	}
	var out []model.RunStep
	for _, st := range h.Steps {
		if st.RunID == runID {
			out = append(out, st)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].StepIndex != out[j].StepIndex {
			return out[i].StepIndex < out[j].StepIndex
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func (s *Store) ListAgentEntries(ctx context.Context, agentID string) ([]model.AgentEntry, error) {
	h, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return []model.AgentEntry{}, nil
	}
	if err != nil {
		return nil, err
	}
	return s.loadAllAgentEntries(ctx, &h)
}

func (s *Store) GetEvents(ctx context.Context, agentID string, after int64, latest bool, runID string, limit int) ([]model.AgentEventRecord, int64, error) {
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	h, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return []model.AgentEventRecord{}, after, nil
	}
	if err != nil {
		return nil, after, err
	}
	if latest {
		return []model.AgentEventRecord{}, h.EventSeq, nil
	}

	var all []model.AgentEventRecord
	for _, seg := range h.EventSegments {
		if seg.LastSeq <= after {
			continue
		}
		evs, _, gErr := getJSON[[]model.AgentEventRecord](ctx, s.blobs, seg.Key)
		if gErr == nil {
			all = append(all, evs...)
		}
	}
	all = append(all, h.InlineEvents...)
	sort.Slice(all, func(i, j int) bool { return all[i].Seq < all[j].Seq })

	out := make([]model.AgentEventRecord, 0, min(len(all), limit))
	nextAfter := after
	for _, ev := range all {
		if ev.Seq <= after {
			continue
		}
		if runID != "" && (ev.RunID == nil || *ev.RunID != runID) {
			continue
		}
		out = append(out, ev)
		if ev.Seq > nextAfter {
			nextAfter = ev.Seq
		}
		if len(out) >= limit {
			break
		}
	}
	return out, nextAfter, nil
}

func (s *Store) AppendEvent(ctx context.Context, agentID string, runID *string, typ string, data map[string]any, now int64) (model.AgentEventRecord, error) {
	var ev model.AgentEventRecord
	_, err := casJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID), nil, func(h *agentHead) error {
		ev = s.appendHeadEvent(ctx, h, runID, typ, data, now)
		h.UpdatedAt = now
		return nil
	})
	return ev, err
}

func (s *Store) ReserveEventSeq(ctx context.Context, agentID string) (int64, error) {
	var seq int64
	_, err := casJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID), nil, func(h *agentHead) error {
		h.EventSeq++
		seq = h.EventSeq
		return nil
	})
	return seq, err
}

func (s *Store) ClaimRunnableRuns(ctx context.Context, limit int, now int64) ([]store.RunnableRun, error) {
	if limit <= 0 {
		limit = 20
	}
	metas, err := s.blobs.List(ctx, "queue/runnable/", "", limit*4)
	if err != nil {
		return nil, err
	}
	var out []store.RunnableRun
	for _, m := range metas {
		if len(out) >= limit {
			break
		}
		q, _, gErr := getJSON[runnableQueueDoc](ctx, s.blobs, m.Key)
		if gErr != nil {
			continue
		}
		ag, _, aErr := getJSON[agentConfigDoc](ctx, s.blobs, agentConfigKey(q.AgentID))
		if aErr != nil || ag.Deleting || ag.ForkSeeding {
			if errors.Is(aErr, store.ErrObjectNotFound) {
				_ = s.blobs.Delete(ctx, m.Key)
			}
			continue
		}
		h, _, hErr := getJSON[agentHead](ctx, s.blobs, agentHeadKey(q.AgentID))
		if hErr != nil {
			continue
		}
		run, ok := s.findRunInHead(&h, q.RunID)
		if !ok || run.BatchedInto != nil {
			_ = s.blobs.Delete(ctx, m.Key)
			continue
		}
		if run.Status.IsTerminal() || run.Status == model.RunStatusInputRequired {
			_ = s.blobs.Delete(ctx, m.Key)
			continue
		}
		if run.Status == model.RunStatusQueued && run.AdmissionState == "admitted" {
			if h.ActiveRun != nil && h.ActiveRun.ID != run.ID {
				continue
			}
			if len(h.InputRuns) > 0 {
				continue
			}
			out = append(out, store.RunnableRun{RunID: run.ID, AgentID: q.AgentID, Status: run.Status})
			continue
		}
		if run.Status == model.RunStatusRunning {
			if run.ActiveParkID != nil && *run.ActiveParkID != "" {
				if w, wErr := s.GetParkedWait(ctx, q.AgentID, *run.ActiveParkID); wErr == nil && (w.State == "parked" || w.State == "pending") {
					continue
				}
			}
			lease, _, lErr := getJSON[model.AgentLease](ctx, s.blobs, agentLeaseKey(q.AgentID))
			if errors.Is(lErr, store.ErrObjectNotFound) || (lErr == nil && lease.ExpiresAt <= now) {
				out = append(out, store.RunnableRun{RunID: run.ID, AgentID: q.AgentID, Status: run.Status})
			}
		}
	}
	return out, nil
}

func (s *Store) AcquireAgentLease(ctx context.Context, agentID, ownerID string, ttl time.Duration, now int64) (model.AgentLease, error) {
	var casErr error
	exp := now + ttl.Milliseconds()
	lease, err := casJSON[model.AgentLease](ctx, s.blobs, agentLeaseKey(agentID), func() *model.AgentLease {
		return &model.AgentLease{AgentID: agentID, OwnerID: ownerID, Epoch: 0, ExpiresAt: exp}
	}, func(cur *model.AgentLease) error {
		if cur.Epoch > 0 && cur.OwnerID != ownerID && cur.ExpiresAt > now {
			casErr = store.ErrLeaseHeld
			return casErr
		}
		cur.AgentID = agentID
		cur.OwnerID = ownerID
		cur.Epoch++
		cur.ExpiresAt = exp
		return nil
	})
	if err != nil {
		if casErr != nil {
			return model.AgentLease{}, casErr
		}
		return model.AgentLease{}, err
	}

	var headErr error
	_, err = casJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID), func() *agentHead {
		return &agentHead{AgentID: agentID, FenceEpoch: lease.Epoch, UpdatedAt: now}
	}, func(h *agentHead) error {
		if h.FenceEpoch > lease.Epoch {
			headErr = store.ErrLeaseHeld
			return headErr
		}
		h.FenceEpoch = lease.Epoch
		h.UpdatedAt = now
		return nil
	})
	if err != nil {
		if headErr != nil {
			return model.AgentLease{}, headErr
		}
		return model.AgentLease{}, err
	}
	return lease, nil
}

func (s *Store) RenewAgentLease(ctx context.Context, lease model.AgentLease, ttl time.Duration, now int64) (model.AgentLease, error) {
	var casErr error
	exp := now + ttl.Milliseconds()
	updated, err := casJSON[model.AgentLease](ctx, s.blobs, agentLeaseKey(lease.AgentID), nil, func(cur *model.AgentLease) error {
		if cur.OwnerID != lease.OwnerID || cur.Epoch != lease.Epoch {
			casErr = store.ErrLeaseLost
			return casErr
		}
		cur.ExpiresAt = exp
		return nil
	})
	if err != nil {
		if errors.Is(err, store.ErrNotFound) || casErr != nil {
			return model.AgentLease{}, store.ErrLeaseLost
		}
		return model.AgentLease{}, err
	}
	return updated, nil
}

func (s *Store) ReleaseAgentLease(ctx context.Context, lease model.AgentLease) error {
	cur, etag, err := getJSON[model.AgentLease](ctx, s.blobs, agentLeaseKey(lease.AgentID))
	if errors.Is(err, store.ErrObjectNotFound) || err != nil {
		return nil
	}
	if cur.OwnerID != lease.OwnerID || cur.Epoch != lease.Epoch {
		return nil
	}
	cur.ExpiresAt = 0
	b, _ := json.Marshal(cur)
	if _, pErr := s.blobs.PutIfMatch(ctx, agentLeaseKey(lease.AgentID), etag, b, "application/json"); pErr != nil {
		return nil
	}
	_ = s.blobs.Delete(ctx, agentLeaseKey(lease.AgentID))
	return nil
}
