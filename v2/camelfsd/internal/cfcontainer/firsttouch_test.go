package cfcontainer

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func readNode(t *testing.T, s *CowFuseServer, rel string) []byte {
	t.Helper()
	s.mu.RLock()
	n := s.lookupPathLocked(rel)
	s.mu.RUnlock()
	if n == nil {
		t.Fatalf("%s not in tree", rel)
	}
	req := make([]byte, 40)
	binary.LittleEndian.PutUint32(req[16:20], 1<<20)
	reply := s.handleRead(context.Background(), 1, n.ino, req)
	if errno := int32(binary.LittleEndian.Uint32(reply[4:8])); errno != 0 {
		t.Fatalf("read %s: errno %d", rel, errno)
	}
	return reply[fuseOutHeaderSize:]
}

func touchTree(t *testing.T, files map[string]string) (*CowFuseServer, *fakeBlobStore) {
	t.Helper()
	store := newFakeBlobStore()
	var manifest []TreeEntry
	for p, body := range files {
		manifest = append(manifest, TreeEntry{Path: p, Type: "file", Mode: 0o644, Size: uint64(len(body)), BlobHash: store.put([]byte(body))})
	}
	s, err := NewCowFuseServerWithConfig(manifest, store, filepath.Join(t.TempDir(), "upper"), MountConfig{})
	if err != nil {
		t.Fatal(err)
	}
	return s, store
}

// A boot's first reads of committed files are recorded once each, in order; each report holds the whole list and
// comes only when it grew.
func TestFirstTouchRecordsCommittedReadsInOrder(t *testing.T) {
	s, _ := touchTree(t, map[string]string{"a/x.py": "x", "b/y.py": "yy", "c.txt": "ccc", "empty": ""})
	if got := s.TakeFirstTouch(); got != nil {
		t.Fatalf("nothing read yet, got %v", got)
	}
	readNode(t, s, "b/y.py")
	readNode(t, s, "a/x.py")
	readNode(t, s, "b/y.py")
	if got, want := s.TakeFirstTouch(), []string{"b/y.py", "a/x.py"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("first touch %v, want %v", got, want)
	}
	if got := s.TakeFirstTouch(); got != nil {
		t.Fatalf("unchanged list reported again: %v", got)
	}
	readNode(t, s, "a/x.py")
	if got := s.TakeFirstTouch(); got != nil {
		t.Fatalf("a re-read reported: %v", got)
	}
	if got := string(readNode(t, s, "c.txt")); got != "ccc" {
		t.Fatalf("c.txt read %q", got)
	}
	if got, want := s.TakeFirstTouch(), []string{"b/y.py", "a/x.py", "c.txt"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("first touch %v, want %v", got, want)
	}
}

// A file the boot wrote (now on the upper layer) is not a committed read.
func TestFirstTouchSkipsWrittenFiles(t *testing.T) {
	s, _ := touchTree(t, map[string]string{"w.txt": "old", "r.txt": "read"})
	s.mu.RLock()
	ino := s.lookupPathLocked("w.txt").ino
	s.mu.RUnlock()
	if _, err := s.ensureUpperFile(context.Background(), ino, false); err != nil {
		t.Fatal(err)
	}
	if got := string(readNode(t, s, "w.txt")); got != "old" {
		t.Fatalf("w.txt read %q", got)
	}
	readNode(t, s, "r.txt")
	if got, want := s.TakeFirstTouch(), []string{"r.txt"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("first touch %v, want %v", got, want)
	}
}

func TestFirstTouchStopsAtFileBound(t *testing.T) {
	files := map[string]string{}
	for i := 0; i < FirstTouchMaxFiles+10; i++ {
		files[fmt.Sprintf("d/f%05d", i)] = "z"
	}
	s, _ := touchTree(t, files)
	for i := 0; i < FirstTouchMaxFiles+10; i++ {
		readNode(t, s, fmt.Sprintf("d/f%05d", i))
	}
	got := s.TakeFirstTouch()
	if len(got) != FirstTouchMaxFiles || got[0] != "d/f00000" || got[len(got)-1] != fmt.Sprintf("d/f%05d", FirstTouchMaxFiles-1) {
		t.Fatalf("recorded %d files (%s..%s), want the first %d", len(got), got[0], got[len(got)-1], FirstTouchMaxFiles)
	}
}

func TestFirstTouchStopsAfterWindow(t *testing.T) {
	s, _ := touchTree(t, map[string]string{"a": "1", "b": "2"})
	readNode(t, s, "a")
	s.touches.mu.Lock()
	s.touches.first = time.Now().Add(-FirstTouchWindow - time.Second)
	s.touches.mu.Unlock()
	readNode(t, s, "b")
	if got, want := s.TakeFirstTouch(), []string{"a"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("first touch %v, want %v", got, want)
	}
}

// The hint's files come first, in its order; then the depth-first walk. Paths the tree lacks, directories and
// duplicates are skipped.
func TestPrefetchFetchesHintFirst(t *testing.T) {
	store := &batchBlobStore{fakeBlobStore: newFakeBlobStore()}
	manifest := prefetchTree(t, store.fakeBlobStore, []string{"a", "m", "z/pkg"}, 20, 100)
	s, err := NewCowFuseServerWithConfig(manifest, store, filepath.Join(t.TempDir(), "upper"), MountConfig{})
	if err != nil {
		t.Fatal(err)
	}
	cfg := DefaultPrefetchConfig()
	cfg.MinFreeBytes = 0
	cfg.Concurrency = 1
	cfg.BatchMaxBlobs = 5
	cfg.Hint = []string{"z/pkg/f003.py", "gone/x.py", "m/f001.py", "z", "z/pkg/f003.py", "../etc/passwd", "/m/f002.py"}
	s.startPrefetch(cfg)
	defer s.stopPrefetch()
	st := waitPrefetch(t, s)
	if st.State != "done" || st.Blobs != 60 || st.HintFiles != 3 || st.HintBytes != 300 {
		t.Fatalf("prefetch stats %+v", st)
	}
	byHash := map[string]string{}
	for _, e := range manifest {
		byHash[e.BlobHash] = e.Path
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	var first []string
	for _, h := range store.batches[0] {
		first = append(first, byHash[h])
	}
	// "/m/f002.py" cleans to m/f002.py, a path in the tree: still only a reorder.
	if want := []string{"z/pkg/f003.py", "m/f001.py", "m/f002.py", "a/f000.py", "a/f001.py"}; !reflect.DeepEqual(first, want) {
		t.Fatalf("first batch %v, want %v", first, want)
	}
	seen := map[string]int{}
	for _, b := range store.batches {
		for _, h := range b {
			seen[h]++
		}
	}
	for h, n := range seen {
		if n != 1 {
			t.Fatalf("%s fetched %d times", byHash[h], n)
		}
	}
}

// A miss on a hinted file leaves the order alone (the reader follows the hint); a miss elsewhere still moves its
// directory to the front.
func TestPrefetchMissOnHintedFileDoesNotBoost(t *testing.T) {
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
	cfg.Hint = []string{"a/f000.py", "z/pkg/f001.py", "z/pkg/f002.py", "z/pkg/f003.py", "z/pkg/f004.py", "z/pkg/f005.py"}
	s.startPrefetch(cfg)
	defer s.stopPrefetch()
	time.Sleep(20 * time.Millisecond) // the first batch waits at the gate
	ino := func(p string) uint64 {
		s.mu.RLock()
		defer s.mu.RUnlock()
		return s.lookupPathLocked(p).ino
	}
	s.boostPrefetch(ino("z/pkg/f005.py"))
	if st := s.prefetchStats(); st.Boosts != 0 {
		t.Fatalf("a miss on a hinted file boosted: %+v", st)
	}
	s.boostPrefetch(ino("m/f010.py"))
	close(store.gate)
	st := waitPrefetch(t, s)
	if st.State != "done" || st.Boosts != 1 || st.Blobs != 60 {
		t.Fatalf("prefetch stats %+v", st)
	}
	byHash := map[string]string{}
	for _, e := range manifest {
		byHash[e.BlobHash] = e.Path
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	// Batch 0 (claimed before the misses): the hint's first five. Then m/ (the boosted miss), before the hint's rest.
	if p := byHash[store.batches[0][0]]; p != "a/f000.py" {
		t.Fatalf("first batch starts at %s", p)
	}
	if p := byHash[store.batches[1][0]]; filepath.Dir(p) != "m" {
		t.Fatalf("second batch starts at %s, want m/ (boosted)", p)
	}
}

// Correctness through a real FUSE mount with a hinted prefetch: every file reads back its committed bytes; overwrite,
// truncate and append of hinted files work and the delta carries the new bytes; the first touches are recorded.
func TestHintedPrefetchMountReadsAndWrites(t *testing.T) {
	requireFuse(t)
	store := &batchBlobStore{fakeBlobStore: newFakeBlobStore()}
	files := map[string][]byte{}
	var manifest []TreeEntry
	for i := 0; i < 40; i++ {
		p := fmt.Sprintf("pkg/m%02d.py", i)
		files[p] = bytes.Repeat([]byte(fmt.Sprintf("v = %d\n", i)), 50+i)
		manifest = append(manifest, TreeEntry{Path: p, Type: "file", Mode: 0o644, Size: uint64(len(files[p])), BlobHash: store.put(files[p])})
	}
	baseDir := t.TempDir()
	sess, err := Mount(context.Background(), manifest, store, filepath.Join(baseDir, "state"), filepath.Join(baseDir, "ws"))
	if err != nil {
		t.Fatalf("Mount: %v", err)
	}
	defer func() { _ = sess.Close() }()
	cfg := DefaultPrefetchConfig()
	cfg.MinFreeBytes = 0
	cfg.Hint = []string{"pkg/m30.py", "pkg/m07.py", "pkg/m11.py", "pkg/m12.py"}
	sess.StartPrefetch(cfg)
	ws := sess.MountDir
	withFuseDeadline(t, sess, func() error {
		for _, p := range []string{"pkg/m30.py", "pkg/m07.py"} {
			got, err := os.ReadFile(filepath.Join(ws, p))
			if err != nil || !bytes.Equal(got, files[p]) {
				return fmt.Errorf("%s: %v (%d bytes)", p, err, len(got))
			}
		}
		if err := os.WriteFile(filepath.Join(ws, "pkg/m30.py"), []byte("overwritten\n"), 0o644); err != nil {
			return err
		}
		if err := os.Truncate(filepath.Join(ws, "pkg/m11.py"), 3); err != nil {
			return err
		}
		f, err := os.OpenFile(filepath.Join(ws, "pkg/m12.py"), os.O_WRONLY|os.O_APPEND, 0)
		if err != nil {
			return err
		}
		if _, err := f.WriteString("appended\n"); err != nil {
			return err
		}
		_ = f.Close()
		want := map[string][]byte{
			"pkg/m30.py": []byte("overwritten\n"),
			"pkg/m11.py": files["pkg/m11.py"][:3],
			"pkg/m12.py": append(append([]byte(nil), files["pkg/m12.py"]...), "appended\n"...),
		}
		for i := 0; i < 40; i++ {
			p := fmt.Sprintf("pkg/m%02d.py", i)
			exp, ok := want[p]
			if !ok {
				exp = files[p]
			}
			got, err := os.ReadFile(filepath.Join(ws, p))
			if err != nil || sha256.Sum256(got) != sha256.Sum256(exp) {
				return fmt.Errorf("%s: %v, content hash differs (%d bytes, want %d)", p, err, len(got), len(exp))
			}
		}
		waitPrefetch(t, sess.Server)
		delta, err := sess.Server.CollectDelta()
		if err != nil {
			return err
		}
		if len(delta.Puts) != 3 || len(delta.Deletes) != 0 {
			return fmt.Errorf("delta %d puts %d deletes, want 3 puts", len(delta.Puts), len(delta.Deletes))
		}
		for _, put := range delta.Puts {
			if !bytes.Equal(put.Data, want[put.Path]) {
				return fmt.Errorf("delta %s = %q", put.Path, put.Data)
			}
		}
		touched := sess.TakeFirstTouch()
		if len(touched) < 2 || touched[0] != "pkg/m30.py" || touched[1] != "pkg/m07.py" {
			return fmt.Errorf("first touch %v, want pkg/m30.py, pkg/m07.py first", touched)
		}
		return nil
	})
}
