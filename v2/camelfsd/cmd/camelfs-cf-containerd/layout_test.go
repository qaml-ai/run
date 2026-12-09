package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestValidateLayout(t *testing.T) {
	ok := []envLayoutSpec{
		{Paths: map[string]layoutPath{"/app": {Source: "workspace"}, "/logs": {Source: "tmp"}, "/opt/venv": {Source: "env"}}, Workdir: "/app"},
		{Paths: map[string]layoutPath{"/data": {Source: "workspace", Path: "proj/data"}}, Workdir: "/data/sub"},
		{Paths: map[string]layoutPath{"/srv/www": {Source: "tmp"}}},
	}
	for i, l := range ok {
		if err := validateLayout(&l); err != nil {
			t.Errorf("ok[%d]: %v", i, err)
		}
	}
	bad := map[string]envLayoutSpec{
		"root":          {Paths: map[string]layoutPath{"/": {Source: "tmp"}}},
		"relative":      {Paths: map[string]layoutPath{"app": {Source: "tmp"}}},
		"unclean":       {Paths: map[string]layoutPath{"/app/../etc": {Source: "tmp"}}},
		"usr":           {Paths: map[string]layoutPath{"/usr/local/app": {Source: "tmp"}}},
		"etc":           {Paths: map[string]layoutPath{"/etc": {Source: "env"}}},
		"camelfs":       {Paths: map[string]layoutPath{"/camelfs": {Source: "tmp"}}},
		"camelfs sub":   {Paths: map[string]layoutPath{"/camelfs/vm1": {Source: "tmp"}}},
		"proc":          {Paths: map[string]layoutPath{"/proc/x": {Source: "env"}}},
		"workspace":     {Paths: map[string]layoutPath{"/workspace/app": {Source: "tmp"}}},
		"above session": {Paths: map[string]layoutPath{"/mnt": {Source: "tmp"}}},
		"above env":     {Paths: map[string]layoutPath{"/opt": {Source: "env"}}},
		"camelrun env":  {Paths: map[string]layoutPath{"/opt/camelrun/env/x": {Source: "env"}}},
		"tmp":           {Paths: map[string]layoutPath{"/tmp/x": {Source: "tmp"}}},
		"nested":        {Paths: map[string]layoutPath{"/app": {Source: "tmp"}, "/app/data": {Source: "workspace"}}},
		"deep":          {Paths: map[string]layoutPath{"/a/b/c/d/e": {Source: "tmp"}}},
		"source":        {Paths: map[string]layoutPath{"/app": {Source: "docker"}}},
		"ws escape":     {Paths: map[string]layoutPath{"/app": {Source: "workspace", Path: "../x"}}},
		"ws abs":        {Paths: map[string]layoutPath{"/app": {Source: "workspace", Path: "/x"}}},
		"ws git":        {Paths: map[string]layoutPath{"/app": {Source: "workspace", Path: "x/.git"}}},
		"env path":      {Paths: map[string]layoutPath{"/app": {Source: "env", Path: "x"}}},
		"workdir out":   {Paths: map[string]layoutPath{"/app": {Source: "tmp"}}, Workdir: "/srv"},
		"empty":         {Paths: map[string]layoutPath{}},
		"space":         {Paths: map[string]layoutPath{"/my app": {Source: "tmp"}}},
	}
	for name, l := range bad {
		if err := validateLayout(&l); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// The build makes the layout's directories before the setup steps, which can write into them by their absolute
// paths; tmp-backed ones are emptied at the end; the manifest carries the layout.
func TestEnvironmentBuildMakesLayout(t *testing.T) {
	requireBash(t)
	t.Cleanup(func() { setActiveEnv(nil) })
	b := testEnvBuilder(t)
	b.paths.LayoutRoot = filepath.Join(filepath.Dir(b.paths.Root), "root")
	if err := os.MkdirAll(b.paths.LayoutRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	lr := b.paths.LayoutRoot
	spec := envSpec{EnvKey: "env:test-layout-1", Layout: &envLayoutSpec{
		Paths:   map[string]layoutPath{"/app": {Source: "workspace"}, "/logs": {Source: "tmp"}, "/opt/venv": {Source: "env"}},
		Workdir: "/app",
	}}
	spec.Setup = []envSetupCommand{
		{Command: fmt.Sprintf(`echo seeded > %[1]s/app/main.py && echo tool > %[1]s/opt/venv/tool && echo scratch > %[1]s/logs/build.log`, lr)},
		{Command: `pwd -P > cwd.txt`, Cwd: "/app"},
	}
	if err := validateEnvSpec(&spec); err != nil {
		t.Fatal(err)
	}
	if err := b.start(spec); err != nil {
		t.Fatal(err)
	}
	if s := waitEnv(t, b); s.State != "ready" {
		t.Fatalf("build: %+v", s)
	}
	for _, f := range []string{"app/main.py", "opt/venv/tool", "app/cwd.txt"} {
		if _, err := os.Stat(filepath.Join(lr, f)); err != nil {
			t.Errorf("%s: %v", f, err)
		}
	}
	if raw, _ := os.ReadFile(filepath.Join(lr, "app", "cwd.txt")); strings.TrimSpace(string(raw)) != filepath.Join(lr, "app") {
		t.Errorf("setup cwd /app ran in %q", raw)
	}
	if entries, err := os.ReadDir(filepath.Join(lr, "logs")); err != nil || len(entries) != 0 {
		t.Errorf("tmp layout dir after the build: %v %v, want empty", entries, err)
	}
	m := currentEnv()
	if m == nil || m.Layout == nil || m.Layout.Workdir != "/app" || len(m.Layout.Paths) != 3 {
		t.Fatalf("manifest layout: %+v", m)
	}
}

// A build that leaves more than a workspace can be seeded with in a workspace-backed directory fails, naming it.
func TestEnvironmentBuildLayoutSeedLimit(t *testing.T) {
	requireBash(t)
	t.Cleanup(func() { setActiveEnv(nil) })
	b := testEnvBuilder(t)
	b.paths.LayoutRoot = filepath.Join(filepath.Dir(b.paths.Root), "root")
	if err := os.MkdirAll(b.paths.LayoutRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	spec := envSpec{EnvKey: "env:test-layout-2", Layout: &envLayoutSpec{Paths: map[string]layoutPath{"/app": {Source: "workspace"}}}}
	spec.Setup = []envSetupCommand{{Command: fmt.Sprintf(`truncate -s %d %s/app/big`, maxLayoutSeedBytes+1, b.paths.LayoutRoot)}}
	if err := b.start(spec); err != nil {
		t.Fatal(err)
	}
	s := waitEnv(t, b)
	if s.State != "failed" || !strings.Contains(s.Error, "/app") || !strings.Contains(s.Error, "64 MiB") {
		t.Fatalf("build: %+v, want failed naming /app", s)
	}
}

// An existing directory of the image is never taken over by a layout path.
func TestMakeLayoutDirRefusesImageEntries(t *testing.T) {
	root := t.TempDir()
	owner := tenantFileOwner()
	if err := os.WriteFile(filepath.Join(root, "file"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/etc", filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	// A link as an intermediate component: never followed (it points at a real directory).
	if err := os.Symlink(t.TempDir(), filepath.Join(root, "linkdir")); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"/file", "/link", "/linkdir/app"} {
		if err := makeLayoutDir(root, p, owner); err == nil {
			t.Errorf("%s: taken over", p)
		}
	}
	if err := makeLayoutDir(root, "/new/dir", owner); err != nil {
		t.Fatal(err)
	}
	// Our own directory again (a remount): fine.
	if err := makeLayoutDir(root, "/new/dir", owner); err != nil {
		t.Fatal(err)
	}
}

// The bind source is resolved inside the workspace without following any link: an intermediate component or the
// last one that is a symlink (to a directory outside, as a tenant could plant one) is refused, made or not.
func TestOpenWorkspaceDirRefusesSymlinks(t *testing.T) {
	mountDir, outside := t.TempDir(), t.TempDir()
	owner := tenantFileOwner()
	if err := os.Symlink(outside, filepath.Join(mountDir, "proj")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(mountDir, "app")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../../..", filepath.Join(mountDir, "up")); err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{"proj/data", "app", "up/etc"} {
		for _, create := range []bool{true, false} {
			fd, err := openWorkspaceDir(mountDir, rel, create, owner)
			if err == nil {
				_ = unix.Close(fd)
				t.Errorf("%s (create %v): resolved through a symlink", rel, create)
			} else if !strings.Contains(err.Error(), "symlink") {
				t.Errorf("%s (create %v): %v, want a symlink error", rel, create, err)
			}
		}
	}
	if entries, _ := os.ReadDir(outside); len(entries) != 0 {
		t.Errorf("made %v outside the workspace", entries)
	}
	// A plain path is made and opened.
	fd, err := openWorkspaceDir(mountDir, "a/b", true, owner)
	if err != nil {
		t.Fatal(err)
	}
	_ = unix.Close(fd)
	if info, err := os.Lstat(filepath.Join(mountDir, "a", "b")); err != nil || !info.IsDir() {
		t.Fatalf("a/b: %v", err)
	}
}

// What is bound is the directory that was checked: a component swapped for a symlink after the check (the race a
// tenant could try) does not change the source, which is the fd, not a path.
func TestApplyLayoutBindsTheCheckedDirectory(t *testing.T) {
	root, mountDir, outside := t.TempDir(), t.TempDir(), t.TempDir()
	if err := os.MkdirAll(filepath.Join(mountDir, "app"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(mountDir, "app", "mine"), []byte("x"), 0o644)
	oldBind := bindMount
	t.Cleanup(func() { bindMount = oldBind })
	var src string
	bindMount = func(srcFd, targetFd int) error {
		// The swap, between the check and the mount.
		if err := os.Rename(filepath.Join(mountDir, "app"), filepath.Join(mountDir, "moved")); err != nil {
			return err
		}
		if err := os.Symlink(outside, filepath.Join(mountDir, "app")); err != nil {
			return err
		}
		var err error
		src, err = fdPath(srcFd)
		return err
	}
	l := &envLayoutSpec{Paths: map[string]layoutPath{"/app": {Source: "workspace"}}}
	if _, _, err := applyLayout(root, l, mountDir, mountDir, tenantFileOwner(), func(string) bool { return true }); err != nil {
		t.Fatal(err)
	}
	if src != filepath.Join(mountDir, "moved") {
		t.Errorf("bound %q, want the checked directory (now %s)", src, filepath.Join(mountDir, "moved"))
	}
}

// The bind source never leaves the workspace mount: a mount inside the workspace (root: a tmpfs) is refused.
func TestOpenWorkspaceDirStaysOnTheMount(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root (a mount inside the workspace)")
	}
	mountDir := t.TempDir()
	inner := filepath.Join(mountDir, "app")
	if err := os.Mkdir(inner, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mount("tmpfs", inner, "tmpfs", 0, "size=1m"); err != nil {
		t.Skipf("mount tmpfs: %v", err)
	}
	defer unix.Unmount(inner, unix.MNT_DETACH)
	if fd, err := openWorkspaceDir(mountDir, "app", false, tenantFileOwner()); err == nil {
		_ = unix.Close(fd)
		t.Fatal("resolved into another mount")
	} else if !strings.Contains(err.Error(), "another mount") {
		t.Fatalf("%v, want crosses into another mount", err)
	}
}

// applyLayout without CAP_SYS_ADMIN: what it would bind, and the seed of an empty workspace directory only.
func TestApplyLayoutPlansBindsAndSeeds(t *testing.T) {
	root, mountDir := t.TempDir(), t.TempDir()
	var binds [][2]string
	var seeds []string
	oldBind, oldSeed := bindMount, seedLayoutDir
	t.Cleanup(func() { bindMount, seedLayoutDir = oldBind, oldSeed })
	bindMount = func(srcFd, targetFd int) error {
		src, err1 := fdPath(srcFd)
		target, err2 := fdPath(targetFd)
		binds = append(binds, [2]string{src, target})
		return errors.Join(err1, err2)
	}
	seedLayoutDir = func(target, wsDir, _ string) error { seeds = append(seeds, wsDir); return nil }
	// The image's /app (from the build) has a file; the workspace's data/ already has the agent's files.
	if err := os.MkdirAll(filepath.Join(root, "app"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(root, "app", "main.py"), []byte("x"), 0o644)
	if err := os.MkdirAll(filepath.Join(root, "data"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(root, "data", "seed"), []byte("x"), 0o644)
	if err := os.MkdirAll(filepath.Join(mountDir, "proj", "data"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(mountDir, "proj", "data", "mine"), []byte("x"), 0o644)
	if os.Geteuid() == 0 {
		// What the build made is the tenant's.
		owner := tenantFileOwner()
		for _, d := range []string{"app", "data"} {
			_ = os.Lchown(filepath.Join(root, d), int(owner.UID), int(owner.GID))
		}
	}
	l := &envLayoutSpec{Paths: map[string]layoutPath{
		"/app":  {Source: "workspace"},
		"/data": {Source: "workspace", Path: "proj/data"},
		"/logs": {Source: "tmp"},
	}}
	mounts, _, err := applyLayout(root, l, mountDir, mountDir, tenantFileOwner(), func(string) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	want := [][2]string{{filepath.Join(mountDir, "app"), filepath.Join(root, "app")}, {filepath.Join(mountDir, "proj", "data"), filepath.Join(root, "data")}}
	if fmt.Sprint(binds) != fmt.Sprint(want) || len(mounts) != 2 {
		t.Errorf("binds %v, want %v", binds, want)
	}
	if fmt.Sprint(seeds) != fmt.Sprint([]string{filepath.Join(mountDir, "app")}) {
		t.Errorf("seeds %v: only the empty workspace app/ is seeded", seeds)
	}
	if info, err := os.Stat(filepath.Join(root, "logs")); err != nil || !info.IsDir() {
		t.Errorf("tmp dir: %v", err)
	}
}

// The daemon end to end (root, FUSE): a VM restored from an environment with a layout sees /app as its workspace's
// app/ (seeded from the build's files, committed by collect_delta, `pwd -P` is /app), a tmp-backed /logs, and its
// shell starts in the workdir. Commands pay nothing per call for it; the test logs the per-exec times to compare.
func TestLayoutDaemonMount(t *testing.T) {
	requireRootFuse(t)
	t.Cleanup(func() { setActiveEnv(nil) })
	lr := tenantReachableRoot(t)
	owner := tenantFileOwner()
	// What the build left: /app/main.py (tenant-owned), an empty /logs.
	if err := makeLayoutDir(lr, "/app", owner); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(lr, "app", "main.py"), []byte("print('hi')\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = os.Lchown(filepath.Join(lr, "app", "main.py"), int(owner.UID), int(owner.GID))
	setActiveEnv(&envManifest{EnvKey: "env:test-layout-mount", Layout: &envLayoutSpec{
		Paths:   map[string]layoutPath{"/app": {Source: "workspace"}, "/logs": {Source: "tmp"}},
		Workdir: "/app",
	}})

	d := newDaemonServer(tenantReachableRoot(t))
	d.containerProcessScope = true
	d.layoutRoot = lr
	const vm = "vm_layout_1"
	t0 := time.Now()
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}})
	if code != http.StatusOK {
		t.Fatalf("mount: %d %v", code, out)
	}
	t.Logf("mount with layout: %s", time.Since(t0))
	unmounted := false
	defer func() {
		if !unmounted {
			daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm})
		}
	}()
	sess, _ := d.getSession(vm)
	app := filepath.Join(lr, "app")
	res, err := sess.shell.Exec(context.Background(), "pwd -P; cat main.py; echo out > result.txt; echo log > "+filepath.Join(lr, "logs", "a.log")+"; id -u", "", nil, 30)
	if err != nil {
		t.Fatal(err)
	}
	if res.ExitCode != 0 || !strings.HasPrefix(res.Stdout, app+"\n") || !strings.Contains(res.Stdout, "print('hi')") || !strings.Contains(res.Stdout, "1000") {
		t.Fatalf("shell in the layout workdir: exit %d stdout %q stderr %q", res.ExitCode, res.Stdout, res.Stderr)
	}
	if raw, err := os.ReadFile(filepath.Join(sess.mountDir, "app", "result.txt")); err != nil || string(raw) != "out\n" {
		t.Errorf("a write to /app is the workspace's app/result.txt: %q %v", raw, err)
	}
	code, out = daemonCall(t, d.handleCollectDelta, "/collect_delta", map[string]any{"vmId": vm, "twoPhase": true})
	paths := []string{}
	puts, _ := out["puts"].([]any)
	for _, p := range puts {
		paths = append(paths, p.(map[string]any)["path"].(string))
	}
	if code != http.StatusOK || !strings.Contains(strings.Join(paths, ","), "app/result.txt") || !strings.Contains(strings.Join(paths, ","), "app/main.py") {
		t.Errorf("collect_delta: %d %v, want app/main.py (seed) and app/result.txt", code, paths)
	}

	// Per-command cost: the layout adds no step to an exec; time a batch of trivial commands for the record.
	const n = 50
	t1 := time.Now()
	for i := 0; i < n; i++ {
		if _, err := sess.shell.Exec(context.Background(), "true", "", nil, 30); err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("exec of `true` with a layout: %s per command (%d commands)", time.Since(t1)/n, n)

	daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm})
	unmounted = true
	if mounted, err := isMountPoint(app); err != nil || mounted {
		t.Errorf("/app still a mount point after unmount: %v %v", mounted, err)
	}
	// The same batch on a VM without a layout, for comparison.
	setActiveEnv(nil)
	d2 := newDaemonServer(tenantReachableRoot(t))
	d2.containerProcessScope = true
	if code, out := daemonCall(t, d2.handleMount, "/mount", map[string]any{"vmId": "vm_layout_2", "tree": []any{}}); code != http.StatusOK {
		t.Fatalf("mount: %d %v", code, out)
	}
	defer daemonCall(t, d2.handleUnmount, "/unmount", map[string]any{"vmId": "vm_layout_2"})
	sess2, _ := d2.getSession("vm_layout_2")
	t2 := time.Now()
	for i := 0; i < n; i++ {
		if _, err := sess2.shell.Exec(context.Background(), "true", "", nil, 30); err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("exec of `true` without a layout: %s per command (%d commands)", time.Since(t2)/n, n)
}

func isMountPoint(p string) (bool, error) {
	raw, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return false, err
	}
	for _, line := range strings.Split(string(raw), "\n") {
		f := strings.Fields(line)
		if len(f) > 4 && f[4] == p {
			return true, nil
		}
	}
	return false, nil
}

// Services start after the layout is made: a service whose cwd is a workspace-backed layout path starts there, sees
// the files the build seeded, and its writes are the workspace's (root, FUSE). A failed services start undoes the
// layout's bind mounts.
func TestLayoutBeforeServices(t *testing.T) {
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
	setActiveEnv(&envManifest{EnvKey: "env:test-layout-services", Layout: &envLayoutSpec{
		Paths: map[string]layoutPath{"/app": {Source: "workspace"}},
	}})
	app := filepath.Join(lr, "app")
	d := newDaemonServer(tenantReachableRoot(t))
	d.containerProcessScope = true
	d.layoutRoot = lr
	const vm = "vm_layout_svc_1"
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}, "servicesKey": "svc-layout",
		"services": []any{map[string]any{"name": "app", "cwd": app,
			"command": "pwd -P > service-cwd.txt; cat main.py > service-saw.txt; exec sleep 1000",
			"ready":   map[string]any{"command": "test -s " + filepath.Join(app, "service-saw.txt"), "timeoutS": 20}}}})
	if code != http.StatusOK || out["servicesKey"] != "svc-layout" {
		t.Fatalf("mount: %d %v", code, out)
	}
	defer daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm})
	// The first command waits for the service's readiness.
	code, out = daemonCall(t, d.handleExec, "/exec", map[string]any{"vmId": vm, "command": "cat " + filepath.Join(app, "service-cwd.txt") + " " + filepath.Join(app, "service-saw.txt"), "timeoutS": 30})
	if code != http.StatusOK || out["stdout"] != app+"\nprint('hi')\n" {
		t.Fatalf("the service did not start in the bound /app with the seeded file: %d %v", code, out)
	}
	sess, _ := d.getSession(vm)
	if _, err := os.Stat(filepath.Join(sess.mountDir, "app", "service-saw.txt")); err != nil {
		t.Errorf("the service's write is not in the workspace: %v", err)
	}

	// A services start that fails takes the layout's bind mounts down with the session.
	setActiveEnv(&envManifest{EnvKey: "env:test-layout-services", Layout: &envLayoutSpec{Paths: map[string]layoutPath{"/data": {Source: "workspace"}}}})
	d2 := newDaemonServer(tenantReachableRoot(t))
	d2.containerProcessScope = true
	d2.layoutRoot = lr
	d2.servicesDir = filepath.Join(lr, "app", "not-a-dir.txt", "services") // under a file: the start fails
	_ = os.WriteFile(filepath.Join(lr, "app", "not-a-dir.txt"), nil, 0o644)
	code, out = daemonCall(t, d2.handleMount, "/mount", map[string]any{"vmId": "vm_layout_svc_2", "tree": []any{}, "servicesKey": "svc-x",
		"services": []any{map[string]any{"name": "x", "command": "sleep 1000"}}})
	if code == http.StatusOK {
		daemonCall(t, d2.handleUnmount, "/unmount", map[string]any{"vmId": "vm_layout_svc_2"})
		t.Skipf("the services start did not fail here: %v", out)
	}
	if mounted, err := isMountPoint(filepath.Join(lr, "data")); err != nil || mounted {
		t.Errorf("/data still bound after the failed services start (%d %v): %v %v", code, out, mounted, err)
	}
}
