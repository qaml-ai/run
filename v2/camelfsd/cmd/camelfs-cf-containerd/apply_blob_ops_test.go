package main

import (
	"bytes"
	"crypto/rand"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// gatewayServing answers blob reads from blobs (by hash), as the container's blob gateway does; anything else is 404.
func gatewayServing(blobs map[string][]byte, fetched *[]string) blobTransportFunc {
	return func(r *http.Request) (*http.Response, error) {
		hash := strings.TrimPrefix(r.URL.Path, "/objects/")
		*fetched = append(*fetched, hash)
		data, ok := blobs[hash]
		if r.Method != http.MethodGet || r.URL.Host != "camelfs.internal" || !ok {
			return &http.Response{StatusCode: http.StatusNotFound, Body: io.NopCloser(strings.NewReader("not found")), Header: http.Header{}}, nil
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(bytes.NewReader(data)), Header: http.Header{}}, nil
	}
}

// A put naming a blob is written with the bytes the gateway serves for that hash, next to ordinary ops.
func TestApplyBlobOpsWritesTheFetchedBlob(t *testing.T) {
	requireRootFuse(t)
	data := make([]byte, 3<<20+11)
	_, _ = rand.Read(data)
	hash := objectHash(data)
	var fetched []string
	d := newDaemonServer(tenantReachableRoot(t))
	d.containerProcessScope = false
	const vm = "vm_apply_blob"
	if code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}}); code != http.StatusOK {
		t.Fatalf("mount: %d %v", code, out)
	}
	defer daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm})
	d.httpCli = &http.Client{Transport: gatewayServing(map[string][]byte{hash: data}, &fetched)}
	code, out := daemonCall(t, d.handleApplyBlobOps, "/apply_blob_ops", map[string]any{"vmId": vm, "ops": []any{
		map[string]any{"kind": "put", "path": "data/big.bin", "mode": 0o600, "blob": hash, "size": len(data)},
		map[string]any{"kind": "put", "path": "notes.txt", "base64": "aGkK"},
	}})
	if code != http.StatusOK {
		t.Fatalf("apply_blob_ops: %d %v", code, out)
	}
	sess, _ := d.getSession(vm)
	got, err := os.ReadFile(filepath.Join(sess.mountDir, "data/big.bin"))
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("data/big.bin: err=%v equal=%v (%d bytes)", err, bytes.Equal(got, data), len(got))
	}
	if len(fetched) != 1 || fetched[0] != hash {
		t.Fatalf("fetched %v", fetched)
	}
}

// Nothing is applied when a named blob cannot be fetched whole: a missing blob, or one whose size is not the one named.
func TestApplyBlobOpsRefusesBlobsItCannotFetch(t *testing.T) {
	data := []byte("hello blob\n")
	hash := objectHash(data)
	var fetched []string
	d, _ := uploadDaemon(t, gatewayServing(map[string][]byte{hash: data}, &fetched))
	for name, op := range map[string]map[string]any{
		"missing":    {"kind": "put", "path": "a", "blob": strings.Repeat("ab", 32), "size": 3},
		"wrong size": {"kind": "put", "path": "a", "blob": hash, "size": len(data) + 1},
	} {
		code, out := daemonCall(t, d.handleApplyBlobOps, "/apply_blob_ops", map[string]any{"vmId": "vm_up", "ops": []any{op}})
		if code != http.StatusBadGateway || errCode(out) != "blob_fetch_failed" {
			t.Fatalf("%s: %d %v", name, code, out)
		}
	}
	// The old path never takes a blob put (it would write an empty file).
	code, out := daemonCall(t, d.handleApplyOps, "/apply_ops", map[string]any{"vmId": "vm_up", "ops": []any{
		map[string]any{"kind": "put", "path": "a", "blob": hash, "size": len(data)},
	}})
	if code != http.StatusBadRequest {
		t.Fatalf("apply_ops with a blob: %d %v", code, out)
	}
}
