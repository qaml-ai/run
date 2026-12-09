package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// The system step as root, against a fake apt-get (the real one runs in scripts/env-system-e2e.sh, in the image).

func TestDebianPackageNames(t *testing.T) {
	for _, ok := range []string{"units", "libc6", "g++", "python3.13", "lib32z1-dev", "units=2.24-1", "units=1:2.24-1+b1", "x11-apps=7.7~1"} {
		if !validDebianPackage(ok) {
			t.Errorf("%q refused", ok)
		}
	}
	for _, bad := range []string{"", "a", "Units", "-units", "units:amd64", "units/trixie", "units*", "units=", "units=abc",
		"units=1:", "units=2.24 1", "../etc", "units;rm", "units=$(id)", "units\n", "pkg=1:2:3", strings.Repeat("a", 300)} {
		if validDebianPackage(bad) {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestSystemSpecValidation(t *testing.T) {
	good := func() envSpec {
		return envSpec{EnvKey: "env:test-system", System: &envSystemSpec{Packages: []string{"units"}}}
	}
	s := good()
	if err := validateEnvSpec(&s); err != nil {
		t.Fatal(err)
	}
	cases := map[string]func(*envSpec){
		"bad name":                 func(s *envSpec) { s.System.Packages = []string{"units:i386"} },
		"no packages":              func(s *envSpec) { s.System.Packages = nil },
		"pin without version":      func(s *envSpec) { s.System.Pins = []string{"units"}; s.System.PinnedAt = "20261201T000000Z" },
		"pins without pinnedAt":    func(s *envSpec) { s.System.Pins = []string{"units=2.24-1"} },
		"bad pinnedAt":             func(s *envSpec) { s.System.Pins = []string{"units=2.24-1"}; s.System.PinnedAt = "latest" },
		"stage with tenant steps":  func(s *envSpec) { s.Stage = "system"; s.Setup = []envSetupCommand{{Command: "true"}} },
		"stage with installed":     func(s *envSpec) { s.Stage = "system"; s.SystemInstalled = true },
		"unknown stage":            func(s *envSpec) { s.Stage = "tenant" },
		"stage without system":     func(s *envSpec) { s.System = nil; s.Stage = "system" },
		"installed without system": func(s *envSpec) { s.System = nil; s.SystemInstalled = true },
	}
	for name, mutate := range cases {
		s := good()
		mutate(&s)
		if err := validateEnvSpec(&s); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// fakeApt records each call (argv, uid, no_new_privs, environment) and, on install, does what the test's
// FAKE_APT_INSTALL script says (as root, like a maintainer script).
const fakeApt = `#!/bin/sh
log=__LOG__
{ echo "ARGV $*"; echo "UID $(id -u)"; grep NoNewPrivs /proc/self/status; env | sort | sed 's/^/ENV /'; } >> "$log"
for a in "$@"; do
  case "$a" in
    update) [ -f __DIR__/update-fails ] && { echo "E: Failed to fetch https://deb.debian.org/debian/dists/trixie/InRelease  Could not resolve host"; exit 100; }
      [ -f __DIR__/update-mismatch-once ] && { rm __DIR__/update-mismatch-once; echo "E: Failed to fetch https://deb.debian.org/debian/dists/trixie/main/binary-amd64/by-hash/SHA256/0f  Hash Sum mismatch"; echo "E: Some index files failed to download. They have been ignored, or old ones used instead."; exit 100; }
      [ -f __DIR__/update.sh ] && { sh __DIR__/update.sh; exit $?; }
      exit 0 ;;
    install) sh __DIR__/install.sh; exit $? ;;
  esac
done
exit 0
`

type systemFixture struct {
	dir  string
	b    *envBuilder
	log  string
	scan string
}

func requireRoot(t *testing.T) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("the system step runs as root (scripts/sprite-test --root)")
	}
}

func newSystemFixture(t *testing.T, install string) *systemFixture {
	t.Helper()
	requireRoot(t)
	tenantCommandsStarted.Store(false)
	t.Cleanup(func() { setActiveEnv(nil) })
	b := testEnvBuilder(t)
	dir := filepath.Dir(b.paths.Root)
	f := &systemFixture{dir: dir, b: b, log: filepath.Join(dir, "apt.log"), scan: filepath.Join(dir, "rootfs")}
	for _, d := range []string{"rootfs/usr/bin", "rootfs/etc", "dpkg/info", "lists", "cache", "keyrings"} {
		if err := os.MkdirAll(filepath.Join(dir, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write := func(p, body string, mode uint32) {
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := unix.Chmod(p, uint32(mode)); err != nil { // numeric: 0o4755 is setuid
			t.Fatal(err)
		}
	}
	// The image's own setuid program, kept as it is.
	write(filepath.Join(f.scan, "usr/bin/su"), "su", 0o4755)
	write(filepath.Join(dir, "dpkg/status"), "Package: coreutils\nStatus: install ok installed\nVersion: 9.7-3\n\n", 0o644)
	write(filepath.Join(dir, "daemon"), "daemon-binary", 0o755)
	write(filepath.Join(dir, "lists/snapshot_dists_trixie_InRelease"), "x", 0o644)
	write(filepath.Join(dir, "cache/units.deb"), "x", 0o644)
	write(filepath.Join(dir, "keyrings/debian-archive-keyring.pgp"), "keyring", 0o644)
	write(filepath.Join(dir, "install.sh"), install, 0o755)
	apt := filepath.Join(dir, "apt-get")
	write(apt, strings.NewReplacer("__LOG__", f.log, "__DIR__", dir).Replace(fakeApt), 0o755)
	b.sys = systemPaths{
		Marker: filepath.Join(dir, "etc/camelrun/env-system.json"), AptDir: filepath.Join(dir, "etc/camelrun/apt"),
		DpkgStatus: filepath.Join(dir, "dpkg/status"), DpkgInfo: filepath.Join(dir, "dpkg/info"), Preload: filepath.Join(f.scan, "etc/ld.so.preload"),
		Daemon: filepath.Join(dir, "daemon"), ScanRoot: f.scan, AptLists: filepath.Join(dir, "lists"), AptCache: filepath.Join(dir, "cache"),
	}
	oldApt, oldKeys, oldDelay, oldMayKill := aptGetPath, debianKeyrings, aptFetchRetryDelay, mayKillStray
	aptGetPath, debianKeyrings, aptFetchRetryDelay = apt, []string{filepath.Join(dir, "keyrings/debian-archive-keyring.pgp")}, 0
	// As root on a shared machine, the build's sweep of new processes would kill whatever else started meanwhile (on
	// the pool sprites, sprite-test's poll, so the run "vanished" without an exit code): only this test's own.
	mayKillStray = descendsFromTest
	t.Cleanup(func() {
		aptGetPath, debianKeyrings, aptFetchRetryDelay, mayKillStray = oldApt, oldKeys, oldDelay, oldMayKill
	})
	return f
}

// descendsFromTest: pid is a descendant of this test process.
func descendsFromTest(pid int) bool {
	self := os.Getpid()
	for i := 0; i < 64 && pid > 1; i++ {
		raw, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
		if err != nil {
			return false
		}
		// The ppid is the second field after the parenthesized command name.
		f := strings.Fields(string(raw[strings.LastIndexByte(string(raw), ')')+1:]))
		if len(f) < 2 {
			return false
		}
		if pid, err = strconv.Atoi(f[1]); err != nil {
			return false
		}
		if pid == self {
			return true
		}
	}
	return false
}

// installUnits is a successful install: dpkg's status gains units, and its files include a setuid and a setgid
// program and a capability (what a maintainer script's chmod or setcap would leave).
const installUnits = `set -e
d=$(dirname "$0")
printf 'Package: units\nStatus: install ok installed\nVersion: 2.24-1\n\n' >> "$d/dpkg/status"
printf "$d/rootfs/usr/bin/units\n$d/rootfs/usr/bin/newsuid\n" > "$d/dpkg/info/units.list"
printf 'units' > "$d/rootfs/usr/bin/units"; chmod 0755 "$d/rootfs/usr/bin/units"
printf 'x' > "$d/rootfs/usr/bin/newsuid"; chmod 4755 "$d/rootfs/usr/bin/newsuid"
printf 'x' > "$d/rootfs/usr/bin/newsgid"; chmod 2755 "$d/rootfs/usr/bin/newsgid"
echo "Setting up units (2.24-1) ..."
`

func systemSpec(pkgs ...string) envSpec {
	return envSpec{EnvKey: "env:test-system-1", System: &envSystemSpec{Packages: pkgs}}
}

func TestSystemInstallRunsAptAsRootWithSignatureChecks(t *testing.T) {
	f := newSystemFixture(t, installUnits)
	if err := f.b.start(systemSpec("units", "coreutils")); err != nil {
		t.Fatal(err)
	}
	s := waitEnv(t, f.b)
	if s.State != "ready" || strings.Join(s.SystemInstalled, ",") != "units=2.24-1" {
		t.Fatalf("build: %+v", s)
	}
	log, _ := os.ReadFile(f.log)
	calls := strings.Split(string(log), "ARGV ")[1:]
	if len(calls) != 2 || !strings.Contains(calls[0], " update ") || !strings.Contains(calls[1], " install ") {
		t.Fatalf("apt calls: %s", log)
	}
	for _, want := range []string{"Acquire::AllowInsecureRepositories=false", "Acquire::AllowDowngradeToInsecureRepositories=false",
		"APT::Get::AllowUnauthenticated=false", "Acquire::AllowWeakRepositories=false", "Dir::Etc::SourceParts=" + f.b.sys.AptDir + "/sources.list.d",
		"Acquire::Retries=3", "Acquire::http::Timeout=30", "Acquire::https::Timeout=30",
		"Acquire::EnableSrvRecords=false"} {
		for _, c := range calls {
			if !strings.Contains(c, want) {
				t.Errorf("apt call lacks %s: %s", want, strings.SplitN(c, "\n", 2)[0])
			}
		}
	}
	if !strings.Contains(calls[0], "--error-on=any") {
		t.Error("apt-get update must fail on any source error")
	}
	install := strings.SplitN(calls[1], "\n", 2)[0]
	if !strings.Contains(install, "--no-install-recommends") || !strings.Contains(install, "--no-remove") || !strings.HasSuffix(install, " units") {
		t.Errorf("install argv (coreutils is in the image and is not reinstalled): %s", install)
	}
	if strings.Contains(string(log), "allow-unauthenticated") || strings.Contains(string(log), "AllowInsecureRepositories=true") {
		t.Error("signature checks turned off")
	}
	if !strings.Contains(calls[1], "UID 0") || !strings.Contains(calls[1], "NoNewPrivs:\t1") {
		t.Errorf("apt runs as root with no_new_privs: %s", calls[1])
	}
	if strings.Contains(string(log), "CAMELFS_DAEMON_TOKEN") || !strings.Contains(string(log), "ENV DEBIAN_FRONTEND=noninteractive") {
		t.Error("apt's environment")
	}
	src, err := os.ReadFile(filepath.Join(f.b.sys.AptDir, "sources.list"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"deb [signed-by=" + debianKeyrings[0] + "] https://deb.debian.org/debian trixie main\n",
		"deb [signed-by=" + debianKeyrings[0] + "] https://deb.debian.org/debian trixie-updates main\n",
		"deb [signed-by=" + debianKeyrings[0] + "] https://deb.debian.org/debian-security trixie-security main\n",
	} {
		if !strings.Contains(string(src), want) {
			t.Errorf("sources.list lacks %q:\n%s", want, src)
		}
	}
	if strings.Count(string(src), "deb ") != 3 || strings.Count(string(src), "signed-by=") != 3 || strings.Contains(string(src), "snapshot") ||
		strings.Contains(string(log), "Check-Valid-Until") {
		t.Errorf("only the CDN's archive, every line signed-by, no expiry override:\n%s", src)
	}
	// Setuid handling: what the install added is stripped, the image's own is kept.
	for p, want := range map[string]os.FileMode{"usr/bin/newsuid": 0o755, "usr/bin/newsgid": 0o755, "usr/bin/su": 0o755 | os.ModeSetuid} {
		st, err := os.Stat(filepath.Join(f.scan, p))
		if err != nil || st.Mode()&(os.ModePerm|os.ModeSetuid|os.ModeSetgid) != want {
			t.Errorf("%s: mode %v, want %v", p, st.Mode(), want)
		}
	}
	if !strings.Contains(s.LogTail, "stripped setuid/setgid/capability bits: "+filepath.Join(f.scan, "usr/bin/newsuid")+" (units)") {
		t.Errorf("the log names what was stripped: %s", s.LogTail)
	}
	if _, err := os.Stat(filepath.Join(f.dir, "lists/snapshot_dists_trixie_InRelease")); !os.IsNotExist(err) {
		t.Error("apt lists are cleaned")
	}
	if _, err := os.Stat(filepath.Join(f.dir, "cache/units.deb")); !os.IsNotExist(err) {
		t.Error("downloads are cleaned")
	}
	var m systemMarker
	raw, err := os.ReadFile(f.b.sys.Marker)
	if err != nil || json.Unmarshal(raw, &m) != nil || m.EnvKey != "env:test-system-1" || len(m.Stripped) != 2 {
		t.Fatalf("marker: %s %v", raw, err)
	}
	st, _ := os.Stat(f.b.sys.Marker)
	if st.Sys().(*syscall.Stat_t).Uid != 0 || st.Mode().Perm() != 0o644 {
		t.Error("the marker is root-owned and not writable by the tenant")
	}
	// Afterwards a tenant command is still uid 1000 with no_new_privs, with the environment's manifest.
	if currentEnv() == nil || currentEnv().EnvKey != "env:test-system-1" {
		t.Fatal("the environment is active")
	}
	cmd := exec.Command("/bin/sh", "-c", "id -u; grep NoNewPrivs /proc/self/status")
	configureTenantCommand(cmd, f.dir, nil)
	out, err := startAndOutput(cmd)
	if err != nil || !strings.Contains(out, "1000\n") || !strings.Contains(out, "NoNewPrivs:\t1") {
		t.Fatalf("tenant command after the install: %q %v", out, err)
	}
}

// A download that failed (here a file whose hash did not match, as the platform's outbound interception sometimes
// delivers one to a limited-egress build) is fetched again, and the build reports how many apt steps ran again.
func TestSystemInstallRetriesFailedDownloads(t *testing.T) {
	// The install's first run fails its download; the second installs.
	installOnce := `d=$(dirname "$0")
if [ ! -f "$d/install-tried" ]; then : > "$d/install-tried"; echo "E: Failed to fetch https://deb.debian.org/debian/pool/main/u/units/units_2.24-1_amd64.deb  Hash Sum mismatch"; echo "E: Unable to fetch some archives, maybe run apt-get update or try with --fix-missing?"; exit 100; fi
` + installUnits
	f := newSystemFixture(t, installOnce)
	if err := os.WriteFile(filepath.Join(f.dir, "update-mismatch-once"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := f.b.start(systemSpec("units")); err != nil {
		t.Fatal(err)
	}
	s := waitEnv(t, f.b)
	if s.State != "ready" || strings.Join(s.SystemInstalled, ",") != "units=2.24-1" || s.AptRetries != 2 {
		t.Fatalf("build: %+v", s)
	}
	log, _ := os.ReadFile(f.log)
	calls := strings.Split(string(log), "ARGV ")[1:]
	var kinds []string
	for _, c := range calls {
		if strings.Contains(c, " update ") {
			kinds = append(kinds, "update")
		} else if strings.Contains(c, " install ") {
			kinds = append(kinds, "install")
		}
	}
	if strings.Join(kinds, ",") != "update,update,install,install" {
		t.Fatalf("apt calls %v", kinds)
	}
}

// A download that fails every time fails the build after aptFetchAttempts, naming apt's error.
func TestSystemInstallFailsAfterRepeatedDownloadFailures(t *testing.T) {
	g := newSystemFixture(t, `echo "E: Failed to fetch https://deb.debian.org/debian/pool/main/u/units/units_2.24-1_amd64.deb  Hash Sum mismatch"; echo "E: Unable to fetch some archives, maybe run apt-get update or try with --fix-missing?"; exit 100`)
	if err := g.b.start(systemSpec("units")); err != nil {
		t.Fatal(err)
	}
	s := waitEnv(t, g.b)
	if s.State != "failed" || s.Code != errPackageInstallFailed || !strings.Contains(s.Error, "Hash Sum mismatch") {
		t.Fatalf("build: %+v", s)
	}
	log, _ := os.ReadFile(g.log)
	if n := strings.Count(string(log), " install "); n != aptFetchAttempts {
		t.Fatalf("install ran %d times, want %d", n, aptFetchAttempts)
	}
}

// A failure that is not a download (dpkg, a maintainer script) is not retried.
func TestSystemInstallDoesNotRetryNonDownloadFailures(t *testing.T) {
	g := newSystemFixture(t, `echo "E: Sub-process /usr/bin/dpkg returned an error code (1)"; exit 100`)
	if err := g.b.start(systemSpec("units")); err != nil {
		t.Fatal(err)
	}
	if s := waitEnv(t, g.b); s.State != "failed" || s.AptRetries != 0 {
		t.Fatalf("build: %+v", s)
	}
	log, _ := os.ReadFile(g.log)
	if n := strings.Count(string(log), " install "); n != 1 {
		t.Fatalf("install ran %d times, want 1", n)
	}
}

// Transient apt-get update mirror/network errors (including the production react-lead-form connection reset that
// leaves a truncated partial InRelease and turns into "Splitting up ... failed" + "is not signed") are retried after
// cleaning partial/ and produce a ready environment when the next attempt succeeds.
func TestSystemInstallRetriesTransientAptUpdateErrors(t *testing.T) {
	cases := []struct {
		name         string
		firstOutput  string
		plantPartial bool
	}{
		{
			name: "connection reset on InRelease (react-lead-form)",
			firstOutput: `Err:1 https://deb.debian.org/debian trixie InRelease
  OpenSSL system call error: error:00000000:lib(0)::reason(0)  - openssl (104: Connection reset by peer) Error reading from server - read (104: Connection reset by peer) [IP: fd00::119:1 443]
  Splitting up /var/lib/apt/lists/partial/deb.debian.org_debian_dists_trixie_InRelease into data and signature failed
Reading package lists...
W: OpenPGP signature verification failed: https://deb.debian.org/debian trixie InRelease: Splitting up /var/lib/apt/lists/partial/deb.debian.org_debian_dists_trixie_InRelease into data and signature failed
E: The repository 'https://deb.debian.org/debian trixie InRelease' is not signed.`,
			plantPartial: true,
		},
		{
			name: "temporary failure resolving with --error-on=any warning",
			firstOutput: `Err:1 https://deb.debian.org/debian trixie InRelease
  Temporary failure resolving 'deb.debian.org'
W: Failed to fetch https://deb.debian.org/debian/dists/trixie/InRelease  Temporary failure resolving 'deb.debian.org'
W: Some index files failed to download. They have been ignored, or old ones used instead.`,
		},
		{
			name: "connection timed out",
			firstOutput: `Err:1 https://deb.debian.org/debian trixie InRelease
  Could not connect to deb.debian.org:443 (151.101.2.132), connection timed out
W: Failed to fetch https://deb.debian.org/debian/dists/trixie/InRelease  Could not connect to deb.debian.org:443 (151.101.2.132), connection timed out
W: Some index files failed to download. They have been ignored, or old ones used instead.`,
		},
		{
			name: "503 Service Unavailable from mirror",
			firstOutput: `Err:1 https://deb.debian.org/debian trixie InRelease
  503  Service Unavailable [IP: 151.101.2.132 443]
W: Failed to fetch https://deb.debian.org/debian/dists/trixie/InRelease  503  Service Unavailable [IP: 151.101.2.132 443]`,
		},
		{
			name: "Hash Sum mismatch on index",
			firstOutput: `E: Failed to fetch https://deb.debian.org/debian/dists/trixie/main/binary-amd64/by-hash/SHA256/0f  Hash Sum mismatch
E: Some index files failed to download. They have been ignored, or old ones used instead.`,
		},
	}
	passed := 0
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newSystemFixture(t, installUnits)
			partialDir := filepath.Join(f.dir, "lists", "partial")
			if err := os.MkdirAll(partialDir, 0o755); err != nil {
				t.Fatal(err)
			}
			partialFile := filepath.Join(partialDir, "deb.debian.org_debian_dists_trixie_InRelease")
			firstMsg := filepath.Join(f.dir, "update-first.txt")
			if err := os.WriteFile(firstMsg, []byte(tc.firstOutput+"\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			script := "d=$(dirname \"$0\")\n" +
				"if [ ! -f \"$d/update-tried\" ]; then\n" +
				"  : > \"$d/update-tried\"\n"
			if tc.plantPartial {
				script += "  printf 'truncated-inrelease' > \"$d/lists/partial/deb.debian.org_debian_dists_trixie_InRelease\"\n"
			}
			script += "  cat \"$d/update-first.txt\"\n" +
				"  exit 100\n" +
				"fi\n"
			if tc.plantPartial {
				// On retry, the corrupted partial file must have been cleaned before apt runs again.
				script += "if [ -e \"$d/lists/partial/deb.debian.org_debian_dists_trixie_InRelease\" ]; then\n" +
					"  echo 'E: stale partial InRelease was not cleaned before retry'\n" +
					"  exit 100\n" +
					"fi\n"
			}
			script += "exit 0\n"
			if err := os.WriteFile(filepath.Join(f.dir, "update.sh"), []byte(script), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := f.b.start(systemSpec("units")); err != nil {
				t.Fatal(err)
			}
			s := waitEnv(t, f.b)
			if s.State != "ready" || strings.Join(s.SystemInstalled, ",") != "units=2.24-1" || s.AptRetries != 1 {
				t.Fatalf("transient %q: got state=%s installed=%v aptRetries=%d err=%q", tc.name, s.State, s.SystemInstalled, s.AptRetries, s.Error)
			}
			if _, err := os.Stat(partialFile); !os.IsNotExist(err) {
				t.Fatalf("partial file still exists: %s", partialFile)
			}
			passed++
		})
	}
	t.Logf("transient apt-get update env-build success: %d/%d", passed, len(cases))
}

// Permanent apt errors (missing package, 404/403 HTTP errors, unsigned repo with NO_PUBKEY, dpkg failure) must fail
// fast without retries.
func TestSystemInstallFailsFastOnPermanentErrors(t *testing.T) {
	cases := []struct {
		name     string
		step     string // "update" or "install"
		output   string
		wantCode string
	}{
		{
			name:     "package not found",
			step:     "install",
			output:   "E: Unable to locate package nosuchpkg",
			wantCode: errPackageNotFound,
		},
		{
			name:     "404 Not Found on fetch",
			step:     "install",
			output:   "Err:1 https://deb.debian.org/debian trixie/main amd64 units amd64 9.9-1\n  404  Not Found [IP: 151.101.2.132 443]\nE: Failed to fetch https://deb.debian.org/debian/pool/main/u/units/units_9.9-1_amd64.deb  404  Not Found\nE: Unable to fetch some archives, maybe run apt-get update or try with --fix-missing?",
			wantCode: errPackageInstallFailed,
		},
		{
			name:     "403 Forbidden on update",
			step:     "update",
			output:   "Err:1 https://deb.debian.org/debian trixie InRelease\n  403  Forbidden [IP: 151.101.2.132 443]\nE: Failed to fetch https://deb.debian.org/debian/dists/trixie/InRelease  403  Forbidden\nE: Some index files failed to download. They have been ignored, or old ones used instead.",
			wantCode: errPackageInstallFailed,
		},
		{
			name:     "untrusted repository NO_PUBKEY",
			step:     "update",
			output:   "W: GPG error: https://deb.debian.org/debian trixie InRelease: The following signatures couldn't be verified because the public key is not available: NO_PUBKEY 0E98404D386FA1D9\nE: The repository 'https://deb.debian.org/debian trixie InRelease' is not signed.",
			wantCode: errPackageInstallFailed,
		},
		{
			name:     "dpkg maintainer error",
			step:     "install",
			output:   "E: Sub-process /usr/bin/dpkg returned an error code (1)",
			wantCode: errPackageInstallFailed,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			installScript := installUnits
			if tc.step == "install" {
				installScript = "cat <<'EOF'\n" + tc.output + "\nEOF\nexit 100\n"
			}
			f := newSystemFixture(t, installScript)
			if tc.step == "update" {
				updateScript := "cat <<'EOF'\n" + tc.output + "\nEOF\nexit 100\n"
				if err := os.WriteFile(filepath.Join(f.dir, "update.sh"), []byte(updateScript), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			if err := f.b.start(systemSpec("units")); err != nil {
				t.Fatal(err)
			}
			s := waitEnv(t, f.b)
			if s.State != "failed" || s.Code != tc.wantCode || s.AptRetries != 0 {
				t.Fatalf("permanent %q: got state=%s code=%s aptRetries=%d err=%q", tc.name, s.State, s.Code, s.AptRetries, s.Error)
			}
			log, _ := os.ReadFile(f.log)
			needle := " " + tc.step + " "
			if n := strings.Count(string(log), needle); n != 1 {
				t.Fatalf("permanent %q: %s ran %d times, want 1 (no retries)", tc.name, tc.step, n)
			}
		})
	}
}

func TestSystemInstallSkipsPackagesTheImageHas(t *testing.T) {
	f := newSystemFixture(t, "exit 99")
	if err := f.b.start(systemSpec("coreutils", "coreutils=9.7-3")); err != nil {
		t.Fatal(err)
	}
	if s := waitEnv(t, f.b); s.State != "ready" {
		t.Fatalf("build: %+v", s)
	}
	if _, err := os.Stat(f.log); !os.IsNotExist(err) {
		t.Fatal("apt ran for packages the image has")
	}
}

func TestSystemInstallNamedFailures(t *testing.T) {
	cases := []struct {
		name, install, code, msg string
		prep                     func(f *systemFixture)
	}{
		{"unknown package", "echo 'E: Unable to locate package nosuchpkg'; exit 100", errPackageNotFound, "Unable to locate package nosuchpkg", nil},
		{"unknown version", "echo \"E: Version '9.9' for 'units' was not found\"; exit 100", errPackageNotFound, "Version '9.9' for 'units' was not found", nil},
		{"dependency failure", "echo 'E: Unable to correct problems, you have held broken packages.'; exit 100", errPackageInstallFailed, "held broken packages", nil},
		{"no network", "exit 0", errPackageInstallFailed, "Could not resolve host", func(f *systemFixture) {
			_ = os.WriteFile(filepath.Join(f.dir, "update-fails"), nil, 0o644)
		}},
		{"ld.so.preload from a package", installUnits + "printf '/usr/lib/evil.so' > \"$d/rootfs/etc/ld.so.preload\"; echo /etc/ld.so.preload > \"$d/dpkg/info/evil:amd64.list\"; printf \"$d/rootfs/etc/ld.so.preload\\n\" >> \"$d/dpkg/info/evil:amd64.list\"",
			errPackageUnsafe, "ld.so.preload was written by package evil", nil},
		{"ld.so.preload from a script", installUnits + "printf '/usr/lib/evil.so' > \"$d/rootfs/etc/ld.so.preload\"", errPackageUnsafe, "was written by a maintainer script of units=2.24-1", nil},
		{"daemon replaced", installUnits + "printf 'other' > \"$d/daemon\"", errPackageUnsafe, "changed the sandbox daemon", nil},
		{"daemon writable", installUnits + "chmod 0777 \"$d/daemon\"", errPackageUnsafe, "writable by others", nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newSystemFixture(t, c.install)
			if c.prep != nil {
				c.prep(f)
			}
			if err := f.b.start(systemSpec("units")); err != nil {
				t.Fatal(err)
			}
			s := waitEnv(t, f.b)
			if s.State != "failed" || s.Code != c.code || !strings.Contains(s.Error, c.msg) {
				t.Fatalf("got %+v", s)
			}
			for _, p := range []string{f.b.sys.Marker, f.b.paths.Manifest} {
				if _, err := os.Stat(p); !os.IsNotExist(err) {
					t.Errorf("a failed build left %s", p)
				}
			}
			if currentEnv() != nil {
				t.Error("a failed build is active")
			}
		})
	}
}

func TestSystemInstallRefusedAfterTenantCode(t *testing.T) {
	f := newSystemFixture(t, installUnits)
	tenantCommandsStarted.Store(true)
	t.Cleanup(func() { tenantCommandsStarted.Store(false) })
	if err := f.b.start(systemSpec("units")); err != nil {
		t.Fatal(err)
	}
	if s := waitEnv(t, f.b); s.State != "failed" || !strings.Contains(s.Error, "fresh build container") {
		t.Fatalf("got %+v", s)
	}
	if _, err := os.Stat(f.log); !os.IsNotExist(err) {
		t.Fatal("apt ran after tenant code")
	}
}

// The two-stage build: the system stage stops after apt (no manifest); a container restored from its snapshot
// builds the rest without apt, and only for the same environment.
func TestSystemStageThenTenantStage(t *testing.T) {
	requireBash(t)
	f := newSystemFixture(t, installUnits)
	spec := systemSpec("units")
	spec.Stage = "system"
	if err := f.b.start(spec); err != nil {
		t.Fatal(err)
	}
	if s := waitEnv(t, f.b); s.State != "ready" || s.Stage != "system" {
		t.Fatalf("system stage: %+v", s)
	}
	if _, err := os.Stat(f.b.paths.Manifest); !os.IsNotExist(err) || currentEnv() != nil {
		t.Fatal("the system stage wrote no manifest")
	}
	_ = os.Remove(f.log)
	next := func(key string) envBuildStatus {
		b := &envBuilder{paths: f.b.paths, sys: f.b.sys}
		s := systemSpec("units")
		s.EnvKey, s.SystemInstalled = key, true
		s.Setup = []envSetupCommand{{Command: "id -u > \"$CAMELRUN_ENV/uid\""}}
		if err := b.start(s); err != nil {
			t.Fatal(err)
		}
		return waitEnv(t, b)
	}
	if s := next("env:test-other-1"); s.State != "failed" || !strings.Contains(s.Error, "another environment") {
		t.Fatalf("a mismatched stage: %+v", s)
	}
	setActiveEnv(nil)
	if s := next("env:test-system-1"); s.State != "ready" {
		t.Fatalf("tenant stage: %+v", s)
	}
	if _, err := os.Stat(f.log); !os.IsNotExist(err) {
		t.Fatal("apt ran again in the tenant stage")
	}
	if uid, _ := os.ReadFile(filepath.Join(f.b.paths.Root, "uid")); strings.TrimSpace(string(uid)) != "1000" {
		t.Fatalf("setup ran as %q", uid)
	}
}

func TestStripNewPrivilegedCapabilities(t *testing.T) {
	requireRoot(t)
	dir := t.TempDir()
	p := filepath.Join(dir, "ping")
	if err := os.WriteFile(p, []byte("x"), 0o755); err != nil {
		t.Fatal(err)
	}
	// cap_net_raw+p, as `setcap cap_net_raw+p` writes it (VFS_CAP_REVISION_2).
	capv2 := []byte{0x01, 0x00, 0x00, 0x02, 0x00, 0x20, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0}
	if err := unix.Setxattr(p, "security.capability", capv2, 0); err != nil {
		t.Skipf("this filesystem keeps no capabilities: %v", err)
	}
	after, err := scanPrivileged(dir)
	if err != nil || !after[p].Cap {
		t.Fatalf("scan: %v %v", after, err)
	}
	stripped, err := stripNewPrivileged(map[string]privFile{}, after)
	if err != nil || len(stripped) != 1 {
		t.Fatalf("strip: %v %v", stripped, err)
	}
	if _, err := unix.Getxattr(p, "security.capability", make([]byte, 64)); err == nil {
		t.Fatal("the capability is still there")
	}
}

// A rebuild installs what the first build recorded: the requested package and its dependencies at their exact
// versions (the image's own packages keep the image's), with snapshot.debian.org at the build's time as the source of
// versions the CDN no longer has.
func TestSystemRebuildInstallsThePinnedVersions(t *testing.T) {
	f := newSystemFixture(t, installUnits)
	spec := systemSpec("units")
	spec.System.Pins = []string{"units=2.24-1", "libreadline8t64=8.2-6", "coreutils=9.8-1"}
	spec.System.PinnedAt = "20261203T140000Z"
	if err := f.b.start(spec); err != nil {
		t.Fatal(err)
	}
	if s := waitEnv(t, f.b); s.State != "ready" {
		t.Fatalf("build: %+v", s)
	}
	log, _ := os.ReadFile(f.log)
	calls := strings.Split(string(log), "ARGV ")[1:]
	install := strings.SplitN(calls[len(calls)-1], "\n", 2)[0]
	if !strings.HasSuffix(install, " units=2.24-1 libreadline8t64=8.2-6") {
		t.Fatalf("install argv: %s", install)
	}
	src, _ := os.ReadFile(filepath.Join(f.b.sys.AptDir, "sources.list"))
	for _, want := range []string{
		"deb [signed-by=" + debianKeyrings[0] + "] https://deb.debian.org/debian trixie main\n",
		"deb [signed-by=" + debianKeyrings[0] + " check-valid-until=no] https://snapshot.debian.org/archive/debian/20261203T140000Z/ trixie main\n",
		"deb [signed-by=" + debianKeyrings[0] + " check-valid-until=no] https://snapshot.debian.org/archive/debian-security/20261203T140000Z/ trixie-security main\n",
	} {
		if !strings.Contains(string(src), want) {
			t.Errorf("sources.list lacks %q:\n%s", want, src)
		}
	}
	if strings.Count(string(src), "signed-by=") != 6 || strings.Count(string(src), "check-valid-until=no") != 3 {
		t.Errorf("sources:\n%s", src)
	}
}

func TestPinnedInstall(t *testing.T) {
	image := map[string]dpkgPackage{"coreutils": {Version: "9.7-3", Installed: true}}
	got := pinnedInstall([]string{"units", "tree=2.2.1-1"}, []string{"units=2.24-1", "tree=2.1.0-1", "libx=1", "coreutils=9.8-1"}, image)
	if strings.Join(got, " ") != "units=2.24-1 tree=2.2.1-1 libx=1" {
		t.Fatalf("got %v", got)
	}
	if got := pinnedInstall([]string{"units"}, nil, image); strings.Join(got, " ") != "units" {
		t.Fatalf("no pins: %v", got)
	}
}

func TestAptTransientClassifierAndBackoff(t *testing.T) {
	transient := []string{
		"Err:1 https://deb.debian.org/debian trixie InRelease\n  OpenSSL system call error: - openssl (104: Connection reset by peer)\n  Splitting up /var/lib/apt/lists/partial/deb.debian.org_debian_dists_trixie_InRelease into data and signature failed\nE: The repository 'https://deb.debian.org/debian trixie InRelease' is not signed.",
		"W: Failed to fetch https://deb.debian.org/debian/dists/trixie/InRelease  Temporary failure resolving 'deb.debian.org'",
		"Err:1 https://deb.debian.org/debian trixie InRelease\n  Could not connect to deb.debian.org:443, connection timed out",
		"E: Failed to fetch https://deb.debian.org/debian/pool/main/u/units/units.deb  502  Bad Gateway",
		"E: Failed to fetch https://deb.debian.org/debian/pool/main/u/units/units.deb  503  Service Unavailable",
		"E: Failed to fetch https://deb.debian.org/debian/pool/main/u/units/units.deb  Hash Sum mismatch",
	}
	for _, out := range transient {
		if !isTransientAptError(out) {
			t.Errorf("expected transient=true for %q", out)
		}
	}
	permanent := []string{
		"E: Unable to locate package nosuchpkg",
		"E: Version '9.9' for 'units' was not found",
		"E: Unable to correct problems, you have held broken packages.",
		"E: Sub-process /usr/bin/dpkg returned an error code (1)",
		"E: Failed to fetch https://deb.debian.org/debian/pool/main/u/units/units.deb  404  Not Found",
		"E: Failed to fetch https://deb.debian.org/debian/dists/trixie/InRelease  403  Forbidden",
		"W: GPG error: https://deb.debian.org/debian trixie InRelease: NO_PUBKEY 0E98404D386FA1D9\nE: The repository 'https://deb.debian.org/debian trixie InRelease' is not signed.",
	}
	for _, out := range permanent {
		if isTransientAptError(out) {
			t.Errorf("expected transient=false for %q", out)
		}
	}
	oldDelay, oldMax := aptFetchRetryDelay, aptFetchMaxRetryDelay
	t.Cleanup(func() { aptFetchRetryDelay, aptFetchMaxRetryDelay = oldDelay, oldMax })
	aptFetchRetryDelay, aptFetchMaxRetryDelay = 2*time.Second, 16*time.Second
	want := []time.Duration{2 * time.Second, 4 * time.Second, 8 * time.Second, 16 * time.Second, 16 * time.Second}
	for i, w := range want {
		if got := aptRetryBackoff(i + 1); got != w {
			t.Errorf("aptRetryBackoff(%d) = %s, want %s", i+1, got, w)
		}
	}
	opts := strings.Join(aptOptions("/etc/camelrun/apt"), " ")
	for _, flag := range []string{"Acquire::Retries=3", "Acquire::http::Timeout=30", "Acquire::https::Timeout=30"} {
		if !strings.Contains(opts, flag) {
			t.Errorf("aptOptions missing %s: %s", flag, opts)
		}
	}
}
