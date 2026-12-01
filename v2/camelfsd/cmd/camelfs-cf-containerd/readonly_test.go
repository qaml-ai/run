package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func requireRootFuse(t *testing.T) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("needs root (kernel overlay mounts and a uid-1000 tenant shell)")
	}
	f, err := os.OpenFile("/dev/fuse", os.O_RDWR, 0)
	if err != nil {
		t.Skipf("FUSE unusable: %v", err)
	}
	_ = f.Close()
	if _, err := exec.LookPath("setpriv"); err != nil {
		t.Skip("setpriv not installed")
	}
}

// tenantReachableRoot is a data dir the uid-1000 shell can traverse (t.TempDir is 0700).
func tenantReachableRoot(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	for _, p := range []string{filepath.Dir(dir), dir} {
		if err := os.Chmod(p, 0o711); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func daemonCall(t *testing.T, h http.HandlerFunc, path string, body any) (int, map[string]any) {
	t.Helper()
	raw, _ := json.Marshal(body)
	rec := httptest.NewRecorder()
	h(rec, httptest.NewRequest(http.MethodPost, path, strings.NewReader(string(raw))))
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func errCode(out map[string]any) string {
	e, _ := out["error"].(map[string]any)
	s, _ := e["code"].(string)
	return s
}

// The daemon half of a read-only workspace: the mount is read-only for the tenant shell,
// HOME moves to a scratch directory, the checkpoint and the Worker's live writes are refused,
// and a retried mount cannot change the policy of a live session.
func TestReadOnlyWorkspaceDaemon(t *testing.T) {
	requireRootFuse(t)
	d := newDaemonServer(tenantReachableRoot(t))
	const vm = "vm_ro_1"
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}, "readOnly": true})
	if code != http.StatusOK {
		t.Fatalf("mount: %d %v", code, out)
	}
	defer daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm})
	if mode, _ := out["fsMode"].(string); !strings.HasPrefix(mode, "rofuse_kernel_overlay") {
		t.Skipf("kernel overlay unavailable (mode %q)", mode)
	}

	if code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}}); code != http.StatusConflict || errCode(out) != "access_mismatch" {
		t.Errorf("remount writable: %d %v, want 409 access_mismatch", code, out)
	}
	if code, out := daemonCall(t, d.handleApplyOps, "/apply_ops", map[string]any{"vmId": vm, "ops": []any{map[string]any{"kind": "put", "path": "a.txt", "base64": "eA=="}}}); code != http.StatusForbidden || errCode(out) != "workspace_read_only" {
		t.Errorf("apply_ops: %d %v, want 403 workspace_read_only", code, out)
	}
	if code, out := daemonCall(t, d.handleCollectDelta, "/collect_delta", map[string]any{"vmId": vm, "twoPhase": true}); code != http.StatusConflict || errCode(out) != "workspace_read_only" {
		t.Errorf("collect_delta: %d %v, want 409 workspace_read_only", code, out)
	}

	sess, _ := d.getSession(vm)
	run := func(cmd string) *execResp {
		t.Helper()
		res, err := sess.shell.Exec(context.Background(), cmd, "/workspace", nil, 30)
		if err != nil {
			t.Fatalf("exec %q: %v", cmd, err)
		}
		return res
	}
	for _, cmd := range []string{
		"echo x > file",
		"mkdir d",
		"mount -o remount,rw .",
		"umount .",
	} {
		if res := run(cmd); res.ExitCode == 0 {
			t.Errorf("%q succeeded in a read-only workspace", cmd)
		}
	}
	if res := run("touch \"$HOME/ok\" && echo \"$HOME\" && id -u"); res.ExitCode != 0 || !strings.Contains(res.Stdout, "/home") || !strings.Contains(res.Stdout, "1000") {
		t.Errorf("scratch HOME: exit %d stdout %q stderr %q", res.ExitCode, res.Stdout, res.Stderr)
	}
	if res := run("echo x > /tmp/ro-test-$$ && rm /tmp/ro-test-$$"); res.ExitCode != 0 {
		t.Errorf("/tmp not writable: %q", res.Stderr)
	}
	if res := run("ls -A"); strings.TrimSpace(res.Stdout) != "" {
		t.Errorf("workspace changed: %q", res.Stdout)
	}
}

func TestReadOnlyPathDaemon(t *testing.T) {
	requireRootFuse(t)
	d := newDaemonServer(tenantReachableRoot(t))
	const vm = "vm_rop_1"
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}, "readOnlyPaths": []string{"/workspace/ref"}})
	if code != http.StatusOK {
		t.Fatalf("mount: %d %v", code, out)
	}
	defer daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm})
	if mode, _ := out["fsMode"].(string); !strings.HasPrefix(mode, "rofuse_kernel_overlay") {
		t.Skipf("kernel overlay unavailable (mode %q)", mode)
	}
	sess, _ := d.getSession(vm)
	res, err := sess.shell.Exec(context.Background(), "echo x > ref/a; echo rc=$?; echo y > scratch.txt; echo rc=$?; echo \"$HOME\"", "/workspace", nil, 30)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(res.Stdout, "rc=1\nrc=0\n") || !strings.Contains(res.Stderr, "Read-only file system") {
		t.Errorf("stdout %q stderr %q", res.Stdout, res.Stderr)
	}
	if strings.Contains(res.Stdout, "/home") {
		t.Errorf("HOME moved although the workspace root is writable: %q", res.Stdout)
	}
	code, out = daemonCall(t, d.handleCollectDelta, "/collect_delta", map[string]any{"vmId": vm, "twoPhase": true})
	puts, _ := out["puts"].([]any)
	if code != http.StatusOK || len(puts) != 1 || puts[0].(map[string]any)["path"] != "scratch.txt" {
		t.Errorf("collect_delta: %d %v, want only scratch.txt", code, out)
	}
	if code, out := daemonCall(t, d.handleApplyOps, "/apply_ops", map[string]any{"vmId": vm, "ops": []any{map[string]any{"kind": "put", "path": "ref/b", "base64": "eA=="}}}); code != http.StatusForbidden {
		t.Errorf("apply_ops under ref: %d %v, want 403", code, out)
	}
}
