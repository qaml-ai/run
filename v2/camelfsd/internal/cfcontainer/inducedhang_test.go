package cfcontainer

// TEMPORARY (remove before merge): induces a FUSE request the server never answers, to show on CI
// that the hang now fails fast with a diagnosis instead of eating the v2-build job.

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func mountWithStuckFetch(t *testing.T) *MountSession {
	t.Helper()
	requireFuse(t)
	stuck := BlobFetcherFunc(func(context.Context, string) ([]byte, error) {
		select {} // never answers, ignores cancellation: the FUSE_READ is never replied to
	})
	manifest := []TreeEntry{{Path: "stuck.txt", Type: "file", Mode: 0o644, Size: 5, BlobHash: "deadbeef"}}
	base := t.TempDir()
	sess, err := Mount(context.Background(), manifest, stuck, filepath.Join(base, "state"), filepath.Join(base, "ws"))
	if err != nil {
		t.Fatal(err)
	}
	return sess
}

// With guardFuse: fails after fuseTestDeadline with goroutine stacks, and the read returns.
func TestInducedHangGuarded(t *testing.T) {
	sess := mountWithStuckFetch(t)
	defer func() { _ = sess.Close() }()
	guardFuse(t, sess)
	start := time.Now()
	_, err := os.ReadFile(filepath.Join(sess.MountDir, "stuck.txt"))
	t.Fatalf("read of a never-answered FUSE file returned after %s: %v", time.Since(start).Round(time.Second), err)
}

// Without a guard: the read blocks in the kernel; go test's -timeout panics but the binary cannot
// exit; scripts/go-test-ci.sh must end it.
func TestInducedHangUnguarded(t *testing.T) {
	sess := mountWithStuckFetch(t)
	defer func() { _ = sess.Close() }()
	_, err := os.ReadFile(filepath.Join(sess.MountDir, "stuck.txt"))
	t.Fatalf("unguarded read returned: %v", err)
}
