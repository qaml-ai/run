package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// System (Debian) packages: the one build step that runs as root.
//
// apt-get installs them from the signed Debian archive of the image's release on the Debian CDN (deb.debian.org:
// the release, its updates and its security archive), with signature checks on. It runs only in a build container
// started from the bare image, before any tenant process has run there, with the container's egress limited to the
// mirror hosts (the Worker's holder starts that container with only those allowed). When the environment also has
// tenant steps (pip, npm, setup commands), the holder snapshots the container after this step (`stage: "system"`)
// and runs those in a second container, restored from that snapshot under the agent's own network policy
// (`systemInstalled: true`), where apt never runs.
//
// Rebuilds are reproducible: the Worker records the exact versions a build installed (`systemInstalled`) with the
// environment and sends them back as `pins` on a rebuild (a new image, an expired snapshot). Each pinned package the
// image does not have is installed at exactly its recorded version; a version the CDN no longer carries (a later
// point release replaced it) comes from snapshot.debian.org at the time of the build that recorded it (`pinnedAt`).
//
// After the install the daemon checks the image's hardening still holds: no /etc/ld.so.preload (the image-trust check
// would refuse to boot it), the daemon binary unchanged, and the setuid, setgid and file-capability bits the packages
// added are stripped (tenant commands run with no_new_privs, so they would never take effect; stripping them keeps it
// that way if that ever changed). A violation fails the build with a named error; nothing is snapshotted.

// debianRelease is the image's Debian release (Dockerfile.cf-container: node:24-trixie-slim).
const debianRelease = "trixie"

// The package sources: the Debian CDN, and the snapshot archive for pinned versions the CDN no longer has.
var (
	debianMirror   = "https://deb.debian.org"
	debianSnapshot = "https://snapshot.debian.org"
)

// The programs and files of the system step; tests point them at fixtures.
var (
	aptGetPath     = "/usr/bin/apt-get"
	debianKeyrings = []string{"/usr/share/keyrings/debian-archive-keyring.pgp", "/usr/share/keyrings/debian-archive-keyring.gpg"}
)

// systemPaths are the files the system step reads and checks; tests use a temporary root.
type systemPaths struct {
	Marker     string // root-owned record of a finished system stage
	AptDir     string // root-owned sources and config for this install
	DpkgStatus string
	DpkgInfo   string
	Preload    string
	Daemon     string // the daemon binary the next boot runs
	ScanRoot   string // where new setuid/setgid/capability files are looked for
	AptLists   string
	AptCache   string
}

var defaultSystemPaths = systemPaths{
	Marker:     "/etc/camelrun/env-system.json",
	AptDir:     "/etc/camelrun/apt",
	DpkgStatus: "/var/lib/dpkg/status",
	DpkgInfo:   "/var/lib/dpkg/info",
	Preload:    ldPreloadPath,
	Daemon:     "/usr/local/bin/camelfs-cf-containerd",
	ScanRoot:   "/",
	AptLists:   "/var/lib/apt/lists",
	AptCache:   "/var/cache/apt/archives",
}

// tenantCommandsStarted is set when the first tenant process starts in this container. apt (as root) never runs after.
var tenantCommandsStarted atomic.Bool

type envSystemSpec struct {
	// Packages are `name` or `name=version` (Debian's grammar; validated).
	Packages []string `json:"packages"`
	// Pins are name=version from an earlier build of this environment, installed exactly (a reproducible rebuild).
	Pins []string `json:"pins,omitempty"`
	// PinnedAt is when that build ran (YYYYMMDDTHHMMSSZ): the snapshot.debian.org time a pinned version comes from
	// when the CDN no longer has it.
	PinnedAt string `json:"pinnedAt,omitempty"`
}

// systemMarker is written by a finished system stage; a container restored from its snapshot finds it.
type systemMarker struct {
	EnvKey    string   `json:"envKey"`
	Packages  []string `json:"packages"`
	Pins      []string `json:"pins,omitempty"`
	Installed []string `json:"installed"`
	Stripped  []string `json:"stripped,omitempty"`
}

// Named build failures (the Worker reports them as the environment's error code).
const (
	errPackageNotFound      = "environment_package_not_found"
	errPackageInstallFailed = "environment_package_install_failed"
	errPackageUnsafe        = "environment_package_unsafe"
	errBuildTimeout         = "environment_build_timeout"
	errBuildFailed          = "environment_build_failed"
)

type envError struct {
	code string
	msg  string
}

func (e *envError) Error() string { return e.msg }

func envErr(code, format string, a ...any) error {
	return &envError{code: code, msg: fmt.Sprintf(format, a...)}
}

var (
	// Debian policy §5.6.1: lower case letters, digits, '+', '-', '.'; at least two characters, starting alphanumeric.
	debNameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9+.-]+$`)
	// Debian policy §5.6.12: [epoch:]upstream_version[-debian_revision]; upstream starts with a digit.
	debVersionRE  = regexp.MustCompile(`^(?:[0-9]+:)?[0-9][A-Za-z0-9.+~-]*$`)
	debSnapshotRE = regexp.MustCompile(`^[0-9]{8}T[0-9]{6}Z$`)
)

// validDebianPackage accepts `name` or `name=version`, nothing else (no architecture, release, glob or path).
func validDebianPackage(p string) bool {
	if len(p) > 256 {
		return false
	}
	name, version, pinned := strings.Cut(p, "=")
	if !debNameRE.MatchString(name) {
		return false
	}
	return !pinned || debVersionRE.MatchString(version)
}

func validateSystemSpec(s *envSpec) error {
	if s.System == nil {
		if s.Stage != "" || s.SystemInstalled {
			return fmt.Errorf("stage and systemInstalled need system packages")
		}
		return nil
	}
	if len(s.System.Packages) == 0 || len(s.System.Packages) > 500 {
		return fmt.Errorf("system needs 1 to 500 packages")
	}
	for _, p := range s.System.Packages {
		if !validDebianPackage(p) {
			return fmt.Errorf("invalid system package %q (a Debian package name, optionally =version)", truncate(p, 80))
		}
	}
	if len(s.System.Pins) > 5000 {
		return fmt.Errorf("too many pins")
	}
	for _, p := range s.System.Pins {
		if !strings.Contains(p, "=") || !validDebianPackage(p) {
			return fmt.Errorf("invalid pin %q (name=version)", truncate(p, 80))
		}
	}
	if len(s.System.Pins) > 0 && !debSnapshotRE.MatchString(s.System.PinnedAt) {
		return fmt.Errorf("invalid pinnedAt %q (YYYYMMDDTHHMMSSZ)", truncate(s.System.PinnedAt, 40))
	}
	switch s.Stage {
	case "":
	case "system":
		p := s.Packages
		if len(p.Pip)+len(p.Npm)+len(p.Cargo)+len(p.Go)+len(p.Gem)+len(s.Setup)+len(s.Files) > 0 || s.SystemInstalled {
			return fmt.Errorf("the system stage installs system packages only")
		}
	default:
		return fmt.Errorf("unknown stage %q", truncate(s.Stage, 20))
	}
	return nil
}

// dpkgPackage is one entry of dpkg's status file.
type dpkgPackage struct {
	Version   string
	Installed bool
}

func readDpkgStatus(p string) (map[string]dpkgPackage, error) {
	f, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	out := map[string]dpkgPackage{}
	var name string
	var cur dpkgPackage
	flush := func() {
		if name != "" {
			out[name] = cur
		}
		name, cur = "", dpkgPackage{}
	}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		line := sc.Text()
		switch {
		case line == "":
			flush()
		case strings.HasPrefix(line, "Package: "):
			name = strings.TrimSpace(strings.TrimPrefix(line, "Package: "))
		case strings.HasPrefix(line, "Version: "):
			cur.Version = strings.TrimSpace(strings.TrimPrefix(line, "Version: "))
		case strings.HasPrefix(line, "Status: "):
			cur.Installed = strings.HasSuffix(strings.TrimSpace(line), " installed") && strings.Contains(line, "install ok")
		}
	}
	flush()
	return out, sc.Err()
}

// privFile is a regular file with a setuid or setgid bit or a file capability.
type privFile struct {
	Mode os.FileMode
	Cap  bool
}

// scanPrivileged lists the root filesystem's privileged files, on the root's own device only (not /proc, /sys, /dev,
// /tmp or /run, nor a FUSE or tmpfs mount).
func scanPrivileged(root string) (map[string]privFile, error) {
	var rootStat unix.Stat_t
	if err := unix.Lstat(root, &rootStat); err != nil {
		return nil, err
	}
	skip := map[string]bool{}
	for _, d := range []string{"proc", "sys", "dev", "tmp", "run"} {
		skip[filepath.Join(root, d)] = true
	}
	out := map[string]privFile{}
	buf := make([]byte, 64)
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) || errors.Is(err, fs.ErrPermission) {
				return nil
			}
			return err
		}
		if d.IsDir() {
			if skip[p] {
				return filepath.SkipDir
			}
			var st unix.Stat_t
			if unix.Lstat(p, &st) == nil && st.Dev != rootStat.Dev {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		mode := info.Mode()
		_, xerr := unix.Lgetxattr(p, "security.capability", buf)
		hasCap := xerr == nil || errors.Is(xerr, unix.ERANGE)
		if mode&(os.ModeSetuid|os.ModeSetgid) != 0 || hasCap {
			out[p] = privFile{Mode: mode, Cap: hasCap}
		}
		return nil
	})
	return out, err
}

// stripNewPrivileged removes the setuid, setgid and capability bits of the privileged files that are not in before
// (what the packages and their maintainer scripts added). The image's own are kept.
func stripNewPrivileged(before, after map[string]privFile) ([]string, error) {
	var stripped []string
	for p, f := range after {
		if _, ok := before[p]; ok {
			continue
		}
		if f.Cap {
			if err := unix.Lremovexattr(p, "security.capability"); err != nil && !errors.Is(err, unix.ENODATA) {
				return stripped, fmt.Errorf("remove the file capability of %s: %w", p, err)
			}
		}
		if f.Mode&(os.ModeSetuid|os.ModeSetgid) != 0 {
			if err := os.Chmod(p, f.Mode.Perm()); err != nil {
				return stripped, fmt.Errorf("strip the setuid/setgid bits of %s: %w", p, err)
			}
		}
		stripped = append(stripped, p)
	}
	sort.Strings(stripped)
	return stripped, nil
}

func fileSHA256(p string) (string, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", h.Sum(nil)), nil
}

// fileOwners names the installed packages whose file lists hold p (dpkg's info/*.list), sorted.
func fileOwners(infoDir, p string) []string {
	entries, err := os.ReadDir(infoDir)
	if err != nil {
		return nil
	}
	var owners []string
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".list") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(infoDir, e.Name()))
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(raw), "\n") {
			if line == p {
				owners = append(owners, strings.SplitN(strings.TrimSuffix(e.Name(), ".list"), ":", 2)[0])
				break
			}
		}
	}
	sort.Strings(owners)
	return owners
}

// aptOptions are the options of every apt-get call: only this install's sources, signatures always checked.
func aptOptions(aptDir string) []string {
	return []string{
		"-o", "Dir::Etc::SourceList=" + filepath.Join(aptDir, "sources.list"),
		"-o", "Dir::Etc::SourceParts=" + filepath.Join(aptDir, "sources.list.d"),
		"-o", "Dir::Etc::Parts=" + filepath.Join(aptDir, "apt.conf.d"),
		"-o", "Dir::Etc::Preferences=" + filepath.Join(aptDir, "preferences"),
		"-o", "Dir::Etc::PreferencesParts=" + filepath.Join(aptDir, "preferences.d"),
		// Signatures: an unsigned or unverifiable repository is an error, never a warning.
		"-o", "Acquire::AllowInsecureRepositories=false",
		"-o", "Acquire::AllowWeakRepositories=false",
		"-o", "Acquire::AllowDowngradeToInsecureRepositories=false",
		"-o", "APT::Get::AllowUnauthenticated=false",
		"-o", "Acquire::Retries=3",
		"-o", "Acquire::http::Timeout=30",
		"-o", "Acquire::https::Timeout=30",
		"-o", "Acquire::Languages=none",
		// No SRV lookup (_https._tcp.<mirror>) before connecting: under limited egress the platform's DNS does not
		// answer SRV queries, so that one went unanswered until the resolver gave up: about 28 s before apt first reached a
		// mirror, nearly all of an apt stage. Our mirrors (deb.debian.org, snapshot.debian.org) need no SRV lookup.
		"-o", "Acquire::EnableSrvRecords=false",
		"-o", "APT::Install-Recommends=false",
		"-o", "APT::Install-Suggests=false",
		"-o", "Dpkg::Options::=--force-confdef",
		"-o", "Dpkg::Options::=--force-confold",
		"-o", "Dpkg::Use-Pty=false",
	}
}

// aptSources is the sources list: the release, its updates and its security archive from the CDN, each signed-by the
// archive keyring; with pins, the same three at snapshot.debian.org at pinnedAt, for versions the CDN no longer has
// (check-valid-until=no on those lines only: a past snapshot's Release file has expired by design, and its signature
// is still checked).
func aptSources(keyring, pinnedAt string) string {
	opt := "[signed-by=" + keyring + "]"
	out := fmt.Sprintf("deb %s %s/debian %s main\n", opt, debianMirror, debianRelease) +
		fmt.Sprintf("deb %s %s/debian %s-updates main\n", opt, debianMirror, debianRelease) +
		fmt.Sprintf("deb %s %s/debian-security %s-security main\n", opt, debianMirror, debianRelease)
	if pinnedAt != "" {
		snap := "[signed-by=" + keyring + " check-valid-until=no]"
		out += fmt.Sprintf("deb %s %s/archive/debian/%s/ %s main\n", snap, debianSnapshot, pinnedAt, debianRelease) +
			fmt.Sprintf("deb %s %s/archive/debian/%s/ %s-updates main\n", snap, debianSnapshot, pinnedAt, debianRelease) +
			fmt.Sprintf("deb %s %s/archive/debian-security/%s/ %s-security main\n", snap, debianSnapshot, pinnedAt, debianRelease)
	}
	return out
}

// pinnedInstall is what apt-get install is given: the requested packages, each unpinned one at its recorded version
// when a pin names it, plus every other pinned package the image does not have, at its recorded version (the
// dependencies the first build pulled in). Packages the image has keep the image's version.
func pinnedInstall(want, pins []string, image map[string]dpkgPackage) []string {
	pinned := map[string]string{}
	var order []string
	for _, p := range pins {
		name, version, _ := strings.Cut(p, "=")
		if _, dup := pinned[name]; !dup {
			order = append(order, name)
		}
		pinned[name] = version
	}
	out := []string{}
	named := map[string]bool{}
	for _, p := range want {
		name, _, hasVersion := strings.Cut(p, "=")
		named[name] = true
		if v, ok := pinned[name]; ok && !hasVersion {
			p = name + "=" + v
		}
		out = append(out, p)
	}
	for _, name := range order {
		if named[name] {
			continue
		}
		if have, ok := image[name]; ok && have.Installed {
			continue
		}
		out = append(out, name+"="+pinned[name])
	}
	return out
}

// rootSystemEnv is the environment of apt and dpkg (never the tenant's variables, never the daemon's token).
var rootSystemEnv = []string{
	"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
	"HOME=/root", "LANG=C.UTF-8", "LC_ALL=C.UTF-8", "DEBIAN_FRONTEND=noninteractive", "DEBCONF_NONINTERACTIVE_SEEN=true",
	"APT_LISTCHANGES_FRONTEND=none",
}

var (
	aptNotFoundRE = regexp.MustCompile(`(?m)^E: (Unable to locate package .*|Package '[^']*' has no installation candidate|Version '[^']*' for '[^']*' was not found|Couldn't find any package by .*)$`)
	aptErrorRE    = regexp.MustCompile(`(?m)^(E|Err|W): .*$`)
	// aptPermanentErrorRE: non-transient apt/dpkg/HTTP failures that must fail fast without retrying.
	aptPermanentErrorRE = regexp.MustCompile(`(?i)Sub-process /usr/bin/dpkg|held broken packages|unmet dependencies|\b(?:400\s+Bad Request|401\s+Unauthorized|403\s+Forbidden|404\s+Not Found|410\s+Gone)\b|\b(?:NO_PUBKEY|EXPKEYSIG|REVKEYSIG|KEYEXPIRED)\b|does not have a Release file`)
	// aptTransientErrorRE: transient mirror/network/transfer failures on apt-get update or install. Includes:
	// - connection resets / TLS I/O errors (e.g. OpenSSL 104 Connection reset by peer on InRelease, which leaves a
	//   truncated partial file and also turns into "Splitting up ... into data and signature failed" + "is not signed"),
	// - socket timeouts and connect failures,
	// - DNS temporary/resolution failures,
	// - HTTP 5xx / 429 mirror errors,
	// - integrity/truncation failures (Hash Sum mismatch, unexpected size, Mirror sync in progress, Clearsigned invalid).
	// apt checks every file against the signed Release before dpkg runs, so retrying after cleaning partial/ is safe.
	aptTransientErrorRE = regexp.MustCompile(`(?i)connection reset by peer|connection closed prematurely|error reading from server|openssl system call error|gnutls recv error|unexpected end of file|broken pipe|\beconnreset\b|could not handshake|connection timed out|operation timed out|\btimed out\b|could not connect to|network is unreachable|no route to host|connection refused|temporary failure resolving|could not resolve|\b(?:500|502|503|504|429)\s+(?:internal server error|bad gateway|service unavailable|gateway timeout|too many requests|\[)|internal server error|bad gateway|service unavailable|gateway timeout|too many requests|hash sum mismatch|file has unexpected size|size mismatch|mirror sync in progress|writing more data than expected|undetermined error|splitting up .* into data and signature failed|clearsigned file isn't valid`)
)

// aptFetchAttempts is how often an apt step that hit a transient download/mirror error is run;
// aptFetchRetryDelay is the initial backoff (doubled per retry up to aptFetchMaxRetryDelay).
//
// Why a step-level retry in addition to Acquire::Retries=3:
//  1. A limited-egress build container reaches deb.debian.org through the platform's outbound interception, which can
//     reset TLS mid-InRelease (prod react-lead-form, 2026-12-08: OpenSSL 104 Connection reset by peer -> truncated
//     partial InRelease -> "Splitting up ... failed" + "E: The repository ... is not signed.") or corrupt bytes inside
//     a downloaded file ("Hash Sum mismatch", prod 2026-12-08: 3 of 12 large installs). apt's Acquire::Retries stops
//     once a truncated InRelease fails signature splitting or a .deb fails its hash check.
//  2. Cleaning partial/ before each retry prevents apt from resuming onto corrupted bytes while keeping every verified
//     list and .deb already downloaded. apt verifies every file against the signed Release on every run.
//  3. Permanent errors (package not found, 404/403, untrusted NO_PUBKEY, dpkg/dependency errors) fail fast (0 retries).
var (
	aptFetchAttempts      = 4
	aptFetchRetryDelay    = 2 * time.Second
	aptFetchMaxRetryDelay = 16 * time.Second
)

// isTransientAptError reports whether apt's output indicates a transient mirror/network/transfer error safe to retry.
func isTransientAptError(out string) bool {
	if aptNotFoundRE.MatchString(out) || aptPermanentErrorRE.MatchString(out) {
		return false
	}
	return aptTransientErrorRE.MatchString(out)
}

// aptRetryBackoff returns the bounded exponential backoff before retry `attempt` (1-indexed: base, 2*base, 4*base, ...).
func aptRetryBackoff(attempt int) time.Duration {
	if aptFetchRetryDelay <= 0 || attempt <= 0 {
		return 0
	}
	shift := attempt - 1
	if shift > 10 {
		shift = 10
	}
	d := aptFetchRetryDelay << shift
	if d <= 0 || d > aptFetchMaxRetryDelay {
		return aptFetchMaxRetryDelay
	}
	return d
}

// cleanAptPartial removes incomplete/corrupted downloads from apt's partial directory without touching verified files.
func cleanAptPartial(partialDir string) {
	if partialDir == "" {
		return
	}
	entries, err := os.ReadDir(partialDir)
	if err != nil {
		return
	}
	for _, e := range entries {
		_ = os.RemoveAll(filepath.Join(partialDir, e.Name()))
	}
}

// runAptFetching runs an apt step that downloads, retrying with bounded backoff when it fails with a classified-transient
// mirror/network error. apt checks every file against the signed Release whichever run fetched it, so a retry never
// installs a bad file.
func (b *envBuilder) runAptFetching(ctx context.Context, step, partialDir string, argv ...string) (string, int, error) {
	for attempt := 1; ; attempt++ {
		out, code, err := b.runRoot(ctx, step, argv...)
		if err == nil || ctx.Err() != nil || attempt >= aptFetchAttempts || !isTransientAptError(out) {
			return out, code, err
		}
		cleanAptPartial(partialDir)
		delay := aptRetryBackoff(attempt)
		b.mu.Lock()
		b.status.AptRetries++
		b.mu.Unlock()
		fmt.Fprintf(b.log, "transient apt error; running %s again in %s (attempt %d of %d)\n", step, delay, attempt+1, aptFetchAttempts)
		if delay > 0 {
			select {
			case <-ctx.Done():
				return out, code, err
			case <-time.After(delay):
			}
		}
	}
}

// aptMessage is apt's own error lines, clipped.
func aptMessage(out string) string {
	lines := aptErrorRE.FindAllString(out, -1)
	if len(lines) == 0 {
		lines = []string{strings.TrimSpace(out)}
	}
	msg := strings.Join(lines, "; ")
	if len(msg) > 1500 {
		msg = msg[:1500] + "…"
	}
	return msg
}

// pidSet is the processes running now.
func pidSet() map[int]bool {
	out := map[int]bool{}
	entries, _ := os.ReadDir("/proc")
	for _, e := range entries {
		if pid, err := strconv.Atoi(e.Name()); err == nil {
			out[pid] = true
		}
	}
	return out
}

// killNew kills the processes the install left behind (a maintainer script that started a daemon as root).
func killNew(before map[int]bool) []int {
	self := os.Getpid()
	var killed []int
	for pid := range pidSet() {
		if before[pid] || pid == self || pid == 1 || !mayKillStray(pid) {
			continue
		}
		if syscall.Kill(pid, syscall.SIGKILL) == nil {
			killed = append(killed, pid)
		}
	}
	sort.Ints(killed)
	return killed
}

// mayKillStray narrows which new processes killNew may kill. In a build container every new process is the install's;
// tests, which run as root on a shared machine, narrow it to their own descendants (systemFixture), since killing every
// new process there kills the test runner's own (a sprite-test poll's cat, read as a vanished job).
var mayKillStray = func(pid int) bool { return true }

// runRoot runs one apt step as root (with no_new_privs), its output into the build log and returned.
func (b *envBuilder) runRoot(ctx context.Context, step string, argv ...string) (string, int, error) {
	b.setStep(step)
	var out bytes.Buffer
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = "/"
	cmd.Env = append([]string{}, rootSystemEnv...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	w := io.MultiWriter(b.log, &limitedBuffer{buf: &out, max: 256 << 10})
	cmd.Stdout, cmd.Stderr = w, w
	cmd.Stdin = nil
	if err := startNoNewPrivs(cmd); err != nil {
		return "", 127, fmt.Errorf("%s: %w", step, err)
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
			return out.String(), code, fmt.Errorf("%s exited with %d", step, code)
		}
		return out.String(), 0, nil
	case <-ctx.Done():
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		<-done
		return out.String(), 137, ctx.Err()
	}
}

type limitedBuffer struct {
	buf *bytes.Buffer
	max int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if room := l.max - l.buf.Len(); room > 0 {
		if len(p) > room {
			l.buf.Write(p[:room])
		} else {
			l.buf.Write(p)
		}
	}
	return len(p), nil
}

// installSystem is the system step. It returns the marker it wrote.
func (b *envBuilder) installSystem(ctx context.Context, spec envSpec) (*systemMarker, int, error) {
	sp := b.sys
	sys := spec.System
	if os.Geteuid() != 0 {
		return nil, 1, envErr(errBuildFailed, "system packages need the daemon to run as root")
	}
	if tenantCommandsStarted.Load() || currentEnv() != nil {
		// apt runs as root only in a container no tenant process has touched.
		return nil, 1, envErr(errBuildFailed, "system packages install only in a fresh build container")
	}
	b.setStep("check installed system packages")
	status, err := readDpkgStatus(sp.DpkgStatus)
	if err != nil {
		return nil, 1, envErr(errBuildFailed, "read dpkg status: %v", err)
	}
	var want []string
	for _, p := range sys.Packages {
		name, version, pinned := strings.Cut(p, "=")
		if have, ok := status[name]; ok && have.Installed && (!pinned || have.Version == version) {
			fmt.Fprintf(b.log, "%s %s is in the image\n", name, have.Version)
			continue
		}
		want = append(want, p)
	}
	marker := &systemMarker{EnvKey: spec.EnvKey, Packages: sys.Packages, Pins: sys.Pins, Installed: []string{}}
	if len(want) > 0 {
		installed, stripped, code, err := b.aptInstall(ctx, sys, pinnedInstall(want, sys.Pins, status), status)
		if err != nil {
			return nil, code, err
		}
		marker.Installed, marker.Stripped = installed, stripped
	}
	// The mirror is reached through the platform's interception CA (a limited-egress container): its trust stays
	// out of the snapshot.
	b.setStep("remove the build's egress CA")
	if err := removeEgressCA(b.egressCA); err != nil {
		return nil, 1, envErr(errBuildFailed, "%v", err)
	}
	raw, _ := json.Marshal(marker)
	if err := os.MkdirAll(filepath.Dir(sp.Marker), 0o755); err != nil {
		return nil, 1, err
	}
	if err := writeFileAtomic(sp.Marker, raw, 0o644); err != nil {
		return nil, 1, err
	}
	return marker, 0, nil
}

func (b *envBuilder) aptInstall(ctx context.Context, sys *envSystemSpec, want []string, before map[string]dpkgPackage) ([]string, []string, int, error) {
	sp := b.sys
	keyring := ""
	for _, k := range debianKeyrings {
		if st, err := os.Stat(k); err == nil && st.Mode().IsRegular() {
			keyring = k
			break
		}
	}
	if keyring == "" {
		return nil, nil, 1, envErr(errBuildFailed, "the image has no Debian archive keyring (%s)", strings.Join(debianKeyrings, ", "))
	}
	pinnedAt := ""
	if len(sys.Pins) > 0 {
		pinnedAt = sys.PinnedAt
	}
	if pinnedAt != "" {
		b.setStep("prepare apt sources (" + debianMirror + "; pinned versions also from " + debianSnapshot + " at " + pinnedAt + ")")
	} else {
		b.setStep("prepare apt sources (" + debianMirror + ")")
	}
	for _, d := range []string{sp.AptDir, filepath.Join(sp.AptDir, "sources.list.d"), filepath.Join(sp.AptDir, "apt.conf.d"), filepath.Join(sp.AptDir, "preferences.d")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return nil, nil, 1, err
		}
	}
	if err := writeFileAtomic(filepath.Join(sp.AptDir, "sources.list"), []byte(aptSources(keyring, pinnedAt)), 0o644); err != nil {
		return nil, nil, 1, err
	}
	daemonHash, err := fileSHA256(sp.Daemon)
	if err != nil {
		return nil, nil, 1, envErr(errBuildFailed, "hash the daemon binary: %v", err)
	}
	privBefore, err := scanPrivileged(sp.ScanRoot)
	if err != nil {
		return nil, nil, 1, envErr(errBuildFailed, "scan setuid files: %v", err)
	}
	pids := pidSet()
	opts := aptOptions(sp.AptDir)
	// --error-on=any: a source that fails to download or verify fails the update (apt otherwise warns and goes on).
	out, code, err := b.runAptFetching(ctx, "apt-get update", filepath.Join(sp.AptLists, "partial"), append(append([]string{aptGetPath}, opts...), "update", "-q", "--error-on=any")...)
	if err != nil {
		killNew(pids)
		if ctx.Err() != nil {
			return nil, nil, code, ctx.Err()
		}
		return nil, nil, code, envErr(errPackageInstallFailed, "apt-get update from %s failed: %s", debianMirror, aptMessage(out))
	}
	args := append(append([]string{aptGetPath}, opts...), "install", "-y", "-q", "--no-install-recommends", "--no-remove")
	out, code, err = b.runAptFetching(ctx, "apt-get install "+strings.Join(want, " "), filepath.Join(sp.AptCache, "partial"), append(args, want...)...)
	killed := killNew(pids)
	if len(killed) > 0 {
		fmt.Fprintf(b.log, "killed %d process(es) the install left running\n", len(killed))
	}
	if err != nil {
		if ctx.Err() != nil {
			return nil, nil, code, ctx.Err()
		}
		if m := aptNotFoundRE.FindAllStringSubmatch(out, -1); len(m) > 0 {
			var msgs []string
			for _, x := range m {
				msgs = append(msgs, x[1])
			}
			where := debianMirror
			if pinnedAt != "" {
				where += " or " + debianSnapshot + " at " + pinnedAt
			}
			return nil, nil, code, envErr(errPackageNotFound, "not in Debian %s (%s): %s", debianRelease, where, truncate(strings.Join(msgs, "; "), 1500))
		}
		return nil, nil, code, envErr(errPackageInstallFailed, "apt-get install failed: %s", aptMessage(out))
	}
	after, err := readDpkgStatus(sp.DpkgStatus)
	if err != nil {
		return nil, nil, 1, envErr(errBuildFailed, "read dpkg status: %v", err)
	}
	var installed []string
	for name, p := range after {
		if old, ok := before[name]; p.Installed && (!ok || !old.Installed || old.Version != p.Version) {
			installed = append(installed, name+"="+p.Version)
		}
	}
	sort.Strings(installed)
	b.setStep("check the image's hardening")
	if _, err := os.Lstat(sp.Preload); err == nil {
		owners := fileOwners(sp.DpkgInfo, sp.Preload)
		by := "package " + strings.Join(owners, ", ")
		if len(owners) == 0 {
			by = "a maintainer script of " + strings.Join(installed, ", ")
		}
		return nil, nil, 1, envErr(errPackageUnsafe, "%s was written by %s: it would inject a library into every program, and the sandbox refuses to boot such an image", sp.Preload, by)
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, nil, 1, envErr(errBuildFailed, "check %s: %v", sp.Preload, err)
	}
	if h, err := fileSHA256(sp.Daemon); err != nil || h != daemonHash {
		owners := fileOwners(sp.DpkgInfo, sp.Daemon)
		return nil, nil, 1, envErr(errPackageUnsafe, "the install changed the sandbox daemon %s (owners: %s)", sp.Daemon, strings.Join(owners, ", "))
	}
	if st, err := os.Stat(sp.Daemon); err != nil || st.Mode().Perm()&0o022 != 0 {
		return nil, nil, 1, envErr(errPackageUnsafe, "the install made the sandbox daemon %s writable by others", sp.Daemon)
	}
	privAfter, err := scanPrivileged(sp.ScanRoot)
	if err != nil {
		return nil, nil, 1, envErr(errBuildFailed, "scan setuid files: %v", err)
	}
	stripped, err := stripNewPrivileged(privBefore, privAfter)
	if err != nil {
		return nil, nil, 1, envErr(errPackageUnsafe, "%v", err)
	}
	for _, p := range stripped {
		owners := fileOwners(sp.DpkgInfo, p)
		fmt.Fprintf(b.log, "stripped setuid/setgid/capability bits: %s (%s)\n", p, strings.Join(owners, ", "))
	}
	b.setStep("clean apt lists and downloads")
	for _, d := range []string{sp.AptLists, sp.AptCache} {
		entries, _ := os.ReadDir(d)
		for _, e := range entries {
			if e.Name() == "lock" || e.Name() == "partial" || e.Name() == "auxfiles" {
				continue
			}
			_ = os.RemoveAll(filepath.Join(d, e.Name()))
		}
	}
	return installed, stripped, 0, nil
}

// checkSystemMarker confirms a container restored from a system stage's snapshot holds that stage, for this
// environment and these packages.
func checkSystemMarker(p string, spec envSpec) error {
	raw, err := os.ReadFile(p)
	if err != nil {
		return envErr(errBuildFailed, "the system packages' stage is missing (%v): the build container did not start from it", err)
	}
	var m systemMarker
	if err := json.Unmarshal(raw, &m); err != nil {
		return envErr(errBuildFailed, "the system packages' stage record is invalid")
	}
	if m.EnvKey != spec.EnvKey || strings.Join(m.Packages, " ") != strings.Join(spec.System.Packages, " ") {
		return envErr(errBuildFailed, "the system packages' stage was built for another environment (%s)", truncate(m.EnvKey, 80))
	}
	return nil
}
