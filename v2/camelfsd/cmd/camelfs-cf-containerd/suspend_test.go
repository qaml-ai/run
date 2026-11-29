package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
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
		p.mu.Lock()
		err = p.ensureStartedLocked()
		p.mu.Unlock()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { p.mu.Lock(); p.killLocked(); p.mu.Unlock(); _ = os.RemoveAll(dir) })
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
