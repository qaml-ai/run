package repo_test

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/repo"
)

// A checkpoint keeps the workspace's own .git (there is no disk image to keep it on); grep still leaves it out.
func TestScanDirFilesKeepsWorkspaceDotGitGrepHidesIt(t *testing.T) {
	ws := t.TempDir()
	for p, data := range map[string]string{
		"a.txt":             "needle in a\n",
		".git/HEAD":         "ref: refs/heads/main needle\n",
		".git/refs/heads/m": "needle\n",
	} {
		full := filepath.Join(ws, p)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(data), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	files, err := repo.ScanDirFiles(ws)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"a.txt", ".git/HEAD", ".git/refs/heads/m"} {
		if _, ok := files[p]; !ok {
			t.Errorf("ScanDirFiles missing %s (got %d files)", p, len(files))
		}
	}
	matches, err := repo.DirGrepFiles(ws, repo.GrepRequest{Pattern: "needle"})
	if err != nil {
		t.Fatal(err)
	}
	if len(matches) != 1 || matches[0].Path != "a.txt" {
		t.Fatalf("grep matches = %+v, want only a.txt", matches)
	}
}
