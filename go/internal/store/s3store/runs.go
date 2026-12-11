package s3store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/crypto"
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

type eventManifestDoc struct {
	PrevKey  string            `json:"prevKey,omitempty"`
	FirstSeq int64             `json:"firstSeq"`
	LastSeq  int64             `json:"lastSeq"`
	Segments []eventSegmentRef `json:"segments"`
}

type inputStorageDoc struct {
	model.PendingInputView
	Answer any `json:"answer,omitempty"`
}

// runStorageDoc preserves model.RunRecord fields marked `json:"-"` and internal durability state across S3 JSON serialization.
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
	FinalTurnCommitted   bool              `json:"finalTurnCommitted,omitempty"`
	ActiveParkID         *string           `json:"activeParkId,omitempty"`
	ParkKind             string            `json:"parkKind,omitempty"`
	TextRef              *model.BlobRef    `json:"textRef,omitempty"`
	Attachments          []model.BlobRef   `json:"attachments,omitempty"`
	Slimmed              bool              `json:"slimmed,omitempty"`
	RunRev               int64             `json:"runRev,omitempty"`
	RunnableKey          string            `json:"runnableKey,omitempty"`
	SlotToken            string            `json:"slotToken,omitempty"`
	UserEntryRecorded    bool              `json:"userEntryRecorded,omitempty"`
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
		FinalTurnCommitted:   r.FinalTurnCommitted,
		ActiveParkID:         r.ActiveParkID,
		ParkKind:             r.ParkKind,
		TextRef:              r.TextRef,
		Attachments:          r.Attachments,
		InputDocs:            inDocs,
	}
}

func toRunStorageDocPreservingMeta(r model.RunRecord, prev runStorageDoc, bumpRev bool) runStorageDoc {
	d := toRunStorageDoc(r)
	d.RunRev = prev.RunRev
	if bumpRev {
		d.RunRev++
	}
	d.RunnableKey = prev.RunnableKey
	d.SlotToken = prev.SlotToken
	d.UserEntryRecorded = prev.UserEntryRecorded
	return d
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
	r.FinalTurnCommitted = d.FinalTurnCommitted
	r.ActiveParkID = d.ActiveParkID
	r.ParkKind = d.ParkKind
	r.TextRef = d.TextRef
	r.Attachments = d.Attachments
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
	AgentID               string                       `json:"agentId"`
	TenantID              string                       `json:"tenantId"`
	FenceEpoch            int64                        `json:"fenceEpoch"`
	FenceOwner            string                       `json:"fenceOwner,omitempty"`
	EntrySeq              int64                        `json:"entrySeq"`
	ActiveFromSeq         int64                        `json:"activeFromSeq,omitempty"`
	EventSeq              int64                        `json:"eventSeq"`
	JournalArchiveKey     string                       `json:"journalArchiveKey,omitempty"`
	JournalArchiveLastSeq int64                        `json:"journalArchiveLastSeq,omitempty"`
	EventArchiveKey       string                       `json:"eventArchiveKey,omitempty"`
	Segments              []journalSegmentRef          `json:"segments"`
	EventSegments         []eventSegmentRef            `json:"eventSegments"`
	InlineEvents          []model.AgentEventRecord     `json:"inlineEvents"`
	ActiveRun             *runStorageDoc               `json:"activeRun,omitempty"`
	QueuedRuns            []runStorageDoc              `json:"queuedRuns,omitempty"`
	InputRuns             []runStorageDoc              `json:"inputRuns,omitempty"`
	Steps                 []model.RunStep              `json:"steps,omitempty"`
	Steers                []model.AgentSteer           `json:"steers,omitempty"`
	RunSummaries          []runStorageDoc              `json:"runSummaries,omitempty"`
	PendingSettlements    []model.SettlementOutboxItem `json:"pendingSettlements,omitempty"`
	RecentIdempKeys       map[string]string            `json:"recentIdempKeys,omitempty"`
	RecentIdempOrder      []string                     `json:"recentIdempOrder,omitempty"`
	SteerSeq              int64                        `json:"steerSeq"`
	CrashStrikes          int                          `json:"crashStrikes"`
	CrashStrikesAt        int64                        `json:"crashStrikesAt"`
	UpdatedAt             int64                        `json:"updatedAt"`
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
	Token     string `json:"token,omitempty"`
	ExpiresAt int64  `json:"expiresAt"`
}

type slotPtrDoc struct {
	TenantID string `json:"tenantId"`
	AgentID  string `json:"agentId"`
	Token    string `json:"token,omitempty"`
}

type rateBucketDoc struct {
	Tokens       float64 `json:"tokens"`
	LastRefillMs int64   `json:"lastRefillMs"`
}

func activeAgentKey(aid string) string { return "active_agents/" + aid + ".json" }

func runnableShard(agentID string) string {
	return hashHex(agentID)[:1]
}

func runnableKey(startedAt int64, agentID, runID string) string {
	return fmt.Sprintf("queue/runnable/%s/%013d_%s_%s.json", runnableShard(agentID), startedAt, agentID, runID)
}

func runnableKeyWithNonce(startedAt int64, agentID, runID, nonce string) string {
	if nonce == "" {
		return runnableKey(startedAt, agentID, runID)
	}
	return fmt.Sprintf("queue/runnable/%s/%013d_%s_%s_%s.json", runnableShard(agentID), startedAt, agentID, runID, nonce)
}

func slotPtrKey(runID string) string { return "slots_by_run/" + runID + ".json" }
func rateBucketKey(tid, b string) string {
	return "tenants/" + tid + "/ratelimit/" + urlSafe(b) + ".json"
}

// appendHeadEvent appends an event in memory inside agentHead without performing S3 I/O inside a CAS closure.
func appendHeadEvent(h *agentHead, runID *string, typ string, data map[string]any, now int64) model.AgentEventRecord {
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
	return ev
}

// flushEventsIfNeeded spills full inline event batches to immutable S3 segments outside the CAS mutate closure,
// archiving older segment references into manifest chains so head.json stays bounded without losing any events.
func (s *Store) flushEventsIfNeeded(ctx context.Context, agentID string, lease *model.AgentLease) error {
	for attempt := 0; attempt < 8; attempt++ {
		h, etag, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID))
		if err != nil || len(h.InlineEvents) < s.journalBatchEvents {
			return nil
		}
		if lease != nil && !leaseMatchesHead(&h, *lease) {
			return store.ErrLeaseLost
		}

		segEvents := append([]model.AgentEventRecord(nil), h.InlineEvents...)
		firstSeq := segEvents[0].Seq
		lastSeq := segEvents[len(segEvents)-1].Seq
		segKey := fmt.Sprintf("agents/%s/events/seg_%010d_%010d_%s.json", agentID, firstSeq, lastSeq, crypto.RandomID("e", 4))
		if lease != nil {
			segKey = fmt.Sprintf("agents/%s/events/e%010d/seg_%010d_%010d_%s.json", agentID, lease.Epoch, firstSeq, lastSeq, crypto.RandomID("e", 4))
		}
		segBytes, mErr := json.Marshal(segEvents)
		if mErr != nil {
			return mErr
		}
		if _, pErr := s.blobs.PutIfNotExists(ctx, segKey, segBytes, "application/json"); pErr != nil && !errors.Is(pErr, store.ErrPreconditionFailed) {
			return pErr
		}

		h.EventSegments = append(h.EventSegments, eventSegmentRef{
			Key:      segKey,
			FirstSeq: firstSeq,
			LastSeq:  lastSeq,
		})
		h.InlineEvents = nil

		maxEvSegs := s.maxHeadEventSegments()
		if len(h.EventSegments) > maxEvSegs {
			rollN := len(h.EventSegments) - max(1, maxEvSegs/2)
			toArchive := append([]eventSegmentRef(nil), h.EventSegments[:rollN]...)
			manKey := fmt.Sprintf("agents/%s/events/manifest_%010d_%010d_%s.json",
				agentID, toArchive[0].FirstSeq, toArchive[len(toArchive)-1].LastSeq, crypto.RandomID("m", 4))
			if lease != nil {
				manKey = fmt.Sprintf("agents/%s/events/e%010d/manifest_%010d_%010d_%s.json",
					agentID, lease.Epoch, toArchive[0].FirstSeq, toArchive[len(toArchive)-1].LastSeq, crypto.RandomID("m", 4))
			}
			man := eventManifestDoc{
				PrevKey:  h.EventArchiveKey,
				FirstSeq: toArchive[0].FirstSeq,
				LastSeq:  toArchive[len(toArchive)-1].LastSeq,
				Segments: toArchive,
			}
			manBytes, mErr := json.Marshal(man)
			if mErr != nil {
				return mErr
			}
			if _, mErr := s.blobs.PutIfNotExists(ctx, manKey, manBytes, "application/json"); mErr != nil && !errors.Is(mErr, store.ErrPreconditionFailed) {
				return mErr
			}
			h.EventArchiveKey = manKey
			h.EventSegments = append([]eventSegmentRef(nil), h.EventSegments[rollN:]...)
		}

		b, mErr := json.Marshal(h)
		if mErr != nil {
			return mErr
		}
		if _, cErr := s.blobs.PutIfMatch(ctx, agentHeadKey(agentID), etag, b, "application/json"); cErr != nil {
			if errors.Is(cErr, store.ErrPreconditionFailed) {
				backoffCAS(ctx, attempt)
				continue
			}
			return cErr
		}
		return nil
	}
	return nil
}

func (s *Store) putRunArchiveMonotonic(ctx context.Context, agentID string, doc runStorageDoc) error {
	key := agentRunObjKey(agentID, doc.ID)
	_, err := casJSON[runStorageDoc](ctx, s.blobs, key, func() *runStorageDoc {
		cp := doc
		return &cp
	}, func(cur *runStorageDoc) error {
		if cur.RunRev > doc.RunRev {
			return nil
		}
		if cur.Status.IsTerminal() && !doc.Status.IsTerminal() {
			return nil
		}
		if cur.RunRev == doc.RunRev && !cur.Slimmed && doc.Slimmed {
			return nil
		}
		*cur = doc
		return nil
	})
	return err
}

const listRunsFullSummaryWindow = 100

func slimTerminalSummary(d runStorageDoc) runStorageDoc {
	if !d.Status.IsTerminal() || d.Slimmed {
		return d
	}
	d.Slimmed = true
	if len(d.Prompt) > 512 {
		d.Prompt = d.Prompt[:512]
	}
	if len(d.Text) > 512 {
		d.Text = d.Text[:512]
	}
	d.Output = nil
	d.OutputSchema = nil
	return d
}

func (s *Store) upsertRunSummaryDoc(h *agentHead, doc runStorageDoc) {
	replaced := false
	for i := range h.RunSummaries {
		if h.RunSummaries[i].ID == doc.ID {
			h.RunSummaries[i] = doc
			replaced = true
			break
		}
	}
	if !replaced {
		h.RunSummaries = append([]runStorageDoc{doc}, h.RunSummaries...)
	}

	maxSummaries := s.maxHeadRunSummaries()
	nonTermCount := 0
	for i := range h.RunSummaries {
		if i >= listRunsFullSummaryWindow && h.RunSummaries[i].Status.IsTerminal() {
			h.RunSummaries[i] = slimTerminalSummary(h.RunSummaries[i])
		}
		if !h.RunSummaries[i].Status.IsTerminal() {
			nonTermCount++
		}
	}
	if len(h.RunSummaries) <= maxSummaries {
		return
	}
	termBudget := max(0, maxSummaries-nonTermCount)
	termKept := 0
	trimmed := make([]runStorageDoc, 0, min(len(h.RunSummaries), maxSummaries+nonTermCount))
	for i := range h.RunSummaries {
		rs := h.RunSummaries[i]
		if !rs.Status.IsTerminal() {
			trimmed = append(trimmed, rs)
			continue
		}
		if termKept < termBudget {
			if i >= listRunsFullSummaryWindow {
				rs = slimTerminalSummary(rs)
			}
			trimmed = append(trimmed, rs)
			termKept++
		}
	}
	h.RunSummaries = trimmed
}

func removeRunSteps(h *agentHead, runID string) {
	if len(h.Steps) == 0 || runID == "" {
		return
	}
	keep := h.Steps[:0]
	for _, st := range h.Steps {
		if st.RunID != runID {
			keep = append(keep, st)
		}
	}
	h.Steps = keep
}

func (s *Store) trimHeadSteps(h *agentHead) {
	maxSteps := s.maxHeadSteps()
	if maxSteps <= 0 || len(h.Steps) <= maxSteps {
		return
	}
	activeCount := 0
	for _, st := range h.Steps {
		if st.Status == "running" || st.Status == "pending" || st.Status == "waiting" {
			activeCount++
		}
	}
	termBudget := max(0, maxSteps-activeCount)
	keep := make([]bool, len(h.Steps))
	termKept := 0
	for i := len(h.Steps) - 1; i >= 0; i-- {
		st := h.Steps[i]
		if st.Status == "running" || st.Status == "pending" || st.Status == "waiting" {
			keep[i] = true
			continue
		}
		if termKept < termBudget {
			keep[i] = true
			termKept++
		}
	}
	trimmed := make([]model.RunStep, 0, activeCount+termKept)
	for i, st := range h.Steps {
		if keep[i] {
			trimmed = append(trimmed, st)
		}
	}
	h.Steps = trimmed
}

func (s *Store) recordHeadIdempKey(h *agentHead, idempHash, runID string) {
	if idempHash == "" {
		return
	}
	if h.RecentIdempKeys == nil {
		h.RecentIdempKeys = make(map[string]string)
	}
	if len(h.RecentIdempKeys) > 0 && len(h.RecentIdempOrder) == 0 {
		existing := make([]string, 0, len(h.RecentIdempKeys))
		for k := range h.RecentIdempKeys {
			existing = append(existing, k)
		}
		sort.Strings(existing)
		h.RecentIdempOrder = existing
	}
	if _, exists := h.RecentIdempKeys[idempHash]; exists {
		filtered := h.RecentIdempOrder[:0]
		for _, k := range h.RecentIdempOrder {
			if k != idempHash {
				filtered = append(filtered, k)
			}
		}
		h.RecentIdempOrder = filtered
	}
	h.RecentIdempKeys[idempHash] = runID
	h.RecentIdempOrder = append(h.RecentIdempOrder, idempHash)

	maxKeys := s.maxHeadIdempKeys()
	for maxKeys > 0 && len(h.RecentIdempKeys) > maxKeys && len(h.RecentIdempOrder) > 0 {
		oldest := h.RecentIdempOrder[0]
		h.RecentIdempOrder = h.RecentIdempOrder[1:]
		if oldest != idempHash {
			delete(h.RecentIdempKeys, oldest)
		}
	}
}

func (s *Store) findRunDocInHead(h *agentHead, runID string) (runStorageDoc, bool) {
	if h.ActiveRun != nil && h.ActiveRun.ID == runID {
		return *h.ActiveRun, true
	}
	for i := range h.QueuedRuns {
		if h.QueuedRuns[i].ID == runID {
			return h.QueuedRuns[i], true
		}
	}
	for i := range h.InputRuns {
		if h.InputRuns[i].ID == runID {
			return h.InputRuns[i], true
		}
	}
	for i := range h.RunSummaries {
		if h.RunSummaries[i].ID == runID {
			return h.RunSummaries[i], true
		}
	}
	return runStorageDoc{}, false
}

func (s *Store) findRunInHead(h *agentHead, runID string) (*model.RunRecord, bool) {
	doc, ok := s.findRunDocInHead(h, runID)
	if !ok {
		return nil, false
	}
	m := doc.toModel()
	return &m, true
}

func isArchiveAtLeastAsFresh(archive, head runStorageDoc) bool {
	if head.Status.IsTerminal() && !archive.Status.IsTerminal() {
		return false
	}
	if archive.RunRev < head.RunRev {
		return false
	}
	if archive.RunRev == head.RunRev {
		if head.EndedAt != nil && archive.EndedAt == nil {
			return false
		}
		if head.Status != archive.Status {
			return false
		}
	}
	return true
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

func (s *Store) CreateRun(ctx context.Context, run model.RunRecord) (*model.RunRecord, error) {
	run.NormalizeSlices()
	if run.WhileRunning == "" {
		run.WhileRunning = "queue"
	}
	if run.AdmissionState == "" {
		run.AdmissionState = "admitted"
	}
	var idempHash string
	if run.IdempotencyKey != nil && *run.IdempotencyKey != "" {
		idempHash = hashHex(*run.IdempotencyKey)
		if existing, _, gErr := getJSON[idempRunRef](ctx, s.blobs, agentIdempKey(run.AgentID, idempHash)); gErr == nil && existing.RunID != "" {
			if rec, rErr := s.GetRun(ctx, run.AgentID, existing.RunID); rErr == nil {
				return rec, nil
			}
			// Stale idempotency marker without stored run: repair rather than poison forever.
		}
	}

	// Register active agent BEFORE mutating head so orphan reconciler can always discover it.
	_, _ = putJSON(ctx, s.blobs, activeAgentKey(run.AgentID), agentKeyPtrDoc{AgentID: run.AgentID})

	var supersededArchived []runStorageDoc
	var existingRunID string
	var createdDoc runStorageDoc
	_, err := casJSON[agentHead](ctx, s.blobs, agentHeadKey(run.AgentID), func() *agentHead {
		return &agentHead{AgentID: run.AgentID, TenantID: run.TenantID}
	}, func(h *agentHead) error {
		supersededArchived = supersededArchived[:0]
		existingRunID = ""
		if idempHash != "" {
			if h.RecentIdempKeys == nil {
				h.RecentIdempKeys = map[string]string{}
			}
			if prevID := h.RecentIdempKeys[idempHash]; prevID != "" {
				existingRunID = prevID
				return nil
			}
		}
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
				archived := toRunStorageDocPreservingMeta(ir, idoc, true)
				archived.RunnableKey = ""
				s.upsertRunSummaryDoc(h, archived)
				supersededArchived = append(supersededArchived, archived)
			}
			h.InputRuns = nil
		}
		createdDoc = toRunStorageDoc(run)
		createdDoc.RunRev = 1
		createdDoc.RunnableKey = runnableKey(run.StartedAt, run.AgentID, run.ID)
		h.QueuedRuns = append(h.QueuedRuns, createdDoc)
		s.upsertRunSummaryDoc(h, createdDoc)
		if idempHash != "" {
			s.recordHeadIdempKey(h, idempHash, run.ID)
		}
		h.UpdatedAt = run.StartedAt
		return nil
	})
	if err != nil {
		return nil, err
	}
	if existingRunID != "" {
		if idempHash != "" {
			_, _ = putJSON(ctx, s.blobs, agentIdempKey(run.AgentID, idempHash), idempRunRef{RunID: existingRunID})
		}
		rec, gErr := s.GetRun(ctx, run.AgentID, existingRunID)
		if gErr == nil && rec.Status == model.RunStatusQueued && rec.AdmissionState != "queued" {
			_, _ = putJSONIfNotExists(ctx, s.blobs, runnableKey(rec.StartedAt, rec.AgentID, rec.ID), runnableQueueDoc{
				AgentID: rec.AgentID, RunID: rec.ID, StartedAt: rec.StartedAt,
			})
		}
		return rec, gErr
	}

	_, _ = putJSON(ctx, s.blobs, "run_agent_idx/"+run.ID+".json", agentKeyPtrDoc{AgentID: run.AgentID})
	for _, sr := range supersededArchived {
		_ = s.putRunArchiveMonotonic(ctx, run.AgentID, sr)
	}
	if err := s.putRunArchiveMonotonic(ctx, run.AgentID, createdDoc); err != nil {
		return nil, err
	}
	if idempHash != "" {
		_, _ = putJSON(ctx, s.blobs, agentIdempKey(run.AgentID, idempHash), idempRunRef{RunID: run.ID})
	}
	if createdDoc.AdmissionState != "queued" {
		if _, err := putJSONIfNotExists(ctx, s.blobs, createdDoc.RunnableKey, runnableQueueDoc{
			AgentID: run.AgentID, RunID: run.ID, StartedAt: run.StartedAt,
		}); err != nil && !errors.Is(err, store.ErrPreconditionFailed) {
			return nil, err
		}
	}
	return s.GetRun(ctx, run.AgentID, run.ID)
}

func (s *Store) GetRun(ctx context.Context, agentID, runID string) (*model.RunRecord, error) {
	var slimHead *runStorageDoc
	if h, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID)); err == nil {
		if doc, ok := s.findRunDocInHead(&h, runID); ok {
			if !doc.Slimmed {
				m := doc.toModel()
				return &m, nil
			}
			slimHead = &doc
		}
	}
	doc, _, err := getJSON[runStorageDoc](ctx, s.blobs, agentRunObjKey(agentID, runID))
	if err != nil {
		if slimHead != nil && errors.Is(err, store.ErrObjectNotFound) {
			_ = s.putRunArchiveMonotonic(ctx, agentID, *slimHead)
			m := slimHead.toModel()
			return &m, nil
		}
		if errors.Is(err, store.ErrObjectNotFound) {
			return nil, store.ErrNotFound
		}
		return nil, err
	}
	if slimHead != nil && !isArchiveAtLeastAsFresh(doc, *slimHead) {
		_ = s.putRunArchiveMonotonic(ctx, agentID, *slimHead)
		m := slimHead.toModel()
		return &m, nil
	}
	m := doc.toModel()
	return &m, nil
}

func (s *Store) GetRunByIdempotencyKey(ctx context.Context, agentID, key string) (*model.RunRecord, error) {
	keyHash := hashHex(key)
	if ref, _, err := getJSON[idempRunRef](ctx, s.blobs, agentIdempKey(agentID, keyHash)); err == nil && ref.RunID != "" {
		return s.GetRun(ctx, agentID, ref.RunID)
	}
	if h, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID)); err == nil {
		if rid := h.RecentIdempKeys[keyHash]; rid != "" {
			return s.GetRun(ctx, agentID, rid)
		}
	}
	return nil, store.ErrNotFound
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
	followerDoc := toRunStorageDoc(followerRun)
	followerDoc.RunRev = 1
	_, err := casJSON[agentHead](ctx, s.blobs, agentHeadKey(followerRun.AgentID), func() *agentHead {
		return &agentHead{AgentID: followerRun.AgentID, TenantID: followerRun.TenantID}
	}, func(h *agentHead) error {
		h.SteerSeq++
		steer.ID = h.SteerSeq
		h.Steers = append(h.Steers, steer)
		s.upsertRunSummaryDoc(h, followerDoc)
		if followerRun.IdempotencyKey != nil && *followerRun.IdempotencyKey != "" {
			s.recordHeadIdempKey(h, hashHex(*followerRun.IdempotencyKey), followerRun.ID)
		}
		h.UpdatedAt = steer.CreatedAt
		return nil
	})
	if err != nil {
		return nil, err
	}
	_ = s.putRunArchiveMonotonic(ctx, followerRun.AgentID, followerDoc)
	if followerRun.IdempotencyKey != nil && *followerRun.IdempotencyKey != "" {
		_, _ = putJSONIfNotExists(ctx, s.blobs, agentIdempKey(followerRun.AgentID, hashHex(*followerRun.IdempotencyKey)), idempRunRef{RunID: followerRun.ID})
	}
	return s.GetRun(ctx, followerRun.AgentID, followerRun.ID)
}

type slotReleaseTarget struct {
	runID     string
	slotToken string
}

func (s *Store) CancelRun(ctx context.Context, agentID, runID string, now int64) (*model.RunRecord, error) {
	var casErr error
	var cancelledDocs []runStorageDoc
	var removedRunnableKeys []string
	var slotTargets []slotReleaseTarget
	var clearParkIDs []string
	var targetRun *model.RunRecord

	_, err := casJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID), nil, func(h *agentHead) error {
		cancelledDocs = cancelledDocs[:0]
		removedRunnableKeys = removedRunnableKeys[:0]
		slotTargets = slotTargets[:0]
		clearParkIDs = clearParkIDs[:0]
		targetRun = nil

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

		markCancel := func(prev runStorageDoc) {
			r := prev.toModel()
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
			if prev.RunnableKey != "" {
				removedRunnableKeys = append(removedRunnableKeys, prev.RunnableKey)
			}
			removedRunnableKeys = append(removedRunnableKeys, runnableKey(r.StartedAt, agentID, r.ID))
			slotTargets = append(slotTargets, slotReleaseTarget{runID: r.ID, slotToken: prev.SlotToken})

			doc := toRunStorageDocPreservingMeta(r, prev, true)
			doc.RunnableKey = ""
			doc.SlotToken = ""
			s.upsertRunSummaryDoc(h, doc)
			removeRunSteps(h, r.ID)
			cancelledDocs = append(cancelledDocs, doc)
			if r.ID == runID {
				cp := r
				targetRun = &cp
			}
		}

		if h.ActiveRun != nil && h.ActiveRun.ID == runID {
			markCancel(*h.ActiveRun)
			h.ActiveRun = nil
		}
		var remainQ []runStorageDoc
		for _, qd := range h.QueuedRuns {
			if qd.ID == runID || (qd.BatchedInto != nil && *qd.BatchedInto == runID) {
				markCancel(qd)
				continue
			}
			remainQ = append(remainQ, qd)
		}
		h.QueuedRuns = remainQ

		var remainI []runStorageDoc
		for _, id := range h.InputRuns {
			if id.ID == runID {
				markCancel(id)
				continue
			}
			remainI = append(remainI, id)
		}
		h.InputRuns = remainI

		for i := range h.RunSummaries {
			if h.RunSummaries[i].BatchedInto != nil && *h.RunSummaries[i].BatchedInto == runID && !h.RunSummaries[i].Status.IsTerminal() {
				fr := h.RunSummaries[i].toModel()
				fr.Status = model.RunStatusCancelled
				fr.EndedAt = &now
				fr.Error = errShape
				fd := toRunStorageDocPreservingMeta(fr, h.RunSummaries[i], true)
				h.RunSummaries[i] = fd
				cancelledDocs = append(cancelledDocs, fd)
			}
		}
		appendHeadEvent(h, &runID, "run_cancelled", map[string]any{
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
	for _, r := range cancelledDocs {
		_ = s.putRunArchiveMonotonic(ctx, agentID, r)
	}
	for _, st := range slotTargets {
		_ = s.releaseSlotWithToken(ctx, st.runID, st.slotToken)
	}
	for _, rk := range removedRunnableKeys {
		_ = s.blobs.Delete(ctx, rk)
	}
	for _, pid := range clearParkIDs {
		_ = s.ClearParkedWait(ctx, agentID, pid, false)
	}
	for _, r := range cancelledDocs {
		if ref, _ := s.PopChildRunWaiter(ctx, r.ID); ref != nil {
			sig := model.ParkedSignalPayload{OK: false, Error: "Child run cancelled", At: now}
			_, _, _ = s.DeliverParkedSignal(ctx, ref.ParentAgentID, ref.WaitID, ref.ParentTenantID, ref.ParentRunID, sig, now)
		}
	}
	_ = s.flushEventsIfNeeded(ctx, agentID, nil)
	if targetRun != nil {
		return targetRun, nil
	}
	return s.GetRun(ctx, agentID, runID)
}

func (s *Store) AbortRuns(ctx context.Context, agentID string, keepQueued, supersedeInputs bool, now int64) ([]string, error) {
	var cancelled []string
	var cancelledDocs []runStorageDoc
	var removeRunnables []string
	var slotTargets []slotReleaseTarget
	var clearParkIDs []string

	_, err := casJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID), nil, func(h *agentHead) error {
		cancelled = cancelled[:0]
		cancelledDocs = cancelledDocs[:0]
		removeRunnables = removeRunnables[:0]
		slotTargets = slotTargets[:0]
		clearParkIDs = clearParkIDs[:0]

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
			if d.RunnableKey != "" {
				removeRunnables = append(removeRunnables, d.RunnableKey)
			}
			removeRunnables = append(removeRunnables, runnableKey(r.StartedAt, agentID, r.ID))
			slotTargets = append(slotTargets, slotReleaseTarget{runID: r.ID, slotToken: d.SlotToken})

			doc := toRunStorageDocPreservingMeta(r, d, true)
			doc.RunnableKey = ""
			doc.SlotToken = ""
			s.upsertRunSummaryDoc(h, doc)
			removeRunSteps(h, r.ID)
			cancelled = append(cancelled, r.ID)
			cancelledDocs = append(cancelledDocs, doc)
			rid := r.ID
			appendHeadEvent(h, &rid, "run_cancelled", map[string]any{"runId": r.ID, "error": errShape}, now)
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
		_ = s.putRunArchiveMonotonic(ctx, agentID, d)
	}
	for _, st := range slotTargets {
		_ = s.releaseSlotWithToken(ctx, st.runID, st.slotToken)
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
	_ = s.flushEventsIfNeeded(ctx, agentID, nil)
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
	var updatedDoc runStorageDoc

	_, err := casJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID), nil, func(h *agentHead) error {
		casErr = nil
		updatedRun = nil
		for idx := range h.InputRuns {
			prev := h.InputRuns[idx]
			r := prev.toModel()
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
					h.InputRuns[idx] = toRunStorageDocPreservingMeta(r, prev, true)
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
				updatedDoc = toRunStorageDocPreservingMeta(r, prev, true)
				updatedDoc.RunnableKey = runnableKeyWithNonce(r.StartedAt, agentID, r.ID, crypto.RandomID("w", 3))
				updatedDoc.SlotToken = ""
				updatedRun = &r
				h.QueuedRuns = append(h.QueuedRuns, updatedDoc)
				h.InputRuns = append(h.InputRuns[:idx], h.InputRuns[idx+1:]...)
				s.upsertRunSummaryDoc(h, updatedDoc)
				rid := r.ID
				appendHeadEvent(h, &rid, "input_resolved", map[string]any{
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
		_, _ = putJSON(ctx, s.blobs, activeAgentKey(agentID), agentKeyPtrDoc{AgentID: agentID})
		_ = s.putRunArchiveMonotonic(ctx, agentID, updatedDoc)
		_, _ = putJSON(ctx, s.blobs, updatedDoc.RunnableKey, runnableQueueDoc{
			AgentID: agentID, RunID: updatedRun.ID, StartedAt: updatedRun.StartedAt,
		})
	}
	_ = s.flushEventsIfNeeded(ctx, agentID, nil)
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
	return s.loadAgentEntriesSince(ctx, &h, 0)
}

func (s *Store) ListActiveAgentEntries(ctx context.Context, agentID string) ([]model.AgentEntry, error) {
	h, _, err := getJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return []model.AgentEntry{}, nil
	}
	if err != nil {
		return nil, err
	}
	return s.loadAgentEntriesSince(ctx, &h, h.ActiveFromSeq)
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

	var matchedRefs []eventSegmentRef
	if h.EventArchiveKey != "" {
		var chained [][]eventSegmentRef
		archKey := h.EventArchiveKey
		visited := map[string]bool{}
		for archKey != "" && !visited[archKey] {
			visited[archKey] = true
			man, _, mErr := getJSON[eventManifestDoc](ctx, s.blobs, archKey)
			if mErr != nil {
				return nil, after, fmt.Errorf("load event archive %s: %w", archKey, mErr)
			}
			if man.LastSeq <= after {
				break
			}
			chained = append(chained, man.Segments)
			archKey = man.PrevKey
		}
		for i := len(chained) - 1; i >= 0; i-- {
			for _, seg := range chained[i] {
				if seg.LastSeq > after {
					matchedRefs = append(matchedRefs, seg)
				}
			}
		}
	}
	for _, seg := range h.EventSegments {
		if seg.LastSeq > after {
			matchedRefs = append(matchedRefs, seg)
		}
	}

	var all []model.AgentEventRecord
	for _, seg := range matchedRefs {
		evs, _, gErr := getJSON[[]model.AgentEventRecord](ctx, s.blobs, seg.Key)
		if gErr != nil {
			return nil, after, fmt.Errorf("load event segment %s: %w", seg.Key, gErr)
		}
		all = append(all, evs...)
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
		ev = appendHeadEvent(h, runID, typ, data, now)
		h.UpdatedAt = now
		return nil
	})
	if err != nil {
		return model.AgentEventRecord{}, err
	}
	_ = s.flushEventsIfNeeded(ctx, agentID, nil)
	return ev, nil
}

func (s *Store) AppendEventFenced(ctx context.Context, lease model.AgentLease, runID *string, typ string, data map[string]any, now int64) (model.AgentEventRecord, error) {
	var ev model.AgentEventRecord
	_, err := s.casHeadFenced(ctx, lease, func(h *agentHead) error {
		ev = appendHeadEvent(h, runID, typ, data, now)
		h.UpdatedAt = now
		return nil
	})
	if err != nil {
		return model.AgentEventRecord{}, err
	}
	_ = s.flushEventsIfNeeded(ctx, lease.AgentID, &lease)
	return ev, nil
}

func (s *Store) ClaimRunnableRuns(ctx context.Context, limit int, now int64) ([]store.RunnableRun, error) {
	if limit <= 0 {
		limit = 20
	}
	pageSize := max(limit*2, 32)
	startShard := int((s.runnableShard.Add(1) - 1) % QueueShardCount)

	var out []store.RunnableRun
	seenRun := make(map[string]bool, limit*2)

	for off := 0; off < QueueShardCount && len(out) < limit; off++ {
		sh := (startShard + off) % QueueShardCount
		prefix := fmt.Sprintf("queue/runnable/%x/", sh)

		s.cursorMu.Lock()
		after := s.runnableCursors[sh]
		s.cursorMu.Unlock()

		metas, err := s.blobs.List(ctx, prefix, after, pageSize)
		if err != nil {
			return nil, err
		}
		if len(metas) == 0 && after != "" {
			after = ""
			metas, err = s.blobs.List(ctx, prefix, "", pageSize)
			if err != nil {
				return nil, err
			}
		}

		brokeEarly := false
		lastKey := ""
		for _, m := range metas {
			if len(out) >= limit {
				brokeEarly = true
				break
			}
			lastKey = m.Key
			q, _, gErr := getJSON[runnableQueueDoc](ctx, s.blobs, m.Key)
			if gErr != nil || seenRun[q.RunID] {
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
			s.materializePendingSettlements(ctx, &h)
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
				if lease, _, lErr := getJSON[model.AgentLease](ctx, s.blobs, agentLeaseKey(q.AgentID)); lErr == nil && lease.ExpiresAt > now {
					continue
				}
				seenRun[run.ID] = true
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
					seenRun[run.ID] = true
					out = append(out, store.RunnableRun{RunID: run.ID, AgentID: q.AgentID, Status: run.Status})
				}
			}
		}
		nextCursor := ""
		if (brokeEarly || len(metas) >= pageSize) && lastKey != "" {
			nextCursor = lastKey
		}
		s.cursorMu.Lock()
		s.runnableCursors[sh] = nextCursor
		s.cursorMu.Unlock()
	}
	return out, nil
}

func (s *Store) materializePendingSettlements(ctx context.Context, h *agentHead) int {
	repaired := 0
	for _, it := range h.PendingSettlements {
		if it.RefID == "" {
			continue
		}
		if _, _, lErr := getJSON[ledgerRefMarkerDoc](ctx, s.blobs, ledgerRefMarkerKey(it.TenantID, it.RefID)); lErr == nil {
			continue
		}
		if _, pErr := putJSONIfNotExists(ctx, s.blobs, settlementOutboxKey(it.RefID), settlementOutboxDoc{Item: it}); pErr == nil {
			repaired++
		}
	}
	return repaired
}

func (s *Store) ReconcileActiveAgents(ctx context.Context, now int64) (int, error) {
	repaired := 0
	startAfter := ""
	for {
		metas, err := s.blobs.List(ctx, "active_agents/", startAfter, 100)
		if err != nil {
			return repaired, err
		}
		if len(metas) == 0 {
			break
		}
		for _, m := range metas {
			startAfter = m.Key
			ptr, _, pErr := getJSON[agentKeyPtrDoc](ctx, s.blobs, m.Key)
			if pErr != nil || ptr.AgentID == "" {
				continue
			}
			h, _, hErr := getJSON[agentHead](ctx, s.blobs, agentHeadKey(ptr.AgentID))
			if errors.Is(hErr, store.ErrObjectNotFound) {
				_ = s.blobs.Delete(ctx, m.Key)
				continue
			}
			if hErr != nil {
				continue
			}
			repaired += s.materializePendingSettlements(ctx, &h)

			lease, _, lErr := getJSON[model.AgentLease](ctx, s.blobs, agentLeaseKey(ptr.AgentID))
			leaseExpired := errors.Is(lErr, store.ErrObjectNotFound) || (lErr == nil && lease.ExpiresAt <= now)

			if h.ActiveRun != nil && h.ActiveRun.Status == model.RunStatusRunning {
				ar := h.ActiveRun
				if ar.ActiveParkID != nil && *ar.ActiveParkID != "" {
					w, wErr := s.GetParkedWait(ctx, ptr.AgentID, *ar.ActiveParkID)
					if errors.Is(wErr, store.ErrNotFound) || (wErr == nil && w.State != "parked" && w.State != "pending") {
						rk := ar.RunnableKey
						if rk == "" {
							rk = runnableKey(ar.StartedAt, ptr.AgentID, ar.ID)
						}
						if _, err := putJSONIfNotExists(ctx, s.blobs, rk, runnableQueueDoc{
							AgentID: ptr.AgentID, RunID: ar.ID, StartedAt: ar.StartedAt,
						}); err == nil {
							repaired++
						}
					}
				} else if leaseExpired {
					rk := ar.RunnableKey
					if rk == "" {
						rk = runnableKey(ar.StartedAt, ptr.AgentID, ar.ID)
					}
					if _, err := putJSONIfNotExists(ctx, s.blobs, rk, runnableQueueDoc{
						AgentID: ptr.AgentID, RunID: ar.ID, StartedAt: ar.StartedAt,
					}); err == nil {
						repaired++
					}
				}
			} else if h.ActiveRun == nil && len(h.QueuedRuns) > 0 && len(h.InputRuns) == 0 {
				q := h.QueuedRuns[0]
				if q.AdmissionState == "" || q.AdmissionState == "admitted" {
					rk := q.RunnableKey
					if rk == "" {
						rk = runnableKey(q.StartedAt, ptr.AgentID, q.ID)
					}
					if _, err := putJSONIfNotExists(ctx, s.blobs, rk, runnableQueueDoc{
						AgentID: ptr.AgentID, RunID: q.ID, StartedAt: q.StartedAt,
					}); err == nil {
						repaired++
					}
				}
			} else if h.ActiveRun == nil && len(h.QueuedRuns) == 0 && len(h.InputRuns) == 0 && len(h.PendingSettlements) == 0 {
				_ = s.blobs.Delete(ctx, m.Key)
			}
		}
		if len(metas) < 100 {
			break
		}
	}
	return repaired, nil
}

func (s *Store) AcquireAgentLease(ctx context.Context, agentID, ownerID string, ttl time.Duration, now int64) (model.AgentLease, error) {
	if ownerID == "" {
		return model.AgentLease{}, store.ErrConflict
	}
	var headEpoch int64
	if h, _, hErr := getJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID)); hErr == nil {
		headEpoch = h.FenceEpoch
	}

	var casErr error
	exp := now + ttl.Milliseconds()
	lease, err := casJSON[model.AgentLease](ctx, s.blobs, agentLeaseKey(agentID), func() *model.AgentLease {
		return &model.AgentLease{AgentID: agentID, OwnerID: ownerID, Epoch: headEpoch, ExpiresAt: exp}
	}, func(cur *model.AgentLease) error {
		if cur.Epoch > 0 && cur.OwnerID != ownerID && cur.ExpiresAt > now {
			casErr = store.ErrLeaseHeld
			return casErr
		}
		prevEpoch := max(cur.Epoch, headEpoch)
		nextEpoch := prevEpoch + 1
		cur.AgentID = agentID
		cur.OwnerID = ownerID
		cur.Epoch = nextEpoch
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
		return &agentHead{AgentID: agentID, FenceEpoch: lease.Epoch, FenceOwner: lease.OwnerID, UpdatedAt: now}
	}, func(h *agentHead) error {
		if h.FenceEpoch > lease.Epoch || (h.FenceEpoch == lease.Epoch && h.FenceOwner != "" && h.FenceOwner != lease.OwnerID) {
			headErr = store.ErrLeaseHeld
			return headErr
		}
		h.FenceEpoch = lease.Epoch
		h.FenceOwner = lease.OwnerID
		h.UpdatedAt = max(h.UpdatedAt, now)
		return nil
	})
	if err != nil {
		_ = s.ReleaseAgentLease(context.Background(), lease)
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

// ReleaseAgentLease conditionally zeroes ExpiresAt on matching (OwnerID, Epoch) WITHOUT deleting lease.json,
// guaranteeing monotonic non-decreasing lease epochs across releases and re-acquisitions.
func (s *Store) ReleaseAgentLease(ctx context.Context, lease model.AgentLease) error {
	var lostErr error
	_, err := casJSON[model.AgentLease](ctx, s.blobs, agentLeaseKey(lease.AgentID), nil, func(cur *model.AgentLease) error {
		if cur.OwnerID != lease.OwnerID || cur.Epoch != lease.Epoch {
			lostErr = store.ErrLeaseLost
			return lostErr
		}
		cur.ExpiresAt = 0
		return nil
	})
	if lostErr != nil {
		return store.ErrLeaseLost
	}
	if errors.Is(err, store.ErrNotFound) {
		return nil
	}
	return err
}
