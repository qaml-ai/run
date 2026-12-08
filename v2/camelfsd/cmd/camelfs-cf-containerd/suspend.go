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

type tenantProcess struct {
	pid, parent, group, uid int
	started                 string
}

func readTenantProcess(pid int) (tenantProcess, error) {
	dir := filepath.Join("/proc", strconv.Itoa(pid))
	stat, err := os.ReadFile(filepath.Join(dir, "stat"))
	if err != nil {
		return tenantProcess{}, err
	}
	// The command name can contain spaces and parentheses. Fields after its final
	// ')' begin with state (field 3); starttime (field 22) fences PID reuse.
	end := strings.LastIndexByte(string(stat), ')')
	if end < 0 {
		return tenantProcess{}, fmt.Errorf("invalid process stat")
	}
	fields := strings.Fields(string(stat)[end+1:])
	if len(fields) < 20 {
		return tenantProcess{}, fmt.Errorf("short process stat")
	}
	parent, err := strconv.Atoi(fields[1])
	if err != nil {
		return tenantProcess{}, err
	}
	group, err := strconv.Atoi(fields[2])
	if err != nil {
		return tenantProcess{}, err
	}
	status, err := os.ReadFile(filepath.Join(dir, "status"))
	if err != nil {
		return tenantProcess{}, err
	}
	uid, err := processEffectiveUID(string(status))
	if err != nil {
		return tenantProcess{}, err
	}
	return tenantProcess{pid: pid, parent: parent, group: group, uid: uid, started: fields[19]}, nil
}

func tenantProcesses() ([]tenantProcess, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	var processes []tenantProcess
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		process, err := readTenantProcess(pid)
		if err == nil {
			processes = append(processes, process)
		}
	}
	return processes, nil
}

func selectTenantProcesses(processes []tenantProcess, root int, containerScope bool, previouslyPaused map[int]string) map[int]bool {
	selected := make(map[int]bool)
	if containerScope {
		// Never expand from PID 0/1 or from a tenant process into root helpers.
		// Container commands cannot change UID, so UID 1000 is the entire scope; with root users, also the uids they
		// map (all of them are the tenant's: isTenantUID).
		for _, process := range processes {
			if process.pid > 1 && isTenantUID(process.uid) {
				selected[process.pid] = true
			}
		}
		return selected
	}
	if root <= 0 {
		return selected
	}
	selected[root] = true
	for _, process := range processes {
		if previouslyPaused[process.pid] == process.started {
			selected[process.pid] = true
		}
	}
	for changed := true; changed; {
		changed = false
		for _, process := range processes {
			if !selected[process.pid] && (process.group == root || selected[process.parent]) {
				selected[process.pid] = true
				changed = true
			}
		}
	}
	return selected
}

// Local daemons can host several sessions beside unrelated same-UID processes.
// Scope their pause to this shell's group and descendants. The production image
// opts into container-wide UID 1000 scanning in its dedicated PID namespace so
// detached tenant sessions cannot escape suspension.
func (p *persistentShell) pauseProcesses(containerScope bool) error {
	p.pauseMu.Lock()
	defer p.pauseMu.Unlock()
	p.paused.Store(true)
	if p.pausedProcesses == nil {
		p.pausedProcesses = make(map[int]string)
	}
	root := int(p.processPID.Load())
	if !containerScope && root == 0 {
		return nil
	}
	if !containerScope {
		current, err := readTenantProcess(root)
		started, _ := p.processStarted.Load().(string)
		if err != nil || started == "" || current.started != started {
			return nil
		}
	}
	for {
		processes, err := tenantProcesses()
		if err != nil {
			return err
		}
		selected := selectTenantProcesses(processes, root, containerScope, p.pausedProcesses)
		added := false
		for _, process := range processes {
			if !selected[process.pid] || p.pausedProcesses[process.pid] == process.started {
				continue
			}
			current, err := readTenantProcess(process.pid)
			if err != nil || current.started != process.started {
				continue
			}
			if err := syscall.Kill(process.pid, syscall.SIGSTOP); err != nil && err != syscall.ESRCH {
				return err
			}
			p.pausedProcesses[process.pid] = process.started
			added = true
		}
		if !added {
			return nil
		}
	}
}

func (p *persistentShell) resumeProcesses() error {
	p.pauseMu.Lock()
	defer p.pauseMu.Unlock()
	for pid, started := range p.pausedProcesses {
		current, err := readTenantProcess(pid)
		if err != nil || current.started != started {
			delete(p.pausedProcesses, pid)
			continue
		}
		if err := syscall.Kill(pid, syscall.SIGCONT); err != nil && err != syscall.ESRCH {
			return err
		}
		delete(p.pausedProcesses, pid)
	}
	p.paused.Store(false)
	return nil
}

func (p *persistentShell) killPausedProcesses() {
	p.pauseMu.Lock()
	defer p.pauseMu.Unlock()
	for pid, started := range p.pausedProcesses {
		current, err := readTenantProcess(pid)
		if err == nil && current.started == started {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
		delete(p.pausedProcesses, pid)
	}
}

func (d *daemonServer) sessionControl(w http.ResponseWriter, r *http.Request, resume bool) {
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
	var err error
	if resume {
		err = sess.shell.resumeProcesses()
	} else {
		err = sess.shell.pauseProcesses(d.containerProcessScope)
	}
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, "pause_failed", "could not change tenant process state")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"paused": !resume})
}

func (d *daemonServer) handlePause(w http.ResponseWriter, r *http.Request) {
	d.sessionControl(w, r, false)
}
func (d *daemonServer) handleResume(w http.ResponseWriter, r *http.Request) {
	d.sessionControl(w, r, true)
}
