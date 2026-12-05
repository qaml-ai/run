package main

import (
	"encoding/base64"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testEnvBuilder(t *testing.T) *envBuilder {
	t.Helper()
	dir := t.TempDir()
	for _, p := range []string{filepath.Dir(dir), dir} {
		if err := os.Chmod(p, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return &envBuilder{paths: envPaths{Root: filepath.Join(dir, "env"), Manifest: filepath.Join(dir, "etc", "env.json")}}
}

func waitEnv(t *testing.T, b *envBuilder) envBuildStatus {
	t.Helper()
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		if s := b.snapshot(); s.State != "running" {
			return s
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("environment build did not finish")
	return envBuildStatus{}
}

func requireBash(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("bash"); err != nil {
		t.Skip("bash not installed")
	}
}

func TestEnvironmentBuildRunsSetupAsTenantAndWritesManifest(t *testing.T) {
	requireBash(t)
	t.Cleanup(func() { setActiveEnv(nil) })
	b := testEnvBuilder(t)
	spec := envSpec{EnvKey: "env:test-ready-1", Env: map[string]string{"GREETING": "hello"}}
	spec.Files = []envFile{{Path: "conf/settings.txt", Data: base64.StdEncoding.EncodeToString([]byte("from-file\n"))}}
	spec.Setup = []envSetupCommand{
		// Runs in the build's scratch workspace, with the files, as the tenant, with no_new_privs and the env's variables.
		{Command: `cat conf/settings.txt > "$CAMELRUN_ENV/bin/settings"; printf '#!/bin/sh\necho tool-%s\n' "$GREETING" > "$CAMELRUN_ENV/bin/mytool"; chmod +x "$CAMELRUN_ENV/bin/mytool"; awk '/^NoNewPrivs:/ {print $2}' /proc/self/status > "$CAMELRUN_ENV/bin/nnp"; id -u > "$CAMELRUN_ENV/bin/uid"`},
		{Command: `pwd > "$CAMELRUN_ENV/bin/cwd"`, Cwd: "/workspace/conf"},
	}
	if err := validateEnvSpec(&spec); err != nil {
		t.Fatal(err)
	}
	if err := b.start(spec); err != nil {
		t.Fatal(err)
	}
	s := waitEnv(t, b)
	if s.State != "ready" {
		t.Fatalf("build: %+v", s)
	}
	root := b.paths.Root
	read := func(name string) string {
		raw, err := os.ReadFile(filepath.Join(root, "bin", name))
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(string(raw))
	}
	if read("settings") != "from-file" || read("nnp") != "1" || !strings.HasSuffix(read("cwd"), "/work/conf") {
		t.Fatalf("setup ran wrong: settings=%q nnp=%q cwd=%q", read("settings"), read("nnp"), read("cwd"))
	}
	if os.Geteuid() == 0 && read("uid") != "1000" {
		t.Fatalf("setup ran as uid %s", read("uid"))
	}
	if _, err := os.Stat(filepath.Join(root, "work")); !os.IsNotExist(err) {
		t.Fatal("the build's scratch workspace was kept")
	}
	m, err := loadEnvManifest(b.paths.Manifest)
	if err != nil || m == nil || m.EnvKey != spec.EnvKey || m.Env["GREETING"] != "hello" {
		t.Fatalf("manifest: %+v, %v", m, err)
	}
	if currentEnv() == nil || currentEnv().EnvKey != spec.EnvKey {
		t.Fatal("the built environment is not active")
	}
	// A tenant command started afterwards finds the environment's programs first on PATH.
	cmd := exec.Command("bash", "--noprofile", "--norc", "-c", `mytool; echo "$GREETING"`)
	configureTenantCommandWith(cmd, t.TempDir(), m, map[string]string{"GREETING": "per-vm"})
	out, err := startAndOutput(cmd)
	if err != nil || strings.TrimSpace(out) != "tool-hello\nper-vm" {
		t.Fatalf("tenant command in the environment: %q, %v", out, err)
	}
	if err := b.start(spec); err == nil {
		t.Fatal("a container built a second environment")
	}
}

func startAndOutput(cmd *exec.Cmd) (string, error) {
	var buf strings.Builder
	cmd.Stdout, cmd.Stderr = &buf, &buf
	if err := startTenantCommand(cmd); err != nil {
		return "", err
	}
	err := cmd.Wait()
	return buf.String(), err
}

func TestEnvironmentBuildFailureKeepsLogTailAndNoManifest(t *testing.T) {
	requireBash(t)
	t.Cleanup(func() { setActiveEnv(nil) })
	b := testEnvBuilder(t)
	spec := envSpec{EnvKey: "env:test-failed-1", Setup: []envSetupCommand{{Command: "echo before-the-failure; echo oops >&2; exit 7"}, {Command: "echo never"}}}
	if err := b.start(spec); err != nil {
		t.Fatal(err)
	}
	s := waitEnv(t, b)
	if s.State != "failed" || s.ExitCode != 7 || !strings.Contains(s.Error, "setup command 1 exited with 7") ||
		!strings.Contains(s.LogTail, "before-the-failure") || !strings.Contains(s.LogTail, "oops") || strings.Contains(s.LogTail, "never") {
		t.Fatalf("failed build: %+v", s)
	}
	if _, err := os.Stat(b.paths.Manifest); !os.IsNotExist(err) {
		t.Fatal("a failed build wrote a manifest")
	}
	if currentEnv() != nil {
		t.Fatal("a failed build is active")
	}
}

func TestEnvironmentBuildTimesOut(t *testing.T) {
	requireBash(t)
	b := testEnvBuilder(t)
	spec := envSpec{EnvKey: "env:test-timeout", TimeoutS: 1, Setup: []envSetupCommand{{Command: "sleep 30"}}}
	if err := b.start(spec); err != nil {
		t.Fatal(err)
	}
	s := waitEnv(t, b)
	if s.State != "failed" || !strings.Contains(s.Error, "timed out") || s.Code != "environment_build_timeout" {
		t.Fatalf("timed-out build: %+v", s)
	}
}

func TestEnvironmentGemWithoutRubyFails(t *testing.T) {
	if _, err := exec.LookPath("gem"); err == nil {
		t.Skip("this host has Ruby")
	}
	b := testEnvBuilder(t)
	spec := envSpec{EnvKey: "env:test-gem"}
	spec.Packages.Gem = []string{"rake"}
	if err := b.start(spec); err != nil {
		t.Fatal(err)
	}
	if s := waitEnv(t, b); s.State != "failed" || !strings.Contains(s.Error, "need Ruby") {
		t.Fatalf("gem build: %+v", s)
	}
}

func TestEnvironmentSpecValidation(t *testing.T) {
	ok := envSpec{EnvKey: "env:abcdef12"}
	if err := validateEnvSpec(&ok); err != nil {
		t.Fatal(err)
	}
	bad := []func(s *envSpec){
		func(s *envSpec) { s.EnvKey = "x" },
		func(s *envSpec) { s.Packages.Pip = []string{"--index-url=http://evil"} },
		func(s *envSpec) { s.Packages.Npm = []string{"a b"} },
		func(s *envSpec) { s.Env = map[string]string{"PATH": "/x"} },
		func(s *envSpec) { s.Env = map[string]string{"CAMELFS_DAEMON_TOKEN": "x"} },
		func(s *envSpec) { s.Env = map[string]string{"A=B": "x"} },
		func(s *envSpec) { s.Files = []envFile{{Path: "../etc/passwd"}} },
		func(s *envSpec) { s.Files = []envFile{{Path: "/abs"}} },
		func(s *envSpec) { s.Setup = []envSetupCommand{{Command: "true", Cwd: "relative"}} },
	}
	for i, mutate := range bad {
		s := envSpec{EnvKey: "env:abcdef12"}
		mutate(&s)
		if err := validateEnvSpec(&s); err == nil {
			t.Fatalf("bad spec %d accepted", i)
		}
	}
}

func TestTenantEnvironmentOrderAndToken(t *testing.T) {
	m := &envManifest{EnvKey: "env:x", PathPrefix: []string{"/opt/camelrun/env/bin"}, Env: map[string]string{"A": "env", "B": "env"}}
	got := strings.Join(tenantEnvironment("/home/t", m, map[string]string{"B": "vm", "CAMELFS_DAEMON_TOKEN": "secret", "PATH": "/evil"}), "\n")
	for _, want := range []string{"A=env", "B=vm", "HOME=/home/t", "PATH=/opt/camelrun/env/bin:/usr/local/bin:/usr/bin:/bin"} {
		if !strings.Contains(got, want+"\n") && !strings.HasSuffix(got, want) {
			t.Fatalf("missing %s in %s", want, got)
		}
	}
	if strings.Contains(got, "secret") || strings.Contains(got, "/evil") || strings.Count(got, "PATH=") != 1 {
		t.Fatalf("tenant environment: %s", got)
	}
	if bare := strings.Join(tenantEnvironment("/h", nil, nil), " "); !strings.Contains(bare, "PATH=/usr/local/bin:/usr/bin:/bin") {
		t.Fatalf("bare environment: %s", bare)
	}
}

func TestEnvironmentManifestLoad(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "env.json")
	if m, err := loadEnvManifest(p); m != nil || err != nil {
		t.Fatal("a missing manifest is not the bare image")
	}
	if err := os.WriteFile(p, []byte("{"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := loadEnvManifest(p); err == nil {
		t.Fatal("a broken manifest was accepted")
	}
}

func TestUsesPipConfig(t *testing.T) {
	if usesPipConfig(map[string]string{"FOO": "1", "UV_INDEX_URL": "https://example.com/simple"}) {
		t.Fatal("no PIP_ variable: uv")
	}
	if !usesPipConfig(map[string]string{"PIP_INDEX_URL": "https://example.com/simple"}) {
		t.Fatal("PIP_INDEX_URL: pip")
	}
}
