package cfcontainer

import (
	"sync"
	"time"
)

// First-touch recording: the committed files this boot's commands read first, in the order they first read them.
// The daemon hands the list to the Worker with each command's result (TakeFirstTouch), the lineage keeps it per ref,
// and the next VM on that ref prefetches those files first (PrefetchConfig.Hint), before the tree walk. It is a hint
// only: nothing reads it for correctness, and a lost or stale list only changes the prefetch's order.
//
// Only reads the FUSE lower layer serves count (a committed file's bytes); the background prefetch does not read
// through FUSE, so it never records itself. Bounds: FirstTouchMaxFiles files, FirstTouchMaxFileBytes of their sizes,
// FirstTouchMaxPathBytes of path text, and FirstTouchWindow after the first touch; the list then stops growing.
const (
	FirstTouchMaxFiles     = 2048
	FirstTouchMaxFileBytes = 512 << 20
	FirstTouchMaxPathBytes = 192 << 10
	FirstTouchWindow       = 5 * time.Minute
)

type touchRecorder struct {
	mu        sync.Mutex
	seen      map[uint64]struct{}
	paths     []string
	pathBytes int
	fileBytes int64
	first     time.Time
	closed    bool
	reported  int // len(paths) at the last TakeFirstTouch
}

// noteFirstTouch records nodeid's path the first time a reader reads its committed bytes.
func (s *CowFuseServer) noteFirstTouch(nodeid uint64) {
	r := &s.touches
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	if _, ok := r.seen[nodeid]; ok {
		r.mu.Unlock()
		return
	}
	now := time.Now()
	if r.first.IsZero() {
		r.first = now
	} else if now.Sub(r.first) > FirstTouchWindow {
		r.closed = true
		r.mu.Unlock()
		return
	}
	if r.seen == nil {
		r.seen = make(map[uint64]struct{})
	}
	r.seen[nodeid] = struct{}{}
	r.mu.Unlock()

	// The path needs the tree lock; never hold r.mu while taking it.
	s.mu.RLock()
	n := s.nodes[nodeid]
	var rel string
	var size int64
	if n != nil {
		rel = s.nodePathLocked(n)
		size = int64(n.size)
	}
	s.mu.RUnlock()
	if rel == "" {
		return
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return
	}
	if len(r.paths) >= FirstTouchMaxFiles || r.pathBytes+len(rel) > FirstTouchMaxPathBytes ||
		r.fileBytes+size > FirstTouchMaxFileBytes {
		r.closed = true
		return
	}
	r.paths = append(r.paths, rel)
	r.pathBytes += len(rel)
	r.fileBytes += size
}

// TakeFirstTouch returns this boot's first-touch list (workspace-relative paths, first read first) when it grew
// since the last call, and nil otherwise. Each answer holds the whole list so far, so a lost answer costs nothing.
func (s *CowFuseServer) TakeFirstTouch() []string {
	r := &s.touches
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.paths) == r.reported {
		return nil
	}
	r.reported = len(r.paths)
	return append([]string(nil), r.paths...)
}

// TakeFirstTouch is the mount's CowFuseServer.TakeFirstTouch (nil without a lazy lower layer).
func (s *MountSession) TakeFirstTouch() []string {
	if s == nil || s.Server == nil {
		return nil
	}
	return s.Server.TakeFirstTouch()
}
