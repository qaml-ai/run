package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

func processEffectiveUID(status string) (int, error) {
	for _, line := range strings.Split(status, "\n") {
		if strings.HasPrefix(line, "Uid:") {
			fields := strings.Fields(line)
			if len(fields) >= 3 {
				return strconv.Atoi(fields[2])
			}
		}
	}
	return 0, fmt.Errorf("process uid unavailable")
}

// Production commands run as UID 1000, while the daemon and FUSE helper run as
// root. Stop every tenant process, including commands that made a new session,
// before collecting the final checkpoint. Re-scan after stopping parents so a
// concurrent fork cannot leave a new process running.
func pauseTenantProcesses() error {
	if os.Geteuid() != 0 {
		return fmt.Errorf("tenant pause requires the production root daemon")
	}
	stopped := make(map[int]bool)
	for {
		entries, err := os.ReadDir("/proc")
		if err != nil {
			return err
		}
		newProcess := false
		for _, entry := range entries {
			pid, err := strconv.Atoi(entry.Name())
			if err != nil || stopped[pid] {
				continue
			}
			raw, err := os.ReadFile(filepath.Join("/proc", entry.Name(), "status"))
			if err != nil {
				continue // exited during the scan
			}
			uid, err := processEffectiveUID(string(raw))
			if err != nil || uid != 1000 {
				continue
			}
			if err := syscall.Kill(pid, syscall.SIGSTOP); err != nil && err != syscall.ESRCH {
				return err
			}
			stopped[pid] = true
			newProcess = true
		}
		if !newProcess {
			return nil
		}
	}
}

func (d *daemonServer) handlePause(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID string `json:"vmId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", "vmId is required")
		return
	}
	sess, ok := d.getSession(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "vm session not found")
		return
	}
	sess.shell.paused.Store(true)
	if err := pauseTenantProcesses(); err != nil {
		writeErr(w, http.StatusServiceUnavailable, "pause_failed", "could not pause tenant processes")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"paused": true})
}
