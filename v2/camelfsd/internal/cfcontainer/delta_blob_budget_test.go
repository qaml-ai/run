package cfcontainer

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// With BlobMinBytes, large files leave the chunk's byte budget (they travel apart) and fill MaxBlobBytes instead;
// small files are counted at their base64 size, not their raw size.
func TestCollectBudgetsEncodedBytesAndBlobs(t *testing.T) {
	sess, dir := overlayDirSession(t)
	write := func(name string, n int) {
		if err := os.WriteFile(filepath.Join(dir, name), make([]byte, n), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("a-big.bin", 3<<20)
	write("b-big.bin", 3<<20)
	write("c-small.txt", 900)
	write("d-small.txt", 900)
	opts := CollectOptions{MaxBytes: 1 << 20, BlobMinBytes: 1 << 20, MaxBlobBytes: 5 << 20}
	r, err := sess.CollectDeltaChunk(opts)
	if err != nil {
		t.Fatal(err)
	}
	// Two 3 MiB blobs would pass MaxBlobBytes (5 MiB): the second starts the next chunk rather than join the first
	// in memory.
	if !equalStrings(putPaths(r.Delta), []string{"a-big.bin"}) || !r.HasMore {
		t.Fatalf("first chunk = %v hasMore=%v", putPaths(r.Delta), r.HasMore)
	}
	opts.AfterPath = r.NextAfterPath
	r2, err := sess.CollectDeltaChunk(opts)
	if err != nil {
		t.Fatal(err)
	}
	if !equalStrings(putPaths(r2.Delta), []string{"b-big.bin", "c-small.txt", "d-small.txt"}) || r2.HasMore {
		t.Fatalf("second chunk = %v hasMore=%v", putPaths(r2.Delta), r2.HasMore)
	}

	// Base64 counts: 900 raw bytes are 1200 on the wire (plus the path and framing), so a 1300-byte budget closes
	// after one small file, where counting raw bytes would have taken both.
	r3, err := sess.CollectDeltaChunk(CollectOptions{AfterPath: "b-big.bin", MaxBytes: 1300})
	if err != nil {
		t.Fatal(err)
	}
	if !equalStrings(putPaths(r3.Delta), []string{"c-small.txt"}) || !r3.HasMore {
		t.Fatalf("encoded budget chunk = %v hasMore=%v", putPaths(r3.Delta), r3.HasMore)
	}
}

func TestStaleDeltaPathsAfterApplyOps(t *testing.T) {
	sess, dir := overlayDirSession(t)
	for _, name := range []string{"x.txt", "y.txt"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("bash"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	r, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if stale, unknown := sess.StaleDeltaPaths([]string{r.DeltaID}); len(stale) != 0 || len(unknown) != 0 {
		t.Fatalf("fresh collect: stale=%v unknown=%v", stale, unknown)
	}
	if err := sess.ApplyOps([]LiveOp{{Kind: "put", Path: "y.txt", Mode: 0o644, Data: []byte("tool")}}); err != nil {
		t.Fatal(err)
	}
	stale, unknown := sess.StaleDeltaPaths([]string{r.DeltaID, "dlt_missing"})
	if !equalStrings(stale, []string{"y.txt"}) || !equalStrings(unknown, []string{"dlt_missing"}) {
		t.Fatalf("after apply_ops: stale=%v unknown=%v", stale, unknown)
	}
}

func TestInvalidTreeIsRefused(t *testing.T) {
	for name, manifest := range map[string][]TreeEntry{
		"file with a child":     {{Path: "a", Type: "file", Mode: 0o644}, {Path: "a/b.txt", Type: "file", Mode: 0o644}},
		"symlink with a child":  {{Path: "l", Type: "symlink", LinkTarget: "x"}, {Path: "l/b.txt", Type: "file", Mode: 0o644}},
		"directory then a file": {{Path: "d/x.txt", Type: "file", Mode: 0o644}, {Path: "d", Type: "file", Mode: 0o644}},
		"file then a directory": {{Path: "f", Type: "file", Mode: 0o644}, {Path: "f", Type: "dir"}, {Path: "f/x", Type: "file"}},
	} {
		if _, err := NewCowFuseServer(manifest, newFakeBlobStore(), t.TempDir()); !errors.Is(err, ErrInvalidTree) {
			t.Fatalf("%s: err = %v, want ErrInvalidTree", name, err)
		}
	}
	if _, err := NewCowFuseServer([]TreeEntry{{Path: "d", Type: "dir"}, {Path: "d/x", Type: "file", Mode: 0o644}}, newFakeBlobStore(), t.TempDir()); err != nil {
		t.Fatalf("a valid tree: %v", err)
	}
}

// A file larger than MaxBlobBytes travels alone: the blobs a chunk reads into memory are MaxBlobBytes or one file.
func TestCollectLargeBlobGetsItsOwnChunk(t *testing.T) {
	sess, dir := overlayDirSession(t)
	for name, n := range map[string]int{"a.bin": 2 << 20, "b-huge.bin": 9 << 20, "c.bin": 2 << 20, "d.txt": 10} {
		if err := os.WriteFile(filepath.Join(dir, name), make([]byte, n), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	opts := CollectOptions{MaxBytes: 1 << 20, BlobMinBytes: 1 << 20, MaxBlobBytes: 4 << 20}
	var chunks [][]string
	for {
		r, err := sess.CollectDeltaChunk(opts)
		if err != nil {
			t.Fatal(err)
		}
		chunks = append(chunks, putPaths(r.Delta))
		if !r.HasMore {
			break
		}
		opts.AfterPath = r.NextAfterPath
	}
	want := [][]string{{"a.bin"}, {"b-huge.bin"}, {"c.bin", "d.txt"}}
	if len(chunks) != len(want) {
		t.Fatalf("chunks = %v, want %v", chunks, want)
	}
	for i := range want {
		if !equalStrings(chunks[i], want[i]) {
			t.Fatalf("chunks = %v, want %v", chunks, want)
		}
	}
}

// A file over MaxDeltaFileBytes is skipped without being read, so it never closes a chunk of blobs.
func TestCollectSkippedFileDoesNotSplitTheChunk(t *testing.T) {
	sess, dir := overlayDirSession(t)
	if err := os.WriteFile(filepath.Join(dir, "a.bin"), make([]byte, 2<<20), 0o644); err != nil {
		t.Fatal(err)
	}
	// Sparse: no room needed.
	if err := os.WriteFile(filepath.Join(dir, "b-huge.db"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(filepath.Join(dir, "b-huge.db"), MaxDeltaFileBytes+1); err != nil {
		t.Fatal(err)
	}
	r, err := sess.CollectDeltaChunk(CollectOptions{MaxBytes: 1 << 20, BlobMinBytes: 1 << 20, MaxBlobBytes: 4 << 20})
	if err != nil {
		t.Fatal(err)
	}
	if r.HasMore || !equalStrings(putPaths(r.Delta), []string{"a.bin"}) || len(r.Delta.Skipped) != 1 || r.Delta.Skipped[0].Size != MaxDeltaFileBytes+1 {
		t.Fatalf("chunk = %v skipped=%+v hasMore=%v", putPaths(r.Delta), r.Delta.Skipped, r.HasMore)
	}
}

func TestBlobsOverflowDoesNotWrap(t *testing.T) {
	b := chunkBudget{opts: CollectOptions{BlobMinBytes: 1, MaxBlobBytes: 10}, blobBytes: 5, count: 1}
	if !b.blobsOverflow(6) || b.blobsOverflow(5) || b.blobsOverflow(1<<62) {
		t.Fatal("blobsOverflow: want 6 over, 5 within, a size over MaxDeltaFileBytes never")
	}
}
