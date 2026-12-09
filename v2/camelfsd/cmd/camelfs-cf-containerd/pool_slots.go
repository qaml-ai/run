package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	// Pooled slots use distinct non-root UIDs/GIDs starting at 2000 so they never collide with root (0)
	// or the single-holder tenant user (1000).
	poolBaseUID         = 2000
	poolBaseGID         = 2000
	poolDefaultMaxSlots = 8
	poolMaxSlotsHardCap = 64
)

func isValidSlotID(id string) bool {
	if len(id) == 0 || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

func slotUID(slotIndex int) uint32 {
	return uint32(poolBaseUID + slotIndex)
}

func slotGID(slotIndex int) uint32 {
	return uint32(poolBaseGID + slotIndex)
}

// slotCredential returns the unprivileged kernel credentials for a pooled slot.
// Zero supplementary groups prevent access to any shared group-owned files.
func slotCredential(slotIndex int) *syscall.Credential {
	return &syscall.Credential{
		Uid:    slotUID(slotIndex),
		Gid:    slotGID(slotIndex),
		Groups: []uint32{},
	}
}

// resolveSlotCwd maps a caller-supplied cwd onto the slot's private workDir and refuses any path
// that escapes it. Empty or "/workspace" resolves to workDir itself.
func resolveSlotCwd(workDir, cwd string) (string, error) {
	if cwd == "" || cwd == "/workspace" {
		return workDir, nil
	}
	if !strings.HasPrefix(cwd, "/workspace/") {
		return "", fmt.Errorf("pooled cwd must be /workspace or inside /workspace")
	}
	rel := strings.TrimPrefix(cwd, "/workspace/")
	clean := filepath.Clean(rel)
	if clean == "." || clean == "" {
		return workDir, nil
	}
	if clean == ".." || strings.HasPrefix(clean, "../") || filepath.IsAbs(clean) {
		return "", fmt.Errorf("pooled cwd escapes /workspace")
	}
	target := filepath.Join(workDir, clean)
	check, err := filepath.Rel(workDir, target)
	if err != nil || check == ".." || strings.HasPrefix(check, "../") {
		return "", fmt.Errorf("pooled cwd escapes /workspace")
	}
	return target, nil
}

func reportedSlotCwd(workDir, actual string) string {
	rel, err := filepath.Rel(workDir, actual)
	if err != nil || rel == ".." || strings.HasPrefix(rel, "../") {
		return "/workspace"
	}
	if rel == "." || rel == "" {
		return "/workspace"
	}
	return "/workspace/" + filepath.ToSlash(rel)
}

type poolSlotState struct {
	mu       sync.Mutex // serializes execs within this slot only; distinct slots run concurrently
	index    int
	slotID   string
	rootDir  string
	workDir  string
	homeDir  string
	tmpDir   string
	cacheDir string
}

type poolSession struct {
	vmID        string
	maxSlots    int
	baseDir     string
	slotsDir    string
	initEnv     map[string]string
	readOnly    bool
	mu          sync.Mutex // guards slots map only; never held while commands execute
	slots       map[int]*poolSlotState
	activeExecs atomic.Int32
	closed      atomic.Bool
}

func (p *poolSession) getOrCreateSlotHandle(index int) *poolSlotState {
	p.mu.Lock()
	defer p.mu.Unlock()
	if s, ok := p.slots[index]; ok {
		return s
	}
	slotRoot := filepath.Join(p.slotsDir, fmt.Sprintf("s%d", index))
	s := &poolSlotState{
		index:    index,
		rootDir:  slotRoot,
		workDir:  filepath.Join(slotRoot, "work"),
		homeDir:  filepath.Join(slotRoot, "home"),
		tmpDir:   filepath.Join(slotRoot, "tmp"),
		cacheDir: filepath.Join(slotRoot, "cache"),
	}
	p.slots[index] = s
	return s
}

func (p *poolSession) close() {
	p.closed.Store(true)
	p.mu.Lock()
	slots := make([]*poolSlotState, 0, len(p.slots))
	for _, s := range p.slots {
		slots = append(slots, s)
	}
	p.mu.Unlock()
	for _, s := range slots {
		s.mu.Lock()
		killSlotProcesses(s.index)
		_ = os.RemoveAll(s.rootDir)
		s.slotID = ""
		s.mu.Unlock()
	}
	if p.baseDir != "" {
		_ = os.RemoveAll(p.baseDir)
	}
}

// killSlotProcesses terminates any lingering processes running under the slot's dedicated UID
// (root mode only; in non-root local tests process-group kill handles cleanup).
func killSlotProcesses(slotIndex int) {
	if os.Geteuid() != 0 {
		return
	}
	uid := int(slotUID(slotIndex))
	procs, err := tenantProcesses()
	if err != nil {
		return
	}
	for _, proc := range procs {
		if proc.pid > 1 && proc.uid == uid {
			_ = syscall.Kill(proc.pid, syscall.SIGKILL)
		}
	}
}

func prepareSlotDirs(s *poolSlotState, readOnly bool) error {
	dirs := []struct {
		path string
		mode os.FileMode
	}{
		{s.rootDir, 0o700},
		{s.workDir, 0o700},
		{s.homeDir, 0o700},
		{s.tmpDir, 0o700},
		{s.cacheDir, 0o700},
	}
	if readOnly {
		dirs[1].mode = 0o500
	}
	asRoot := os.Geteuid() == 0
	uid := int(slotUID(s.index))
	gid := int(slotGID(s.index))
	for _, d := range dirs {
		if err := os.MkdirAll(d.path, d.mode); err != nil {
			return err
		}
		if err := os.Chmod(d.path, d.mode); err != nil {
			return err
		}
		if asRoot {
			if err := os.Chown(d.path, uid, gid); err != nil {
				return err
			}
		}
	}
	return nil
}

// configureSlotCommand prepares an isolated one-shot command for a pooled slot.
// It never inherits the daemon's environment or CAMELFS_DAEMON_TOKEN.
func configureSlotCommand(
	cmd *exec.Cmd,
	slotIndex int,
	slotID string,
	homeDir, tmpDir, cacheDir string,
	initEnv, reqEnv map[string]string,
	asRoot, ipcNS bool,
) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if asRoot {
		cmd.SysProcAttr.Credential = slotCredential(slotIndex)
		if ipcNS {
			cmd.SysProcAttr.Cloneflags = syscall.CLONE_NEWIPC
		}
	}
	defaults := packageCacheEnv(cacheDir)
	defaults["TMPDIR"] = tmpDir
	defaults["TEMP"] = tmpDir
	defaults["TMP"] = tmpDir
	defaults["CAMELRUN_SLOT_ID"] = slotID
	if asRoot {
		slotUser := fmt.Sprintf("slot%d", slotIndex)
		defaults["USER"] = slotUser
		defaults["LOGNAME"] = slotUser
	}
	merged := make(map[string]string, len(initEnv)+len(reqEnv))
	for k, v := range initEnv {
		merged[k] = v
	}
	for k, v := range reqEnv {
		merged[k] = v
	}
	// Never allow caller env to redirect HOME/TMPDIR into another slot or inject daemon credentials.
	delete(merged, "CAMELFS_DAEMON_TOKEN")
	cmd.Env = tenantEnvironmentWithDefaults(homeDir, defaults, currentEnv(), merged)
}

func (s *poolSlotState) resetLocked(newSlotID string, readOnly bool) error {
	killSlotProcesses(s.index)
	if err := os.RemoveAll(s.rootDir); err != nil {
		return err
	}
	if err := prepareSlotDirs(s, readOnly); err != nil {
		return err
	}
	s.slotID = newSlotID
	return nil
}

func (s *poolSlotState) execCommand(
	ctx context.Context,
	slotID, command, cwd string,
	initEnv, reqEnv map[string]string,
	timeoutS int,
	readOnly bool,
) (*execResp, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.slotID != slotID {
		if err := s.resetLocked(slotID, readOnly); err != nil {
			return nil, fmt.Errorf("prepare pool slot: %w", err)
		}
	}

	targetCwd, err := resolveSlotCwd(s.workDir, cwd)
	if err != nil {
		return nil, &slotInputError{msg: err.Error()}
	}
	if info, err := os.Stat(targetCwd); err != nil || !info.IsDir() {
		return nil, &slotInputError{msg: fmt.Sprintf("cwd does not exist: %s", cwd)}
	}
	if timeoutS <= 0 {
		timeoutS = 60
	}

	asRoot := os.Geteuid() == 0
	startCmd := func(ipcNS bool) (*exec.Cmd, *boundedOutput, *boundedOutput, error) {
		cmd := exec.Command("bash", "--noprofile", "--norc", "-c", command)
		cmd.Dir = targetCwd
		configureSlotCommand(cmd, s.index, slotID, s.homeDir, s.tmpDir, s.cacheDir, initEnv, reqEnv, asRoot, ipcNS)
		stdoutBuf := newBoundedOutput(execHeadBytes, execTailBytes)
		stderrBuf := newBoundedOutput(execHeadBytes, execTailBytes)
		cmd.Stdout = stdoutBuf
		cmd.Stderr = stderrBuf
		if err := startTenantCommand(cmd); err != nil {
			return nil, nil, nil, err
		}
		return cmd, stdoutBuf, stderrBuf, nil
	}

	cmd, stdoutBuf, stderrBuf, err := startCmd(asRoot)
	if err != nil && asRoot && (errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EINVAL)) {
		// Fallback if container seccomp blocks CLONE_NEWIPC while retaining UID + no_new_privs isolation.
		cmd, stdoutBuf, stderrBuf, err = startCmd(false)
	}
	if err != nil {
		return nil, fmt.Errorf("start slot command: %w", err)
	}

	done := make(chan error, 1)
	go func() {
		done <- cmd.Wait()
	}()

	timer := time.NewTimer(time.Duration(timeoutS) * time.Second)
	defer timer.Stop()

	killAndDrain := func() {
		if cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		killSlotProcesses(s.index)
		drain := time.NewTimer(time.Second)
		defer drain.Stop()
		select {
		case <-done:
		case <-drain.C:
		}
	}

	select {
	case waitErr := <-done:
		// Reap any detached background children spawned by the command before returning the slot.
		if cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		killSlotProcesses(s.index)
		exitCode := 0
		if waitErr != nil {
			var exitErr *exec.ExitError
			if errors.As(waitErr, &exitErr) {
				exitCode = exitErr.ExitCode()
			} else {
				return nil, fmt.Errorf("wait slot command: %w", waitErr)
			}
		}
		return &execResp{
			ExitCode:        exitCode,
			Stdout:          stdoutBuf.String(),
			Stderr:          stderrBuf.String(),
			Cwd:             reportedSlotCwd(s.workDir, targetCwd),
			TimedOut:        false,
			StdoutTruncated: stdoutBuf.Truncated(),
			StderrTruncated: stderrBuf.Truncated(),
			StdoutBytes:     stdoutBuf.Total(),
			StderrBytes:     stderrBuf.Total(),
		}, nil
	case <-timer.C:
		killAndDrain()
		return &execResp{
			ExitCode:        124,
			Stdout:          stdoutBuf.String(),
			Stderr:          stderrBuf.String(),
			Cwd:             reportedSlotCwd(s.workDir, targetCwd),
			TimedOut:        true,
			StdoutTruncated: stdoutBuf.Truncated(),
			StderrTruncated: stderrBuf.Truncated(),
			StdoutBytes:     stdoutBuf.Total(),
			StderrBytes:     stderrBuf.Total(),
		}, nil
	case <-ctx.Done():
		killAndDrain()
		return nil, ctx.Err()
	}
}

type slotInputError struct {
	msg string
}

func (e *slotInputError) Error() string { return e.msg }

func (d *daemonServer) getPool(vmID string) (*poolSession, bool) {
	d.mu.RLock()
	p := d.pool
	d.mu.RUnlock()
	if p == nil || p.closed.Load() || p.vmID != vmID {
		return nil, false
	}
	return p, true
}

func (d *daemonServer) handlePoolInit(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID     string            `json:"vmId"`
		MaxSlots int               `json:"maxSlots"`
		Env      map[string]string `json:"env"`
		ReadOnly bool              `json:"readOnly"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	if req.VMID == "" {
		req.VMID = r.Header.Get("X-Camel-Vm-Id")
	}
	if !isValidVMID(req.VMID) {
		writeErr(w, http.StatusBadRequest, "invalid_request", "valid vmId is required")
		return
	}
	maxSlots := req.MaxSlots
	if maxSlots <= 0 {
		maxSlots = poolDefaultMaxSlots
	}
	if maxSlots > poolMaxSlotsHardCap {
		writeErr(w, http.StatusBadRequest, "invalid_request", fmt.Sprintf("maxSlots must be <= %d", poolMaxSlotsHardCap))
		return
	}

	d.mountMu.Lock()
	defer d.mountMu.Unlock()
	d.mu.Lock()
	if len(d.sessions) > 0 || len(d.mounting) > 0 {
		d.mu.Unlock()
		writeErr(w, http.StatusConflict, "container_occupied", "container already hosts a single-holder VM session")
		return
	}
	if d.pool != nil {
		existing := d.pool
		d.mu.Unlock()
		if existing.vmID != req.VMID {
			writeErr(w, http.StatusConflict, "container_occupied", "container already hosts another pooled VM")
			return
		}
		if existing.readOnly != req.ReadOnly {
			writeErr(w, http.StatusConflict, "access_mismatch", "pooled VM is initialized with a different readOnly policy")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":       true,
			"vmId":     existing.vmID,
			"maxSlots": existing.maxSlots,
			"mode":     "pooled",
			"readOnly": existing.readOnly,
			"envKey":   mountedEnvKey(),
		})
		return
	}
	d.mu.Unlock()

	baseDir := filepath.Join(d.rootDir, "pool", req.VMID)
	slotsDir := filepath.Join(baseDir, "slots")
	for _, dir := range []string{filepath.Join(d.rootDir, "pool"), baseDir, slotsDir} {
		if err := os.MkdirAll(dir, 0o711); err != nil {
			writeErr(w, http.StatusInternalServerError, "internal", err.Error())
			return
		}
		if err := os.Chmod(dir, 0o711); err != nil {
			writeErr(w, http.StatusInternalServerError, "internal", err.Error())
			return
		}
	}
	initEnv := make(map[string]string, len(req.Env))
	for k, v := range req.Env {
		if k != "CAMELFS_DAEMON_TOKEN" {
			initEnv[k] = v
		}
	}
	pool := &poolSession{
		vmID:     req.VMID,
		maxSlots: maxSlots,
		baseDir:  baseDir,
		slotsDir: slotsDir,
		initEnv:  initEnv,
		readOnly: req.ReadOnly,
		slots:    make(map[int]*poolSlotState, maxSlots),
	}
	d.mu.Lock()
	d.pool = pool
	d.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"vmId":     pool.vmID,
		"maxSlots": pool.maxSlots,
		"mode":     "pooled",
		"readOnly": pool.readOnly,
		"envKey":   mountedEnvKey(),
	})
}

func (d *daemonServer) handlePoolExec(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID      string            `json:"vmId"`
		SlotIndex int               `json:"slotIndex"`
		SlotID    string            `json:"slotId"`
		Command   string            `json:"command"`
		Cwd       string            `json:"cwd"`
		Env       map[string]string `json:"env"`
		TimeoutS  int               `json:"timeoutS"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	pool, ok := d.getPool(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "pooled vm session not found")
		return
	}
	if req.SlotIndex < 0 || req.SlotIndex >= pool.maxSlots {
		writeErr(w, http.StatusBadRequest, "invalid_request", fmt.Sprintf("slotIndex %d out of range [0, %d)", req.SlotIndex, pool.maxSlots))
		return
	}
	if !isValidSlotID(req.SlotID) {
		writeErr(w, http.StatusBadRequest, "invalid_request", "valid slotId is required")
		return
	}

	slot := pool.getOrCreateSlotHandle(req.SlotIndex)
	pool.activeExecs.Add(1)
	defer pool.activeExecs.Add(-1)

	res, err := slot.execCommand(r.Context(), req.SlotID, req.Command, req.Cwd, pool.initEnv, req.Env, req.TimeoutS, pool.readOnly)
	if err != nil {
		var inputErr *slotInputError
		if errors.As(err, &inputErr) {
			writeErr(w, http.StatusBadRequest, "invalid_request", inputErr.msg)
			return
		}
		if pool.closed.Load() {
			writeErr(w, http.StatusGone, "vm_lost", "pooled vm session closed")
			return
		}
		writeErr(w, http.StatusInternalServerError, "exec_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (d *daemonServer) handlePoolReleaseSlot(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID      string `json:"vmId"`
		SlotIndex int    `json:"slotIndex"`
		SlotID    string `json:"slotId"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	pool, ok := d.getPool(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "pooled vm session not found")
		return
	}
	if req.SlotIndex < 0 || req.SlotIndex >= pool.maxSlots {
		writeErr(w, http.StatusBadRequest, "invalid_request", "slotIndex out of range")
		return
	}
	slot := pool.getOrCreateSlotHandle(req.SlotIndex)
	slot.mu.Lock()
	if req.SlotID == "" || slot.slotID == req.SlotID {
		killSlotProcesses(slot.index)
		_ = os.RemoveAll(slot.rootDir)
		slot.slotID = ""
	}
	slot.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (d *daemonServer) handlePoolUnmount(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID string `json:"vmId"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req)
	d.mountMu.Lock()
	defer d.mountMu.Unlock()
	d.mu.Lock()
	pool := d.pool
	if pool != nil && (req.VMID == "" || pool.vmID == req.VMID) {
		d.pool = nil
	} else {
		pool = nil
	}
	d.mu.Unlock()
	if pool != nil {
		pool.close()
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (d *daemonServer) handlePoolStats(w http.ResponseWriter, r *http.Request) {
	vmID := r.URL.Query().Get("vmId")
	pool, ok := d.getPool(vmID)
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "pooled vm session not found")
		return
	}
	pool.mu.Lock()
	allocated := len(pool.slots)
	pool.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{
		"vmId":           pool.vmID,
		"maxSlots":       pool.maxSlots,
		"allocatedSlots": allocated,
		"activeExecs":    pool.activeExecs.Load(),
	})
}
