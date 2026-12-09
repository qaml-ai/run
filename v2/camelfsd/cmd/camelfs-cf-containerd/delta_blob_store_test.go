package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

func setVar(t *testing.T, v *int64, n int64) {
	t.Helper()
	prev := *v
	*v = n
	t.Cleanup(func() { *v = prev })
}

func blobOf(n int, b byte) []byte { return bytes.Repeat([]byte{b}, n) }

// Older chunks go once the store would hold more than deltaBlobKeepBytes; the newest chunk always stays.
func TestDeltaBlobStoreBoundsKeptBytes(t *testing.T) {
	setVar(t, &deltaBlobKeepBytes, 10)
	s := newDeltaBlobStore(t.TempDir())
	if _, err := s.put("dlt_1", blobOf(6, 'a')); err != nil {
		t.Fatal(err)
	}
	h2, err := s.put("dlt_2", blobOf(6, 'b'))
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := s.files["dlt_1"]; ok || s.bytes != 6 {
		t.Fatalf("dlt_1 kept past the byte bound (bytes %d)", s.bytes)
	}
	// One chunk larger than the bound is still kept whole.
	if _, err := s.put("dlt_2", blobOf(9, 'c')); err != nil {
		t.Fatal(err)
	}
	if data, _, err := s.read("dlt_2", h2, 0, 6); err != nil || !bytes.Equal(data, blobOf(6, 'b')) {
		t.Fatalf("newest chunk: %v", err)
	}
	// Small chunks: at most deltaBlobKeep of them.
	setVar(t, &deltaBlobKeepBytes, 1<<30)
	for _, id := range []string{"dlt_3", "dlt_4", "dlt_5", "dlt_6", "dlt_7"} {
		if _, err := s.put(id, []byte(id)); err != nil {
			t.Fatal(err)
		}
	}
	if len(s.order) != deltaBlobKeep || s.order[0] != "dlt_4" {
		t.Fatalf("order = %v", s.order)
	}
}

// A blob that cannot be kept leaves nothing behind, and no older chunk is lost to it.
func TestDeltaBlobStorePutFailureKeepsNothing(t *testing.T) {
	base := t.TempDir()
	s := newDeltaBlobStore(filepath.Join(base, "blobs"))
	if _, err := s.put("dlt_1", []byte("one")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(base, "blobs", "dlt_2"), nil, 0o600); err != nil { // the chunk's directory cannot be made
		t.Fatal(err)
	}
	if _, err := s.put("dlt_2", []byte("two")); err == nil {
		t.Fatal("put succeeded")
	}
	if _, ok := s.files["dlt_2"]; ok || len(s.order) != 1 || s.order[0] != "dlt_1" {
		t.Fatalf("after a failed put: order %v", s.order)
	}
}

// On a full disk a blob takes the room of the older chunks, then the reserve, then memory: a workspace that filled
// the disk still checkpoints.
func TestDeltaBlobStoreFullDisk(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root to mount a small tmpfs")
	}
	disk := t.TempDir()
	if err := unix.Mount("tmpfs", disk, "tmpfs", 0, "size=4m"); err != nil {
		t.Skipf("mount tmpfs: %v", err)
	}
	t.Cleanup(func() { _ = unix.Unmount(disk, unix.MNT_DETACH) })
	setVar(t, &deltaBlobReserveBytes, 1536<<10)
	setVar(t, &deltaBlobMemMax, 1<<20)
	state := filepath.Join(disk, "state")
	if err := os.MkdirAll(state, 0o700); err != nil {
		t.Fatal(err)
	}
	s := newDeltaBlobStore(filepath.Join(state, "delta-blobs"))
	s.reserve()
	if !s.reserved {
		t.Fatal("no reserve")
	}
	// The workspace fills the rest of the disk.
	filler := filepath.Join(disk, "filler")
	f, err := os.Create(filler)
	if err != nil {
		t.Fatal(err)
	}
	for {
		if _, err := f.Write(make([]byte, 64<<10)); err != nil {
			if !errors.Is(err, syscall.ENOSPC) {
				t.Fatal(err)
			}
			break
		}
	}
	_ = f.Close()

	if _, err := s.put("dlt_1", blobOf(1<<20, 1)); err != nil {
		t.Fatalf("put with the reserve: %v", err)
	}
	if s.reserved || s.files["dlt_1"][objectHash(blobOf(1<<20, 1))].path == "" {
		t.Fatal("the first blob should be on disk, in the reserve's room")
	}
	if _, err := s.put("dlt_2", blobOf(1<<20, 2)); err != nil {
		t.Fatalf("put in the older chunk's room: %v", err)
	}
	if _, ok := s.files["dlt_1"]; ok {
		t.Fatal("dlt_1 should have made room")
	}
	h3, err := s.put("dlt_2", blobOf(1<<20, 3))
	if err != nil {
		t.Fatalf("put in memory: %v", err)
	}
	if got, _, err := s.read("dlt_2", h3, 0, 1<<20); err != nil || !bytes.Equal(got, blobOf(1<<20, 3)) || s.memBytes != 1<<20 {
		t.Fatalf("memory blob: %v (mem %d)", err, s.memBytes)
	}
	r, size, err := s.open("dlt_2", h3)
	if err != nil || size != 1<<20 {
		t.Fatalf("open memory blob: %v", err)
	}
	_ = r.Close()
	if _, err := s.put("dlt_2", blobOf(1<<20, 4)); !errors.Is(err, syscall.ENOSPC) {
		t.Fatalf("put past every room: %v", err)
	}
	if len(s.files["dlt_2"]) != 2 {
		t.Fatalf("dlt_2 holds %d blobs, want 2", len(s.files["dlt_2"]))
	}
	// Acked: everything goes, and the reserve comes back once the room is there.
	_ = os.Remove(filler)
	s.drop([]string{"dlt_2"})
	if s.memBytes != 0 || s.bytes != 0 || !s.reserved {
		t.Fatalf("after drop: mem %d bytes %d reserved %v", s.memBytes, s.bytes, s.reserved)
	}
}
