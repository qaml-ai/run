package main

import (
	"crypto/subtle"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/cfcontainer"
	"golang.org/x/sys/unix"
)

// Set no_new_privs before exec, so every thread of the restarted Go runtime inherits it.
// A prctl on an arbitrary Go thread alone would leave other threads able to start privileged children.
func hardenDaemon() error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	nnp, err := unix.PrctlRetInt(unix.PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0)
	if err != nil {
		return fmt.Errorf("get no_new_privs: %w", err)
	}
	if nnp == 0 {
		if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil {
			return fmt.Errorf("set no_new_privs: %w", err)
		}
		self, err := os.Executable()
		if err != nil {
			return err
		}
		return syscall.Exec(self, os.Args, os.Environ())
	}
	// Protect memory, environ and /proc/<pid>/fd even for same-uid local development.
	if err := unix.Prctl(unix.PR_SET_DUMPABLE, 0, 0, 0, 0); err != nil {
		return fmt.Errorf("disable dumps: %w", err)
	}
	return nil
}

func tenantFileOwner() cfcontainer.FileOwner {
	if os.Geteuid() == 0 {
		return cfcontainer.FileOwner{UID: 1000, GID: 1000}
	}
	return cfcontainer.FileOwner{UID: uint32(os.Geteuid()), GID: uint32(os.Getegid())}
}

func configureTenantCommand(cmd *exec.Cmd, home string, initEnv map[string]string) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if os.Geteuid() == 0 {
		owner := tenantFileOwner()
		// setuid clears effective/permitted capabilities; no_new_privs (inherited from
		// the daemon) prevents regaining them with setuid executables or file capabilities.
		cmd.SysProcAttr.Credential = &syscall.Credential{Uid: owner.UID, Gid: owner.GID, Groups: []uint32{}}
	}
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + home, "USER=node", "LOGNAME=node", "LANG=C.UTF-8"}
	for k, v := range initEnv {
		if k != "CAMELFS_DAEMON_TOKEN" {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
	}
}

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
	mux.HandleFunc("POST /apply_ops", d.handleApplyOps)
	mux.HandleFunc("POST /read_file", d.handleReadFile)
	mux.HandleFunc("POST /list_files", d.handleListFiles)
	mux.HandleFunc("POST /grep_files", d.handleGrepFiles)
	mux.HandleFunc("GET /stats", d.handleStats)
	mux.HandleFunc("POST /unmount", d.handleUnmount)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if token == "" || subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Camelfs-Daemon-Token")), []byte(token)) != 1 {
			writeErr(w, http.StatusUnauthorized, "unauthorized", "daemon authentication required")
			return
		}
		w.Header().Set("X-Camelfs-Daemon-Protocol", "2")
		mux.ServeHTTP(w, r)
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
