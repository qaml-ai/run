package cfcontainer

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// Ranged reads. Before them a read that missed a lower file fetched its whole blob (up to 512 MiB) before answering:
// `head -c 4096` of a 200 MB file after a VM restart waited for all 200 MB. A blob of at least rangedMinBytes whose
// Worker has a chunk index for it (the SHA-256 of each chunkBytes slice, written by the Worker only after the whole
// object verified against its hash; worker/src/camelfs/objects.ts ChunkIndex) is instead read in chunks: a read
// fetches the chunks it covers, checks each against the index, and writes it into a sparse file beside the blob
// cache; the next rangedReadahead chunks follow in the background, and the mount's prefetch fills the rest. Once every
// chunk is there the whole file is hashed once more against the blob's object hash and moved into the blob cache,
// where every later read finds it. Bytes are never answered to a reader before their chunk verified.
//
// A blob without an index (stored before indexes, small, an older Worker), or any failure of the chunked path (an index
// that does not match the tree, a chunk that fails its hash three times, a full hash that does not match), falls
// back to the whole-blob fetch, which verifies the blob as before. A write to a partly fetched file copies it up from
// the complete, verified blob (fetchBlobSingleFlight fills the missing chunks first).

// rangedMinBytes: lower files at least this large are read in chunks when their blob has an index.
var rangedMinBytes int64 = 16 << 20

const (
	// rangedReadahead: chunks fetched in the background after the ones a read waits for.
	rangedReadahead = 4
	// rangedFillConcurrency: chunk requests in flight for one blob being filled (prefetch or copy-up).
	rangedFillConcurrency = 4
	// rangedChunkAttempts: a chunk is fetched this many times before the blob falls back to a whole fetch.
	rangedChunkAttempts = 3
	// rangedChunkTimeout bounds one chunk request (8 MiB).
	rangedChunkTimeout = 2 * time.Minute
	// Chunk index bounds a daemon accepts.
	rangedMinChunkBytes = 4 << 10
	rangedMaxChunkBytes = 64 << 20
)

// ChunkIndex is a blob's chunk index, as the Worker serves it (GET /objects/<hash>/chunks).
type ChunkIndex struct {
	Version    int      `json:"v"`
	Hash       string   `json:"hash"`
	Size       int64    `json:"size"`
	ChunkBytes int64    `json:"chunkBytes"`
	Chunks     []string `json:"chunks"`
}

// ErrNoChunkIndex: the blob has no chunk index (or the Worker serves none); it is read whole.
var ErrNoChunkIndex = errors.New("no chunk index")

// RangeBlobFetcher reads blobs in verified chunks. FetchChunkIndex returns ErrNoChunkIndex when there is none;
// FetchRange returns exactly length bytes at off (or an error). Neither verifies: the caller checks the index against
// the tree and every range against the index.
type RangeBlobFetcher interface {
	FetchChunkIndex(ctx context.Context, hash string) (*ChunkIndex, error)
	FetchRange(ctx context.Context, hash string, off, length int64) ([]byte, error)
}

// Validate checks an index against the blob the tree names.
func (ix *ChunkIndex) Validate(hash string, size int64) error {
	if ix == nil || ix.Version != 1 || ix.Hash != hash || ix.Size != size {
		return fmt.Errorf("chunk index does not describe blob %s (%d bytes)", hash, size)
	}
	if ix.ChunkBytes < rangedMinChunkBytes || ix.ChunkBytes > rangedMaxChunkBytes {
		return fmt.Errorf("chunk index of %s: chunk size %d out of bounds", hash, ix.ChunkBytes)
	}
	if want := (size + ix.ChunkBytes - 1) / ix.ChunkBytes; int64(len(ix.Chunks)) != want {
		return fmt.Errorf("chunk index of %s: %d chunks, want %d", hash, len(ix.Chunks), want)
	}
	for _, c := range ix.Chunks {
		if len(c) != 64 || !validBlobName(c) {
			return fmt.Errorf("chunk index of %s: malformed chunk hash", hash)
		}
	}
	return nil
}

// RangedStats: the chunked read path's counters, in GET /stats.
type RangedStats struct {
	Blobs     int64 `json:"blobs"`     // blobs read in chunks (an index was found)
	Chunks    int64 `json:"chunks"`    // chunks fetched and verified
	Bytes     int64 `json:"bytes"`     // their bytes
	Completed int64 `json:"completed"` // blobs completed, verified whole and moved into the blob cache
	NoIndex   int64 `json:"noIndex"`   // large blobs without an index (read whole)
	Fallbacks int64 `json:"fallbacks"` // blobs or reads that fell back to the whole fetch after a failure
}

type rangedState struct {
	ctx    context.Context // background chunk fetches; cancelled when the mount closes
	cancel context.CancelFunc
	sizes  map[string]int64 // lower blobs of at least rangedMinBytes, by hash (immutable after the mount)

	mu    sync.Mutex
	blobs map[string]*rangedEntry

	blobsN, chunks, bytes, completed, noIndex, fallbacks atomic.Int64
}

type rangedEntry struct {
	ready chan struct{} // closed once rb or err is set
	rb    *rangedBlob
	err   error
}

type rangedBlob struct {
	s    *CowFuseServer
	hash string
	idx  *ChunkIndex
	path string
	f    *os.File

	mu       sync.Mutex
	have     []bool
	nhave    int
	calls    map[int]*chunkCall
	done     chan struct{} // closed when complete (adopted into the blob cache) or failed
	finished bool
	err      error // why the blob fell back (set before done closes)
}

type chunkCall struct {
	done chan struct{}
	err  error
}

func newRangedState(manifest []TreeEntry) *rangedState {
	ctx, cancel := context.WithCancel(context.Background())
	st := &rangedState{ctx: ctx, cancel: cancel, sizes: make(map[string]int64), blobs: make(map[string]*rangedEntry)}
	for _, e := range manifest {
		if e.BlobHash != "" && int64(e.Size) >= rangedMinBytes && normalizeEntryMode(e)&S_IFMT == S_IFREG {
			st.sizes[e.BlobHash] = int64(e.Size)
		}
	}
	return st
}

func (s *CowFuseServer) rangedStats() *RangedStats {
	st := s.ranged
	if st == nil || len(st.sizes) == 0 {
		return nil
	}
	return &RangedStats{
		Blobs: st.blobsN.Load(), Chunks: st.chunks.Load(), Bytes: st.bytes.Load(), Completed: st.completed.Load(),
		NoIndex: st.noIndex.Load(), Fallbacks: st.fallbacks.Load(),
	}
}

func (s *CowFuseServer) stopRanged() {
	st := s.ranged
	if st == nil {
		return
	}
	st.cancel()
	st.mu.Lock()
	defer st.mu.Unlock()
	for _, e := range st.blobs {
		select {
		case <-e.ready:
			if e.rb != nil {
				e.rb.mu.Lock()
				if !e.rb.finished {
					_ = os.Remove(e.rb.path)
				}
				e.rb.mu.Unlock()
				_ = e.rb.f.Close()
			}
		default:
		}
	}
}

// rangedFor returns the chunked reader of a large lower blob, or nil when it is read whole (small, no index, the
// fetcher reads no ranges, or an earlier failure). The first call for a blob fetches its index.
func (s *CowFuseServer) rangedFor(ctx context.Context, hash string) *rangedBlob {
	st := s.ranged
	if st == nil || hash == "" {
		return nil
	}
	size, ok := st.sizes[hash]
	if !ok {
		return nil
	}
	rf, ok := s.fetcher.(RangeBlobFetcher)
	if !ok {
		return nil
	}
	st.mu.Lock()
	e, ok := st.blobs[hash]
	if !ok {
		e = &rangedEntry{ready: make(chan struct{})}
		st.blobs[hash] = e
		st.mu.Unlock()
		e.rb, e.err = s.openRanged(rf, hash, size)
		if e.err != nil && !errors.Is(e.err, ErrNoChunkIndex) && st.ctx.Err() == nil {
			// A failed index request is retried by the next read; this one reads the blob whole.
			log.Printf(`{"event":"camelfs_ranged_index_failed","hash":%q,"error":%q}`, hash, e.err.Error())
			st.mu.Lock()
			delete(st.blobs, hash)
			st.mu.Unlock()
		}
		close(e.ready)
	} else {
		st.mu.Unlock()
		select {
		case <-e.ready:
		case <-ctx.Done():
			return nil
		}
	}
	if e.rb == nil {
		return nil
	}
	e.rb.mu.Lock()
	failed := e.rb.err != nil
	e.rb.mu.Unlock()
	if failed {
		return nil
	}
	return e.rb
}

func (s *CowFuseServer) openRanged(rf RangeBlobFetcher, hash string, size int64) (*rangedBlob, error) {
	st := s.ranged
	ctx, cancel := context.WithTimeout(st.ctx, rangedChunkTimeout)
	defer cancel()
	idx, err := rf.FetchChunkIndex(ctx, hash)
	if errors.Is(err, ErrNoChunkIndex) {
		st.noIndex.Add(1)
		return nil, err
	}
	if err != nil {
		return nil, err
	}
	if err := idx.Validate(hash, size); err != nil {
		st.noIndex.Add(1)
		log.Printf(`{"event":"camelfs_ranged_index_invalid","hash":%q,"error":%q}`, hash, err.Error())
		return nil, fmt.Errorf("%w: %v", ErrNoChunkIndex, err)
	}
	path := s.blobs.path(".partial-" + hash)
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, err
	}
	if err := f.Truncate(size); err != nil {
		_ = f.Close()
		_ = os.Remove(path)
		return nil, err
	}
	st.blobsN.Add(1)
	return &rangedBlob{
		s: s, hash: hash, idx: idx, path: path, f: f,
		have: make([]bool, len(idx.Chunks)), calls: make(map[int]*chunkCall), done: make(chan struct{}),
	}, nil
}

func (rb *rangedBlob) chunkSpan(i int) (off, n int64) {
	off = int64(i) * rb.idx.ChunkBytes
	n = rb.idx.ChunkBytes
	if off+n > rb.idx.Size {
		n = rb.idx.Size - off
	}
	return off, n
}

// readAt answers a read of len(buf) bytes at off from verified chunks, fetching the ones missing, and starts the
// readahead. An error means this read falls back to the whole fetch.
func (rb *rangedBlob) readAt(ctx context.Context, buf []byte, off int64) (int, error) {
	size := rb.idx.Size
	if off >= size || len(buf) == 0 {
		return 0, nil
	}
	end := off + int64(len(buf))
	if end > size {
		end = size
	}
	first := int(off / rb.idx.ChunkBytes)
	last := int((end - 1) / rb.idx.ChunkBytes)
	calls := make([]*chunkCall, 0, last-first+1)
	for i := first; i <= last; i++ {
		if c := rb.start(i); c != nil {
			calls = append(calls, c)
		}
	}
	for i := last + 1; i <= last+rangedReadahead && i < len(rb.have); i++ {
		rb.start(i)
	}
	for _, c := range calls {
		select {
		case <-c.done:
			if c.err != nil {
				return 0, c.err
			}
		case <-ctx.Done():
			return 0, ctx.Err()
		}
	}
	n, err := rb.f.ReadAt(buf[:end-off], off)
	if err != nil && !errors.Is(err, io.EOF) {
		return 0, err
	}
	return n, nil
}

// start makes sure chunk i is held or being fetched; it returns the fetch to wait on (nil: held).
func (rb *rangedBlob) start(i int) *chunkCall {
	rb.mu.Lock()
	defer rb.mu.Unlock()
	if rb.have[i] {
		return nil
	}
	if c, ok := rb.calls[i]; ok {
		return c
	}
	c := &chunkCall{done: make(chan struct{})}
	if rb.err != nil {
		c.err = rb.err
		close(c.done)
		return c
	}
	rb.calls[i] = c
	go rb.fetchChunk(i, c)
	return c
}

func (rb *rangedBlob) fetchChunk(i int, c *chunkCall) {
	st := rb.s.ranged
	rf := rb.s.fetcher.(RangeBlobFetcher)
	off, n := rb.chunkSpan(i)
	var err error
	for attempt := 0; attempt < rangedChunkAttempts && st.ctx.Err() == nil; attempt++ {
		err = rb.fetchChunkOnce(rf, i, off, n)
		if err == nil {
			break
		}
	}
	if err == nil && st.ctx.Err() != nil {
		err = st.ctx.Err()
	}
	rb.mu.Lock()
	delete(rb.calls, i)
	complete := false
	if err == nil && !rb.have[i] {
		rb.have[i] = true
		rb.nhave++
		complete = rb.nhave == len(rb.have)
	}
	rb.mu.Unlock()
	c.err = err
	close(c.done)
	if err != nil {
		rb.fail(fmt.Errorf("chunk %d: %w", i, err))
		return
	}
	st.chunks.Add(1)
	st.bytes.Add(n)
	if complete {
		go rb.complete()
	}
}

func (rb *rangedBlob) fetchChunkOnce(rf RangeBlobFetcher, i int, off, n int64) error {
	ctx, cancel := context.WithTimeout(rb.s.ranged.ctx, rangedChunkTimeout)
	defer cancel()
	data, err := rf.FetchRange(ctx, rb.hash, off, n)
	if err != nil {
		return err
	}
	if int64(len(data)) != n {
		return fmt.Errorf("range of %d bytes at %d: got %d", n, off, len(data))
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != rb.idx.Chunks[i] {
		log.Printf(`{"event":"camelfs_ranged_chunk_mismatch","hash":%q,"chunk":%d}`, rb.hash, i)
		return fmt.Errorf("chunk %d of %s does not match its hash", i, rb.hash)
	}
	_, err = rb.f.WriteAt(data, off)
	return err
}

// fail stops the chunked path for this blob: its reads and fills fall back to the whole fetch.
func (rb *rangedBlob) fail(err error) {
	rb.mu.Lock()
	if rb.err != nil || rb.finished {
		rb.mu.Unlock()
		return
	}
	rb.err = err
	rb.finished = true
	rb.mu.Unlock()
	if rb.s.ranged.ctx.Err() == nil {
		rb.s.ranged.fallbacks.Add(1)
		log.Printf(`{"event":"camelfs_ranged_fallback","hash":%q,"error":%q}`, rb.hash, err.Error())
	}
	_ = os.Remove(rb.path)
	close(rb.done)
}

// complete checks the whole file against the blob's object hash and moves it into the blob cache.
func (rb *rangedBlob) complete() {
	var hdr [48]byte
	buf := append(hdr[:0], "blob "...)
	buf = strconv.AppendInt(buf, rb.idx.Size, 10)
	buf = append(buf, 0)
	h := sha256.New()
	h.Write(buf)
	if rb.idx.Size > 0 {
		copyBuf := make([]byte, min(rb.idx.Size, 1<<20))
		if _, err := io.CopyBuffer(h, io.NewSectionReader(rb.f, 0, rb.idx.Size), copyBuf); err != nil {
			rb.fail(fmt.Errorf("hash the complete blob: %w", err))
			return
		}
	}
	var sum [sha256.Size]byte
	if hex.EncodeToString(h.Sum(sum[:0])) != rb.hash {
		log.Printf(`{"event":"camelfs_ranged_blob_mismatch","hash":%q,"bytes":%d}`, rb.hash, rb.idx.Size)
		rb.fail(errors.New("the complete blob does not match its hash"))
		return
	}
	if err := rb.s.blobs.adopt(rb.hash, rb.path, rb.idx.Size); err != nil {
		rb.fail(fmt.Errorf("move the complete blob into the cache: %w", err))
		return
	}
	rb.mu.Lock()
	if rb.finished {
		rb.mu.Unlock()
		return
	}
	rb.finished = true
	rb.mu.Unlock()
	rb.s.ranged.completed.Add(1)
	close(rb.done)
}

// fill fetches every missing chunk (rangedFillConcurrency at a time) and waits until the blob is verified whole and
// in the blob cache. An error: it is not (the caller fetches it whole).
func (rb *rangedBlob) fill(ctx context.Context) error {
	sem := make(chan struct{}, rangedFillConcurrency)
	var wg sync.WaitGroup
	for i := range rb.have {
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			wg.Wait()
			return ctx.Err()
		case <-rb.done:
		}
		if rb.isDone() {
			break
		}
		c := rb.start(i)
		if c == nil {
			<-sem
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			select {
			case <-c.done:
			case <-ctx.Done():
			}
			<-sem
		}()
	}
	wg.Wait()
	select {
	case <-rb.done:
	case <-ctx.Done():
		return ctx.Err()
	}
	rb.mu.Lock()
	defer rb.mu.Unlock()
	return rb.err
}

func (rb *rangedBlob) isDone() bool {
	select {
	case <-rb.done:
		return true
	default:
		return false
	}
}
