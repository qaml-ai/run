package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestProcessEffectiveUID(t *testing.T) {
	uid, err := processEffectiveUID("Name:\ttenant\nUid:\t0\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\n")
	if err != nil || uid != 1000 {
		t.Fatalf("uid=%d error=%v", uid, err)
	}
	if _, err := processEffectiveUID("Name: kernel\n"); err == nil {
		t.Fatal("missing uid accepted")
	}
}

func processStopped(pid int) bool {
	raw, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if err != nil {
		return false
	}
	end := strings.LastIndexByte(string(raw), ')')
	fields := strings.Fields(string(raw)[end+1:])
	return len(fields) > 0 && (fields[0] == "T" || fields[0] == "t")
}

func waitStopped(t *testing.T, pid int, want bool) {
	t.Helper()
	for i := 0; i < 100; i++ {
		if processStopped(pid) == want {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("process %d stopped=%v, want %v", pid, processStopped(pid), want)
}

func TestLocalPauseOnlyTargetsItsVMSessionAndResumes(t *testing.T) {
	newShell := func() *persistentShell {
		dir, err := os.MkdirTemp("", "camelfs-pause-")
		if err != nil {
			t.Fatal(err)
		}
		if err = os.Chmod(dir, 0755); err != nil {
			t.Fatal(err)
		}
		p := newPersistentShell(dir, nil)
		p.procMu.Lock()
		err = p.ensureStartedLocked()
		p.procMu.Unlock()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { p.Close(); _ = os.RemoveAll(dir) })
		return p
	}
	paused, other := newShell(), newShell()
	result, err := paused.Exec(context.Background(), "setsid sleep 60 & echo $!", "", nil, 5)
	if err != nil || result.ExitCode != 0 {
		t.Fatalf("spawn detached child: %v %+v", err, result)
	}
	child, err := strconv.Atoi(strings.TrimSpace(result.Stdout))
	if err != nil {
		t.Fatal(err)
	}
	if err = paused.pauseProcesses(false); err != nil {
		t.Fatal(err)
	}
	waitStopped(t, int(paused.processPID.Load()), true)
	waitStopped(t, child, true)
	if processStopped(int(other.processPID.Load())) {
		t.Fatal("pause affected another same-UID VM")
	}
	if _, err = paused.Exec(context.Background(), "echo must-not-run", "", nil, 1); err == nil {
		t.Fatal("paused VM accepted a new command")
	}
	if err = paused.resumeProcesses(); err != nil {
		t.Fatal(err)
	}
	waitStopped(t, int(paused.processPID.Load()), false)
	waitStopped(t, child, false)
	result, err = paused.Exec(context.Background(), "kill "+strconv.Itoa(child)+"; echo resumed", "", nil, 5)
	if err != nil || result.ExitCode != 0 || !strings.Contains(result.Stdout, "resumed") {
		t.Fatalf("resume failed: %v %+v", err, result)
	}
}

func TestPauseAndResumeMissingSessionAreGone(t *testing.T) {
	d := newDaemonServer(t.TempDir())
	for _, handler := range []http.HandlerFunc{d.handlePause, d.handleResume} {
		request := httptest.NewRequest(http.MethodPost, "/control", strings.NewReader(`{"vmId":"missing"}`))
		response := httptest.NewRecorder()
		handler(response, request)
		if response.Code != http.StatusGone {
			t.Fatalf("missing session returned %d", response.Code)
		}
	}
}

func TestCloseKillsPausedShellAndDetachedChild(t *testing.T) {
	dir, err := os.MkdirTemp("", "camelfs-close-paused-")
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	shell := newPersistentShell(dir, nil)
	t.Cleanup(func() { shell.Close(); _ = os.RemoveAll(dir) })
	result, err := shell.Exec(context.Background(), "setsid sleep 60 & echo $!", "", nil, 5)
	if err != nil || result.ExitCode != 0 {
		t.Fatalf("spawn detached child: %v %+v", err, result)
	}
	childPID, err := strconv.Atoi(strings.TrimSpace(result.Stdout))
	if err != nil {
		t.Fatal(err)
	}
	shellPID := int(shell.processPID.Load())
	if err := shell.pauseProcesses(false); err != nil {
		t.Fatal(err)
	}
	waitStopped(t, shellPID, true)
	waitStopped(t, childPID, true)
	done := make(chan struct{})
	go func() { shell.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Close blocked while the shell was paused")
	}
	for _, pid := range []int{shellPID, childPID} {
		deadline := time.Now().Add(2 * time.Second)
		for {
			raw, readErr := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
			// Gone: no /proc entry (ENOENT), or the process was reaped between the open and the read (ESRCH).
			if os.IsNotExist(readErr) || errors.Is(readErr, syscall.ESRCH) {
				break
			}
			if readErr != nil {
				t.Fatal(readErr)
			}
			fields := strings.Fields(string(raw)[strings.LastIndexByte(string(raw), ')')+1:])
			if len(fields) > 0 && (fields[0] == "Z" || fields[0] == "X") {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("paused process %d survived Close", pid)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	if _, err := shell.Exec(context.Background(), "echo must-not-run", "", nil, 1); err != errShellClosed {
		t.Fatalf("closed paused shell accepted another command: %v", err)
	}
}
