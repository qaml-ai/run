package safepath_test

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/safepath"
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
