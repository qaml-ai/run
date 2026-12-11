package cfcontainer

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// The workspace's own .git is collected like any directory (v2 has no disk image that kept it before): an agent that
// ran `git init` at /workspace and committed must find the repository after the sandbox stops.
func TestOverlayCollectIncludesWorkspaceDotGit(t *testing.T) {
	sess, dir := overlayDirSession(t)
	files := map[string]string{
		"a.txt":                    "A",
		".git/HEAD":                "ref: refs/heads/main\n",
		".git/config":              "[core]\n",
		".git/refs/heads/main":     "0123456789abcdef0123456789abcdef01234567\n",
		".git/objects/01/23456789": "zlib",
		"proj/.git/HEAD":           "ref: refs/heads/main\n",
		".gitignore":               "node_modules/\n",
	}
	for p, data := range files {
		full := filepath.Join(dir, p)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(data), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	r, err := sess.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{".git/HEAD", ".git/config", ".git/objects/01/23456789", ".git/refs/heads/main", ".gitignore", "a.txt", "proj/.git/HEAD"}
	if got := putPaths(r.Delta); !equalStrings(got, want) {
		t.Fatalf("puts = %v, want %v", got, want)
	}
}

func TestCowFuseCollectIncludesWorkspaceDotGit(t *testing.T) {
	s, err := NewCowFuseServer(nil, nil, filepath.Join(t.TempDir(), "upper"))
	if err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	gitDir := s.ensureDirPathLocked(".git")
	n, err := s.createFileLocked(gitDir, "HEAD", 0o644)
	s.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(n.upperPath, []byte("ref: refs/heads/main\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	r, err := s.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if got := putPaths(r.Delta); !equalStrings(got, []string{".git/HEAD"}) {
		t.Fatalf("puts = %v, want [.git/HEAD]", got)
	}
}

// A checkpoint stores files, not empty directories, and git needs .git/refs and .git/objects to exist: a fresh
// `git init` (both empty) or a repository after `git gc` (refs packed, refs/ holds only empty directories) has to
// mount with both, or git says "not a git repository".
func TestMountedTreeGivesGitRepositoriesRefsAndObjects(t *testing.T) {
	manifest := []TreeEntry{
		{Path: ".git/HEAD", Type: "file", Size: 21, BlobHash: "h1"},
		{Path: ".git/packed-refs", Type: "file", Size: 10, BlobHash: "h2"},
		{Path: "proj/.git/HEAD", Type: "file", Size: 21, BlobHash: "h1"},
		{Path: "proj/.git/objects/pack/p.pack", Type: "file", Size: 10, BlobHash: "h3"},
		{Path: "odd/.git/HEAD", Type: "file", Size: 21, BlobHash: "h1"},
		{Path: "odd/.git/refs", Type: "file", Size: 1, BlobHash: "h4"},
		{Path: "notrepo/.git/config", Type: "file", Size: 1, BlobHash: "h4"},
		{Path: "src/HEAD", Type: "file", Size: 1, BlobHash: "h4"},
	}
	s, err := NewCowFuseServer(manifest, nil, filepath.Join(t.TempDir(), "upper"))
	if err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, p := range []string{".git/refs", ".git/objects", "proj/.git/refs", "proj/.git/objects", "odd/.git/objects"} {
		if n := s.lookupPathLocked(p); n == nil || !n.isDir() {
			t.Errorf("%s: want a directory, got %+v", p, n)
		}
	}
	if n := s.lookupPathLocked("proj/.git/objects/pack/p.pack"); n == nil || n.isDir() {
		t.Errorf("existing pack file lost: %+v", n)
	}
	if n := s.lookupPathLocked("odd/.git/refs"); n == nil || n.isDir() {
		t.Errorf("a file the tree has must stay a file: %+v", n)
	}
	for _, p := range []string{"notrepo/.git/refs", "notrepo/.git/objects", "src/refs", "src/objects"} {
		if n := s.lookupPathLocked(p); n != nil {
			t.Errorf("%s: no HEAD in a .git directory, want nothing, got %+v", p, n)
		}
	}
	// The synthesized directories are not changes: nothing to collect.
	s.mu.Unlock()
	r, err := s.CollectDeltaChunk(CollectOptions{})
	s.mu.Lock()
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Delta.Puts) != 0 || len(r.Delta.Deletes) != 0 {
		t.Fatalf("delta = %+v, want empty", r.Delta)
	}
}

// The restart round trip on a real mount (kernel overlay as root, else cowfuse): git init at the workspace root,
// commit, gc (packs refs and objects, leaving refs/ with empty directories only), checkpoint, then a fresh mount of
// the checkpointed tree must still be the same repository.
func TestWorkspaceGitRepositorySurvivesRemount(t *testing.T) {
	requireFuse(t)
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git not installed")
	}
	store := newFakeBlobStore()
	home := t.TempDir()
	// git must change into the mount itself (-C), never through cmd.Dir. This process serves the mount, and Go starts
	// a child with vfork: the forking thread stays in clone, where the runtime cannot stop it, until the child execs.
	// With cmd.Dir on the mount the child's chdir waits for a FUSE request this process answers; a garbage
	// collection starting in that window waits for the forking thread while the FUSE worker waits for the collection,
	// and the whole test binary freezes (guardFuse's timer included) until go test kills it. The daemon's tenant shell
	// avoids the same deadlock by starting at / (camelfs-cf-containerd/main.go, TestTenantShellStartsOutsideItsFuseMountUnderGC).
	git := func(dir string, args ...string) (string, error) {
		cmd := exec.Command(gitBin, append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", "-c", "safe.directory=*"}, args...)...)
		cmd.Dir = home
		cmd.Env = append(os.Environ(), "HOME="+home, "GIT_CONFIG_NOSYSTEM=1")
		out, err := cmd.CombinedOutput()
		return string(out), err
	}
	mount := func(manifest []TreeEntry) *MountSession {
		base := t.TempDir()
		sess, err := mountBest(context.Background(), manifest, store, filepath.Join(base, "state"), filepath.Join(base, "ws"), nil, MountOptions{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = sess.Close() })
		guardFuse(t, sess)
		return sess
	}
	checkpoint := func(sess *MountSession) []TreeEntry {
		r, err := sess.CollectDeltaChunk(CollectOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if r.HasMore || len(r.Delta.Deletes) != 0 {
			t.Fatalf("collect: hasMore=%v deletes=%v", r.HasMore, r.Delta.Deletes)
		}
		var m []TreeEntry
		for _, p := range r.Delta.Puts {
			m = append(m, TreeEntry{Path: p.Path, Type: "file", Mode: p.Mode & 0o777, Size: uint64(len(p.Data)), BlobHash: store.put(p.Data)})
		}
		return m
	}

	for _, gc := range []bool{false, true} {
		first := mount(nil)
		ws := first.MountDir
		if err := os.WriteFile(filepath.Join(ws, "a.txt"), []byte("hello\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		for _, args := range [][]string{{"init", "-q"}, {"add", "a.txt"}, {"commit", "-qm", "first"}} {
			if out, err := git(ws, args...); err != nil {
				t.Fatalf("git %v: %v\n%s", args, err, out)
			}
		}
		if gc {
			if out, err := git(ws, "gc", "-q"); err != nil {
				t.Fatalf("git gc: %v\n%s", err, out)
			}
		}
		want, err := git(ws, "rev-parse", "HEAD")
		if err != nil {
			t.Fatalf("rev-parse: %v\n%s", err, want)
		}
		manifest := checkpoint(first)

		second := mount(manifest)
		got, err := git(second.MountDir, "rev-parse", "HEAD")
		if err != nil || got != want {
			t.Fatalf("gc=%v: after remount rev-parse HEAD = %q, %v; want %q", gc, got, err, want)
		}
		if out, err := git(second.MountDir, "status", "--porcelain"); err != nil || out != "" {
			t.Fatalf("gc=%v: after remount git status = %q, %v; want clean", gc, out, err)
		}
	}
}
