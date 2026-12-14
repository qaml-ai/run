package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTmpEndpoints(t *testing.T) {
	root := t.TempDir()
	sess := &vmSession{sandbox: &sandboxRoot{root: root}}
	dir := filepath.Join(root, "tmp")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if sess.tmpDir() != dir || (&vmSession{}).tmpDir() != "/tmp" {
		t.Fatal("wrong session tmp directory")
	}
	d := newDaemonServer(t.TempDir())
	d.sessions["vm"] = sess
	const token = "test-daemon-control-secret-at-least-32-bytes"
	h := d.handler(token)
	post := func(path, body string, status int, code string) map[string]any {
		t.Helper()
		r := httptest.NewRequest("POST", path, strings.NewReader(body))
		r.Header.Set("X-Camelfs-Daemon-Token", token)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if path == "/tmp_list" && w.Body.Len() > tmpListBytes {
			t.Fatal("exceeded response size limit")
		}
		var result map[string]any
		if w.Code != status || json.Unmarshal(w.Body.Bytes(), &result) != nil {
			t.Fatalf("%s returned %d: %s", path, w.Code, w.Body)
		}
		if code != "" && result["error"].(map[string]any)["code"] != code {
			t.Fatalf("want %s, got %v", code, result)
		}
		return result
	}
	write := func(ops string) {
		t.Helper()
		if post("/tmp_write", `{"vmId":"vm","ops":[`+ops+`]}`, 200, "")["ok"] != true {
			t.Fatal("missing ok")
		}
	}
	write(`{"kind":"put","path":"a/file","base64":"aGVsbG8="}`)
	check := func(path string) {
		t.Helper()
		data, err := os.ReadFile(filepath.Join(dir, path))
		if err != nil || string(data) != "hello" {
			t.Fatalf("%s: %q, %v", path, data, err)
		}
	}
	check("a/file")
	write(`{"kind":"move","from":"a/file","path":"b/file"}`)
	check("b/file")
	post("/tmp_read", `{"vmId":"vm","path":"a/file"}`, 404, "not_found")
	write(`{"kind":"delete","path":"b/file"}`)
	post("/tmp_read", `{"vmId":"vm","path":"b/file"}`, 404, "not_found")
	for _, tc := range []struct{ data, key, want string }{
		{"from shell", "content", "from shell"},
		{"\x00\xff\x01", "base64", "AP8B"},
	} {
		if err := os.WriteFile(filepath.Join(dir, "shell"), []byte(tc.data), 0o644); err != nil {
			t.Fatal(err)
		}
		got := post("/tmp_read", `{"vmId":"vm","path":"shell"}`, 200, "")
		if got[tc.key] != tc.want {
			t.Fatalf("unexpected shell read: %v", got)
		}
	}
	if err := os.Symlink(root, filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "outside"), []byte("safe"), 0o644); err != nil {
		t.Fatal(err)
	}
	post("/tmp_read", `{"vmId":"vm","path":"link/outside"}`, 400, "invalid_request")
	for _, path := range []string{"link", "link/tmp", "../outside", "/tmp"} {
		post("/tmp_list", `{"vmId":"vm","path":"`+path+`"}`, 400, "invalid_request")
	}
	write(`{"kind":"put","path":"b/nested","base64":"aGk="}`)
	list := func(params string, truncated bool) []any {
		t.Helper()
		got := post("/tmp_list", `{"vmId":"vm",`+params+`}`, 200, "")
		if got["truncated"] != truncated {
			t.Fatalf("unexpected truncation: %v", got["truncated"])
		}
		return got["entries"].([]any)
	}
	paths := map[string]string{}
	for _, item := range list(`"path":"","recursive":true`, false) {
		entry := item.(map[string]any)
		paths[entry["path"].(string)] = entry["kind"].(string)
	}
	if paths["shell"] != "file" || paths["b"] != "directory" || paths["b/nested"] != "file" || paths["link"] != "" || paths["link/outside"] != "" {
		t.Fatalf("unexpected tmp listing: %v", paths)
	}
	for _, item := range list(`"path":""`, false) {
		if strings.Contains(item.(map[string]any)["path"].(string), "/") {
			t.Fatal("shallow listing included descendants")
		}
	}
	if entries := list(`"path":"b"`, false); len(entries) != 1 || entries[0].(map[string]any)["path"] != "nested" || entries[0].(map[string]any)["size"] != float64(2) {
		t.Fatalf("unexpected nested listing: %v", entries)
	}
	if entries := list(`"maxEntries":1`, true); len(entries) > 1 {
		t.Fatal("exceeded entry limit")
	}
	// Control characters expand sixfold in JSON.
	for i := 0; i < 800; i++ {
		name := fmt.Sprintf("%d%s", i, strings.Repeat("\x01", 240))
		if err := os.WriteFile(filepath.Join(dir, "b", name), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	list(`"path":"b"`, true)
	for _, op := range []string{
		`{"kind":"put","path":"link/outside"}`, `{"kind":"put","path":"../outside"}`,
		`{"kind":"put","path":"file","base64":"!"}`, `{"kind":"unknown","path":"file"}`,
	} {
		post("/tmp_write", `{"vmId":"vm","ops":[`+op+`]}`, 400, "invalid_request")
	}
	if data, err := os.ReadFile(filepath.Join(root, "outside")); err != nil || string(data) != "safe" {
		t.Fatal("outside file changed")
	}
	for _, path := range []string{"/tmp_read", "/tmp_write", "/tmp_list"} {
		post(path, `{"vmId":"missing"}`, 410, "vm_lost")
		post(path, "{", 400, "invalid_request")
	}
}
