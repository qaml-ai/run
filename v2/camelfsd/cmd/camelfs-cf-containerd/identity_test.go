package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/binary"
	"encoding/pem"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func identityFixture(t *testing.T) identityPaths {
	t.Helper()
	root := t.TempDir()
	for _, d := range []string{"etc/ssh", "var/lib/dbus"} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return identityPaths{
		MachineID:     filepath.Join(root, "etc/machine-id"),
		DbusMachineID: filepath.Join(root, "var/lib/dbus/machine-id"),
		SSHDir:        filepath.Join(root, "etc/ssh"),
	}
}

func write(t *testing.T, path, data string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte(data), mode); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// Two VMs restored from one environment snapshot start with the same machine ID and host keys; each boot gets its own.
func TestRefreshMachineIdentityGivesEachBootItsOwn(t *testing.T) {
	p := identityFixture(t)
	const snapshotID = "d430cddfed77aaaabbbbccccddddeeee\n"
	write(t, p.MachineID, snapshotID, 0o444)
	write(t, p.DbusMachineID, snapshotID, 0o444)
	oldPriv, oldPub, err := newEd25519HostKey()
	if err != nil {
		t.Fatal(err)
	}
	ed := filepath.Join(p.SSHDir, "ssh_host_ed25519_key")
	write(t, ed, string(oldPriv), 0o600)
	write(t, ed+".pub", string(oldPub), 0o644)
	for _, k := range []string{"rsa", "ecdsa"} {
		write(t, filepath.Join(p.SSHDir, "ssh_host_"+k+"_key"), "shared private key", 0o600)
		write(t, filepath.Join(p.SSHDir, "ssh_host_"+k+"_key.pub"), "shared public key", 0o644)
	}
	write(t, filepath.Join(p.SSHDir, "sshd_config"), "Port 22\n", 0o644)

	changed, err := refreshMachineIdentity(p)
	if err != nil {
		t.Fatal(err)
	}
	if len(changed) != 5 {
		t.Fatalf("changed %v", changed)
	}
	id := read(t, p.MachineID)
	if id == snapshotID || !regexp.MustCompile(`^[0-9a-f]{32}\n$`).MatchString(id) {
		t.Fatalf("machine-id %q", id)
	}
	if read(t, p.DbusMachineID) != id {
		t.Fatal("dbus machine-id must match /etc/machine-id")
	}
	if fi, _ := os.Stat(p.MachineID); fi.Mode().Perm() != 0o444 {
		t.Fatalf("machine-id mode %v", fi.Mode())
	}
	if read(t, ed+".pub") == string(oldPub) || read(t, ed) == string(oldPriv) {
		t.Fatal("ed25519 host key not replaced")
	}
	if fi, _ := os.Stat(ed); fi.Mode().Perm() != 0o600 {
		t.Fatalf("host key mode %v", fi.Mode())
	}
	for _, k := range []string{"rsa", "ecdsa"} {
		for _, f := range []string{"ssh_host_" + k + "_key", "ssh_host_" + k + "_key.pub"} {
			if _, err := os.Lstat(filepath.Join(p.SSHDir, f)); !os.IsNotExist(err) {
				t.Fatalf("%s still there (%v)", f, err)
			}
		}
	}
	if read(t, filepath.Join(p.SSHDir, "sshd_config")) != "Port 22\n" {
		t.Fatal("sshd_config changed")
	}
	// A second boot gets yet another ID.
	if _, err := refreshMachineIdentity(p); err != nil {
		t.Fatal(err)
	}
	if read(t, p.MachineID) == id {
		t.Fatal("machine-id repeated across boots")
	}
	leftovers, _ := filepath.Glob(filepath.Join(filepath.Dir(p.MachineID), ".machine-id.new-*"))
	if len(leftovers) != 0 {
		t.Fatalf("temporary files left: %v", leftovers)
	}
}

// The bare image has no machine ID and no host keys: nothing is created. An empty machine-id ("not set") and a dbus
// symlink are left alone, and a symlinked host key is never followed.
func TestRefreshMachineIdentityLeavesAbsentEmptyAndSymlinks(t *testing.T) {
	p := identityFixture(t)
	changed, err := refreshMachineIdentity(p)
	if err != nil || len(changed) != 0 {
		t.Fatalf("bare image: changed %v err %v", changed, err)
	}
	for _, f := range []string{p.MachineID, p.DbusMachineID} {
		if _, err := os.Lstat(f); !os.IsNotExist(err) {
			t.Fatalf("%s created", f)
		}
	}
	write(t, p.MachineID, "", 0o444)
	if err := os.Symlink(p.MachineID, p.DbusMachineID); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(t.TempDir(), "elsewhere")
	write(t, target, "do not touch", 0o600)
	if err := os.Symlink(target, filepath.Join(p.SSHDir, "ssh_host_ed25519_key")); err != nil {
		t.Fatal(err)
	}
	changed, err = refreshMachineIdentity(p)
	if err != nil || len(changed) != 0 {
		t.Fatalf("changed %v err %v", changed, err)
	}
	if read(t, p.MachineID) != "" {
		t.Fatal("empty machine-id written")
	}
	if fi, _ := os.Lstat(p.DbusMachineID); fi.Mode()&os.ModeSymlink == 0 {
		t.Fatal("dbus symlink replaced")
	}
	if read(t, target) != "do not touch" {
		t.Fatal("followed a symlinked host key")
	}
}

// The generated key is a valid OpenSSH ed25519 key: its public half matches the .pub line (and ssh-keygen, when the
// test machine has it, derives the same public key from the private file).
func TestNewEd25519HostKeyFormat(t *testing.T) {
	priv, pub, err := newEd25519HostKey()
	if err != nil {
		t.Fatal(err)
	}
	block, rest := pem.Decode(priv)
	if block == nil || block.Type != "OPENSSH PRIVATE KEY" || len(bytes.TrimSpace(rest)) != 0 {
		t.Fatalf("pem %q", priv)
	}
	b := block.Bytes
	if !bytes.HasPrefix(b, []byte("openssh-key-v1\x00")) {
		t.Fatal("magic")
	}
	b = b[len("openssh-key-v1\x00"):]
	next := func() []byte {
		n := binary.BigEndian.Uint32(b)
		s := b[4 : 4+n]
		b = b[4+n:]
		return s
	}
	if string(next()) != "none" || string(next()) != "none" || len(next()) != 0 {
		t.Fatal("cipher/kdf")
	}
	if binary.BigEndian.Uint32(b) != 1 {
		t.Fatal("key count")
	}
	b = b[4:]
	pubBlob := next()
	section := next()
	fields := strings.Fields(string(pub))
	if len(fields) != 3 || fields[0] != "ssh-ed25519" || fields[1] != base64.StdEncoding.EncodeToString(pubBlob) {
		t.Fatalf("pub line %q", pub)
	}
	if len(section)%8 != 0 || !bytes.Equal(section[0:4], section[4:8]) {
		t.Fatal("private section framing")
	}
	b = section[8:]
	if string(next()) != "ssh-ed25519" {
		t.Fatal("type")
	}
	pk := next()
	sk := next()
	if len(pk) != ed25519.PublicKeySize || len(sk) != ed25519.PrivateKeySize || !bytes.Equal(ed25519.PrivateKey(sk).Public().(ed25519.PublicKey), pk) {
		t.Fatal("key material")
	}
	if keygen, err := exec.LookPath("ssh-keygen"); err == nil {
		f := filepath.Join(t.TempDir(), "k")
		write(t, f, string(priv), 0o600)
		out, err := exec.Command(keygen, "-y", "-f", f).Output()
		if err != nil {
			t.Fatalf("ssh-keygen -y: %v", err)
		}
		got := strings.Fields(string(out))
		if len(got) < 2 || got[1] != fields[1] {
			t.Fatalf("ssh-keygen derived %q, want %q", out, fields[1])
		}
	}
}
