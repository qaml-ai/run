package s3store

import (
	"context"
	"encoding/json"

	"github.com/qaml-ai/run/go/internal/store"
)

// FleetSegmentBlob is an immutable journal, event, or manifest object produced by a fenced commit.
type FleetSegmentBlob struct {
	Key  string `json:"key"`
	Body []byte `json:"body"`
}

// FleetCommitBatch describes a single fenced owner mutation replicated to peers before async bucket upload.
type FleetCommitBatch struct {
	AgentID      string
	OwnerID      string
	Epoch        int64
	ExpectedETag string
	Segments     []FleetSegmentBlob
	HeadKey      string
	HeadBody     []byte
	EntrySeq     int64
	EventSeq     int64
	UpdatedAt    int64
}

// FleetCommitResult reports whether a fenced batch became durable via peer fsync or direct bucket CAS.
type FleetCommitResult struct {
	NewETag        string
	DurableViaPeer bool
}

// FleetRecoveredState holds the latest head and un-uploaded segments recovered from peer WALs on takeover.
type FleetRecoveredState struct {
	HeadBody  []byte
	MaxEpoch  int64
	EntrySeq  int64
	EventSeq  int64
	UpdatedAt int64
}

// FleetHooks connects s3store fenced writes and lease takeovers to peer replication (DURABILITY=fleet).
type FleetHooks interface {
	Enabled() bool
	ReadOwnedHead(agentID string) (rawHead []byte, etag string, ok bool)
	ReadOwnedBlob(key string) (raw []byte, ok bool)
	CommitFenced(ctx context.Context, batch FleetCommitBatch) (FleetCommitResult, error)
	OnBeforeLeaseTakeover(ctx context.Context, agentID, prevOwner string, minEpoch, newEpoch int64) (*FleetRecoveredState, error)
	FlushAgent(ctx context.Context, agentID string) error
	InvalidateAgent(agentID string)
}

func shouldAdvanceHead(cand, cur *agentHead) bool {
	if cand == nil {
		return false
	}
	if cur == nil {
		return true
	}
	if cand.EntrySeq != cur.EntrySeq {
		return cand.EntrySeq > cur.EntrySeq
	}
	if cand.EventSeq != cur.EventSeq {
		return cand.EventSeq > cur.EventSeq
	}
	if len(cand.Steps) != len(cur.Steps) && cand.UpdatedAt >= cur.UpdatedAt {
		return true
	}
	return cand.UpdatedAt > cur.UpdatedAt
}

// MergeAgentHeadOnConflict reconciles an owner-committed head against a concurrently updated bucket head
// (e.g. a non-fenced CreateRun or CancelRun that mutated QueuedRuns/Steers while async upload was pending),
// while enforcing lease epoch+owner fencing.
func MergeAgentHeadOnConflict(ownerHeadRaw, bucketHeadRaw []byte, expectedEpoch int64, expectedOwner string) ([]byte, error) {
	var b, cur agentHead
	if err := json.Unmarshal(ownerHeadRaw, &b); err != nil {
		return nil, err
	}
	if err := json.Unmarshal(bucketHeadRaw, &cur); err != nil {
		return nil, err
	}
	if cur.FenceEpoch != expectedEpoch || (cur.FenceOwner != "" && cur.FenceOwner != expectedOwner) {
		return nil, store.ErrLeaseLost
	}

	knownRuns := make(map[string]bool, len(b.RunSummaries)+len(b.QueuedRuns)+len(b.InputRuns)+1)
	if b.ActiveRun != nil {
		knownRuns[b.ActiveRun.ID] = true
		if cur.ActiveRun != nil && cur.ActiveRun.ID == b.ActiveRun.ID && cur.ActiveRun.Status.IsTerminal() && !b.ActiveRun.Status.IsTerminal() {
			// Preserve concurrent user cancel on active run.
			b.ActiveRun = cur.ActiveRun
		}
	}
	for _, q := range b.QueuedRuns {
		knownRuns[q.ID] = true
	}
	for _, ir := range b.InputRuns {
		knownRuns[ir.ID] = true
	}
	for _, rs := range b.RunSummaries {
		knownRuns[rs.ID] = true
	}
	for _, q := range cur.QueuedRuns {
		if !knownRuns[q.ID] {
			b.QueuedRuns = append(b.QueuedRuns, q)
			upsertRunSummaryDoc(&b, q)
		}
	}
	if len(cur.Steers) > 0 {
		seenSteer := make(map[int64]bool, len(b.Steers))
		for _, st := range b.Steers {
			seenSteer[st.ID] = true
		}
		for _, st := range cur.Steers {
			if st.ID > b.SteerSeq && !seenSteer[st.ID] {
				b.Steers = append(b.Steers, st)
			}
		}
		if cur.SteerSeq > b.SteerSeq {
			b.SteerSeq = cur.SteerSeq
		}
	}
	if cur.EventSeq > b.EventSeq {
		existingEv := make(map[int64]bool, len(b.InlineEvents))
		for _, ev := range b.InlineEvents {
			existingEv[ev.Seq] = true
		}
		for _, ev := range cur.InlineEvents {
			if ev.Seq > b.EventSeq || (!existingEv[ev.Seq] && ev.Seq > 0) {
				b.InlineEvents = append(b.InlineEvents, ev)
			}
		}
		b.EventSeq = cur.EventSeq
	}
	if cur.UpdatedAt > b.UpdatedAt {
		b.UpdatedAt = cur.UpdatedAt
	}
	b.FenceEpoch = expectedEpoch
	b.FenceOwner = expectedOwner
	return json.Marshal(b)
}

// ExtractHeadSeqs extracts (entrySeq, eventSeq, updatedAt) from serialized agentHead JSON for WAL ordering.
func ExtractHeadSeqs(raw []byte) (entrySeq, eventSeq, updatedAt int64, ok bool) {
	var h agentHead
	if err := json.Unmarshal(raw, &h); err != nil {
		return 0, 0, 0, false
	}
	return h.EntrySeq, h.EventSeq, h.UpdatedAt, true
}

func (s *Store) readAgentHead(ctx context.Context, agentID string) (agentHead, string, error) {
	if s.fleet != nil && s.fleet.Enabled() {
		if raw, etag, ok := s.fleet.ReadOwnedHead(agentID); ok {
			var h agentHead
			if err := json.Unmarshal(raw, &h); err == nil {
				return h, etag, nil
			}
		}
	}
	return getJSON[agentHead](ctx, s.blobs, agentHeadKey(agentID))
}

func readJSONWithFleet[T any](ctx context.Context, blobs store.ObjectStore, fleet FleetHooks, key string) (T, string, error) {
	var zero T
	if fleet != nil && fleet.Enabled() {
		if raw, ok := fleet.ReadOwnedBlob(key); ok {
			if err := json.Unmarshal(raw, &zero); err == nil {
				return zero, "", nil
			}
		}
	}
	return getJSON[T](ctx, blobs, key)
}
