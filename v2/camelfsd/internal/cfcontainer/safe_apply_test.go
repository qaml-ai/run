package cfcontainer

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestOverlayApplyRejectsSymlinkTraversal(t *testing.T) {
	for _, targetKind := range []string{"absolute", "relative"} {
		for _, operation := range []string{"put-parent", "put-final", "move-parent", "move-source", "delete-parent"} {
			t.Run(targetKind+"/"+operation, func(t *testing.T) {
				sess, dir := overlayDirSession(t)
				outside := t.TempDir()
				secret := filepath.Join(outside, "secret")
				if err := os.WriteFile(secret, []byte("outside unchanged"), 0o644); err != nil {
					t.Fatal(err)
				}
				target := outside
				if targetKind == "relative" {
					var err error
					target, err = filepath.Rel(dir, outside)
					if err != nil {
						t.Fatal(err)
					}
				}
				if operation == "put-final" || operation == "move-source" {
					target = filepath.Join(target, "secret")
				}
				if err := os.Symlink(target, filepath.Join(dir, "link")); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, "owned"), []byte("owned"), 0o644); err != nil {
					t.Fatal(err)
				}
				op := LiveOp{Kind: "put", Path: "link/secret", Data: []byte("overwritten")}
				switch operation {
				case "put-final":
					op.Path = "link"
				case "move-parent":
					op = LiveOp{Kind: "move", From: "owned", Path: "link/secret"}
				case "move-source":
					op = LiveOp{Kind: "move", From: "link", Path: "moved"}
				case "delete-parent":
					op = LiveOp{Kind: "delete", Path: "link/secret"}
				}
				if err := sess.ApplyOps([]LiveOp{op}); err == nil {
					t.Fatal("symlink traversal accepted")
				}
				got, err := os.ReadFile(secret)
				if err != nil || string(got) != "outside unchanged" {
					t.Fatalf("outside file changed: %q, %v", got, err)
				}
			})
		}
	}
}

func TestOverlayApplyReplacesHardlinkWithoutWritingTarget(t *testing.T) {
	sess, dir := overlayDirSession(t)
	outside := filepath.Join(t.TempDir(), "secret")
	if err := os.WriteFile(outside, []byte("outside unchanged"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(outside, filepath.Join(dir, "hardlink")); err != nil {
		t.Fatal(err)
	}
	if err := sess.ApplyOps([]LiveOp{{Kind: "put", Path: "hardlink", Data: []byte("owned")}}); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(outside)
	if err != nil || string(got) != "outside unchanged" {
		t.Fatalf("hardlink target changed: %q, %v", got, err)
	}
	got, err = os.ReadFile(filepath.Join(dir, "hardlink"))
	if err != nil || string(got) != "owned" {
		t.Fatalf("replacement content: %q, %v", got, err)
	}
}

func TestOverlayApplyOwnedFilesAndNestedMutations(t *testing.T) {
	sess, dir := overlayDirSession(t)
	sess.Server = &CowFuseServer{uid: uint32(os.Getuid()), gid: uint32(os.Getgid())}
	if err := sess.ApplyOps([]LiveOp{{Kind: "put", Path: "nested/file", Mode: 0o755, Data: []byte("owned")}}); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"nested", "nested/file"} {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		st := info.Sys().(*syscall.Stat_t)
		if st.Uid != uint32(os.Getuid()) || st.Gid != uint32(os.Getgid()) {
			t.Fatalf("wrong owner for %s: %d:%d", name, st.Uid, st.Gid)
		}
	}
	if err := sess.ApplyOps([]LiveOp{{Kind: "move", From: "nested/file", Path: "other/moved"}}); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(dir, "other/moved"))
	if err != nil || string(got) != "owned" {
		t.Fatalf("move content: %q, %v", got, err)
	}
	if err := sess.ApplyOps([]LiveOp{{Kind: "delete", Path: "other"}, {Kind: "delete", Path: "missing/child"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "other")); !os.IsNotExist(err) {
		t.Fatalf("delete left directory: %v", err)
	}
}

func TestOverlayApplyRejectsParentAndAbsolutePaths(t *testing.T) {
	for _, name := range []string{"../outside", "nested/../../outside", "/tmp/outside", ".", ""} {
		t.Run(name, func(t *testing.T) {
			sess, _ := overlayDirSession(t)
			if err := sess.ApplyOps([]LiveOp{{Kind: "put", Path: name, Data: []byte("no")}}); err == nil {
				t.Fatal("unsafe path accepted")
			}
		})
	}
}

func TestManifestUsesTenantOwner(t *testing.T) {
	owner := FileOwner{UID: 1000, GID: 1000}
	s, err := NewCowFuseServerWithConfig([]TreeEntry{{Path: "nested/file", Type: "file", Mode: 0o644}}, nil, t.TempDir(), MountConfig{Owner: &owner})
	if err != nil {
		t.Fatal(err)
	}
	for _, node := range s.nodes {
		if node.uid != owner.UID || node.gid != owner.GID {
			t.Fatal("manifest node is not tenant owned")
		}
	}
}
