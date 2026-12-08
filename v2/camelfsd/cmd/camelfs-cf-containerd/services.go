package main

// Background services: long-running processes an agent's sandbox declares (`sandbox.services`), started by the
// daemon when a VM session mounts and supervised until it unmounts. A new container (a re-wake after the idle reaper
// stopped the last one, a lost VM) mounts again, so its services start again: every VM of the agent has them.
//
// A service runs as the tenant (uid 1000, no_new_privs, the shell's environment), in a process group of its own, so a
// command's timeout (which kills the shell's group) never touches it. Its output goes to a log under servicesDir that
// the daemon rotates at serviceLogBytes (one older file kept); status.json beside the logs holds every service's
// state. Both are root-owned and world-readable: the agent reads them with its own tools. A service that exits is
// restarted under its policy with exponential backoff (serviceBackoffMin..serviceBackoffMax), so a crash loop costs a
// start every 30 s at most. A command waits for the services' first readiness, bounded by their ready timeouts and by
// the command's own timeout, and then runs whatever state they are in: a broken service never wedges a command, and a
// line on the command's stderr names the service that is not ready and its log.
//
// Services never count as activity: the Worker's idle reaper stops the VM on command idleness alone, services and all.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	maxServices              = 8
	maxServiceCommandBytes   = 64 * 1024
	maxServiceEnvVars        = 100
	defaultServiceReadyS     = 30
	maxServiceReadyS         = 300
	serviceLogBytes          = 1 << 20 // rotate at 1 MiB; with the one older file, 2 MiB per service at most
	serviceBackoffMin        = time.Second
	serviceBackoffMax        = 30 * time.Second
	serviceStableAfter       = 60 * time.Second // a run this long resets the backoff
	serviceStopGrace         = 5 * time.Second
	serviceReadyProbeEvery   = 250 * time.Millisecond
	serviceReadyProbeTimeout = 5 * time.Second
	// containerServicesDir is where a dedicated container keeps the logs and status (a known path for the agent).
	containerServicesDir = "/run/camelrun/services"
)

var serviceNameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)
var serviceEnvNameRE = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)

type serviceReady struct {
	// Command: a shell command that exits 0 once the service is ready. Port: a TCP port on 127.0.0.1 that accepts.
	Command  string `json:"command,omitempty"`
	Port     int    `json:"port,omitempty"`
	TimeoutS int    `json:"timeoutS,omitempty"`
}

type serviceSpec struct {
	Name    string            `json:"name"`
	Command string            `json:"command"`
	Cwd     string            `json:"cwd,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
	Ready   *serviceReady     `json:"ready,omitempty"`
	// Restart: "always" (the default), "on-failure" (not after exit 0) or "never".
	Restart string `json:"restart,omitempty"`
}

func validateServices(specs []serviceSpec) error {
	if len(specs) > maxServices {
		return fmt.Errorf("at most %d services", maxServices)
	}
	seen := map[string]bool{}
	for i := range specs {
		s := &specs[i]
		if !serviceNameRE.MatchString(s.Name) {
			return fmt.Errorf("services[%d].name must be lower-case letters, digits, '-' and '_' (at most 63)", i)
		}
		if seen[s.Name] {
			return fmt.Errorf("services[%d].name %q is repeated", i, s.Name)
		}
		seen[s.Name] = true
		if strings.TrimSpace(s.Command) == "" || len(s.Command) > maxServiceCommandBytes || strings.ContainsRune(s.Command, 0) {
			return fmt.Errorf("service %q: command must be a non-empty command of at most %d bytes", s.Name, maxServiceCommandBytes)
		}
		if s.Cwd != "" && (!strings.HasPrefix(s.Cwd, "/") || strings.ContainsRune(s.Cwd, 0) || len(s.Cwd) > 1024) {
			return fmt.Errorf("service %q: cwd must be an absolute path", s.Name)
		}
		if len(s.Env) > maxServiceEnvVars {
			return fmt.Errorf("service %q: at most %d env variables", s.Name, maxServiceEnvVars)
		}
		for k, v := range s.Env {
			if !serviceEnvNameRE.MatchString(k) || k == "PATH" || k == "HOME" || strings.HasPrefix(k, "CAMELFS_") || strings.ContainsRune(v, 0) {
				return fmt.Errorf("service %q: env variable %q is not allowed", s.Name, k)
			}
		}
		switch s.Restart {
		case "":
			s.Restart = "always"
		case "always", "on-failure", "never":
		default:
			return fmt.Errorf("service %q: restart must be always, on-failure or never", s.Name)
		}
		if r := s.Ready; r != nil {
			if (r.Command == "") == (r.Port == 0) {
				return fmt.Errorf("service %q: ready needs exactly one of command or port", s.Name)
			}
			if r.Port < 0 || r.Port > 65535 || len(r.Command) > maxServiceCommandBytes || strings.ContainsRune(r.Command, 0) {
				return fmt.Errorf("service %q: invalid ready check", s.Name)
			}
			if r.TimeoutS < 0 || r.TimeoutS > maxServiceReadyS {
				return fmt.Errorf("service %q: ready.timeoutS must be at most %d", s.Name, maxServiceReadyS)
			}
		}
	}
	return nil
}

// serviceStatus is one service's state as status.json and GET /services report it.
type serviceStatus struct {
	Name string `json:"name"`
	// State: starting (running, not yet ready), ready, unready (its ready check timed out; still running and
	// checked), backoff (exited, restarting after a delay), exited (exited, not restarted under its policy), stopped.
	State     string `json:"state"`
	Pid       int    `json:"pid,omitempty"`
	Restarts  int    `json:"restarts"`
	ExitCode  *int   `json:"exitCode,omitempty"`
	Error     string `json:"error,omitempty"`
	StartedAt int64  `json:"startedAt,omitempty"`
	ReadyAt   int64  `json:"readyAt,omitempty"`
	// ReadyMs: from the session's mount to the service's first readiness.
	ReadyMs int64  `json:"readyMs,omitempty"`
	Log     string `json:"log"`
}

type supervisedService struct {
	spec     serviceSpec
	mu       sync.Mutex
	status   serviceStatus
	settled  chan struct{} // closed at first readiness, ready timeout or final exit
	settleMu sync.Once
	proc     *exec.Cmd
}

func (s *supervisedService) settle() { s.settleMu.Do(func() { close(s.settled) }) }

func (s *supervisedService) snapshot() serviceStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.status
	if st.ExitCode != nil {
		c := *st.ExitCode
		st.ExitCode = &c
	}
	return st
}

// serviceSupervisor runs one VM session's services.
type serviceSupervisor struct {
	dir       string
	workspace string // the session's mount directory (/workspace for the tenant)
	home      string
	defaults  map[string]string
	initEnv   map[string]string
	key       string
	started   time.Time
	services  []*supervisedService
	stop      chan struct{}
	stopOnce  sync.Once
	wg        sync.WaitGroup
	statusMu  sync.Mutex
	// sandbox: a root users VM's root (rootns.go); its services start there as root of a user namespace.
	sandbox *sandboxRoot
}

func newServiceSupervisor(dir, workspace, home string, defaults, initEnv map[string]string, key string, specs []serviceSpec) *serviceSupervisor {
	sup := &serviceSupervisor{dir: dir, workspace: workspace, home: home, defaults: defaults, initEnv: initEnv, key: key,
		started: time.Now(), stop: make(chan struct{})}
	for _, spec := range specs {
		sup.services = append(sup.services, &supervisedService{
			spec:    spec,
			settled: make(chan struct{}),
			status:  serviceStatus{Name: spec.Name, State: "starting", Log: filepath.Join(dir, spec.Name+".log")},
		})
	}
	return sup
}

// prepareServicesDir makes dir root-owned 0755 (as root) and empty of earlier files; nothing in it follows a link.
func prepareServicesDir(dir string) error {
	if err := os.MkdirAll(filepath.Dir(dir), 0o755); err != nil {
		return err
	}
	if fi, err := os.Lstat(dir); err == nil && (!fi.IsDir() || fi.Mode()&os.ModeSymlink != 0) {
		return fmt.Errorf("%s is not a directory", dir)
	}
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	if err := os.Mkdir(dir, 0o755); err != nil {
		return err
	}
	return os.Chmod(dir, 0o755)
}

func (sup *serviceSupervisor) start() error {
	if err := prepareServicesDir(sup.dir); err != nil {
		return err
	}
	sup.writeStatus()
	for _, s := range sup.services {
		sup.wg.Add(1)
		go sup.run(s)
	}
	return nil
}

// Stop ends every service: SIGTERM to its process group, SIGKILL after serviceStopGrace. Waits for them.
func (sup *serviceSupervisor) Stop() {
	if sup == nil {
		return
	}
	sup.stopOnce.Do(func() { close(sup.stop) })
	sup.wg.Wait()
}

func (sup *serviceSupervisor) stopping() bool {
	select {
	case <-sup.stop:
		return true
	default:
		return false
	}
}

func (sup *serviceSupervisor) update(s *supervisedService, f func(*serviceStatus)) {
	s.mu.Lock()
	f(&s.status)
	s.mu.Unlock()
	sup.writeStatus()
}

func (sup *serviceSupervisor) Statuses() []serviceStatus {
	if sup == nil {
		return []serviceStatus{}
	}
	out := make([]serviceStatus, 0, len(sup.services))
	for _, s := range sup.services {
		out = append(out, s.snapshot())
	}
	return out
}

func (sup *serviceSupervisor) writeStatus() {
	sup.statusMu.Lock()
	defer sup.statusMu.Unlock()
	data, _ := json.MarshalIndent(map[string]any{"services": sup.Statuses()}, "", "  ")
	tmp := filepath.Join(sup.dir, ".status.json.tmp")
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC|syscall.O_NOFOLLOW, 0o644)
	if err != nil {
		return
	}
	_, werr := f.Write(append(data, '\n'))
	_ = f.Close()
	if werr == nil {
		_ = os.Rename(tmp, filepath.Join(sup.dir, "status.json"))
	}
}

// tenantDir maps /workspace paths onto the session's mount directory.
func (sup *serviceSupervisor) tenantDir(cwd string) string {
	switch {
	case cwd == "" || cwd == "/workspace":
		return sup.workspace
	case strings.HasPrefix(cwd, "/workspace/"):
		return filepath.Join(sup.workspace, strings.TrimPrefix(cwd, "/workspace/"))
	}
	return cwd
}

// tenantCommand is `bash -c` of the command in its cwd, as the tenant. The child starts in "/" and changes directory
// itself: a child that starts in the daemon's FUSE workspace can deadlock the daemon (see ensureStartedLocked).
func (sup *serviceSupervisor) tenantCommand(spec serviceSpec, command string) *exec.Cmd {
	script := "cd -- " + shellQuote(sup.tenantDir(spec.Cwd)) + " || exit 125\n" + command
	cmd := exec.Command("bash", "--noprofile", "--norc", "-c", script)
	cmd.Dir = "/"
	env := map[string]string{}
	for k, v := range sup.initEnv {
		env[k] = v
	}
	for k, v := range spec.Env {
		env[k] = v
	}
	configureTenantCommandWithDefaults(cmd, sup.home, sup.defaults, env)
	if sup.sandbox != nil {
		sup.sandbox.configureCommand(cmd)
	}
	return cmd
}

func (sup *serviceSupervisor) sleep(d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-sup.stop:
		return false
	case <-t.C:
		return true
	}
}

func (sup *serviceSupervisor) run(s *supervisedService) {
	defer sup.wg.Done()
	defer s.settle()
	logw := &rotatingLog{path: s.status.Log, max: serviceLogBytes}
	defer logw.Close()
	readyTimeout := time.Duration(defaultServiceReadyS) * time.Second
	if s.spec.Ready != nil && s.spec.Ready.TimeoutS > 0 {
		readyTimeout = time.Duration(s.spec.Ready.TimeoutS) * time.Second
	}
	readyDeadline := sup.started.Add(readyTimeout)
	backoff := serviceBackoffMin
	for attempt := 0; ; attempt++ {
		if sup.stopping() {
			sup.update(s, func(st *serviceStatus) { st.State, st.Pid = "stopped", 0 })
			return
		}
		began := time.Now()
		code, err := sup.runOnce(s, logw, readyDeadline, attempt)
		if sup.stopping() {
			sup.update(s, func(st *serviceStatus) { st.State, st.Pid = "stopped", 0 })
			return
		}
		fmt.Fprintf(logw, "\n[camelrun: service %s exited: %s]\n", s.spec.Name, exitText(code, err))
		restart := s.spec.Restart == "always" || (s.spec.Restart == "on-failure" && (err != nil || code != 0))
		sup.update(s, func(st *serviceStatus) {
			st.Pid = 0
			if err == nil {
				c := code
				st.ExitCode = &c
				st.Error = ""
			} else {
				st.ExitCode = nil
				st.Error = truncate(err.Error(), 500)
			}
			if restart {
				st.State = "backoff"
			} else {
				st.State = "exited"
			}
		})
		if !restart {
			return
		}
		if time.Since(began) >= serviceStableAfter {
			backoff = serviceBackoffMin
		}
		if !sup.sleep(backoff) {
			sup.update(s, func(st *serviceStatus) { st.State = "stopped" })
			return
		}
		backoff *= 2
		if backoff > serviceBackoffMax {
			backoff = serviceBackoffMax
		}
		sup.update(s, func(st *serviceStatus) { st.Restarts++ })
	}
}

func exitText(code int, err error) string {
	if err != nil {
		return err.Error()
	}
	return "exit " + strconv.Itoa(code)
}

// runOnce starts the service, checks its readiness, and waits for it to exit (or the supervisor to stop it).
func (sup *serviceSupervisor) runOnce(s *supervisedService, logw io.Writer, readyDeadline time.Time, attempt int) (int, error) {
	cmd := sup.tenantCommand(s.spec, s.spec.Command)
	pr, pw, err := os.Pipe()
	if err != nil {
		return 0, err
	}
	cmd.Stdout, cmd.Stderr = pw, pw
	if err := startSandboxed(cmd, sup.sandbox); err != nil {
		_ = pr.Close()
		_ = pw.Close()
		return 0, fmt.Errorf("start: %w", err)
	}
	_ = pw.Close()
	copied := make(chan struct{})
	go func() {
		defer close(copied)
		_, _ = io.Copy(logw, pr)
		_ = pr.Close()
	}()
	pid := cmd.Process.Pid
	sup.update(s, func(st *serviceStatus) {
		st.Pid, st.StartedAt, st.ExitCode, st.Error, st.State = pid, time.Now().UnixMilli(), nil, "", "starting"
	})
	log.Printf(`{"event":"camelfs_service_started","service":%q,"pid":%d,"attempt":%d}`, s.spec.Name, pid, attempt)

	exited := make(chan struct{})
	readyDone := make(chan struct{})
	go func() {
		defer close(readyDone)
		sup.awaitReady(s, exited, readyDeadline)
	}()
	waitErr := make(chan error, 1)
	go func() { waitErr <- cmd.Wait() }()

	var werr error
	select {
	case werr = <-waitErr:
	case <-sup.stop:
		_ = syscall.Kill(-pid, syscall.SIGTERM)
		t := time.NewTimer(serviceStopGrace)
		select {
		case werr = <-waitErr:
		case <-t.C:
			_ = syscall.Kill(-pid, syscall.SIGKILL)
			werr = <-waitErr
		}
		t.Stop()
	}
	close(exited)
	<-readyDone
	// The group may hold children that outlived the service's main process (a daemonizing service): end them, so a
	// restart never runs beside its own leftovers.
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	// The pipe closes when the last holder exits; leftovers in other groups could hold it open, so stop waiting.
	select {
	case <-copied:
	case <-time.After(time.Second):
		_ = pr.Close()
	}
	var ee *exec.ExitError
	if werr == nil {
		return 0, nil
	}
	if errors.As(werr, &ee) {
		if ws, ok := ee.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
			return 128 + int(ws.Signal()), nil
		}
		return ee.ExitCode(), nil
	}
	return 0, werr
}

// awaitReady marks the service ready once its check passes (at once without one), unready at the deadline (still
// checked after that, so a slow service turns ready later), and settles it for the commands waiting on it.
func (sup *serviceSupervisor) awaitReady(s *supervisedService, exited <-chan struct{}, deadline time.Time) {
	markReady := func() {
		now := time.Now()
		sup.update(s, func(st *serviceStatus) {
			st.State, st.ReadyAt = "ready", now.UnixMilli()
			if st.ReadyMs == 0 {
				st.ReadyMs = now.Sub(sup.started).Milliseconds()
			}
		})
		s.settle()
	}
	if s.spec.Ready == nil {
		markReady()
		return
	}
	unready := false
	for {
		if sup.check(s.spec, exited) {
			select {
			case <-exited:
				return
			default:
			}
			markReady()
			return
		}
		if !unready && time.Now().After(deadline) {
			unready = true
			sup.update(s, func(st *serviceStatus) { st.State = "unready" })
			s.settle()
		}
		t := time.NewTimer(serviceReadyProbeEvery)
		select {
		case <-exited:
			t.Stop()
			return
		case <-sup.stop:
			t.Stop()
			return
		case <-t.C:
		}
	}
}

func (sup *serviceSupervisor) check(spec serviceSpec, exited <-chan struct{}) bool {
	r := spec.Ready
	if r.Port > 0 {
		c, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(r.Port)), 500*time.Millisecond)
		if err != nil {
			return false
		}
		_ = c.Close()
		return true
	}
	cmd := sup.tenantCommand(spec, r.Command)
	cmd.Stdout, cmd.Stderr = nil, nil
	if err := startSandboxed(cmd, sup.sandbox); err != nil {
		return false
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	t := time.NewTimer(serviceReadyProbeTimeout)
	defer t.Stop()
	select {
	case err := <-done:
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		return err == nil
	case <-t.C:
	case <-exited:
	case <-sup.stop:
	}
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	<-done
	return false
}

// WaitLimit is how much longer a command may wait for the services' first readiness: the longest ready timeout,
// counted from the mount.
func (sup *serviceSupervisor) WaitLimit() time.Duration {
	if sup == nil {
		return 0
	}
	var longest time.Duration
	for _, s := range sup.services {
		d := time.Duration(defaultServiceReadyS) * time.Second
		if s.spec.Ready != nil && s.spec.Ready.TimeoutS > 0 {
			d = time.Duration(s.spec.Ready.TimeoutS) * time.Second
		}
		if d > longest {
			longest = d
		}
	}
	left := longest - time.Since(sup.started)
	if left < 0 {
		return 0
	}
	return left
}

// AwaitSettled waits until every service settled (ready, past its ready timeout, or exited for good), at most
// `limit` or until ctx ends. It returns one line per service that is not ready then, for the command's stderr.
func (sup *serviceSupervisor) AwaitSettled(ctx context.Context, limit time.Duration) []string {
	if sup == nil || len(sup.services) == 0 {
		return nil
	}
	t := time.NewTimer(limit)
	defer t.Stop()
	for _, s := range sup.services {
		select {
		case <-s.settled:
			continue
		case <-ctx.Done():
		case <-t.C:
		}
		break
	}
	var notes []string
	for _, s := range sup.services {
		st := s.snapshot()
		if st.State == "ready" {
			continue
		}
		detail := st.State
		switch {
		case st.Error != "":
			detail += ": " + st.Error
		case st.ExitCode != nil:
			detail += fmt.Sprintf(" after exit %d", *st.ExitCode)
		}
		if st.Restarts > 0 {
			detail += fmt.Sprintf(", %d restarts", st.Restarts)
		}
		notes = append(notes, fmt.Sprintf("camelrun: service %q is not ready (%s); log: %s", st.Name, detail, st.Log))
	}
	sort.Strings(notes)
	return notes
}

// TailLog returns at most max bytes from the end of the service's log (the older file first when the current one is
// shorter), and whether the name is a service.
func (sup *serviceSupervisor) TailLog(name string, max int64) (string, bool) {
	if sup == nil {
		return "", false
	}
	for _, s := range sup.services {
		if s.spec.Name != name {
			continue
		}
		path := s.status.Log
		cur := readTail(path, max)
		if int64(len(cur)) < max {
			cur = readTail(path+".1", max-int64(len(cur))) + cur
		}
		return cur, true
	}
	return "", false
}

func readTail(path string, max int64) string {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return ""
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return ""
	}
	off := fi.Size() - max
	if off < 0 {
		off = 0
	}
	buf := make([]byte, fi.Size()-off)
	n, _ := f.ReadAt(buf, off)
	return string(buf[:n])
}

// rotatingLog appends to path and moves it to path.1 when it reaches max bytes.
type rotatingLog struct {
	mu   sync.Mutex
	path string
	max  int64
	f    *os.File
	size int64
}

func (l *rotatingLog) Write(p []byte) (int, error) {
	n := len(p)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.f != nil && l.size+int64(len(p)) > l.max {
		_ = l.f.Close()
		l.f = nil
		_ = os.Rename(l.path, l.path+".1")
	}
	if l.f == nil {
		f, err := os.OpenFile(l.path, os.O_WRONLY|os.O_CREATE|os.O_APPEND|syscall.O_NOFOLLOW, 0o644)
		if err != nil {
			return n, nil // a log that cannot be written never blocks the service
		}
		fi, _ := f.Stat()
		l.f, l.size = f, 0
		if fi != nil {
			l.size = fi.Size()
		}
	}
	if int64(len(p)) > l.max {
		p = p[int64(len(p))-l.max:]
	}
	w, _ := l.f.Write(p)
	l.size += int64(w)
	return n, nil
}

func (l *rotatingLog) Close() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.f != nil {
		_ = l.f.Close()
		l.f = nil
	}
}

const maxServiceLogTailBytes = 256 * 1024

// handleServices answers POST /services { vmId, logs?: { name, tailBytes? } }: every service's status and, when asked,
// the tail of one service's log (at most maxServiceLogTailBytes, 64 KiB by default).
func (d *daemonServer) handleServices(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID string `json:"vmId"`
		Logs *struct {
			Name      string `json:"name"`
			TailBytes int64  `json:"tailBytes"`
		} `json:"logs"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", "vmId is required")
		return
	}
	sess, ok := d.getSession(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "vm session not found")
		return
	}
	out := map[string]any{"services": sess.services.Statuses()}
	if req.Logs != nil {
		n := req.Logs.TailBytes
		if n <= 0 {
			n = 64 * 1024
		}
		if n > maxServiceLogTailBytes {
			n = maxServiceLogTailBytes
		}
		tail, found := sess.services.TailLog(req.Logs.Name, n)
		if !found {
			writeErr(w, http.StatusNotFound, "service_not_found", "no service named "+strconv.Quote(req.Logs.Name))
			return
		}
		out["log"] = map[string]any{"name": req.Logs.Name, "tail": strings.ToValidUTF8(tail, "\uFFFD")}
	}
	writeJSON(w, http.StatusOK, out)
}
