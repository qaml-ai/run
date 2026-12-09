package main

import (
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// The root-users helpers re-execute the binary: in tests that is the test binary.
func TestMain(m *testing.M) {
	if handled, code := runRootUsersHelper(os.Args[1:]); handled {
		os.Exit(code)
	}
	os.Exit(m.Run())
}

// requireRootUsers skips where the kernel or the runner cannot build a root-users VM, unless
// CAMELFS_REQUIRE_ROOT_USERS=1 (the live container check), where that is a failure.
func requireRootUsers(t *testing.T, code int, out map[string]any) {
	t.Helper()
	if code == http.StatusOK {
		return
	}
	if os.Getenv("CAMELFS_REQUIRE_ROOT_USERS") == "1" {
		t.Fatalf("root-users mount: %d %v", code, out)
	}
	t.Skipf("root users unavailable here: %d %v", code, out)
}

// dedicatedDaemon is a daemon as in a production container: one VM, container-wide process scope (root users
// needs it).
func dedicatedDaemon(dataDir string) *daemonServer {
	d := newDaemonServer(dataDir)
	d.containerProcessScope = true
	return d
}

func mountRootUsers(t *testing.T, d *daemonServer, vm string, tree []any) *vmSession {
	t.Helper()
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": tree, "rootUsers": true})
	requireRootUsers(t, code, out)
	if acc, _ := out["access"].(map[string]any); acc["rootUsers"] != true {
		t.Fatalf("mount response does not confirm rootUsers: %v", out)
	}
	t.Cleanup(func() { daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm}) })
	sess, ok := d.getSession(vm)
	if !ok {
		t.Fatal("no session")
	}
	return sess
}

func shellRun(t *testing.T, sess *vmSession, cmd string, timeoutS int) *execResp {
	t.Helper()
	res, err := sess.shell.Exec(context.Background(), cmd, "", nil, timeoutS)
	if err != nil {
		t.Fatalf("exec %q: %v", cmd, err)
	}
	return res
}

func mustRun(t *testing.T, sess *vmSession, cmd string) string {
	t.Helper()
	res := shellRun(t, sess, cmd, 120)
	if res.ExitCode != 0 {
		t.Fatalf("%q: exit %d\nstdout: %s\nstderr: %s", cmd, res.ExitCode, res.Stdout, res.Stderr)
	}
	return strings.TrimSpace(res.Stdout)
}

func TestRootUsersIDMapping(t *testing.T) {
	for _, tc := range []struct {
		in     uint32
		out    uint32
		mapped bool
	}{{0, 1000, true}, {1, 100001, true}, {10001, 110001, true}, {65535, 165535, true}, {65536, 0, false}} {
		got, ok := mapToRootUsers(tc.in)
		if got != tc.out || ok != tc.mapped {
			t.Errorf("mapToRootUsers(%d) = %d, %v", tc.in, got, ok)
		}
		if ok && !isTenantUID(int(got)) {
			t.Errorf("isTenantUID(%d) = false", got)
		}
	}
	for _, uid := range []int{0, 999, 1001, 100000, 165536} {
		if isTenantUID(uid) {
			t.Errorf("isTenantUID(%d) = true", uid)
		}
	}
}

func TestShouldBindContainerFileMount(t *testing.T) {
	const dataDir = "/var/lib/camelfs"
	for _, wantTrue := range []string{
		"/etc/resolv.conf",
		"/etc/hosts",
		"/etc/hostname",
		"/usr/share/zoneinfo/UTC",
	} {
		if !shouldBindContainerFileMount(wantTrue, dataDir) {
			t.Errorf("shouldBindContainerFileMount(%q) = false, want true", wantTrue)
		}
	}
	for _, wantFalse := range []string{
		"",
		"/",
		"/run/crun/cloudchamber/config.json",
		"/run/secrets/token",
		"/run/cloudchamber.pid",
		"/tmp/file",
		"/proc/sys/kernel/hostname",
		"/sys/fs/cgroup",
		"/dev/null",
		"/lost+found/x",
		"/cloudchamber/config.json",
		"/.dockerenv",
		"/var/lib/camelfs",
		"/var/lib/camelfs/vm1/state/secret",
	} {
		if shouldBindContainerFileMount(wantFalse, dataDir) {
			t.Errorf("shouldBindContainerFileMount(%q) = true, want false", wantFalse)
		}
	}
}

func TestRootUsersEnv(t *testing.T) {
	in := []string{"USER=node", "LOGNAME=node", "HOME=/workspace", "PATH=/usr/local/bin:/usr/bin:/bin", "FOO=bar"}
	got := rootUsersEnv(in)
	m := map[string]string{}
	for _, kv := range got {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			t.Fatalf("bad env %q", kv)
		}
		m[k] = v
	}
	if m["USER"] != "root" || m["LOGNAME"] != "root" || m["HOME"] != "/workspace" || m["FOO"] != "bar" {
		t.Fatalf("env = %v", m)
	}
	for _, d := range []string{"/sbin", "/usr/sbin", "/usr/local/sbin"} {
		if !strings.Contains(":"+m["PATH"]+":", ":"+d+":") {
			t.Errorf("PATH %q missing %s", m["PATH"], d)
		}
	}
}

// useradd, su to uid 10001, chown across users, privilege-dropping subprocesses, and what the tenant's root must not
// reach: the daemon's process, memory, data directory and the image's real files.
func TestRootUsersDaemon(t *testing.T) {
	requireRootFuse(t)
	dataDir := tenantReachableRoot(t)
	d := dedicatedDaemon(dataDir)
	sess := mountRootUsers(t, d, "vm_root_users_1", []any{})

	if got := mustRun(t, sess, "id -u; id -g; cat /proc/self/uid_map | tr -s ' '"); !strings.HasPrefix(got, "0\n0\n") ||
		!strings.Contains(got, " 0 1000 1") || !strings.Contains(got, " 1 100001 65535") {
		t.Fatalf("identity: %q", got)
	}
	// useradd and su to uid 10001.
	if got := mustRun(t, sess, "useradd -m -u 10001 -s /bin/bash alice && su alice -c 'id -u; id -un; echo $HOME'"); got != "10001\nalice\n/home/alice" {
		t.Errorf("su alice: %q", got)
	}
	// chown to 10001:10001 in the workspace, seen from both users and from the daemon.
	mustRun(t, sess, "cd "+sess.mountDir+" && echo secret > owned.txt && chown 10001:10001 owned.txt && chmod 600 owned.txt")
	if got := mustRun(t, sess, "cd "+sess.mountDir+" && stat -c '%u:%g %a %U' owned.txt && su alice -c 'cat owned.txt && echo more >> owned.txt' && cat owned.txt"); got != "10001:10001 600 alice\nsecret\nsecret\nmore" {
		t.Errorf("chown: %q", got)
	}
	mustRun(t, sess, "useradd -u 10002 bob")
	if res := shellRun(t, sess, "cd "+sess.mountDir+" && su bob -c 'cat owned.txt'", 30); res.ExitCode == 0 {
		t.Errorf("bob read alice's 0600 file: %q", res.Stdout)
	}
	var st syscall.Stat_t
	if err := syscall.Stat(filepath.Join(sess.mountDir, "owned.txt"), &st); err != nil || st.Uid != 110001 || st.Gid != 110001 {
		t.Errorf("daemon view of owned.txt: uid %d gid %d err %v; want 110001", st.Uid, st.Gid, err)
	}
	// A privilege-dropping child with no passwd entry (rewardkit's Worker), and a uid above the mapped range.
	if got := mustRun(t, sess, `python3 -c "import subprocess; print(subprocess.run(['id','-u'],user=43210,group=43210,capture_output=True,text=True).stdout.strip())"`); got != "43210" {
		t.Errorf("drop to 43210: %q", got)
	}
	if res := shellRun(t, sess, `python3 -c "import os; os.setuid(70000)"`, 30); res.ExitCode == 0 {
		t.Error("setuid to an unmapped uid succeeded")
	}
	// Writes outside the workspace land in the VM's own layer, never in the image.
	mustRun(t, sess, "echo x > /usr/local/bin/rootusers-probe && echo '# probe' >> /etc/ld.so.preload && mkdir -p /app /run/rewardkit && touch /app/x")
	for _, p := range []string{"/usr/local/bin/rootusers-probe", "/etc/ld.so.preload", "/app"} {
		if _, err := os.Lstat(p); err == nil {
			t.Errorf("%s reached the image's root filesystem", p)
		}
	}
	// No path to the daemon: its process (uid 0 outside), memory, environment, root and the data directory.
	for _, cmd := range []string{
		"kill -0 1",
		"cat /proc/1/environ",
		"head -c1 /proc/1/mem",
		"ls /proc/1/root/",
		"ls /proc/1/cwd/",
		"cat /proc/1/maps",
		"ls " + filepath.Join(dataDir, "vm_root_users_1", "state"),
		"ls " + filepath.Join(dataDir, "vm_root_users_1", "sbx"),
		"echo 1 > /proc/sys/kernel/sysrq",
		"echo x > /sys/kernel/uevent_helper",
		"mknod /tmp/sda b 8 0",
		"chown 0:0 /proc/1/status",
		// Uncovering what the sandbox's mounts hide: they are locked in the tenant's namespace.
		"umount " + dataDir,
		"umount -l " + dataDir,
		"umount -l /usr",
		"mkdir -p /mnt/r && mount --bind / /mnt/r && ls /mnt/r" + dataDir + "/vm_root_users_1/state",
		"head -c1 /dev/vda",
		"nsenter -t 1 -m true",
		"ls /run/cloudchamber/proc/1/",
	} {
		if res := shellRun(t, sess, cmd+" >/dev/null 2>&1", 30); res.ExitCode == 0 {
			t.Errorf("%q succeeded as the tenant's root", cmd)
		}
	}
	if pid := os.Getpid(); pid != 1 {
		// Under go test the daemon is this test process, not PID 1.
		for _, cmd := range []string{fmt.Sprintf("kill -0 %d", pid), fmt.Sprintf("cat /proc/%d/environ", pid)} {
			if res := shellRun(t, sess, cmd+" >/dev/null 2>&1", 30); res.ExitCode == 0 {
				t.Errorf("%q succeeded as the tenant's root", cmd)
			}
		}
	}
	// The data directory is an empty root-owned tmpfs (not even listable) holding only this VM's own paths.
	if res := shellRun(t, sess, "ls -A "+dataDir, 30); res.ExitCode == 0 && strings.TrimSpace(res.Stdout) != "vm_root_users_1" {
		t.Errorf("data directory not masked: %q", res.Stdout)
	}
	if got := mustRun(t, sess, "for p in state sbx home; do test -e "+filepath.Join(dataDir, "vm_root_users_1")+"/$p && echo $p; done; true"); got != "" {
		t.Errorf("daemon paths visible: %q", got)
	}
	// Mounts the tenant makes stay in its own namespace.
	mustRun(t, sess, "mkdir -p /mnt/t && mount -t tmpfs none /mnt/t && touch /mnt/t/x")
	if _, err := os.Lstat(filepath.Join(sess.sandbox.root, "mnt/t/x")); err == nil {
		t.Error("tenant mount visible to the daemon")
	}
	// The daemon's process scope covers the mapped uids: a process running as alice is the tenant's.
	mustRun(t, sess, "su alice -c 'setsid sleep 300 >/dev/null 2>&1 &' ")
	time.Sleep(200 * time.Millisecond)
	procs, err := tenantProcesses()
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, p := range procs {
		if p.uid == 110001 {
			found = selectTenantProcesses(procs, 0, true, nil)[p.pid]
		}
	}
	if !found {
		t.Error("a process running as uid 10001 inside is not in the container process scope")
	}
}

// Files owned by other uids round-trip through a checkpoint by content and executable bit, as every file does:
// camelFS keeps no owners, so a restored file belongs to the tenant (root inside).
func TestRootUsersCheckpointRoundTrip(t *testing.T) {
	requireRootFuse(t)
	d := dedicatedDaemon(tenantReachableRoot(t))
	sess := mountRootUsers(t, d, "vm_root_users_rt1", []any{})
	mustRun(t, sess, "useradd -u 10001 alice && cd "+sess.mountDir+" && echo data > a.txt && printf '#!/bin/sh\\necho run\\n' > run.sh && chmod 755 run.sh && chown 10001:10001 a.txt run.sh && chmod 600 a.txt && mkdir sub && echo s > sub/b && chown -R 10001:10001 sub")
	code, out := daemonCall(t, d.handleCollectDelta, "/collect_delta", map[string]any{"vmId": "vm_root_users_rt1", "twoPhase": true})
	if code != http.StatusOK {
		t.Fatalf("collect: %d %v", code, out)
	}
	puts, _ := out["puts"].([]any)
	blobs := map[string][]byte{}
	var tree []any
	for _, raw := range puts {
		p := raw.(map[string]any)
		data, err := base64.StdEncoding.DecodeString(p["base64"].(string))
		if err != nil {
			t.Fatal(err)
		}
		h := objectHash(data)
		blobs[h] = data
		tree = append(tree, map[string]any{"path": p["path"], "type": "file", "mode": p["mode"], "size": len(data), "hash": h})
	}
	sort.Slice(tree, func(i, j int) bool {
		return tree[i].(map[string]any)["path"].(string) < tree[j].(map[string]any)["path"].(string)
	})
	if len(tree) != 3 {
		t.Fatalf("delta puts: %v", puts)
	}
	d.httpCli = &http.Client{Transport: blobTransportFunc(func(r *http.Request) (*http.Response, error) {
		data, ok := blobs[filepath.Base(r.URL.Path)]
		if !ok {
			return &http.Response{StatusCode: http.StatusNotFound, Body: io.NopCloser(strings.NewReader("")), Header: http.Header{}}, nil
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(string(data))), Header: http.Header{}}, nil
	})}
	daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": "vm_root_users_rt1"})
	restored := mountRootUsers(t, d, "vm_root_users_rt2", tree)
	got := mustRun(t, restored, "cd "+restored.mountDir+" && stat -c '%n %U %a' a.txt run.sh sub/b && cat a.txt && ./run.sh")
	if got != "a.txt root 644\nrun.sh root 755\nsub/b root 644\ndata\nrun" {
		t.Errorf("restored: %q", got)
	}
}

// Postgres from Debian's package, started as the postgres user and queried (needs the network; slow).
func TestRootUsersPostgres(t *testing.T) {
	if os.Getenv("CAMELFS_ROOT_USERS_POSTGRES") != "1" {
		t.Skip("set CAMELFS_ROOT_USERS_POSTGRES=1 (installs postgresql with apt)")
	}
	requireRootFuse(t)
	d := dedicatedDaemon(tenantReachableRoot(t))
	sess := mountRootUsers(t, d, "vm_root_users_pg", []any{})
	res := shellRun(t, sess, "export DEBIAN_FRONTEND=noninteractive; (apt-get update -qq && apt-get install -y -qq --no-install-recommends postgresql) >/tmp/apt.log 2>&1 || { tail -30 /tmp/apt.log; exit 1; }", 900)
	if res.ExitCode != 0 {
		t.Fatalf("apt: %s %s", res.Stdout, res.Stderr)
	}
	got := mustRun(t, sess, `set -e; bin=$(ls -d /usr/lib/postgresql/*/bin | tail -1); install -d -o postgres -g postgres /var/lib/postgresql/t /run/postgresql
su postgres -c "$bin/initdb -D /var/lib/postgresql/t >/dev/null && $bin/pg_ctl -D /var/lib/postgresql/t -l /tmp/pg.log -o '-k /run/postgresql -c listen_addresses=' -w start >/dev/null"
ps -o user= -C postgres | sort -u
su postgres -c "psql -h /run/postgresql -tAc 'select 6*7'"`)
	if got != "postgres\n42" {
		t.Errorf("postgres: %q", got)
	}
}

// Cold start (mount) and per-command overhead, plain VM against root users. Not a pass/fail check: it logs.
func TestRootUsersOverhead(t *testing.T) {
	if os.Getenv("CAMELFS_ROOT_USERS_BENCH") != "1" {
		t.Skip("set CAMELFS_ROOT_USERS_BENCH=1")
	}
	requireRootFuse(t)
	const rounds, cmds = 5, 50
	for _, root := range []bool{false, true} {
		var mountMs, firstMs, cmdMs []float64
		for i := 0; i < rounds; i++ {
			d := dedicatedDaemon(tenantReachableRoot(t))
			vm := fmt.Sprintf("vm_bench_%v_%d", root, i)
			start := time.Now()
			code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}, "rootUsers": root})
			if code != http.StatusOK {
				t.Fatalf("mount: %d %v", code, out)
			}
			mountMs = append(mountMs, float64(time.Since(start).Microseconds())/1000)
			sess, _ := d.getSession(vm)
			start = time.Now()
			mustRun(t, sess, "true")
			firstMs = append(firstMs, float64(time.Since(start).Microseconds())/1000)
			start = time.Now()
			for j := 0; j < cmds; j++ {
				mustRun(t, sess, "ls / >/dev/null; id -u >/dev/null")
			}
			cmdMs = append(cmdMs, float64(time.Since(start).Microseconds())/1000/cmds)
			daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm})
		}
		t.Logf("rootUsers=%v mount ms %v | first command (shell start) ms %v | per command ms %v", root, median(mountMs), median(firstMs), median(cmdMs))
	}
}

func median(v []float64) string {
	sort.Float64s(v)
	return fmt.Sprintf("p50 %.1f (min %.1f max %.1f)", v[len(v)/2], v[0], v[len(v)-1])
}

// A read-only workspace stays read-only for the namespace's root: the daemon's read-only mount is locked in the
// tenant's mount namespace, so it can be neither remounted writable nor unmounted to uncover the layers.
func TestRootUsersReadOnlyWorkspace(t *testing.T) {
	requireRootFuse(t)
	d := dedicatedDaemon(tenantReachableRoot(t))
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": "vm_root_users_ro", "tree": []any{}, "rootUsers": true, "readOnly": true})
	requireRootUsers(t, code, out)
	defer daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": "vm_root_users_ro"})
	sess, _ := d.getSession("vm_root_users_ro")
	ws := sess.mountDir
	for _, cmd := range []string{
		"touch " + ws + "/x",
		"mount -o remount,rw " + ws + " && touch " + ws + "/x",
		"umount -l " + ws + " && touch " + ws + "/x",
		"mount -o remount,bind,rw " + ws + " && touch " + ws + "/x",
	} {
		if res := shellRun(t, sess, cmd+" 2>/dev/null", 30); res.ExitCode == 0 {
			t.Errorf("%q succeeded in a read-only workspace", cmd)
		}
	}
	if got := mustRun(t, sess, "id -u && touch /etc/ok && echo ok"); got != "0\nok" {
		t.Errorf("root outside the workspace: %q", got)
	}
}

// A shared daemon (several VMs, local development) refuses root users: every root users VM has the same kernel ids
// (security review L1).
func TestRootUsersNeedsDedicatedContainer(t *testing.T) {
	d := newDaemonServer(t.TempDir())
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": "vm_shared", "tree": []any{}, "rootUsers": true})
	if code != http.StatusConflict || errCode(out) != "root_users_unsupported" {
		t.Fatalf("shared daemon: %d %v, want 409 root_users_unsupported", code, out)
	}
	if _, ok := d.getSession("vm_shared"); ok {
		t.Fatal("session created")
	}
}

// The tenant's root sees only the allowlisted image directories, a new /run and /tmp, and the pseudo filesystems:
// never the container's /run (the runtime's OCI config holds the container's start environment: security review C1),
// lost+found, the daemon's data directory, or anything else at the top level (review I1).
func TestRootUsersSeesOnlyAllowlistedRoot(t *testing.T) {
	requireRootFuse(t)
	dataDir := tenantReachableRoot(t)
	// Root-only canaries where the platform and the daemon keep state.
	canaries := []string{filepath.Join("/run", fmt.Sprintf("camelfs-canary-%d", os.Getpid())), filepath.Join(dataDir, "canary")}
	for _, c := range canaries {
		if err := os.WriteFile(c, []byte("secret-canary"), 0o600); err != nil {
			t.Fatal(err)
		}
		defer os.Remove(c)
	}
	d := dedicatedDaemon(dataDir)
	sess := mountRootUsers(t, d, "vm_root_users_allow", []any{})
	allowed := map[string]bool{"proc": true, "sys": true, "dev": true, "tmp": true, "run": true}
	for k := range sandboxOverlayDirs {
		allowed[k] = true
	}
	for _, name := range strings.Fields(mustRun(t, sess, "for e in /* /.[!.]*; do [ -e \"$e\" ] || [ -L \"$e\" ] && [ ! -L \"$e\" ] && basename \"$e\"; done; true")) {
		if !allowed[name] {
			t.Errorf("top-level directory %q is not on the allowlist", name)
		}
	}
	if got := mustRun(t, sess, "ls -A /run; stat -c '%U %a' /run /run/lock"); got != "lock\nroot 755\nroot 1777" {
		t.Errorf("/run: %q", got)
	}
	for _, c := range append(canaries, "/run/crun/cloudchamber/config.json", "/lost+found") {
		if res := shellRun(t, sess, "cat "+c+" 2>/dev/null || ls "+c+" 2>/dev/null", 30); res.ExitCode == 0 {
			t.Errorf("%s readable as the tenant's root: %q", c, res.Stdout)
		}
	}
	if res := shellRun(t, sess, "grep -rl secret-canary /etc /var /opt /home /root /srv /mnt /media /run /tmp 2>/dev/null", 120); strings.TrimSpace(res.Stdout) != "" {
		t.Errorf("canary found inside: %q", res.Stdout)
	}
	// The workspace and its binds are nosuid,nodev, in the daemon's namespace too (review L5).
	var st unix.Statfs_t
	if err := unix.Statfs(sess.mountDir, &st); err != nil || st.Flags&unix.ST_NOSUID == 0 || st.Flags&unix.ST_NODEV == 0 {
		t.Errorf("workspace flags %#x (%v): want nosuid,nodev", st.Flags, err)
	}
	if got := mustRun(t, sess, "findmnt -no OPTIONS --target "+sess.mountDir); !strings.Contains(got, "nosuid") || !strings.Contains(got, "nodev") {
		t.Errorf("workspace options inside: %q", got)
	}
}

// A tenant process left from an earlier shell is stopped while a new helper starts and continued afterwards (review
// L3): it keeps running, and the new shell works.
func TestRootUsersShellRestartKeepsLeftovers(t *testing.T) {
	requireRootFuse(t)
	d := dedicatedDaemon(tenantReachableRoot(t))
	sess := mountRootUsers(t, d, "vm_root_users_restart", []any{})
	pid := mustRun(t, sess, "setsid sleep 300 >/dev/null 2>&1 & echo $!")
	sess.shell.killProc(nil) // as after a timeout: the next command starts a new shell
	if got := mustRun(t, sess, "id -u"); got != "0" {
		t.Fatalf("new shell: %q", got)
	}
	time.Sleep(100 * time.Millisecond)
	if got := mustRun(t, sess, "ps -o stat= -p "+pid); strings.HasPrefix(got, "T") || got == "" {
		t.Errorf("leftover process %s after the restart: state %q (want running)", pid, got)
	}
}

// Services of a root users VM run in its root as root of a user namespace, like its commands: they can add users and
// drop to them, see the same /tmp, and their logs directory is readable (not writable) from the commands.
func TestRootUsersServices(t *testing.T) {
	requireRootFuse(t)
	d := dedicatedDaemon(tenantReachableRoot(t))
	const vm = "vm_root_users_svc"
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}, "rootUsers": true, "servicesKey": "s1",
		"services": []any{map[string]any{"name": "db",
			"command": "useradd -u 10005 svcuser; id -u > /tmp/svc-ready; exec su svcuser -c 'echo started; exec sleep 1000'",
			"ready":   map[string]any{"command": "test -s /tmp/svc-ready", "timeoutS": 20}}}})
	requireRootUsers(t, code, out)
	t.Cleanup(func() { daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm}) })
	sess, _ := d.getSession(vm)
	// Through /exec, which waits for the services' readiness.
	run := func(cmd string) string {
		t.Helper()
		code, out := daemonCall(t, d.handleExec, "/exec", map[string]any{"vmId": vm, "command": cmd, "timeoutS": 60})
		if code != http.StatusOK {
			t.Fatalf("exec %q: %d %v", cmd, code, out)
		}
		return strings.TrimSpace(fmt.Sprint(out["stdout"])) + "|" + strings.TrimSpace(fmt.Sprint(out["stderr"]))
	}
	if got := run("cat /tmp/svc-ready; sleep 0.5; pgrep -u svcuser -x sleep >/dev/null && echo sleeping-as-svcuser; id -un svcuser"); got != "0\nsleeping-as-svcuser\nsvcuser|" {
		t.Errorf("service as root inside, dropping to uid 10005: %q", got)
	}
	if got := run(`ls "$CAMELRUN_SERVICES_DIR"; touch "$CAMELRUN_SERVICES_DIR/x" 2>/dev/null && echo WRITABLE; true`); !strings.Contains(got, "db.log") || strings.Contains(got, "WRITABLE") {
		t.Errorf("services directory inside: %q", got)
	}
	pid := sess.services.Statuses()[0].Pid
	if p, err := readTenantProcess(pid); err != nil || !isTenantUID(p.uid) {
		t.Errorf("service process %d: %+v %v", pid, p, err)
	}
	// It wrote the sandbox's /tmp, not the container's.
	if _, err := os.Stat("/tmp/svc-ready"); err == nil {
		t.Error("the service wrote the container's /tmp: it runs outside the sandbox root")
	}
}

// An environment's layout (/app from the workspace, /logs scratch) is at the same paths in a root users VM: the
// sandbox root binds each layout target, so the shell starts in the workdir, /app writes are workspace writes, and
// root inside owns them.
func TestRootUsersLayout(t *testing.T) {
	requireRootFuse(t)
	t.Cleanup(func() { setActiveEnv(nil) })
	lr := tenantReachableRoot(t)
	owner := tenantFileOwner()
	if err := makeLayoutDir(lr, "/app", owner); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(lr, "app", "main.py"), []byte("print('hi')\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = os.Lchown(filepath.Join(lr, "app", "main.py"), int(owner.UID), int(owner.GID))
	setActiveEnv(&envManifest{EnvKey: "env:test-root-users-layout", Layout: &envLayoutSpec{
		Paths:   map[string]layoutPath{"/app": {Source: "workspace"}, "/logs": {Source: "tmp"}},
		Workdir: "/app",
	}})
	d := dedicatedDaemon(tenantReachableRoot(t))
	d.layoutRoot = lr
	sess := mountRootUsers(t, d, "vm_root_users_layout", []any{})
	app, logs := filepath.Join(lr, "app"), filepath.Join(lr, "logs")
	got := mustRun(t, sess, "pwd -P; cat main.py; echo out > result.txt; stat -c %U result.txt; echo log > "+logs+"/a.log; id -u")
	if got != app+"\nprint('hi')\nroot\n0" {
		t.Fatalf("layout inside the sandbox: %q", got)
	}
	if raw, err := os.ReadFile(filepath.Join(sess.mountDir, "app", "result.txt")); err != nil || string(raw) != "out\n" {
		t.Errorf("/app write did not reach the workspace: %q %v", raw, err)
	}
	if raw, err := os.ReadFile(filepath.Join(logs, "a.log")); err != nil || string(raw) != "log\n" {
		t.Errorf("/logs write did not reach the layout directory: %q %v", raw, err)
	}
}
