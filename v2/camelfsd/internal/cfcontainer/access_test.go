package cfcontainer

import (
	"context"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestNormalizeAccess(t *testing.T) {
	cases := []struct {
		in   WorkspaceAccess
		want WorkspaceAccess
		err  bool
	}{
		{in: WorkspaceAccess{}, want: WorkspaceAccess{}},
		{in: WorkspaceAccess{ReadOnly: true, ReadOnlyPaths: []string{"x"}}, want: WorkspaceAccess{ReadOnly: true}},
		{in: WorkspaceAccess{ReadOnlyPaths: []string{"/workspace"}}, want: WorkspaceAccess{ReadOnly: true}},
		{in: WorkspaceAccess{ReadOnlyPaths: []string{"/workspace/ref/", "ref/sub", "docs", "ref"}}, want: WorkspaceAccess{ReadOnlyPaths: []string{"docs", "ref"}}},
		{in: WorkspaceAccess{ReadOnlyPaths: []string{"a/./b"}}, want: WorkspaceAccess{ReadOnlyPaths: []string{"a/b"}}},
		{in: WorkspaceAccess{ReadOnlyPaths: []string{"refs", "ref"}}, want: WorkspaceAccess{ReadOnlyPaths: []string{"ref", "refs"}}},
		{in: WorkspaceAccess{ReadOnlyPaths: []string{"../etc"}}, err: true},
		{in: WorkspaceAccess{ReadOnlyPaths: []string{"a/../../b"}}, err: true},
		{in: WorkspaceAccess{ReadOnlyPaths: []string{"a\x00b"}}, err: true},
		{in: WorkspaceAccess{ReadOnlyPaths: make([]string, MaxReadOnlyPaths+1)}, err: true},
	}
	for i, c := range cases {
		got, err := NormalizeAccess(c.in)
		if c.err {
			if err == nil {
				t.Errorf("case %d: NormalizeAccess(%+v) = %+v, want error", i, c.in, got)
			}
			continue
		}
		if err != nil || !got.Equal(c.want) {
			t.Errorf("case %d: NormalizeAccess(%+v) = %+v, %v; want %+v", i, c.in, got, err, c.want)
		}
	}
}

func TestAccessDenies(t *testing.T) {
	a := WorkspaceAccess{ReadOnlyPaths: []string{"ref", "vendor/lib"}}
	for _, p := range []string{"ref", "ref/a.txt", "ref/deep/x", "vendor/lib", "vendor/lib/x.go"} {
		if !a.DeniesWrite(p) {
			t.Errorf("DeniesWrite(%q) = false", p)
		}
	}
	for _, p := range []string{"", "refs", "ref2/a", "scratch/x", "vendor", "vendor/other"} {
		if a.DeniesWrite(p) {
			t.Errorf("DeniesWrite(%q) = true", p)
		}
	}
	// Removing or renaming an ancestor would take the read-only subtree with it.
	for _, p := range []string{"", "vendor", "ref"} {
		if !a.DeniesRemove(p) {
			t.Errorf("DeniesRemove(%q) = false", p)
		}
	}
	if a.DeniesRemove("vendor/other") || a.DeniesRemove("refs") {
		t.Error("DeniesRemove refused a writable sibling")
	}
	ro := WorkspaceAccess{ReadOnly: true}
	if !ro.DeniesWrite("anything") || !ro.DeniesRemove("") {
		t.Error("a read-only workspace must deny every path")
	}
	if (WorkspaceAccess{}).DeniesWrite("x") || (WorkspaceAccess{}).Restricted() {
		t.Error("the zero value must be fully writable")
	}
}

func TestCheckOpsAndDeltaAccess(t *testing.T) {
	a := WorkspaceAccess{ReadOnlyPaths: []string{"ref"}}
	ok := []LiveOp{{Kind: "put", Path: "scratch/a"}, {Kind: "delete", Path: "scratch/b"}, {Kind: "move", From: "scratch/c", Path: "scratch/d"}}
	if err := checkOpsAccess(a, ok); err != nil {
		t.Fatalf("writable ops refused: %v", err)
	}
	for _, op := range []LiveOp{
		{Kind: "put", Path: "ref/a"},
		{Kind: "delete", Path: "ref/a"},
		{Kind: "delete", Path: "ref"},
		{Kind: "move", From: "ref/a", Path: "scratch/a"},
		{Kind: "move", From: "scratch/a", Path: "ref/a"},
	} {
		if err := checkOpsAccess(a, []LiveOp{op}); !errors.Is(err, ErrReadOnly) {
			t.Errorf("op %+v: err = %v, want ErrReadOnly", op, err)
		}
	}
	if err := checkOpsAccess(WorkspaceAccess{ReadOnly: true}, ok[:1]); !errors.Is(err, ErrReadOnly) {
		t.Errorf("read-only workspace accepted a put: %v", err)
	}
	if err := checkDeltaAccess(a, &WorkspaceDelta{Puts: []DeltaPut{{Path: "scratch/a"}}, Deletes: []string{"x"}}); err != nil {
		t.Errorf("writable delta refused: %v", err)
	}
	if err := checkDeltaAccess(a, &WorkspaceDelta{Puts: []DeltaPut{{Path: "ref/a"}}}); !errors.Is(err, ErrReadOnly) {
		t.Errorf("delta put under ref: %v", err)
	}
	if err := checkDeltaAccess(a, &WorkspaceDelta{Deletes: []string{"ref/a"}}); !errors.Is(err, ErrReadOnly) {
		t.Errorf("delta delete under ref: %v", err)
	}
}

// fusePacket builds one FUSE request as the kernel would send it.
func fusePacket(opcode uint32, nodeid uint64, body []byte) []byte {
	pkt := make([]byte, fuseInHeaderSize+len(body))
	binary.LittleEndian.PutUint32(pkt[0:4], uint32(len(pkt)))
	binary.LittleEndian.PutUint32(pkt[4:8], opcode)
	binary.LittleEndian.PutUint64(pkt[8:16], 7)
	binary.LittleEndian.PutUint64(pkt[16:24], nodeid)
	copy(pkt[fuseInHeaderSize:], body)
	return pkt
}

func replyErrno(reply []byte) int32 {
	if len(reply) < fuseOutHeaderSize {
		return 0
	}
	return int32(binary.LittleEndian.Uint32(reply[4:8]))
}

func cstr(names ...string) []byte {
	var b []byte
	for _, n := range names {
		b = append(b, n...)
		b = append(b, 0)
	}
	return b
}

// The FUSE server refuses mutating requests itself, with no kernel mount involved: this is the
// enforcement of the unprivileged CowFuse fallback and of a lowerdir mounted without MS_RDONLY.
func TestDenyMutationAtFuseOpLevel(t *testing.T) {
	store := newFakeBlobStore()
	body := []byte("ref data\n")
	manifest := []TreeEntry{
		{Path: "ref/a.txt", Type: "file", Mode: 0o644, Size: uint64(len(body)), BlobHash: store.put(body)},
		{Path: "scratch/b.txt", Type: "file", Mode: 0o644, Size: uint64(len(body)), BlobHash: store.put(body)},
	}
	srv, err := NewCowFuseServerWithConfig(manifest, store, t.TempDir(), MountConfig{Access: WorkspaceAccess{ReadOnlyPaths: []string{"ref"}}})
	if err != nil {
		t.Fatal(err)
	}
	srv.mu.RLock()
	refIno := srv.lookupPathLocked("ref").ino
	fileIno := srv.lookupPathLocked("ref/a.txt").ino
	scratchIno := srv.lookupPathLocked("scratch").ino
	scratchFile := srv.lookupPathLocked("scratch/b.txt").ino
	srv.mu.RUnlock()

	erofs := -int32(syscall.EROFS)
	pad := func(n int, rest []byte) []byte { return append(make([]byte, n), rest...) }
	openFlags := func(flags uint32) []byte {
		b := make([]byte, 8)
		binary.LittleEndian.PutUint32(b, flags)
		return b
	}
	renameBody := func(newParent uint64, oldName, newName string) []byte {
		b := make([]byte, 8)
		binary.LittleEndian.PutUint64(b, newParent)
		return append(b, cstr(oldName, newName)...)
	}
	rename2Body := func(newParent uint64, oldName, newName string) []byte {
		b := make([]byte, 16) // newdir, flags, padding
		binary.LittleEndian.PutUint64(b, newParent)
		return append(b, cstr(oldName, newName)...)
	}
	denied := []struct {
		name   string
		opcode uint32
		node   uint64
		body   []byte
	}{
		{"write", opWrite, fileIno, make([]byte, 40)},
		{"setattr (chmod)", opSetattr, fileIno, make([]byte, 88)},
		{"open O_WRONLY", opOpen, fileIno, openFlags(syscall.O_WRONLY)},
		{"open O_RDWR", opOpen, fileIno, openFlags(syscall.O_RDWR)},
		{"open O_TRUNC", opOpen, fileIno, openFlags(syscall.O_RDONLY | syscall.O_TRUNC)},
		{"create", opCreate, refIno, pad(16, cstr("new.txt"))},
		{"mknod", opMknod, refIno, pad(16, cstr("fifo"))},
		{"mkdir", opMkdir, refIno, pad(8, cstr("d"))},
		{"symlink", opSymlink, refIno, cstr("l", "/etc/passwd")},
		{"unlink", opUnlink, refIno, cstr("a.txt")},
		{"rmdir ref", opRmdir, fuseRootID, cstr("ref")},
		{"rename out of ref", opRename, refIno, renameBody(scratchIno, "a.txt", "a.txt")},
		{"rename into ref", opRename, scratchIno, renameBody(refIno, "b.txt", "b.txt")},
		{"rename ref itself", opRename, fuseRootID, renameBody(fuseRootID, "ref", "ref2")},
		{"rename2 over ref", opRename2, fuseRootID, rename2Body(fuseRootID, "scratch", "ref")},
	}
	for _, c := range denied {
		if got := replyErrno(srv.HandlePacket(context.Background(), fusePacket(c.opcode, c.node, c.body))); got != erofs {
			t.Errorf("%s under ref: errno %d, want EROFS (%d)", c.name, got, erofs)
		}
	}
	// Reads in ref and writes outside it reach their handlers.
	for _, c := range []struct {
		name   string
		opcode uint32
		node   uint64
		body   []byte
	}{
		{"open O_RDONLY in ref", opOpen, fileIno, openFlags(syscall.O_RDONLY)},
		{"open O_WRONLY in scratch", opOpen, scratchFile, openFlags(syscall.O_WRONLY)},
		{"create in scratch", opCreate, scratchIno, pad(16, cstr("new.txt"))},
		{"mkdir in root", opMkdir, fuseRootID, pad(8, cstr("other"))},
	} {
		if got := replyErrno(srv.HandlePacket(context.Background(), fusePacket(c.opcode, c.node, c.body))); got == erofs {
			t.Errorf("%s: refused with EROFS", c.name)
		}
	}

	whole, err := NewCowFuseServerWithConfig(manifest, store, t.TempDir(), MountConfig{ReadOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	if got := replyErrno(whole.HandlePacket(context.Background(), fusePacket(opCreate, fuseRootID, pad(16, cstr("x"))))); got != erofs {
		t.Errorf("read-only server create: errno %d, want EROFS", got)
	}
	if got := replyErrno(whole.HandlePacket(context.Background(), fusePacket(opOpen, scratchFile, openFlags(syscall.O_RDONLY)))); got == erofs {
		t.Error("read-only server refused a read-only open")
	}
}

func mustEROFS(t *testing.T, what string, err error) {
	t.Helper()
	if !errors.Is(err, syscall.EROFS) {
		t.Errorf("%s: err = %v, want EROFS", what, err)
	}
}

func refManifest(store *fakeBlobStore) []TreeEntry {
	ref := []byte("reference\n")
	scratch := []byte("scratch\n")
	return []TreeEntry{
		{Path: "ref/a.txt", Type: "file", Mode: 0o644, Size: uint64(len(ref)), BlobHash: store.put(ref)},
		{Path: "ref/sub/b.txt", Type: "file", Mode: 0o644, Size: uint64(len(ref)), BlobHash: store.put(ref)},
		{Path: "scratch/s.txt", Type: "file", Mode: 0o644, Size: uint64(len(scratch)), BlobHash: store.put(scratch)},
		{Path: "top.txt", Type: "file", Mode: 0o644, Size: uint64(len(scratch)), BlobHash: store.put(scratch)},
	}
}

// exerciseReadOnlyPaths runs the same writes against any mount mode with ReadOnlyPaths ["ref"].
func exerciseReadOnlyPaths(t *testing.T, sess *MountSession) {
	ws := sess.MountDir
	withFuseDeadline(t, sess, func() error {
		if got, err := os.ReadFile(filepath.Join(ws, "ref/a.txt")); err != nil || string(got) != "reference\n" {
			t.Errorf("read ref/a.txt = %q, %v", got, err)
		}
		mustEROFS(t, "overwrite ref/a.txt", os.WriteFile(filepath.Join(ws, "ref/a.txt"), []byte("x"), 0o644))
		mustEROFS(t, "create ref/new", os.WriteFile(filepath.Join(ws, "ref/new"), []byte("x"), 0o644))
		mustEROFS(t, "rm ref/a.txt", os.Remove(filepath.Join(ws, "ref/a.txt")))
		mustEROFS(t, "chmod ref/a.txt", os.Chmod(filepath.Join(ws, "ref/a.txt"), 0o600))
		mustEROFS(t, "mkdir ref/d", os.Mkdir(filepath.Join(ws, "ref/d"), 0o755))
		mustEROFS(t, "truncate ref/sub/b.txt", os.Truncate(filepath.Join(ws, "ref/sub/b.txt"), 0))
		if err := os.Rename(filepath.Join(ws, "ref/a.txt"), filepath.Join(ws, "scratch/a.txt")); err == nil {
			t.Error("mv ref/a.txt scratch/ succeeded")
		}
		if err := os.Rename(filepath.Join(ws, "scratch/s.txt"), filepath.Join(ws, "ref/s.txt")); err == nil {
			t.Error("mv scratch/s.txt ref/ succeeded")
		}
		if err := os.Rename(filepath.Join(ws, "ref"), filepath.Join(ws, "ref2")); err == nil {
			t.Error("mv ref ref2 succeeded")
		}
		if err := os.RemoveAll(filepath.Join(ws, "ref")); err == nil {
			t.Error("rm -rf ref succeeded")
		}
		// The writable part of the workspace still works.
		if err := os.WriteFile(filepath.Join(ws, "scratch/out.txt"), []byte("ok\n"), 0o644); err != nil {
			t.Errorf("write scratch/out.txt: %v", err)
		}
		if err := os.Remove(filepath.Join(ws, "top.txt")); err != nil {
			t.Errorf("rm top.txt: %v", err)
		}
		if err := sess.ApplyOps([]LiveOp{{Kind: "put", Path: "ref/api.txt", Data: []byte("x")}}); !errors.Is(err, ErrReadOnly) {
			t.Errorf("ApplyOps put under ref: %v", err)
		}
		if err := sess.ApplyOps([]LiveOp{{Kind: "put", Path: "scratch/api.txt", Data: []byte("x"), Mode: 0o644}}); err != nil {
			t.Errorf("ApplyOps put in scratch: %v", err)
		}
		res, err := sess.CollectDeltaChunk(CollectOptions{})
		if err != nil {
			return err
		}
		for _, p := range res.Delta.Puts {
			if strings.HasPrefix(p.Path, "ref") {
				t.Errorf("delta put %q under the read-only path", p.Path)
			}
		}
		for _, p := range res.Delta.Deletes {
			if strings.HasPrefix(p, "ref") {
				t.Errorf("delta delete %q under the read-only path", p)
			}
		}
		if !equalStrings(putPaths(res.Delta), []string{"scratch/out.txt"}) || !equalStrings(res.Delta.Deletes, []string{"top.txt"}) {
			t.Errorf("delta puts=%v deletes=%v; want [scratch/out.txt] / [top.txt]", putPaths(res.Delta), res.Delta.Deletes)
		}
		return nil
	})
}

func exerciseReadOnlyWorkspace(t *testing.T, sess *MountSession) {
	ws := sess.MountDir
	withFuseDeadline(t, sess, func() error {
		if got, err := os.ReadFile(filepath.Join(ws, "top.txt")); err != nil || string(got) != "scratch\n" {
			t.Errorf("read top.txt = %q, %v", got, err)
		}
		mustEROFS(t, "overwrite top.txt", os.WriteFile(filepath.Join(ws, "top.txt"), []byte("x"), 0o644))
		mustEROFS(t, "create new.txt", os.WriteFile(filepath.Join(ws, "new.txt"), []byte("x"), 0o644))
		mustEROFS(t, "rm top.txt", os.Remove(filepath.Join(ws, "top.txt")))
		mustEROFS(t, "mv top.txt", os.Rename(filepath.Join(ws, "top.txt"), filepath.Join(ws, "moved.txt")))
		mustEROFS(t, "chmod top.txt", os.Chmod(filepath.Join(ws, "top.txt"), 0o600))
		mustEROFS(t, "mkdir d", os.Mkdir(filepath.Join(ws, "d"), 0o755))
		mustEROFS(t, "symlink", os.Symlink("top.txt", filepath.Join(ws, "l")))
		if err := sess.ApplyOps([]LiveOp{{Kind: "put", Path: "x", Data: []byte("x")}}); !errors.Is(err, ErrReadOnly) {
			t.Errorf("ApplyOps on a read-only workspace: %v", err)
		}
		if _, err := sess.CollectDeltaChunk(CollectOptions{}); !errors.Is(err, ErrReadOnly) {
			t.Errorf("CollectDeltaChunk on a read-only workspace: %v, want ErrReadOnly", err)
		}
		return nil
	})
}

func mountsUnder(t *testing.T, dir string) []string {
	t.Helper()
	data, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, line := range strings.Split(string(data), "\n") {
		f := strings.Fields(line)
		if len(f) > 4 && (f[4] == dir || strings.HasPrefix(f[4], dir+"/")) {
			out = append(out, f[4])
		}
	}
	return out
}

func TestCowFuseReadOnlyPaths(t *testing.T) {
	requireFuse(t)
	store := newFakeBlobStore()
	base := t.TempDir()
	sess, err := MountWithConfig(context.Background(), refManifest(store), store, filepath.Join(base, "state"), filepath.Join(base, "ws"),
		MountConfig{Access: WorkspaceAccess{ReadOnlyPaths: []string{"ref"}}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sess.Close() }()
	exerciseReadOnlyPaths(t, sess)
}

func TestCowFuseReadOnlyWorkspace(t *testing.T) {
	requireFuse(t)
	store := newFakeBlobStore()
	base := t.TempDir()
	sess, err := MountWithConfig(context.Background(), refManifest(store), store, filepath.Join(base, "state"), filepath.Join(base, "ws"),
		MountConfig{Access: WorkspaceAccess{ReadOnly: true}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sess.Close() }()
	exerciseReadOnlyWorkspace(t, sess)
}

func requireOverlayRoot(t *testing.T) {
	t.Helper()
	requireFuse(t)
	if os.Geteuid() != 0 {
		t.Skip("kernel overlay mode needs root with CAP_SYS_ADMIN")
	}
}

func mountOverlayAccess(t *testing.T, access WorkspaceAccess) (*MountSession, string) {
	t.Helper()
	store := newFakeBlobStore()
	base := t.TempDir()
	ws := filepath.Join(base, "ws")
	sess, err := MountBestOwnedWith(context.Background(), refManifest(store), store, filepath.Join(base, "state"), ws, FileOwner{UID: 1000, GID: 1000}, MountOptions{Access: access})
	if err != nil {
		t.Fatal(err)
	}
	if !sess.overlayMode {
		_ = sess.Close()
		t.Skipf("kernel overlay unavailable here (mode %s)", sess.ModeName())
	}
	return sess, ws
}

func TestOverlayReadOnlyWorkspace(t *testing.T) {
	requireOverlayRoot(t)
	sess, ws := mountOverlayAccess(t, WorkspaceAccess{ReadOnly: true})
	exerciseReadOnlyWorkspace(t, sess)
	if err := sess.Close(); err != nil {
		t.Errorf("Close: %v", err)
	}
	if left := mountsUnder(t, filepath.Dir(ws)); len(left) != 0 {
		t.Errorf("mounts left after Close: %v", left)
	}
}

func TestOverlayReadOnlyPaths(t *testing.T) {
	requireOverlayRoot(t)
	sess, ws := mountOverlayAccess(t, WorkspaceAccess{ReadOnlyPaths: []string{"ref", "missing/dir"}})
	exerciseReadOnlyPaths(t, sess)
	// A missing read-only path is an empty read-only directory.
	if fi, err := os.Stat(filepath.Join(ws, "missing/dir")); err != nil || !fi.IsDir() {
		t.Errorf("missing/dir: %v", err)
	}
	mustEROFS(t, "create in missing/dir", os.WriteFile(filepath.Join(ws, "missing/dir/x"), []byte("x"), 0o644))
	if err := sess.Close(); err != nil {
		t.Errorf("Close: %v", err)
	}
	if left := mountsUnder(t, filepath.Dir(ws)); len(left) != 0 {
		t.Errorf("mounts left after Close: %v", left)
	}
}

// A manifest symlink at a read-only path must not redirect the bind mount outside the workspace.
func TestOverlayReadOnlyPathRefusesSymlink(t *testing.T) {
	requireOverlayRoot(t)
	store := newFakeBlobStore()
	manifest := append(refManifest(store), TreeEntry{Path: "link", Type: "symlink", Mode: 0o777, LinkTarget: "/etc"})
	base := t.TempDir()
	_, err := MountBestOwnedWith(context.Background(), manifest, store, filepath.Join(base, "state"), filepath.Join(base, "ws"),
		FileOwner{UID: 1000, GID: 1000}, MountOptions{Access: WorkspaceAccess{ReadOnlyPaths: []string{"link/sub"}}})
	if !errors.Is(err, ErrReadOnly) {
		t.Fatalf("mount with a symlinked read-only path: %v, want ErrReadOnly", err)
	}
	if left := mountsUnder(t, base); len(left) != 0 {
		t.Errorf("mounts left after the failed mount: %v", left)
	}
}
