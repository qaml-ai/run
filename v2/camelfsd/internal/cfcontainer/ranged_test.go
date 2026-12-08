package cfcontainer

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// rangedStore is a blob server with chunk indexes, keyed by object hash (sha256 of "blob <size>\0" and the bytes) as
// the Worker serves them.
type rangedStore struct {
	mu       sync.Mutex
	blobs    map[string][]byte
	indexes  map[string]*ChunkIndex
	corrupt  map[string]map[int]int // hash -> chunk -> times left to serve it corrupted (-1: always)
	served   map[string][]byte      // hash -> bytes ranges are cut from, when not the blob's own (a lying object)
	delay    time.Duration          // per range request
	wholes   atomic.Int64
	ranges   atomic.Int64
	indexReq atomic.Int64
	perChunk sync.Map // "hash/off" -> *atomic.Int64
}

func newRangedStore() *rangedStore {
	return &rangedStore{blobs: map[string][]byte{}, indexes: map[string]*ChunkIndex{}, corrupt: map[string]map[int]int{}, served: map[string][]byte{}}
}

func testObjectHash(data []byte) string {
	h := sha256.New()
	h.Write([]byte("blob " + strconv.Itoa(len(data)) + "\x00"))
	h.Write(data)
	return hex.EncodeToString(h.Sum(nil))
}

func buildIndex(hash string, data []byte, chunkBytes int64) *ChunkIndex {
	ix := &ChunkIndex{Version: 1, Hash: hash, Size: int64(len(data)), ChunkBytes: chunkBytes}
	for off := int64(0); off < int64(len(data)); off += chunkBytes {
		end := min(off+chunkBytes, int64(len(data)))
		sum := sha256.Sum256(data[off:end])
		ix.Chunks = append(ix.Chunks, hex.EncodeToString(sum[:]))
	}
	return ix
}

// put stores a blob; chunkBytes > 0 also gives it an index.
func (r *rangedStore) put(data []byte, chunkBytes int64) string {
	hash := testObjectHash(data)
	r.mu.Lock()
	defer r.mu.Unlock()
	r.blobs[hash] = append([]byte(nil), data...)
	if chunkBytes > 0 {
		r.indexes[hash] = buildIndex(hash, data, chunkBytes)
	}
	return hash
}

func (r *rangedStore) FetchBlob(_ context.Context, hash string) ([]byte, error) {
	r.wholes.Add(1)
	r.mu.Lock()
	defer r.mu.Unlock()
	b, ok := r.blobs[hash]
	if !ok {
		return nil, os.ErrNotExist
	}
	return append([]byte(nil), b...), nil
}

func (r *rangedStore) FetchChunkIndex(_ context.Context, hash string) (*ChunkIndex, error) {
	r.indexReq.Add(1)
	r.mu.Lock()
	defer r.mu.Unlock()
	ix, ok := r.indexes[hash]
	if !ok {
		return nil, ErrNoChunkIndex
	}
	cp := *ix
	cp.Chunks = append([]string(nil), ix.Chunks...)
	return &cp, nil
}

func (r *rangedStore) FetchRange(ctx context.Context, hash string, off, length int64) ([]byte, error) {
	r.ranges.Add(1)
	c, _ := r.perChunk.LoadOrStore(fmt.Sprintf("%s/%d", hash, off), &atomic.Int64{})
	c.(*atomic.Int64).Add(1)
	if r.delay > 0 {
		select {
		case <-time.After(r.delay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	src, ok := r.served[hash]
	if !ok {
		src, ok = r.blobs[hash]
	}
	if !ok || off+length > int64(len(src)) {
		return nil, os.ErrNotExist
	}
	out := append([]byte(nil), src[off:off+length]...)
	if ix := r.indexes[hash]; ix != nil {
		chunk := int(off / ix.ChunkBytes)
		if left, bad := r.corrupt[hash][chunk]; bad && left != 0 {
			out[0] ^= 0xff
			if left > 0 {
				r.corrupt[hash][chunk] = left - 1
			}
		}
	}
	return out, nil
}

// withRangedMin lowers rangedMinBytes for one test (it is read when a server is built).
func withRangedMin(t *testing.T, n int64) {
	t.Helper()
	old := rangedMinBytes
	rangedMinBytes = n
	t.Cleanup(func() { rangedMinBytes = old })
}

func randomBytes(n int, seed int64) []byte {
	b := make([]byte, n)
	rand.New(rand.NewSource(seed)).Read(b)
	return b
}

func newRangedServer(t *testing.T, manifest []TreeEntry, store BlobFetcher) *CowFuseServer {
	t.Helper()
	s, err := NewCowFuseServerWithConfig(manifest, store, filepath.Join(t.TempDir(), "upper"), MountConfig{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.stopRanged)
	return s
}

func nodeID(t *testing.T, s *CowFuseServer, p string) uint64 {
	t.Helper()
	s.mu.RLock()
	defer s.mu.RUnlock()
	n := s.lookupPathLocked(p)
	if n == nil {
		t.Fatalf("no node %s", p)
	}
	return n.ino
}

// fuseRead sends one FUSE_READ and returns the reply's data (failing on an error reply).
func fuseRead(t *testing.T, s *CowFuseServer, nodeid uint64, off uint64, size uint32) []byte {
	t.Helper()
	body := make([]byte, 40)
	binary.LittleEndian.PutUint64(body[8:16], off)
	binary.LittleEndian.PutUint32(body[16:20], size)
	out := s.handleRead(context.Background(), 1, nodeid, body)
	if errno := int32(binary.LittleEndian.Uint32(out[4:8])); errno != 0 {
		t.Fatalf("read %d@%d: errno %d", size, off, -errno)
	}
	return out[fuseOutHeaderSize:]
}

func fuseWrite(t *testing.T, s *CowFuseServer, nodeid uint64, off uint64, data []byte) {
	t.Helper()
	body := make([]byte, 40+len(data))
	binary.LittleEndian.PutUint64(body[8:16], off)
	binary.LittleEndian.PutUint32(body[16:20], uint32(len(data)))
	copy(body[40:], data)
	out := s.handleWrite(context.Background(), 1, nodeid, body)
	if errno := int32(binary.LittleEndian.Uint32(out[4:8])); errno != 0 {
		t.Fatalf("write %d@%d: errno %d", len(data), off, -errno)
	}
}

func fuseTruncate(t *testing.T, s *CowFuseServer, nodeid uint64, size uint64) {
	t.Helper()
	body := make([]byte, 88)
	binary.LittleEndian.PutUint32(body[0:4], fattrSize)
	binary.LittleEndian.PutUint64(body[16:24], size)
	out := s.handleSetattr(context.Background(), 1, nodeid, body)
	if errno := int32(binary.LittleEndian.Uint32(out[4:8])); errno != 0 {
		t.Fatalf("truncate to %d: errno %d", size, -errno)
	}
}

// readAll reads a file through FUSE_READ in kernel-sized requests.
func readAll(t *testing.T, s *CowFuseServer, nodeid uint64, size int, req uint32) []byte {
	t.Helper()
	var out []byte
	for off := 0; off < size; {
		got := fuseRead(t, s, nodeid, uint64(off), req)
		if len(got) == 0 {
			t.Fatalf("short read at %d of %d", off, size)
		}
		out = append(out, got...)
		off += len(got)
	}
	return out
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

const (
	testChunk = 16 << 10
	testBig   = 1<<20 + 12345 // 66 chunks, the last one short
)

func TestRangedReadFetchesOnlyTheChunksItCovers(t *testing.T) {
	withRangedMin(t, 64<<10)
	store := newRangedStore()
	big := randomBytes(testBig, 1)
	hash := store.put(big, testChunk)
	s := newRangedServer(t, []TreeEntry{{Path: "big.bin", Type: "file", Mode: 0o644, Size: uint64(len(big)), BlobHash: hash}}, store)
	id := nodeID(t, s, "big.bin")

	if got := fuseRead(t, s, id, 0, 4096); !bytes.Equal(got, big[:4096]) {
		t.Fatal("first 4 KiB differ")
	}
	if store.wholes.Load() != 0 {
		t.Fatal("a ranged read fetched the whole blob")
	}
	waitFor(t, "readahead", func() bool { return s.ranged.chunks.Load() == 1+rangedReadahead })
	if got := store.ranges.Load(); got != 1+rangedReadahead {
		t.Fatalf("%d range requests for one 4 KiB read, want %d (its chunk and the readahead)", got, 1+rangedReadahead)
	}
	// A read in the middle spanning two chunks.
	mid := int64(40*testChunk - 100)
	if got := fuseRead(t, s, id, uint64(mid), 300); !bytes.Equal(got, big[mid:mid+300]) {
		t.Fatal("read across a chunk boundary differs")
	}
	// The tail (a short last chunk) and a read past the end.
	tail := int64(len(big) - 50)
	if got := fuseRead(t, s, id, uint64(tail), 4096); !bytes.Equal(got, big[tail:]) {
		t.Fatal("tail differs")
	}
	if got := fuseRead(t, s, id, uint64(len(big)), 4096); len(got) != 0 {
		t.Fatal("read past the end returned data")
	}
	// Everything, sequentially as the kernel reads: once every chunk is there the blob is checked whole and cached.
	if got := readAll(t, s, id, len(big), 128<<10); !bytes.Equal(got, big) {
		t.Fatal("sequential read differs")
	}
	waitFor(t, "completion", func() bool { return s.blobs.has(hash) })
	st := s.rangedStats()
	if st.Completed != 1 || st.Fallbacks != 0 || st.Blobs != 1 || store.wholes.Load() != 0 {
		t.Fatalf("stats %+v, whole fetches %d", st, store.wholes.Load())
	}
	store.perChunk.Range(func(k, v any) bool {
		if n := v.(*atomic.Int64).Load(); n != 1 {
			t.Errorf("range %s fetched %d times", k, n)
		}
		return true
	})
	if _, err := os.Stat(s.blobs.path(".partial-" + hash)); !os.IsNotExist(err) {
		t.Fatal("the partial file is left behind")
	}
	before := store.ranges.Load()
	if got := fuseRead(t, s, id, 100, 1000); !bytes.Equal(got, big[100:1100]) || store.ranges.Load() != before {
		t.Fatal("a completed blob is not served from the blob cache")
	}
}

func TestRangedReadNeverServesACorruptChunk(t *testing.T) {
	withRangedMin(t, 64<<10)
	store := newRangedStore()
	big := randomBytes(testBig, 2)
	hash := store.put(big, testChunk)
	store.corrupt[hash] = map[int]int{3: -1} // chunk 3 always arrives corrupted
	s := newRangedServer(t, []TreeEntry{{Path: "big.bin", Type: "file", Mode: 0o644, Size: uint64(len(big)), BlobHash: hash}}, store)
	id := nodeID(t, s, "big.bin")
	off := int64(3*testChunk + 10)
	if got := fuseRead(t, s, id, uint64(off), 4096); !bytes.Equal(got, big[off:off+4096]) {
		t.Fatal("a corrupt chunk's bytes reached the reader")
	}
	if store.wholes.Load() != 1 {
		t.Fatalf("whole fetches %d: a chunk that never verifies falls back to the verified whole blob", store.wholes.Load())
	}
	if st := s.rangedStats(); st.Fallbacks == 0 {
		t.Fatalf("stats %+v: the fallback is counted", st)
	}
	// The blob is read whole from now on (and served from the cache).
	if got := readAll(t, s, id, len(big), 128<<10); !bytes.Equal(got, big) || store.wholes.Load() != 1 {
		t.Fatal("reads after the fallback differ or refetch")
	}
}

func TestRangedReadRetriesAChunkThatFailsOnce(t *testing.T) {
	withRangedMin(t, 64<<10)
	store := newRangedStore()
	big := randomBytes(testBig, 3)
	hash := store.put(big, testChunk)
	store.corrupt[hash] = map[int]int{0: 1}
	s := newRangedServer(t, []TreeEntry{{Path: "big.bin", Type: "file", Mode: 0o644, Size: uint64(len(big)), BlobHash: hash}}, store)
	if got := fuseRead(t, s, nodeID(t, s, "big.bin"), 0, 4096); !bytes.Equal(got, big[:4096]) {
		t.Fatal("data differs")
	}
	if store.wholes.Load() != 0 || s.rangedStats().Fallbacks != 0 {
		t.Fatal("one bad chunk response should be retried, not fall back")
	}
}

func TestRangedReadOldFormatAndInvalidIndexesReadWhole(t *testing.T) {
	withRangedMin(t, 64<<10)
	store := newRangedStore()
	small := []byte("small file\n")
	old := randomBytes(testBig, 4)     // a large blob from before chunk indexes
	lying := randomBytes(testBig+1, 5) // an index that names another size
	indexed := randomBytes(testBig, 6) // a new-format blob in the same tree
	hSmall, hOld, hLying, hNew := store.put(small, 0), store.put(old, 0), store.put(lying, testChunk), store.put(indexed, testChunk)
	store.indexes[hLying].Size = int64(len(lying) - 1)
	manifest := []TreeEntry{
		{Path: "small.txt", Type: "file", Mode: 0o644, Size: uint64(len(small)), BlobHash: hSmall},
		{Path: "old.bin", Type: "file", Mode: 0o644, Size: uint64(len(old)), BlobHash: hOld},
		{Path: "lying.bin", Type: "file", Mode: 0o644, Size: uint64(len(lying)), BlobHash: hLying},
		{Path: "new.bin", Type: "file", Mode: 0o644, Size: uint64(len(indexed)), BlobHash: hNew},
	}
	s := newRangedServer(t, manifest, store)
	for _, c := range []struct {
		path string
		data []byte
	}{{"small.txt", small}, {"old.bin", old}, {"lying.bin", lying}, {"new.bin", indexed}} {
		if got := readAll(t, s, nodeID(t, s, c.path), len(c.data), 128<<10); !bytes.Equal(got, c.data) {
			t.Fatalf("%s differs", c.path)
		}
	}
	if got := store.wholes.Load(); got != 3 {
		t.Fatalf("whole fetches %d, want 3 (small, old and the invalid index's blob)", got)
	}
	if got := store.indexReq.Load(); got != 3 {
		t.Fatalf("index requests %d, want 3: a small file never asks for one", got)
	}
	st := s.rangedStats()
	if st.NoIndex != 2 || st.Blobs != 1 {
		t.Fatalf("stats %+v", st)
	}
}

func TestRangedCompleteBlobIsCheckedAgainstItsObjectHash(t *testing.T) {
	withRangedMin(t, 64<<10)
	store := newRangedStore()
	big := randomBytes(testBig, 7)
	hash := store.put(big, testChunk)
	// R2 holds other bytes under the hash, and the index describes them: every chunk checks out, the whole does not.
	other := append([]byte(nil), big...)
	other[len(other)-1] ^= 1
	store.served[hash] = other
	store.indexes[hash] = buildIndex(hash, other, testChunk)
	s := newRangedServer(t, []TreeEntry{{Path: "big.bin", Type: "file", Mode: 0o644, Size: uint64(len(big)), BlobHash: hash}}, store)
	rb := s.rangedFor(context.Background(), hash)
	if rb == nil {
		t.Fatal("no ranged reader")
	}
	if err := rb.fill(context.Background()); err == nil {
		t.Fatal("a blob that does not match its object hash completed")
	}
	if s.blobs.has(hash) {
		t.Fatal("a mismatching blob entered the blob cache")
	}
	// Copy-up and later reads use the whole fetch, which the fetcher verifies.
	data, err := s.fetchBlobSingleFlight(context.Background(), hash)
	if err != nil || !bytes.Equal(data, big) || store.wholes.Load() != 1 {
		t.Fatalf("whole fallback: %v, whole fetches %d", err, store.wholes.Load())
	}
}

func TestRangedWritesToAPartlyReadFileSeeTheWholeVerifiedFile(t *testing.T) {
	withRangedMin(t, 64<<10)
	for _, c := range []struct {
		name string
		do   func(t *testing.T, s *CowFuseServer, id uint64, want []byte) []byte
	}{
		{"overwrite", func(t *testing.T, s *CowFuseServer, id uint64, want []byte) []byte {
			at := 30*testChunk + 7
			fuseWrite(t, s, id, uint64(at), []byte("HELLO"))
			return append(append(append([]byte(nil), want[:at]...), "HELLO"...), want[at+5:]...)
		}},
		{"append", func(t *testing.T, s *CowFuseServer, id uint64, want []byte) []byte {
			fuseWrite(t, s, id, uint64(len(want)), []byte("tail\n"))
			return append(append([]byte(nil), want...), "tail\n"...)
		}},
		{"truncate", func(t *testing.T, s *CowFuseServer, id uint64, want []byte) []byte {
			fuseTruncate(t, s, id, 50*testChunk+3)
			return append([]byte(nil), want[:50*testChunk+3]...)
		}},
		{"open-trunc", func(t *testing.T, s *CowFuseServer, id uint64, want []byte) []byte {
			body := make([]byte, 8)
			binary.LittleEndian.PutUint32(body[0:4], uint32(syscall.O_TRUNC|syscall.O_WRONLY))
			out := s.handleOpen(context.Background(), 1, id, body, false)
			if errno := int32(binary.LittleEndian.Uint32(out[4:8])); errno != 0 {
				t.Fatalf("open O_TRUNC: errno %d", -errno)
			}
			fuseWrite(t, s, id, 0, []byte("new"))
			return []byte("new")
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			store := newRangedStore()
			big := randomBytes(testBig, 8)
			hash := store.put(big, testChunk)
			s := newRangedServer(t, []TreeEntry{{Path: "big.bin", Type: "file", Mode: 0o644, Size: uint64(len(big)), BlobHash: hash}}, store)
			id := nodeID(t, s, "big.bin")
			if got := fuseRead(t, s, id, 0, 4096); !bytes.Equal(got, big[:4096]) {
				t.Fatal("first read differs")
			}
			want := c.do(t, s, id, big)
			if got := readAll(t, s, id, len(want), 128<<10); !bytes.Equal(got, want) {
				t.Fatal("the file after the write differs")
			}
			if store.wholes.Load() != 0 {
				t.Fatal("the copy-up fetched the whole blob instead of filling the missing chunks")
			}
			delta, err := s.CollectDelta()
			if err != nil || len(delta.Puts) != 1 || !bytes.Equal(delta.Puts[0].Data, want) {
				t.Fatalf("delta %v: puts %d", err, len(delta.Puts))
			}
		})
	}
}

func TestRangedPrefetchFillsLargeBlobsInChunks(t *testing.T) {
	withRangedMin(t, 64<<10)
	store := newRangedStore()
	big := randomBytes(testBig, 9)
	old := randomBytes(200<<10, 10)
	hash, hOld := store.put(big, testChunk), store.put(old, 0)
	s := newRangedServer(t, []TreeEntry{
		{Path: "a/big.bin", Type: "file", Mode: 0o644, Size: uint64(len(big)), BlobHash: hash},
		{Path: "b/old.bin", Type: "file", Mode: 0o644, Size: uint64(len(old)), BlobHash: hOld},
	}, store)
	cfg := DefaultPrefetchConfig()
	cfg.MinFreeBytes = 0
	s.startPrefetch(cfg)
	defer s.stopPrefetch()
	st := waitPrefetch(t, s)
	if st.State != "done" || st.Blobs != 2 || st.Bytes != int64(len(big)+len(old)) {
		t.Fatalf("prefetch %+v", st)
	}
	if !s.blobs.has(hash) || !s.blobs.has(hOld) {
		t.Fatal("prefetched blobs not cached")
	}
	if store.wholes.Load() != 1 {
		t.Fatalf("whole fetches %d: only the blob without an index is fetched whole", store.wholes.Load())
	}
	if got := s.rangedStats(); got.Chunks != int64(len(store.indexes[hash].Chunks)) || got.Completed != 1 {
		t.Fatalf("ranged %+v", got)
	}
}

func TestRangedConcurrentReadersShareChunks(t *testing.T) {
	withRangedMin(t, 64<<10)
	store := newRangedStore()
	store.delay = 2 * time.Millisecond
	big := randomBytes(testBig, 11)
	hash := store.put(big, testChunk)
	s := newRangedServer(t, []TreeEntry{{Path: "big.bin", Type: "file", Mode: 0o644, Size: uint64(len(big)), BlobHash: hash}}, store)
	id := nodeID(t, s, "big.bin")
	var wg sync.WaitGroup
	errs := make(chan error, 16)
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func(seed int64) {
			defer wg.Done()
			r := rand.New(rand.NewSource(seed))
			for i := 0; i < 40; i++ {
				off := r.Intn(len(big))
				n := 1 + r.Intn(64<<10)
				body := make([]byte, 40)
				binary.LittleEndian.PutUint64(body[8:16], uint64(off))
				binary.LittleEndian.PutUint32(body[16:20], uint32(n))
				out := s.handleRead(context.Background(), 1, id, body)
				if errno := binary.LittleEndian.Uint32(out[4:8]); errno != 0 {
					errs <- fmt.Errorf("errno %d", errno)
					return
				}
				end := min(off+n, len(big))
				if !bytes.Equal(out[fuseOutHeaderSize:], big[off:end]) {
					errs <- errors.New("concurrent read differs")
					return
				}
			}
		}(int64(g))
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	if store.wholes.Load() != 0 {
		t.Fatal("whole fetch under concurrent ranged reads")
	}
	store.perChunk.Range(func(k, v any) bool {
		if n := v.(*atomic.Int64).Load(); n != 1 {
			t.Errorf("range %s fetched %d times", k, n)
		}
		return true
	})
}

func TestChunkIndexValidate(t *testing.T) {
	data := randomBytes(100_000, 12)
	hash := testObjectHash(data)
	good := buildIndex(hash, data, 8192)
	if err := good.Validate(hash, int64(len(data))); err != nil {
		t.Fatal(err)
	}
	for name, mutate := range map[string]func(ix *ChunkIndex){
		"version":     func(ix *ChunkIndex) { ix.Version = 2 },
		"hash":        func(ix *ChunkIndex) { ix.Hash = testObjectHash([]byte("x")) },
		"size":        func(ix *ChunkIndex) { ix.Size++ },
		"chunk count": func(ix *ChunkIndex) { ix.Chunks = ix.Chunks[1:] },
		"tiny chunks": func(ix *ChunkIndex) { ix.ChunkBytes = 1 },
		"huge chunks": func(ix *ChunkIndex) { ix.ChunkBytes = 1 << 30 },
		"bad hex":     func(ix *ChunkIndex) { ix.Chunks[0] = "ZZ" + ix.Chunks[0][2:] },
	} {
		ix := *good
		ix.Chunks = append([]string(nil), good.Chunks...)
		mutate(&ix)
		if err := ix.Validate(hash, int64(len(data))); err == nil {
			t.Errorf("%s: invalid index accepted", name)
		}
	}
	var nilIndex *ChunkIndex
	if nilIndex.Validate(hash, 1) == nil {
		t.Error("nil index accepted")
	}
}
