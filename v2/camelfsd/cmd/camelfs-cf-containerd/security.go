package main

import (
	"crypto/subtle"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/cfcontainer"
	"golang.org/x/sys/unix"
)

// The mount daemon must retain the ability to invoke the privileged fusermount helper.
// Tenant commands receive no_new_privs separately, before any tenant environment is applied.
func hardenDaemon() error {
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
		// setuid clears effective/permitted capabilities; setpriv below prevents the
		// tenant from regaining them with setuid executables or file capabilities.
		cmd.SysProcAttr.Credential = &syscall.Credential{Uid: owner.UID, Gid: owner.GID, Groups: []uint32{}}
	}
	tenantEnv := []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + home, "USER=node", "LOGNAME=node", "LANG=C.UTF-8"}
	for k, v := range initEnv {
		if k != "CAMELFS_DAEMON_TOKEN" {
			tenantEnv = append(tenantEnv, k+"="+v)
		}
	}
	argv := append([]string{cmd.Path}, cmd.Args[1:]...)
	cmd.Path = "/usr/bin/setpriv"
	cmd.Args = append([]string{cmd.Path, "--no-new-privs", "--", "/usr/bin/env", "-i", "--"}, tenantEnv...)
	cmd.Args = append(cmd.Args, argv...)
	// Loader variables such as LD_PRELOAD must reach only the shell after no_new_privs.
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=C.UTF-8"}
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
	mux.HandleFunc("POST /pause", d.handlePause)
	mux.HandleFunc("POST /resume", d.handleResume)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if token == "" || subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Camelfs-Daemon-Token")), []byte(token)) != 1 {
			writeErr(w, http.StatusUnauthorized, "unauthorized", "daemon authentication required")
			return
		}
		w.Header().Set("X-Camelfs-Daemon-Protocol", "4")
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
