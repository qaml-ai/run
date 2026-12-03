package main

import (
	"bytes"
	"crypto/sha1"
	"crypto/x509"
	"encoding/asn1"
	"encoding/binary"
	"encoding/pem"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// The readiness probe of a container runs as root through the platform, before any tenant
// command. It executes this static binary (`camelfs-cf-containerd ready` or
// `camelfs-cf-containerd install-egress-ca`) rather than a shell or tools from the image.

// egressCAPaths are where the limited-network interception CA comes from and goes.
type egressCAPaths struct {
	Platform string // written by the platform before the container starts
	Install  string // /usr/local/share/ca-certificates, where update-ca-certificates reads it
	CertsDir string // /etc/ssl/certs: the .pem link and the OpenSSL subject-hash link
	Bundle   string // the system bundle tenants' tools read
}

var defaultEgressCAPaths = egressCAPaths{
	Platform: "/etc/cloudflare/certs/cloudflare-containers-ca.crt",
	Install:  "/usr/local/share/ca-certificates/cloudflare-containers-ca.crt",
	CertsDir: "/etc/ssl/certs",
	Bundle:   "/etc/ssl/certs/ca-certificates.crt",
}

const egressCALinkName = "cloudflare-containers-ca.pem"

// installEgressCA adds the platform's interception CA to the system trust store, as
// update-ca-certificates does for one added certificate: the file under
// /usr/local/share/ca-certificates, its /etc/ssl/certs link and subject-hash link, and the
// bundle. A later update-ca-certificates in the sandbox keeps it.
func installEgressCA(p egressCAPaths) error {
	raw, err := os.ReadFile(p.Platform)
	if err != nil {
		return fmt.Errorf("read platform CA: %w", err)
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return fmt.Errorf("platform CA %s is empty", p.Platform)
	}
	block, _ := pem.Decode(raw)
	if block == nil || block.Type != "CERTIFICATE" {
		return fmt.Errorf("platform CA %s is not a PEM certificate", p.Platform)
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return fmt.Errorf("parse platform CA: %w", err)
	}
	hash, err := opensslSubjectHash(cert.RawSubject)
	if err != nil {
		return fmt.Errorf("hash platform CA subject: %w", err)
	}
	if err := writeFileAtomic(p.Install, raw, 0o644); err != nil {
		return fmt.Errorf("install CA: %w", err)
	}
	link := filepath.Join(p.CertsDir, egressCALinkName)
	if err := replaceSymlink(p.Install, link); err != nil {
		return fmt.Errorf("link CA: %w", err)
	}
	if err := linkSubjectHash(p.CertsDir, hash, egressCALinkName); err != nil {
		return fmt.Errorf("link CA subject hash: %w", err)
	}
	bundle, err := os.OpenFile(p.Bundle, os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		return fmt.Errorf("open CA bundle: %w", err)
	}
	_, werr := bundle.Write(append([]byte("\n"), raw...))
	if cerr := bundle.Close(); werr == nil {
		werr = cerr
	}
	if werr != nil {
		return fmt.Errorf("append CA to bundle: %w", werr)
	}
	got, err := os.ReadFile(p.Bundle)
	if err != nil || !bytes.Contains(got, bytes.TrimSpace(raw)) {
		return fmt.Errorf("CA bundle %s does not contain the platform CA after the install", p.Bundle)
	}
	return nil
}

// linkSubjectHash points <hash>.N at target, using the first free N as c_rehash does, or
// keeps an existing link that already points there.
func linkSubjectHash(dir string, hash uint32, target string) error {
	for n := 0; n < 100; n++ {
		name := filepath.Join(dir, fmt.Sprintf("%08x.%d", hash, n))
		cur, err := os.Readlink(name)
		if errors.Is(err, fs.ErrNotExist) {
			return os.Symlink(target, name)
		}
		if err == nil && (cur == target || cur == filepath.Join(dir, target)) {
			return nil
		}
		// Another certificate with the same subject hash, or not a link: try the next N.
	}
	return fmt.Errorf("no free %08x.N link in %s", hash, dir)
}

func replaceSymlink(target, name string) error {
	tmp := name + ".camelfs-tmp"
	_ = os.Remove(tmp)
	if err := os.Symlink(target, tmp); err != nil {
		return err
	}
	return os.Rename(tmp, name)
}

func writeFileAtomic(name string, data []byte, mode os.FileMode) error {
	tmp := name + ".camelfs-tmp"
	_ = os.Remove(tmp)
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	_, werr := f.Write(data)
	if err := f.Chmod(mode); werr == nil {
		werr = err
	}
	if err := f.Close(); werr == nil {
		werr = err
	}
	if werr != nil {
		_ = os.Remove(tmp)
		return werr
	}
	return os.Rename(tmp, name)
}

// opensslSubjectHash is OpenSSL's X509_NAME_hash (`openssl x509 -hash`): the first four
// bytes, little-endian, of the SHA-1 of the name's canonical encoding. The canonical encoding
// is each RDN's SET encoded in DER, concatenated without the outer SEQUENCE, where every
// string value of a canonicalised type becomes a UTF8String with leading and trailing
// whitespace removed, inner whitespace runs collapsed to one space and ASCII lowercased.
func opensslSubjectHash(rawName []byte) (uint32, error) {
	var rdns asn1.RawValue
	rest, err := asn1.Unmarshal(rawName, &rdns)
	if err != nil || len(rest) != 0 || rdns.Tag != asn1.TagSequence || !rdns.IsCompound {
		return 0, fmt.Errorf("name is not a DER SEQUENCE")
	}
	var canon []byte
	for in := rdns.Bytes; len(in) > 0; {
		var set asn1.RawValue
		if in, err = asn1.Unmarshal(in, &set); err != nil || set.Tag != asn1.TagSet {
			return 0, fmt.Errorf("RDN is not a SET")
		}
		var entries [][]byte
		for es := set.Bytes; len(es) > 0; {
			var entry asn1.RawValue
			if es, err = asn1.Unmarshal(es, &entry); err != nil || entry.Tag != asn1.TagSequence {
				return 0, fmt.Errorf("RDN entry is not a SEQUENCE")
			}
			var oid, value asn1.RawValue
			after, err := asn1.Unmarshal(entry.Bytes, &oid)
			if err != nil || oid.Tag != asn1.TagOID {
				return 0, fmt.Errorf("RDN entry has no OID")
			}
			if after, err = asn1.Unmarshal(after, &value); err != nil || len(after) != 0 {
				return 0, fmt.Errorf("RDN entry has no single value")
			}
			v, err := canonicalNameValue(value)
			if err != nil {
				return 0, err
			}
			entries = append(entries, derTLV(0x30, append(append([]byte{}, oid.FullBytes...), v...)))
		}
		// DER orders a SET OF by encoding.
		sort.Slice(entries, func(i, j int) bool { return bytes.Compare(entries[i], entries[j]) < 0 })
		canon = append(canon, derTLV(0x31, bytes.Join(entries, nil))...)
	}
	sum := sha1.Sum(canon)
	return binary.LittleEndian.Uint32(sum[:4]), nil
}

func canonicalNameValue(v asn1.RawValue) ([]byte, error) {
	if v.Class != asn1.ClassUniversal {
		return v.FullBytes, nil
	}
	var s string
	switch v.Tag {
	case asn1.TagUTF8String:
		if !utf8.Valid(v.Bytes) {
			return nil, fmt.Errorf("invalid UTF8String in name")
		}
		s = string(v.Bytes)
	case asn1.TagPrintableString, asn1.TagIA5String, 26 /* VisibleString */ :
		s = string(v.Bytes)
	case asn1.TagT61String: // OpenSSL reads T61String as Latin-1.
		r := make([]rune, len(v.Bytes))
		for i, b := range v.Bytes {
			r[i] = rune(b)
		}
		s = string(r)
	case 30: // BMPString, UCS-2 big-endian
		if len(v.Bytes)%2 != 0 {
			return nil, fmt.Errorf("invalid BMPString in name")
		}
		u := make([]uint16, len(v.Bytes)/2)
		for i := range u {
			u[i] = binary.BigEndian.Uint16(v.Bytes[2*i:])
		}
		s = string(utf16.Decode(u))
	case 28: // UniversalString, UCS-4 big-endian
		if len(v.Bytes)%4 != 0 {
			return nil, fmt.Errorf("invalid UniversalString in name")
		}
		r := make([]rune, len(v.Bytes)/4)
		for i := range r {
			r[i] = rune(binary.BigEndian.Uint32(v.Bytes[4*i:]))
		}
		s = string(r)
	default:
		return v.FullBytes, nil
	}
	return derTLV(asn1.TagUTF8String, canonicalNameString([]byte(s))), nil
}

func isOpenSSLSpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\v' || b == '\f' || b == '\r'
}

func canonicalNameString(in []byte) []byte {
	for len(in) > 0 && isOpenSSLSpace(in[0]) {
		in = in[1:]
	}
	for len(in) > 0 && isOpenSSLSpace(in[len(in)-1]) {
		in = in[:len(in)-1]
	}
	out := make([]byte, 0, len(in))
	for i := 0; i < len(in); {
		switch b := in[i]; {
		case b >= 0x80:
			out = append(out, b)
			i++
		case isOpenSSLSpace(b):
			out = append(out, ' ')
			for i < len(in) && isOpenSSLSpace(in[i]) {
				i++
			}
		default:
			out = append(out, strings.ToLower(string(b))[0])
			i++
		}
	}
	return out
}

func derTLV(tag byte, content []byte) []byte {
	n := len(content)
	var hdr []byte
	switch {
	case n < 0x80:
		hdr = []byte{tag, byte(n)}
	case n < 0x100:
		hdr = []byte{tag, 0x81, byte(n)}
	case n < 0x10000:
		hdr = []byte{tag, 0x82, byte(n >> 8), byte(n)}
	default:
		hdr = []byte{tag, 0x83, byte(n >> 16), byte(n >> 8), byte(n)}
	}
	return append(hdr, content...)
}

// removeEgressCA undoes installEgressCA (no-op when it never ran): the system packages' build container trusts the
// interception CA to reach the Debian mirror, and its snapshot must not carry that trust into VMs that boot from it
// under another network policy (a limited VM's readiness probe installs it again).
func removeEgressCA(p egressCAPaths) error {
	raw, err := os.ReadFile(p.Install)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read installed CA: %w", err)
	}
	cert := bytes.TrimSpace(raw)
	entries, _ := os.ReadDir(p.CertsDir)
	for _, e := range entries {
		name := filepath.Join(p.CertsDir, e.Name())
		if cur, err := os.Readlink(name); err == nil && (cur == egressCALinkName || cur == filepath.Join(p.CertsDir, egressCALinkName) || cur == p.Install) {
			_ = os.Remove(name)
		}
	}
	if bundle, err := os.ReadFile(p.Bundle); err == nil && len(cert) > 0 && bytes.Contains(bundle, cert) {
		next := bytes.ReplaceAll(bundle, append([]byte("\n"), cert...), nil)
		next = bytes.ReplaceAll(next, cert, nil)
		if err := writeFileAtomic(p.Bundle, next, 0o644); err != nil {
			return fmt.Errorf("rewrite CA bundle: %w", err)
		}
	}
	if err := os.Remove(p.Install); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("remove installed CA: %w", err)
	}
	if got, err := os.ReadFile(p.Bundle); err == nil && len(cert) > 0 && bytes.Contains(got, cert) {
		return fmt.Errorf("CA bundle %s still holds the platform CA", p.Bundle)
	}
	return nil
}
