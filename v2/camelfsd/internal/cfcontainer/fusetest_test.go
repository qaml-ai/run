package cfcontainer

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// requireFuse skips a test that needs a real FUSE mount unless this process can actually use
// one: /dev/fuse must open read-write (a device node that exists but is root-only is the common
// CI shape) and a fusermount helper must be on PATH, or we must be root for mount(2). A skip here
// says why; a mount attempt that cannot work hangs or fails later with less to go on.
func requireFuse(t *testing.T) {
	t.Helper()
	f, err := os.OpenFile("/dev/fuse", os.O_RDWR, 0)
	if err != nil {
		t.Skipf("FUSE unusable: open /dev/fuse: %v", err)
	}
	_ = f.Close()
	if os.Geteuid() == 0 {
		return
	}
	if _, err := exec.LookPath("fusermount3"); err == nil {
		return
	}
	if _, err := exec.LookPath("fusermount"); err == nil {
		return
	}
	t.Skip("FUSE unusable: not root and neither fusermount3 nor fusermount is on PATH")
}

// fuseTestDeadline is how long one FUSE-backed test may take; they take milliseconds.
const fuseTestDeadline = 30 * time.Second

// guardFuse fails the test if it is still running fuseTestDeadline after the call, and then
// aborts sess's FUSE connection. A FUSE request this process never answers leaves its caller in
// an uninterruptible kernel wait: no signal ends it, and the process cannot exit while that thread
// waits, so go test's -timeout cannot end the binary either (CI's v2-build then hung for its full
// 15 min). Aborting the connection makes the blocked call return ENOTCONN, so the test fails with
// the goroutine stacks (which name the stuck call) and the binary can exit.
func guardFuse(t *testing.T, sess *MountSession) {
	t.Helper()
	target := sess.MountDir
	if sess.overlayMode {
		target = sess.lowerDir
	}
	// Read now: at the deadline, anything that touches the mount may block too.
	connID, connErr := fuseConnID(target)
	var mu sync.Mutex
	done := false
	timer := time.AfterFunc(fuseTestDeadline, func() {
		buf := make([]byte, 1<<20)
		buf = buf[:runtime.Stack(buf, true)]
		abortErr := connErr
		if abortErr == nil {
			abortErr = abortFuseConn(connID, target)
		}
		mu.Lock()
		defer mu.Unlock()
		if done {
			return
		}
		t.Errorf("FUSE test did not finish within %s: a request to the mount at %s was never answered. "+
			"Aborted the FUSE connection so the blocked call fails (abort error: %v). Goroutines:\n%s",
			fuseTestDeadline, target, abortErr, buf)
	})
	t.Cleanup(func() {
		mu.Lock()
		done = true
		mu.Unlock()
		timer.Stop()
	})
}

// withFuseDeadline runs body under guardFuse and fails the test if body returns an error.
func withFuseDeadline(t *testing.T, sess *MountSession, body func() error) {
	t.Helper()
	guardFuse(t, sess)
	if err := body(); err != nil {
		t.Fatal(err)
	}
}

// fuseConnID returns the fusectl connection id (the device minor) of the FUSE mount at dir, from
// /proc/self/mountinfo, without touching the mount.
func fuseConnID(dir string) (string, error) {
	data, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return "", err
	}
	id := ""
	for _, line := range strings.Split(string(data), "\n") {
		f := strings.Fields(line)
		if len(f) < 5 || f[4] != dir {
			continue
		}
		if _, minor, ok := strings.Cut(f[2], ":"); ok {
			id = minor // the last mount on dir is the visible one
		}
	}
	if id == "" {
		return "", fmt.Errorf("no mount at %s in /proc/self/mountinfo", dir)
	}
	return id, nil
}

// abortFuseConn aborts a FUSE connection through fusectl (the abort file belongs to the mount's
// owner) or, as root, through a forced unmount (FUSE's umount_begin aborts the connection).
func abortFuseConn(connID, dir string) error {
	err := os.WriteFile(filepath.Join("/sys/fs/fuse/connections", connID, "abort"), []byte("1"), 0)
	if err == nil {
		return nil
	}
	if os.Geteuid() != 0 {
		return fmt.Errorf("fusectl: %w", err)
	}
	if uErr := unix.Unmount(dir, unix.MNT_FORCE|unix.MNT_DETACH); uErr != nil {
		return fmt.Errorf("fusectl: %v; umount -f: %v", err, uErr)
	}
	return nil
}
