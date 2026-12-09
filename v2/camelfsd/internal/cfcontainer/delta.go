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
	// MaxBytes: stop once the chunk's wire form (base64 data, paths, JSON framing) reaches this many bytes
	// (0 = unlimited). The first entry always fits, so a chunk can pass it by one entry.
	MaxBytes int64
	MaxPuts  int // stop once this many puts+deletes are in the chunk (0 = unlimited)
	// BlobMinBytes > 0: files of at least this many bytes do not travel in the chunk. The daemon keeps their bytes
	// and the Worker fetches them in ranges (/delta_blob), so a chunk's response stays bounded whatever the file
	// sizes. They count toward MaxBlobBytes instead of MaxBytes.
	BlobMinBytes int64
	MaxBlobBytes int64 // stop once the chunk's blob files hold this many bytes (0 = unlimited)
}

// IsBlob reports whether a file of size bytes travels as a blob reference under these options.
func (o CollectOptions) IsBlob(size int64) bool {
	return o.BlobMinBytes > 0 && size >= o.BlobMinBytes
}

// wireFraming is a bound on one entry's JSON around its path and data (field names, mode, quotes, commas).
const wireFraming = 96

// wirePathBytes bounds a JSON-encoded path: \u escapes take at most six bytes per input byte.
func wirePathBytes(p string) int64 { return int64(6 * len(p)) }

// base64Len is the standard base64 length of n bytes.
func base64Len(n int64) int64 { return (n + 2) / 3 * 4 }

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
	// stat is the file's stat when it was read for sig, when it may be cached (hasStat): not racy and unchanged
	// across the read. An ack keeps it with the baseline (statcache.go).
	stat    statKey
	hasStat bool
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

// chunkBudget tracks the MaxBytes / MaxPuts / MaxBlobBytes limits of one chunk.
type chunkBudget struct {
	opts      CollectOptions
	bytes     int64 // the chunk's wire size so far
	blobBytes int64
	count     int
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
	if b.opts.MaxBlobBytes > 0 && b.blobBytes >= b.opts.MaxBlobBytes {
		return true
	}
	return false
}

// blobsOverflow reports whether a file of size bytes, travelling as a blob, would take the chunk's blobs past
// MaxBlobBytes when it already holds some. The collect holds a chunk's files in memory until the daemon kept them, so
// a large file goes in a chunk of its own: at most MaxBlobBytes of blobs, or one file, is read at once.
// A file over MaxDeltaFileBytes is never read (it is skipped), so it never closes a chunk.
func (b *chunkBudget) blobsOverflow(size int64) bool {
	return b.opts.MaxBlobBytes > 0 && b.blobBytes > 0 && b.opts.IsBlob(size) && size <= MaxDeltaFileBytes &&
		size > b.opts.MaxBlobBytes-b.blobBytes
}

// errChunkFull: the file belongs in the next chunk (blobsOverflow).
var errChunkFull = errors.New("chunk full")

func (b *chunkBudget) addDelete(p string) {
	b.count++
	b.bytes += wirePathBytes(p) + wireFraming
}

func (b *chunkBudget) addSymlink(p, target string) {
	b.count++
	b.bytes += wirePathBytes(p) + wirePathBytes(target) + wireFraming
}

// addFile counts a file put of size bytes: its base64 in the chunk, or a blob reference and its bytes elsewhere.
func (b *chunkBudget) addFile(p string, size int64) {
	b.count++
	b.bytes += wirePathBytes(p) + wireFraming
	if b.opts.IsBlob(size) {
		b.bytes += 2 * wireFraming // the reference: size and object hash
		b.blobBytes += size
		return
	}
	b.bytes += base64Len(size)
}

// stale reports, for the pending deltas ids, the paths mutated through the daemon since they were collected (their
// sequence moved), and the ids that are not pending. An ack would skip those paths; a commit must skip them too, or
// it would publish the collected bytes over the newer ones the live workspace holds.
func (p *pendingSet) stale(ids []string, seqOf func(string) uint64) (stale []string, unknown []string) {
	seen := make(map[string]struct{})
	for _, id := range ids {
		d, ok := p.byID[id]
		if !ok {
			unknown = append(unknown, id)
			continue
		}
		for _, u := range d.updates {
			if seqOf(u.path) == u.seq {
				continue
			}
			if _, dup := seen[u.path]; dup {
				continue
			}
			seen[u.path] = struct{}{}
			stale = append(stale, u.path)
		}
	}
	return stale, unknown
}
