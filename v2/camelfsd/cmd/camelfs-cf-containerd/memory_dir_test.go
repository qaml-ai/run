package main

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// prepareMemoryDir without a mount: the directory and the link, a remount replacing the link, refusing to replace
// anything that is not a symlink, and a read-only workspace getting the link only.
func TestPrepareMemoryDir(t *testing.T) {
	root := t.TempDir()
	ws := filepath.Join(root, "workspace")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "mnt", "memory")
	owner := tenantFileOwner()
	if err := prepareMemoryDir(ws, link, owner, true); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(filepath.Join(ws, "mnt", "memory")); err != nil || !info.IsDir() {
		t.Fatalf("memory dir: %v", err)
	}
	if target, err := os.Readlink(link); err != nil || target != filepath.Join(ws, "mnt", "memory") {
		t.Fatalf("link: %q %v", target, err)
	}
	if err := os.MkdirAll(filepath.Join(link, "notes"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(link, "notes", "a.md"), []byte("x"), 0o644); err != nil {
		t.Fatalf("write through the link: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(ws, "mnt", "memory", "notes", "a.md")); err != nil || string(b) != "x" {
		t.Fatalf("file not in the workspace: %q %v", b, err)
	}
	if err := prepareMemoryDir(ws, link, owner, true); err != nil {
		t.Fatalf("remount: %v", err)
	}
	other := filepath.Join(root, "other", "memory")
	if err := os.MkdirAll(other, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := prepareMemoryDir(ws, other, owner, true); err == nil || !strings.Contains(err.Error(), "not a symlink") {
		t.Fatalf("replaced a directory: %v", err)
	}
	ws3 := filepath.Join(root, "ws3")
	if err := os.MkdirAll(ws3, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := prepareMemoryDir(ws3, filepath.Join(root, "l3"), owner, false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(ws3, "mnt")); !os.IsNotExist(err) {
		t.Fatalf("read-only workspace got a directory: %v", err)
	}
}

// The daemon half of Managed Agents' memory store paths: a memoryDir mount echoes it, the tenant shell reads and
// writes a read_write store through /mnt/memory/<slug>/, a read_only store's directory stays read-only through the
// link, only the read_write write is a workspace change, the tenant cannot replace the link, and a retry cannot drop
// memoryDir from a live session.
func TestMemoryDirDaemon(t *testing.T) {
	requireRootFuse(t)
	d := newDaemonServer(tenantReachableRoot(t))
	d.containerProcessScope = true
	linkRoot, err := os.MkdirTemp("/mnt", "camelfs-memory-links-")
	if err != nil {
		t.Skipf("cannot create link root under /mnt: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(linkRoot) })
	if err := os.Chmod(linkRoot, 0o711); err != nil {
		t.Fatal(err)
	}
	d.sessionLinkPath = filepath.Join(linkRoot, "session")
	d.memoryLinkPath = filepath.Join(linkRoot, "memory")
	d.workspaceLinkPath = filepath.Join(linkRoot, "workspace")
	const vm = "vm_md_1"
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{
		"vmId": vm, "tree": []any{}, "sessionDir": true, "memoryDir": true, "readOnlyPaths": []string{"mnt/memory/ref"},
	})
	requireRootUsers(t, code, out)
	defer daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm})
	if mode, _ := out["fsMode"].(string); !strings.HasPrefix(mode, "rofuse_kernel_overlay") {
		t.Skipf("kernel overlay unavailable (mode %q)", mode)
	}
	access, _ := out["access"].(map[string]any)
	if access["memoryDir"] != true || access["sessionDir"] != true || access["rootUsers"] != true {
		t.Fatalf("access echo: %v", out["access"])
	}
	for _, retry := range []map[string]any{
		{"vmId": vm, "tree": []any{}, "sessionDir": true, "readOnlyPaths": []string{"mnt/memory/ref"}},
		{"vmId": vm, "tree": []any{}, "sessionDir": true, "memoryDir": true},
	} {
		if code, out := daemonCall(t, d.handleMount, "/mount", retry); code != http.StatusConflict || errCode(out) != "access_mismatch" {
			t.Errorf("remount %v: %d %v, want 409 access_mismatch", retry, code, out)
		}
	}
	sess, _ := d.getSession(vm)
	if target, err := os.Readlink(d.memoryLinkPath); err != nil || target != filepath.Join(sess.mountDir, "mnt", "memory") {
		t.Fatalf("memory link: %q %v", target, err)
	}
	run := func(cmd string) *execResp {
		t.Helper()
		res, err := sess.shell.Exec(context.Background(), cmd, "/workspace", nil, 30)
		if err != nil {
			t.Fatalf("exec %q: %v", cmd, err)
		}
		return res
	}
	m := d.memoryLinkPath
	if res := run("mkdir -p " + m + "/notes && printf 'tabs' > " + m + "/notes/prefs.md && cat " + m + "/notes/prefs.md && id -u"); res.ExitCode != 0 || !strings.Contains(res.Stdout, "tabs") || !strings.Contains(res.Stdout, "0") {
		t.Fatalf("tenant write through the link: exit %d stdout %q stderr %q", res.ExitCode, res.Stdout, res.Stderr)
	}
	if res := run("printf x > " + m + "/ref/guide.md"); res.ExitCode == 0 || !strings.Contains(res.Stderr, "Read-only file system") {
		t.Errorf("read_only store written through the link: exit %d stderr %q", res.ExitCode, res.Stderr)
	}
	// In root-in-userns mode, changes under /mnt stay in the VM's overlay upper layer and never touch the container's link.
	_ = run("ln -sfn /tmp " + m + " && rm -f " + m)
	if target, err := os.Readlink(m); err != nil || target != filepath.Join(sess.mountDir, "mnt", "memory") {
		t.Errorf("memory link changed: %q %v", target, err)
	}
	code, out = daemonCall(t, d.handleCollectDelta, "/collect_delta", map[string]any{"vmId": vm, "twoPhase": true})
	puts, _ := out["puts"].([]any)
	if code != http.StatusOK || len(puts) != 1 || puts[0].(map[string]any)["path"] != "mnt/memory/notes/prefs.md" {
		t.Errorf("collect_delta: %d %v, want only mnt/memory/notes/prefs.md", code, out)
	}
}

// A mount without memoryDir never links /mnt/memory, and a shared daemon (no dedicated container) refuses memoryDir
// rather than mount without the link.
func TestMemoryDirOnlyWhenAskedAndDedicated(t *testing.T) {
	requireRootFuse(t)
	d := newDaemonServer(tenantReachableRoot(t))
	d.containerProcessScope = true
	linkRoot := tenantReachableRoot(t)
	d.sessionLinkPath = filepath.Join(linkRoot, "session")
	d.memoryLinkPath = filepath.Join(linkRoot, "memory")
	d.workspaceLinkPath = filepath.Join(linkRoot, "workspace")
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": "vm_md_2", "tree": []any{}, "sessionDir": true})
	requireRootUsers(t, code, out)
	access, _ := out["access"].(map[string]any)
	if _, ok := access["memoryDir"]; ok {
		t.Errorf("memoryDir echoed for a mount without it: %v", access)
	}
	if _, err := os.Lstat(d.memoryLinkPath); !os.IsNotExist(err) {
		t.Errorf("/mnt/memory linked without memoryDir: %v", err)
	}
	daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": "vm_md_2"})

	shared := newDaemonServer(tenantReachableRoot(t))
	shared.memoryLinkPath = filepath.Join(t.TempDir(), "memory")
	code, out = daemonCall(t, shared.handleMount, "/mount", map[string]any{"vmId": "vm_md_3", "tree": []any{}, "memoryDir": true})
	if code != http.StatusConflict || errCode(out) != "memory_dir_unsupported" {
		t.Fatalf("shared daemon memoryDir: %d %v, want 409 memory_dir_unsupported", code, out)
	}
	if _, err := os.Lstat(shared.memoryLinkPath); !os.IsNotExist(err) {
		t.Fatalf("shared daemon linked %s: %v", shared.memoryLinkPath, err)
	}
	if _, ok := shared.getSession("vm_md_3"); ok {
		t.Fatal("a refused mount left a session")
	}
}
