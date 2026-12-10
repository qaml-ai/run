package main

import (
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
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
	// Dedicated containers always run in root-in-userns mode even when /mount omits rootUsers.
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": tree})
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
	}{{0, 1000, true}, {1, 100001, true}, {10001, 110001, true}, {65535, 165535, true}, {65536, 165536, true},
		{1000010000, 1000110000, true}, {4294867294, 4294967294, true}, {4294867295, 0, false}, {4294967295, 0, false}} {
		got, ok := mapToRootUsers(tc.in)
		if got != tc.out || ok != tc.mapped {
			t.Errorf("mapToRootUsers(%d) = %d, %v", tc.in, got, ok)
		}
		if ok && !isTenantUID(int(got)) {
			t.Errorf("isTenantUID(%d) = false", got)
		}
	}
	for _, uid := range []int{0, 999, 1001, 100000, 4294967295} {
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
		"/camelfs",
		"/camelfs/vm1/state/secret",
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

func TestOverlapsTmpLower(t *testing.T) {
	for _, tc := range []struct {
		src, dataDir, sbxDir string
		want                 bool
	}{
		{"/tmp", "/camelfs", "/camelfs/vm1/sbx", false},
		{"/tmp", "/tmp/camelfs", "/tmp/camelfs/vm1/sbx", true},
		{"/tmp", "/tmp", "/tmp/vm1/sbx", true},
		{"/tmp", "/tmp/camelfs/", "/tmp/camelfs/vm1/sbx", true},
		{"/tmp/", "/tmp//camelfs", "/camelfs/vm1/sbx", true},
		{"/tmp", "/camelfs", "/tmp/vm1/sbx", true},
		{"/tmp", "/tmp2/camelfs", "/tmp2/camelfs/vm1/sbx", false},
		{"/tmp", "", "", false},
	} {
		if got := overlapsTmpLower(tc.src, tc.dataDir, tc.sbxDir); got != tc.want {
			t.Errorf("overlapsTmpLower(%q, %q, %q) = %v, want %v", tc.src, tc.dataDir, tc.sbxDir, got, tc.want)
		}
	}
}

func TestSameMount(t *testing.T) {
	dir := t.TempDir()
	sub := filepath.Join(dir, "sub")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	same, err := sameMount(sub, dir)
	if err != nil {
		t.Fatalf("sameMount(%q, %q): %v", sub, dir, err)
	}
	if !same {
		t.Errorf("sameMount(%q, %q) = false, want true", sub, dir)
	}
	if sameProc, err := sameMount("/proc", "/"); err != nil {
		t.Fatalf("sameMount(/proc, /): %v", err)
	} else if sameProc {
		t.Errorf("sameMount(/proc, /) = true, want false")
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
		!strings.Contains(got, " 0 1000 1") || !strings.Contains(got, " 1 100001 4294867294") {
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
	// A privilege-dropping child with no passwd entry (rewardkit's Worker), uids anywhere in Docker's 32-bit range
	// (vba-userform-port's worker: 10000 + randbelow(10^9)) up to the last mapped one, and one past it.
	if got := mustRun(t, sess, `python3 -c "import subprocess; print(subprocess.run(['id','-u'],user=43210,group=43210,capture_output=True,text=True).stdout.strip())"`); got != "43210" {
		t.Errorf("drop to 43210: %q", got)
	}
	for _, tc := range []struct{ inside, kernel uint32 }{{1000010000, 1000110000}, {4294867294, 4294967294}} {
		u := strconv.FormatUint(uint64(tc.inside), 10)
		cmd := "cd " + sess.mountDir + " && touch high-" + u + " && chown " + u + ":" + u + " high-" + u +
			` && python3 -c "import os; os.setgroups([]); os.setgid(` + u + `); os.setuid(` + u + `); print(os.getuid(), os.getgid())"`
		if got := mustRun(t, sess, cmd); got != u+" "+u {
			t.Errorf("setuid to %s: %q", u, got)
		}
		var hs syscall.Stat_t
		if err := syscall.Stat(filepath.Join(sess.mountDir, "high-"+u), &hs); err != nil || hs.Uid != tc.kernel || hs.Gid != tc.kernel {
			t.Errorf("daemon view of high-%s: uid %d gid %d err %v; want %d", u, hs.Uid, hs.Gid, err, tc.kernel)
		}
	}
	// 4294867295 is past the map (kernel 4294967295 is no id): chown and setuid are EINVAL.
	if got := mustRun(t, sess, "cd "+sess.mountDir+` && touch past && python3 -c "
import errno, os
for f in (lambda: os.chown('past', 4294867295, 4294867295), lambda: os.setuid(4294867295)):
    try:
        f()
        print('ok')
    except OSError as e:
        print(errno.errorcode[e.errno])"`); got != "EINVAL\nEINVAL" {
		t.Errorf("uid past the map: %q, want EINVAL twice", got)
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

// Cold start (mount) and per-command overhead for root-in-userns mode. Not a pass/fail check: it logs.
func TestRootUsersOverhead(t *testing.T) {
	if os.Getenv("CAMELFS_ROOT_USERS_BENCH") != "1" {
		t.Skip("set CAMELFS_ROOT_USERS_BENCH=1")
	}
	requireRootFuse(t)
	const rounds, cmds = 5, 50
	var mountMs, firstMs, cmdMs []float64
	for i := 0; i < rounds; i++ {
		d := dedicatedDaemon(tenantReachableRoot(t))
		vm := fmt.Sprintf("vm_bench_%d", i)
		start := time.Now()
		code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}})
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
	t.Logf("rootUsers=true mount ms %v | first command (shell start) ms %v | per command ms %v", median(mountMs), median(firstMs), median(cmdMs))
}

func median(v []float64) string {
	sort.Float64s(v)
	return fmt.Sprintf("p50 %.1f (min %.1f max %.1f)", v[len(v)/2], v[0], v[len(v)-1])
}

// A dedicated container ignores rootUsers:false (and absent rootUsers) and always mounts in root-in-userns mode,
// echoing access.rootUsers:true.
func TestRootUsersAlwaysOnInDedicatedContainer(t *testing.T) {
	requireRootFuse(t)
	d := dedicatedDaemon(tenantReachableRoot(t))
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": "vm_root_default", "tree": []any{}, "rootUsers": false})
	requireRootUsers(t, code, out)
	defer daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": "vm_root_default"})
	if acc, _ := out["access"].(map[string]any); acc["rootUsers"] != true {
		t.Fatalf("dedicated container must echo access.rootUsers:true even when rootUsers:false is sent: %v", out)
	}
	// A retry with rootUsers:true returns the same live session.
	code, out = daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": "vm_root_default", "tree": []any{}, "rootUsers": true})
	if code != http.StatusOK {
		t.Fatalf("retry with rootUsers:true: %d %v", code, out)
	}
	sess, _ := d.getSession("vm_root_default")
	if got := mustRun(t, sess, "id -u"); got != "0" {
		t.Errorf("dedicated container shell uid: %q, want 0", got)
	}
}

// A read-only workspace stays read-only for the namespace's root: the daemon's read-only mount is locked in the
// tenant's mount namespace, so it can be neither remounted writable nor unmounted to uncover the layers.
func TestRootUsersReadOnlyWorkspace(t *testing.T) {
	requireRootFuse(t)
	d := dedicatedDaemon(tenantReachableRoot(t))
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": "vm_root_users_ro", "tree": []any{}, "readOnly": true})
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
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}, "servicesKey": "s1",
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

// rootDataDirOutsideTmp creates a 0711 data directory at "/" (like production's /camelfs), outside /tmp and
// outside sandboxOverlayDirs, so /tmp is overlaid rather than hitting the overlap fallback.
func rootDataDirOutsideTmp(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/", "camelfs-rootns-test-")
	if err != nil {
		if os.Getenv("CAMELFS_REQUIRE_ROOT_USERS") == "1" {
			t.Fatalf("mkdirtemp /: %v", err)
		}
		t.Skipf("cannot create dataDir outside /tmp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	if err := os.Chmod(dir, 0o711); err != nil {
		t.Fatal(err)
	}
	return dir
}

// When dataDir is outside /tmp and /tmp is on the root mount, a root-users VM overlays /tmp over a non-idmapped
// read-only clone of the image's /tmp:
//   - files an environment build placed in /tmp (uid 1000) are visible, readable, modifiable and deletable by
//     tenant root without mutating the container's /tmp;
//   - real-root (uid 0) 0700 files and directories in /tmp remain unmapped (65534) and unreadable even to tenant root;
//   - /tmp's upper layer is 01777 owned by tenant root so sticky-bit enforcement works between worker uids and
//     tenant root can clean up files created by unprivileged worker uids.
func TestRootUsersTmpOverlay(t *testing.T) {
	requireRootFuse(t)
	same, err := sameMount("/tmp", "/")
	if err != nil {
		t.Fatalf("sameMount(/tmp, /): %v", err)
	}
	if !same {
		if os.Getenv("CAMELFS_REQUIRE_ROOT_USERS") == "1" {
			t.Fatal("/tmp is not on the same mount as /")
		}
		t.Skip("/tmp is on a separate mount from /")
	}

	pid := os.Getpid()
	envFile := filepath.Join("/tmp", fmt.Sprintf("camelfs-env-%d.py", pid))
	envPriv := filepath.Join("/tmp", fmt.Sprintf("camelfs-env-priv-%d", pid))
	rootSecret := filepath.Join("/tmp", fmt.Sprintf("camelfs-root-secret-%d", pid))
	rootDir := filepath.Join("/tmp", fmt.Sprintf("camelfs-root-dir-%d", pid))
	rootInner := filepath.Join(rootDir, "inner")
	for _, p := range []string{envFile, envPriv, rootSecret, rootDir} {
		t.Cleanup(func() { _ = os.RemoveAll(p) })
	}

	const envBody = "print('from-env-build')\n"
	if err := os.WriteFile(envFile, []byte(envBody), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Lchown(envFile, rootUsersTenantUID, rootUsersTenantUID); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(envPriv, []byte("env-private\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Lchown(envPriv, rootUsersTenantUID, rootUsersTenantUID); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(rootSecret, []byte("real-root-only-secret\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(rootDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(rootInner, []byte("inside-root-dir\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	dataDir := rootDataDirOutsideTmp(t)
	d := dedicatedDaemon(dataDir)
	sess := mountRootUsers(t, d, "vm_root_users_tmp", []any{})

	// /tmp is an overlay owned by tenant root with sticky 01777 and nosuid,nodev.
	if got := mustRun(t, sess, "stat -c '%U:%G %a' /tmp"); got != "root:root 1777" {
		t.Errorf("/tmp stat: %q, want root:root 1777", got)
	}
	if got := mustRun(t, sess, "findmnt -no FSTYPE,OPTIONS --target /tmp"); !strings.HasPrefix(got, "overlay ") || !strings.Contains(got, "nosuid") || !strings.Contains(got, "nodev") {
		t.Errorf("/tmp mount: %q, want overlay with nosuid,nodev", got)
	}

	// Env-build files are visible, owned by tenant root, readable, copy-up writable, and deletable.
	if got := mustRun(t, sess, "stat -c '%u:%g' "+envFile+" && cat "+envFile+" && cat "+envPriv); got != "0:0\nprint('from-env-build')\nenv-private" {
		t.Errorf("env /tmp files: %q", got)
	}
	if got := mustRun(t, sess, "echo '# edited' >> "+envFile+" && tail -1 "+envFile); got != "# edited" {
		t.Errorf("modify env /tmp file: %q", got)
	}
	if raw, err := os.ReadFile(envFile); err != nil || string(raw) != envBody {
		t.Errorf("modify reached container /tmp: %q %v", raw, err)
	}
	mustRun(t, sess, "rm "+envFile+" && test ! -e "+envFile)
	if raw, err := os.ReadFile(envFile); err != nil || string(raw) != envBody {
		t.Errorf("delete reached container /tmp: %q %v", raw, err)
	}

	// Real-root 0700 file and dir stay unmapped (65534) and unreadable even to tenant root.
	if got := mustRun(t, sess, "stat -c '%u:%g' "+rootSecret); got != "65534:65534" {
		t.Errorf("real-root file owner inside: %q, want 65534:65534", got)
	}
	for _, cmd := range []string{
		"cat " + rootSecret,
		"chmod 644 " + rootSecret,
		"ls " + rootDir,
		"cat " + rootInner,
		"(mv " + rootSecret + " " + rootSecret + ".moved 2>/dev/null || true) && cat " + rootSecret + ".moved",
	} {
		if res := shellRun(t, sess, cmd+" 2>/dev/null", 30); res.ExitCode == 0 || strings.Contains(res.Stdout, "real-root-only-secret") || strings.Contains(res.Stdout, "inside-root-dir") {
			t.Errorf("%q unexpectedly exposed real-root /tmp content: exit=%d stdout=%q", cmd, res.ExitCode, res.Stdout)
		}
	}
	if raw, err := os.ReadFile(rootSecret); err != nil || string(raw) != "real-root-only-secret\n" {
		t.Errorf("container /tmp root secret altered: %q %v", raw, err)
	}

	// Sticky /tmp: another unprivileged user cannot delete worker1's file, but tenant root can clean it up.
	mustRun(t, sess, "useradd -u 10001 w1 && useradd -u 10002 w2")
	mustRun(t, sess, "su w1 -c 'echo worker-data > /tmp/w1-file && chmod 600 /tmp/w1-file && mkdir -m 700 /tmp/w1-dir && echo nested > /tmp/w1-dir/f'")
	if res := shellRun(t, sess, "su w2 -c 'rm /tmp/w1-file' 2>/dev/null", 30); res.ExitCode == 0 {
		t.Error("w2 deleted w1's file in sticky /tmp")
	}
	if got := mustRun(t, sess, "cat /tmp/w1-file && rm -rf /tmp/w1-file /tmp/w1-dir && test ! -e /tmp/w1-file && test ! -e /tmp/w1-dir && echo cleaned"); got != "worker-data\ncleaned" {
		t.Errorf("tenant root sticky /tmp cleanup: %q", got)
	}
	if _, err := os.Lstat("/tmp/w1-file"); err == nil {
		t.Error("VM write to /tmp reached container /tmp")
	}
}

// When dataDir lives inside /tmp (for example unit tests using t.TempDir or legacy --data-dir /tmp/camelfs),
// prepareTmp falls back to a fresh empty 01777 /tmp rather than failing overlayfs with upperdir-overlaps-lowerdir.
func TestRootUsersTmpOverlapFallback(t *testing.T) {
	requireRootFuse(t)
	probe := filepath.Join("/tmp", fmt.Sprintf("camelfs-fallback-probe-%d", os.Getpid()))
	if err := os.WriteFile(probe, []byte("probe\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Lchown(probe, rootUsersTenantUID, rootUsersTenantUID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(probe) })

	d := dedicatedDaemon(tenantReachableRoot(t))
	sess := mountRootUsers(t, d, "vm_root_users_tmp_fb", []any{})
	if got := mustRun(t, sess, "stat -c '%U:%G %a' /tmp"); got != "root:root 1777" {
		t.Errorf("fallback /tmp stat: %q, want root:root 1777", got)
	}
	if res := shellRun(t, sess, "test -e "+probe, 30); res.ExitCode == 0 {
		t.Errorf("fallback /tmp unexpectedly showed container /tmp file %s", probe)
	}
}

// TestPrepareTmpOverlayKernel exercises prepareTmp / overlayTmp / readOnlyClone / freshTmp directly against a real
// Linux user namespace (rootUsersIDMaps) without requiring idmapped mounts on the host's "/", so it runs live as root
// even on hosts whose "/" is overlayfs (e.g. Fly.io sprites where /tmp is ext4).
func TestPrepareTmpOverlayKernel(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root (open_tree, mount_setattr, overlayfs, userns)")
	}
	root := tenantReachableRoot(t)
	imgRoot := filepath.Join(root, "img")
	imgTmp := filepath.Join(imgRoot, "tmp")
	if err := os.MkdirAll(imgTmp, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(imgTmp, 0o777|os.ModeSticky); err != nil {
		t.Fatal(err)
	}

	const envBody = "print('from-env-build')\n"
	envFile := filepath.Join(imgTmp, "env.py")
	envPriv := filepath.Join(imgTmp, "env-priv")
	rootSecret := filepath.Join(imgTmp, "root-secret")
	rootDir := filepath.Join(imgTmp, "root-dir")
	rootInner := filepath.Join(rootDir, "inner")
	if err := os.WriteFile(envFile, []byte(envBody), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Lchown(envFile, rootUsersTenantUID, rootUsersTenantUID); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(envPriv, []byte("env-private\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Lchown(envPriv, rootUsersTenantUID, rootUsersTenantUID); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(rootSecret, []byte("real-root-only-secret\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(rootDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(rootInner, []byte("inside-root-dir\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	newBox := func(name string) (*sandboxRoot, string) {
		t.Helper()
		baseDir := filepath.Join(root, name)
		s := &sandboxRoot{dir: filepath.Join(baseDir, "sbx")}
		s.root = filepath.Join(s.dir, "root")
		for _, d := range []string{baseDir, s.dir} {
			if err := os.MkdirAll(d, 0o711); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(d, 0o711); err != nil {
				t.Fatal(err)
			}
		}
		for _, d := range []string{filepath.Join(s.dir, "lower"), filepath.Join(s.dir, "upper"), filepath.Join(s.dir, "work")} {
			if err := os.Mkdir(d, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Mkdir(s.root, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := unix.Mount(s.root, s.root, "", unix.MS_BIND, ""); err != nil {
			t.Fatalf("bind s.root: %v", err)
		}
		if err := unix.Mount("", s.root, "", unix.MS_PRIVATE, ""); err != nil {
			_ = unix.Unmount(s.root, unix.MNT_DETACH)
			t.Fatalf("private s.root: %v", err)
		}
		t.Cleanup(func() {
			if err := s.Close(); err != nil {
				t.Errorf("sandboxRoot.Close(%s): %v", name, err)
			}
		})
		return s, filepath.Join(s.root, "tmp")
	}

	runInUserNS := func(script string) (string, error) {
		cmd := exec.Command("/bin/bash", "-c", script)
		cmd.Env = []string{"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"}
		cmd.SysProcAttr = &syscall.SysProcAttr{
			Cloneflags:                 syscall.CLONE_NEWUSER,
			Credential:                 &syscall.Credential{Uid: 0, Gid: 0, Groups: []uint32{}},
			UidMappings:                rootUsersIDMaps(),
			GidMappings:                rootUsersIDMaps(),
			GidMappingsEnableSetgroups: true,
		}
		out, err := cmd.CombinedOutput()
		return strings.TrimSpace(string(out)), err
	}

	// 1. Normal case: dataDir outside imgTmp, sameMount(imgTmp, imgRoot) == true -> non-idmapped overlay.
	dataDir := filepath.Join(root, "camelfs")
	s, dst := newBox("camelfs/vm1")
	if err := s.prepareTmp(imgTmp, dst, imgRoot, dataDir); err != nil {
		if os.Getenv("CAMELFS_REQUIRE_ROOT_USERS") == "1" {
			t.Fatalf("prepareTmp overlay: %v", err)
		}
		t.Skipf("prepareTmp overlay unavailable on this kernel/fs: %v", err)
	}
	var stfs unix.Statfs_t
	if err := unix.Statfs(dst, &stfs); err != nil || stfs.Flags&unix.ST_NOSUID == 0 || stfs.Flags&unix.ST_NODEV == 0 {
		t.Errorf("overlay /tmp flags %#x (%v): want nosuid,nodev", stfs.Flags, err)
	}

	// Verify inside userns as tenant root (uid 0 -> kernel 1000).
	out, err := runInUserNS(fmt.Sprintf(`set -eu
T=%q
test "$(stat -c '%%u:%%g %%a' "$T")" = "0:0 1777"
test "$(stat -c '%%u:%%g' "$T/env.py")" = "0:0"
grep -qx "print('from-env-build')" "$T/env.py"
grep -qx "env-private" "$T/env-priv"
echo "# edited" >> "$T/env.py"
tail -1 "$T/env.py" | grep -qx "# edited"
rm "$T/env.py"
test ! -e "$T/env.py"
test "$(stat -c '%%u:%%g' "$T/root-secret")" = "65534:65534"
if cat "$T/root-secret" 2>/dev/null; then echo "FAIL: read root-secret"; exit 1; fi
if chmod 644 "$T/root-secret" 2>/dev/null; then echo "FAIL: chmod root-secret"; exit 1; fi
if ls "$T/root-dir" 2>/dev/null; then echo "FAIL: ls root-dir"; exit 1; fi
if cat "$T/root-dir/inner" 2>/dev/null; then echo "FAIL: read root-dir/inner"; exit 1; fi
if (mv "$T/root-secret" "$T/root-secret.moved" 2>/dev/null && cat "$T/root-secret.moved" 2>/dev/null); then echo "FAIL: mv+read root-secret"; exit 1; fi
python3 - "$T" <<'PY'
import os, subprocess, sys
t = sys.argv[1]
f = os.path.join(t, "w1-file")
d = os.path.join(t, "w1-dir")
subprocess.run(["sh", "-c", f"echo worker-data > {f!r} && chmod 600 {f!r} && mkdir -m 700 {d!r} && echo nested > {d!r}/f"], user=10001, group=10001, check=True)
r = subprocess.run(["rm", f], user=10002, group=10002, capture_output=True)
assert r.returncode != 0, "worker2 deleted worker1 file in sticky /tmp"
PY
grep -qx "worker-data" "$T/w1-file"
rm -rf "$T/w1-file" "$T/w1-dir"
test ! -e "$T/w1-file" && test ! -e "$T/w1-dir"
echo OK
`, dst))
	if err != nil || out != "OK" {
		t.Fatalf("userns /tmp overlay checks failed: err=%v out=%q", err, out)
	}
	// Image /tmp must be untouched by VM writes, edits and deletes.
	if raw, err := os.ReadFile(envFile); err != nil || string(raw) != envBody {
		t.Errorf("image env.py mutated: %q %v", raw, err)
	}
	if raw, err := os.ReadFile(rootSecret); err != nil || string(raw) != "real-root-only-secret\n" {
		t.Errorf("image root-secret mutated: %q %v", raw, err)
	}
	if _, err := os.Lstat(filepath.Join(imgTmp, "w1-file")); err == nil {
		t.Error("VM write leaked into image /tmp")
	}

	// 2. Overlap fallback: dataDir inside imgTmp -> fresh empty 01777 dir, env.py not visible.
	sOverlap, dstOverlap := newBox("overlap/vm1")
	if err := sOverlap.prepareTmp(imgTmp, dstOverlap, imgRoot, filepath.Join(imgTmp, "camelfs")); err != nil {
		t.Fatalf("prepareTmp overlap fallback: %v", err)
	}
	if out, err := runInUserNS(fmt.Sprintf(`set -eu; T=%q; test "$(stat -c '%%u:%%g %%a' "$T")" = "0:0 1777"; test ! -e "$T/env.py"; echo OK`, dstOverlap)); err != nil || out != "OK" {
		t.Fatalf("overlap fallback check failed: err=%v out=%q", err, out)
	}

	// 3. Separate-mount fallback: tmpfs mounted on imgTmp -> sameMount is false -> fresh empty 01777 dir.
	if err := unix.Mount("tmpfs", imgTmp, "tmpfs", unix.MS_NOSUID|unix.MS_NODEV, "mode=1777,size=1m"); err != nil {
		t.Fatalf("mount tmpfs on imgTmp: %v", err)
	}
	t.Cleanup(func() { _ = unix.Unmount(imgTmp, unix.MNT_DETACH) })
	sepFile := filepath.Join(imgTmp, "platform-file")
	if err := os.WriteFile(sepFile, []byte("from-platform-mount\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Lchown(sepFile, rootUsersTenantUID, rootUsersTenantUID); err != nil {
		t.Fatal(err)
	}
	sSep, dstSep := newBox("sepmnt/vm1")
	if err := sSep.prepareTmp(imgTmp, dstSep, imgRoot, dataDir); err != nil {
		t.Fatalf("prepareTmp separate-mount fallback: %v", err)
	}
	if out, err := runInUserNS(fmt.Sprintf(`set -eu; T=%q; test "$(stat -c '%%u:%%g %%a' "$T")" = "0:0 1777"; test ! -e "$T/platform-file"; echo OK`, dstSep)); err != nil || out != "OK" {
		t.Fatalf("separate-mount fallback check failed: err=%v out=%q", err, out)
	}
}
