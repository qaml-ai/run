package cfcontainer

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"sort"
	"sync"
	"time"
)

// After a VM restarts, the committed workspace is the lazy lower layer: every file's bytes are one blob request the
// first time a reader opens it, and a reader such as Python's import system opens files one at a time. On the pilot
// (2026-12-05) that was about 41 files/s, so `import pandas` in a restored venv took 44 s. The prefetch fetches the
// tree's blobs in the background after the mount, many per request (BatchBlobFetcher) and several requests at a
// time, so most reads find their blob already on the container's disk (blobStore).
//
// Order: the files the previous boot on this ref read first, in the order it read them (Hint, recorded by
// firsttouch.go), then directory locality (a depth-first walk of the tree). The directory a reader is waiting on
// comes before both: a read that misses a file the hint does not hold moves its directory's subtree to the front (the
// newest miss first), since a reader importing a package reads its siblings next. A miss on a hinted file moves
// nothing: the reader is following the hint, and the hint's next files are the ones it reads next.
// Bounds: bytes, time, free disk and Concurrency. On-demand reads never queue behind it: they make their own request,
// and while one is in flight the prefetch keeps to half its requests.

// BatchBlobFetcher fetches many blobs in one request.
type BatchBlobFetcher interface {
	// FetchBlobs returns the blobs it was served, each already checked against its hash. A hash absent from the
	// result was not served, and the caller fetches it alone. ErrBatchUnsupported: the server has no batch
	// endpoint (an older Worker); any other error fails this batch only.
	FetchBlobs(ctx context.Context, hashes []string) (map[string][]byte, error)
}

// ErrBatchUnsupported: the blob server does not offer batch fetches; the prefetch uses single fetches from then on.
var ErrBatchUnsupported = errors.New("blob batch fetch unsupported")

// PrefetchConfig bounds a mount's background prefetch.
type PrefetchConfig struct {
	// MaxBytes stops the prefetch once it has taken this many bytes of blobs.
	MaxBytes int64
	// MaxDuration stops it after this long.
	MaxDuration time.Duration
	// Concurrency is the most prefetch requests in flight (half of it while an on-demand fetch is).
	Concurrency int
	// BatchMaxBlobs and BatchMaxBytes bound one batch request (by the tree's sizes).
	BatchMaxBlobs int
	BatchMaxBytes int64
	// SingleMinBytes: a blob this large is fetched alone (it streams in its own request).
	SingleMinBytes int64
	// SingleConcurrency: requests in flight per worker when the server has no batch endpoint.
	SingleConcurrency int
	// MinFreeBytes stops the prefetch when the cache's disk has less free space than this.
	MinFreeBytes int64
	// Hint: workspace-relative paths to fetch first, in this order (the previous boot's first touches). Paths
	// absent from the tree, or not committed files, are skipped; at most PrefetchMaxHint are used.
	Hint []string
}

// PrefetchMaxHint bounds the paths a prefetch takes from its hint.
const PrefetchMaxHint = 8192

// DefaultPrefetchConfig is what the daemon runs after every mount.
func DefaultPrefetchConfig() PrefetchConfig {
	return PrefetchConfig{
		MaxBytes:          2 << 30,
		MaxDuration:       10 * time.Minute,
		Concurrency:       6,
		BatchMaxBlobs:     64,
		BatchMaxBytes:     2 << 20,
		SingleMinBytes:    1 << 20,
		SingleConcurrency: 8,
		MinFreeBytes:      1 << 30,
	}
}

// PrefetchStats is the prefetch's progress, in GET /stats.
type PrefetchStats struct {
	State        string `json:"state"` // running, done (everything held), stopped (a bound or the mount closed)
	StopReason   string `json:"stopReason,omitempty"`
	PlannedFiles int    `json:"plannedFiles"`
	PlannedBytes int64  `json:"plannedBytes"`
	Blobs        int64  `json:"blobs"`
	Bytes        int64  `json:"bytes"`
	Batches      int64  `json:"batches"`
	Singles      int64  `json:"singles"`
	Errors       int64  `json:"errors"`
	Boosts       int64  `json:"boosts"`
	HintFiles    int    `json:"hintFiles"` // hinted files found in the tree (fetched first)
	HintBytes    int64  `json:"hintBytes"`
	BatchMode    bool   `json:"batchMode"`
	ElapsedMs    int64  `json:"elapsedMs"`
}

type prefetchItem struct {
	hash string
	size int64
}

type prefetchSpan struct{ next, end int }

type prefetcher struct {
	s      *CowFuseServer
	cfg    PrefetchConfig
	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}
	start  time.Time

	items  []prefetchItem      // depth-first tree order
	hint   []prefetchItem      // the hint's files, in its order, before the walk
	hinted map[string]struct{} // their hashes
	spans  map[uint64][2]int   // directory inode -> its subtree's [start, end) in items
	batch  BatchBlobFetcher    // nil: single fetches only

	mu           sync.Mutex
	cond         *sync.Cond
	claimed      map[string]struct{}
	cursor       int
	hintNext     int
	boosts       []prefetchSpan // a stack: the newest miss's directory first
	boosted      map[uint64]struct{}
	active       int
	claimedBytes int64
	stopReason   string
	failStreak   int
	stats        PrefetchStats
}

// StartPrefetch starts the background prefetch of this mount's lower blobs; Close stops it. Calling it again
// while one runs does nothing.
func (s *MountSession) StartPrefetch(cfg PrefetchConfig) {
	s.Server.startPrefetch(cfg)
}

func (s *CowFuseServer) startPrefetch(cfg PrefetchConfig) {
	if cfg.Concurrency < 1 {
		cfg.Concurrency = 1
	}
	if cfg.BatchMaxBlobs < 1 {
		cfg.BatchMaxBlobs = 1
	}
	if cfg.SingleConcurrency < 1 {
		cfg.SingleConcurrency = 1
	}
	ctx, cancel := context.WithTimeout(context.Background(), cfg.MaxDuration)
	p := &prefetcher{
		s: s, cfg: cfg, ctx: ctx, cancel: cancel, done: make(chan struct{}), start: time.Now(),
		spans: make(map[uint64][2]int), claimed: make(map[string]struct{}), boosted: make(map[uint64]struct{}),
	}
	p.cond = sync.NewCond(&p.mu)
	if b, ok := s.fetcher.(BatchBlobFetcher); ok {
		p.batch = b
	}
	s.mu.RLock()
	p.walkLocked(s.root)
	p.resolveHintLocked(cfg.Hint)
	s.mu.RUnlock()
	p.stats.State = "running"
	p.stats.PlannedFiles = len(p.items)
	for _, it := range p.items {
		p.stats.PlannedBytes += it.size
	}
	p.stats.BatchMode = p.batch != nil
	if !s.prefetch.CompareAndSwap(nil, p) {
		cancel()
		return
	}
	go func() {
		<-ctx.Done()
		p.wake()
	}()
	go p.run()
}

// walkLocked lists the lower blobs depth-first (children by name), so every directory's subtree is one span.
func (p *prefetcher) walkLocked(n *cowNode) {
	if n.isDir() {
		start := len(p.items)
		names := make([]string, 0, len(n.children))
		for name := range n.children {
			names = append(names, name)
		}
		sort.Strings(names)
		for _, name := range names {
			p.walkLocked(n.children[name])
		}
		if len(p.items) > start {
			p.spans[n.ino] = [2]int{start, len(p.items)}
		}
		return
	}
	if !prefetchable(n) {
		return
	}
	p.items = append(p.items, prefetchItem{hash: n.blobHash, size: int64(n.size)})
}

// prefetchable: a committed file with bytes to fetch.
func prefetchable(n *cowNode) bool {
	return !n.isDir() && !n.isSymlink() && n.blobHash != "" && n.upperPath == "" && n.size > 0
}

// resolveHintLocked turns the hint's paths into blobs of this tree, in the hint's order, each blob once.
func (p *prefetcher) resolveHintLocked(paths []string) {
	if len(paths) > PrefetchMaxHint {
		paths = paths[:PrefetchMaxHint]
	}
	for _, rel := range paths {
		n := p.s.lookupPathLocked(rel)
		if n == nil || n == p.s.root || !prefetchable(n) {
			continue
		}
		if p.hinted == nil {
			p.hinted = make(map[string]struct{})
		}
		if _, dup := p.hinted[n.blobHash]; dup {
			continue
		}
		p.hinted[n.blobHash] = struct{}{}
		p.hint = append(p.hint, prefetchItem{hash: n.blobHash, size: int64(n.size)})
		p.stats.HintFiles++
		p.stats.HintBytes += int64(n.size)
	}
}

func (s *CowFuseServer) stopPrefetch() {
	if p := s.prefetch.Load(); p != nil {
		p.cancel()
		<-p.done
	}
}

func (s *CowFuseServer) prefetchStats() *PrefetchStats {
	p := s.prefetch.Load()
	if p == nil {
		return nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	st := p.stats
	if st.State == "running" {
		st.ElapsedMs = time.Since(p.start).Milliseconds()
	}
	return &st
}

// boostPrefetch moves the subtree of nodeid's directory to the front of the prefetch, once per directory.
func (s *CowFuseServer) boostPrefetch(nodeid uint64) {
	p := s.prefetch.Load()
	if p == nil {
		return
	}
	s.mu.RLock()
	n := s.nodes[nodeid]
	var dir uint64
	var hash string
	if n != nil {
		dir = n.parent
		hash = n.blobHash
	}
	s.mu.RUnlock()
	if n == nil || dir == fuseRootID {
		return // the root's subtree is the whole walk
	}
	p.mu.Lock()
	if _, ok := p.hinted[hash]; ok && p.hintNext < len(p.hint) {
		// The reader is following the hint: its next reads are the hint's next files, not this directory.
		p.mu.Unlock()
		return
	}
	if _, done := p.boosted[dir]; !done {
		if sp, ok := p.spans[dir]; ok {
			p.boosted[dir] = struct{}{}
			p.boosts = append(p.boosts, prefetchSpan{next: sp[0], end: sp[1]})
			p.stats.Boosts++
		}
	}
	p.mu.Unlock()
}

func (p *prefetcher) wake() {
	p.mu.Lock()
	p.cond.Broadcast()
	p.mu.Unlock()
}

func (p *prefetcher) run() {
	defer close(p.done)
	var wg sync.WaitGroup
	for i := 0; i < p.cfg.Concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				items := p.next()
				if items == nil {
					return
				}
				p.fetch(items)
				p.mu.Lock()
				p.active--
				p.cond.Broadcast()
				p.mu.Unlock()
			}
		}()
	}
	wg.Wait()
	finished := p.ctx.Err() == nil
	p.cancel()
	p.mu.Lock()
	p.stats.ElapsedMs = time.Since(p.start).Milliseconds()
	if p.stopReason == "" && finished {
		p.stats.State = "done"
	} else {
		p.stats.State = "stopped"
		if p.stopReason == "" {
			p.stopReason = "max_duration_or_closed"
		}
		p.stats.StopReason = p.stopReason
	}
	st := p.stats
	p.mu.Unlock()
	if b, err := json.Marshal(st); err == nil {
		log.Printf(`{"event":"camelfs_prefetch","stats":%s}`, b)
	}
}

// next claims the next batch, waiting for a free slot; nil when the prefetch is over.
func (p *prefetcher) next() []prefetchItem {
	p.mu.Lock()
	defer p.mu.Unlock()
	for {
		if p.ctx.Err() != nil || p.stopReason != "" {
			return nil
		}
		limit := p.cfg.Concurrency
		if p.s.demandActive.Load() > 0 {
			// An on-demand read is waiting on its own request: leave it room. Not all of it: a reader such as
			// Python's import waits on one miss after another, and the prefetch (boosted to the reader's
			// directory) is what makes its next reads hits. On the pilot, one request in flight left a cold
			// `import pandas` at 10.7 s.
			limit = max(1, p.cfg.Concurrency/2)
		}
		if p.active < limit {
			break
		}
		p.cond.Wait()
	}
	if free := p.s.blobs.freeBytes(); free >= 0 && free < p.cfg.MinFreeBytes {
		p.stopReason = "disk_free"
		return nil
	}
	var out []prefetchItem
	var bytes int64
	for len(out) < p.cfg.BatchMaxBlobs {
		it, take := p.peekLocked()
		if !take {
			break
		}
		if p.claimedBytes+it.size > p.cfg.MaxBytes {
			if len(out) == 0 {
				p.stopReason = "max_bytes"
			}
			break
		}
		large := it.size >= p.cfg.SingleMinBytes
		if len(out) > 0 && (large || bytes+it.size > p.cfg.BatchMaxBytes) {
			break
		}
		p.advanceLocked()
		p.claimed[it.hash] = struct{}{}
		p.claimedBytes += it.size
		out = append(out, it)
		bytes += it.size
		if large {
			break
		}
	}
	if len(out) == 0 {
		return nil
	}
	p.active++
	return out
}

// peekLocked returns the next unclaimed blob not yet held (boosted subtrees first, then the hint, then the walk),
// skipping the others.
func (p *prefetcher) peekLocked() (prefetchItem, bool) {
	for {
		var idx int
		if n := len(p.boosts); n > 0 {
			top := &p.boosts[n-1]
			if top.next >= top.end {
				p.boosts = p.boosts[:n-1]
				continue
			}
			idx = top.next
		} else if p.hintNext < len(p.hint) {
			it := p.hint[p.hintNext]
			if _, ok := p.claimed[it.hash]; ok || p.s.blobs.has(it.hash) {
				p.hintNext++
				continue
			}
			return it, true
		} else if p.cursor < len(p.items) {
			idx = p.cursor
		} else {
			return prefetchItem{}, false
		}
		it := p.items[idx]
		if _, ok := p.claimed[it.hash]; ok || p.s.blobs.has(it.hash) {
			p.advanceLocked()
			continue
		}
		return it, true
	}
}

func (p *prefetcher) advanceLocked() {
	if n := len(p.boosts); n > 0 {
		p.boosts[n-1].next++
		return
	}
	if p.hintNext < len(p.hint) {
		p.hintNext++
		return
	}
	p.cursor++
}

func (p *prefetcher) fetch(items []prefetchItem) {
	if b := p.batchFetcher(); len(items) > 1 && b != nil {
		hashes := make([]string, len(items))
		for i, it := range items {
			hashes[i] = it.hash
		}
		got, err := b.FetchBlobs(p.ctx, hashes)
		if errors.Is(err, ErrBatchUnsupported) {
			p.mu.Lock()
			p.batch = nil
			p.stats.BatchMode = false
			p.mu.Unlock()
			log.Printf(`{"event":"camelfs_prefetch_batch_unsupported"}`)
		} else if err == nil {
			p.mu.Lock()
			p.stats.Batches++
			p.mu.Unlock()
			var rest []prefetchItem
			for _, it := range items {
				if data, ok := got[it.hash]; ok {
					p.store(it.hash, data)
				} else {
					rest = append(rest, it)
				}
			}
			items = rest
		} else if p.ctx.Err() == nil {
			p.noteError(err)
		}
	}
	p.fetchSingles(items)
}

func (p *prefetcher) batchFetcher() BatchBlobFetcher {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.batch
}

// fetchSingles fetches blobs one request each, SingleConcurrency at a time.
func (p *prefetcher) fetchSingles(items []prefetchItem) {
	sem := make(chan struct{}, p.cfg.SingleConcurrency)
	var wg sync.WaitGroup
	for _, it := range items {
		if p.ctx.Err() != nil {
			break
		}
		if p.s.blobs.has(it.hash) {
			continue // an on-demand read stored it meanwhile
		}
		sem <- struct{}{}
		wg.Add(1)
		go func(hash string) {
			defer func() { <-sem; wg.Done() }()
			// A large blob with a chunk index is filled in verified chunks (ranged.go), sharing them with reads.
			if rb := p.s.rangedFor(p.ctx, hash); rb != nil {
				if err := rb.fill(p.ctx); err == nil {
					p.mu.Lock()
					p.stats.Singles++
					p.stats.Blobs++
					p.stats.Bytes += rb.idx.Size
					p.failStreak = 0
					p.mu.Unlock()
					return
				} else if p.ctx.Err() != nil {
					return
				}
			}
			data, err := p.s.fetcher.FetchBlob(p.ctx, hash)
			if err != nil {
				if p.ctx.Err() == nil {
					p.noteError(err)
				}
				return
			}
			p.mu.Lock()
			p.stats.Singles++
			p.mu.Unlock()
			p.store(hash, data)
		}(it.hash)
	}
	wg.Wait()
}

func (p *prefetcher) store(hash string, data []byte) {
	p.s.blobs.put(hash, data)
	p.mu.Lock()
	p.stats.Blobs++
	p.stats.Bytes += int64(len(data))
	p.failStreak = 0
	p.mu.Unlock()
}

// prefetchMaxFailStreak: this many failures in a row (no success between them) stop the prefetch.
const prefetchMaxFailStreak = 32

func (p *prefetcher) noteError(err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.stats.Errors++
	p.failStreak++
	if p.stats.Errors <= 3 {
		log.Printf("cowfuse: prefetch: %v", err)
	}
	if p.failStreak >= prefetchMaxFailStreak && p.stopReason == "" {
		p.stopReason = "errors"
	}
}
