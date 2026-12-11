package sandbox

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/model"
)

func TestFakeDriverAndPathSafety(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	drv, err := NewFakeDriver(tmp, true)
	if err != nil {
		t.Fatal(err)
	}
	ag := &model.AgentConfig{
		ID: "ag_sb1",
		Sandbox: &model.SandboxConfig{
			Env:   map[string]string{"FOO": "bar"},
			Files: []map[string]string{{"path": "seed.txt", "content": "hello-seed"}},
		},
	}

	if err := drv.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatalf("EnsureWorkspace: %v", err)
	}
	gotSeed, err := drv.ReadFile(ctx, ag, "seed.txt")
	if err != nil || string(gotSeed) != "hello-seed" {
		t.Fatalf("ReadFile seed = (%q, %v)", gotSeed, err)
	}

	// Path traversal blocked
	if _, err := drv.ReadFile(ctx, ag, "../../etc/passwd"); err == nil {
		t.Fatal("expected traversal ReadFile to fail")
	}
	if err := drv.WriteFile(ctx, ag, "/abs/path.txt", []byte("x")); err == nil {
		t.Fatal("expected absolute WriteFile to fail")
	}

	// Write + Exec + Idempotent ExecID receipt across restarted FakeDriver instance
	if err := drv.WriteFile(ctx, ag, "sub/hello.txt", []byte("world")); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	entries, err := drv.ListDir(ctx, ag, "sub")
	if err != nil || len(entries) != 1 || entries[0].Path != "sub/hello.txt" {
		t.Fatalf("ListDir = (%+v, %v)", entries, err)
	}

	counterFile := filepath.Join(tmp, "exec-count.txt")
	res1, err := drv.Exec(ctx, ag, ExecRequest{
		AgentID: ag.ID,
		Command: "echo $FOO && echo x >> '" + counterFile + "'",
		ExecID:  "idemp_1",
	})
	if err != nil || res1.ExitCode != 0 || strings.TrimSpace(res1.Stdout) != "bar" {
		t.Fatalf("Exec 1 = (%+v, %v)", res1, err)
	}

	// Restart driver against same dir; ExecID replay should NOT re-run shell command!
	drv2, _ := NewFakeDriver(tmp, true)
	res2, err := drv2.Exec(ctx, ag, ExecRequest{
		AgentID: ag.ID,
		Command: "echo $FOO && echo x >> '" + counterFile + "'",
		ExecID:  "idemp_1",
	})
	if err != nil || res2.Stdout != res1.Stdout {
		t.Fatalf("Exec 2 = (%+v, %v)", res2, err)
	}
	cntRaw, _ := os.ReadFile(counterFile)
	if strings.Count(string(cntRaw), "x") != 1 {
		t.Fatalf("expected ExecID receipt to prevent second run, got %q", cntRaw)
	}

	if err := drv2.Destroy(ctx, ag.ID); err != nil {
		t.Fatalf("Destroy: %v", err)
	}
}

func TestFlySpritesDriverHTTP(t *testing.T) {
	ctx := context.Background()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok_1" {
			w.WriteHeader(401)
			return
		}
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/sprites":
			w.WriteHeader(201)
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/exec"):
			var req map[string]any
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(ExecResult{ExitCode: 0, Stdout: "ok:" + req["command"].(string), DurationMs: 7})
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/fs"):
			_, _ = io.ReadAll(r.Body)
			w.WriteHeader(200)
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/fs"):
			if r.URL.Query().Get("list") == "1" {
				_ = json.NewEncoder(w).Encode(map[string]any{"entries": []FileEntry{{Path: "a.txt", Size: 3}}})
			} else {
				_, _ = w.Write([]byte("abc"))
			}
		case r.Method == http.MethodDelete:
			w.WriteHeader(204)
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	drv := NewFlySpritesDriver(srv.URL, "tok_1", "org_1")
	ag := &model.AgentConfig{ID: "ag_fly1"}
	if err := drv.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatalf("EnsureWorkspace: %v", err)
	}
	if err := drv.WriteFile(ctx, ag, "a.txt", []byte("abc")); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	b, err := drv.ReadFile(ctx, ag, "a.txt")
	if err != nil || string(b) != "abc" {
		t.Fatalf("ReadFile: (%q, %v)", b, err)
	}
	ents, err := drv.ListDir(ctx, ag, "")
	if err != nil || len(ents) != 1 || ents[0].Path != "a.txt" {
		t.Fatalf("ListDir: (%+v, %v)", ents, err)
	}
	er, err := drv.Exec(ctx, ag, ExecRequest{Command: "pwd"})
	if err != nil || er.Stdout != "ok:pwd" || er.DurationMs != 7 {
		t.Fatalf("Exec: (%+v, %v)", er, err)
	}
	if err := drv.Destroy(ctx, ag.ID); err != nil {
		t.Fatalf("Destroy: %v", err)
	}
}

func TestFakeDriverStripsServerEnvironmentSecrets(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	t.Setenv("CAMELRUN_TEST_SECRET_LEAK", "top-secret-value")

	drv, err := NewFakeDriver(tmp, true)
	if err != nil {
		t.Fatal(err)
	}
	ag := &model.AgentConfig{
		ID: "ag_env_iso",
		Sandbox: &model.SandboxConfig{
			Env: map[string]string{"AGENT_OWN_VAR": "agent-ok"},
		},
	}
	res, err := drv.Exec(ctx, ag, ExecRequest{
		AgentID: ag.ID,
		Command: "env",
		Env:     map[string]string{"REQ_VAR": "req-ok"},
	})
	if err != nil {
		t.Fatalf("Exec env: %v", err)
	}
	if strings.Contains(res.Stdout, "CAMELRUN_TEST_SECRET_LEAK") || strings.Contains(res.Stdout, "top-secret-value") {
		t.Fatalf("FakeDriver leaked server environment secret into sandbox command: %q", res.Stdout)
	}
	if !strings.Contains(res.Stdout, "AGENT_OWN_VAR=agent-ok") || !strings.Contains(res.Stdout, "REQ_VAR=req-ok") {
		t.Fatalf("expected agent/request env vars preserved, got: %q", res.Stdout)
	}
}

func TestNewDriverRejectsUnknown(t *testing.T) {
	if _, err := NewDriver(config.Config{SandboxDriver: "unknown-driver"}); err == nil {
		t.Fatal("expected unknown sandbox driver to fail instead of falling back")
	}
	if _, err := NewDriver(config.Config{SandboxDriver: "fake"}); err == nil {
		t.Fatal("expected fake sandbox driver to fail unless AllowDevFakeSandbox is explicitly set")
	}
	if _, err := NewFakeDriver(t.TempDir(), false); err == nil {
		t.Fatal("expected NewFakeDriver(..., false) to refuse initialization")
	}
	if _, err := (&FakeDriver{BaseDir: t.TempDir()}).Exec(context.Background(), &model.AgentConfig{ID: "ag"}, ExecRequest{Command: "echo hi"}); err == nil {
		t.Fatal("expected zero-value FakeDriver.Exec to refuse execution")
	}
	fakeDrv, err := NewDriver(config.Config{SandboxDriver: "fake", AllowDevFakeSandbox: true, SandboxDir: t.TempDir()})
	if err != nil {
		t.Fatalf("expected fake driver with AllowDevFakeSandbox=true to succeed, got %v", err)
	}
	if _, ok := fakeDrv.(*FakeDriver); !ok {
		t.Fatalf("expected *FakeDriver, got %T", fakeDrv)
	}
	drv, err := NewDriver(config.Config{SandboxDriver: ""})
	if err != nil {
		t.Fatalf("default NewDriver: %v", err)
	}
	if _, ok := drv.(*FlySpritesDriver); !ok {
		t.Fatalf("default NewDriver returned %T, want *FlySpritesDriver", drv)
	}
}
