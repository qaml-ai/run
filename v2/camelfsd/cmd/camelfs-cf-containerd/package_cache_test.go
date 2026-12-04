package main

import (
	"context"
	"net/http"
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
	code, out = daemonCall(t, d.handleCollectDelta, "/collect_delta", map[string]any{"vmId": vm, "twoPhase": true})
	puts, _ := out["puts"].([]any)
	if code != http.StatusOK || len(puts) != 1 || puts[0].(map[string]any)["path"] != "kept.txt" {
		t.Errorf("collect_delta: %d %v, want only kept.txt", code, out)
	}
}

func TestTenantEnvironmentDefaultsYield(t *testing.T) {
	defaults := packageManagerEnv("/s/cache")
	m := &envManifest{Env: map[string]string{"XDG_CACHE_HOME": "/env/cache"}}
	got := "\n" + strings.Join(tenantEnvironmentWithDefaults("/w", defaults, m, map[string]string{"npm_config_cache": "/vm/npm"}), "\n") + "\n"
	for _, want := range []string{"XDG_CACHE_HOME=/env/cache", "npm_config_cache=/vm/npm", "HOME=/w"} {
		if !strings.Contains(got, "\n"+want+"\n") {
			t.Fatalf("missing %s in %s", want, got)
		}
	}
	bare := "\n" + strings.Join(tenantEnvironmentWithDefaults("/w", defaults, nil, nil), "\n") + "\n"
	for _, want := range []string{"XDG_CACHE_HOME=/s/cache", "npm_config_cache=/s/cache/npm"} {
		if !strings.Contains(bare, "\n"+want+"\n") {
			t.Fatalf("missing %s in %s", want, bare)
		}
	}
}

// pip and npm defaults that cost time and tell an agent nothing (packageManagerEnv); an agent's own setting wins.
func TestPackageManagerDefaults(t *testing.T) {
	env := packageManagerEnv("/s/cache")
	for k, want := range map[string]string{"PIP_COMPILE": "false", "PIP_DISABLE_PIP_VERSION_CHECK": "1", "npm_config_update_notifier": "false", "npm_config_fund": "false"} {
		if env[k] != want {
			t.Errorf("%s = %q, want %q", k, env[k], want)
		}
	}
	got := "\n" + strings.Join(tenantEnvironmentWithDefaults("/w", env, nil, map[string]string{"PIP_COMPILE": "true"}), "\n") + "\n"
	if !strings.Contains(got, "\nPIP_COMPILE=true\n") {
		t.Errorf("the VM's own PIP_COMPILE did not win: %s", got)
	}
}
