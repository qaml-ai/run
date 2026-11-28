package cfcontainer

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
)

// Two-phase workspace deltas.
//
// A checkpoint used to be one call: CollectDelta walked the changed files, returned them AND
// advanced the committed baseline in the same step. If the Worker then failed to commit (R2
// error, CAS conflict, subrequest limit, abort, OOM), the daemon already believed those files
// were committed: the next collect skipped them and they vanished with the workspace.
//
// Now a collect is read-only. CollectDeltaChunk returns a bounded chunk of the delta plus a
// deltaId and records, per path, the baseline update it WOULD make. Nothing moves until
// AckDelta(deltaId): the Worker acks only after its ref update is durable. A collect that is
// never acked is simply re-reported by the next one (the Worker's commit compares hashes
// against the tree, so re-reporting committed content is a no-op).
//
// Each recorded update carries the path's mutation sequence at collect time. An ack applies an
// update only if the path was not mutated through the daemon since (ApplyOps in both modes,
// every FUSE write in cowfuse mode); otherwise the later mutation owns the baseline and the
// next collect re-evaluates the path.

// CollectOptions bounds one CollectDeltaChunk call so the Worker can stream a large delta in
// pieces that fit its memory. Entries are visited in path order; AfterPath resumes after the
// last path of the previous chunk.
type CollectOptions struct {
	AfterPath string // only entries whose path sorts strictly after this one
	MaxBytes  int64  // stop once this many bytes of put data are in the chunk (0 = unlimited)
	MaxPuts   int    // stop once this many puts+deletes are in the chunk (0 = unlimited)
}

// CollectResult is one chunk of a workspace delta.
type CollectResult struct {
	Delta         *WorkspaceDelta
	DeltaID       string
	HasMore       bool   // more entries may follow; call again with AfterPath = NextAfterPath
	NextAfterPath string // the last path included in this chunk ("" when the chunk is empty)
}

// ErrDeltaUnknown is returned by AckDelta for an id that is not pending (never issued,
// already acked, evicted, or issued by a previous daemon process).
var ErrDeltaUnknown = errors.New("delta id unknown")

type baselineUpdate struct {
	path string
	del  bool
	sig  commitSig
	seq  uint64 // mutation sequence of path at collect time
}

type pendingDelta struct {
	id      string
	updates []baselineUpdate
}

// maxPendingDeltas bounds un-acked deltas per session. The Worker acks one or a few ids per
// command; a backlog this deep means acks are not arriving at all, and dropping the oldest is
// safe (its paths get re-reported, never lost).
const maxPendingDeltas = 64

type pendingSet struct {
	order []string
	byID  map[string]*pendingDelta
}

func (p *pendingSet) add(d *pendingDelta) {
	if p.byID == nil {
		p.byID = make(map[string]*pendingDelta)
	}
	p.byID[d.id] = d
	p.order = append(p.order, d.id)
	for len(p.order) > maxPendingDeltas {
		oldest := p.order[0]
		p.order = p.order[1:]
		delete(p.byID, oldest)
	}
}

func (p *pendingSet) take(id string) (*pendingDelta, bool) {
	d, ok := p.byID[id]
	if !ok {
		return nil, false
	}
	delete(p.byID, id)
	for i, v := range p.order {
		if v == id {
			p.order = append(p.order[:i], p.order[i+1:]...)
			break
		}
	}
	return d, true
}

func (p *pendingSet) len() int { return len(p.byID) }

func newDeltaID() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return "dlt_" + hex.EncodeToString(b)
}

// chunkBudget tracks the MaxBytes / MaxPuts limits of one chunk.
type chunkBudget struct {
	opts  CollectOptions
	bytes int64
	count int
}

func (b *chunkBudget) skip(path string) bool {
	return b.opts.AfterPath != "" && path <= b.opts.AfterPath
}

// full reports whether the chunk already holds enough. The first entry always fits.
func (b *chunkBudget) full() bool {
	if b.count == 0 {
		return false
	}
	if b.opts.MaxPuts > 0 && b.count >= b.opts.MaxPuts {
		return true
	}
	if b.opts.MaxBytes > 0 && b.bytes >= b.opts.MaxBytes {
		return true
	}
	return false
}

func (b *chunkBudget) add(n int64) {
	b.count++
	b.bytes += n
}
