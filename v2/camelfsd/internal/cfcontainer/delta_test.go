package cfcontainer

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"syscall"
	"testing"

)

// overlayDirSession builds an overlay-mode session over a plain directory: the kernel
// overlayfs itself needs root, but every two-phase decision lives in the upper-dir walk and
// the baseline maps, which this exercises exactly as production does.
func overlayDirSession(t *testing.T) (*MountSession, string) {
	t.Helper()
	dir := t.TempDir()
	return &MountSession{
		MountDir:     dir,
		UpperDir:     dir,
		overlayMode:  true,
		ovMu:         &sync.Mutex{},
		ovLowerPaths: make(map[string]struct{}),
		ovBaseline:   make(map[string]commitSig),
		ovSeq:        make(map[string]uint64),
	}, dir
}

func putPaths(d *WorkspaceDelta) []string {
	out := make([]string, 0, len(d.Puts))
	for _, p := range d.Puts {
		out = append(out, p.Path)
	}
	sort.Strings(out)
	return out
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestOverlayCollectIsNonDestructiveUntilAck(t *testing.T) {
	sess, dir := overlayDirSession(t)
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("A1"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "b.txt"), []byte("B1"), 0o644); err != nil {
		t.Fatal(err)
	}

	r1, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatalf("collect 1: %v", err)
	}
	if !equalStrings(putPaths(r1.Delta), []string{"a.txt", "b.txt"}) || r1.HasMore {
		t.Fatalf("collect 1 = %v hasMore=%v", putPaths(r1.Delta), r1.HasMore)
	}

	// A failed commit means no ack: the same delta must come back whole.
	r2, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatalf("collect 2: %v", err)
	}
	if !equalStrings(putPaths(r2.Delta), []string{"a.txt", "b.txt"}) {
		t.Fatalf("un-acked collect dropped files: %v", putPaths(r2.Delta))
	}
	if r2.DeltaID == r1.DeltaID {
		t.Fatalf("delta ids must be unique")
	}
	if sess.PendingDeltas() != 2 {
		t.Fatalf("pending = %d, want 2", sess.PendingDeltas())
	}

	// b.txt changes after the collect and before the ack.
	if err := os.WriteFile(filepath.Join(dir, "b.txt"), []byte("B2"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := sess.AckDelta(r1.DeltaID); err != nil {
		t.Fatalf("ack: %v", err)
	}
	if err := sess.AckDelta(r1.DeltaID); err != ErrDeltaUnknown {
		t.Fatalf("second ack of the same id = %v, want ErrDeltaUnknown", err)
	}

	// Only the post-collect change remains; a.txt is committed and silent.
	r3, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatalf("collect 3: %v", err)
	}
	if !equalStrings(putPaths(r3.Delta), []string{"b.txt"}) {
		t.Fatalf("after ack collect = %v, want [b.txt]", putPaths(r3.Delta))
	}
	if string(r3.Delta.Puts[0].Data) != "B2" {
		t.Fatalf("b.txt data = %q, want B2", r3.Delta.Puts[0].Data)
	}
	if err := sess.AckDelta(r3.DeltaID); err != nil {
		t.Fatal(err)
	}
	// The stale r2 ack still carries b.txt=B1; acking it must not regress the baseline.
	if err := sess.AckDelta(r2.DeltaID); err != nil {
		t.Fatal(err)
	}
	r4, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	// b.txt=B1 was re-stamped by the stale ack, so B2 is reported once more and then settles.
	if err := sess.AckDelta(r4.DeltaID); err != nil {
		t.Fatal(err)
	}
	r5, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r5.Delta.Puts) != 0 || len(r5.Delta.Deletes) != 0 {
		t.Fatalf("baseline did not settle: %v", putPaths(r5.Delta))
	}
}

func TestOverlayCollectChunksByCursor(t *testing.T) {
	sess, dir := overlayDirSession(t)
	var want []string
	for i := 0; i < 7; i++ {
		rel := fmt.Sprintf("dir%d/f%d.txt", i%3, i)
		want = append(want, rel)
		if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, rel)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, rel), []byte(fmt.Sprintf("content %d", i)), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	sort.Strings(want)

	var got []string
	var ids []string
	after := ""
	for rounds := 0; ; rounds++ {
		if rounds > 10 {
			t.Fatalf("chunk loop did not terminate")
		}
		r, err := sess.CollectDeltaChunk(CollectOptions{AfterPath: after, MaxPuts: 3})
		if err != nil {
			t.Fatal(err)
		}
		if len(r.Delta.Puts) > 3 {
			t.Fatalf("chunk exceeded MaxPuts: %d", len(r.Delta.Puts))
		}
		got = append(got, putPaths(r.Delta)...)
		ids = append(ids, r.DeltaID)
		if !r.HasMore {
			break
		}
		if r.NextAfterPath == "" || r.NextAfterPath <= after {
			t.Fatalf("cursor did not advance: %q -> %q", after, r.NextAfterPath)
		}
		after = r.NextAfterPath
	}
	sort.Strings(got)
	if !equalStrings(got, want) {
		t.Fatalf("chunks = %v, want %v", got, want)
	}
	if len(ids) != 3 {
		t.Fatalf("expected 3 chunks for 7 files at MaxPuts=3, got %d", len(ids))
	}

	// Acking every chunk commits the whole set.
	for _, id := range ids {
		if err := sess.AckDelta(id); err != nil {
			t.Fatal(err)
		}
	}
	r, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Delta.Puts) != 0 {
		t.Fatalf("after acking all chunks collect = %v", putPaths(r.Delta))
	}

	// MaxBytes: the first entry always fits, then the budget closes the chunk.
	if err := os.WriteFile(filepath.Join(dir, "big1.bin"), make([]byte, 4096), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "big2.bin"), make([]byte, 4096), 0o644); err != nil {
		t.Fatal(err)
	}
	rb, err := sess.CollectDeltaChunk(CollectOptions{MaxBytes: 1024})
	if err != nil {
		t.Fatal(err)
	}
	if len(rb.Delta.Puts) != 1 || !rb.HasMore || rb.NextAfterPath != "big1.bin" {
		t.Fatalf("MaxBytes chunk = %v hasMore=%v next=%q", putPaths(rb.Delta), rb.HasMore, rb.NextAfterPath)
	}
}

func TestOverlayAckSkipsPathsMutatedByApplyOps(t *testing.T) {
	sess, dir := overlayDirSession(t)
	if err := os.WriteFile(filepath.Join(dir, "x.txt"), []byte("bash wrote"), 0o644); err != nil {
		t.Fatal(err)
	}
	r, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	// A Worker file-tool delete lands between the collect and the ack.
	if err := sess.ApplyOps([]LiveOp{{Kind: "delete", Path: "x.txt"}}); err != nil {
		t.Fatal(err)
	}
	if err := sess.AckDelta(r.DeltaID); err != nil {
		t.Fatal(err)
	}
	if _, ok := sess.ovBaseline["x.txt"]; ok {
		t.Fatalf("stale ack resurrected x.txt in the baseline")
	}
	// Recreating the same bytes must be reported: the committed tree no longer has x.txt.
	if err := os.WriteFile(filepath.Join(dir, "x.txt"), []byte("bash wrote"), 0o644); err != nil {
		t.Fatal(err)
	}
	r2, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if !equalStrings(putPaths(r2.Delta), []string{"x.txt"}) {
		t.Fatalf("recreated file not reported: %v", putPaths(r2.Delta))
	}

	// ApplyOps put: its baseline wins over an older collect.
	if err := os.WriteFile(filepath.Join(dir, "y.txt"), []byte("v1"), 0o644); err != nil {
		t.Fatal(err)
	}
	r3, err := sess.CollectDeltaChunk(CollectOptions{AfterPath: "x.txt"})
	if err != nil {
		t.Fatal(err)
	}
	if err := sess.ApplyOps([]LiveOp{{Kind: "put", Path: "y.txt", Mode: 0o644, Data: []byte("v2")}}); err != nil {
		t.Fatal(err)
	}
	if err := sess.AckDelta(r3.DeltaID); err != nil {
		t.Fatal(err)
	}
	if sess.ovBaseline["y.txt"].hash != sha256.Sum256([]byte("v2")) {
		t.Fatalf("stale ack overwrote the ApplyOps baseline for y.txt")
	}
}

func TestPendingSetIsBounded(t *testing.T) {
	var p pendingSet
	for i := 0; i < maxPendingDeltas+5; i++ {
		p.add(&pendingDelta{id: fmt.Sprintf("d%d", i)})
	}
	if p.len() != maxPendingDeltas {
		t.Fatalf("len = %d, want %d", p.len(), maxPendingDeltas)
	}
	if _, ok := p.take("d0"); ok {
		t.Fatalf("oldest delta should have been evicted")
	}
	if _, ok := p.take(fmt.Sprintf("d%d", maxPendingDeltas+4)); !ok {
		t.Fatalf("newest delta missing")
	}
}

// Cowfuse mode (the unprivileged fallback the local daemon runs in) carries the same protocol
// through its dirty/deleted sets.
//
// The file operations here are the ones the pre-existing cowfuse test and the daemon already run
// on the CI image (ubuntu-26.04): create, append (O_APPEND), unlink of a lower file in a subdir.
// A first version also re-opened an existing upper file with O_TRUNC; that hung go test on that
// image's kernel for the job's full 15 min while passing on 6.12 kernels, and nothing here can
// reproduce it. The two-phase semantics do not depend on how a file is modified, so the test
// stays on proven paths; the O_TRUNC re-open on cowfuse is a separate finding.
func TestCowFuseCollectIsNonDestructiveUntilAck(t *testing.T) {
	requireFuse(t)
	store := newFakeBlobStore()
	seed := []byte("seed\n")
	manifest := []TreeEntry{{Path: "dir/seed.txt", Type: "file", Mode: 0o644, Size: uint64(len(seed)), BlobHash: store.put(seed)}}
	baseDir := t.TempDir()
	sess, err := Mount(context.Background(), manifest, store, filepath.Join(baseDir, "state"), filepath.Join(baseDir, "workspace"))
	if err != nil {
		t.Fatalf("Mount: %v", err)
	}
	defer func() { _ = sess.Close() }()
	ws := sess.MountDir

	appendTo := func(rel, text string) error {
		f, err := os.OpenFile(filepath.Join(ws, rel), os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o644)
		if err != nil {
			return err
		}
		if _, err := f.WriteString(text); err != nil {
			_ = f.Close()
			return err
		}
		return f.Close()
	}

	withFuseDeadline(t, sess, func() error {
		if err := appendTo("new.txt", "n1"); err != nil {
			return err
		}
		if err := os.Remove(filepath.Join(ws, "dir/seed.txt")); err != nil {
			return err
		}

		r1, err := sess.CollectDeltaChunk(CollectOptions{})
		if err != nil {
			return err
		}
		if !equalStrings(putPaths(r1.Delta), []string{"new.txt"}) || !equalStrings(r1.Delta.Deletes, []string{"dir/seed.txt"}) {
			return fmt.Errorf("collect 1 puts=%v deletes=%v", putPaths(r1.Delta), r1.Delta.Deletes)
		}
		// No ack: the next collect must report the same puts AND deletes.
		r2, err := sess.CollectDeltaChunk(CollectOptions{})
		if err != nil {
			return err
		}
		if !equalStrings(putPaths(r2.Delta), []string{"new.txt"}) || !equalStrings(r2.Delta.Deletes, []string{"dir/seed.txt"}) {
			return fmt.Errorf("un-acked collect 2 puts=%v deletes=%v", putPaths(r2.Delta), r2.Delta.Deletes)
		}

		// Modify between collect and ack; the ack must not swallow the newer write.
		if err := appendTo("new.txt", "n2"); err != nil {
			return err
		}
		if err := sess.AckDelta(r1.DeltaID); err != nil {
			return err
		}
		r3, err := sess.CollectDeltaChunk(CollectOptions{})
		if err != nil {
			return err
		}
		if !equalStrings(putPaths(r3.Delta), []string{"new.txt"}) || len(r3.Delta.Deletes) != 0 {
			return fmt.Errorf("collect 3 puts=%v deletes=%v, want [new.txt] []", putPaths(r3.Delta), r3.Delta.Deletes)
		}
		if string(r3.Delta.Puts[0].Data) != "n1n2" {
			return fmt.Errorf("new.txt = %q, want n1n2", r3.Delta.Puts[0].Data)
		}
		if err := sess.AckDelta(r3.DeltaID); err != nil {
			return err
		}
		r4, err := sess.CollectDeltaChunk(CollectOptions{})
		if err != nil {
			return err
		}
		if len(r4.Delta.Puts) != 0 || len(r4.Delta.Deletes) != 0 {
			return fmt.Errorf("baseline did not settle: puts=%v deletes=%v", putPaths(r4.Delta), r4.Delta.Deletes)
		}

		// Chunking over the FUSE dirty set.
		for i := 0; i < 5; i++ {
			if err := appendTo(fmt.Sprintf("c%d.txt", i), "c"); err != nil {
				return err
			}
		}
		var got []string
		after := ""
		for rounds := 0; ; rounds++ {
			if rounds > 10 {
				return fmt.Errorf("chunk loop did not terminate")
			}
			r, err := sess.CollectDeltaChunk(CollectOptions{AfterPath: after, MaxPuts: 2})
			if err != nil {
				return err
			}
			got = append(got, putPaths(r.Delta)...)
			if err := sess.AckDelta(r.DeltaID); err != nil {
				return err
			}
			if !r.HasMore {
				break
			}
			if r.NextAfterPath <= after {
				return fmt.Errorf("cursor did not advance: %q -> %q", after, r.NextAfterPath)
			}
			after = r.NextAfterPath
		}
		sort.Strings(got)
		if !equalStrings(got, []string{"c0.txt", "c1.txt", "c2.txt", "c3.txt", "c4.txt"}) {
			return fmt.Errorf("chunked cowfuse collect = %v", got)
		}

		// The one-shot form still consumes, for Workers without /ack_delta.
		if err := appendTo("legacy.txt", "l"); err != nil {
			return err
		}
		d, err := sess.CollectDelta()
		if err != nil {
			return err
		}
		if !equalStrings(putPaths(d), []string{"legacy.txt"}) {
			return fmt.Errorf("legacy collect = %v", putPaths(d))
		}
		d2, err := sess.CollectDelta()
		if err != nil {
			return err
		}
		if len(d2.Puts) != 0 {
			return fmt.Errorf("legacy collect did not consume: %v", putPaths(d2))
		}
		return nil
	})
}

func TestOverlayWhiteoutDirectoryAndOpaqueDirectoryDeletes(t *testing.T) {
	sess, dir := overlayDirSession(t)
	seedLower := func(rel, content string) {
		sess.ovLowerPaths[rel] = struct{}{}
		sess.ovBaseline[rel] = commitSig{hash: sha256.Sum256([]byte(content)), mode: S_IFREG | 0o644}
	}
	seedLower("keep.txt", "keep")
	seedLower("dead_dir/a.txt", "a")
	seedLower("dead_dir/nested/b.txt", "b")
	seedLower("replaced/gone.txt", "gone")
	seedLower("replaced/same.txt", "same")
	seedLower("replaced/changed.txt", "old")
	seedLower("replaced/sub/deep.txt", "deep")

	// Simulate whiteout on dead_dir (`rm -rf dead_dir`) and opaque dir on replaced (`rm -rf replaced && mkdir replaced`).
	if err := os.WriteFile(filepath.Join(dir, "dead_dir"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "replaced"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "replaced", "same.txt"), []byte("same"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "replaced", "changed.txt"), []byte("new"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "replaced", "fresh.txt"), []byte("fresh"), 0o644); err != nil {
		t.Fatal(err)
	}
	sess.ovInspect = &overlayInspect{
		isWhiteout: func(rel string, _ fs.FileInfo) bool { return rel == "dead_dir" },
		isOpaque:   func(rel string) bool { return rel == "replaced" },
	}

	// Collect in small chunks to verify pagination across whiteout-expanded + opaque-dir deletes and puts.
	var gotPuts, gotDeletes []string
	var ids []string
	after := ""
	for rounds := 0; ; rounds++ {
		if rounds > 15 {
			t.Fatal("chunk loop did not terminate")
		}
		r, err := sess.CollectDeltaChunk(CollectOptions{AfterPath: after, MaxPuts: 2})
		if err != nil {
			t.Fatalf("collect round %d: %v", rounds, err)
		}
		gotPuts = append(gotPuts, putPaths(r.Delta)...)
		gotDeletes = append(gotDeletes, r.Delta.Deletes...)
		ids = append(ids, r.DeltaID)
		if !r.HasMore {
			break
		}
		if r.NextAfterPath <= after {
			t.Fatalf("cursor did not advance: %q -> %q", after, r.NextAfterPath)
		}
		after = r.NextAfterPath
	}
	sort.Strings(gotPuts)
	sort.Strings(gotDeletes)

	wantPuts := []string{"replaced/changed.txt", "replaced/fresh.txt"}
	wantDeletes := []string{"dead_dir/a.txt", "dead_dir/nested/b.txt", "replaced/gone.txt", "replaced/sub/deep.txt"}
	if !equalStrings(gotPuts, wantPuts) {
		t.Fatalf("puts = %v, want %v", gotPuts, wantPuts)
	}
	if !equalStrings(gotDeletes, wantDeletes) {
		t.Fatalf("deletes = %v, want %v", gotDeletes, wantDeletes)
	}

	// Acking all chunks settles the baseline cleanly (keep.txt untouched).
	for _, id := range ids {
		if err := sess.AckDelta(id); err != nil {
			t.Fatal(err)
		}
	}
	if _, ok := sess.ovBaseline["keep.txt"]; !ok {
		t.Fatal("unrelated lower file keep.txt was dropped from baseline")
	}
	settled, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(settled.Delta.Puts) != 0 || len(settled.Delta.Deletes) != 0 {
		t.Fatalf("baseline did not settle: puts=%v deletes=%v", putPaths(settled.Delta), settled.Delta.Deletes)
	}
}

func TestOverlayUpperOnlyDeletionWithoutWhiteout(t *testing.T) {
	sess, dir := overlayDirSession(t)
	// Seed one lower file that must NOT be deleted when absent from upperDir.
	sess.ovLowerPaths["lower.txt"] = struct{}{}
	sess.ovBaseline["lower.txt"] = commitSig{hash: sha256.Sum256([]byte("lower")), mode: S_IFREG | 0o644}

	// Exec 1 creates upper-only files foo.txt and newdir/bar.txt, then commits/acks them.
	if err := os.WriteFile(filepath.Join(dir, "foo.txt"), []byte("foo"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "newdir"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "newdir", "bar.txt"), []byte("bar"), 0o644); err != nil {
		t.Fatal(err)
	}
	r1, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if !equalStrings(putPaths(r1.Delta), []string{"foo.txt", "newdir/bar.txt"}) || len(r1.Delta.Deletes) != 0 {
		t.Fatalf("exec 1 = puts=%v deletes=%v", putPaths(r1.Delta), r1.Delta.Deletes)
	}
	if err := sess.AckDelta(r1.DeltaID); err != nil {
		t.Fatal(err)
	}

	// Exec 2 unlinks foo.txt and removes newdir completely (no whiteout char device in overlayfs!).
	if err := os.Remove(filepath.Join(dir, "foo.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(dir, "newdir")); err != nil {
		t.Fatal(err)
	}
	r2, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r2.Delta.Puts) != 0 || !equalStrings(r2.Delta.Deletes, []string{"foo.txt", "newdir/bar.txt"}) {
		t.Fatalf("exec 2 = puts=%v deletes=%v, want deletes=[foo.txt newdir/bar.txt]", putPaths(r2.Delta), r2.Delta.Deletes)
	}
	if err := sess.AckDelta(r2.DeltaID); err != nil {
		t.Fatal(err)
	}
	r3, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r3.Delta.Puts) != 0 || len(r3.Delta.Deletes) != 0 {
		t.Fatalf("baseline did not settle: puts=%v deletes=%v", putPaths(r3.Delta), r3.Delta.Deletes)
	}
	if _, ok := sess.ovBaseline["lower.txt"]; !ok {
		t.Fatal("lower.txt must remain in baseline")
	}
}

func TestOverlayRejectsOversizedSparseFileAndDoesNotFollowSymlinkDirs(t *testing.T) {
	base := t.TempDir()
	outside := filepath.Join(base, "outside")
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}

	sess, dir := overlayDirSession(t)
	// Symlink to outside dir must be reported as a symlink put, never walked into.
	if err := os.Symlink(outside, filepath.Join(dir, "linkdir")); err != nil {
		t.Fatal(err)
	}
	r1, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r1.Delta.Puts) != 1 || r1.Delta.Puts[0].Path != "linkdir" || r1.Delta.Puts[0].LinkTarget != outside {
		t.Fatalf("unexpected puts for symlink dir: %+v", r1.Delta.Puts)
	}

	// A 50 GiB sparse file is reported as skipped (never read, so no OOM), and the rest of the delta still collects.
	f, err := os.Create(filepath.Join(dir, "sparse.bin"))
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(50 * 1024 * 1024 * 1024); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "normal.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	r2, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatalf("a file over the limit must not fail the collect: %v", err)
	}
	assertSkippedOnly(t, r2.Delta, "sparse.bin", 50*1024*1024*1024, "normal.txt")
}

// assertSkippedOnly: big is reported in Skipped with its size and is not among the puts, and ok is.
func assertSkippedOnly(t *testing.T, d *WorkspaceDelta, big string, size int64, ok string) {
	t.Helper()
	if len(d.Skipped) != 1 || d.Skipped[0].Path != big || d.Skipped[0].Size != size {
		t.Fatalf("skipped = %+v, want only %s (%d bytes)", d.Skipped, big, size)
	}
	sawOK := false
	for _, p := range d.Puts {
		if p.Path == big {
			t.Fatalf("%s is over the limit and must not be a put", big)
		}
		if p.Path == ok {
			sawOK = true
		}
	}
	if !sawOK {
		t.Fatalf("%s must still be collected next to a skipped file: %+v", ok, d.Puts)
	}
}

func TestOverlayRedirectDirPreservesRenamedLowerContents(t *testing.T) {
	sess, upperDir := overlayDirSession(t)
	lowerDir := t.TempDir()
	sess.lowerDir = lowerDir

	seedLowerFile := func(rel, content string) {
		full := filepath.Join(lowerDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		sess.ovLowerPaths[rel] = struct{}{}
		sess.ovBaseline[rel] = commitSig{hash: sha256.Sum256([]byte(content)), mode: S_IFREG | 0o644}
	}
	seedLowerFile("keep.txt", "keep")
	seedLowerFile("old/a.txt", "from-old-a")
	seedLowerFile("old/edited.txt", "orig-edited")
	seedLowerFile("old/deleted.txt", "to-delete")
	seedLowerFile("old/sub/deep.txt", "deep-val")
	seedLowerFile("nested/src/x.txt", "cross-dir")
	seedLowerFile("target/old_target.txt", "old-target")
	seedLowerFile("target/a.txt", "target-a")

	// Symlink in lower under old/ must also be preserved as a symlink put.
	if err := os.Symlink("a.txt", filepath.Join(lowerDir, "old", "link")); err != nil {
		t.Fatal(err)
	}
	sess.ovLowerPaths["old/link"] = struct{}{}
	sess.ovBaseline["old/link"] = commitSig{mode: S_IFLNK | 0o777, linkTarget: "a.txt", isSymlink: true}

	// Simulate:
	// 1. `mv old new` (relative redirect "old"), editing new/edited.txt and deleting new/deleted.txt
	// 2. `mv nested/src moved/dst` (absolute redirect "/nested/src")
	// 3. `rm -rf target && mv old target` (opaque + absolute redirect "/old" on target, while old is whited out)
	if err := os.WriteFile(filepath.Join(upperDir, "old"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(upperDir, "new"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(upperDir, "new", "edited.txt"), []byte("upper-edited"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(upperDir, "new", "deleted.txt"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(upperDir, "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(upperDir, "nested", "src"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(upperDir, "moved", "dst"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(upperDir, "target"), 0o755); err != nil {
		t.Fatal(err)
	}

	sess.ovInspect = &overlayInspect{
		isWhiteout: func(rel string, _ fs.FileInfo) bool {
			return rel == "old" || rel == "new/deleted.txt" || rel == "nested/src"
		},
		isOpaque: func(rel string) bool {
			return rel == "target"
		},
		redirectDir: func(rel string) (string, bool) {
			switch rel {
			case "new":
				return "old", true
			case "moved/dst":
				return "/nested/src", true
			case "target":
				return "/old", true
			default:
				return "", false
			}
		},
	}

	// Collect in chunks to verify pagination, puts, deletes, and contents.
	gotPuts := make(map[string]DeltaPut)
	var gotDeletes []string
	var ids []string
	after := ""
	for rounds := 0; ; rounds++ {
		if rounds > 30 {
			t.Fatal("chunk loop did not terminate")
		}
		r, err := sess.CollectDeltaChunk(CollectOptions{AfterPath: after, MaxPuts: 3})
		if err != nil {
			t.Fatalf("collect round %d: %v", rounds, err)
		}
		for _, p := range r.Delta.Puts {
			gotPuts[p.Path] = p
		}
		gotDeletes = append(gotDeletes, r.Delta.Deletes...)
		ids = append(ids, r.DeltaID)
		if !r.HasMore {
			break
		}
		if r.NextAfterPath <= after {
			t.Fatalf("cursor did not advance: %q -> %q", after, r.NextAfterPath)
		}
		after = r.NextAfterPath
	}

	sort.Strings(gotDeletes)
	wantDeletes := []string{
		"nested/src/x.txt",
		"old/a.txt",
		"old/deleted.txt",
		"old/edited.txt",
		"old/link",
		"old/sub/deep.txt",
		"target/old_target.txt",
	}
	if !equalStrings(gotDeletes, wantDeletes) {
		t.Fatalf("deletes = %v, want %v", gotDeletes, wantDeletes)
	}

	wantPutContents := map[string]string{
		"moved/dst/x.txt":     "cross-dir",
		"new/a.txt":           "from-old-a",
		"new/edited.txt":      "upper-edited",
		"new/sub/deep.txt":    "deep-val",
		"target/a.txt":        "from-old-a",
		"target/deleted.txt":  "to-delete",
		"target/edited.txt":   "orig-edited",
		"target/sub/deep.txt": "deep-val",
	}
	if len(gotPuts) != len(wantPutContents)+2 { // + new/link and target/link
		t.Fatalf("got %d puts (%v), want %d", len(gotPuts), gotPuts, len(wantPutContents)+2)
	}
	for p, want := range wantPutContents {
		got, ok := gotPuts[p]
		if !ok {
			t.Fatalf("missing put %q", p)
		}
		if string(got.Data) != want {
			t.Fatalf("put %q = %q, want %q", p, string(got.Data), want)
		}
	}
	for _, lp := range []string{"new/link", "target/link"} {
		got, ok := gotPuts[lp]
		if !ok || got.LinkTarget != "a.txt" {
			t.Fatalf("symlink put %q = %+v, want link to a.txt", lp, got)
		}
	}

	// Acking all chunks settles baseline cleanly (no spurious deletes or re-emitted puts).
	for _, id := range ids {
		if err := sess.AckDelta(id); err != nil {
			t.Fatal(err)
		}
	}
	settled, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(settled.Delta.Puts) != 0 || len(settled.Delta.Deletes) != 0 {
		t.Fatalf("baseline did not settle after redirect ack: puts=%v deletes=%v", putPaths(settled.Delta), settled.Delta.Deletes)
	}

	// Subsequent `rm -rf new` must emit deletes for all previously redirected files under new/.
	if err := os.RemoveAll(filepath.Join(upperDir, "new")); err != nil {
		t.Fatal(err)
	}
	rDel, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(rDel.Delta.Deletes)
	wantNewDels := []string{"new/a.txt", "new/edited.txt", "new/link", "new/sub/deep.txt"}
	if len(rDel.Delta.Puts) != 0 || !equalStrings(rDel.Delta.Deletes, wantNewDels) {
		t.Fatalf("after rm -rf new: puts=%v deletes=%v, want deletes=%v", putPaths(rDel.Delta), rDel.Delta.Deletes, wantNewDels)
	}
}

func TestCowFuseRejectsOversizedTruncateWriteAndDelta(t *testing.T) {
	store := newFakeBlobStore()
	seed := []byte("hello")
	manifest := []TreeEntry{
		{Path: "f.txt", Type: "file", Mode: 0o644, Size: uint64(len(seed)), BlobHash: store.put(seed)},
		{Path: "ok.txt", Type: "file", Mode: 0o644, Size: uint64(len(seed)), BlobHash: store.put(seed)},
	}
	srv, err := NewCowFuseServer(manifest, store, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if MaxCowFuseFileSize != uint64(MaxDeltaFileBytes) {
		t.Fatalf("MaxCowFuseFileSize = %d, want MaxDeltaFileBytes (%d)", MaxCowFuseFileSize, MaxDeltaFileBytes)
	}
	n := srv.lookupPathLocked("f.txt")
	if n == nil {
		t.Fatal("f.txt node missing")
	}
	okNode := srv.lookupPathLocked("ok.txt")
	if okNode == nil {
		t.Fatal("ok.txt node missing")
	}

	// Setattr truncate above MaxCowFuseFileSize (+1) must return -EFBIG without touching disk.
	body := make([]byte, 88)
	binary.LittleEndian.PutUint32(body[0:4], fattrSize)
	binary.LittleEndian.PutUint64(body[16:24], MaxCowFuseFileSize+1)
	rep := srv.handleSetattr(context.Background(), 1, n.ino, body)
	if gotErr := int32(binary.LittleEndian.Uint32(rep[4:8])); gotErr != -int32(syscall.EFBIG) {
		t.Fatalf("setattr over the limit errno = %d, want %d (-EFBIG)", gotErr, -int32(syscall.EFBIG))
	}

	// Write above MaxCowFuseFileSize must also return -EFBIG.
	wBody := make([]byte, 44)
	binary.LittleEndian.PutUint64(wBody[8:16], MaxCowFuseFileSize)
	binary.LittleEndian.PutUint32(wBody[16:20], 4)
	copy(wBody[40:], "boom")
	wRep := srv.handleWrite(context.Background(), 2, n.ino, wBody)
	if gotErr := int32(binary.LittleEndian.Uint32(wRep[4:8])); gotErr != -int32(syscall.EFBIG) {
		t.Fatalf("write over the limit errno = %d, want %d (-EFBIG)", gotErr, -int32(syscall.EFBIG))
	}

	// An upper file over MaxDeltaFileBytes is reported in Skipped (the Worker tells the agent and logs it), and the
	// rest of the delta collects: one file never fails a checkpoint, which used to drop every change on a stop.
	up := filepath.Join(srv.upperDir, "oversized.blob")
	f, err := os.Create(up)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(MaxDeltaFileBytes + 4096); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()
	okUp := filepath.Join(srv.upperDir, "ok.blob")
	if err := os.WriteFile(okUp, []byte("updated-ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	srv.mu.Lock()
	n.upperPath = up
	n.dirty = true
	srv.dirtyPaths["f.txt"] = struct{}{}
	okNode.upperPath = okUp
	okNode.dirty = true
	srv.dirtyPaths["ok.txt"] = struct{}{}
	srv.mu.Unlock()
	cr, err := srv.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatalf("cowfuse: a file over the limit must not fail the collect: %v", err)
	}
	assertSkippedOnly(t, cr.Delta, "f.txt", MaxDeltaFileBytes+4096, "ok.txt")

	// Overlay mode reports it the same way.
	ovSess, ovDir := overlayDirSession(t)
	ovBig, err := os.Create(filepath.Join(ovDir, "big.bin"))
	if err != nil {
		t.Fatal(err)
	}
	if err := ovBig.Truncate(MaxDeltaFileBytes + 4096); err != nil {
		_ = ovBig.Close()
		t.Fatal(err)
	}
	_ = ovBig.Close()
	if err := os.WriteFile(filepath.Join(ovDir, "ok.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	or, err := ovSess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatalf("overlay: a file over the limit must not fail the collect: %v", err)
	}
	assertSkippedOnly(t, or.Delta, "big.bin", MaxDeltaFileBytes+4096, "ok.txt")
}
