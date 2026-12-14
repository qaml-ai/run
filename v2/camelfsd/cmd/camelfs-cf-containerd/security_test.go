package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func TestEveryDaemonEndpointRequiresAuthentication(t *testing.T) {
	d := newDaemonServer(t.TempDir())
	const token = "test-daemon-control-secret-at-least-32-bytes"
	h := d.handler(token)
	for _, endpoint := range []string{
		"GET /healthz", "GET /probe", "POST /mount", "POST /exec",
		"POST /collect_delta", "POST /ack_delta", "POST /apply_ops",
		"POST /tmp_read", "POST /tmp_write", "POST /tmp_list",
		"POST /read_file", "POST /list_files", "POST /grep_files",
		"GET /stats", "POST /unmount", "POST /pause", "POST /resume", "POST /env/install", "GET /env/status", "GET /unknown",
		"POST /rotate_token",
	} {
		method, path, _ := strings.Cut(endpoint, " ")
		for _, presented := range []string{"", "wrong-control-secret", token[:len(token)-1] + "x"} {
			r := httptest.NewRequest(method, path, strings.NewReader("{}"))
			r.Header.Set("X-Camelfs-Daemon-Token", presented)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != http.StatusUnauthorized {
				t.Fatalf("%s returned %d without valid authentication", endpoint, w.Code)
			}
		}
	}
	r := httptest.NewRequest("GET", "/healthz", nil)
	r.Header.Set("X-Camelfs-Daemon-Token", token)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("authenticated health returned %d", w.Code)
	}
	w = httptest.NewRecorder()
	d.handler("").ServeHTTP(w, r)
	if w.Code != http.StatusUnauthorized {
		t.Fatal("empty server credential must fail closed")
	}
}

// The start token is replaced on the first rotation: the copies the platform keeps (OCI config, /proc/<pid>/environ)
// are useless afterwards. Only the current token may rotate it.
func TestControlTokenRotation(t *testing.T) {
	d := newDaemonServer(t.TempDir())
	start := strings.Repeat("s", 64)
	next := strings.Repeat("n", 64)
	h := d.handler(start)
	call := func(method, path, token, body string) int {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("X-Camelfs-Daemon-Token", token)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	if c := call("POST", "/rotate_token", "wrong", `{"token":"`+next+`"}`); c != http.StatusUnauthorized {
		t.Fatalf("rotation without the token: %d", c)
	}
	if c := call("POST", "/rotate_token", start, `{"token":"short"}`); c != http.StatusBadRequest {
		t.Fatalf("short token: %d", c)
	}
	if c := call("POST", "/rotate_token", start, `{"token":"`+next+`"}`); c != http.StatusOK {
		t.Fatalf("rotation: %d", c)
	}
	if c := call("GET", "/healthz", start, ""); c != http.StatusUnauthorized {
		t.Fatalf("start token still accepted after rotation: %d", c)
	}
	if c := call("POST", "/rotate_token", start, `{"token":"`+start+`"}`); c != http.StatusUnauthorized {
		t.Fatalf("stale token rotated back: %d", c)
	}
	if c := call("GET", "/healthz", next, ""); c != http.StatusOK {
		t.Fatalf("rotated token refused: %d", c)
	}
}

func TestTenantEnvironmentDoesNotInheritDaemonSecrets(t *testing.T) {
	t.Setenv("CAMELFS_DAEMON_TOKEN", "must-never-be-inherited")
	t.Setenv("OTHER_DAEMON_SECRET", "also-must-not-be-inherited")
	cmd := exec.Command("bash")
	configureTenantCommand(cmd, "/workspace", map[string]string{
		"CUSTOM": "visible", "CAMELFS_DAEMON_TOKEN": "blocked",
		"LD_PRELOAD": "/tenant/evil-preload.so", "LD_AUDIT": "/tenant/evil-audit.so", "BASH_ENV": "/tenant/startup.sh",
	})
	// No launcher from the image runs before no_new_privs: the tenant program is executed
	// directly, so loader variables reach only it (startTenantCommand sets no_new_privs).
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not installed")
	}
	if cmd.Path != bash || len(cmd.Args) != 1 || cmd.Args[0] != "bash" {
		t.Fatalf("tenant command is not executed directly: %s %q", cmd.Path, cmd.Args)
	}
	joined := strings.Join(cmd.Env, "\n")
	if strings.Contains(joined, "DAEMON") || !strings.Contains(joined, "CUSTOM=visible") || !strings.Contains(joined, "LD_PRELOAD=/tenant/evil-preload.so") {
		t.Fatal("tenant environment did not isolate daemon variables")
	}
	if os.Geteuid() == 0 && (cmd.SysProcAttr.Credential == nil || cmd.SysProcAttr.Credential.Uid == 0 || len(cmd.SysProcAttr.Credential.Groups) != 0) {
		t.Fatal("root daemon did not drop tenant credentials and supplementary groups")
	}
}

func TestImageWithLoaderPreloadIsRefused(t *testing.T) {
	dir := t.TempDir()
	preload := filepath.Join(dir, "ld.so.preload")
	if err := checkImageTrust(preload); err != nil {
		t.Fatalf("an image without %s was refused: %v", preload, err)
	}
	for _, create := range []func() error{
		func() error { return os.WriteFile(preload, []byte("/lib/evil.so\n"), 0o644) },
		func() error { return os.WriteFile(preload, nil, 0o644) },
		func() error { return os.Symlink("/nonexistent", preload) },
	} {
		_ = os.Remove(preload)
		if err := create(); err != nil {
			t.Fatal(err)
		}
		if err := checkImageTrust(preload); err == nil || !strings.Contains(err.Error(), "refusing to start") {
			t.Fatalf("an image with %s was accepted: %v", preload, err)
		}
	}
}

func TestTenantCommandFailsWithoutLauncher(t *testing.T) {
	// A missing program is reported by the start itself, as before, with no launcher in between.
	cmd := exec.Command("/nonexistent/tenant-program")
	configureTenantCommand(cmd, t.TempDir(), nil)
	if err := startTenantCommand(cmd); err == nil {
		_ = cmd.Wait()
		t.Fatal("a missing tenant program started")
	}
}

func TestTenantCannotReadDaemonProcess(t *testing.T) {
	if os.Getenv("CAMELFS_ISOLATION_TEST_CHILD") == "1" {
		if err := hardenDaemon(); err != nil {
			t.Fatal(err)
		}
		// The daemon still needs privileged mount helpers. Its hardening must not
		// change the privilege state inherited by trusted subprocesses.
		expectedNNP := os.Getenv("CAMELFS_TEST_TRUSTED_NNP")
		if expectedNNP != "0" && expectedNNP != "1" {
			t.Fatal("missing parent no_new_privs snapshot")
		}
		assertTrustedHelperPrivileges := func() {
			t.Helper()
			dumpable, err := unix.PrctlRetInt(unix.PR_GET_DUMPABLE, 0, 0, 0, 0)
			if err != nil || dumpable != 0 {
				t.Fatalf("daemon is dumpable: %d, %v", dumpable, err)
			}
			helper := exec.Command("bash", "--noprofile", "--norc", "-c", `awk '/^NoNewPrivs:/ { print $2 }' /proc/self/status`)
			out, err := helper.CombinedOutput()
			if err != nil || strings.TrimSpace(string(out)) != expectedNNP {
				t.Fatalf("trusted helper inherited no_new_privs=%q, want %s: %v", strings.TrimSpace(string(out)), expectedNNP, err)
			}
		}
		assertTrustedHelperPrivileges()
		// Always test the hardened daemon. A root daemon also protects PID 1 in
		// production's dedicated namespace. A nonroot local host can have an
		// unrelated, same-UID init process that this daemon does not harden.
		protectedPIDs := strconv.Itoa(os.Getpid())
		if os.Geteuid() == 0 {
			protectedPIDs += " 1"
		}
		// Opening mem must fail; merely reading offset zero is insufficient
		// because it returns EIO even to root.
		probe := fmt.Sprintf(`
set -eu
test "$(id -u)" != 0 || { echo "tenant is root" >&2; exit 30; }
for p in %s; do
  if (exec 3< /proc/$p/environ) 2>/dev/null; then echo "process $p environ is readable" >&2; exit 31; fi
  if (exec 3< /proc/$p/mem) 2>/dev/null; then echo "process $p memory is readable" >&2; exit 32; fi
done
awk '/^CapEff:/ { if ($2 != "0000000000000000") { print "tenant retains effective capabilities"; exit 33 } } /^NoNewPrivs:/ { seen=1; if ($2 != "1") { print "no_new_privs is unset"; exit 34 } } END { if (!seen) { print "no_new_privs status is missing"; exit 35 } }' /proc/self/status
`, protectedPIDs)
		root, err := os.MkdirTemp("", "camelfs-shell-isolation-")
		if err != nil {
			t.Fatal(err)
		}
		defer os.RemoveAll(root)
		if err := os.Chmod(root, 0o711); err != nil {
			t.Fatal(err)
		}
		baseDir := filepath.Join(root, "session")
		stateDir, mountDir, err := prepareSessionDirs(baseDir)
		if err != nil {
			t.Fatal(err)
		}
		for dir, mode := range map[string]os.FileMode{baseDir: 0o711, stateDir: 0o700} {
			info, err := os.Stat(dir)
			if err != nil || info.Mode().Perm() != mode {
				t.Fatalf("wrong session directory permissions: %s", dir)
			}
		}
		probe += `
test -z "${CAMELFS_DAEMON_TOKEN:-}" || { echo "daemon token was inherited" >&2; exit 37; }
test -z "${OTHER_DAEMON_SECRET:-}" || { echo "daemon environment was inherited" >&2; exit 38; }
touch shell-wrote-here || { echo "workspace is not writable" >&2; exit 39; }
`
		if os.Geteuid() == 0 {
			probe += fmt.Sprintf("if (cd %q) 2>/dev/null; then exit 36; fi\n", stateDir)
		}
		startup := filepath.Join(mountDir, "tenant-startup.sh")
		if err := os.WriteFile(startup, []byte(`test "$(awk '/^NoNewPrivs:/ { print $2 }' /proc/self/status)" = 1 || exit 40
printf 'protected\n' > "$HOME/startup-nnp"
`), 0o644); err != nil {
			t.Fatal(err)
		}
		shell := newPersistentShell(mountDir, map[string]string{"BASH_ENV": startup})
		defer shell.Close()
		res, err := shell.Exec(context.Background(), "(\n"+probe+"\n)\n", "", nil, 5)
		if err != nil || res.ExitCode != 0 {
			t.Fatalf("real persistent shell isolation probe failed: %v (%+v)", err, res)
		}
		if _, err := os.Stat(filepath.Join(mountDir, "shell-wrote-here")); err != nil {
			t.Fatal(err)
		}
		if marker, err := os.ReadFile(filepath.Join(mountDir, "startup-nnp")); err != nil || string(marker) != "protected\n" {
			t.Fatalf("tenant startup code ran without no_new_privs: %q, %v", marker, err)
		}
		// Launching a tenant must not contaminate the parent thread or later
		// trusted helpers with the tenant's irreversible no_new_privs setting.
		assertTrustedHelperPrivileges()
		return
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	nnp, err := unix.PrctlRetInt(unix.PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(self, "-test.run=^TestTenantCannotReadDaemonProcess$")
	cmd.Env = append(os.Environ(), "CAMELFS_TEST_TRUSTED_NNP="+strconv.Itoa(nnp), "CAMELFS_ISOLATION_TEST_CHILD=1", "CAMELFS_DAEMON_TOKEN=must-not-reach-tenant-shell", "OTHER_DAEMON_SECRET=must-not-reach-tenant-shell")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("isolated daemon process test failed: %v (%s)", err, out)
	}
}
