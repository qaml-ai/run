package repo_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/repo"
	"github.com/qaml-ai/camelrun-next/camelfsd/internal/store"
	localstore "github.com/qaml-ai/camelrun-next/camelfsd/internal/store/local"
)

func TestWorkspaceReadsRejectSymlinkTraversal(t *testing.T) {
	base := t.TempDir()
	workspace := filepath.Join(base, "workspace")
	if err := os.Mkdir(workspace, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(base, "outside"), []byte("private-outside-marker"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "safe"), []byte("safe content"), 0o644); err != nil {
		t.Fatal(err)
	}
	for name, target := range map[string]string{"passwd": "/etc/passwd", "outside": "../outside", "ancestor": ".."} {
		if err := os.Symlink(target, filepath.Join(workspace, name)); err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range []string{"passwd", "outside", "ancestor/outside", "../outside"} {
		t.Run(path, func(t *testing.T) {
			if got, err := repo.DirReadFile(workspace, "", path, 0, 0); err == nil {
				t.Fatalf("read escaped: %+v", got)
			}
		})
	}
	got, err := repo.DirReadFile(workspace, "", "safe", 0, 0)
	if err != nil || got.Content == nil || *got.Content != "safe content" {
		t.Fatalf("regular file: %+v, %v", got, err)
	}
	if entries, err := repo.DirListEntries(workspace, "ancestor", true, ""); err == nil {
		t.Fatalf("list followed ancestor: %+v", entries)
	}
	matches, err := repo.DirGrepFiles(workspace, repo.GrepRequest{Pattern: "private-outside-marker|root:"})
	if err != nil || len(matches) != 0 {
		t.Fatalf("grep escaped: %+v, %v", matches, err)
	}
	files, err := repo.ScanDirFiles(workspace)
	if err != nil || len(files) != 1 || string(files["safe"].Data) != "safe content" {
		t.Fatalf("snapshot followed links: %+v, %v", files, err)
	}
}

func TestCommittedSymlinksReturnTargets(t *testing.T) {
	ctx := context.Background()
	st, err := localstore.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	eng := repo.NewEngine(st, time.Now)
	lineage, err := eng.CreateLineage(ctx, repo.CreateLineageRequest{TenantID: "symlink-test"})
	if err != nil {
		t.Fatal(err)
	}
	var entries []repo.TreeEntry
	for name, target := range map[string]string{"passwd": "/etc/passwd", "outside": "../outside"} {
		hash, err := eng.PutBlob(ctx, lineage.Lineage, []byte(target))
		if err != nil {
			t.Fatal(err)
		}
		entries = append(entries, repo.TreeEntry{Path: name, Type: "symlink", Mode: 0o120777, Size: int64(len(target)), Hash: hash})
	}
	tree, err := eng.PutTree(ctx, lineage.Lineage, entries)
	if err != nil {
		t.Fatal(err)
	}
	commit, err := eng.PutCommit(ctx, lineage.Lineage, repo.CommitObject{Tree: tree, Parents: []string{lineage.Commit}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.SetRef(ctx, store.SetRefParams{Lineage: lineage.Lineage, Ref: repo.DefaultRef, Commit: commit, Tree: tree}); err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		got, err := eng.Read(ctx, lineage.Lineage, repo.ReadParams{At: commit, Path: entry.Path})
		want := map[string]string{"passwd": "/etc/passwd", "outside": "../outside"}[entry.Path]
		if err != nil || got.Content == nil || *got.Content != want {
			t.Fatalf("committed link %s: %+v, %v", entry.Path, got, err)
		}
	}
}
