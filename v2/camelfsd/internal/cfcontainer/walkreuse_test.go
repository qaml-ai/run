package cfcontainer

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func writeN(t *testing.T, dir string, n int) {
	t.Helper()
	for i := 0; i < n; i++ {
		if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("f%03d.txt", i)), []byte(fmt.Sprintf("v%d", i)), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// collectAll runs one chunked collect to its end and returns its chunks.
func collectAll(t *testing.T, sess *MountSession, maxPuts int) []*CollectResult {
	t.Helper()
	var out []*CollectResult
	after := ""
	for i := 0; i < 100; i++ {
		r, err := sess.CollectDeltaChunk(CollectOptions{AfterPath: after, MaxPuts: maxPuts})
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, r)
		if !r.HasMore {
			return out
		}
		after = r.NextAfterPath
	}
	t.Fatal("collect did not end")
	return nil
}

func TestOverlayCollectWalksOncePerCollect(t *testing.T) {
	sess, dir := overlayDirSession(t)
	writeN(t, dir, 10)
	chunks := collectAll(t, sess, 3)
	if len(chunks) != 4 {
		t.Fatalf("chunks = %d, want 4", len(chunks))
	}
	if sess.ovWalkReuses != 3 {
		t.Fatalf("walk reuses = %d, want 3 (one walk for the whole collect)", sess.ovWalkReuses)
	}
	var got []string
	for _, c := range chunks {
		got = append(got, putPaths(c.Delta)...)
	}
	if len(got) != 10 {
		t.Fatalf("puts = %v", got)
	}
	if sess.ovWalkCache != nil {
		t.Fatal("the last chunk kept its walk")
	}
}

func TestOverlayKeptWalkIsDroppedWhenTheBaselineMoves(t *testing.T) {
	sess, dir := overlayDirSession(t)
	writeN(t, dir, 6)
	r1, err := sess.CollectDeltaChunk(CollectOptions{MaxPuts: 2})
	if err != nil {
		t.Fatal(err)
	}
	// A file-tool write between two chunks: the next chunk walks again (and sees the new file).
	if err := sess.ApplyOps([]LiveOp{{Kind: "put", Path: "zz-tool.txt", Mode: 0o644, Data: []byte("tool")}}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "zz-bash.txt"), []byte("bash"), 0o644); err != nil {
		t.Fatal(err)
	}
	r2, err := sess.CollectDeltaChunk(CollectOptions{AfterPath: r1.NextAfterPath, MaxPuts: 100})
	if err != nil {
		t.Fatal(err)
	}
	if sess.ovWalkReuses != 0 {
		t.Fatal("a walk was reused across ApplyOps")
	}
	if !equalStrings(putPaths(r2.Delta), []string{"f002.txt", "f003.txt", "f004.txt", "f005.txt", "zz-bash.txt"}) {
		t.Fatalf("after ApplyOps = %v", putPaths(r2.Delta))
	}

	// An ack between two chunks: walks again too.
	r3, err := sess.CollectDeltaChunk(CollectOptions{MaxPuts: 2})
	if err != nil {
		t.Fatal(err)
	}
	if err := sess.AckDelta(r1.DeltaID); err != nil {
		t.Fatal(err)
	}
	if _, err := sess.CollectDeltaChunk(CollectOptions{AfterPath: r3.NextAfterPath, MaxPuts: 2}); err != nil {
		t.Fatal(err)
	}
	if sess.ovWalkReuses != 0 {
		t.Fatal("a walk was reused across an ack")
	}
}

func TestOverlayKeptWalkOnlyServesTheChunkThatContinuesIt(t *testing.T) {
	sess, dir := overlayDirSession(t)
	writeN(t, dir, 6)
	r1, err := sess.CollectDeltaChunk(CollectOptions{MaxPuts: 2})
	if err != nil {
		t.Fatal(err)
	}
	// Another cursor (another collect, or a retry from the start): walk again.
	if _, err := sess.CollectDeltaChunk(CollectOptions{AfterPath: "f000.txt", MaxPuts: 2}); err != nil {
		t.Fatal(err)
	}
	if sess.ovWalkReuses != 0 {
		t.Fatal("reused a walk for a cursor it did not end at")
	}
	// Too old: walk again.
	r2, err := sess.CollectDeltaChunk(CollectOptions{MaxPuts: 2})
	if err != nil {
		t.Fatal(err)
	}
	later := time.Now().Add(ovWalkMaxAge + time.Second)
	sess.ovNow = func() time.Time { return later }
	if _, err := sess.CollectDeltaChunk(CollectOptions{AfterPath: r2.NextAfterPath, MaxPuts: 2}); err != nil {
		t.Fatal(err)
	}
	if sess.ovWalkReuses != 0 {
		t.Fatal("reused a walk past its age")
	}
	_ = r1
}

// Files are read when their chunk is built: one changed since the walk comes with its current bytes, one removed
// since is left out (the next collect reports the delete).
func TestOverlayKeptWalkReadsCurrentBytes(t *testing.T) {
	sess, dir := overlayDirSession(t)
	writeN(t, dir, 4)
	r1, err := sess.CollectDeltaChunk(CollectOptions{MaxPuts: 2})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "f002.txt"), []byte("changed"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, "f003.txt")); err != nil {
		t.Fatal(err)
	}
	r2, err := sess.CollectDeltaChunk(CollectOptions{AfterPath: r1.NextAfterPath, MaxPuts: 2})
	if err != nil {
		t.Fatal(err)
	}
	if sess.ovWalkReuses != 1 {
		t.Fatalf("reuses = %d", sess.ovWalkReuses)
	}
	if len(r2.Delta.Puts) != 1 || r2.Delta.Puts[0].Path != "f002.txt" || string(r2.Delta.Puts[0].Data) != "changed" {
		t.Fatalf("chunk 2 = %+v", r2.Delta.Puts)
	}
}
