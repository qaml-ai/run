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

// A blob that cannot be kept leaves nothing behind, and no older chunk is lost to it, even with the store at its
// chunk limit.
func TestDeltaBlobStorePutFailureAtTheCapKeepsEveryChunk(t *testing.T) {
	base := t.TempDir()
	s := newDeltaBlobStore(filepath.Join(base, "blobs"))
	ids := []string{"dlt_1", "dlt_2", "dlt_3", "dlt_4"}
	for _, id := range ids {
		if _, err := s.put(id, []byte(id)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(base, "blobs", "dlt_5"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.put("dlt_5", []byte("five")); err == nil {
		t.Fatal("put succeeded")
	}
	if len(s.order) != 4 || s.order[0] != "dlt_1" {
		t.Fatalf("after a failed put at the cap: order %v", s.order)
	}
	// The next kept chunk pushes the oldest out.
	if _, err := s.put("dlt_6", []byte("six")); err != nil {
		t.Fatal(err)
	}
	if len(s.order) != 4 || s.order[0] != "dlt_2" {
		t.Fatalf("order %v", s.order)
	}
}

// Review M1 (third review): the Worker leaves a chunk it collected ahead for the next batch and never acks it. The
// ack of a chunk collected after it lets it go (even one that kept no blob), and the reserve a full disk used is
// held again.
func TestDeltaBlobStoreAckDropsTheReadAheadChunkAndRestoresTheReserve(t *testing.T) {
	setVar(t, &deltaBlobReserveBytes, 1<<20)
	state := t.TempDir()
	s := newDeltaBlobStore(filepath.Join(state, "delta-blobs"))
	s.reserve()
	if !s.reserved {
		t.Skip("no fallocate here")
	}
	// A full disk took the reserve (keepLocked does this on ENOSPC; TestDeltaBlobStoreFullDisk).
	_ = os.Remove(s.reservePath)
	s.reserved = false

	// Batch 0: dlt_1 staged, dlt_2 collected ahead and left for the next batch.
	s.collected("dlt_1")
	if _, err := s.put("dlt_1", blobOf(100, 1)); err != nil {
		t.Fatal(err)
	}
	s.collected("dlt_2")
	if _, err := s.put("dlt_2", blobOf(200, 2)); err != nil {
		t.Fatal(err)
	}
	s.dropAcked([]string{"dlt_1"})
	if len(s.order) != 1 || s.order[0] != "dlt_2" || s.reserved {
		t.Fatalf("after batch 0's ack: order %v reserved %v (dlt_2 is newer than the ack)", s.order, s.reserved)
	}
	// Batch 1 collects dlt_2's paths again as dlt_3, which keeps no blob (small files only), and is acked.
	s.collected("dlt_3")
	s.dropAcked([]string{"dlt_3"})
	if len(s.order) != 0 || s.bytes != 0 || s.memBytes != 0 {
		t.Fatalf("after batch 1's ack: order %v bytes %d mem %d", s.order, s.bytes, s.memBytes)
	}
	if _, err := os.Stat(filepath.Join(state, "delta-blobs", "dlt_2")); !os.IsNotExist(err) {
		t.Fatalf("dlt_2's blobs are still on disk: %v", err)
	}
	if st, err := os.Stat(s.reservePath); !s.reserved || err != nil || st.Size() != 1<<20 {
		t.Fatalf("reserve not held again: reserved %v, %v", s.reserved, err)
	}
	if len(s.seq) != 0 {
		t.Fatalf("seq keeps acked chunks: %v", s.seq)
	}
	// An ack of an id the store never saw drops only that id.
	s.collected("dlt_4")
	if _, err := s.put("dlt_4", []byte("x")); err != nil {
		t.Fatal(err)
	}
	s.dropAcked([]string{"dlt_unknown"})
	if len(s.order) != 1 {
		t.Fatalf("unknown ack dropped %v", s.order)
	}
}

// A first blob that cannot be written leaves no empty chunk directory behind.
func TestDeltaBlobStoreFailedFirstBlobLeavesNoDirectory(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root to mount a small tmpfs")
	}
	disk := t.TempDir()
	if err := unix.Mount("tmpfs", disk, "tmpfs", 0, "size=1m"); err != nil {
		t.Skipf("mount tmpfs: %v", err)
	}
	t.Cleanup(func() { _ = unix.Unmount(disk, unix.MNT_DETACH) })
	setVar(t, &deltaBlobMemMax, 0)
	s := newDeltaBlobStore(filepath.Join(disk, "delta-blobs"))
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		t.Fatal(err)
	}
	f, err := os.Create(filepath.Join(disk, "filler"))
	if err != nil {
		t.Fatal(err)
	}
	for {
		if _, err := f.Write(make([]byte, 64<<10)); err != nil {
			break
		}
	}
	_ = f.Close()
	if _, err := s.put("dlt_1", blobOf(256<<10, 1)); !errors.Is(err, syscall.ENOSPC) {
		t.Fatalf("put on a full disk: %v", err)
	}
	if _, err := os.Stat(filepath.Join(s.dir, "dlt_1")); !os.IsNotExist(err) {
		t.Fatalf("dlt_1's directory left behind: %v", err)
	}
	if len(s.order) != 0 {
		t.Fatalf("order %v", s.order)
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
