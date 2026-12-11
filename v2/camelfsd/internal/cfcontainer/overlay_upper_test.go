package cfcontainer

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"golang.org/x/sys/unix"
)

func TestUpperDiskUsable(t *testing.T) {
	const gib = 1 << 30
	for _, c := range []struct {
		name  string
		fs    int64
		avail uint64
		want  bool
	}{
		{"ext4", unix.EXT4_SUPER_MAGIC, 10 * gib, true},
		{"xfs", unix.XFS_SUPER_MAGIC, 10 * gib, true},
		{"btrfs", unix.BTRFS_SUPER_MAGIC, 10 * gib, true},
		{"ext4 nearly full", unix.EXT4_SUPER_MAGIC, gib - 1, false},
		// After the 576 MiB checkpoint reserve less would be left than the 512 MiB tmpfs holds.
		{"ext4 under 1.5 GiB", unix.EXT4_SUPER_MAGIC, 1536<<20 - 1, false},
		{"ext4 at 1.5 GiB", unix.EXT4_SUPER_MAGIC, 1536 << 20, true},
		{"tmpfs", unix.TMPFS_MAGIC, 10 * gib, false},
		{"overlayfs", unix.OVERLAYFS_SUPER_MAGIC, 10 * gib, false},
		{"fuse", unix.FUSE_SUPER_MAGIC, 10 * gib, false},
		{"9p (virtiofs-style share)", unix.V9FS_MAGIC, 10 * gib, false},
	} {
		if got, why := upperDiskUsable(c.fs, c.avail); got != c.want || (!got && why == "") {
			t.Errorf("%s: upperDiskUsable = %v (%q), want %v", c.name, got, why, c.want)
		}
	}
}

func mountOverlayAt(t *testing.T, base string, diskUpper bool) *MountSession {
	t.Helper()
	store := newFakeBlobStore()
	sess, err := MountBestOwnedWith(context.Background(), refManifest(store), store, filepath.Join(base, "state"), filepath.Join(base, "ws"), FileOwner{UID: 1000, GID: 1000}, MountOptions{DiskUpper: diskUpper})
	if err != nil {
		t.Fatal(err)
	}
	if !sess.overlayMode {
		_ = sess.Close()
		t.Skipf("kernel overlay unavailable here (mode %s)", sess.ModeName())
	}
	t.Cleanup(func() { _ = sess.Close() })
	return sess
}

func requireDiskTempDir(t *testing.T) string {
	t.Helper()
	base := t.TempDir()
	if ok, why := upperOnDisk(base); !ok {
		t.Skipf("temp dir cannot hold the upper layer: %s", why)
	}
	return base
}

// The writable layer is on disk: past the 512 MiB the tmpfs held, a write succeeds, and a checkpoint reports the
// file over MaxDeltaFileBytes as skipped and commits the rest.
func TestOverlayUpperOnDiskHoldsLargeFiles(t *testing.T) {
	requireOverlayRoot(t)
	sess := mountOverlayAt(t, requireDiskTempDir(t), true)
	if got := sess.ModeName(); got != "rofuse_kernel_overlay_disk" || !sess.UpperOnDisk() {
		t.Fatalf("mode = %s, want rofuse_kernel_overlay_disk", got)
	}
	f, err := os.Create(filepath.Join(sess.MountDir, "big.db"))
	if err != nil {
		t.Fatal(err)
	}
	block := bytes.Repeat([]byte{0xab}, 1<<20)
	for i := 0; i < 600; i++ {
		if _, err := f.Write(block); err != nil {
			t.Fatalf("write MiB %d: %v", i, err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sess.MountDir, "small.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	r, err := sess.CollectDeltaChunk(CollectOptions{BlobMinBytes: 1 << 20, MaxBlobBytes: 64 << 20})
	if err != nil {
		t.Fatal(err)
	}
	if !equalStrings(putPaths(r.Delta), []string{"small.txt"}) {
		t.Fatalf("puts = %v, want [small.txt]", putPaths(r.Delta))
	}
	if len(r.Delta.Skipped) != 1 || r.Delta.Skipped[0].Path != "big.db" || r.Delta.Skipped[0].Size != 600<<20 {
		t.Fatalf("skipped = %+v, want big.db (600 MiB)", r.Delta.Skipped)
	}
}

// Nothing empties a disk upper between mounts: a new mount starts with an empty layer whatever the last one left.
func TestOverlayUpperOnDiskStartsEmpty(t *testing.T) {
	requireOverlayRoot(t)
	base := requireDiskTempDir(t)
	stale := filepath.Join(base, "state", "ovstate", "upper")
	if err := os.MkdirAll(stale, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stale, "leftover.txt"), []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	sess := mountOverlayAt(t, base, true)
	if _, err := os.Stat(filepath.Join(sess.MountDir, "leftover.txt")); !os.IsNotExist(err) {
		t.Fatalf("leftover.txt from an earlier upper is visible: %v", err)
	}
	r, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Delta.Puts) != 0 || len(r.Delta.Deletes) != 0 {
		t.Fatalf("fresh mount has a delta: puts=%v deletes=%v", putPaths(r.Delta), r.Delta.Deletes)
	}
	var st unix.Stat_t
	if err := unix.Stat(sess.UpperDir, &st); err != nil || st.Uid != 1000 || st.Gid != 1000 {
		t.Fatalf("upper owner = %d:%d (%v), want 1000:1000", st.Uid, st.Gid, err)
	}
}

// Without room on disk the writable layer is the 512 MiB tmpfs, as before, and Close unmounts it.
func TestOverlayUpperFallsBackToTmpfs(t *testing.T) {
	requireOverlayRoot(t)
	prev := upperDiskMinFreeBytes
	upperDiskMinFreeBytes = ^uint64(0)
	t.Cleanup(func() { upperDiskMinFreeBytes = prev })
	base := t.TempDir()
	sess := mountOverlayAt(t, base, true)
	if got := sess.ModeName(); got != "rofuse_kernel_overlay_tmpfs" {
		t.Fatalf("mode = %s, want rofuse_kernel_overlay_tmpfs", got)
	}
	var st unix.Statfs_t
	if err := unix.Statfs(sess.UpperDir, &st); err != nil || st.Type != unix.TMPFS_MAGIC {
		t.Fatalf("upper fs = 0x%x (%v), want tmpfs", st.Type, err)
	}
	if err := os.WriteFile(filepath.Join(sess.MountDir, "x.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := sess.Close(); err != nil {
		t.Fatal(err)
	}
	if left := mountsUnder(t, base); len(left) != 0 {
		t.Fatalf("mounts left after Close: %v", left)
	}
}

// Without DiskUpper (a daemon shared by several VMs) the writable layer stays a per-VM tmpfs, even on a disk that could
// hold it: one VM must not fill the disk of the others.
func TestOverlayUpperOnTmpfsWithoutDiskUpper(t *testing.T) {
	requireOverlayRoot(t)
	sess := mountOverlayAt(t, requireDiskTempDir(t), false)
	if got := sess.ModeName(); got != "rofuse_kernel_overlay_tmpfs" || sess.UpperOnDisk() {
		t.Fatalf("mode = %s, want rofuse_kernel_overlay_tmpfs", got)
	}
}

// Close frees a disk layer's room: the upper and work directories go with the mount.
func TestOverlayDiskUpperRemovedOnClose(t *testing.T) {
	requireOverlayRoot(t)
	sess := mountOverlayAt(t, requireDiskTempDir(t), true)
	if err := os.WriteFile(filepath.Join(sess.MountDir, "x.bin"), make([]byte, 1<<20), 0o644); err != nil {
		t.Fatal(err)
	}
	upper := sess.UpperDir
	if err := sess.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(upper); !os.IsNotExist(err) {
		t.Fatalf("upper after Close: %v", err)
	}
}

func BenchmarkOvScanLockedSparse(b *testing.B) {
	upper := filepath.Join(b.TempDir(), "upper")
	if err := os.MkdirAll(filepath.Join(upper, "a/b"), 0o755); err != nil {
		b.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(upper, "a/b/edited.py"), []byte("new"), 0o644); err != nil {
		b.Fatal(err)
	}
	base := make(map[string]commitSig, 5000)
	lower := make(map[string]struct{}, 5000)
	for i := range 5000 {
		p := fmt.Sprintf("venv/lib/python3.12/site-packages/pkg_%02d/mod_%04d.py", i/100, i)
		base[p] = commitSig{mode: S_IFREG | 0o644}
		lower[p] = struct{}{}
	}
	sess := &MountSession{
		UpperDir:     upper,
		overlayMode:  true,
		ovMu:         &sync.Mutex{},
		ovBaseline:   base,
		ovLowerPaths: lower,
	}
	b.ReportAllocs()
	for b.Loop() {
		sess.ovMu.Lock()
		items, _, err := sess.ovScanLocked()
		sess.ovMu.Unlock()
		if err != nil || len(items) != 1 {
			b.Fatalf("ovScanLocked: len=%d err=%v", len(items), err)
		}
	}
}
