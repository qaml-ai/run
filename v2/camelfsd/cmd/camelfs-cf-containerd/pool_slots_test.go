package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func TestPoolEndpointsRequireAuth(t *testing.T) {
	d := newDaemonServer(t.TempDir())
	const token = "pool-daemon-control-secret-at-least-32-bytes"
	h := d.handler(token)
	for _, endpoint := range []string{
		"POST /pool/init",
		"POST /pool/exec",
		"POST /pool/release_slot",
		"POST /pool/unmount",
		"GET /pool/stats?vmId=vm_test",
	} {
		method, path, _ := strings.Cut(endpoint, " ")
		for _, presented := range []string{"", "wrong-token", token[:len(token)-1] + "x"} {
			r := httptest.NewRequest(method, path, strings.NewReader("{}"))
			r.Header.Set("X-Camelfs-Daemon-Token", presented)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != http.StatusUnauthorized {
				t.Fatalf("%s returned %d without valid auth token", endpoint, w.Code)
			}
		}
	}
}

func TestPoolSlotCredentialsAndEnvIsolation(t *testing.T) {
	t.Setenv("CAMELFS_DAEMON_TOKEN", "must-never-leak-to-slot")
	t.Setenv("HOST_DAEMON_SECRET", "must-never-leak-to-slot")

	cred0 := slotCredential(0)
	cred1 := slotCredential(1)
	if cred0.Uid != 2000 || cred0.Gid != 2000 || len(cred0.Groups) != 0 {
		t.Fatalf("unexpected slot 0 credential: %+v", cred0)
	}
	if cred1.Uid != 2001 || cred1.Gid != 2001 || len(cred1.Groups) != 0 {
		t.Fatalf("unexpected slot 1 credential: %+v", cred1)
	}
	if cred0.Uid == cred1.Uid || cred0.Uid == 0 || cred0.Uid == 1000 {
		t.Fatalf("slot credentials must be distinct non-root/non-1000 UIDs: %+v %+v", cred0, cred1)
	}

	cmd := exec.Command("bash", "--noprofile", "--norc", "-c", "true")
	configureSlotCommand(
		cmd,
		2,
		"slot_abc",
		"/slots/s2/home",
		"/slots/s2/tmp",
		"/slots/s2/cache",
		map[string]string{"INIT_VAR": "1", "CAMELFS_DAEMON_TOKEN": "blocked"},
		map[string]string{"REQ_VAR": "2", "CAMELFS_DAEMON_TOKEN": "blocked2"},
		true,
		true,
	)
	if cmd.SysProcAttr == nil || !cmd.SysProcAttr.Setpgid {
		t.Fatal("expected Setpgid=true on slot command")
	}
	if cmd.SysProcAttr.Credential == nil || cmd.SysProcAttr.Credential.Uid != 2002 || cmd.SysProcAttr.Credential.Gid != 2002 {
		t.Fatalf("unexpected credential on root slot command: %+v", cmd.SysProcAttr.Credential)
	}
	if cmd.SysProcAttr.Cloneflags&syscall.CLONE_NEWIPC == 0 {
		t.Fatal("expected CLONE_NEWIPC when root with ipcNS=true")
	}
	joined := strings.Join(cmd.Env, "\n")
	if strings.Contains(joined, "CAMELFS_DAEMON_TOKEN") || strings.Contains(joined, "HOST_DAEMON_SECRET") {
		t.Fatalf("daemon secret leaked into slot env: %s", joined)
	}
	for _, want := range []string{
		"HOME=/slots/s2/home",
		"TMPDIR=/slots/s2/tmp",
		"XDG_CACHE_HOME=/slots/s2/cache",
		"CAMELRUN_SLOT_ID=slot_abc",
		"INIT_VAR=1",
		"REQ_VAR=2",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("slot env missing %q", want)
		}
	}

	workDir := t.TempDir()
	if got, err := resolveSlotCwd(workDir, ""); err != nil || got != workDir {
		t.Fatalf("empty cwd: got %q, %v", got, err)
	}
	if got, err := resolveSlotCwd(workDir, "/workspace"); err != nil || got != workDir {
		t.Fatalf("/workspace cwd: got %q, %v", got, err)
	}
	if got, err := resolveSlotCwd(workDir, "/workspace/sub/dir"); err != nil || got != filepath.Join(workDir, "sub", "dir") {
		t.Fatalf("/workspace/sub/dir cwd: got %q, %v", got, err)
	}
	for _, bad := range []string{"/workspace/../s1/work", "/workspace/../../etc", "/etc", "../s1/work"} {
		if got, err := resolveSlotCwd(workDir, bad); err == nil {
			t.Fatalf("expected error for escaping cwd %q, got %q", bad, got)
		}
	}
}

func TestPoolSlotIsolation(t *testing.T) {
	t.Setenv("CAMELFS_DAEMON_TOKEN", "pool-secret-must-not-appear")
	d := newDaemonServer(tenantReachableRoot(t))
	const vmID = "vm_pool_iso_1"

	code, out := daemonCall(t, d.handlePoolInit, "/pool/init", map[string]any{
		"vmId":     vmID,
		"maxSlots": 4,
	})
	if code != http.StatusOK {
		t.Fatalf("pool init: %d %v", code, out)
	}
	defer daemonCall(t, d.handlePoolUnmount, "/pool/unmount", map[string]any{"vmId": vmID})

	// Agent A runs in slot 0, writes secrets to workdir, HOME, and TMPDIR.
	code, outA := daemonCall(t, d.handlePoolExec, "/pool/exec", map[string]any{
		"vmId":      vmID,
		"slotIndex": 0,
		"slotId":    "slot_agent_a",
		"env":       map[string]string{"AGENT_SECRET": "top-secret-alpha"},
		"command":   `printf 'alpha-work' > secret.txt && printf 'alpha-home' > "$HOME/h.txt" && printf 'alpha-tmp' > "$TMPDIR/t.txt" && pwd`,
		"timeoutS":  15,
	})
	if code != http.StatusOK || int(outA["exitCode"].(float64)) != 0 {
		t.Fatalf("slot A exec failed: %d %v", code, outA)
	}
	slotAWorkDir := strings.TrimSpace(outA["stdout"].(string))

	pool, ok := d.getPool(vmID)
	if !ok {
		t.Fatal("expected pool session to exist")
	}
	// Verify parent slotsDir is 0711 (non-listable) and slot 0 directories are 0700.
	if info, err := os.Stat(pool.slotsDir); err != nil || info.Mode().Perm() != 0o711 {
		t.Fatalf("slotsDir perm = %v (err %v), want 0711", info.Mode().Perm(), err)
	}
	slot0 := pool.getOrCreateSlotHandle(0)
	for _, dir := range []string{slot0.rootDir, slot0.workDir, slot0.homeDir, slot0.tmpDir, slot0.cacheDir} {
		info, err := os.Stat(dir)
		if err != nil || info.Mode().Perm() != 0o700 {
			t.Fatalf("slot dir %s perm = %v (err %v), want 0700", dir, info.Mode().Perm(), err)
		}
	}

	// Agent B runs in slot 1: must NOT see Agent A's files, env vars, or daemon token, and must have NoNewPrivs=1.
	probeB := fmt.Sprintf(`
set -eu
test ! -e secret.txt
test ! -e "$HOME/h.txt"
test ! -e "$TMPDIR/t.txt"
test -z "${AGENT_SECRET:-}"
test -z "${CAMELFS_DAEMON_TOKEN:-}"
nnp=$(awk '/^NoNewPrivs:/ { print $2 }' /proc/self/status)
test "$nnp" = "1"
echo "isolated-ok"
`)
	code, outB := daemonCall(t, d.handlePoolExec, "/pool/exec", map[string]any{
		"vmId":      vmID,
		"slotIndex": 1,
		"slotId":    "slot_agent_b",
		"command":   probeB,
		"timeoutS":  15,
	})
	if code != http.StatusOK || int(outB["exitCode"].(float64)) != 0 || !strings.Contains(outB["stdout"].(string), "isolated-ok") {
		t.Fatalf("slot B isolation probe failed: %d %v", code, outB)
	}

	// Attempting to traverse cwd out of slot 1 into slot 0 must be rejected by the daemon.
	code, outEsc := daemonCall(t, d.handlePoolExec, "/pool/exec", map[string]any{
		"vmId":      vmID,
		"slotIndex": 1,
		"slotId":    "slot_agent_b",
		"cwd":       "/workspace/../s0/work",
		"command":   "cat secret.txt",
		"timeoutS":  15,
	})
	if code != http.StatusBadRequest || errCode(outEsc) != "invalid_request" {
		t.Fatalf("expected 400 invalid_request for cwd escape, got %d %v", code, outEsc)
	}

	// When running as root (production container & root tests), kernel DAC strictly enforces UID 2001 cannot read UID 2000's slot dir.
	if os.Geteuid() == 0 {
		code, outRead := daemonCall(t, d.handlePoolExec, "/pool/exec", map[string]any{
			"vmId":      vmID,
			"slotIndex": 1,
			"slotId":    "slot_agent_b",
			"command":   fmt.Sprintf("cat %q/secret.txt", slotAWorkDir),
			"timeoutS":  15,
		})
		if code != http.StatusOK {
			t.Fatalf("cross-slot read attempt HTTP %d %v", code, outRead)
		}
		if int(outRead["exitCode"].(float64)) == 0 || strings.Contains(outRead["stdout"].(string), "alpha-work") {
			t.Fatalf("SECURITY FAILURE: slot B read slot A's secret file! %v", outRead)
		}
		code, outLs := daemonCall(t, d.handlePoolExec, "/pool/exec", map[string]any{
			"vmId":      vmID,
			"slotIndex": 1,
			"slotId":    "slot_agent_b",
			"command":   fmt.Sprintf("ls %q", pool.slotsDir),
			"timeoutS":  15,
		})
		if code != http.StatusOK || int(outLs["exitCode"].(float64)) == 0 {
			t.Fatalf("SECURITY FAILURE: slot B listed slotsDir! %d %v", code, outLs)
		}
	}

	// Slot reuse with the SAME slotId preserves workspace files for the same agent.
	code, outSame := daemonCall(t, d.handlePoolExec, "/pool/exec", map[string]any{
		"vmId":      vmID,
		"slotIndex": 0,
		"slotId":    "slot_agent_a",
		"command":   "cat secret.txt",
		"timeoutS":  15,
	})
	if code != http.StatusOK || outSame["stdout"].(string) != "alpha-work" {
		t.Fatalf("same slotId did not preserve workspace: %d %v", code, outSame)
	}

	// Reassigning slot 0 to a NEW slotId wipes the previous agent's files completely.
	code, outReassigned := daemonCall(t, d.handlePoolExec, "/pool/exec", map[string]any{
		"vmId":      vmID,
		"slotIndex": 0,
		"slotId":    "slot_agent_c",
		"command":   `test ! -e secret.txt && test ! -e "$HOME/h.txt" && test ! -e "$TMPDIR/t.txt" && echo clean`,
		"timeoutS":  15,
	})
	if code != http.StatusOK || int(outReassigned["exitCode"].(float64)) != 0 || strings.TrimSpace(outReassigned["stdout"].(string)) != "clean" {
		t.Fatalf("reassigned slot did not wipe previous agent files: %d %v", code, outReassigned)
	}
}

func TestPoolConcurrentExecOverlap(t *testing.T) {
	d := newDaemonServer(tenantReachableRoot(t))
	const vmID = "vm_pool_parallel_8"
	const nSlots = 8

	code, out := daemonCall(t, d.handlePoolInit, "/pool/init", map[string]any{
		"vmId":     vmID,
		"maxSlots": nSlots,
	})
	if code != http.StatusOK {
		t.Fatalf("pool init: %d %v", code, out)
	}
	defer daemonCall(t, d.handlePoolUnmount, "/pool/unmount", map[string]any{"vmId": vmID})

	type slotRes struct {
		idx  int
		code int
		out  map[string]any
	}
	results := make([]slotRes, nSlots)
	var wg sync.WaitGroup
	start := time.Now()
	for i := 0; i < nSlots; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			c, o := daemonCall(t, d.handlePoolExec, "/pool/exec", map[string]any{
				"vmId":      vmID,
				"slotIndex": idx,
				"slotId":    fmt.Sprintf("slot_p_%d", idx),
				"env":       map[string]string{"SLOT_TAG": fmt.Sprintf("tag-%d", idx)},
				"command":   `sleep 1 && echo "done-$SLOT_TAG"`,
				"timeoutS":  15,
			})
			results[idx] = slotRes{idx: idx, code: c, out: o}
		}(i)
	}
	wg.Wait()
	elapsed := time.Since(start)

	for _, r := range results {
		if r.code != http.StatusOK {
			t.Fatalf("slot %d HTTP %d: %v", r.idx, r.code, r.out)
		}
		if int(r.out["exitCode"].(float64)) != 0 {
			t.Fatalf("slot %d exitCode=%v stderr=%v", r.idx, r.out["exitCode"], r.out["stderr"])
		}
		want := fmt.Sprintf("done-tag-%d\n", r.idx)
		if got, _ := r.out["stdout"].(string); got != want {
			t.Fatalf("slot %d stdout=%q, want %q", r.idx, got, want)
		}
	}
	if elapsed >= 2500*time.Millisecond {
		t.Fatalf("8 concurrent sleep 1 execs took %v (want < 2.5s; execs did not overlap)", elapsed)
	}
}

func TestPoolAndSingleHolderMutuallyExclusive(t *testing.T) {
	d := newDaemonServer(tenantReachableRoot(t))
	const vmID = "vm_pool_excl_1"

	code, out := daemonCall(t, d.handlePoolInit, "/pool/init", map[string]any{
		"vmId":     vmID,
		"maxSlots": 4,
	})
	if code != http.StatusOK {
		t.Fatalf("pool init: %d %v", code, out)
	}
	// Idempotent retry on same vmId succeeds.
	code, out = daemonCall(t, d.handlePoolInit, "/pool/init", map[string]any{
		"vmId":     vmID,
		"maxSlots": 4,
	})
	if code != http.StatusOK {
		t.Fatalf("pool init retry: %d %v", code, out)
	}
	// Different vmId is refused with 409 container_occupied.
	code, out = daemonCall(t, d.handlePoolInit, "/pool/init", map[string]any{
		"vmId":     "vm_pool_other",
		"maxSlots": 4,
	})
	if code != http.StatusConflict || errCode(out) != "container_occupied" {
		t.Fatalf("second pool vmId: %d %v, want 409 container_occupied", code, out)
	}
	// Single-holder /mount is refused while pool is active.
	code, out = daemonCall(t, d.handleMount, "/mount", map[string]any{
		"vmId": "vm_single_1",
		"tree": []any{},
	})
	if code != http.StatusConflict || errCode(out) != "container_occupied" {
		t.Fatalf("mount on pooled container: %d %v, want 409 container_occupied", code, out)
	}

	// Unmount tears down pool; subsequent /pool/exec returns 410 vm_lost.
	code, _ = daemonCall(t, d.handlePoolUnmount, "/pool/unmount", map[string]any{"vmId": vmID})
	if code != http.StatusOK {
		t.Fatalf("pool unmount: %d", code)
	}
	code, out = daemonCall(t, d.handlePoolExec, "/pool/exec", map[string]any{
		"vmId":      vmID,
		"slotIndex": 0,
		"slotId":    "slot_0",
		"command":   "echo hi",
	})
	if code != http.StatusGone || errCode(out) != "vm_lost" {
		t.Fatalf("exec after unmount: %d %v, want 410 vm_lost", code, out)
	}
}

func TestPoolSlotTimeout(t *testing.T) {
	d := newDaemonServer(tenantReachableRoot(t))
	const vmID = "vm_pool_timeout"

	code, out := daemonCall(t, d.handlePoolInit, "/pool/init", map[string]any{
		"vmId":     vmID,
		"maxSlots": 2,
	})
	if code != http.StatusOK {
		t.Fatalf("pool init: %d %v", code, out)
	}
	defer daemonCall(t, d.handlePoolUnmount, "/pool/unmount", map[string]any{"vmId": vmID})

	start := time.Now()
	code, out = daemonCall(t, d.handlePoolExec, "/pool/exec", map[string]any{
		"vmId":      vmID,
		"slotIndex": 0,
		"slotId":    "slot_to",
		"command":   "sleep 30",
		"timeoutS":  1,
	})
	elapsed := time.Since(start)
	if code != http.StatusOK {
		t.Fatalf("timeout exec HTTP %d %v", code, out)
	}
	if timedOut, _ := out["timedOut"].(bool); !timedOut || int(out["exitCode"].(float64)) != 124 {
		t.Fatalf("expected timedOut=true exitCode=124, got %v", out)
	}
	if elapsed > 4*time.Second {
		t.Fatalf("timeout took too long: %v", elapsed)
	}
}
