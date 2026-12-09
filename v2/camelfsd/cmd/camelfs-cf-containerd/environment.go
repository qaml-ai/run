package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Environments: packages and setup commands installed once, as the tenant (uid 1000, no_new_privs), into a
// tenant-owned prefix. The Worker then snapshots the container's root filesystem and boots later VMs from that
// snapshot. The one exception to "nothing from the image runs as root" is system packages (environment_system.go):
// apt-get, as root, first, in a fresh build container whose egress reaches only the Debian snapshot mirror.
//
// The manifest (/etc/camelrun/env.json) is written by the daemon, as root, only after every step succeeded. It is
// what a VM restored from the snapshot reports in its mount response (`envKey`), so the Worker can confirm the VM
// runs the environment it asked for, and it supplies the environment's PATH and variables to every tenant command.

// envPaths are the environment's locations; tests use a temporary root.
type envPaths struct {
	Root     string // tenant-owned prefix
	Manifest string // root-owned
	// LayoutRoot is where layout paths are made ("": the container's root; tests use a temporary directory).
	LayoutRoot string
}

var defaultEnvPaths = envPaths{Root: "/opt/camelrun/env", Manifest: "/etc/camelrun/env.json"}

// goToolchainVersion is the Go toolchain fetched from proxy.golang.org (a package-manager host) when the image has
// no `go`: the module zip of golang.org/toolchain holds a complete Go distribution.
const goToolchainVersion = "1.24.4"

// The toolchain bootstraps' download locations (package-manager hosts); tests point them at local fixtures.
var (
	rustupInitURL      = "https://static.rust-lang.org/rustup/dist/x86_64-unknown-linux-gnu/rustup-init"
	goToolchainBaseURL = "https://proxy.golang.org/golang.org/toolchain/@v/"
)

// tenantSystemPath ends every tenant PATH, after the environment's own directories.
var tenantSystemPath = []string{"/usr/local/bin", "/usr/bin", "/bin"}

type envSetupCommand struct {
	Command string `json:"command"`
	Cwd     string `json:"cwd,omitempty"`
}

type envFile struct {
	Path string `json:"path"` // workspace-relative
	Data string `json:"data"` // standard base64
}

type envSpec struct {
	EnvKey   string `json:"envKey"`
	Packages struct {
		Pip   []string `json:"pip"`
		Npm   []string `json:"npm"`
		Cargo []string `json:"cargo"`
		Go    []string `json:"go"`
		Gem   []string `json:"gem"`
	} `json:"packages"`
	Setup []envSetupCommand `json:"setup"`
	// Files are written into the build's scratch workspace before the setup commands run (they are not kept).
	Files []envFile         `json:"files"`
	Env   map[string]string `json:"env"`
	// ShellEnv is applied to the install only (for example the CA variables of a limited network).
	ShellEnv map[string]string `json:"shellEnv"`
	TimeoutS int               `json:"timeoutS"`
	// System packages (apt, as root, before everything else). Stage "system" stops after them (the holder
	// snapshots that container and builds the rest from the snapshot); SystemInstalled says this container was
	// restored from that snapshot, so apt must not run again and the stage's record must match.
	System          *envSystemSpec `json:"system,omitempty"`
	Stage           string         `json:"stage,omitempty"`
	SystemInstalled bool           `json:"systemInstalled,omitempty"`
	// Layout: absolute directories every tenant command sees (layout.go); made before the setup steps.
	Layout *envLayoutSpec `json:"layout,omitempty"`
}

// envManifest is what a VM restored from the environment's snapshot applies to tenant commands.
type envManifest struct {
	EnvKey string            `json:"envKey"`
	Env    map[string]string `json:"env"`
	// PathPrefix is prepended to the tenant's PATH.
	PathPrefix []string `json:"pathPrefix"`
	// Layout is applied by every mount of a VM restored from the snapshot (layout.go).
	Layout *envLayoutSpec `json:"layout,omitempty"`
}

var (
	activeEnvMu sync.RWMutex
	activeEnv   *envManifest
)

func currentEnv() *envManifest {
	activeEnvMu.RLock()
	defer activeEnvMu.RUnlock()
	return activeEnv
}

func setActiveEnv(m *envManifest) {
	activeEnvMu.Lock()
	activeEnv = m
	activeEnvMu.Unlock()
}

// loadEnvManifest reads the manifest of a container restored from an environment snapshot (nil when there is none).
// A manifest that exists but cannot be read stops the daemon: never run a VM without the environment it holds.
func loadEnvManifest(p string) (*envManifest, error) {
	raw, err := os.ReadFile(p)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read environment manifest: %w", err)
	}
	var m envManifest
	if err := json.Unmarshal(raw, &m); err != nil || m.EnvKey == "" {
		return nil, fmt.Errorf("environment manifest %s is invalid", p)
	}
	return &m, nil
}

var (
	envKeyRE    = regexp.MustCompile(`^[a-z0-9:_-]{8,128}$`)
	envNameRE   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
	reservedEnv = map[string]bool{"PATH": true, "HOME": true, "USER": true, "LOGNAME": true, "LANG": true, "PWD": true, "SHELL": true}
)

// validPackage refuses what could be read as an option or is not one printable word: packages reach the package
// managers as argv entries (no shell), so only a leading '-' could change their meaning.
func validPackage(p string) bool {
	if p == "" || len(p) > 256 || strings.HasPrefix(p, "-") {
		return false
	}
	for _, r := range p {
		if r <= ' ' || r == 0x7f {
			return false
		}
	}
	return true
}

func validateEnvSpec(s *envSpec) error {
	if !envKeyRE.MatchString(s.EnvKey) {
		return fmt.Errorf("invalid envKey")
	}
	for kind, list := range map[string][]string{"pip": s.Packages.Pip, "npm": s.Packages.Npm, "cargo": s.Packages.Cargo, "go": s.Packages.Go, "gem": s.Packages.Gem} {
		if len(list) > 500 {
			return fmt.Errorf("too many %s packages", kind)
		}
		for _, p := range list {
			if !validPackage(p) {
				return fmt.Errorf("invalid %s package %q", kind, truncate(p, 80))
			}
		}
	}
	if err := validateSystemSpec(s); err != nil {
		return err
	}
	if err := validateLayout(s.Layout); err != nil {
		return err
	}
	if len(s.Setup) > 50 {
		return fmt.Errorf("too many setup commands")
	}
	for _, c := range s.Setup {
		if c.Command == "" || len(c.Command) > 64*1024 || strings.ContainsRune(c.Command, 0) {
			return fmt.Errorf("invalid setup command")
		}
		if c.Cwd != "" && (!path.IsAbs(c.Cwd) || strings.ContainsRune(c.Cwd, 0)) {
			return fmt.Errorf("setup cwd must be absolute")
		}
	}
	if len(s.Files) > 100 {
		return fmt.Errorf("too many files")
	}
	for _, f := range s.Files {
		clean := path.Clean("/" + f.Path)
		if f.Path == "" || clean == "/" || strings.Contains(f.Path, "\x00") || path.Clean(f.Path) != strings.TrimPrefix(clean, "/") {
			return fmt.Errorf("invalid file path %q", truncate(f.Path, 80))
		}
	}
	for _, m := range []map[string]string{s.Env, s.ShellEnv} {
		for k, v := range m {
			if !envNameRE.MatchString(k) || reservedEnv[k] || strings.HasPrefix(k, "CAMELFS_") || strings.ContainsRune(v, 0) {
				return fmt.Errorf("environment variable %q is not allowed", truncate(k, 80))
			}
		}
	}
	return nil
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

// envBuildStatus is the state of this container's one environment build.
type envBuildStatus struct {
	State    string `json:"state"` // idle | running | ready | failed
	EnvKey   string `json:"envKey,omitempty"`
	Step     string `json:"step,omitempty"`
	ExitCode int    `json:"exitCode,omitempty"`
	Error    string `json:"error,omitempty"`
	// Code names a failure: environment_package_not_found, environment_package_install_failed,
	// environment_package_unsafe, environment_build_timeout or environment_build_failed.
	Code    string `json:"code,omitempty"`
	LogTail string `json:"logTail,omitempty"`
	// Stage echoes a system stage; SystemInstalled the system packages this build installed (name=version).
	Stage           string   `json:"stage,omitempty"`
	SystemInstalled []string `json:"systemInstalled,omitempty"`
	// DurationMs is the build's wall time once it ended.
	DurationMs int64 `json:"durationMs,omitempty"`
	// AptRetries is how many apt steps ran again because a download failed (runAptFetching).
	AptRetries int `json:"aptRetries,omitempty"`
}

type envBuilder struct {
	mu       sync.Mutex
	paths    envPaths
	sys      systemPaths
	egressCA egressCAPaths
	status   envBuildStatus
	log      *lockedTail
}

const envLogTailBytes = 8 * 1024

// lockedTail keeps the last bytes written by concurrent writers (a command's stdout and stderr).
type lockedTail struct {
	mu  sync.Mutex
	buf []byte
	max int
}

func (t *lockedTail) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if len(t.buf) > t.max {
		t.buf = append([]byte(nil), t.buf[len(t.buf)-t.max:]...)
	}
	return len(p), nil
}

func (t *lockedTail) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return string(t.buf)
}

func (b *envBuilder) snapshot() envBuildStatus {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.status
	if s.State == "" {
		s.State = "idle"
	}
	if b.log != nil {
		s.LogTail = b.log.String()
	}
	return s
}

// start begins the build once per container. A container that holds an environment never builds another.
func (b *envBuilder) start(spec envSpec) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.status.State != "" {
		return fmt.Errorf("this container already built an environment (%s)", b.status.State)
	}
	if currentEnv() != nil {
		return fmt.Errorf("this container already holds an environment")
	}
	b.status = envBuildStatus{State: "running", EnvKey: spec.EnvKey}
	b.log = &lockedTail{max: envLogTailBytes}
	go b.run(spec)
	return nil
}

func (b *envBuilder) setStep(step string) {
	b.mu.Lock()
	b.status.Step = step
	b.mu.Unlock()
	fmt.Fprintf(b.log, "+ %s\n", step)
}

func (b *envBuilder) run(spec envSpec) {
	t0 := time.Now()
	timeout := time.Duration(spec.TimeoutS) * time.Second
	if timeout <= 0 || timeout > 30*time.Minute {
		timeout = 15 * time.Minute
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	var manifest *envManifest
	var marker *systemMarker
	var code int
	var err error
	if spec.System != nil && !spec.SystemInstalled {
		marker, code, err = b.installSystem(ctx, spec)
	} else if spec.System != nil {
		err = checkSystemMarker(b.sys.Marker, spec)
	}
	if err == nil && spec.Stage != "system" {
		manifest, code, err = b.install(ctx, spec)
		if err == nil {
			err = writeEnvManifest(b.paths.Manifest, manifest)
		}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.status.DurationMs = time.Since(t0).Milliseconds()
	if err != nil {
		b.status.Code = errBuildFailed
		var ee *envError
		if ctx.Err() != nil {
			err = fmt.Errorf("%s: timed out after %s", b.status.Step, timeout)
			b.status.Code = errBuildTimeout
		} else if errors.As(err, &ee) {
			b.status.Code = ee.code
		}
		b.status.State, b.status.ExitCode, b.status.Error = "failed", code, err.Error()
		return
	}
	if marker != nil {
		b.status.SystemInstalled = marker.Installed
	}
	b.status.Stage = spec.Stage
	if manifest != nil {
		setActiveEnv(manifest)
	}
	b.status.State, b.status.Step = "ready", ""
}

// envLayout is where each package manager installs under the prefix. Only the managers the environment uses set
// their variables: a VIRTUAL_ENV or CARGO_HOME naming a directory that does not exist misleads tools (uv, cargo).
func envLayout(root string, spec envSpec) (pathPrefix []string, env map[string]string) {
	p := spec.Packages
	pathPrefix = []string{filepath.Join(root, "bin")}
	env = map[string]string{"CAMELRUN_ENV": root}
	if len(p.Pip) > 0 {
		pathPrefix = append(pathPrefix, filepath.Join(root, "python", "bin"))
		env["VIRTUAL_ENV"] = filepath.Join(root, "python")
	}
	if len(p.Npm) > 0 {
		pathPrefix = append(pathPrefix, filepath.Join(root, "npm", "bin"))
		env["NODE_PATH"] = filepath.Join(root, "npm", "lib", "node_modules")
	}
	if len(p.Cargo) > 0 {
		pathPrefix = append(pathPrefix, filepath.Join(root, "cargo", "bin"))
		env["CARGO_HOME"] = filepath.Join(root, "cargo")
		env["RUSTUP_HOME"] = filepath.Join(root, "rustup")
	}
	if len(p.Go) > 0 {
		pathPrefix = append(pathPrefix, filepath.Join(root, "go", "bin"))
		env["GOPATH"] = filepath.Join(root, "gopath")
		env["GOBIN"] = filepath.Join(root, "go", "bin")
		env["GOTOOLCHAIN"] = "local"
	}
	if len(p.Gem) > 0 {
		pathPrefix = append(pathPrefix, filepath.Join(root, "gem", "bin"))
		env["GEM_HOME"] = filepath.Join(root, "gem")
		env["GEM_PATH"] = filepath.Join(root, "gem")
	}
	return pathPrefix, env
}

func (b *envBuilder) install(ctx context.Context, spec envSpec) (*envManifest, int, error) {
	root := b.paths.Root
	owner := tenantFileOwner()
	work := filepath.Join(root, "work")
	b.setStep("prepare " + root)
	for _, dir := range []string{root, filepath.Join(root, "home"), filepath.Join(root, "bin"), work} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, 0, err
		}
		if err := os.Lchown(dir, int(owner.UID), int(owner.GID)); err != nil {
			return nil, 0, err
		}
	}
	if spec.Layout != nil {
		b.setStep("layout")
		if err := prepareBuildLayout(b.paths.LayoutRoot, spec.Layout, owner); err != nil {
			return nil, 0, &envError{code: errBuildFailed, msg: err.Error()}
		}
	}
	// No tenant process has run in this container yet, so nothing under the prefix can be a planted link.
	for _, f := range spec.Files {
		data, err := base64.StdEncoding.DecodeString(f.Data)
		if err != nil {
			return nil, 0, fmt.Errorf("file %s: invalid base64", f.Path)
		}
		dst := filepath.Join(work, filepath.FromSlash(path.Clean(f.Path)))
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return nil, 0, err
		}
		for d := filepath.Dir(dst); d != work && strings.HasPrefix(d, work); d = filepath.Dir(d) {
			_ = os.Lchown(d, int(owner.UID), int(owner.GID))
		}
		fd, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC|syscall.O_NOFOLLOW, 0o644)
		if err != nil {
			return nil, 0, err
		}
		_, werr := fd.Write(data)
		if err := fd.Chown(int(owner.UID), int(owner.GID)); werr == nil {
			werr = err
		}
		if err := fd.Close(); werr == nil {
			werr = err
		}
		if werr != nil {
			return nil, 0, werr
		}
	}

	pathPrefix, layoutEnv := envLayout(root, spec)
	manifestEnv := map[string]string{}
	for k, v := range layoutEnv {
		manifestEnv[k] = v
	}
	for k, v := range spec.Env {
		manifestEnv[k] = v
	}
	m := &envManifest{EnvKey: spec.EnvKey, Env: manifestEnv, PathPrefix: pathPrefix, Layout: spec.Layout}
	installEnv := map[string]string{
		"PIP_NO_INPUT": "1", "PIP_DISABLE_PIP_VERSION_CHECK": "1",
		"npm_config_update_notifier": "false", "npm_config_fund": "false", "npm_config_audit": "false",
	}
	for k, v := range spec.ShellEnv {
		installEnv[k] = v
	}
	home := filepath.Join(root, "home")
	// Programs are found where the tenant's own PATH finds them: the environment's directories first (a toolchain an
	// earlier step installed there), then the system's. Never the daemon's PATH, which the tenant does not have.
	searchPath := append(append([]string{}, pathPrefix...), tenantSystemPath...)
	lookPath := func(name string) (string, bool) {
		for _, dir := range searchPath {
			p := filepath.Join(dir, name)
			if info, err := os.Stat(p); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
				return p, true
			}
		}
		return "", false
	}
	run := func(step, dir string, argv ...string) (int, error) {
		b.setStep(step)
		prog := argv[0]
		if !strings.Contains(prog, "/") {
			found, ok := lookPath(prog)
			if !ok {
				return 127, fmt.Errorf("%s: %s is not on the environment's PATH (%s)", step, prog, strings.Join(searchPath, ":"))
			}
			prog = found
		}
		cmd := exec.Command(prog, argv[1:]...)
		cmd.Dir = dir
		configureTenantCommandWith(cmd, home, m, installEnv)
		cmd.Stdout, cmd.Stderr = b.log, b.log
		if err := startTenantCommand(cmd); err != nil {
			return 127, fmt.Errorf("%s: %w", step, err)
		}
		done := make(chan error, 1)
		go func() { done <- cmd.Wait() }()
		select {
		case err := <-done:
			if err != nil {
				code := 1
				var ee *exec.ExitError
				if errors.As(err, &ee) {
					code = ee.ExitCode()
				}
				return code, fmt.Errorf("%s exited with %d", step, code)
			}
			return 0, nil
		case <-ctx.Done():
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			<-done
			return 137, ctx.Err()
		}
	}
	has := func(name string) bool {
		_, ok := lookPath(name)
		return ok
	}
	p := spec.Packages
	if len(p.Pip) > 0 {
		venv := filepath.Join(root, "python")
		if uv, ok := lookPath("uv"); ok && !usesPipConfig(spec.Env) {
			// uv installs the same wheels several times faster than pip (pilot, requests numpy pandas: 3 s, pip 23 s).
			// --seed puts pip in the venv as `python3 -m venv` does, so the tenant's own `pip install` keeps working;
			// --compile-bytecode writes the .pyc files pip writes, so a session's first import does not compile them.
			if code, err := run("uv venv", home, uv, "venv", "--quiet", "--seed", "--system-site-packages", venv); err != nil {
				return nil, code, err
			}
			if code, err := run("pip install "+strings.Join(p.Pip, " ")+" (uv)", home, append([]string{uv, "pip", "install", "--compile-bytecode", "--python", filepath.Join(venv, "bin", "python")}, p.Pip...)...); err != nil {
				return nil, code, err
			}
		} else {
			if code, err := run("python3 -m venv", home, "python3", "-m", "venv", "--system-site-packages", venv); err != nil {
				return nil, code, err
			}
			if code, err := run("pip install "+strings.Join(p.Pip, " "), home, append([]string{filepath.Join(venv, "bin", "pip"), "install", "--no-input"}, p.Pip...)...); err != nil {
				return nil, code, err
			}
		}
	}
	if len(p.Npm) > 0 {
		if code, err := run("npm install -g "+strings.Join(p.Npm, " "), home, append([]string{"npm", "install", "-g", "--prefix", filepath.Join(root, "npm")}, p.Npm...)...); err != nil {
			return nil, code, err
		}
	}
	if len(p.Cargo) > 0 {
		if !has("cargo") {
			init := filepath.Join(root, "rustup-init")
			if code, err := run("download rustup-init", home, "curl", "-sSfL", "--retry", "2", "-o", init, rustupInitURL); err != nil {
				return nil, code, err
			}
			if code, err := run("rustup-init", home, "sh", "-c", `chmod 0755 "$1" && "$1" -y --no-modify-path --profile minimal && rm -f "$1"`, "rustup-init", init); err != nil {
				return nil, code, err
			}
		}
		if code, err := run("cargo install "+strings.Join(p.Cargo, " "), home, append([]string{"cargo", "install", "--locked", "--root", filepath.Join(root, "cargo")}, p.Cargo...)...); err != nil {
			return nil, code, err
		}
	}
	if len(p.Go) > 0 {
		if !has("go") {
			mod := "v0.0.1-go" + goToolchainVersion + ".linux-amd64"
			zip := filepath.Join(root, "go-toolchain.zip")
			if code, err := run("download Go "+goToolchainVersion, home, "curl", "-sSfL", "--retry", "2", "-o", zip, goToolchainBaseURL+mod+".zip"); err != nil {
				return nil, code, err
			}
			goroot := filepath.Join(root, "goroot")
			// A module zip keeps no file modes: the programs in bin and pkg/tool are made executable again (what the go
			// command does when it unpacks a toolchain itself).
			script := `set -e; rm -rf "$2.tmp"; mkdir -p "$2.tmp"; unzip -q "$1" -d "$2.tmp"; mv "$2.tmp/golang.org/toolchain@$3" "$2"; rm -rf "$2.tmp" "$1"; ` +
				`find "$2/bin" "$2/pkg/tool" -type f -exec chmod 0755 {} +; ln -sf "$2/bin/go" "$2/bin/gofmt" "$4/"`
			if code, err := run("unpack Go "+goToolchainVersion, home, "sh", "-c", script, "unpack", zip, goroot, mod, filepath.Join(root, "bin")); err != nil {
				return nil, code, err
			}
		}
		for _, pkg := range p.Go {
			if !strings.Contains(pkg, "@") {
				pkg += "@latest"
			}
			if code, err := run("go install "+pkg, home, "go", "install", pkg); err != nil {
				return nil, code, err
			}
		}
	}
	if len(p.Gem) > 0 {
		if !has("gem") {
			return nil, 127, fmt.Errorf("gem packages need Ruby, which this image does not include")
		}
		if code, err := run("gem install "+strings.Join(p.Gem, " "), home, append([]string{"gem", "install", "--no-document", "--install-dir", filepath.Join(root, "gem"), "--bindir", filepath.Join(root, "gem", "bin")}, p.Gem...)...); err != nil {
			return nil, code, err
		}
	}
	for i, c := range spec.Setup {
		dir := work
		if c.Cwd != "" && c.Cwd != "/workspace" && !strings.HasPrefix(c.Cwd, "/workspace/") {
			dir = c.Cwd
		} else if strings.HasPrefix(c.Cwd, "/workspace/") {
			dir = filepath.Join(work, strings.TrimPrefix(c.Cwd, "/workspace/"))
		}
		if spec.Layout != nil && b.paths.LayoutRoot != "" {
			for k := range spec.Layout.Paths {
				if isUnder(c.Cwd, k) {
					dir = layoutTarget(b.paths.LayoutRoot, c.Cwd)
				}
			}
		}
		if code, err := run(fmt.Sprintf("setup command %d", i+1), dir, "bash", "--noprofile", "--norc", "-e", "-c", c.Command); err != nil {
			return nil, code, err
		}
	}
	// tmp-backed layout directories start empty on every VM; workspace-backed ones seed new workspaces (bounded).
	if dirs := tmpLayoutDirs(b.paths.LayoutRoot, spec.Layout); len(dirs) > 0 {
		if code, err := run("empty tmp layout paths", home, append(append([]string{"find"}, dirs...), "-mindepth", "1", "-delete")...); err != nil {
			return nil, code, err
		}
	}
	b.setStep("check layout")
	if err := checkBuildLayoutSeed(b.paths.LayoutRoot, spec.Layout); err != nil {
		return nil, 1, err
	}
	// After the tenant's commands ran, the prefix may hold links they planted: the cleanup runs as the tenant too.
	// The scratch workspace goes, and download caches, which only make the snapshot (and every restore) larger.
	if code, err := run("finish", home, "rm", "-rf", "--", work, filepath.Join(home, ".cache", "pip"), filepath.Join(home, ".cache", "uv"), filepath.Join(home, ".npm", "_cacache"),
		filepath.Join(root, "cargo", "registry", "cache"), filepath.Join(root, "gopath", "pkg", "mod", "cache", "download")); err != nil {
		return nil, code, err
	}
	return m, 0, nil
}

// usesPipConfig reports whether the environment configures pip through its variables (PIP_INDEX_URL,
// PIP_EXTRA_INDEX_URL, PIP_CONFIG_FILE, ...). uv does not read them, so such an environment installs with pip itself.
func usesPipConfig(env map[string]string) bool {
	for k := range env {
		if strings.HasPrefix(k, "PIP_") {
			return true
		}
	}
	return false
}

// writeEnvManifest is the last step of a successful build: root-owned, outside the tenant's prefix.
func writeEnvManifest(p string, m *envManifest) error {
	raw, err := json.Marshal(m)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	return writeFileAtomic(p, raw, 0o644)
}

// tenantEnvironment is the tenant's environment: the defaults, then the environment's manifest, then the
// per-VM variables (later entries win; the daemon token never reaches it).
func tenantEnvironment(home string, m *envManifest, extra map[string]string) []string {
	return tenantEnvironmentWithDefaults(home, nil, m, extra)
}

// tenantEnvironmentWithDefaults is tenantEnvironment with `defaults` set under the manifest and the per-VM variables.
func tenantEnvironmentWithDefaults(home string, defaults map[string]string, m *envManifest, extra map[string]string) []string {
	pathValue := strings.Join(tenantSystemPath, ":")
	vars := map[string]string{"HOME": home, "USER": "node", "LOGNAME": "node", "LANG": "C.UTF-8"}
	for k, v := range defaults {
		vars[k] = v
	}
	if m != nil {
		if len(m.PathPrefix) > 0 {
			pathValue = strings.Join(m.PathPrefix, ":") + ":" + pathValue
		}
		for k, v := range m.Env {
			vars[k] = v
		}
	}
	for k, v := range extra {
		vars[k] = v
	}
	delete(vars, "CAMELFS_DAEMON_TOKEN")
	vars["PATH"] = pathValue
	keys := make([]string, 0, len(vars))
	for k := range vars {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, k+"="+vars[k])
	}
	return out
}

func (d *daemonServer) handleEnvInstall(w http.ResponseWriter, r *http.Request) {
	var spec envSpec
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<20)).Decode(&spec); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	if err := validateEnvSpec(&spec); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	d.mu.RLock()
	busy := len(d.sessions) > 0 || len(d.mounting) > 0 || d.pool != nil
	d.mu.RUnlock()
	if busy {
		// The snapshot must hold the environment only, never a tenant's workspace.
		writeErr(w, http.StatusConflict, "container_occupied", "an environment builds in a container that mounted no VM")
		return
	}
	if err := d.env.start(spec); err != nil {
		writeErr(w, http.StatusConflict, "environment_build_started", err.Error())
		return
	}
	writeJSON(w, http.StatusAccepted, d.env.snapshot())
}

func (d *daemonServer) handleEnvStatus(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, d.env.snapshot())
}
