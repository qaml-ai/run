package main

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync/atomic"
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
// daemonProtocol 9: the environment's path layout (`layout` in /env/install; applied by every mount, layout.go).
const daemonProtocol = "9"

// minControlTokenBytes is the shortest control token the daemon accepts, at start and on rotation.
const minControlTokenBytes = 32

func (d *daemonServer) handler(token string) http.Handler {
	// The start token reaches the daemon through the container's start environment, which stays readable where the
	// platform keeps it (the runtime's OCI config under /run, the daemon's /proc/<pid>/environ). The Worker replaces it
	// right after the first authenticated health check (POST /rotate_token), so those copies are useless from then on.
	var current atomic.Pointer[string]
	current.Store(&token)
	mux := http.NewServeMux()
	mux.HandleFunc("POST /rotate_token", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Token string `json:"token"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil || len(req.Token) < minControlTokenBytes {
			writeErr(w, http.StatusBadRequest, "invalid_request", fmt.Sprintf("token must contain at least %d bytes", minControlTokenBytes))
			return
		}
		next := req.Token
		current.Store(&next)
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
	mux.HandleFunc("GET /probe", d.handleProbe)
	mux.HandleFunc("POST /mount", d.handleMount)
	mux.HandleFunc("POST /exec", d.handleExec)
	mux.HandleFunc("POST /collect_delta", d.handleCollectDelta)
	mux.HandleFunc("POST /ack_delta", d.handleAckDelta)
	mux.HandleFunc("POST /delta_blob", d.handleDeltaBlob)
	mux.HandleFunc("POST /delta_blob_upload", d.handleDeltaBlobUpload)
	mux.HandleFunc("POST /check_delta", d.handleCheckDelta)
	mux.HandleFunc("POST /tmp_read", d.handleTmpRead)
	mux.HandleFunc("POST /tmp_list", d.handleTmpList)
	mux.HandleFunc("POST /tmp_write", d.handleTmpWrite)
	mux.HandleFunc("POST /apply_ops", d.handleApplyOps)
	mux.HandleFunc("POST /apply_blob_ops", d.handleApplyBlobOps)
	mux.HandleFunc("POST /read_file", d.handleReadFile)
	mux.HandleFunc("POST /list_files", d.handleListFiles)
	mux.HandleFunc("POST /grep_files", d.handleGrepFiles)
	mux.HandleFunc("GET /stats", d.handleStats)
	mux.HandleFunc("POST /unmount", d.handleUnmount)
	mux.HandleFunc("POST /pause", d.handlePause)
	mux.HandleFunc("POST /resume", d.handleResume)
	mux.HandleFunc("POST /env/install", d.handleEnvInstall)
	mux.HandleFunc("GET /env/status", d.handleEnvStatus)
	mux.HandleFunc("POST /services", d.handleServices)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token := *current.Load()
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

// packageCacheEnv points package managers' download caches at dir. With HOME at the workspace they were written
// into it (pip's ~/.cache/pip, npm's ~/.npm) and every command that touched them committed them: on production
// 2026-12-04 `npm install express lodash typescript` ran 20.2 s and its exec 28.3 s, the 8 s between them committing
// a 35 MB ~/.npm (pip's 29 MB ~/.cache/pip likewise), counted against the workspace's 512 MB upper layer and its
// storage. XDG_CACHE_HOME covers pip, uv, Go's build cache and most other tools; npm reads only its own setting.
//
// PYTHONPYCACHEPREFIX moves Python's bytecode there too. A venv's .pyc files were 39% of its files and 34% of its
// bytes, and committing them cost 9 s of a 26 s pip commit (docs/perf/sandbox-profile-2026-12-05.md, fix 1c). They
// are rebuilt on import when missing, so a new VM recompiles only the modules it imports. Python reads and writes
// bytecode only under the prefix once it is set, so the image's standard library is precompiled into
// imagePycacheMirror and linked into the prefix (seedPycache); without that every VM recompiled it on first use.
func packageCacheEnv(dir string) map[string]string {
	return map[string]string{
		"XDG_CACHE_HOME":      dir,
		"npm_config_cache":    filepath.Join(dir, "npm"),
		"PYTHONPYCACHEPREFIX": pycachePrefix(dir),
	}
}

func pycachePrefix(cacheDir string) string { return filepath.Join(cacheDir, "pycache") }

// imagePycacheMirror is the image's Python standard library compiled in PYTHONPYCACHEPREFIX layout
// (Dockerfile.cf-container). Root-owned and read-only.
var imagePycacheMirror = "/opt/camelrun/pycache"

// seedPycache hard-links the image's precompiled bytecode into the session's prefix, in directories the tenant owns:
// Python can then replace a stale file (it writes a new one and renames it over the link) and add new ones, and the
// image's files stay untouched. It runs before any tenant process of the session exists. Linking about 1,500 files
// is a few milliseconds; a failure leaves the prefix partly seeded, which only means Python compiles those modules
// on first import, so it is logged and the mount goes on.
func seedPycache(mirror, prefix string, owner cfcontainer.FileOwner) (linked int, err error) {
	if _, err := os.Lstat(mirror); errors.Is(err, os.ErrNotExist) {
		return 0, nil // an image without the mirror (local development)
	}
	err = filepath.WalkDir(mirror, func(src string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(mirror, src)
		if err != nil {
			return err
		}
		dst := filepath.Join(prefix, rel)
		switch {
		case d.IsDir():
			if err := os.Mkdir(dst, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
				return err
			}
			return os.Lchown(dst, int(owner.UID), int(owner.GID))
		case d.Type().IsRegular():
			if err := os.Link(src, dst); err != nil {
				return err
			}
			linked++
			return nil
		default:
			return nil
		}
	})
	return linked, err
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
