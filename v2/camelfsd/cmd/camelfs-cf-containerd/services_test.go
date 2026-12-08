package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func testSupervisor(t *testing.T, specs ...serviceSpec) (*serviceSupervisor, string) {
	t.Helper()
	if err := validateServices(specs); err != nil {
		t.Fatal(err)
	}
	ws := filepath.Join(tenantReachableRoot(t), "ws")
	if err := os.Mkdir(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	owner := tenantFileOwner()
	if err := os.Chown(ws, int(owner.UID), int(owner.GID)); err != nil {
		t.Fatal(err)
	}
	sup := newServiceSupervisor(filepath.Join(t.TempDir(), "services"), ws, ws, nil, map[string]string{"FROM_MOUNT": "m"}, "k1", specs)
	if err := sup.start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(sup.Stop)
	return sup, ws
}

func waitFor(t *testing.T, what string, d time.Duration, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(d)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func alive(pid int) bool { return pid > 0 && syscall.Kill(pid, 0) == nil }

func TestValidateServices(t *testing.T) {
	ok := []serviceSpec{{Name: "db", Command: "sleep 1"}}
	if err := validateServices(ok); err != nil || ok[0].Restart != "always" {
		t.Fatalf("valid: %v %q", err, ok[0].Restart)
	}
	bad := map[string][]serviceSpec{
		"name":       {{Name: "Bad Name", Command: "x"}},
		"repeated":   {{Name: "a", Command: "x"}, {Name: "a", Command: "y"}},
		"command":    {{Name: "a", Command: "  "}},
		"cwd":        {{Name: "a", Command: "x", Cwd: "rel"}},
		"restart":    {{Name: "a", Command: "x", Restart: "sometimes"}},
		"ready both": {{Name: "a", Command: "x", Ready: &serviceReady{Command: "true", Port: 1}}},
		"ready none": {{Name: "a", Command: "x", Ready: &serviceReady{}}},
		"timeout":    {{Name: "a", Command: "x", Ready: &serviceReady{Port: 5, TimeoutS: 301}}},
		"env":        {{Name: "a", Command: "x", Env: map[string]string{"CAMELFS_X": "1"}}},
	}
	for name, specs := range bad {
		if err := validateServices(specs); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	many := make([]serviceSpec, maxServices+1)
	for i := range many {
		many[i] = serviceSpec{Name: "s" + strconv.Itoa(i), Command: "x"}
	}
	if validateServices(many) == nil {
		t.Error("too many services accepted")
	}
}

// A service with a ready command: it starts in its cwd with the mount's and its own variables, turns ready once the
// check passes, writes its output to its log and status.json, and is stopped (its whole group) by Stop.
func TestServiceReadyCommandLogsAndStop(t *testing.T) {
	sup, ws := testSupervisor(t, serviceSpec{
		Name:    "web",
		Command: "echo started $FROM_MOUNT $OWN; sleep 0.3; touch ready; sleep 1000 & wait",
		Env:     map[string]string{"OWN": "o"},
		Ready:   &serviceReady{Command: "test -f ready", TimeoutS: 10},
	})
	if notes := sup.AwaitSettled(context.Background(), 10*time.Second); len(notes) != 0 {
		t.Fatalf("not ready: %v", notes)
	}
	st := sup.Statuses()[0]
	if st.State != "ready" || st.Pid == 0 || st.ReadyMs < 300 {
		t.Fatalf("status: %+v", st)
	}
	if _, err := os.Stat(filepath.Join(ws, "ready")); err != nil {
		t.Fatalf("cwd is not the workspace: %v", err)
	}
	if log, _ := sup.TailLog("web", 1024); !strings.Contains(log, "started m o") {
		t.Fatalf("log: %q", log)
	}
	raw, err := os.ReadFile(filepath.Join(sup.dir, "status.json"))
	if err != nil || !strings.Contains(string(raw), `"ready"`) {
		t.Fatalf("status.json: %s %v", raw, err)
	}
	pid := st.Pid
	sup.Stop()
	if alive(pid) {
		t.Fatalf("service %d survived Stop", pid)
	}
	if st := sup.Statuses()[0]; st.State != "stopped" {
		t.Fatalf("after stop: %+v", st)
	}
}

// A crashing service is restarted with backoff and never settles as ready; a command's wait is bounded and the note
// names the service and its log.
func TestServiceCrashLoopIsBounded(t *testing.T) {
	sup, _ := testSupervisor(t, serviceSpec{Name: "crash", Command: "echo boom; exit 3", Ready: &serviceReady{Port: 1, TimeoutS: 60}})
	start := time.Now()
	notes := sup.AwaitSettled(context.Background(), 300*time.Millisecond)
	if time.Since(start) > 2*time.Second || len(notes) != 1 || !strings.Contains(notes[0], `"crash" is not ready`) || !strings.Contains(notes[0], "crash.log") {
		t.Fatalf("notes %v after %v", notes, time.Since(start))
	}
	// The restart count moves before the restarted process writes: wait for its output, not the counter.
	var log string
	waitFor(t, "a restart's output", 5*time.Second, func() bool {
		log, _ = sup.TailLog("crash", 4096)
		return sup.Statuses()[0].Restarts >= 1 && strings.Count(log, "boom") >= 2
	})
	if !strings.Contains(log, "exited: exit 3") {
		t.Fatalf("log: %q", log)
	}
}

// restart: never and on-failure after a clean exit settle at once as exited.
func TestServiceRestartPolicies(t *testing.T) {
	sup, _ := testSupervisor(t,
		serviceSpec{Name: "once", Command: "exit 0", Restart: "on-failure"},
		serviceSpec{Name: "never", Command: "exit 2", Restart: "never"},
	)
	waitFor(t, "both exited", 5*time.Second, func() bool {
		s := sup.Statuses()
		return s[0].State == "exited" && s[1].State == "exited"
	})
	time.Sleep(1500 * time.Millisecond)
	for _, st := range sup.Statuses() {
		if st.Restarts != 0 || st.State != "exited" {
			t.Fatalf("restarted: %+v", st)
		}
	}
	if notes := sup.AwaitSettled(context.Background(), time.Second); len(notes) != 2 {
		t.Fatalf("notes: %v", notes)
	}
}

// A port check, and a service that outlives a timed-out command: the shell's timeout kills its own group only.
func TestServicePortReadyAndSurvivesCommandTimeout(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	sup, ws := testSupervisor(t, serviceSpec{
		Name:    "py",
		Command: "exec python3 -m http.server " + strconv.Itoa(port) + " --bind 127.0.0.1",
		Ready:   &serviceReady{Port: port, TimeoutS: 20},
	})
	if notes := sup.AwaitSettled(context.Background(), 20*time.Second); len(notes) != 0 {
		t.Fatalf("not ready: %v", notes)
	}
	pid := sup.Statuses()[0].Pid
	shell := newPersistentShell(ws, nil)
	defer shell.Close()
	res, err := shell.Exec(context.Background(), "sleep 5", "", nil, 1)
	if err != nil || !res.TimedOut {
		t.Fatalf("exec: %+v %v", res, err)
	}
	if !alive(pid) || sup.Statuses()[0].State != "ready" {
		t.Fatalf("service died with the command's timeout: %+v", sup.Statuses()[0])
	}
	res, err = shell.Exec(context.Background(), "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:"+strconv.Itoa(port)+"/", "", nil, 10)
	if err != nil || res.Stdout != "200" {
		t.Fatalf("query: %+v %v", res, err)
	}
	// Killed by the agent: restarted (always).
	_ = syscall.Kill(pid, syscall.SIGKILL)
	waitFor(t, "a restart", 10*time.Second, func() bool {
		st := sup.Statuses()[0]
		return st.Restarts == 1 && st.State == "ready" && st.Pid != pid
	})
}

func TestRotatingLogBoundsSize(t *testing.T) {
	path := filepath.Join(t.TempDir(), "s.log")
	l := &rotatingLog{path: path, max: 100}
	for i := 0; i < 50; i++ {
		if n, err := l.Write([]byte("0123456789")); n != 10 || err != nil {
			t.Fatal(n, err)
		}
	}
	if n, _ := l.Write(make([]byte, 1000)); n != 1000 {
		t.Fatalf("short write %d", n)
	}
	l.Close()
	for _, p := range []string{path, path + ".1"} {
		if fi, err := os.Stat(p); err != nil || fi.Size() > 100 {
			t.Fatalf("%s: %v %v", p, fi, err)
		}
	}
}

// Through the daemon: the mount starts the services and echoes servicesKey, /exec waits for readiness, /services
// reports them and a log tail, and the unmount stops them.
func TestMountStartsServices(t *testing.T) {
	requireRootFuse(t)
	d := newDaemonServer(tenantReachableRoot(t))
	d.containerProcessScope = false
	const vm = "vm_services_1"
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}, "servicesKey": "svc-1",
		"services": []any{map[string]any{"name": "slow", "command": "echo hi; sleep 1; touch /tmp/" + vm + "-ready; exec sleep 1000",
			"ready": map[string]any{"command": "test -f /tmp/" + vm + "-ready", "timeoutS": 20}}}})
	if code != http.StatusOK || out["servicesKey"] != "svc-1" {
		t.Fatalf("mount: %d %v", code, out)
	}
	defer os.Remove("/tmp/" + vm + "-ready")
	start := time.Now()
	code, out = daemonCall(t, d.handleExec, "/exec", map[string]any{"vmId": vm, "command": "test -f /tmp/" + vm + "-ready && echo up", "timeoutS": 30})
	if code != http.StatusOK || out["stdout"] != "up\n" || out["stderr"] != "" {
		t.Fatalf("exec: %d %v", code, out)
	}
	if time.Since(start) < 500*time.Millisecond {
		t.Fatalf("exec did not wait for readiness")
	}
	code, out = daemonCall(t, d.handleServices, "/services", map[string]any{"vmId": vm, "logs": map[string]any{"name": "slow"}})
	raw, _ := json.Marshal(out)
	if code != http.StatusOK || !strings.Contains(string(raw), `"state":"ready"`) || !strings.Contains(string(raw), `"tail":"hi\n"`) {
		t.Fatalf("services: %d %s", code, raw)
	}
	sess, _ := d.getSession(vm)
	pid := sess.services.Statuses()[0].Pid
	// A retried mount with other services is refused.
	if code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}}); code != http.StatusConflict {
		t.Fatalf("retry with other services: %d %v", code, out)
	}
	daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm})
	if alive(pid) {
		t.Fatalf("service %d survived the unmount", pid)
	}
	// Invalid services refuse the mount.
	if code, _ := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": "vm_services_2", "tree": []any{}, "servicesKey": "k",
		"services": []any{map[string]any{"name": "x", "command": "y", "restart": "bogus"}}}); code != http.StatusBadRequest {
		t.Fatalf("invalid services: %d", code)
	}
}
