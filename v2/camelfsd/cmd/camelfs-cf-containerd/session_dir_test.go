package main

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// prepareSessionDir without a mount: the outputs directory, the link, a remount replacing the link, and refusing to
// replace anything that is not a symlink.
func TestPrepareSessionDir(t *testing.T) {
	root := t.TempDir()
	ws := filepath.Join(root, "workspace")
	if err := os.MkdirAll(filepath.Join(ws, "mnt", "session", "uploads"), 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "mnt", "session")
	owner := tenantFileOwner()
	if err := prepareSessionDir(ws, link, owner, true, true); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(filepath.Join(ws, "mnt", "session", "outputs")); err != nil || !info.IsDir() {
		t.Fatalf("outputs dir: %v", err)
	}
	if target, err := os.Readlink(link); err != nil || target != filepath.Join(ws, "mnt", "session") {
		t.Fatalf("link: %q %v", target, err)
	}
	if err := os.WriteFile(filepath.Join(link, "outputs", "r.txt"), []byte("x"), 0o644); err != nil {
		t.Fatalf("write through the link: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(ws, "mnt", "session", "outputs", "r.txt")); err != nil || string(b) != "x" {
		t.Fatalf("file not in the workspace: %q %v", b, err)
	}
	// A remount replaces its own symlink.
	if err := prepareSessionDir(ws, link, owner, true, true); err != nil {
		t.Fatalf("remount: %v", err)
	}
	// Not a symlink: refused, never removed.
	other := filepath.Join(root, "other", "session")
	if err := os.MkdirAll(other, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := prepareSessionDir(ws, other, owner, true, true); err == nil || !strings.Contains(err.Error(), "not a symlink") {
		t.Fatalf("replaced a directory: %v", err)
	}
	// A file where a directory must be.
	ws2 := filepath.Join(root, "ws2")
	if err := os.MkdirAll(ws2, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws2, "mnt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := prepareSessionDir(ws2, filepath.Join(root, "l2"), owner, true, false); err == nil || !strings.Contains(err.Error(), "not a directory") {
		t.Fatalf("file in the way: %v", err)
	}
	// Read-only: the link only, no directory.
	ws3 := filepath.Join(root, "ws3")
	if err := os.MkdirAll(ws3, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := prepareSessionDir(ws3, filepath.Join(root, "l3"), owner, false, true); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(ws3, "mnt")); !os.IsNotExist(err) {
		t.Fatalf("read-only workspace got a directory: %v", err)
	}
}

// The daemon half of Claude Managed Agents' output path: a sessionDir mount echoes the policy, the tenant shell
// writes /mnt/session/outputs/ through the link (and reads it back through the /workspace link), the write is a workspace change at mnt/session/outputs/, the empty
// directory alone is not, and a retry cannot drop sessionDir from a live session.
func TestSessionDirDaemon(t *testing.T) {
	requireRootFuse(t)
	d := newDaemonServer(tenantReachableRoot(t))
	d.containerProcessScope = true
	linkRoot, err := os.MkdirTemp("/mnt", "camelfs-session-links-")
	if err != nil {
		t.Skipf("cannot create link root under /mnt: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(linkRoot) })
	if err := os.Chmod(linkRoot, 0o711); err != nil {
		t.Fatal(err)
	}
	d.sessionLinkPath = filepath.Join(linkRoot, "session")
	d.workspaceLinkPath = filepath.Join(linkRoot, "workspace")
	const vm = "vm_sd_1"
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}, "sessionDir": true})
	requireRootUsers(t, code, out)
	defer daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm})
	access, _ := out["access"].(map[string]any)
	if access["sessionDir"] != true || access["sessionLink"] != true || access["rootUsers"] != true {
		t.Fatalf("access echo: %v", out["access"])
	}
	if code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}}); code != http.StatusConflict || errCode(out) != "access_mismatch" {
		t.Errorf("remount without sessionDir: %d %v, want 409 access_mismatch", code, out)
	}
	code, out = daemonCall(t, d.handleCollectDelta, "/collect_delta", map[string]any{"vmId": vm, "twoPhase": true})
	if puts, _ := out["puts"].([]any); code != http.StatusOK || len(puts) != 0 {
		t.Errorf("the empty outputs directory is a change: %d %v", code, out)
	}
	sess, _ := d.getSession(vm)
	res, err := sess.shell.Exec(context.Background(), "printf 'report' > "+d.sessionLinkPath+"/outputs/r.txt && ls "+d.sessionLinkPath+"/outputs && id -u", "/workspace", nil, 30)
	if err != nil {
		t.Fatal(err)
	}
	if res.ExitCode != 0 || !strings.Contains(res.Stdout, "r.txt") || !strings.Contains(res.Stdout, "0") {
		t.Fatalf("tenant write through the link: exit %d stdout %q stderr %q", res.ExitCode, res.Stdout, res.Stderr)
	}
	if target, err := os.Readlink(d.workspaceLinkPath); err != nil || target != sess.mountDir {
		t.Errorf("workspace link: %q %v, want %q", target, err, sess.mountDir)
	}
	if res, err := sess.shell.Exec(context.Background(), "cat "+d.workspaceLinkPath+"/mnt/session/outputs/r.txt", "/workspace", nil, 30); err != nil || res.Stdout != "report" {
		t.Errorf("the output through the workspace link: %v %+v", err, res)
	}
	code, out = daemonCall(t, d.handleCollectDelta, "/collect_delta", map[string]any{"vmId": vm, "twoPhase": true})
	puts, _ := out["puts"].([]any)
	if code != http.StatusOK || len(puts) != 1 || puts[0].(map[string]any)["path"] != "mnt/session/outputs/r.txt" {
		t.Errorf("collect_delta: %d %v, want mnt/session/outputs/r.txt", code, out)
	}
}

// A shared daemon (no dedicated container) makes the outputs directory but never a container-global link.
func TestSessionDirSharedDaemonDoesNotLink(t *testing.T) {
	requireRootFuse(t)
	d := newDaemonServer(tenantReachableRoot(t))
	d.sessionLinkPath = filepath.Join(t.TempDir(), "session")
	d.workspaceLinkPath = filepath.Join(t.TempDir(), "workspace")
	const vm = "vm_sd_2"
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}, "sessionDir": true})
	if code != http.StatusOK {
		t.Fatalf("mount: %d %v", code, out)
	}
	defer daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm})
	access, _ := out["access"].(map[string]any)
	if access["sessionDir"] != true || access["sessionLink"] == true {
		t.Fatalf("access echo: %v", out["access"])
	}
	for _, p := range []string{d.sessionLinkPath, d.workspaceLinkPath} {
		if _, err := os.Lstat(p); !os.IsNotExist(err) {
			t.Fatalf("shared daemon linked %s: %v", p, err)
		}
	}
}
