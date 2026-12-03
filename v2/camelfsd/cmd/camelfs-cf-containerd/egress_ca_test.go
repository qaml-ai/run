package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"math/big"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testCAPEM(t *testing.T, subject pkix.Name) []byte {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: subject, NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

// The subject-hash link must be the name OpenSSL looks up, for every certificate it may meet.
func TestSubjectHashMatchesOpenSSL(t *testing.T) {
	openssl, err := exec.LookPath("openssl")
	if err != nil {
		t.Skip("openssl not installed")
	}
	var pems [][]byte
	if raw, err := os.ReadFile("/etc/ssl/certs/ca-certificates.crt"); err == nil {
		for rest := raw; ; {
			var b *pem.Block
			if b, rest = pem.Decode(rest); b == nil {
				break
			}
			pems = append(pems, pem.EncodeToMemory(b))
		}
	}
	pems = append(pems,
		testCAPEM(t, pkix.Name{CommonName: "  Cloudflare   Containers\tCA  ", Organization: []string{"CloudFlare, Inc."}, Country: []string{"US"}}),
		testCAPEM(t, pkix.Name{CommonName: "Ünïcode Ëgress CA", OrganizationalUnit: []string{"A", "b"}}),
	)
	dir := t.TempDir()
	for i, p := range pems {
		block, _ := pem.Decode(p)
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			continue
		}
		f := filepath.Join(dir, fmt.Sprintf("c%d.pem", i))
		if err := os.WriteFile(f, p, 0o644); err != nil {
			t.Fatal(err)
		}
		out, err := exec.Command(openssl, "x509", "-hash", "-noout", "-in", f).Output()
		if err != nil {
			t.Fatalf("openssl hash %d: %v", i, err)
		}
		got, err := opensslSubjectHash(cert.RawSubject)
		if err != nil {
			t.Fatalf("hash %s: %v", cert.Subject, err)
		}
		if want := strings.TrimSpace(string(out)); fmt.Sprintf("%08x", got) != want {
			t.Fatalf("subject %q: hash %08x, openssl %s", cert.Subject, got, want)
		}
	}
	t.Logf("compared %d certificates with openssl", len(pems))
}

func TestInstallEgressCA(t *testing.T) {
	dir := t.TempDir()
	p := egressCAPaths{
		Platform: filepath.Join(dir, "platform.crt"),
		Install:  filepath.Join(dir, "share", "cloudflare-containers-ca.crt"),
		CertsDir: filepath.Join(dir, "certs"),
		Bundle:   filepath.Join(dir, "certs", "ca-certificates.crt"),
	}
	for _, d := range []string{filepath.Dir(p.Install), p.CertsDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(p.Bundle, []byte("existing\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := installEgressCA(p); err == nil {
		t.Fatal("a missing platform CA was accepted")
	}
	if err := os.WriteFile(p.Platform, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := installEgressCA(p); err == nil {
		t.Fatal("an empty platform CA was accepted")
	}
	ca := testCAPEM(t, pkix.Name{CommonName: "Egress CA"})
	if err := os.WriteFile(p.Platform, ca, 0o600); err != nil {
		t.Fatal(err)
	}
	// Another certificate already holds .0 of this subject hash.
	block, _ := pem.Decode(ca)
	cert, _ := x509.ParseCertificate(block.Bytes)
	hash, _ := opensslSubjectHash(cert.RawSubject)
	if err := os.Symlink("other.pem", filepath.Join(p.CertsDir, fmt.Sprintf("%08x.0", hash))); err != nil {
		t.Fatal(err)
	}
	if err := installEgressCA(p); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(p.Install); err != nil || !bytes.Equal(got, ca) {
		t.Fatalf("installed CA: %v", err)
	}
	if info, _ := os.Stat(p.Install); info.Mode().Perm() != 0o644 {
		t.Fatalf("installed CA mode %v, want world-readable 0644", info.Mode().Perm())
	}
	if target, _ := os.Readlink(filepath.Join(p.CertsDir, egressCALinkName)); target != p.Install {
		t.Fatalf("pem link -> %q", target)
	}
	if target, _ := os.Readlink(filepath.Join(p.CertsDir, fmt.Sprintf("%08x.1", hash))); target != egressCALinkName {
		t.Fatalf("hash link -> %q", target)
	}
	if target, _ := os.Readlink(filepath.Join(p.CertsDir, fmt.Sprintf("%08x.0", hash))); target != "other.pem" {
		t.Fatal("another certificate's hash link was replaced")
	}
	bundle, _ := os.ReadFile(p.Bundle)
	if !bytes.HasPrefix(bundle, []byte("existing\n\n")) || !bytes.HasSuffix(bundle, ca) {
		t.Fatalf("bundle: %q", bundle)
	}
	// The system packages' build removes it again before its snapshot.
	if err := removeEgressCA(p); err != nil {
		t.Fatal(err)
	}
	bundle, _ = os.ReadFile(p.Bundle)
	if bytes.Contains(bundle, bytes.TrimSpace(ca)) || !bytes.HasPrefix(bundle, []byte("existing\n")) {
		t.Fatalf("bundle after removal: %q", bundle)
	}
	for _, name := range []string{p.Install, filepath.Join(p.CertsDir, egressCALinkName), filepath.Join(p.CertsDir, fmt.Sprintf("%08x.1", hash))} {
		if _, err := os.Lstat(name); !os.IsNotExist(err) {
			t.Fatalf("%s is still there", name)
		}
	}
	if target, _ := os.Readlink(filepath.Join(p.CertsDir, fmt.Sprintf("%08x.0", hash))); target != "other.pem" {
		t.Fatal("another certificate's hash link was removed")
	}
	if err := removeEgressCA(p); err != nil {
		t.Fatalf("a second removal: %v", err)
	}
}

func TestProbeCommands(t *testing.T) {
	if handled, code := runProbeCommand([]string{"ready"}); !handled || code != 0 {
		t.Fatal("ready probe failed")
	}
	if handled, _ := runProbeCommand([]string{"--listen", ":8080"}); handled {
		t.Fatal("daemon flags were taken for a probe")
	}
	if handled, _ := runProbeCommand(nil); handled {
		t.Fatal("no arguments were taken for a probe")
	}
}
