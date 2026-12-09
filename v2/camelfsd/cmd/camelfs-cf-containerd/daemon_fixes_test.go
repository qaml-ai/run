package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/cfcontainer"
)

func shellTestWorkspace(t *testing.T) string {
	t.Helper()
	root, err := os.MkdirTemp("", "camelfs-shell-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	// A root-run daemon drops shell credentials to UID 1000. Go's t.TempDir
	// parent is private to root, so prepare a traversable session parent instead.
	if err := os.Chmod(root, 0o711); err != nil {
		t.Fatal(err)
	}
	_, workspace, err := prepareSessionDirs(filepath.Join(root, "session"))
	if err != nil {
		t.Fatal(err)
	}
	return workspace
}

func TestPersistentShellTimeoutAndCancelNoNilDerefOrStaleSteal(t *testing.T) {
	dir := shellTestWorkspace(t)
	shell := newPersistentShell(dir, nil)
	defer shell.Close()

	// Repeatedly cancel an exec while stdout/stderr are flooding lines so killProc() races
	// with active reader goroutines, then immediately verify a fresh exec succeeds cleanly.
	for i := 0; i < 6; i++ {
		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
		_, err := shell.Exec(ctx, "while true; do echo flood-out; echo flood-err >&2; done", "", nil, 10)
		cancel()
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("iter %d: expected context.DeadlineExceeded, got %v", i, err)
		}

		cmd := fmt.Sprintf("printf 'clean-%d'; printf 'err-%d' >&2", i, i)
		res, err := shell.Exec(context.Background(), cmd, "", nil, 5)
		if err != nil {
			t.Fatalf("iter %d follow-up exec failed: %v", i, err)
		}
		wantOut := fmt.Sprintf("clean-%d", i)
		wantErr := fmt.Sprintf("err-%d", i)
		if res.ExitCode != 0 || res.Stdout != wantOut || res.Stderr != wantErr {
			t.Fatalf("iter %d follow-up unexpected: %+v", i, res)
		}
	}

	// Also exercise the built-in timeoutS timer path (1s) and verify TimedOut + subsequent exec.
	res, err := shell.Exec(context.Background(), "echo before-timeout; sleep 5", "", nil, 1)
	if err != nil {
		t.Fatalf("timed-out exec returned error: %v", err)
	}
	if !res.TimedOut || res.ExitCode != 124 {
		t.Fatalf("expected timeout response, got %+v", res)
	}
	if !strings.Contains(res.Stdout, "before-timeout") {
		t.Fatalf("expected partial stdout before timeout, got %q", res.Stdout)
	}

	after, err := shell.Exec(context.Background(), "echo recovered", "", nil, 5)
	if err != nil || after.ExitCode != 0 || after.Stdout != "recovered\n" {
		t.Fatalf("post-timeout exec failed: %+v, %v", after, err)
	}
}

func TestReadStreamUntilSentinelHandlesHugeNewlineLessLines(t *testing.T) {
	const sentinel = "__CAMELFS_DONE_0123456789abcdef__"
	const payloadSize = 8 * 1024 * 1024 // 8 MiB single line with zero newlines

	pr, pw := io.Pipe()
	go func() {
		chunk := bytes.Repeat([]byte("A"), 64*1024)
		for written := 0; written < payloadSize; written += len(chunk) {
			_, _ = pw.Write(chunk)
		}
		_, _ = io.WriteString(pw, "\n"+sentinel+":7:/workspace/sub\n")
		_ = pw.Close()
	}()

	// Use a small 4 KiB bufio buffer to force thousands of ErrBufferFull iterations.
	r := bufio.NewReaderSize(pr, 4*1024)
	got := readStdoutUntilSentinel(r, sentinel, "/workspace", 128, 128)
	if got.err != nil {
		t.Fatalf("readStdoutUntilSentinel err = %v", got.err)
	}
	if got.exitCode != 7 || got.cwd != "/workspace/sub" {
		t.Fatalf("rc=%d cwd=%q, want 7 /workspace/sub", got.exitCode, got.cwd)
	}
	if !got.truncated || got.bytes != payloadSize {
		t.Fatalf("truncated=%v bytes=%d, want true %d", got.truncated, got.bytes, payloadSize)
	}
	if !strings.HasPrefix(got.text, strings.Repeat("A", 128)) || !strings.HasSuffix(got.text, strings.Repeat("A", 128)) {
		t.Fatalf("head/tail damaged: len=%d", len(got.text))
	}
	if strings.HasSuffix(got.text, "\n") {
		t.Fatalf("synthetic newline leaked into text")
	}

	// Same for stderr with zero newlines in payload.
	pr2, pw2 := io.Pipe()
	go func() {
		chunk := bytes.Repeat([]byte("B"), 64*1024)
		for written := 0; written < payloadSize; written += len(chunk) {
			_, _ = pw2.Write(chunk)
		}
		_, _ = io.WriteString(pw2, "\n"+sentinel+"\n")
		_ = pw2.Close()
	}()
	r2 := bufio.NewReaderSize(pr2, 4*1024)
	gotErr := readStderrUntilSentinel(r2, sentinel, 128, 128)
	if gotErr.err != nil || !gotErr.truncated || gotErr.bytes != payloadSize {
		t.Fatalf("readStderrUntilSentinel = %+v", gotErr)
	}
}

func TestPersistentShellHugeLineWithoutNewlineAndNoTrailingNewline(t *testing.T) {
	dir := shellTestWorkspace(t)
	shell := newPersistentShell(dir, nil)
	defer shell.Close()

	// 2 MiB single line without newline on both stdout and stderr.
	const nBytes = 2 * 1024 * 1024
	res, err := shell.Exec(context.Background(),
		"head -c 2097152 /dev/zero | tr '\\0' 'X'; head -c 2097152 /dev/zero | tr '\\0' 'Y' >&2",
		"", nil, 15)
	if err != nil {
		t.Fatalf("huge line exec failed: %v", err)
	}
	if res.ExitCode != 0 {
		t.Fatalf("exitCode = %d", res.ExitCode)
	}
	if !res.StdoutTruncated || res.StdoutBytes != nBytes {
		t.Fatalf("stdout truncated=%v bytes=%d, want true %d", res.StdoutTruncated, res.StdoutBytes, nBytes)
	}
	if !res.StderrTruncated || res.StderrBytes != nBytes {
		t.Fatalf("stderr truncated=%v bytes=%d, want true %d", res.StderrTruncated, res.StderrBytes, nBytes)
	}
	if !strings.HasPrefix(res.Stdout, "XXXX") || !strings.HasSuffix(res.Stdout, "XXXX") {
		t.Fatalf("stdout head/tail corrupted")
	}
	if !strings.HasPrefix(res.Stderr, "YYYY") || !strings.HasSuffix(res.Stderr, "YYYY") {
		t.Fatalf("stderr head/tail corrupted")
	}

	// Exact preservation of short outputs with and without trailing newlines.
	noNL, err := shell.Exec(context.Background(), "printf 'abc'; printf 'def' >&2", "", nil, 5)
	if err != nil || noNL.Stdout != "abc" || noNL.Stderr != "def" || noNL.StdoutBytes != 3 || noNL.StderrBytes != 3 {
		t.Fatalf("no-newline exec = %+v, %v", noNL, err)
	}
	withNL, err := shell.Exec(context.Background(), "printf 'abc\\n'; printf 'def\\n' >&2", "", nil, 5)
	if err != nil || withNL.Stdout != "abc\n" || withNL.Stderr != "def\n" || withNL.StdoutBytes != 4 || withNL.StderrBytes != 4 {
		t.Fatalf("with-newline exec = %+v, %v", withNL, err)
	}
}

func TestQueuedExecDoesNotSpawnShellAfterUnmount(t *testing.T) {
	root := t.TempDir()
	baseDir := filepath.Join(root, "vm_queued_1")
	mountDir := filepath.Join(baseDir, "workspace")
	if err := os.MkdirAll(mountDir, 0o755); err != nil {
		t.Fatal(err)
	}

	d := newDaemonServer(root)
	sh := newPersistentShell(mountDir, nil)
	d.sessions["vm_queued_1"] = &vmSession{
		vmID:     "vm_queued_1",
		baseDir:  baseDir,
		mountDir: mountDir,
		shell:    sh,
	}

	// Hold sh.execMu to deterministically queue a handleExec that has already looked up sess.
	sh.execMu.Lock()
	var wg sync.WaitGroup
	wg.Add(1)
	var execRec *httptest.ResponseRecorder
	go func() {
		defer wg.Done()
		body := `{"vmId":"vm_queued_1","command":"touch should-not-run","timeoutS":5}`
		rec := httptest.NewRecorder()
		d.handleExec(rec, httptest.NewRequest(http.MethodPost, "/exec", strings.NewReader(body)))
		execRec = rec
	}()

	// Give the goroutine a moment to pass getSession and block on sh.execMu.Lock().
	time.Sleep(30 * time.Millisecond)

	// Mark closed and remove session (simulating unmount closing the shell while execMu is held).
	d.mu.Lock()
	delete(d.sessions, "vm_queued_1")
	d.mu.Unlock()
	sh.Close()
	sh.execMu.Unlock()

	wg.Wait()

	if execRec.Code != http.StatusGone {
		t.Fatalf("queued exec after close returned %d (%s), want 410", execRec.Code, execRec.Body.String())
	}
	sh.procMu.Lock()
	spawned := sh.cmd != nil
	sh.procMu.Unlock()
	if spawned {
		t.Fatal("queued exec spawned a bash process after shell was closed")
	}
	if _, err := os.Stat(filepath.Join(mountDir, "should-not-run")); !os.IsNotExist(err) {
		t.Fatal("queued exec command ran after close")
	}

	// Direct handleUnmount also closes the shell so a subsequent Exec call returns errShellClosed.
	baseDir2 := filepath.Join(root, "vm_queued_2")
	mountDir2 := filepath.Join(baseDir2, "workspace")
	if err := os.MkdirAll(mountDir2, 0o755); err != nil {
		t.Fatal(err)
	}
	sh2 := newPersistentShell(mountDir2, nil)
	d.sessions["vm_queued_2"] = &vmSession{
		vmID:     "vm_queued_2",
		baseDir:  baseDir2,
		mountDir: mountDir2,
		shell:    sh2,
	}
	uRec := httptest.NewRecorder()
	d.handleUnmount(uRec, httptest.NewRequest(http.MethodPost, "/unmount", strings.NewReader(`{"vmId":"vm_queued_2"}`)))
	if uRec.Code != http.StatusOK {
		t.Fatalf("unmount returned %d", uRec.Code)
	}
	if _, err := sh2.Exec(context.Background(), "echo nope", "", nil, 5); !errors.Is(err, errShellClosed) {
		t.Fatalf("exec after handleUnmount err = %v, want errShellClosed", err)
	}
}

func TestPersistentShellCloseInterruptsInFlightExecImmediately(t *testing.T) {
	dir := shellTestWorkspace(t)
	sh := newPersistentShell(dir, nil)

	execDone := make(chan error, 1)
	go func() {
		_, err := sh.Exec(context.Background(), "sleep 30", "", nil, 30)
		execDone <- err
	}()

	// Wait briefly so sleep 30 is actively running inside Exec.
	time.Sleep(150 * time.Millisecond)

	start := time.Now()
	sh.Close()
	closeDur := time.Since(start)
	if closeDur > 2*time.Second {
		t.Fatalf("Close() blocked for %v while Exec was running, want immediate interrupt", closeDur)
	}

	select {
	case err := <-execDone:
		if !errors.Is(err, errShellClosed) {
			t.Fatalf("in-flight Exec err = %v, want errShellClosed", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight Exec did not exit promptly after Close()")
	}
}

func TestVMIDValidationAndDuplicateMountPreservation(t *testing.T) {
	// Valid vmIds accepted in production & tests.
	for _, id := range []string{
		"test",
		"vm_byok_1",
		"vm-test",
		"550e8400-e29b-41d4-a716-446655440000",
		"vm_dGVzdC1saW5lYWdl_0123456789abcdef",
		strings.Repeat("a", 128),
	} {
		if !isValidVMID(id) {
			t.Fatalf("isValidVMID(%q) = false, want true", id)
		}
	}

	// Invalid vmIds rejected.
	root := t.TempDir()
	d := newDaemonServer(root)
	for _, bad := range []string{
		"",
		".",
		"..",
		"../escape",
		"a/b",
		"vm.dot",
		"vm space",
		"vm\x00null",
		strings.Repeat("a", 129),
	} {
		if isValidVMID(bad) {
			t.Fatalf("isValidVMID(%q) = true, want false", bad)
		}
		payload, _ := json.Marshal(map[string]any{"vmId": bad})
		rec := httptest.NewRecorder()
		d.handleMount(rec, httptest.NewRequest(http.MethodPost, "/mount", bytes.NewReader(payload)))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("mount(%q) status = %d, want 400 (%s)", bad, rec.Code, rec.Body.String())
		}
	}

	// Duplicate mount returns the existing session and leaves its dirty workspace intact.
	liveID := "vm_live_1"
	liveBase := filepath.Join(root, liveID)
	liveMarker := filepath.Join(liveBase, "keep-me")
	if err := os.MkdirAll(liveBase, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(liveMarker, []byte("alive"), 0o644); err != nil {
		t.Fatal(err)
	}
	session := &vmSession{vmID: liveID, baseDir: liveBase, mountDir: liveBase,
		fuse: &cfcontainer.MountSession{Server: &cfcontainer.CowFuseServer{}}}
	d.sessions[liveID] = session

	rec := httptest.NewRecorder()
	d.handleMount(rec, httptest.NewRequest(http.MethodPost, "/mount", strings.NewReader(`{"vmId":"vm_live_1"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("duplicate mount status = %d, want 200 (%s)", rec.Code, rec.Body.String())
	}
	if d.sessions[liveID] != session {
		t.Fatal("duplicate mount replaced the live session")
	}
	if data, err := os.ReadFile(liveMarker); err != nil || string(data) != "alive" {
		t.Fatalf("duplicate mount corrupted live session dir: %q, %v", data, err)
	}

	// Duplicate mount while another mount is in progress must also fail with 409.
	d.mu.Lock()
	d.mounting["vm_inflight_1"] = struct{}{}
	d.mu.Unlock()
	rec2 := httptest.NewRecorder()
	d.handleMount(rec2, httptest.NewRequest(http.MethodPost, "/mount", strings.NewReader(`{"vmId":"vm_inflight_1"}`)))
	if rec2.Code != http.StatusConflict {
		t.Fatalf("concurrent mount status = %d, want 409 (%s)", rec2.Code, rec2.Body.String())
	}
}

func TestPersistentShellEarlyExitReturnsExitCodeAndBoundedOutput(t *testing.T) {
	dir := shellTestWorkspace(t)
	sh := newPersistentShell(dir, nil)
	defer sh.Close()

	// 1. Command explicitly exits the persistent shell before the sentinel: must return real exit code + output, not EOF.
	res, err := sh.Exec(context.Background(), "printf 'out-before-exit\\n'; printf 'err-before-exit\\n' >&2; exit 42", "", nil, 10)
	if err != nil {
		t.Fatalf("early exit returned error (want exit code 42): %v", err)
	}
	if res.ExitCode != 42 || res.TimedOut {
		t.Fatalf("early exit code/timedOut = %d/%v, want 42/false", res.ExitCode, res.TimedOut)
	}
	if res.Stdout != "out-before-exit\n" || res.Stderr != "err-before-exit\n" {
		t.Fatalf("early exit output = (%q, %q), want (%q, %q)", res.Stdout, res.Stderr, "out-before-exit\n", "err-before-exit\n")
	}

	// Next command on the same persistentShell must cleanly respawn bash and succeed.
	next, err := sh.Exec(context.Background(), "echo recovered-after-exit", "", nil, 10)
	if err != nil || next.ExitCode != 0 || next.Stdout != "recovered-after-exit\n" {
		t.Fatalf("post-exit recovery exec = %+v, %v", next, err)
	}

	// 2. Previous command leaves set -e enabled; subsequent failing command exits bash before sentinel.
	if _, err := sh.Exec(context.Background(), "set -e", "", nil, 10); err != nil {
		t.Fatalf("set -e failed: %v", err)
	}
	errexitRes, err := sh.Exec(context.Background(), "echo before-fail; echo fail-detail >&2; (exit 7)", "", nil, 10)
	if err != nil {
		t.Fatalf("errexit returned error (want exit code 7): %v", err)
	}
	if errexitRes.ExitCode != 7 {
		t.Fatalf("errexit code = %d, want 7", errexitRes.ExitCode)
	}
	if errexitRes.Stdout != "before-fail\n" || errexitRes.Stderr != "fail-detail\n" {
		t.Fatalf("errexit output = (%q, %q)", errexitRes.Stdout, errexitRes.Stderr)
	}

	// 3. Process killed by a signal (SIGTERM -> 128 + 15 = 143) before sentinel.
	sigRes, err := sh.Exec(context.Background(), "echo before-sig; echo dying >&2; kill -TERM $$", "", nil, 10)
	if err != nil {
		t.Fatalf("signaled shell returned error (want exit code 143): %v", err)
	}
	if sigRes.ExitCode != 143 {
		t.Fatalf("signaled exit code = %d, want 143", sigRes.ExitCode)
	}
	if sigRes.Stdout != "before-sig\n" || sigRes.Stderr != "dying\n" {
		t.Fatalf("signaled output = (%q, %q)", sigRes.Stdout, sigRes.Stderr)
	}

	// 4. Huge output before early exit stays bounded (head + tail truncation).
	bigRes, err := sh.Exec(context.Background(), "head -c 1572864 /dev/zero | tr '\\0' 'Z'; exit 9", "", nil, 15)
	if err != nil {
		t.Fatalf("big early exit returned error: %v", err)
	}
	if bigRes.ExitCode != 9 || !bigRes.StdoutTruncated || bigRes.StdoutBytes != 1572864 {
		t.Fatalf("big early exit = code:%d trunc:%v bytes:%d", bigRes.ExitCode, bigRes.StdoutTruncated, bigRes.StdoutBytes)
	}

	// 5. HTTP /exec endpoint returns 200 with exitCode and output (never 500 exec_failed: EOF).
	d := newDaemonServer(t.TempDir())
	d.sessions["vm_early_exit"] = &vmSession{
		vmID:     "vm_early_exit",
		baseDir:  filepath.Dir(dir),
		mountDir: dir,
		shell:    sh,
	}
	rec := httptest.NewRecorder()
	d.handleExec(rec, httptest.NewRequest(http.MethodPost, "/exec", strings.NewReader(`{"vmId":"vm_early_exit","command":"echo http-out; echo http-err >&2; exit 13","timeoutS":10}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("HTTP /exec early exit returned %d (%s), want 200", rec.Code, rec.Body.String())
	}
	var got execResp
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode /exec response: %v (%s)", err, rec.Body.String())
	}
	if got.ExitCode != 13 || got.Stdout != "http-out\n" || got.Stderr != "http-err\n" {
		t.Fatalf("HTTP /exec early exit = %+v", got)
	}
}
