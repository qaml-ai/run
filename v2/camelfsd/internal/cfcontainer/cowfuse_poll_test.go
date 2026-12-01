package cfcontainer

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// The first os.OpenFile of a regular file on a fresh mount makes the Go runtime call
// epoll_ctl(EPOLL_CTL_ADD), which sends FUSE_POLL to this same process without leaving its P; a
// GC stop-the-world in that window used to freeze the whole binary (see pollHackName). Without
// disableKernelPoll this froze within a few dozen mounts on a 6.12 kernel; it cannot fail
// cleanly, only hang, so CI's scripts/go-test-ci.sh is its net.
func TestCowFuseInProcessOpenSurvivesStopTheWorld(t *testing.T) {
	requireFuse(t)
	store := newFakeBlobStore()
	seed := []byte("seed\n")
	manifest := []TreeEntry{{Path: "seed.txt", Type: "file", Mode: 0o644, Size: uint64(len(seed)), BlobHash: store.put(seed)}}
	stop := make(chan struct{})
	defer close(stop)
	for g := 0; g < 2; g++ {
		go func() {
			for {
				select {
				case <-stop:
					return
				default:
					runtime.GC()
				}
			}
		}()
	}
	for i := 0; i < 100; i++ {
		base := t.TempDir()
		sess, err := Mount(context.Background(), manifest, store, filepath.Join(base, "state"), filepath.Join(base, "ws"))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := os.ReadFile(filepath.Join(sess.MountDir, "seed.txt")); err != nil {
			t.Fatal(err)
		}
		if err := sess.Close(); err != nil {
			t.Fatal(err)
		}
	}
}
