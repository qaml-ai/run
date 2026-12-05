package main

import (
	"context"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// Package managers' caches are written beside the workspace, never into it: with HOME at the workspace, pip's
// ~/.cache/pip and npm's ~/.npm were committed after every command that touched them (production 2026-12-04: 8 s of
// a 28 s npm install). A variable the environment or the VM sets still wins.
func TestPackageCachesLiveOutsideTheWorkspace(t *testing.T) {
	requireRootFuse(t)
	d := newDaemonServer(tenantReachableRoot(t))
	const vm = "vm_cache_1"
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}})
	if code != http.StatusOK {
		t.Fatalf("mount: %d %v", code, out)
	}
	defer daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm})
	sess, _ := d.getSession(vm)
	// What pip and npm do with their default cache locations, as the tenant.
	res, err := sess.shell.Exec(context.Background(),
		`mkdir -p "$XDG_CACHE_HOME/pip" "$npm_config_cache/_cacache" && echo w > "$XDG_CACHE_HOME/pip/wheel" && echo n > "$npm_config_cache/_cacache/x" && echo kept > kept.txt && echo "$HOME|$XDG_CACHE_HOME|$npm_config_cache"`,
		"/workspace", nil, 30)
	if err != nil || res.ExitCode != 0 {
		t.Fatalf("exec: %v %+v", err, res)
	}
	parts := strings.Split(strings.TrimSpace(res.Stdout), "|")
	if len(parts) != 3 || parts[1] == "" || strings.HasPrefix(parts[1], parts[0]) || !strings.HasPrefix(parts[2], parts[1]) {
		t.Fatalf("HOME|XDG_CACHE_HOME|npm_config_cache = %q: the caches must be outside HOME (the workspace)", res.Stdout)
	}
	want := []string{"kept.txt"}
	// Python's bytecode goes to PYTHONPYCACHEPREFIX, beside the workspace: importing a workspace module adds no
	// __pycache__ to the commit.
	if _, err := exec.LookPath("python3"); err == nil {
		res, err := sess.shell.Exec(context.Background(),
			`printf 'x = 1\n' > mod.py && python3 -c 'import mod' && case "$PYTHONPYCACHEPREFIX" in "$HOME"*|"") exit 3;; esac && find "$PYTHONPYCACHEPREFIX" -name 'mod.*.pyc'`,
			"/workspace", nil, 30)
		if err != nil || res.ExitCode != 0 || !strings.Contains(res.Stdout, "/mod.") {
			t.Fatalf("python bytecode: %v %+v", err, res)
		}
		want = []string{"kept.txt", "mod.py"}
	}
	code, out = daemonCall(t, d.handleCollectDelta, "/collect_delta", map[string]any{"vmId": vm, "twoPhase": true})
	puts, _ := out["puts"].([]any)
	var got []string
	for _, p := range puts {
		got = append(got, p.(map[string]any)["path"].(string))
	}
	sort.Strings(got)
	if code != http.StatusOK || strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("collect_delta: %d %v, want only %v", code, out, want)
	}
}

func TestSeedPycacheLinksTheImageMirror(t *testing.T) {
	mirror := filepath.Join(t.TempDir(), "mirror")
	for _, f := range []string{"usr/lib/python3.13/os.cpython-313.pyc", "usr/lib/python3.13/json/__init__.cpython-313.pyc"} {
		if err := os.MkdirAll(filepath.Join(mirror, filepath.Dir(f)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(mirror, f), []byte(f), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	prefix := pycachePrefix(t.TempDir())
	if err := os.Mkdir(prefix, 0o700); err != nil {
		t.Fatal(err)
	}
	n, err := seedPycache(mirror, prefix, tenantFileOwner())
	if err != nil || n != 2 {
		t.Fatalf("seed = %d, %v; want 2 files", n, err)
	}
	for _, f := range []string{"usr/lib/python3.13/os.cpython-313.pyc", "usr/lib/python3.13/json/__init__.cpython-313.pyc"} {
		a, err := os.Stat(filepath.Join(mirror, f))
		if err != nil {
			t.Fatal(err)
		}
		b, err := os.Stat(filepath.Join(prefix, f))
		if err != nil {
			t.Fatalf("%s not seeded: %v", f, err)
		}
		if !os.SameFile(a, b) {
			t.Fatalf("%s is a copy, not a link", f)
		}
	}
	// The directories are the tenant's: Python can add bytecode and rename over a link.
	if err := os.WriteFile(filepath.Join(prefix, "usr/lib/python3.13/new.cpython-313.pyc"), []byte("x"), 0o644); err != nil {
		t.Fatalf("prefix directory not writable: %v", err)
	}
	if n, err := seedPycache(filepath.Join(t.TempDir(), "absent"), prefix, tenantFileOwner()); n != 0 || err != nil {
		t.Fatalf("missing mirror = %d, %v; want 0, nil", n, err)
	}
}

func TestTenantEnvironmentDefaultsYield(t *testing.T) {
	defaults := packageCacheEnv("/s/cache")
	m := &envManifest{Env: map[string]string{"XDG_CACHE_HOME": "/env/cache"}}
	got := "\n" + strings.Join(tenantEnvironmentWithDefaults("/w", defaults, m, map[string]string{"npm_config_cache": "/vm/npm"}), "\n") + "\n"
	for _, want := range []string{"XDG_CACHE_HOME=/env/cache", "npm_config_cache=/vm/npm", "HOME=/w"} {
		if !strings.Contains(got, "\n"+want+"\n") {
			t.Fatalf("missing %s in %s", want, got)
		}
	}
	bare := "\n" + strings.Join(tenantEnvironmentWithDefaults("/w", defaults, nil, nil), "\n") + "\n"
	for _, want := range []string{"XDG_CACHE_HOME=/s/cache", "npm_config_cache=/s/cache/npm", "PYTHONPYCACHEPREFIX=/s/cache/pycache"} {
		if !strings.Contains(bare, "\n"+want+"\n") {
			t.Fatalf("missing %s in %s", want, bare)
		}
	}
}
