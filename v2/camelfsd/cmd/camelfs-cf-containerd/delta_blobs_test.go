package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// workerReadBound is what the Worker reads of one daemon response (EXEC_OUTPUT_LIMITS.daemonResponseBytes).
const workerReadBound = 8 << 20

func rawCall(t *testing.T, h http.HandlerFunc, path string, body any) (int, []byte) {
	t.Helper()
	raw, _ := json.Marshal(body)
	rec := httptest.NewRecorder()
	h(rec, httptest.NewRequest(http.MethodPost, path, strings.NewReader(string(raw))))
	return rec.Code, rec.Body.Bytes()
}

type wirePutT struct {
	Path   string `json:"path"`
	Base64 string `json:"base64"`
	Blob   *struct {
		Size       int64  `json:"size"`
		ObjectHash string `json:"objectHash"`
	} `json:"blob"`
}

type wireDeltaT struct {
	Puts          []wirePutT `json:"puts"`
	DeltaID       string     `json:"deltaId"`
	HasMore       bool       `json:"hasMore"`
	NextAfterPath string     `json:"nextAfterPath"`
}

// A command that leaves a 7 MiB artifact and a full megabyte on each stream: the /exec answer, with its first delta
// chunk, stays under the Worker's read bound, and the artifact comes back byte for byte through /delta_blob.
func TestExecWithALargeArtifactStaysUnderTheWorkersReadBound(t *testing.T) {
	requireRootFuse(t)
	d := newDaemonServer(tenantReachableRoot(t))
	d.containerProcessScope = false
	const vm = "vm_large_artifact"
	if code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}}); code != http.StatusOK {
		t.Fatalf("mount: %d %v", code, out)
	}
	defer daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm})
	sess, _ := d.getSession(vm)

	collect := map[string]any{"maxBytes": 6 << 20, "maxPuts": 400, "blobMinBytes": 1 << 20, "maxBlobBytes": 64 << 20}
	code, body := rawCall(t, d.handleExec, "/exec", map[string]any{
		"vmId":    vm,
		"command": `head -c 7340032 /dev/urandom > artifact.bin && echo small > small.txt && yes stdout-line | head -c 1100000 && yes stderr-line | head -c 1100000 >&2`,
		"collect": collect,
	})
	if code != http.StatusOK {
		t.Fatalf("exec: %d %s", code, truncate(string(body), 300))
	}
	if len(body) >= workerReadBound {
		t.Fatalf("exec answered %d bytes, over the Worker's %d", len(body), workerReadBound)
	}
	var res struct {
		ExitCode        int        `json:"exitCode"`
		StdoutTruncated bool       `json:"stdoutTruncated"`
		Delta           wireDeltaT `json:"delta"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		t.Fatal(err)
	}
	if res.ExitCode != 0 || !res.StdoutTruncated || res.Delta.DeltaID == "" {
		t.Fatalf("exec result: exit=%d truncated=%v deltaId=%q", res.ExitCode, res.StdoutTruncated, res.Delta.DeltaID)
	}
	byPath := map[string]wirePutT{}
	for _, p := range res.Delta.Puts {
		byPath[p.Path] = p
	}
	small, big := byPath["small.txt"], byPath["artifact.bin"]
	if small.Blob != nil || small.Base64 != base64.StdEncoding.EncodeToString([]byte("small\n")) {
		t.Fatalf("small file put: %+v", small)
	}
	if big.Blob == nil || big.Base64 != "" || big.Blob.Size != 7340032 {
		t.Fatalf("large file put: path=%q blob=%+v base64 bytes=%d", big.Path, big.Blob, len(big.Base64))
	}

	// The Worker reads the blob in ranges whose base64 fits its bound.
	var got []byte
	for off := int64(0); off < big.Blob.Size; {
		code, body := rawCall(t, d.handleDeltaBlob, "/delta_blob", map[string]any{
			"vmId": vm, "deltaId": res.Delta.DeltaID, "objectHash": big.Blob.ObjectHash, "offset": off, "length": 5 << 20,
		})
		if code != http.StatusOK || len(body) >= workerReadBound {
			t.Fatalf("delta_blob at %d: %d, %d bytes", off, code, len(body))
		}
		var part struct {
			Base64 string `json:"base64"`
			Size   int64  `json:"size"`
		}
		if err := json.Unmarshal(body, &part); err != nil {
			t.Fatal(err)
		}
		data, err := base64.StdEncoding.DecodeString(part.Base64)
		if err != nil || len(data) == 0 || part.Size != big.Blob.Size {
			t.Fatalf("range at %d: %d bytes, size %d, %v", off, len(data), part.Size, err)
		}
		got = append(got, data...)
		off += int64(len(data))
	}
	want, err := os.ReadFile(filepath.Join(sess.mountDir, "artifact.bin"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) || objectHash(got) != big.Blob.ObjectHash {
		t.Fatalf("reassembled %d bytes, want %d; hash %s, declared %s", len(got), len(want), objectHash(got), big.Blob.ObjectHash)
	}

	// The ack commits the chunk: its blobs go.
	if code, out := daemonCall(t, d.handleAckDelta, "/ack_delta", map[string]any{"vmId": vm, "deltaIds": []string{res.Delta.DeltaID}}); code != http.StatusOK {
		t.Fatalf("ack: %d %v", code, out)
	}
	if code, out := daemonCall(t, d.handleDeltaBlob, "/delta_blob", map[string]any{
		"vmId": vm, "deltaId": res.Delta.DeltaID, "objectHash": big.Blob.ObjectHash, "offset": 0, "length": 1,
	}); code != http.StatusConflict || errCode(out) != "delta_blob_unknown" {
		t.Fatalf("blob after ack: %d %v", code, out)
	}

	// Output that leaves no room for a chunk: the Worker is told to collect it itself.
	code, body = rawCall(t, d.handleExec, "/exec", map[string]any{
		"vmId":    vm,
		"command": `echo again > small.txt; yes stdout-line | head -c 1100000`,
		"collect": map[string]any{"maxBytes": 1 << 20, "maxPuts": 400, "blobMinBytes": 1 << 20, "maxBlobBytes": 64 << 20},
	})
	var deferred struct {
		DeltaDeferred bool            `json:"deltaDeferred"`
		Delta         json.RawMessage `json:"delta"`
	}
	if code != http.StatusOK || json.Unmarshal(body, &deferred) != nil || !deferred.DeltaDeferred || deferred.Delta != nil {
		t.Fatalf("exec with full output: %d deferred=%v delta=%s", code, deferred.DeltaDeferred, truncate(string(deferred.Delta), 80))
	}
}

// A file-tool write after a collect makes the collected path stale: the Worker must not commit it.
func TestCheckDeltaReportsWritesAfterTheCollect(t *testing.T) {
	requireRootFuse(t)
	d := newDaemonServer(tenantReachableRoot(t))
	d.containerProcessScope = false
	const vm = "vm_check_delta"
	if code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": vm, "tree": []any{}}); code != http.StatusOK {
		t.Fatalf("mount: %d %v", code, out)
	}
	defer daemonCall(t, d.handleUnmount, "/unmount", map[string]any{"vmId": vm})
	code, body := rawCall(t, d.handleExec, "/exec", map[string]any{
		"vmId": vm, "command": "echo A > notes.txt; echo other > other.txt", "collect": map[string]any{"maxBytes": 6 << 20},
	})
	var res struct {
		Delta wireDeltaT `json:"delta"`
	}
	if code != http.StatusOK || json.Unmarshal(body, &res) != nil || res.Delta.DeltaID == "" {
		t.Fatalf("exec: %d %s", code, truncate(string(body), 200))
	}
	if code, out := daemonCall(t, d.handleApplyOps, "/apply_ops", map[string]any{"vmId": vm, "ops": []any{
		map[string]any{"kind": "put", "path": "notes.txt", "base64": base64.StdEncoding.EncodeToString([]byte("B\n"))},
	}}); code != http.StatusOK {
		t.Fatalf("apply_ops: %d %v", code, out)
	}
	code, out := daemonCall(t, d.handleCheckDelta, "/check_delta", map[string]any{"vmId": vm, "deltaIds": []string{res.Delta.DeltaID, "dlt_gone"}})
	if code != http.StatusOK {
		t.Fatalf("check_delta: %d %v", code, out)
	}
	stale, _ := json.Marshal(out["stale"])
	unknown, _ := json.Marshal(out["unknown"])
	if string(stale) != `["notes.txt"]` || string(unknown) != `["dlt_gone"]` {
		t.Fatalf("check_delta: stale=%s unknown=%s", stale, unknown)
	}
}

// A head that names a file with descendants cannot be mounted: the mount says so instead of crashing the handler.
func TestMountRefusesATreeWithAFileParent(t *testing.T) {
	requireRootFuse(t)
	d := newDaemonServer(tenantReachableRoot(t))
	d.containerProcessScope = false
	code, out := daemonCall(t, d.handleMount, "/mount", map[string]any{"vmId": "vm_bad_tree", "tree": []any{
		map[string]any{"path": "a", "type": "file", "mode": 0o644, "size": 0, "hash": strings.Repeat("0", 64)},
		map[string]any{"path": "a/b.txt", "type": "file", "mode": 0o644, "size": 0, "hash": strings.Repeat("0", 64)},
	}})
	if code != http.StatusUnprocessableEntity || errCode(out) != "invalid_tree" {
		t.Fatalf("mount of an invalid tree: %d %v", code, out)
	}
	if _, ok := d.getSession("vm_bad_tree"); ok {
		t.Fatal("an invalid tree left a session")
	}
}
