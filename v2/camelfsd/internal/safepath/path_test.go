package safepath_test

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/safepath"
	"golang.org/x/sys/unix"
)

func TestPinnedRootAndReplacedDescendant(t *testing.T) {
	base := t.TempDir()
	workspace := filepath.Join(base, "workspace")
	if err := os.Mkdir(workspace, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "data"), []byte("own"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(base, "data"), []byte("outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	root, err := safepath.OpenRoot(workspace)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	pinned := filepath.Join(base, "pinned")
	if err := os.Rename(workspace, pinned); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(base, workspace); err != nil {
		t.Fatal(err)
	}
	data, _, err := root.ReadFile("data")
	if err != nil || string(data) != "own" {
		t.Fatalf("root redirected after replacement: %q, %v", data, err)
	}
	if err := os.Remove(filepath.Join(pinned, "data")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(base, "data"), filepath.Join(pinned, "data")); err != nil {
		t.Fatal(err)
	}
	if data, _, err := root.ReadFile("data"); err == nil {
		t.Fatalf("followed replaced descendant: %q", data)
	}
}

func TestReadFileLimitAndSparseRange(t *testing.T) {
	dir := t.TempDir()
	// Create a 10 GiB sparse file with marker bytes at offset 1 MiB.
	sparsePath := filepath.Join(dir, "sparse.bin")
	f, err := os.Create(sparsePath)
	if err != nil {
		t.Fatal(err)
	}
	const sparseSize int64 = 10 * 1024 * 1024 * 1024
	if err := f.Truncate(sparseSize); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if _, err := f.WriteAt([]byte("MARKER"), 1024*1024); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	root, err := safepath.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	// Full read must fail fast with ErrFileTooLarge without OOM.
	if _, _, err := root.ReadFile("sparse.bin"); !errors.Is(err, safepath.ErrFileTooLarge) {
		t.Fatalf("ReadFile(sparse.bin) err = %v, want ErrFileTooLarge", err)
	}
	// Unbounded ReadFileRange must also fail fast with ErrFileTooLarge.
	if _, _, _, err := root.ReadFileRange("sparse.bin", 0, 0, 1024*1024); !errors.Is(err, safepath.ErrFileTooLarge) {
		t.Fatalf("ReadFileRange unbounded err = %v, want ErrFileTooLarge", err)
	}
	// Windowed ReadFileRange reads only the requested slice at offset 1 MiB.
	slice, head, info, err := root.ReadFileRange("sparse.bin", 1024*1024, 6, 1024*1024)
	if err != nil {
		t.Fatalf("ReadFileRange windowed err = %v", err)
	}
	if string(slice) != "MARKER" {
		t.Fatalf("slice = %q, want MARKER", slice)
	}
	if info.Size() != sparseSize {
		t.Fatalf("size = %d, want %d", info.Size(), sparseSize)
	}
	if len(head) != 8192 {
		t.Fatalf("head len = %d, want 8192", len(head))
	}

	// Small file exact limit passes; 1 byte over fails.
	if err := os.WriteFile(filepath.Join(dir, "small.txt"), []byte("12345"), 0o644); err != nil {
		t.Fatal(err)
	}
	data, _, err := root.ReadFileLimit("small.txt", 5)
	if err != nil || string(data) != "12345" {
		t.Fatalf("ReadFileLimit exact = %q, %v", data, err)
	}
	if _, _, err := root.ReadFileLimit("small.txt", 4); !errors.Is(err, safepath.ErrFileTooLarge) {
		t.Fatalf("ReadFileLimit over = %v, want ErrFileTooLarge", err)
	}
}

func TestReadlinkAndDirXattrRefuseSymlinkAncestors(t *testing.T) {
	base := t.TempDir()
	workspace := filepath.Join(base, "workspace")
	outside := filepath.Join(base, "outside")
	if err := os.MkdirAll(filepath.Join(workspace, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("target.txt", filepath.Join(workspace, "sub", "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/etc/shadow", filepath.Join(outside, "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(workspace, "escape")); err != nil {
		t.Fatal(err)
	}

	root, err := safepath.OpenRoot(workspace)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	got, err := root.Readlink("sub/link")
	if err != nil || got != "target.txt" {
		t.Fatalf("Readlink(sub/link) = %q, %v", got, err)
	}
	if _, err := root.Readlink("escape/link"); !errors.Is(err, syscall.ELOOP) && !errors.Is(err, syscall.ENOTDIR) {
		t.Fatalf("Readlink through symlink ancestor err = %v, want ELOOP or ENOTDIR", err)
	}

	// Exercise trusted.overlay.opaque where it can be set (root; user.* never counts,
	// TestIsOpaqueDirIgnoresUserXattr).
	subPath := filepath.Join(workspace, "sub")
	if err := unix.Setxattr(subPath, "trusted.overlay.opaque", []byte("y"), 0); err == nil {
		if !root.IsOpaqueDir("sub") {
			t.Fatal("IsOpaqueDir(sub) = false, want true")
		}
		if root.IsOpaqueDir("escape") {
			t.Fatal("IsOpaqueDir(escape) must be false for symlink")
		}
	}
}

func TestReadFileCheckRunsBeforeTheRead(t *testing.T) {
	dir := t.TempDir()
	want := make([]byte, 3<<20+7)
	for i := range want {
		want[i] = byte(i)
	}
	if err := os.WriteFile(filepath.Join(dir, "f"), want, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "empty"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	root, err := safepath.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	stop := errors.New("stop")
	var seen int64
	if _, info, err := root.ReadFileCheck("f", 0, func(i fs.FileInfo) error { seen = i.Size(); return stop }); !errors.Is(err, stop) || info == nil || seen != int64(len(want)) {
		t.Fatalf("check error = %v (size seen %d)", err, seen)
	}
	got, _, err := root.ReadFileCheck("f", 4<<20, func(fs.FileInfo) error { return nil })
	if err != nil || !bytes.Equal(got, want) || cap(got) != len(want) {
		t.Fatalf("read: err=%v len=%d cap=%d", err, len(got), cap(got))
	}
	if _, _, err := root.ReadFileLimit("f", 1<<20); !errors.Is(err, safepath.ErrFileTooLarge) {
		t.Fatalf("over the limit: %v", err)
	}
	if got, _, err := root.ReadFileLimit("empty", 1<<20); err != nil || len(got) != 0 {
		t.Fatalf("empty: %v %d", err, len(got))
	}
}

// The tenant can set user.overlay.opaque on its own directories (a root overlay without userxattr ignores it): it
// must never read as opaque.
func TestIsOpaqueDirIgnoresUserXattr(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "d"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := unix.Setxattr(filepath.Join(dir, "d"), "user.overlay.opaque", []byte("y"), 0); err != nil {
		t.Skipf("user xattrs unsupported here: %v", err)
	}
	root, err := safepath.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if root.IsOpaqueDir("d") {
		t.Fatal("user.overlay.opaque read as opaque")
	}
}

func BenchmarkSafepathWalkDirAndOpaque(b *testing.B) {
	dir := b.TempDir()
	for i := range 20 {
		sub := filepath.Join(dir, fmt.Sprintf("pkg%02d", i), "sub")
		if err := os.MkdirAll(sub, 0o755); err != nil {
			b.Fatal(err)
		}
		for j := range 10 {
			if err := os.WriteFile(filepath.Join(sub, fmt.Sprintf("f%02d.txt", j)), []byte("hello\n"), 0o644); err != nil {
				b.Fatal(err)
			}
		}
	}
	root, err := safepath.OpenRoot(dir)
	if err != nil {
		b.Fatal(err)
	}
	defer root.Close()
	b.ReportAllocs()
	for b.Loop() {
		err := fs.WalkDir(root, ".", func(rel string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if rel != "." && d.IsDir() {
				_ = root.IsOpaqueDir(rel)
			}
			return nil
		})
		if err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkSafepathReadFileRange2MiB(b *testing.B) {
	dir := b.TempDir()
	data := bytes.Repeat([]byte("a"), 2<<20)
	if err := os.WriteFile(filepath.Join(dir, "big.bin"), data, 0o644); err != nil {
		b.Fatal(err)
	}
	root, err := safepath.OpenRoot(dir)
	if err != nil {
		b.Fatal(err)
	}
	defer root.Close()
	b.SetBytes(int64(len(data)))
	b.ReportAllocs()
	for b.Loop() {
		got, _, _, err := root.ReadFileRange("big.bin", 0, 0, 4<<20)
		if err != nil || len(got) != len(data) {
			b.Fatalf("ReadFileRange: len=%d err=%v", len(got), err)
		}
	}
}
