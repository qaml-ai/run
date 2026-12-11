package sandbox

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/model"
)

type mockContainerState struct {
	exists       bool
	running      bool
	paused       bool
	dead         bool
	createSpec   containerCreateRequest
	createCount  int
	startCount   int
	inspectCount int
	deleteCount  int
}

type mockExecRecord struct {
	container string
	cmd       []string
	env       []string
	workdir   string
	user      string
	exitCode  int
	running   bool
	pollsLeft int
}

type mockDockerEngine struct {
	mu            sync.Mutex
	containers    map[string]*mockContainerState
	execs         map[string]*mockExecRecord
	execSeq       atomic.Int64
	images        map[string]bool
	pullCount     int
	pullError     string
	conflictRace  bool // simulate 409 on create after 404 inspect
	conflictRun   bool // whether racing container is already running
	execHandler   func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request)
	oversizedResp bool
	requests      []string
}

func newMockDockerEngine() *mockDockerEngine {
	return &mockDockerEngine{
		containers: make(map[string]*mockContainerState),
		execs:      make(map[string]*mockExecRecord),
		images:     map[string]bool{defaultContainerImage: true},
	}
}

func encodeStdcopyFrame(streamType byte, payload []byte) []byte {
	var hdr [8]byte
	hdr[0] = streamType
	binary.BigEndian.PutUint32(hdr[4:8], uint32(len(payload)))
	out := make([]byte, 8+len(payload))
	copy(out[:8], hdr[:])
	copy(out[8:], payload)
	return out
}

func (m *mockDockerEngine) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	m.mu.Lock()
	m.requests = append(m.requests, r.Method+" "+r.URL.RequestURI())
	oversized := m.oversizedResp
	m.mu.Unlock()

	if !strings.HasPrefix(r.URL.Path, "/"+dockerAPIVersion+"/") {
		http.Error(w, fmt.Sprintf(`{"message":"expected /%s prefix, got %s"}`, dockerAPIVersion, r.URL.Path), http.StatusBadRequest)
		return
	}
	if oversized {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(bytes.Repeat([]byte("a"), maxControlResponseBytes+128))
		return
	}
	path := strings.TrimPrefix(r.URL.Path, "/"+dockerAPIVersion)

	switch {
	case r.Method == http.MethodPost && path == "/images/create":
		fromImg := r.URL.Query().Get("fromImage")
		tag := r.URL.Query().Get("tag")
		ref := fromImg
		if tag != "" && !strings.Contains(fromImg, "@") {
			ref = fromImg + ":" + tag
		}
		m.mu.Lock()
		m.pullCount++
		pullErr := m.pullError
		if pullErr == "" {
			m.images[fromImg] = true
			m.images[ref] = true
		}
		m.mu.Unlock()
		w.WriteHeader(http.StatusOK)
		if pullErr != "" {
			_, _ = fmt.Fprintf(w, "{\"status\":\"Pulling\"}\n{\"error\":%q}\n", pullErr)
			return
		}
		_, _ = w.Write([]byte("{\"status\":\"Downloaded newer image\"}\n"))

	case r.Method == http.MethodPost && path == "/containers/create":
		name := r.URL.Query().Get("name")
		var spec containerCreateRequest
		if err := json.NewDecoder(r.Body).Decode(&spec); err != nil {
			http.Error(w, fmt.Sprintf(`{"message":%q}`, err.Error()), http.StatusBadRequest)
			return
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.conflictRace {
			m.conflictRace = false
			m.containers[name] = &mockContainerState{
				exists:     true,
				running:    m.conflictRun,
				createSpec: spec,
			}
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"message":"Conflict. The container name is already in use"}`))
			return
		}
		if !m.images[spec.Image] {
			w.WriteHeader(http.StatusNotFound)
			_, _ = fmt.Fprintf(w, `{"message":"No such image: %s"}`, spec.Image)
			return
		}
		if cur, ok := m.containers[name]; ok && cur.exists {
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"message":"Conflict. The container name is already in use"}`))
			return
		}
		m.containers[name] = &mockContainerState{
			exists:      true,
			running:     false,
			createSpec:  spec,
			createCount: 1,
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = fmt.Fprintf(w, `{"Id":"cid-%s"}`, name)

	case r.Method == http.MethodGet && strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/json"):
		name := strings.TrimSuffix(strings.TrimPrefix(path, "/containers/"), "/json")
		m.mu.Lock()
		st, ok := m.containers[name]
		if ok {
			st.inspectCount++
		}
		m.mu.Unlock()
		if !ok || !st.exists {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"message":"No such container"}`))
			return
		}
		statusStr := "created"
		if st.running {
			statusStr = "running"
		}
		if st.paused {
			statusStr = "paused"
		}
		if st.dead {
			statusStr = "dead"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"Id": "cid-" + name,
			"State": map[string]any{
				"Status":  statusStr,
				"Running": st.running,
				"Paused":  st.paused,
				"Dead":    st.dead,
			},
		})

	case r.Method == http.MethodPost && strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/start"):
		name := strings.TrimSuffix(strings.TrimPrefix(path, "/containers/"), "/start")
		m.mu.Lock()
		st, ok := m.containers[name]
		if ok && st.exists {
			st.running = true
			st.startCount++
		}
		m.mu.Unlock()
		if !ok || !st.exists {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusNoContent)

	case r.Method == http.MethodPost && strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/unpause"):
		name := strings.TrimSuffix(strings.TrimPrefix(path, "/containers/"), "/unpause")
		m.mu.Lock()
		st, ok := m.containers[name]
		if ok && st.exists {
			st.paused = false
			st.running = true
		}
		m.mu.Unlock()
		if !ok || !st.exists {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusNoContent)

	case r.Method == http.MethodDelete && strings.HasPrefix(path, "/containers/"):
		name := strings.TrimPrefix(path, "/containers/")
		m.mu.Lock()
		st, ok := m.containers[name]
		if ok && st.exists {
			st.exists = false
			st.running = false
			st.deleteCount++
		}
		m.mu.Unlock()
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"message":"No such container"}`))
			return
		}
		w.WriteHeader(http.StatusNoContent)

	case r.Method == http.MethodPost && strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/exec"):
		name := strings.TrimSuffix(strings.TrimPrefix(path, "/containers/"), "/exec")
		var body struct {
			Cmd        []string `json:"Cmd"`
			Env        []string `json:"Env"`
			WorkingDir string   `json:"WorkingDir"`
			User       string   `json:"User"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		id := fmt.Sprintf("exec-%d", m.execSeq.Add(1))
		m.mu.Lock()
		m.execs[id] = &mockExecRecord{
			container: name,
			cmd:       body.Cmd,
			env:       body.Env,
			workdir:   body.WorkingDir,
			user:      body.User,
		}
		m.mu.Unlock()
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]string{"Id": id})

	case r.Method == http.MethodPost && strings.HasPrefix(path, "/exec/") && strings.HasSuffix(path, "/start"):
		id := strings.TrimSuffix(strings.TrimPrefix(path, "/exec/"), "/start")
		m.mu.Lock()
		rec := m.execs[id]
		fn := m.execHandler
		m.mu.Unlock()
		if rec == nil {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if fn != nil {
			fn(rec, w, r)
			return
		}
		w.Header().Set("Content-Type", "application/vnd.docker.multiplexed-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(1, []byte("ok\n")))

	case r.Method == http.MethodGet && strings.HasPrefix(path, "/exec/") && strings.HasSuffix(path, "/json"):
		id := strings.TrimSuffix(strings.TrimPrefix(path, "/exec/"), "/json")
		m.mu.Lock()
		rec := m.execs[id]
		if rec == nil {
			m.mu.Unlock()
			w.WriteHeader(http.StatusNotFound)
			return
		}
		running := false
		if rec.pollsLeft > 0 {
			rec.pollsLeft--
			running = true
		}
		exitCode := rec.exitCode
		m.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ID":       id,
			"Running":  running,
			"ExitCode": exitCode,
		})

	default:
		w.WriteHeader(http.StatusNotFound)
		_, _ = fmt.Fprintf(w, `{"message":"unhandled path %s"}`, path)
	}
}

func startMockUnixDocker(t *testing.T, handler http.Handler) string {
	t.Helper()
	sockDir, err := os.MkdirTemp("", "crd-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "d.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix %s: %v", sockPath, err)
	}
	srv := &http.Server{Handler: handler}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return "unix://" + sockPath
}

func TestContainerDriverLifecycleAndSecurityDefaults(t *testing.T) {
	ctx := context.Background()
	eng := newMockDockerEngine()
	unixHost := startMockUnixDocker(t, eng)

	wsRoot := t.TempDir()
	drv, err := NewContainerDriver(ContainerOptions{
		Host:          unixHost,
		Runtime:       "runsc",
		Image:         "debian:bookworm-slim",
		MemoryMB:      256,
		CPUs:          0.5,
		PidsLimit:     128,
		WorkspaceRoot: wsRoot,
	})
	if err != nil {
		t.Fatalf("NewContainerDriver: %v", err)
	}

	ag := &model.AgentConfig{
		ID: "ag/security_1",
		Sandbox: &model.SandboxConfig{
			Files: []map[string]string{
				{"path": "seed.txt", "content": "seeded"},
				{"path": "../escape.txt", "content": "nope"},
			},
		},
	}

	if err := drv.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatalf("EnsureWorkspace 1 (create): %v", err)
	}
	name, err := drv.ContainerName(ag.ID)
	if err != nil {
		t.Fatal(err)
	}
	wsDir, err := drv.WorkspaceDir(ag.ID)
	if err != nil {
		t.Fatal(err)
	}

	eng.mu.Lock()
	st := eng.containers[name]
	eng.mu.Unlock()
	if st == nil || !st.running || st.createCount != 1 || st.startCount != 1 {
		t.Fatalf("unexpected container state after create: %+v", st)
	}

	// Verify hardened defaults on container create spec.
	spec := st.createSpec
	if spec.HostConfig.Runtime != "runsc" {
		t.Fatalf("Runtime = %q, want runsc", spec.HostConfig.Runtime)
	}
	if len(spec.HostConfig.CapDrop) != 1 || spec.HostConfig.CapDrop[0] != "ALL" {
		t.Fatalf("CapDrop = %v, want [ALL]", spec.HostConfig.CapDrop)
	}
	if len(spec.HostConfig.SecurityOpt) != 1 || spec.HostConfig.SecurityOpt[0] != "no-new-privileges" {
		t.Fatalf("SecurityOpt = %v, want [no-new-privileges]", spec.HostConfig.SecurityOpt)
	}
	if spec.HostConfig.Privileged {
		t.Fatal("expected Privileged=false")
	}
	if !spec.HostConfig.ReadonlyRootfs || !strings.Contains(spec.HostConfig.Tmpfs["/tmp"], "nosuid") {
		t.Fatalf("expected ReadonlyRootfs=true with nosuid /tmp tmpfs, got readonly=%v tmpfs=%v", spec.HostConfig.ReadonlyRootfs, spec.HostConfig.Tmpfs)
	}
	if spec.HostConfig.NetworkMode != "none" || !spec.NetworkDisabled {
		t.Fatalf("expected NetworkMode=none and NetworkDisabled=true, got %q / %v", spec.HostConfig.NetworkMode, spec.NetworkDisabled)
	}
	if spec.HostConfig.Memory != 256*1024*1024 || spec.HostConfig.MemorySwap != 256*1024*1024 {
		t.Fatalf("unexpected Memory/MemorySwap: %d / %d", spec.HostConfig.Memory, spec.HostConfig.MemorySwap)
	}
	if spec.HostConfig.NanoCpus != 500_000_000 {
		t.Fatalf("NanoCpus = %d, want 500000000", spec.HostConfig.NanoCpus)
	}
	if spec.HostConfig.PidsLimit == nil || *spec.HostConfig.PidsLimit != 128 {
		t.Fatalf("PidsLimit = %v, want 128", spec.HostConfig.PidsLimit)
	}
	if spec.HostConfig.Init == nil || !*spec.HostConfig.Init {
		t.Fatalf("Init = %v, want true", spec.HostConfig.Init)
	}
	if spec.HostConfig.PidMode != "" || spec.HostConfig.UTSMode != "" || spec.HostConfig.IpcMode != "private" {
		t.Fatalf("unexpected namespace isolation: pid=%q uts=%q ipc=%q", spec.HostConfig.PidMode, spec.HostConfig.UTSMode, spec.HostConfig.IpcMode)
	}
	if len(spec.HostConfig.Binds) != 1 || spec.HostConfig.Binds[0] != wsDir+":/workspace:rw" {
		t.Fatalf("Binds = %v, want [%s:/workspace:rw]", spec.HostConfig.Binds, wsDir)
	}
	if spec.Labels["camelrun.managed"] != "true" || spec.Labels["camelrun.agent"] != ag.ID {
		t.Fatalf("unexpected Labels: %v", spec.Labels)
	}
	if spec.User == "" || spec.User == "0" || spec.User == "0:0" || spec.User == "root" {
		t.Fatalf("expected non-root User, got %q", spec.User)
	}

	// Verify seeded file exists inside host workspace, escape file was ignored.
	gotSeed, err := drv.ReadFile(ctx, ag, "seed.txt")
	if err != nil || string(gotSeed) != "seeded" {
		t.Fatalf("ReadFile(seed.txt) = (%q, %v)", gotSeed, err)
	}
	if _, err := os.Stat(filepath.Join(wsRoot, "escape.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("seed escape.txt must not be created in WorkspaceRoot")
	}

	// Second EnsureWorkspace reuses running container without calling start or create again.
	if err := drv.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatalf("EnsureWorkspace 2 (reuse): %v", err)
	}
	eng.mu.Lock()
	if st.createCount != 1 || st.startCount != 1 {
		eng.mu.Unlock()
		t.Fatalf("expected reuse without recreate/restart, got create=%d start=%d", st.createCount, st.startCount)
	}
	// Simulate stopped container -> EnsureWorkspace restarts it.
	st.running = false
	eng.mu.Unlock()
	if err := drv.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatalf("EnsureWorkspace 3 (start stopped): %v", err)
	}
	eng.mu.Lock()
	if !st.running || st.startCount != 2 {
		eng.mu.Unlock()
		t.Fatalf("expected stopped container to be started, running=%v startCount=%d", st.running, st.startCount)
	}
	eng.mu.Unlock()

	// Destroy and second idempotent Destroy (404).
	if err := drv.Destroy(ctx, ag.ID); err != nil {
		t.Fatalf("Destroy 1: %v", err)
	}
	if _, err := os.Stat(wsDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected host workspace dir to be removed on Destroy")
	}
	if err := drv.Destroy(ctx, ag.ID); err != nil {
		t.Fatalf("Destroy 2 (idempotent 404): %v", err)
	}
}

func TestContainerDriverTCPConflictRacePullAndRuntimes(t *testing.T) {
	ctx := context.Background()
	eng := newMockDockerEngine()
	srv := httptest.NewServer(eng)
	defer srv.Close()

	// Test tcp:// scheme AND kata runtime AND bridge network AND 409 conflict race + image pull.
	tcpHost := "tcp://" + strings.TrimPrefix(srv.URL, "http://")
	drv, err := NewContainerDriver(ContainerOptions{
		Host:          tcpHost,
		Runtime:       "kata",
		Image:         "ghcr.io/camelai/sandbox:v1",
		Network:       "bridge",
		WorkspaceRoot: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewContainerDriver tcp: %v", err)
	}

	// 1. Missing image triggers pull (POST /v1.44/images/create) then create+start.
	ag1 := &model.AgentConfig{ID: "ag_pull_1"}
	if err := drv.EnsureWorkspace(ctx, ag1); err != nil {
		t.Fatalf("EnsureWorkspace with pull: %v", err)
	}
	name1, _ := drv.ContainerName(ag1.ID)
	eng.mu.Lock()
	pulls := eng.pullCount
	spec1 := eng.containers[name1].createSpec
	eng.mu.Unlock()
	if pulls != 1 {
		t.Fatalf("pullCount = %d, want 1", pulls)
	}
	if spec1.HostConfig.Runtime != "kata" || spec1.HostConfig.NetworkMode != "bridge" || spec1.NetworkDisabled {
		t.Fatalf("unexpected runtime/network spec: runtime=%q net=%q disabled=%v", spec1.HostConfig.Runtime, spec1.HostConfig.NetworkMode, spec1.NetworkDisabled)
	}

	// 2. 409 conflict race when competing creator left container stopped -> re-inspect & start.
	eng.mu.Lock()
	eng.conflictRace = true
	eng.conflictRun = false
	eng.mu.Unlock()
	ag2 := &model.AgentConfig{ID: "ag_race_stopped"}
	if err := drv.EnsureWorkspace(ctx, ag2); err != nil {
		t.Fatalf("EnsureWorkspace 409 stopped race: %v", err)
	}
	name2, _ := drv.ContainerName(ag2.ID)
	eng.mu.Lock()
	if !eng.containers[name2].running || eng.containers[name2].startCount != 1 {
		eng.mu.Unlock()
		t.Fatalf("expected stopped racing container to be started")
	}
	// 3. 409 conflict race when competing creator already started container.
	eng.conflictRace = true
	eng.conflictRun = true
	eng.mu.Unlock()
	ag3 := &model.AgentConfig{ID: "ag_race_running"}
	if err := drv.EnsureWorkspace(ctx, ag3); err != nil {
		t.Fatalf("EnsureWorkspace 409 running race: %v", err)
	}
	name3, _ := drv.ContainerName(ag3.ID)
	eng.mu.Lock()
	if !eng.containers[name3].running || eng.containers[name3].startCount != 0 {
		eng.mu.Unlock()
		t.Fatalf("expected already-running racing container not to be double-started")
	}
	// 4. PullPolicy=never fails cleanly on missing image without pulling.
	eng.pullError = ""
	eng.mu.Unlock()
	drvNoPull, err := NewContainerDriver(ContainerOptions{
		Host:          srv.URL,
		Image:         "missing/image:never",
		PullPolicy:    "never",
		WorkspaceRoot: t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := drvNoPull.EnsureWorkspace(ctx, &model.AgentConfig{ID: "ag_nopull"}); err == nil {
		t.Fatal("expected missing image with PullPolicy=never to fail")
	}

	// 5. Pull NDJSON error surfaces clearly.
	eng.mu.Lock()
	eng.pullError = "manifest unknown"
	eng.mu.Unlock()
	drvBadPull, _ := NewContainerDriver(ContainerOptions{
		Host:          srv.URL,
		Image:         "missing/image:bad",
		WorkspaceRoot: t.TempDir(),
	})
	if err := drvBadPull.EnsureWorkspace(ctx, &model.AgentConfig{ID: "ag_badpull"}); err == nil || !strings.Contains(err.Error(), "manifest unknown") {
		t.Fatalf("expected pull error 'manifest unknown', got %v", err)
	}

	// 6. Bounded control response limit.
	eng.mu.Lock()
	eng.pullError = ""
	eng.oversizedResp = true
	eng.mu.Unlock()
	if err := drv.EnsureWorkspace(ctx, &model.AgentConfig{ID: "ag_oversized"}); err == nil || !strings.Contains(err.Error(), "byte limit") {
		t.Fatalf("expected oversized response to fail with byte limit error, got %v", err)
	}
}

func TestContainerDriverExecStreamTimeoutAndReceipts(t *testing.T) {
	ctx := context.Background()
	eng := newMockDockerEngine()
	unixHost := startMockUnixDocker(t, eng)

	t.Setenv("CAMELRUN_TEST_SERVER_SECRET", "top-secret-never-leak")

	drv, err := NewContainerDriver(ContainerOptions{
		Host:           unixHost,
		WorkspaceRoot:  t.TempDir(),
		MaxOutputBytes: 64,
		ExecGrace:      150 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	ag := &model.AgentConfig{
		ID: "ag_exec_1",
		Sandbox: &model.SandboxConfig{
			Env: map[string]string{
				"AGENT_VAR": "agent-val",
				"SHARED":    "from-agent",
			},
		},
	}
	// Pre-create sub workdir in host workspace.
	if err := drv.WriteFile(ctx, ag, "sub/hello.txt", []byte("hi")); err != nil {
		t.Fatal(err)
	}

	// 1. Interleaved stdout + stderr + empty frame + non-zero exit + Running poll + receipt idempotency.
	var execCalls atomic.Int32
	eng.mu.Lock()
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		execCalls.Add(1)
		rec.exitCode = 7
		rec.pollsLeft = 2
		w.Header().Set("Content-Type", "application/vnd.docker.multiplexed-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(1, []byte("out-1 ")))
		_, _ = w.Write(encodeStdcopyFrame(2, []byte("err-1 ")))
		_, _ = w.Write(encodeStdcopyFrame(1, nil)) // zero-length frame
		_, _ = w.Write(encodeStdcopyFrame(1, []byte("out-2")))
		_, _ = w.Write(encodeStdcopyFrame(3, []byte("err-2")))
	}
	eng.mu.Unlock()

	res1, err := drv.Exec(ctx, ag, ExecRequest{
		Command: "echo test",
		Workdir: "sub",
		Env: map[string]string{
			"SHARED":  "from-req",
			"REQ_VAR": "req-val",
		},
		ExecID: "step_abc_1",
	})
	if err != nil {
		t.Fatalf("Exec 1: %v", err)
	}
	if res1.ExitCode != 7 || res1.Stdout != "out-1 out-2" || res1.Stderr != "err-1 err-2" || res1.Truncated {
		t.Fatalf("unexpected Exec 1 result: %+v", res1)
	}

	// Verify Workdir, User, and Env isolation recorded on the mock exec.
	eng.mu.Lock()
	var lastRec *mockExecRecord
	for _, rec := range eng.execs {
		lastRec = rec
	}
	eng.mu.Unlock()
	if lastRec.workdir != "/workspace/sub" {
		t.Fatalf("exec WorkingDir = %q, want /workspace/sub", lastRec.workdir)
	}
	envJoined := strings.Join(lastRec.env, "\n")
	if strings.Contains(envJoined, "CAMELRUN_TEST_SERVER_SECRET") || strings.Contains(envJoined, "top-secret-never-leak") {
		t.Fatalf("server secret leaked into container exec env: %q", envJoined)
	}
	if !strings.Contains(envJoined, "AGENT_VAR=agent-val") || !strings.Contains(envJoined, "SHARED=from-req") || !strings.Contains(envJoined, "REQ_VAR=req-val") {
		t.Fatalf("expected layered env vars, got: %q", envJoined)
	}

	// Replay with same ExecID must NOT hit engine again, and receipt must NOT be inside wsDir!
	res2, err := drv.Exec(ctx, ag, ExecRequest{
		Command: "echo test",
		Workdir: "sub",
		ExecID:  "step_abc_1",
	})
	if err != nil || res2 != res1 || execCalls.Load() != 1 {
		t.Fatalf("expected ExecID receipt replay without re-running, calls=%d res2=%+v err=%v", execCalls.Load(), res2, err)
	}
	ents, err := drv.ListDir(ctx, ag, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, ent := range ents {
		if strings.Contains(ent.Path, "receipt") {
			t.Fatalf("receipts must live outside bind-mounted workspace, found %+v", ent)
		}
	}

	// 2. Output byte cap & Truncated=true without unbounded buffering.
	eng.mu.Lock()
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		rec.exitCode = 0
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(1, bytes.Repeat([]byte("A"), 256)))
		_, _ = w.Write(encodeStdcopyFrame(2, bytes.Repeat([]byte("B"), 256)))
	}
	eng.mu.Unlock()
	resCap, err := drv.Exec(ctx, ag, ExecRequest{Command: "yes"})
	if err != nil {
		t.Fatalf("Exec output cap: %v", err)
	}
	if !resCap.Truncated || !strings.HasPrefix(resCap.Stdout, strings.Repeat("A", 64)) || !strings.Contains(resCap.Stdout, "truncated") || !strings.HasPrefix(resCap.Stderr, strings.Repeat("B", 64)) {
		t.Fatalf("unexpected capped output: %+v", resCap)
	}

	// 3. Fast explicit exit 124 must NOT be misclassified as a timeout.
	eng.mu.Lock()
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		rec.exitCode = 124
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(1, []byte("fast-124")))
	}
	eng.mu.Unlock()
	resFast124, err := drv.Exec(ctx, ag, ExecRequest{Command: "exit 124", TimeoutSeconds: 2})
	if err != nil || resFast124.ExitCode != 124 || resFast124.Stdout != "fast-124" {
		t.Fatalf("fast exit 124 should not return DeadlineExceeded, got (%+v, %v)", resFast124, err)
	}

	// 4. In-container timeout (elapsed >= timeout - 200ms and exit 124).
	eng.mu.Lock()
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		time.Sleep(950 * time.Millisecond)
		rec.exitCode = 124
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(2, []byte("timed out")))
	}
	eng.mu.Unlock()
	resInTO, err := drv.Exec(ctx, ag, ExecRequest{Command: "sleep 30", TimeoutSeconds: 1})
	if !errors.Is(err, context.DeadlineExceeded) || resInTO.ExitCode != 124 {
		t.Fatalf("expected in-container timeout (124, DeadlineExceeded), got (%+v, %v)", resInTO, err)
	}

	// 5. Daemon stream hang timeout (startCtx deadline exceeded).
	eng.mu.Lock()
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
	}
	eng.mu.Unlock()
	resHangTO, err := drv.Exec(ctx, ag, ExecRequest{Command: "hang", TimeoutSeconds: 1})
	if !errors.Is(err, context.DeadlineExceeded) || resHangTO.ExitCode != 124 {
		t.Fatalf("expected hang timeout (124, DeadlineExceeded), got (%+v, %v)", resHangTO, err)
	}
}

func TestContainerDriverSanitizationAndCollisions(t *testing.T) {
	drv, err := NewContainerDriver(ContainerOptions{WorkspaceRoot: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := drv.ContainerName("   "); err == nil {
		t.Fatal("expected empty agentID to fail")
	}

	pairs := [][2]string{
		{"ag/1", "ag-1"},
		{"Ag_1", "ag_1"},
		{"../evil", "evil"},
		{"agent with spaces", "agent-with-spaces"},
	}
	for _, p := range pairs {
		n1, err1 := drv.ContainerName(p[0])
		n2, err2 := drv.ContainerName(p[1])
		if err1 != nil || err2 != nil {
			t.Fatalf("ContainerName error: %v / %v", err1, err2)
		}
		if n1 == n2 {
			t.Fatalf("collision between %q and %q: both %q", p[0], p[1], n1)
		}
		w1, _ := drv.WorkspaceDir(p[0])
		w2, _ := drv.WorkspaceDir(p[1])
		if w1 == w2 {
			t.Fatalf("workspace dir collision between %q and %q: %q", p[0], p[1], w1)
		}
	}

	longID := strings.Repeat("A/B_c.", 40)
	longName, err := drv.ContainerName(longID)
	if err != nil {
		t.Fatal(err)
	}
	if len(longName) > 64 || !strings.HasPrefix(longName, "camelrun-agent-") {
		t.Fatalf("unexpected long container name (%d chars): %q", len(longName), longName)
	}
	for _, r := range longName {
		if !((r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-') {
			t.Fatalf("invalid char %q in container name %q", r, longName)
		}
	}
	again, _ := drv.ContainerName(longID)
	if again != longName {
		t.Fatalf("container name must be deterministic: %q != %q", again, longName)
	}
}

func TestContainerDriverWorkspaceTraversalAndSymlinks(t *testing.T) {
	ctx := context.Background()
	wsRoot := t.TempDir()
	outsideDir := t.TempDir()
	outsideSecret := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("TOP-SECRET"), 0o644); err != nil {
		t.Fatal(err)
	}

	drv, err := NewContainerDriver(ContainerOptions{WorkspaceRoot: wsRoot})
	if err != nil {
		t.Fatal(err)
	}
	ag := &model.AgentConfig{ID: "ag_symlink_guard"}
	if _, err := drv.ensureHostWorkspace(ag); err != nil {
		t.Fatal(err)
	}
	wsDir, err := drv.WorkspaceDir(ag.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := drv.WriteFile(ctx, ag, "inside/ok.txt", []byte("inside-ok")); err != nil {
		t.Fatal(err)
	}

	// Create symlink attacks inside wsDir:
	// 1) absolute file symlink -> outsideSecret
	if err := os.Symlink(outsideSecret, filepath.Join(wsDir, "abs_file_leak")); err != nil {
		t.Fatal(err)
	}
	// 2) relative file symlink -> ../../.../secret.txt
	relToOutside, err := filepath.Rel(wsDir, outsideSecret)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(relToOutside, filepath.Join(wsDir, "rel_file_leak")); err != nil {
		t.Fatal(err)
	}
	// 3) nested relative symlink inside/nested_leak -> ../../../.../secret.txt
	relNested, err := filepath.Rel(filepath.Join(wsDir, "inside"), outsideSecret)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(relNested, filepath.Join(wsDir, "inside", "nested_leak")); err != nil {
		t.Fatal(err)
	}
	// 4) dangling absolute symlink -> outsideDir/new_outside.txt
	danglingTarget := filepath.Join(outsideDir, "new_outside.txt")
	if err := os.Symlink(danglingTarget, filepath.Join(wsDir, "dangling_abs")); err != nil {
		t.Fatal(err)
	}
	// 5) directory symlink -> outsideDir
	if err := os.Symlink(outsideDir, filepath.Join(wsDir, "dir_leak")); err != nil {
		t.Fatal(err)
	}
	// 6) chained symlink: chain -> inside_dir_link -> outsideDir
	if err := os.Symlink("dir_leak", filepath.Join(wsDir, "chain_leak")); err != nil {
		t.Fatal(err)
	}
	// 7) valid intra-workspace relative symlink should continue working
	if err := os.Symlink("inside/ok.txt", filepath.Join(wsDir, "valid_rel_link")); err != nil {
		t.Fatal(err)
	}

	// Traversal and absolute paths rejected everywhere.
	for _, bad := range []string{"/etc/passwd", "../outside.txt", "inside/../../outside.txt", "a\\..\\b", "bad\x00path"} {
		if _, err := drv.ReadFile(ctx, ag, bad); err == nil {
			t.Fatalf("ReadFile(%q) expected error", bad)
		}
		if err := drv.WriteFile(ctx, ag, bad, []byte("x")); err == nil {
			t.Fatalf("WriteFile(%q) expected error", bad)
		}
		if _, err := drv.ListDir(ctx, ag, bad); err == nil {
			t.Fatalf("ListDir(%q) expected error", bad)
		}
		if _, err := drv.resolveExecWorkdir(wsDir, bad); err == nil {
			t.Fatalf("resolveExecWorkdir(%q) expected error", bad)
		}
	}

	// Symlink escapes rejected on ReadFile, WriteFile, ListDir, and Workdir.
	for _, sym := range []string{"abs_file_leak", "rel_file_leak", "inside/nested_leak", "dir_leak/secret.txt", "chain_leak/secret.txt"} {
		if b, err := drv.ReadFile(ctx, ag, sym); err == nil {
			t.Fatalf("ReadFile(%q) succeeded with %q, expected symlink escape error", sym, b)
		}
	}
	for _, sym := range []string{"abs_file_leak", "dangling_abs", "dir_leak/pwn.txt", "chain_leak/pwn.txt"} {
		if err := drv.WriteFile(ctx, ag, sym, []byte("PWNED")); err == nil {
			t.Fatalf("WriteFile(%q) succeeded, expected symlink escape error", sym)
		}
	}
	if _, err := os.Stat(danglingTarget); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("dangling symlink target %s was created!", danglingTarget)
	}
	if _, err := os.Stat(filepath.Join(outsideDir, "pwn.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("outside dir pwn.txt was created through symlink!")
	}
	if got, _ := os.ReadFile(outsideSecret); string(got) != "TOP-SECRET" {
		t.Fatalf("outside secret was modified: %q", got)
	}

	for _, dirSym := range []string{"dir_leak", "chain_leak"} {
		if _, err := drv.ListDir(ctx, ag, dirSym); err == nil {
			t.Fatalf("ListDir(%q) expected symlink escape error", dirSym)
		}
		if _, err := drv.resolveExecWorkdir(wsDir, dirSym); err == nil {
			t.Fatalf("resolveExecWorkdir(%q) expected symlink escape error", dirSym)
		}
	}

	// Valid intra-workspace symlink remains readable.
	gotOK, err := drv.ReadFile(ctx, ag, "valid_rel_link")
	if err != nil || string(gotOK) != "inside-ok" {
		t.Fatalf("ReadFile(valid_rel_link) = (%q, %v)", gotOK, err)
	}
}

func TestContainerDriverRealDockerSmoke(t *testing.T) {
	if os.Getenv("CAMELRUN_CONTAINER_SMOKE") != "1" {
		t.Skip("set CAMELRUN_CONTAINER_SMOKE=1 to run against local Docker daemon")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	t.Setenv("CAMELRUN_SMOKE_SERVER_SECRET", "must-not-leak-into-container")

	drv, err := NewContainerDriver(ContainerOptions{
		Image:         defaultContainerImage,
		MemoryMB:      256,
		CPUs:          0.5,
		PidsLimit:     64,
		Network:       "none",
		WorkspaceRoot: t.TempDir(),
		PullPolicy:    "if-not-present",
	})
	if err != nil {
		t.Fatalf("NewContainerDriver: %v", err)
	}

	ag := &model.AgentConfig{
		ID: fmt.Sprintf("smoke-%d", time.Now().UnixNano()),
		Sandbox: &model.SandboxConfig{
			Env: map[string]string{"SMOKE_AGENT_VAR": "from-agent"},
		},
	}
	t.Cleanup(func() {
		_ = drv.Destroy(context.Background(), ag.ID)
	})

	if err := drv.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatalf("EnsureWorkspace 1: %v", err)
	}
	if err := drv.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatalf("EnsureWorkspace 2 (idempotent): %v", err)
	}

	// Verify demux, non-root user, readonly rootfs, writable /tmp, and no host secret leak.
	res, err := drv.Exec(ctx, ag, ExecRequest{
		Command: "echo hello-stdout; echo hello-stderr >&2; printf 'UID=%s\\n' \"$(id -u)\"; env; touch /ro-test 2>/dev/null && echo WRITABLE_ROOT || echo READONLY_ROOT; echo tmp-ok > /tmp/smoke && cat /tmp/smoke",
		Env:     map[string]string{"SMOKE_REQ_VAR": "from-req"},
	})
	if err != nil {
		t.Fatalf("Exec hello: %v", err)
	}
	if res.ExitCode != 0 {
		t.Fatalf("Exec hello exit=%d stderr=%q stdout=%q", res.ExitCode, res.Stderr, res.Stdout)
	}
	if !strings.Contains(res.Stdout, "hello-stdout") || !strings.Contains(res.Stderr, "hello-stderr") {
		t.Fatalf("unexpected stdout/stderr demux: stdout=%q stderr=%q", res.Stdout, res.Stderr)
	}
	if strings.Contains(res.Stdout, "UID=0\n") || !strings.Contains(res.Stdout, "UID=") {
		t.Fatalf("expected non-root UID in container, got stdout=%q", res.Stdout)
	}
	if !strings.Contains(res.Stdout, "SMOKE_AGENT_VAR=from-agent") || !strings.Contains(res.Stdout, "SMOKE_REQ_VAR=from-req") {
		t.Fatalf("expected agent/request env vars in container, got stdout=%q", res.Stdout)
	}
	if strings.Contains(res.Stdout, "WRITABLE_ROOT") || !strings.Contains(res.Stdout, "READONLY_ROOT") || !strings.Contains(res.Stdout, "tmp-ok") {
		t.Fatalf("unexpected readonly/tmpfs output: %q", res.Stdout)
	}
	if strings.Contains(res.Stdout, "CAMELRUN_SMOKE_SERVER_SECRET") || strings.Contains(res.Stdout, "must-not-leak") {
		t.Fatalf("server secret leaked into container: %q", res.Stdout)
	}

	// Host WriteFile visible in container; container write readable from host ReadFile & ListDir.
	if err := drv.WriteFile(ctx, ag, "sub/from-host.txt", []byte("host-payload\n")); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	resCat, err := drv.Exec(ctx, ag, ExecRequest{
		Workdir: "sub",
		Command: "cat from-host.txt && printf 'container-payload\\n' > from-container.txt",
	})
	if err != nil || resCat.ExitCode != 0 || strings.TrimSpace(resCat.Stdout) != "host-payload" {
		t.Fatalf("Exec cat/write = (%+v, %v)", resCat, err)
	}
	gotCtr, err := drv.ReadFile(ctx, ag, "sub/from-container.txt")
	if err != nil || strings.TrimSpace(string(gotCtr)) != "container-payload" {
		t.Fatalf("ReadFile(sub/from-container.txt) = (%q, %v)", gotCtr, err)
	}
	ents, err := drv.ListDir(ctx, ag, "sub")
	if err != nil || len(ents) != 2 {
		t.Fatalf("ListDir(sub) = (%+v, %v)", ents, err)
	}

	// Timeout test: kills sleep 30 at 1s, returns 124 + context.DeadlineExceeded, and leaves no stray sleep 30 process.
	resTO, err := drv.Exec(ctx, ag, ExecRequest{
		Command:        "sleep 30",
		TimeoutSeconds: 1,
	})
	if !errors.Is(err, context.DeadlineExceeded) || resTO.ExitCode != 124 {
		t.Fatalf("Exec timeout = (%+v, %v), want ExitCode=124 and DeadlineExceeded", resTO, err)
	}
	resPS, err := drv.Exec(ctx, ag, ExecRequest{
		Command: "for f in /proc/[0-9]*/cmdline; do cmd=$(tr '\\0' ' ' < \"$f\" 2>/dev/null || true); case \"$cmd\" in *'sleep '30*) echo \"$cmd\";; esac; done",
	})
	if err != nil || resPS.ExitCode != 0 || strings.TrimSpace(resPS.Stdout) != "" {
		t.Fatalf("expected sleep 30 to be killed after timeout, ps=%+v err=%v", resPS, err)
	}

	// Destroy and verify container is removed + idempotent second Destroy.
	if err := drv.Destroy(ctx, ag.ID); err != nil {
		t.Fatalf("Destroy 1: %v", err)
	}
	name, _ := drv.ContainerName(ag.ID)
	status, _, _, err := drv.inspectContainer(ctx, name)
	if err != nil || status != http.StatusNotFound {
		t.Fatalf("expected 404 after Destroy, got status=%d err=%v", status, err)
	}
	if err := drv.Destroy(ctx, ag.ID); err != nil {
		t.Fatalf("Destroy 2 (idempotent): %v", err)
	}
}
