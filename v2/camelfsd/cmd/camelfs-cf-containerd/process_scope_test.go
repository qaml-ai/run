package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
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

func TestContainerProcessScopeFallsBackOutsideRootPIDOne(t *testing.T) {
	previous := log.Writer()
	defer log.SetOutput(previous)
	var output bytes.Buffer
	log.SetOutput(&output)
	for _, tc := range []struct {
		name      string
		requested bool
		pid, uid  int
		want      bool
		warning   bool
	}{
		{"disabled", false, 1, 0, false, false},
		{"dedicated container", true, 1, 0, true, false},
		{"local root daemon", true, 123, 0, false, true},
		{"local non-root daemon", true, 123, 1000, false, true},
		{"non-root init", true, 1, 1000, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			output.Reset()
			if got := enabledContainerProcessScope(tc.requested, tc.pid, tc.uid); got != tc.want {
				t.Fatalf("scope=%v, want %v", got, tc.want)
			}
			if strings.Contains(output.String(), "using per-session process scope") != tc.warning {
				t.Fatalf("unexpected fallback log: %q", output.String())
			}
		})
	}
}

func TestSameIDMountWaitsForUnmountDirectoryCleanup(t *testing.T) {
	if _, err := os.Stat("/dev/fuse"); err != nil {
		t.Skip("FUSE is unavailable")
	}
	dir := t.TempDir()
	if err := os.Chmod(dir, 0711); err != nil {
		t.Fatal(err)
	}
	d := newDaemonServer(dir)
	d.containerProcessScope = true
	baseDir := filepath.Join(dir, "race-vm")
	stateDir, mountDir, err := prepareSessionDirs(baseDir)
	if err != nil {
		t.Fatal(err)
	}
	mount, err := cfcontainer.MountBestOwned(context.Background(), nil, nil, stateDir, mountDir, tenantFileOwner())
	if err != nil {
		t.Skipf("FUSE mounting is unavailable: %v", err)
	}
	shell := newPersistentShell(mountDir, nil)
	session := &vmSession{vmID: "race-vm", baseDir: baseDir, mountDir: mountDir, shell: shell, fuse: mount}
	d.sessions[session.vmID] = session
	locked := false
	var unmountDone, remountDone chan struct{}
	t.Cleanup(func() {
		if locked {
			shell.mu.Unlock()
		}
		for _, done := range []chan struct{}{unmountDone, remountDone} {
			if done != nil {
				select {
				case <-done:
				case <-time.After(10 * time.Second):
					t.Error("session operation did not finish during cleanup")
					return
				}
			}
		}
		if remaining, ok := d.getSession("race-vm"); ok {
			remaining.shell.mu.Lock()
			remaining.shell.killLocked()
			remaining.shell.mu.Unlock()
			_ = remaining.fuse.Close()
		} else if unmountDone == nil {
			_ = mount.Close()
		}
	})
	marker := filepath.Join(mountDir, "dirty.txt")
	if err := os.WriteFile(marker, []byte("old workspace"), 0644); err != nil {
		t.Fatal(err)
	}
	shell.mu.Lock()
	locked = true
	unmounted := make(chan int, 1)
	unmountDone = make(chan struct{})
	go func() {
		defer close(unmountDone)
		response := httptest.NewRecorder()
		d.handleUnmount(response, httptest.NewRequest(http.MethodPost, "/unmount", strings.NewReader(`{"vmId":"race-vm"}`)))
		unmounted <- response.Code
	}()
	deadline := time.Now().Add(3 * time.Second)
	for {
		if _, ok := d.getSession("race-vm"); !ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("unmount did not reach shell cleanup")
		}
		time.Sleep(time.Millisecond)
	}
	if d.mountMu.TryLock() {
		d.mountMu.Unlock()
		t.Fatal("unmount released the mount gate before directory cleanup")
	}
	remounted := make(chan *httptest.ResponseRecorder, 1)
	remountDone = make(chan struct{})
	go func() {
		defer close(remountDone)
		response := httptest.NewRecorder()
		d.handleMount(response, httptest.NewRequest(http.MethodPost, "/mount", strings.NewReader(`{"vmId":"race-vm","tree":[]}`)))
		remounted <- response
	}()
	if data, err := os.ReadFile(marker); err != nil || string(data) != "old workspace" {
		t.Fatalf("blocked remount modified the old workspace: %q %v", data, err)
	}
	select {
	case <-remounted:
		t.Fatal("remount completed during old shell cleanup")
	default:
	}
	shell.mu.Unlock()
	locked = false
	select {
	case status := <-unmounted:
		if status != http.StatusOK {
			t.Fatalf("unmount returned %d", status)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("unmount did not finish")
	}
	select {
	case response := <-remounted:
		if response.Code != http.StatusOK {
			t.Fatalf("remount failed: %d %s", response.Code, response.Body)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("remount did not finish after cleanup")
	}
	if current, ok := d.getSession("race-vm"); !ok || current == session {
		t.Fatal("remount did not install a fresh session")
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("fresh workspace contains old dirty data: %v", err)
	}
}

func TestContainerPauseWithNoShellSelectsOnlyTenantUID(t *testing.T) {
	processes := []tenantProcess{
		{pid: 1, parent: 0, group: 0, uid: 0, started: "init"},
		{pid: 2, parent: 1, group: 0, uid: 0, started: "fuse"},
		{pid: 100, parent: 1, group: 100, uid: 1000, started: "orphan"},
		{pid: 101, parent: 100, group: 100, uid: 1000, started: "tenant child"},
		{pid: 102, parent: 100, group: 100, uid: 0, started: "privileged helper"},
	}
	for _, root := range []int{0, 100} {
		selected := selectTenantProcesses(processes, root, true, map[int]string{1: "init", 102: "privileged helper"})
		if len(selected) != 2 || !selected[100] || !selected[101] {
			t.Fatalf("container root %d selected unsafe process set: %+v", root, selected)
		}
	}
	if selected := selectTenantProcesses(processes, 0, false, nil); len(selected) != 0 {
		t.Fatalf("missing local shell selected processes: %+v", selected)
	}
}

func TestMountRetriesPreserveExistingSession(t *testing.T) {
	for _, containerScope := range []bool{false, true} {
		name := "local"
		if containerScope {
			name = "container"
		}
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			workspace := filepath.Join(dir, "workspace")
			if err := os.Mkdir(workspace, 0755); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(workspace, "dirty.txt")
			if err := os.WriteFile(path, []byte("uncommitted data"), 0644); err != nil {
				t.Fatal(err)
			}
			session := &vmSession{vmID: "same-vm", mountDir: workspace, shell: newPersistentShell(workspace, nil), fuse: &cfcontainer.MountSession{Server: &cfcontainer.CowFuseServer{}}}
			d := newDaemonServer(dir)
			d.containerProcessScope = containerScope
			d.sessions[session.vmID] = session
			var wg sync.WaitGroup
			for i := 0; i < 4; i++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					request := httptest.NewRequest(http.MethodPost, "/mount", strings.NewReader(`{"vmId":"same-vm","tree":[],"env":{"REPLACEMENT":"ignored"}}`))
					response := httptest.NewRecorder()
					d.handleMount(response, request)
					if response.Code != http.StatusOK {
						t.Errorf("retry returned %d: %s", response.Code, response.Body)
						return
					}
					var result struct {
						VMID     string `json:"vmId"`
						MountDir string `json:"mountDir"`
					}
					if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
						t.Error(err)
						return
					}
					if result.VMID != session.vmID || result.MountDir != workspace {
						t.Errorf("retry returned a different session: %+v", result)
					}
				}()
			}
			wg.Wait()
			if d.sessions[session.vmID] != session {
				t.Fatal("retry replaced the live session")
			}
			if data, err := os.ReadFile(path); err != nil || string(data) != "uncommitted data" {
				t.Fatalf("retry discarded workspace data: %q %v", data, err)
			}
			if containerScope {
				response := httptest.NewRecorder()
				d.handleMount(response, httptest.NewRequest(http.MethodPost, "/mount", strings.NewReader(`{"vmId":"other-vm"}`)))
				if response.Code != http.StatusConflict {
					t.Fatalf("second container VM returned %d", response.Code)
				}
			}
		})
	}
}
