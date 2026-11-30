package safepath_test

import (
	"errors"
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
	if _, err := root.GetDirXattr("escape", "user.overlay.opaque"); !errors.Is(err, syscall.ELOOP) && !errors.Is(err, syscall.ENOTDIR) {
		t.Fatalf("GetDirXattr on symlink err = %v, want ELOOP or ENOTDIR", err)
	}

	// Exercise user.overlay.opaque and user.overlay.redirect when the filesystem supports user xattrs.
	subPath := filepath.Join(workspace, "sub")
	if err := unix.Setxattr(subPath, "user.overlay.opaque", []byte("y"), 0); err == nil {
		if !root.IsOpaqueDir("sub") {
			t.Fatal("IsOpaqueDir(sub) = false, want true")
		}
		if root.IsOpaqueDir("escape") {
			t.Fatal("IsOpaqueDir(escape) must be false for symlink")
		}
	}
	if err := unix.Setxattr(subPath, "user.overlay.redirect", []byte("/old/sub"), 0); err == nil {
		redir, ok := root.OverlayRedirect("sub")
		if !ok || redir != "/old/sub" {
			t.Fatalf("OverlayRedirect(sub) = (%q, %v), want (%q, true)", redir, ok, "/old/sub")
		}
		if _, ok := root.OverlayRedirect("escape"); ok {
			t.Fatal("OverlayRedirect(escape) must be false for symlink")
		}
	}
}
