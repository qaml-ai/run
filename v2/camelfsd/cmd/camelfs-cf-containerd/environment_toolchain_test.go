package main

import (
	"archive/zip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The toolchain an environment installs is on the environment's PATH, never the daemon's: a build that needs Go or
// Cargo and finds neither in the image downloads it, then runs it from the environment's prefix.

const fakeGo = `#!/bin/sh
# go install <pkg>@<version>: puts a program named after the package in $GOBIN.
set -e
[ "$1" = install ] || exit 2
goroot=$(dirname "$(dirname "$(readlink -f "$0")")")
[ -x "$goroot/pkg/tool/linux_amd64/compile" ] || { echo "the compiler is not executable" >&2; exit 3; }
name=$(basename "${2%@*}")
mkdir -p "$GOBIN"
printf '#!/bin/sh\necho %s-built-by-go\n' "$name" > "$GOBIN/$name"
chmod 0755 "$GOBIN/$name"
`

const fakeRustupInit = `#!/bin/sh
# rustup-init -y --no-modify-path --profile minimal: installs a cargo whose "install" puts each crate's program in --root.
set -e
mkdir -p "$CARGO_HOME/bin"
cat > "$CARGO_HOME/bin/cargo" <<'CARGO'
#!/bin/sh
set -e
[ "$1" = install ] || exit 2
shift
root=
while [ $# -gt 0 ]; do
  case "$1" in
    --locked) shift ;;
    --root) root=$2; shift 2 ;;
    *) mkdir -p "$root/bin"; printf '#!/bin/sh\necho %s-built-by-cargo\n' "$1" > "$root/bin/$1"; chmod 0755 "$root/bin/$1"; shift ;;
  esac
done
CARGO
chmod 0755 "$CARGO_HOME/bin/cargo"
`

func requireTools(t *testing.T, names ...string) {
	t.Helper()
	for _, n := range names {
		if _, err := exec.LookPath(n); err != nil {
			t.Skipf("%s not installed", n)
		}
	}
	for _, n := range []string{"go", "cargo"} {
		for _, dir := range tenantSystemPath {
			if _, err := os.Stat(filepath.Join(dir, n)); err == nil {
				t.Skipf("%s is in %s: the build would not download it", n, dir)
			}
		}
	}
}

// writeGoToolchainZip writes a module zip of golang.org/toolchain like proxy.golang.org's: no file keeps an
// executable bit.
func writeGoToolchainZip(t *testing.T, p string) {
	t.Helper()
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	prefix := "golang.org/toolchain@v0.0.1-go" + goToolchainVersion + ".linux-amd64/"
	for name, body := range map[string]string{
		"bin/go":                       fakeGo,
		"bin/gofmt":                    "#!/bin/sh\nexit 0\n",
		"pkg/tool/linux_amd64/compile": "#!/bin/sh\nexit 0\n",
	} {
		h := &zip.FileHeader{Name: prefix + name, Method: zip.Deflate}
		h.SetMode(0o644)
		w, err := zw.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestEnvironmentBuildRunsTheToolchainItInstalled(t *testing.T) {
	requireTools(t, "bash", "sh", "curl", "unzip", "find")
	t.Cleanup(func() { setActiveEnv(nil) })
	b := testEnvBuilder(t)
	fixtures := filepath.Join(filepath.Dir(b.paths.Root), "fixtures")
	if err := os.MkdirAll(fixtures, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(fixtures, 0o755); err != nil {
		t.Fatal(err)
	}
	writeGoToolchainZip(t, filepath.Join(fixtures, "v0.0.1-go"+goToolchainVersion+".linux-amd64.zip"))
	if err := os.WriteFile(filepath.Join(fixtures, "rustup-init"), []byte(fakeRustupInit), 0o644); err != nil {
		t.Fatal(err)
	}
	prevRustup, prevGo := rustupInitURL, goToolchainBaseURL
	rustupInitURL, goToolchainBaseURL = "file://"+filepath.Join(fixtures, "rustup-init"), "file://"+fixtures+"/"
	t.Cleanup(func() { rustupInitURL, goToolchainBaseURL = prevRustup, prevGo })
	// The daemon's own PATH holds neither toolchain (nor would it help the tenant if it did).
	t.Setenv("PATH", "/usr/bin:/bin")

	spec := envSpec{EnvKey: "env:test-toolchains"}
	spec.Packages.Go = []string{"example.com/cmd/hello-go@v1.0.0"}
	spec.Packages.Cargo = []string{"hello-cargo"}
	if err := validateEnvSpec(&spec); err != nil {
		t.Fatal(err)
	}
	if err := b.start(spec); err != nil {
		t.Fatal(err)
	}
	if s := waitEnv(t, b); s.State != "ready" {
		t.Fatalf("build: %+v", s)
	}

	// A VM restored from the environment's snapshot reads the manifest and runs the installed programs.
	m, err := loadEnvManifest(b.paths.Manifest)
	if err != nil || m == nil {
		t.Fatalf("manifest: %+v, %v", m, err)
	}
	home := t.TempDir()
	if err := os.Chmod(home, 0o777); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/bin/bash", "--noprofile", "--norc", "-c", "hello-go && hello-cargo")
	configureTenantCommandWith(cmd, home, m, nil)
	out, err := startAndOutput(cmd)
	if err != nil || strings.TrimSpace(out) != "hello-go-built-by-go\nhello-cargo-built-by-cargo" {
		t.Fatalf("installed programs in the restored environment: %q, %v", out, err)
	}
}

func TestEnvironmentBuildNamesAProgramMissingFromItsPath(t *testing.T) {
	t.Cleanup(func() { setActiveEnv(nil) })
	b := testEnvBuilder(t)
	spec := envSpec{EnvKey: "env:test-no-gem"}
	spec.Packages.Npm = []string{"left-pad"}
	prev := tenantSystemPath
	tenantSystemPath = []string{t.TempDir()}
	t.Cleanup(func() { tenantSystemPath = prev })
	if err := b.start(spec); err != nil {
		t.Fatal(err)
	}
	s := waitEnv(t, b)
	if s.State != "failed" || s.ExitCode != 127 || !strings.Contains(s.Error, "npm is not on the environment's PATH") {
		t.Fatalf("build with npm missing: %+v", s)
	}
}
