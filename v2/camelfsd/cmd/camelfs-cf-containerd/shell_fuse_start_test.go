package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/cfcontainer"
)

const shellStartHelperEnv = "CAMELFS_TEST_SHELL_START_HELPER"

// The tenant shell must never start inside the daemon's own FUSE mount. Go starts a child with
// vfork (CLONE_VFORK|CLONE_VM): the forking thread is held in clone, unpreemptible, until the child
// execs. A child that changed into the workspace first waited for a FUSE GETATTR that this
// process serves; a garbage collection starting then could never stop the forking thread, the FUSE
// worker that read the GETATTR could not get back from its syscall during the stop, and the daemon
// hung for good (every /exec after it too, and the stuck child kept the /dev/fuse fd open, so not
// even killing the daemon ended the request). CI hit it as a /exec that never answered.
//
// The loop runs in a child test process: a deadlocked runtime cannot run its own test timeout.
func TestTenantShellStartsOutsideItsFuseMountUnderGC(t *testing.T) {
	if os.Getenv(shellStartHelperEnv) != "" {
		shellStartUnderGC(t)
		return
	}
	requireUsableFuse(t)
	root := tenantReachableRoot(t)
	// A deadlocked helper leaves its mount behind; detach it so the temp dir can go.
	t.Cleanup(func() { detachMount(filepath.Join(root, "workspace")) })
	// Room for the helper's retried starts (3 × 20 s) on top of its usual second; a deadlocked
	// helper never finishes, however long this is.
	const deadline = 150 * time.Second
	ctx, cancel := context.WithTimeout(context.Background(), deadline)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestTenantShellStartsOutsideItsFuseMountUnderGC$", "-test.v")
	cmd.Env = append(os.Environ(), shellStartHelperEnv+"="+root)
	// On the deadline kill the helper's whole tree by PID: a shell stuck in the FUSE mount is in
	// its own process group and keeps the output pipe and /dev/fuse open.
	cmd.Cancel = func() error { killTree(cmd.Process.Pid); return nil }
	cmd.WaitDelay = 5 * time.Second
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		t.Fatalf("starting tenant shells in a FUSE workspace under GC did not finish within %s (deadlock):\n%s", deadline, tail(out))
	}
	if err != nil {
		t.Fatalf("helper failed: %v\n%s", err, tail(out))
	}
}

func shellStartUnderGC(t *testing.T) {
	root := os.Getenv(shellStartHelperEnv)
	mountDir := filepath.Join(root, "workspace")
	owner := tenantFileOwner()
	// The unprivileged mode (CacheTTLSec 0): the kernel asks the daemon for the workspace's
	// attributes on every path walk, so a chdir into it always waits for this process.
	sess, err := cfcontainer.MountWithConfig(context.Background(), []cfcontainer.TreeEntry{}, cfcontainer.BlobFetcherFunc(
		func(context.Context, string) ([]byte, error) { return nil, fmt.Errorf("no blobs") }),
		filepath.Join(root, "state"), mountDir, cfcontainer.MountConfig{CacheTTLSec: 0, Owner: &owner})
	if err != nil {
		t.Fatalf("mount: %v", err)
	}
	defer func() { _ = sess.Close() }()

	var stop atomic.Bool
	gcDone := make(chan struct{})
	go func() {
		defer close(gcDone)
		var sink [][]byte
		for !stop.Load() {
			sink = append(sink, make([]byte, 64<<10))
			if len(sink) > 64 {
				sink = sink[:0]
			}
			runtime.GC()
		}
	}()
	defer func() { stop.Store(true); <-gcDone }()

	iterations := 400
	if n, err := strconv.Atoi(os.Getenv("CAMELFS_TEST_SHELL_START_ITERATIONS")); err == nil && n > 0 {
		iterations = n
	}
	// The deadlock this guards against stops the whole runtime for good: Exec's own timer never fires
	// and the parent kills the helper at its deadline. An Exec that returns timed out came from a
	// runtime that was still running and a shell that could be killed, so it was not that deadlock.
	// On pool sprites that another job shared, a start occasionally stalled for 20-30 s and then
	// recovered (the shell had printed its output, the sentinel was late). Such a start is retried
	// with a new shell, at most 3 times per run, and must then succeed.
	retriesLeft := 3
	for i := 0; i < iterations; i++ {
		sh := newPersistentShell(mountDir, nil)
		res, err := sh.Exec(context.Background(), "pwd", "", nil, 20)
		sh.Close()
		if err != nil {
			t.Fatalf("start %d: %v", i, err)
		}
		if res.TimedOut && retriesLeft > 0 {
			retriesLeft--
			t.Logf("start %d: timed out with the runtime still running (a stall, not the deadlock); retrying: %+v", i, res)
			i--
			continue
		}
		if res.ExitCode != 0 || res.Cwd != "/workspace" && res.Cwd != mountDir {
			t.Fatalf("start %d: the shell is not in the workspace: %+v", i, res)
		}
	}
}

func requireUsableFuse(t *testing.T) {
	t.Helper()
	f, err := os.OpenFile("/dev/fuse", os.O_RDWR, 0)
	if err != nil {
		t.Skipf("FUSE unusable: open /dev/fuse: %v", err)
	}
	_ = f.Close()
	if os.Geteuid() == 0 {
		return
	}
	for _, helper := range []string{"fusermount3", "fusermount"} {
		if _, err := exec.LookPath(helper); err == nil {
			return
		}
	}
	t.Skip("FUSE unusable: no fusermount helper")
}

// killTree SIGKILLs pid and every process descended from it, children first found while
// their parents still exist (a killed parent's children are reparented and lose the link).
func killTree(pid int) {
	children := map[int][]int{}
	entries, _ := os.ReadDir("/proc")
	for _, e := range entries {
		child, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		raw, err := os.ReadFile(filepath.Join("/proc", e.Name(), "stat"))
		if err != nil {
			continue
		}
		// The ppid is the second field after the parenthesized command name.
		s := string(raw)
		if i := strings.LastIndexByte(s, ')'); i >= 0 {
			if f := strings.Fields(s[i+1:]); len(f) > 1 {
				if ppid, err := strconv.Atoi(f[1]); err == nil {
					children[ppid] = append(children[ppid], child)
				}
			}
		}
	}
	var walk func(int)
	walk = func(p int) {
		for _, c := range children[p] {
			walk(c)
		}
		_ = syscall.Kill(p, syscall.SIGKILL)
	}
	walk(pid)
}

func detachMount(path string) {
	if os.Geteuid() == 0 {
		_ = syscall.Unmount(path, syscall.MNT_DETACH)
		return
	}
	for _, helper := range []string{"fusermount3", "fusermount"} {
		if _, err := exec.LookPath(helper); err == nil {
			_ = exec.Command(helper, "-uz", path).Run()
			return
		}
	}
}

func tail(b []byte) string {
	if len(b) > 4000 {
		b = b[len(b)-4000:]
	}
	return string(b)
}
