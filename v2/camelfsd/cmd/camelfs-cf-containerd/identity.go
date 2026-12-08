package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Per-machine identity in a restored environment.
//
// An environment's VMs all boot from one snapshot of the build container's root filesystem (environment.go). Files a
// package wrote there to identify the machine are then the same in every VM of the environment: on prod (2026-12-07),
// two VMs of an environment with openssh-server and dbus had the same /etc/machine-id, /var/lib/dbus/machine-id and
// SSH host keys (their postinst scripts create them during the system stage). The bare image has none of these.
// refreshMachineIdentity runs at every daemon start, as root, before any tenant process: each VM boot gets its own.
//
//   - /etc/machine-id: a regular, non-empty file is rewritten with a new random ID (an empty one means "not set" and is
//     left alone; an absent one stays absent, as in the bare image).
//   - /var/lib/dbus/machine-id: a regular file gets the same new ID (a symlink, usually to /etc/machine-id, is kept).
//   - /etc/ssh/ssh_host_*_key: an ed25519 host key is replaced by a new one (with its .pub); a key of another type is
//     removed with its .pub (the daemon runs no image program as root, so there is no ssh-keygen; sshd uses the
//     ed25519 key).
//
// Only regular files are touched (never through a symlink), and each is replaced by a rename in its own directory.

type identityPaths struct {
	MachineID     string
	DbusMachineID string
	SSHDir        string
}

var defaultIdentityPaths = identityPaths{MachineID: "/etc/machine-id", DbusMachineID: "/var/lib/dbus/machine-id", SSHDir: "/etc/ssh"}

// refreshMachineIdentity gives this boot its own machine ID and SSH host keys where the filesystem has them. It
// returns the files it changed or removed.
func refreshMachineIdentity(p identityPaths) ([]string, error) {
	var changed []string
	var errs []error
	id := ""
	if regularNonEmpty(p.MachineID) {
		b := make([]byte, 16)
		if _, err := rand.Read(b); err != nil {
			return nil, err
		}
		id = hex.EncodeToString(b)
		if err := replaceFile(p.MachineID, []byte(id+"\n"), 0o444); err != nil {
			errs = append(errs, err)
		} else {
			changed = append(changed, p.MachineID)
		}
	}
	if fi, err := os.Lstat(p.DbusMachineID); err == nil && fi.Mode().IsRegular() {
		if id == "" {
			b := make([]byte, 16)
			if _, err := rand.Read(b); err != nil {
				return changed, err
			}
			id = hex.EncodeToString(b)
		}
		if err := replaceFile(p.DbusMachineID, []byte(id+"\n"), 0o444); err != nil {
			errs = append(errs, err)
		} else {
			changed = append(changed, p.DbusMachineID)
		}
	}
	keys, _ := filepath.Glob(filepath.Join(p.SSHDir, "ssh_host_*_key"))
	sort.Strings(keys)
	for _, key := range keys {
		fi, err := os.Lstat(key)
		if err != nil || !fi.Mode().IsRegular() {
			continue
		}
		if filepath.Base(key) == "ssh_host_ed25519_key" {
			priv, pub, err := newEd25519HostKey()
			if err == nil {
				err = replaceFile(key, priv, 0o600)
			}
			if err == nil {
				err = replaceFile(key+".pub", pub, 0o644)
			}
			if err != nil {
				errs = append(errs, fmt.Errorf("%s: %w", key, err))
				continue
			}
			changed = append(changed, key)
			continue
		}
		for _, f := range []string{key, key + ".pub"} {
			if err := os.Remove(f); err != nil && !errors.Is(err, fs.ErrNotExist) {
				errs = append(errs, err)
			}
		}
		changed = append(changed, key)
	}
	return changed, errors.Join(errs...)
}

func regularNonEmpty(path string) bool {
	fi, err := os.Lstat(path)
	return err == nil && fi.Mode().IsRegular() && fi.Size() > 0
}

// replaceFile writes data to a new file beside path and renames it over path (replacing a symlink itself, never its
// target).
func replaceFile(path string, data []byte, mode fs.FileMode) error {
	f, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".new-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if err := f.Chmod(mode); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// newEd25519HostKey returns a new ed25519 key as OpenSSH writes it: the private key file (openssh-key-v1, unencrypted)
// and the .pub line.
func newEd25519HostKey() (privFile, pubLine []byte, err error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	const keyType = "ssh-ed25519"
	const comment = "root@camelrun"
	pubBlob := sshString(nil, []byte(keyType))
	pubBlob = sshString(pubBlob, pub)
	check := make([]byte, 4)
	if _, err := rand.Read(check); err != nil {
		return nil, nil, err
	}
	var section []byte
	section = append(section, check...)
	section = append(section, check...)
	section = sshString(section, []byte(keyType))
	section = sshString(section, pub)
	section = sshString(section, priv) // seed || public key, 64 bytes
	section = sshString(section, []byte(comment))
	for i := byte(1); len(section)%8 != 0; i++ {
		section = append(section, i)
	}
	body := []byte("openssh-key-v1\x00")
	body = sshString(body, []byte("none"))
	body = sshString(body, []byte("none"))
	body = sshString(body, nil)
	body = binary.BigEndian.AppendUint32(body, 1)
	body = sshString(body, pubBlob)
	body = sshString(body, section)
	// OpenSSH wraps the base64 at 70 columns; pem.Encode wraps at 64, which ssh accepts as well.
	privFile = pem.EncodeToMemory(&pem.Block{Type: "OPENSSH PRIVATE KEY", Bytes: body})
	pubLine = []byte(keyType + " " + base64.StdEncoding.EncodeToString(pubBlob) + " " + comment + "\n")
	return privFile, pubLine, nil
}

func sshString(b, s []byte) []byte {
	b = binary.BigEndian.AppendUint32(b, uint32(len(s)))
	return append(b, s...)
}

// logIdentityRefresh runs refreshMachineIdentity and logs what it did (only as root: elsewhere the files are not ours).
func logIdentityRefresh(p identityPaths) {
	if os.Geteuid() != 0 {
		return
	}
	changed, err := refreshMachineIdentity(p)
	if len(changed) > 0 {
		fmt.Fprintf(os.Stderr, "{\"event\":\"camelfs_identity_refreshed\",\"files\":%q}\n", strings.Join(changed, ","))
	}
	if err != nil {
		// Not fatal: a VM with a shared machine ID still works; one that cannot boot does not.
		fmt.Fprintf(os.Stderr, "{\"event\":\"camelfs_identity_refresh_failed\",\"error\":%q}\n", err.Error())
	}
}
