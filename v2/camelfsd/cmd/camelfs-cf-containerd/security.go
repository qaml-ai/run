package main

import (
	"crypto/subtle"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/cfcontainer"
	"golang.org/x/sys/unix"
)

// hardenDaemon runs before the daemon serves requests. The daemon itself keeps its
// privilege state: a nonroot local daemon still needs the setuid fusermount3 helper. Tenant
// commands receive no_new_privs separately, in startTenantCommand.
func hardenDaemon() error {
	// Protect memory, environ and /proc/<pid>/fd even for same-uid local development.
	if err := unix.Prctl(unix.PR_SET_DUMPABLE, 0, 0, 0, 0); err != nil {
		return fmt.Errorf("disable dumps: %w", err)
	}
	return nil
}

// ldPreloadPath makes the dynamic loader inject a library into every dynamically linked
// program, whoever runs it. The daemon is static, but tenants run the image's programs.
const ldPreloadPath = "/etc/ld.so.preload"

// checkImageTrust refuses an image that would inject code into its programs. The image is
// outside the daemon's trust boundary: the daemon never runs an image program as root.
func checkImageTrust(preloadPath string) error {
	if _, err := os.Lstat(preloadPath); err == nil {
		return fmt.Errorf("%s exists: the image injects a library into every program; refusing to start", preloadPath)
	} else if !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("check %s: %w", preloadPath, err)
	}
	return nil
}

func tenantFileOwner() cfcontainer.FileOwner {
	if os.Geteuid() == 0 {
		return cfcontainer.FileOwner{UID: 1000, GID: 1000}
	}
	return cfcontainer.FileOwner{UID: uint32(os.Geteuid()), GID: uint32(os.Getegid())}
}

// configureTenantCommand sets the tenant's credentials and environment on cmd. The tenant
// program is executed directly: no launcher from the image runs before no_new_privs is set.
// Start the command with startTenantCommand.
func configureTenantCommand(cmd *exec.Cmd, home string, initEnv map[string]string) {
	configureTenantCommandWith(cmd, home, currentEnv(), initEnv)
}

// configureTenantCommandWithDefaults is configureTenantCommand with variables under the environment's manifest and
// initEnv (both win over them).
func configureTenantCommandWithDefaults(cmd *exec.Cmd, home string, defaults, initEnv map[string]string) {
	configureTenant(cmd, home, defaults, currentEnv(), initEnv)
}

// configureTenantCommandWith is configureTenantCommand with an explicit environment manifest (nil: none).
func configureTenantCommandWith(cmd *exec.Cmd, home string, env *envManifest, initEnv map[string]string) {
	configureTenant(cmd, home, nil, env, initEnv)
}

func configureTenant(cmd *exec.Cmd, home string, defaults map[string]string, env *envManifest, initEnv map[string]string) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if os.Geteuid() == 0 {
		owner := tenantFileOwner()
		// setuid clears effective/permitted capabilities; no_new_privs (startTenantCommand)
		// prevents the tenant from regaining them with setuid executables or file capabilities.
		cmd.SysProcAttr.Credential = &syscall.Credential{Uid: owner.UID, Gid: owner.GID, Groups: []uint32{}}
	}
	// The daemon's own environment is never inherited. Loader variables such as LD_PRELOAD
	// reach only the tenant program, which already runs with no_new_privs.
	cmd.Env = tenantEnvironmentWithDefaults(home, defaults, env, initEnv)
}

// startTenantCommand starts cmd with no_new_privs set before its first exec, in-process.
//
// no_new_privs is a per-thread flag that a forked child inherits from the forking thread.
// The flag is set on a dedicated OS thread that forks the child and is then discarded:
// the goroutine returns still locked, so the Go runtime ends that thread, and the flag
// never reaches the daemon's other threads or the trusted helpers they start.
func startTenantCommand(cmd *exec.Cmd) error {
	tenantCommandsStarted.Store(true)
	return startNoNewPrivs(cmd)
}

// startNoNewPrivs is startTenantCommand without marking the container as having run tenant code: the system
// packages' apt step (root, no_new_privs) uses it.
func startNoNewPrivs(cmd *exec.Cmd) error {
	errc := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		// Deliberately never unlocked (see above).
		if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil {
			errc <- fmt.Errorf("set no_new_privs for tenant command: %w", err)
			return
		}
		errc <- cmd.Start()
	}()
	return <-errc
}

// daemonProtocol 5: environments (/env/install, /env/status, `envKey` in the mount response).
// daemonProtocol 6: the session directory (`sessionDir` in the mount request and response, /mnt/session).
// daemonProtocol 7: memory store mounts (`memoryDir` in the mount request and response, /mnt/memory).
// daemonProtocol 8: system packages in /env/install (`system`, `stage`, `systemInstalled`; `code` in /env/status).
const daemonProtocol = "8"

func (d *daemonServer) handler(token string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
	mux.HandleFunc("GET /probe", d.handleProbe)
	mux.HandleFunc("POST /mount", d.handleMount)
	mux.HandleFunc("POST /exec", d.handleExec)
	mux.HandleFunc("POST /collect_delta", d.handleCollectDelta)
	mux.HandleFunc("POST /ack_delta", d.handleAckDelta)
	mux.HandleFunc("POST /delta_blob", d.handleDeltaBlob)
	mux.HandleFunc("POST /check_delta", d.handleCheckDelta)
	mux.HandleFunc("POST /apply_ops", d.handleApplyOps)
	mux.HandleFunc("POST /read_file", d.handleReadFile)
	mux.HandleFunc("POST /list_files", d.handleListFiles)
	mux.HandleFunc("POST /grep_files", d.handleGrepFiles)
	mux.HandleFunc("GET /stats", d.handleStats)
	mux.HandleFunc("POST /unmount", d.handleUnmount)
	mux.HandleFunc("POST /pause", d.handlePause)
	mux.HandleFunc("POST /resume", d.handleResume)
	mux.HandleFunc("POST /env/install", d.handleEnvInstall)
	mux.HandleFunc("GET /env/status", d.handleEnvStatus)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if token == "" || subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Camelfs-Daemon-Token")), []byte(token)) != 1 {
			writeErr(w, http.StatusUnauthorized, "unauthorized", "daemon authentication required")
			return
		}
		w.Header().Set("X-Camelfs-Daemon-Protocol", daemonProtocol)
		mux.ServeHTTP(&countingResponseWriter{ResponseWriter: w, count: &d.controlResponseBytes}, r)
	})
}

// The workspace is tenant-owned. Its parent is searchable, while FUSE state stays private.
func prepareSessionDirs(baseDir string) (stateDir, mountDir string, err error) {
	if err = os.MkdirAll(baseDir, 0o711); err != nil {
		return "", "", err
	}
	if err = os.Chmod(baseDir, 0o711); err != nil {
		return "", "", err
	}
	stateDir, mountDir = filepath.Join(baseDir, "state"), filepath.Join(baseDir, "workspace")
	if err = os.MkdirAll(stateDir, 0o700); err != nil {
		return "", "", err
	}
	if err = os.Chmod(stateDir, 0o700); err != nil {
		return "", "", err
	}
	if err = os.MkdirAll(mountDir, 0o755); err != nil {
		return "", "", err
	}
	owner := tenantFileOwner()
	if err = os.Chown(mountDir, int(owner.UID), int(owner.GID)); err != nil {
		return "", "", err
	}
	return stateDir, mountDir, nil
}

// prepareScratchCache makes the tenant-owned directory for package managers' caches next to the workspace: on the
// container's disk, removed with the session, never checkpointed.
func prepareScratchCache(baseDir string) (string, error) {
	dir := filepath.Join(baseDir, "cache")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	owner := tenantFileOwner()
	if err := os.Chown(dir, int(owner.UID), int(owner.GID)); err != nil {
		return "", err
	}
	return dir, nil
}

// packageManagerEnv points package managers' download caches at dir, and sets their defaults (below). With HOME at
// the workspace the caches were written into it (pip's ~/.cache/pip, npm's ~/.npm) and every command that touched
// them committed them: on production 2026-12-04 `npm install express lodash typescript` ran 20.2 s and its exec
// 28.3 s, the 8 s between them committing a 35 MB ~/.npm (pip's 29 MB ~/.cache/pip likewise), counted against the
// workspace's 512 MB upper layer and its storage. XDG_CACHE_HOME covers pip, uv, Go's build cache and most other
// tools; npm reads only its own setting.
//
// The rest are package managers' defaults that cost time and tell an agent nothing:
//   - PIP_COMPILE=false (--no-compile; pip reads PIP_NO_COMPILE=1 as the opposite): pip byte-compiles every module it
//     installs. On a production VM (standard-2, one vCPU) `pip install requests numpy pandas` from local wheels took
//     15.0 s with it and 3.0 s without, and the first `import requests, numpy, pandas` 0.75 s with and 2.5 s without
//     (Python compiles what it imports, once): 15.7 s against 5.5 s. uv does not compile by default either.
//     `pip install --compile` still does.
//   - PIP_DISABLE_PIP_VERSION_CHECK, npm_config_update_notifier: a request to PyPI or the npm registry after a
//     command, to say a newer pip or npm exists.
//   - npm_config_fund: a "packages are looking for funding" message after every install.
func packageManagerEnv(dir string) map[string]string {
	return map[string]string{
		"XDG_CACHE_HOME":   dir,
		"npm_config_cache": filepath.Join(dir, "npm"),

		"PIP_COMPILE":                   "false",
		"PIP_DISABLE_PIP_VERSION_CHECK": "1",
		"npm_config_update_notifier":    "false",
		"npm_config_fund":               "false",
	}
}

// prepareScratchHome makes a tenant-owned HOME next to a read-only workspace.
func prepareScratchHome(baseDir string) (string, error) {
	home := filepath.Join(baseDir, "home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		return "", err
	}
	owner := tenantFileOwner()
	if err := os.Chown(home, int(owner.UID), int(owner.GID)); err != nil {
		return "", err
	}
	return home, nil
}
