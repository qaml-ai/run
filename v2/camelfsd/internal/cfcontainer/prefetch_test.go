package cfcontainer

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"
)

// batchBlobStore is a fakeBlobStore with the batch endpoint, recording what each request asked for.
type batchBlobStore struct {
	*fakeBlobStore
	mu          sync.Mutex
	unsupported bool
	batches     [][]string
	singles     []string
	gate        chan struct{} // when set, every request waits for it
}

func (b *batchBlobStore) FetchBlobs(ctx context.Context, hashes []string) (map[string][]byte, error) {
	if b.gate != nil {
		<-b.gate
	}
	b.mu.Lock()
	unsupported := b.unsupported
	if !unsupported {
		b.batches = append(b.batches, append([]string(nil), hashes...))
	}
	b.mu.Unlock()
	if unsupported {
		return nil, ErrBatchUnsupported
	}
	out := make(map[string][]byte)
	for _, h := range hashes {
		if data, err := b.fakeBlobStore.FetchBlob(ctx, h); err == nil {
			out[h] = data
		}
	}
	return out, nil
}

func (b *batchBlobStore) FetchBlob(ctx context.Context, hash string) ([]byte, error) {
	if b.gate != nil {
		<-b.gate
	}
	b.mu.Lock()
	b.singles = append(b.singles, hash)
	b.mu.Unlock()
	return b.fakeBlobStore.FetchBlob(ctx, hash)
}

func prefetchTree(t *testing.T, store *fakeBlobStore, dirs []string, perDir int, size int) []TreeEntry {
	t.Helper()
	var manifest []TreeEntry
	for _, d := range dirs {
		for i := 0; i < perDir; i++ {
			body := bytes.Repeat([]byte(fmt.Sprintf("%s/%d.", d, i)), size+1)[:size]
			manifest = append(manifest, TreeEntry{Path: fmt.Sprintf("%s/f%03d.py", d, i), Type: "file", Mode: 0o644, Size: uint64(len(body)), BlobHash: store.put(body)})
		}
	}
	return manifest
}

func waitPrefetch(t *testing.T, s *CowFuseServer) PrefetchStats {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if st := s.prefetchStats(); st != nil && st.State != "running" {
			return *st
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("prefetch did not finish")
	return PrefetchStats{}
}

func TestPrefetchFetchesTreeInBatchesToDisk(t *testing.T) {
	store := &batchBlobStore{fakeBlobStore: newFakeBlobStore()}
	manifest := prefetchTree(t, store.fakeBlobStore, []string{"venv/a", "venv/b", "venv/c"}, 40, 1000)
	big := bytes.Repeat([]byte("L"), 3<<20)
	manifest = append(manifest, TreeEntry{Path: "venv/lib.so", Type: "file", Mode: 0o755, Size: uint64(len(big)), BlobHash: store.put(big)})
	dir := t.TempDir()
	s, err := NewCowFuseServerWithConfig(manifest, store, filepath.Join(dir, "upper"), MountConfig{})
	if err != nil {
		t.Fatal(err)
	}
	cfg := DefaultPrefetchConfig()
	cfg.BatchMaxBlobs = 16
	cfg.MinFreeBytes = 0
	s.startPrefetch(cfg)
	defer s.stopPrefetch()
	st := waitPrefetch(t, s)
	if st.State != "done" || st.Blobs != 121 || st.Errors != 0 || !st.BatchMode {
		t.Fatalf("prefetch stats %+v", st)
	}
	store.mu.Lock()
	batches, singles := len(store.batches), append([]string(nil), store.singles...)
	for _, b := range store.batches {
		if len(b) > 16 {
			t.Fatalf("batch of %d blobs", len(b))
		}
	}
	store.mu.Unlock()
	if batches < 120/16 || len(singles) != 1 || singles[0] != manifest[len(manifest)-1].BlobHash {
		t.Fatalf("batches %d, singles %v: small blobs go in batches, a large one alone", batches, singles)
	}
	// Everything is on disk, not in memory, and reads need no request.
	if got := s.blobs.memBytes.Load(); got != 0 {
		t.Fatalf("%d blob bytes held in memory", got)
	}
	before := store.fetches.Load()
	for _, e := range manifest {
		buf := make([]byte, 64)
		n, ok := s.blobs.readAt(e.BlobHash, buf, 1)
		if !ok || n == 0 {
			t.Fatalf("%s not held after prefetch", e.Path)
		}
		data, err := s.fetchBlobSingleFlight(context.Background(), e.BlobHash)
		if err != nil || uint64(len(data)) != e.Size {
			t.Fatalf("%s: %d bytes, %v", e.Path, len(data), err)
		}
	}
	if store.fetches.Load() != before {
		t.Fatal("a prefetched blob was fetched again")
	}
}

func TestPrefetchFallsBackToSinglesOnOlderWorker(t *testing.T) {
	store := &batchBlobStore{fakeBlobStore: newFakeBlobStore(), unsupported: true}
	manifest := prefetchTree(t, store.fakeBlobStore, []string{"a", "b"}, 30, 100)
	s, err := NewCowFuseServerWithConfig(manifest, store, filepath.Join(t.TempDir(), "upper"), MountConfig{})
	if err != nil {
		t.Fatal(err)
	}
	cfg := DefaultPrefetchConfig()
	cfg.MinFreeBytes = 0
	s.startPrefetch(cfg)
	defer s.stopPrefetch()
	st := waitPrefetch(t, s)
	if st.State != "done" || st.Blobs != 60 || st.BatchMode || st.Singles != 60 {
		t.Fatalf("prefetch stats %+v", st)
	}
}

func TestPrefetchStopsAtByteBound(t *testing.T) {
	store := &batchBlobStore{fakeBlobStore: newFakeBlobStore()}
	manifest := prefetchTree(t, store.fakeBlobStore, []string{"a"}, 50, 1000)
	s, err := NewCowFuseServerWithConfig(manifest, store, filepath.Join(t.TempDir(), "upper"), MountConfig{})
	if err != nil {
		t.Fatal(err)
	}
	cfg := DefaultPrefetchConfig()
	cfg.MinFreeBytes = 0
	cfg.MaxBytes = 10_500
	cfg.BatchMaxBlobs = 4
	s.startPrefetch(cfg)
	defer s.stopPrefetch()
	st := waitPrefetch(t, s)
	if st.State != "stopped" || st.StopReason != "max_bytes" || st.Bytes != 10_000 {
		t.Fatalf("prefetch stats %+v", st)
	}
}

// A read that misses moves its directory's subtree to the front: the reader's siblings come next.
func TestPrefetchBoostsTheDirectoryAReaderWaitsOn(t *testing.T) {
	store := &batchBlobStore{fakeBlobStore: newFakeBlobStore(), gate: make(chan struct{})}
	manifest := prefetchTree(t, store.fakeBlobStore, []string{"a", "m", "z/pkg"}, 20, 100)
	s, err := NewCowFuseServerWithConfig(manifest, store, filepath.Join(t.TempDir(), "upper"), MountConfig{})
	if err != nil {
		t.Fatal(err)
	}
	cfg := DefaultPrefetchConfig()
	cfg.MinFreeBytes = 0
	cfg.Concurrency = 1
	cfg.BatchMaxBlobs = 5
	s.startPrefetch(cfg)
	defer s.stopPrefetch()
	// The first batch (from a/) is waiting at the gate; a reader now misses z/pkg/f007.py.
	time.Sleep(20 * time.Millisecond)
	s.mu.RLock()
	node := s.lookupPathLocked("z/pkg/f007.py")
	s.mu.RUnlock()
	s.boostPrefetch(node.ino)
	close(store.gate)
	st := waitPrefetch(t, s)
	if st.State != "done" || st.Boosts != 1 || st.Blobs != 60 {
		t.Fatalf("prefetch stats %+v", st)
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	byHash := map[string]string{}
	for _, e := range manifest {
		byHash[e.BlobHash] = e.Path
	}
	if first := byHash[store.batches[0][0]]; first != "a/f000.py" {
		t.Fatalf("first batch starts at %s", first)
	}
	for i := 1; i <= 4; i++ { // z/pkg's 20 blobs, before m/
		for _, h := range store.batches[i] {
			if p := byHash[h]; filepath.Dir(p) != "z/pkg" {
				t.Fatalf("batch %d holds %s, want z/pkg first", i, p)
			}
		}
	}
}

// The FUSE read path: a held blob is read from the disk cache without a request.
func TestReadServesPrefetchedBlobFromDisk(t *testing.T) {
	store := newFakeBlobStore()
	body := []byte("print('hello from the lower layer')\n")
	manifest := []TreeEntry{{Path: "m.py", Type: "file", Mode: 0o644, Size: uint64(len(body)), BlobHash: store.put(body)}}
	s, err := NewCowFuseServerWithConfig(manifest, store, filepath.Join(t.TempDir(), "upper"), MountConfig{})
	if err != nil {
		t.Fatal(err)
	}
	s.blobs.put(manifest[0].BlobHash, body)
	s.mu.RLock()
	ino := s.lookupPathLocked("m.py").ino
	s.mu.RUnlock()
	req := make([]byte, 40)
	binary.LittleEndian.PutUint64(req[8:16], 6)
	binary.LittleEndian.PutUint32(req[16:20], 4096)
	reply := s.handleRead(context.Background(), 1, ino, req)
	if got := reply[fuseOutHeaderSize:]; string(got) != string(body[6:]) {
		t.Fatalf("read %q", got)
	}
	if errno := int32(binary.LittleEndian.Uint32(reply[4:8])); errno != 0 {
		t.Fatalf("errno %v", syscall.Errno(-errno))
	}
	if n := store.fetches.Load(); n != 0 {
		t.Fatalf("%d fetches for a held blob", n)
	}
}

// A mounted commit's files keep one mtime across mounts, so bytecode compiled against them stays valid after a
// VM restart (see LowerMtimeSec).
func TestLowerFilesHaveFixedMtime(t *testing.T) {
	store := newFakeBlobStore()
	body := []byte("x = 1\n")
	manifest := []TreeEntry{{Path: "pkg/mod.py", Type: "file", Mode: 0o644, Size: uint64(len(body)), BlobHash: store.put(body)}}
	for i := 0; i < 2; i++ {
		s, err := NewCowFuseServerWithConfig(manifest, store, filepath.Join(t.TempDir(), "upper"), MountConfig{})
		if err != nil {
			t.Fatal(err)
		}
		s.mu.RLock()
		for _, p := range []string{"pkg", "pkg/mod.py"} {
			if n := s.lookupPathLocked(p); n.mtimeSec != LowerMtimeSec || n.mtimeNsec != 0 {
				t.Fatalf("%s mtime %d.%d, want %d", p, n.mtimeSec, n.mtimeNsec, LowerMtimeSec)
			}
		}
		s.mu.RUnlock()
	}
}
