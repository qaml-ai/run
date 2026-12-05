package cfcontainer

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// settledClock makes every file written so far older than the racy window, as a later command's scan sees it.
func settledClock(sess *MountSession) {
	sess.ovNow = func() time.Time { return time.Now().Add(time.Hour) }
}

func collectAck(t *testing.T, sess *MountSession) *CollectResult {
	t.Helper()
	r, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatalf("collect: %v", err)
	}
	if err := sess.AckDelta(r.DeltaID); err != nil {
		t.Fatalf("ack: %v", err)
	}
	return r
}

func collectPuts(t *testing.T, sess *MountSession) []string {
	t.Helper()
	r, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatalf("collect: %v", err)
	}
	return putPaths(r.Delta)
}

// poisonBaseline changes the baseline hash of rel behind the cache's back: a collect that reads the file reports it,
// a collect that trusts the cached stat does not. It tells "read" from "skipped" without hooks in the read path.
func poisonBaseline(sess *MountSession, rel string) {
	sig := sess.ovBaseline[rel]
	sig.hash = sha256.Sum256([]byte("not the file's bytes"))
	sess.ovBaseline[rel] = sig
}

func TestOverlayStatCacheSkipsUnchangedFilesAfterAck(t *testing.T) {
	sess, dir := overlayDirSession(t)
	settledClock(sess)
	for i := 0; i < 50; i++ {
		if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("f%02d.txt", i)), []byte(fmt.Sprintf("v%d", i)), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	r := collectAck(t, sess)
	if len(r.Delta.Puts) != 50 {
		t.Fatalf("first collect puts = %d, want 50", len(r.Delta.Puts))
	}
	if len(sess.ovStat) != 50 {
		t.Fatalf("acked puts cached %d stats, want 50", len(sess.ovStat))
	}
	poisonBaseline(sess, "f07.txt")
	if got := collectPuts(t, sess); len(got) != 0 {
		t.Fatalf("unchanged files were read again: %v", got)
	}
}

func TestOverlayStatCacheIsNotKeptWithoutAck(t *testing.T) {
	sess, dir := overlayDirSession(t)
	settledClock(sess)
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("A"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := collectPuts(t, sess); !equalStrings(got, []string{"a.txt"}) {
		t.Fatalf("collect 1 = %v", got)
	}
	if len(sess.ovStat) != 0 {
		t.Fatalf("an un-acked put was cached: %v", sess.ovStat)
	}
	// The commit failed (no ack): the file must come back.
	if got := collectPuts(t, sess); !equalStrings(got, []string{"a.txt"}) {
		t.Fatalf("collect 2 = %v, want [a.txt]", got)
	}
}

func TestOverlayStatCacheSeesChangesOfSameSize(t *testing.T) {
	sess, dir := overlayDirSession(t)
	settledClock(sess)
	p := filepath.Join(dir, "same.txt")
	if err := os.WriteFile(p, []byte("AAAA"), 0o644); err != nil {
		t.Fatal(err)
	}
	old := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	if err := os.Chtimes(p, old, old); err != nil {
		t.Fatal(err)
	}
	collectAck(t, sess)
	if _, ok := sess.ovStat["same.txt"]; !ok {
		t.Fatal("stat not cached")
	}
	// Same size; the mtime differs even where the file system's clock is too coarse to tell the writes apart.
	if err := os.WriteFile(p, []byte("BBBB"), 0o644); err != nil {
		t.Fatal(err)
	}
	newer := old.Add(time.Second)
	if err := os.Chtimes(p, newer, newer); err != nil {
		t.Fatal(err)
	}
	r, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Delta.Puts) != 1 || string(r.Delta.Puts[0].Data) != "BBBB" {
		t.Fatalf("same-size change missed: %+v", r.Delta.Puts)
	}

	// A chmod alone moves the mode (and ctime): reported too.
	if err := sess.AckDelta(r.DeltaID); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, 0o755); err != nil {
		t.Fatal(err)
	}
	r, err = sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Delta.Puts) != 1 || r.Delta.Puts[0].Mode != S_IFREG|0o755 {
		t.Fatalf("chmod missed: %+v", r.Delta.Puts)
	}
}

// A file written within the racy window of the scan is never cached: it could change again within the same
// timestamp tick and keep its stat. The next scan, once the file is old enough, hashes it and caches it then.
func TestOverlayStatCacheRacyFilesAreHashedAgain(t *testing.T) {
	sess, dir := overlayDirSession(t)
	if err := os.WriteFile(filepath.Join(dir, "racy.txt"), []byte("R1"), 0o644); err != nil {
		t.Fatal(err)
	}
	collectAck(t, sess) // real clock: the file was written just now
	if _, ok := sess.ovStat["racy.txt"]; ok {
		t.Fatal("a file written within the racy window was cached")
	}
	poisonBaseline(sess, "racy.txt")
	if got := collectPuts(t, sess); !equalStrings(got, []string{"racy.txt"}) {
		t.Fatalf("racy file was not hashed again: %v", got)
	}

	// Later: the file is settled. A collect that hashes it and finds the committed bytes caches its stat at once,
	// without a commit (there is nothing to commit), and the next collect skips it.
	sess2, dir2 := overlayDirSession(t)
	if err := os.WriteFile(filepath.Join(dir2, "late.txt"), []byte("L"), 0o644); err != nil {
		t.Fatal(err)
	}
	collectAck(t, sess2)
	if _, ok := sess2.ovStat["late.txt"]; ok {
		t.Fatal("cached while racy")
	}
	settledClock(sess2)
	r, err := sess2.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Delta.Puts) != 0 {
		t.Fatalf("unchanged file reported: %v", putPaths(r.Delta))
	}
	if _, ok := sess2.ovStat["late.txt"]; !ok {
		t.Fatal("settled file matching the baseline was not cached")
	}
	poisonBaseline(sess2, "late.txt")
	if got := collectPuts(t, sess2); len(got) != 0 {
		t.Fatalf("cached file was read again: %v", got)
	}
}

func TestOverlayStatCacheClearedByApplyOpsAndDeletes(t *testing.T) {
	sess, dir := overlayDirSession(t)
	settledClock(sess)
	for _, n := range []string{"keep.txt", "tool.txt", "gone.txt", "from.txt"} {
		if err := os.WriteFile(filepath.Join(dir, n), []byte(n), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	collectAck(t, sess)
	if len(sess.ovStat) != 4 {
		t.Fatalf("cached %d, want 4", len(sess.ovStat))
	}
	if err := sess.ApplyOps([]LiveOp{
		{Kind: "put", Path: "tool.txt", Mode: 0o644, Data: []byte("from a file tool")},
		{Kind: "move", From: "from.txt", Path: "to.txt"},
	}); err != nil {
		t.Fatal(err)
	}
	for _, n := range []string{"tool.txt", "from.txt", "to.txt"} {
		if _, ok := sess.ovStat[n]; ok {
			t.Fatalf("ApplyOps left a cached stat for %s", n)
		}
	}
	if err := os.Remove(filepath.Join(dir, "gone.txt")); err != nil {
		t.Fatal(err)
	}
	r := collectAck(t, sess)
	if !equalStrings(r.Delta.Deletes, []string{"gone.txt"}) {
		t.Fatalf("deletes = %v", r.Delta.Deletes)
	}
	if _, ok := sess.ovStat["gone.txt"]; ok {
		t.Fatal("acked delete left a cached stat")
	}
	// Recreating the deleted file with the same bytes is a put: the committed tree no longer has it.
	if err := os.WriteFile(filepath.Join(dir, "gone.txt"), []byte("gone.txt"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := collectPuts(t, sess); !equalStrings(got, []string{"gone.txt"}) {
		t.Fatalf("recreated file = %v", got)
	}
	if _, ok := sess.ovStat["keep.txt"]; !ok {
		t.Fatal("an untouched file lost its cached stat")
	}
}

// A file replaced by another inode (an editor's write-and-rename, pip replacing a file) is read again even when its
// size and times match the cached ones.
func TestOverlayStatCacheSeesReplacedInode(t *testing.T) {
	sess, dir := overlayDirSession(t)
	settledClock(sess)
	p := filepath.Join(dir, "r.txt")
	if err := os.WriteFile(p, []byte("one"), 0o644); err != nil {
		t.Fatal(err)
	}
	collectAck(t, sess)
	cached := sess.ovStat["r.txt"]
	tmp := filepath.Join(dir, "r.tmp")
	if err := os.WriteFile(tmp, []byte("two"), 0o644); err != nil {
		t.Fatal(err)
	}
	mt := time.Unix(0, cached.mtimeNs)
	if err := os.Chtimes(tmp, mt, mt); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, p); err != nil {
		t.Fatal(err)
	}
	r, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Delta.Puts) != 1 || string(r.Delta.Puts[0].Data) != "two" {
		t.Fatalf("replaced file missed: %+v", r.Delta.Puts)
	}
}
