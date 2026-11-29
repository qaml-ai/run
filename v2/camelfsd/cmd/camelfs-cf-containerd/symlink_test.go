package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDaemonRepoReadsDoNotFollowSymlinks(t *testing.T) {
	base := t.TempDir()
	workspace := filepath.Join(base, "workspace")
	if err := os.Mkdir(workspace, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(base, "outside"), []byte("private-outside-marker"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "safe"), []byte("safe-marker"), 0o644); err != nil {
		t.Fatal(err)
	}
	for name, target := range map[string]string{"passwd": "/etc/passwd", "outside": "../outside", "ancestor": ".."} {
		if err := os.Symlink(target, filepath.Join(workspace, name)); err != nil {
			t.Fatal(err)
		}
	}
	d := newDaemonServer(base)
	d.sessions["test"] = &vmSession{vmID: "test", mountDir: workspace}
	call := func(handler http.HandlerFunc, body map[string]any) *httptest.ResponseRecorder {
		t.Helper()
		body["vmId"] = "test"
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		out := httptest.NewRecorder()
		handler(out, httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(data)))
		return out
	}
	for _, path := range []string{"passwd", "outside", "ancestor/outside", "../outside"} {
		out := call(d.handleReadFile, map[string]any{"path": path})
		if out.Code != http.StatusBadRequest {
			t.Fatalf("read %s: %d %s", path, out.Code, out.Body)
		}
	}
	out := call(d.handleReadFile, map[string]any{"path": "safe"})
	if out.Code != http.StatusOK || !strings.Contains(out.Body.String(), "safe-marker") {
		t.Fatalf("regular read: %d %s", out.Code, out.Body)
	}
	out = call(d.handleListFiles, map[string]any{"path": "ancestor", "recursive": true})
	if out.Code != http.StatusBadRequest {
		t.Fatalf("list traversed symlink: %d %s", out.Code, out.Body)
	}
	out = call(d.handleGrepFiles, map[string]any{"pattern": "private-outside-marker|root:"})
	if out.Code != http.StatusOK || strings.Contains(out.Body.String(), "private-outside-marker") || strings.Contains(out.Body.String(), "root:") {
		t.Fatalf("grep escaped: %d %s", out.Code, out.Body)
	}
}
