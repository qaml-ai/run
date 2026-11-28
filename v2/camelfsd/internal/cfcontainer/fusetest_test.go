package cfcontainer

import (
	"os"
	"os/exec"
	"runtime"
	"testing"
	"time"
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

// fuseTestDeadline is how long one FUSE-backed test may take. A FUSE request the kernel never
// completes blocks its syscall uninterruptibly; on this deadline the test fails with the
// stacks of every goroutine, which names the stuck call. (-timeout on go test is the outer net.)
const fuseTestDeadline = 90 * time.Second

// withFuseDeadline runs body on its own goroutine and fails the test with all goroutine stacks
// if it is not done in time. body reports failures by returning an error (t.Fatal must not be
// called off the test goroutine); a panic in body is re-raised on the test goroutine.
func withFuseDeadline(t *testing.T, body func() error) {
	t.Helper()
	done := make(chan error, 1)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				done <- panicked{r}
			}
		}()
		done <- body()
	}()
	select {
	case err := <-done:
		if p, ok := err.(panicked); ok {
			panic(p.v)
		}
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(fuseTestDeadline):
		buf := make([]byte, 1<<20)
		n := runtime.Stack(buf, true)
		t.Fatalf("FUSE test did not finish within %s (a kernel request may never have been answered); goroutines:\n%s",
			fuseTestDeadline, buf[:n])
	}
}

type panicked struct{ v any }

func (p panicked) Error() string { return "test body panicked" }
