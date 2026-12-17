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
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/model"
)

type mockContainerState struct {
	id           string
	name         string
	exists       bool
	running      bool
	paused       bool
	dead         bool
	createSpec   containerCreateRequest
	extraMounts  []containerMountInfo
	createCount  int
	startCount   int
	inspectCount int
	deleteCount  int
	restartCount int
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
	mu                  sync.Mutex
	containers          map[string]*mockContainerState
	containerSeq        atomic.Int64
	execs               map[string]*mockExecRecord
	execSeq             atomic.Int64
	images              map[string]bool
	pullCount           int
	pullError           string
	conflictRace        bool                    // simulate 409 on create after 404 inspect
	conflictRun         bool                    // whether racing container is already running
	conflictSpec        *containerCreateRequest // optional spec override for 409 racing container
	conflictExtraMounts []containerMountInfo    // optional inspect .Mounts override for 409 racing container
	mountCheckFail      bool
	restartFail         bool
	execInspectFail     bool
	execHandler         func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request)
	killHandler         func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request)
	destroyHook         func(idOrName string)
	oversizedResp       bool
	requests            []string
}

func newMockDockerEngine() *mockDockerEngine {
	return &mockDockerEngine{
		containers: make(map[string]*mockContainerState),
		execs:      make(map[string]*mockExecRecord),
		images:     map[string]bool{defaultContainerImage: true},
	}
}

func (m *mockDockerEngine) findContainerLocked(idOrName string) (string, *mockContainerState) {
	if st, ok := m.containers[idOrName]; ok {
		return idOrName, st
	}
	for name, st := range m.containers {
		if st.id == idOrName {
			return name, st
		}
	}
	return "", nil
}

func buildMockMounts(hc containerHostConfig, extra []containerMountInfo) []containerMountInfo {
	var mounts []containerMountInfo
	for _, b := range hc.Binds {
		src, dst, mode, ok := parseBindSpec(b)
		if !ok {
			continue
		}
		mounts = append(mounts, containerMountInfo{
			Type:        "bind",
			Source:      src,
			Destination: dst,
			Mode:        mode,
			RW:          mode != "ro",
		})
	}
	for _, hm := range hc.Mounts {
		mounts = append(mounts, containerMountInfo{
			Type:        hm.Type,
			Source:      hm.Source,
			Destination: hm.Target,
			RW:          !hm.ReadOnly,
		})
	}
	mounts = append(mounts, extra...)
	return mounts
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
	case r.Method == http.MethodGet && path == "/info":
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"DefaultRuntime":"runc"}`))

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
			raceSpec := spec
			if m.conflictSpec != nil {
				raceSpec = *m.conflictSpec
				m.conflictSpec = nil
			}
			extra := append([]containerMountInfo(nil), m.conflictExtraMounts...)
			m.conflictExtraMounts = nil
			cid := fmt.Sprintf("cid-%d-%s", m.containerSeq.Add(1), name)
			m.containers[name] = &mockContainerState{
				id:          cid,
				name:        name,
				exists:      true,
				running:     m.conflictRun,
				createSpec:  raceSpec,
				extraMounts: extra,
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
		cid := fmt.Sprintf("cid-%d-%s", m.containerSeq.Add(1), name)
		m.containers[name] = &mockContainerState{
			id:          cid,
			name:        name,
			exists:      true,
			running:     false,
			createSpec:  spec,
			createCount: 1,
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = fmt.Fprintf(w, `{"Id":%q}`, cid)

	case r.Method == http.MethodGet && strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/json"):
		idOrName := strings.TrimSuffix(strings.TrimPrefix(path, "/containers/"), "/json")
		m.mu.Lock()
		_, st := m.findContainerLocked(idOrName)
		if st != nil {
			st.inspectCount++
		}
		m.mu.Unlock()
		if st == nil || !st.exists {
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
			"Id": st.id,
			"State": map[string]any{
				"Status":  statusStr,
				"Running": st.running,
				"Paused":  st.paused,
				"Dead":    st.dead,
			},
			"Config": map[string]any{
				"Image":           st.createSpec.Image,
				"User":            st.createSpec.User,
				"Labels":          st.createSpec.Labels,
				"NetworkDisabled": st.createSpec.NetworkDisabled,
			},
			"HostConfig": st.createSpec.HostConfig,
			"Mounts":     buildMockMounts(st.createSpec.HostConfig, st.extraMounts),
		})

	case r.Method == http.MethodPost && strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/start"):
		idOrName := strings.TrimSuffix(strings.TrimPrefix(path, "/containers/"), "/start")
		m.mu.Lock()
		_, st := m.findContainerLocked(idOrName)
		if st != nil && st.exists {
			st.running = true
			st.startCount++
		}
		m.mu.Unlock()
		if st == nil || !st.exists {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusNoContent)

	case r.Method == http.MethodPost && strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/unpause"):
		idOrName := strings.TrimSuffix(strings.TrimPrefix(path, "/containers/"), "/unpause")
		m.mu.Lock()
		_, st := m.findContainerLocked(idOrName)
		if st != nil && st.exists {
			st.paused = false
			st.running = true
		}
		m.mu.Unlock()
		if st == nil || !st.exists {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusNoContent)

	case r.Method == http.MethodPost && strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/restart"):
		idOrName := strings.TrimSuffix(strings.TrimPrefix(path, "/containers/"), "/restart")
		m.mu.Lock()
		if m.restartFail {
			m.mu.Unlock()
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"message":"daemon restart failed"}`))
			return
		}
		_, st := m.findContainerLocked(idOrName)
		if st != nil && st.exists {
			st.restartCount++
			st.running = true
			st.paused = false
			st.dead = false
		}
		m.mu.Unlock()
		if st == nil || !st.exists {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusNoContent)

	case r.Method == http.MethodDelete && strings.HasPrefix(path, "/containers/"):
		idOrName := strings.TrimPrefix(path, "/containers/")
		m.mu.Lock()
		hook := m.destroyHook
		m.mu.Unlock()
		if hook != nil {
			hook(idOrName)
		}
		m.mu.Lock()
		_, st := m.findContainerLocked(idOrName)
		if st != nil && st.exists {
			st.exists = false
			st.running = false
			st.deleteCount++
		}
		m.mu.Unlock()
		if st == nil {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"message":"No such container"}`))
			return
		}
		w.WriteHeader(http.StatusNoContent)

	case r.Method == http.MethodPost && strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/exec"):
		idOrName := strings.TrimSuffix(strings.TrimPrefix(path, "/containers/"), "/exec")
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
			container: idOrName,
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
		killFn := m.killHandler
		mountFail := m.mountCheckFail
		var wsSrc string
		if rec != nil {
			if _, st := m.findContainerLocked(rec.container); st != nil {
				for _, b := range st.createSpec.HostConfig.Binds {
					if src, dst, _, ok := parseBindSpec(b); ok && dst == "/workspace" {
						wsSrc = src
						break
					}
				}
			}
		}
		m.mu.Unlock()
		if rec == nil {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		// Internal mount verification check reads the random marker written to wsDir.
		if len(rec.cmd) >= 5 && rec.cmd[0] == "/bin/sh" && rec.cmd[1] == "-c" && rec.cmd[2] == markerReadScript {
			w.Header().Set("Content-Type", "application/vnd.docker.multiplexed-stream")
			w.WriteHeader(http.StatusOK)
			if mountFail || wsSrc == "" {
				rec.exitCode = 1
				_, _ = w.Write(encodeStdcopyFrame(2, []byte("marker missing\n")))
				return
			}
			markerRel := strings.TrimPrefix(rec.cmd[4], "/workspace/")
			raw, readErr := os.ReadFile(filepath.Join(wsSrc, markerRel))
			if readErr != nil {
				rec.exitCode = 1
				_, _ = w.Write(encodeStdcopyFrame(2, []byte(readErr.Error())))
				return
			}
			rec.exitCode = 0
			_, _ = w.Write(encodeStdcopyFrame(1, raw))
			return
		}
		// Internal PGID kill exec.
		if len(rec.cmd) >= 5 && rec.cmd[0] == "/bin/sh" && rec.cmd[1] == "-c" && rec.cmd[2] == killPGIDScript {
			if killFn != nil {
				killFn(rec, w, r)
				return
			}
			rec.exitCode = 0
			w.Header().Set("Content-Type", "application/vnd.docker.multiplexed-stream")
			w.WriteHeader(http.StatusOK)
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
		if m.execInspectFail && len(rec.cmd) >= 3 && rec.cmd[2] == execLauncherScript {
			m.mu.Unlock()
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"message":"exec inspect unavailable"}`))
			return
		}
		running := rec.running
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
		Host:            tcpHost,
		Runtime:         "kata",
		Image:           "ghcr.io/camelai/sandbox:v1",
		Network:         "bridge",
		WorkspaceRoot:   t.TempDir(),
		SharedWorkspace: true,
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
		Host:            srv.URL,
		Image:           "missing/image:never",
		PullPolicy:      "never",
		WorkspaceRoot:   t.TempDir(),
		SharedWorkspace: true,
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
		Host:            srv.URL,
		Image:           "missing/image:bad",
		WorkspaceRoot:   t.TempDir(),
		SharedWorkspace: true,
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
		_, _ = w.Write(encodeStdcopyFrame(2, []byte("err-2")))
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

	// Verify Workdir, User, container ID target, and Env isolation recorded on the mock exec.
	name, _ := drv.ContainerName(ag.ID)
	eng.mu.Lock()
	wantCID := eng.containers[name].id
	var lastRec *mockExecRecord
	for _, rec := range eng.execs {
		if len(rec.cmd) >= 5 && rec.cmd[2] == execLauncherScript {
			lastRec = rec
		}
	}
	eng.mu.Unlock()
	if lastRec == nil || lastRec.container != wantCID {
		t.Fatalf("expected exec on verified container ID %q, got %+v", wantCID, lastRec)
	}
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

	// 4. Out-of-band timeout kills captured PGID using clean env and confirms Running=false (no restart).
	var killedPGID string
	var killEnv []string
	var killTarget string
	eng.mu.Lock()
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		nonce := rec.cmd[4]
		rec.running = true
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(1, []byte(pgidSentinelPrefix+nonce+":4321\npartial-out")))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
	}
	eng.killHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		killedPGID = rec.cmd[4]
		killEnv = append([]string(nil), rec.env...)
		killTarget = rec.container
		eng.mu.Lock()
		for _, er := range eng.execs {
			if len(er.cmd) >= 3 && er.cmd[2] == execLauncherScript {
				er.running = false
			}
		}
		eng.mu.Unlock()
		rec.exitCode = 0
		w.WriteHeader(http.StatusOK)
	}
	eng.mu.Unlock()
	resHangTO, err := drv.Exec(ctx, ag, ExecRequest{
		Command:        "hang",
		TimeoutSeconds: 1,
		Env:            map[string]string{"PATH": "/evil", "AGENT_SECRET": "do-not-pass-to-kill"},
	})
	if !errors.Is(err, context.DeadlineExceeded) || resHangTO.ExitCode != 124 || resHangTO.Stdout != "partial-out" {
		t.Fatalf("expected out-of-band timeout (124, DeadlineExceeded, partial-out), got (%+v, %v)", resHangTO, err)
	}
	if killedPGID != "4321" || killTarget != wantCID {
		t.Fatalf("expected kill exec on container ID %q for pgid 4321, got target=%q pgid=%q", wantCID, killTarget, killedPGID)
	}
	killEnvJoined := strings.Join(killEnv, "\n")
	if strings.Contains(killEnvJoined, "/evil") || strings.Contains(killEnvJoined, "AGENT_SECRET") || strings.Contains(killEnvJoined, "AGENT_VAR") {
		t.Fatalf("kill exec leaked agent/req env: %q", killEnvJoined)
	}
	eng.mu.Lock()
	restartsAfterCleanKill := eng.containers[name].restartCount
	eng.mu.Unlock()
	if restartsAfterCleanKill != 0 {
		t.Fatalf("expected 0 container restarts when PGID kill confirmed Running=false, got %d", restartsAfterCleanKill)
	}

	// 5. Out-of-band ctx cancellation triggers PGID kill and returns context.Canceled.
	killedPGID = ""
	cancelCtx, cancelFn := context.WithCancel(ctx)
	eng.mu.Lock()
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		nonce := rec.cmd[4]
		rec.running = true
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(1, []byte(pgidSentinelPrefix+nonce+":5566\n")))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		go func() {
			time.Sleep(50 * time.Millisecond)
			cancelFn()
		}()
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
	}
	eng.mu.Unlock()
	_, errCancel := drv.Exec(cancelCtx, ag, ExecRequest{Command: "sleep 30", TimeoutSeconds: 10})
	if !errors.Is(errCancel, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", errCancel)
	}
	if killedPGID != "5566" {
		t.Fatalf("expected kill exec for pgid 5566 on ctx cancel, got %q", killedPGID)
	}

	// 6. Failed termination confirmation (Running stays true) falls back to container restart.
	eng.mu.Lock()
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		nonce := rec.cmd[4]
		rec.running = true
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(1, []byte(pgidSentinelPrefix+nonce+":7788\n")))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
	}
	eng.killHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		rec.exitCode = 1 // stubborn survivor
		w.WriteHeader(http.StatusOK)
	}
	eng.mu.Unlock()
	resFallback, errFallback := drv.Exec(ctx, ag, ExecRequest{Command: "stubborn", TimeoutSeconds: 1})
	if !errors.Is(errFallback, context.DeadlineExceeded) || resFallback.ExitCode != 124 {
		t.Fatalf("expected timeout after restart fallback, got (%+v, %v)", resFallback, errFallback)
	}
	eng.mu.Lock()
	restartsAfterFallback := eng.containers[name].restartCount
	eng.mu.Unlock()
	if restartsAfterFallback != 1 {
		t.Fatalf("expected 1 container restart fallback when kill could not confirm, got %d", restartsAfterFallback)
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

func TestContainerDriverVerifiedReuseAndForeignRefusal(t *testing.T) {
	ctx := context.Background()
	eng := newMockDockerEngine()
	unixHost := startMockUnixDocker(t, eng)
	wsRoot := t.TempDir()

	drv, err := NewContainerDriver(ContainerOptions{
		Host:          unixHost,
		Runtime:       "runc",
		Image:         defaultContainerImage,
		MemoryMB:      256,
		CPUs:          0.5,
		PidsLimit:     64,
		Network:       "none",
		WorkspaceRoot: wsRoot,
	})
	if err != nil {
		t.Fatal(err)
	}

	ag := &model.AgentConfig{ID: "ag_reuse_1"}
	name, _ := drv.ContainerName(ag.ID)
	wsDir, _ := drv.WorkspaceDir(ag.ID)

	// 1. Foreign container (missing labels) is refused on EnsureWorkspace AND Destroy.
	baseSpec := drv.buildCreateSpec(ag, wsDir)
	foreignSpec := baseSpec
	foreignSpec.Labels = map[string]string{"other": "owner"}
	eng.mu.Lock()
	eng.containers[name] = &mockContainerState{
		id:         "cid-foreign-1",
		name:       name,
		exists:     true,
		running:    true,
		createSpec: foreignSpec,
	}
	eng.mu.Unlock()
	if err := os.MkdirAll(wsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, "keep.txt"), []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := drv.EnsureWorkspace(ctx, ag); err == nil || !strings.Contains(err.Error(), "foreign container") {
		t.Fatalf("expected foreign container refusal on EnsureWorkspace, got %v", err)
	}
	if err := drv.Destroy(ctx, ag.ID); err == nil || !strings.Contains(err.Error(), "foreign container") {
		t.Fatalf("expected foreign container refusal on Destroy, got %v", err)
	}
	eng.mu.Lock()
	if !eng.containers[name].exists || eng.containers[name].deleteCount != 0 {
		eng.mu.Unlock()
		t.Fatal("foreign container must not be deleted by Destroy")
	}
	eng.mu.Unlock()
	if _, err := os.Stat(filepath.Join(wsDir, "keep.txt")); err != nil {
		t.Fatalf("workspace must remain untouched when Destroy refuses foreign container: %v", err)
	}

	// 2. Mismatched camelrun.agent label is also refused.
	wrongAgentSpec := baseSpec
	wrongAgentSpec.Labels = map[string]string{"camelrun.managed": "true", "camelrun.agent": "someone-else"}
	eng.mu.Lock()
	eng.containers[name].createSpec = wrongAgentSpec
	eng.mu.Unlock()
	if err := drv.EnsureWorkspace(ctx, ag); err == nil || !strings.Contains(err.Error(), "foreign container") {
		t.Fatalf("expected mismatched camelrun.agent refusal, got %v", err)
	}

	// 3. Owned container with stale security config (NetworkMode=bridge vs none) is force-removed by ID and recreated.
	staleSpec := baseSpec
	staleSpec.NetworkDisabled = false
	staleSpec.HostConfig.NetworkMode = "bridge"
	eng.mu.Lock()
	eng.containers[name] = &mockContainerState{
		id:         "cid-stale-1",
		name:       name,
		exists:     true,
		running:    true,
		createSpec: staleSpec,
	}
	eng.mu.Unlock()

	if err := drv.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatalf("EnsureWorkspace stale recreate: %v", err)
	}
	eng.mu.Lock()
	cur := eng.containers[name]
	reqs := append([]string(nil), eng.requests...)
	eng.mu.Unlock()
	if cur == nil || !cur.exists || cur.id == "cid-stale-1" {
		t.Fatalf("expected stale container cid-stale-1 to be replaced, got %+v", cur)
	}
	if cur.createSpec.HostConfig.NetworkMode != "none" || !cur.createSpec.NetworkDisabled {
		t.Fatalf("recreated container missing NetworkMode=none: %+v", cur.createSpec)
	}
	deletedByID := false
	for _, r := range reqs {
		if strings.HasPrefix(r, "DELETE /"+dockerAPIVersion+"/containers/cid-stale-1?") {
			deletedByID = true
		}
	}
	if !deletedByID {
		t.Fatalf("expected stale container removal by verified ID cid-stale-1, requests=%v", reqs)
	}

	// 4. 409 race path: foreign racing container refused; stale owned racing container replaced.
	agForeignRace := &model.AgentConfig{ID: "ag_race_foreign"}
	wsRaceForeign, _ := drv.WorkspaceDir(agForeignRace.ID)
	badRaceSpec := drv.buildCreateSpec(agForeignRace, wsRaceForeign)
	badRaceSpec.Labels = nil
	eng.mu.Lock()
	eng.conflictRace = true
	eng.conflictRun = true
	eng.conflictSpec = &badRaceSpec
	eng.mu.Unlock()
	if err := drv.EnsureWorkspace(ctx, agForeignRace); err == nil || !strings.Contains(err.Error(), "foreign container") {
		t.Fatalf("expected 409 foreign container refusal, got %v", err)
	}

	agStaleRace := &model.AgentConfig{ID: "ag_race_stale"}
	wsRaceStale, _ := drv.WorkspaceDir(agStaleRace.ID)
	staleRaceSpec := drv.buildCreateSpec(agStaleRace, wsRaceStale)
	staleRaceSpec.HostConfig.Memory = 1024 * 1024 * 1024 // stale memory limit
	eng.mu.Lock()
	eng.conflictRace = true
	eng.conflictRun = true
	eng.conflictSpec = &staleRaceSpec
	eng.mu.Unlock()
	if err := drv.EnsureWorkspace(ctx, agStaleRace); err != nil {
		t.Fatalf("expected 409 stale container to be replaced cleanly, got %v", err)
	}
	nameRaceStale, _ := drv.ContainerName(agStaleRace.ID)
	eng.mu.Lock()
	stRaceStale := eng.containers[nameRaceStale]
	eng.mu.Unlock()
	if stRaceStale == nil || stRaceStale.createSpec.HostConfig.Memory != 256*1024*1024 {
		t.Fatalf("expected recreated container with 256MB memory after 409 stale replace, got %+v", stRaceStale)
	}
}

func TestContainerDriverFIFOSafeFileOps(t *testing.T) {
	ctx := context.Background()
	wsRoot := t.TempDir()
	drv, err := NewContainerDriver(ContainerOptions{WorkspaceRoot: wsRoot})
	if err != nil {
		t.Fatal(err)
	}
	ag := &model.AgentConfig{ID: "ag_fifo_guard"}
	wsDir, err := drv.ensureHostWorkspace(ag)
	if err != nil {
		t.Fatal(err)
	}

	fifoPath := filepath.Join(wsDir, "agent.fifo")
	if err := syscall.Mkfifo(fifoPath, 0o644); err != nil {
		t.Fatalf("Mkfifo: %v", err)
	}
	if err := os.Symlink("agent.fifo", filepath.Join(wsDir, "fifo_link")); err != nil {
		t.Fatalf("Symlink to fifo: %v", err)
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		if _, err := drv.ReadFile(ctx, ag, "agent.fifo"); err == nil {
			t.Errorf("ReadFile(fifo) expected error")
		}
		if _, err := drv.ReadFile(ctx, ag, "fifo_link"); err == nil {
			t.Errorf("ReadFile(fifo_link) expected error")
		}
		if err := drv.WriteFile(ctx, ag, "agent.fifo", []byte("blocked?")); err == nil {
			t.Errorf("WriteFile(fifo, no reader) expected error")
		}
		if _, err := drv.ListDir(ctx, ag, "agent.fifo"); err == nil {
			t.Errorf("ListDir(fifo) expected error")
		}
		if _, err := drv.resolveExecWorkdir(wsDir, "agent.fifo"); err == nil {
			t.Errorf("resolveExecWorkdir(fifo) expected error")
		}
	}()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("FIFO operations blocked instead of failing immediately with O_NONBLOCK")
	}

	// Even with an active FIFO reader open, WriteFile must reject without blocking or writing bytes.
	readerDone := make(chan int, 1)
	rFd, err := syscall.Open(fifoPath, syscall.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		t.Fatalf("open fifo reader: %v", err)
	}
	defer syscall.Close(rFd)
	if err := drv.WriteFile(ctx, ag, "agent.fifo", []byte("should-not-write")); err == nil {
		t.Fatal("WriteFile(fifo, active reader) expected non-regular file error")
	}
	buf := make([]byte, 32)
	n, _ := syscall.Read(rFd, buf)
	readerDone <- n
	if got := <-readerDone; got > 0 {
		t.Fatalf("WriteFile wrote %d bytes (%q) to FIFO!", got, buf[:got])
	}
}

func TestContainerDriverBoundedListDir(t *testing.T) {
	ctx := context.Background()
	drv, err := NewContainerDriver(ContainerOptions{
		WorkspaceRoot:  t.TempDir(),
		MaxListEntries: 25,
		MaxOutputBytes: 4096,
	})
	if err != nil {
		t.Fatal(err)
	}
	ag := &model.AgentConfig{ID: "ag_listdir_cap"}
	wsDir, err := drv.ensureHostWorkspace(ag)
	if err != nil {
		t.Fatal(err)
	}
	sub := filepath.Join(wsDir, "many")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 40; i++ {
		if err := os.WriteFile(filepath.Join(sub, fmt.Sprintf("f-%03d.txt", i)), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := drv.ListDir(ctx, ag, "many"); !errors.Is(err, ErrDirEntriesLimitExceeded) {
		t.Fatalf("expected ErrDirEntriesLimitExceeded for >MaxListEntries, got %v", err)
	}

	// Byte-budget overflow.
	drvByteCap, err := NewContainerDriver(ContainerOptions{
		WorkspaceRoot:  t.TempDir(),
		MaxListEntries: 1000,
		MaxOutputBytes: 256,
	})
	if err != nil {
		t.Fatal(err)
	}
	agSmall := &model.AgentConfig{ID: "ag_listdir_bytes"}
	for i := 0; i < 10; i++ {
		if err := drvByteCap.WriteFile(ctx, agSmall, fmt.Sprintf("item-%02d.txt", i), []byte("ok")); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := drvByteCap.ListDir(ctx, agSmall, ""); !errors.Is(err, ErrDirEntriesLimitExceeded) {
		t.Fatalf("expected ErrDirEntriesLimitExceeded for output budget overflow, got %v", err)
	}

	// Within limits succeeds and returns sorted entries.
	agOK := &model.AgentConfig{ID: "ag_listdir_ok"}
	for i := 9; i >= 0; i-- {
		if err := drv.WriteFile(ctx, agOK, fmt.Sprintf("ok-%02d.txt", i), []byte("ok")); err != nil {
			t.Fatal(err)
		}
	}
	ents, err := drv.ListDir(ctx, agOK, "")
	if err != nil || len(ents) != 10 || ents[0].Path != "ok-00.txt" || ents[9].Path != "ok-09.txt" {
		t.Fatalf("unexpected sorted ListDir result: (%+v, %v)", ents, err)
	}

	// Filtered marker-prefix names count against the scan limit (MaxListEntries=25).
	agMarkersOnly := &model.AgentConfig{ID: "ag_listdir_markers_only"}
	markerDir, err := drv.ensureHostWorkspace(agMarkersOnly)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 30; i++ {
		if err := os.WriteFile(filepath.Join(markerDir, fmt.Sprintf("%s%03d", mountCheckPrefix, i)), []byte("m"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := drv.ListDir(ctx, agMarkersOnly, ""); !errors.Is(err, ErrDirEntriesLimitExceeded) {
		t.Fatalf("expected ErrDirEntriesLimitExceeded when filtered marker entries exceed MaxListEntries, got %v", err)
	}

	// Combined filtered + regular entries exceeding MaxListEntries also fail closed.
	agMixedOver := &model.AgentConfig{ID: "ag_listdir_mixed_over"}
	mixedOverDir, err := drv.ensureHostWorkspace(agMixedOver)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 20; i++ {
		if err := os.WriteFile(filepath.Join(mixedOverDir, fmt.Sprintf("%s%03d", mountCheckPrefix, i)), []byte("m"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 6; i++ {
		if err := os.WriteFile(filepath.Join(mixedOverDir, fmt.Sprintf("reg-%02d.txt", i)), []byte("r"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := drv.ListDir(ctx, agMixedOver, ""); !errors.Is(err, ErrDirEntriesLimitExceeded) {
		t.Fatalf("expected ErrDirEntriesLimitExceeded when mixed filtered+regular entries exceed MaxListEntries, got %v", err)
	}

	// Combined filtered + regular entries within MaxListEntries return only regular entries.
	agMixedOK := &model.AgentConfig{ID: "ag_listdir_mixed_ok"}
	mixedOKDir, err := drv.ensureHostWorkspace(agMixedOK)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 5; i++ {
		if err := os.WriteFile(filepath.Join(mixedOKDir, fmt.Sprintf("%s%03d", mountCheckPrefix, i)), []byte("m"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(mixedOKDir, fmt.Sprintf("reg-%02d.txt", i)), []byte("r"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mixedEnts, err := drv.ListDir(ctx, agMixedOK, "")
	if err != nil || len(mixedEnts) != 5 {
		t.Fatalf("expected 5 non-marker entries within scan limit, got (%+v, %v)", mixedEnts, err)
	}
}

func TestContainerDriverAtomicExecIDAndPermissions(t *testing.T) {
	ctx := context.Background()
	eng := newMockDockerEngine()
	unixHost := startMockUnixDocker(t, eng)
	wsRoot := t.TempDir()

	drv, err := NewContainerDriver(ContainerOptions{
		Host:          unixHost,
		WorkspaceRoot: wsRoot,
		ExecGrace:     100 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	ag := &model.AgentConfig{ID: "ag_exec_atomic"}

	// 1. Concurrent callers with the same ExecID execute exactly once.
	var execCalls atomic.Int32
	eng.mu.Lock()
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		execCalls.Add(1)
		time.Sleep(40 * time.Millisecond)
		rec.exitCode = 0
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(1, []byte("once\n")))
	}
	eng.mu.Unlock()

	const n = 6
	results := make([]ExecResult, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			results[idx], errs[idx] = drv.Exec(ctx, ag, ExecRequest{Command: "echo once", ExecID: "concurrent-1"})
		}(i)
	}
	wg.Wait()
	if execCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 execution for concurrent ExecID, got %d", execCalls.Load())
	}
	for i := 0; i < n; i++ {
		if errs[i] != nil || results[i].Stdout != "once\n" {
			t.Fatalf("goroutine %d unexpected result: (%+v, %v)", i, results[i], errs[i])
		}
	}

	// Verify receipt dirs 0700 and receipt file 0600.
	receiptBase := filepath.Join(wsRoot, ".camelrun-receipts")
	baseInfo, err := os.Stat(receiptBase)
	if err != nil || baseInfo.Mode().Perm() != 0o700 {
		t.Fatalf("receipts base dir perm = %v, err=%v, want 0700", baseInfo.Mode().Perm(), err)
	}
	rDir, _ := drv.receiptsDir(ag.ID)
	dirInfo, err := os.Stat(rDir)
	if err != nil || dirInfo.Mode().Perm() != 0o700 {
		t.Fatalf("agent receipts dir perm = %v, err=%v, want 0700", dirInfo.Mode().Perm(), err)
	}
	rPath, _ := execReceiptPaths(rDir, "concurrent-1")
	fileInfo, err := os.Stat(rPath)
	if err != nil || fileInfo.Mode().Perm() != 0o600 {
		t.Fatalf("receipt file perm = %v, err=%v, want 0600", fileInfo.Mode().Perm(), err)
	}

	// 2. Existing claim without final receipt fails closed with ErrExecAmbiguous across restarted driver.
	_, cPath := execReceiptPaths(rDir, "crashed-exec")
	if err := os.WriteFile(cPath, []byte(`{"execId":"crashed-exec"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	drv2, err := NewContainerDriver(ContainerOptions{Host: unixHost, WorkspaceRoot: wsRoot})
	if err != nil {
		t.Fatal(err)
	}
	callsBefore := execCalls.Load()
	_, err = drv2.Exec(ctx, ag, ExecRequest{Command: "echo never", ExecID: "crashed-exec"})
	if !errors.Is(err, ErrExecAmbiguous) || !strings.Contains(err.Error(), "previous attempt with this exec id did not complete; not re-running") {
		t.Fatalf("expected ErrExecAmbiguous message, got %v", err)
	}
	if execCalls.Load() != callsBefore {
		t.Fatal("ambiguous ExecID must not re-run")
	}

	// 3. Timed-out keyed Exec leaves claim on disk so retry returns ErrExecAmbiguous.
	eng.mu.Lock()
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		execCalls.Add(1)
		rec.running = true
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
	_, errTO := drv.Exec(ctx, ag, ExecRequest{Command: "sleep 10", ExecID: "timed-out-1", TimeoutSeconds: 1})
	if !errors.Is(errTO, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded, got %v", errTO)
	}
	callsAfterTO := execCalls.Load()
	_, errRetry := drv.Exec(ctx, ag, ExecRequest{Command: "sleep 10", ExecID: "timed-out-1", TimeoutSeconds: 1})
	if !errors.Is(errRetry, ErrExecAmbiguous) || execCalls.Load() != callsAfterTO {
		t.Fatalf("expected retry after timeout to fail closed with ErrExecAmbiguous without re-running, err=%v", errRetry)
	}

	// 4. Receipt persistence error surfaces instead of being silently discarded.
	badReceiptPath, _ := execReceiptPaths(rDir, "persist-fail")
	eng.mu.Lock()
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		// Create a non-empty directory at receiptPath mid-exec so saveExecReceipt's rename fails.
		_ = os.MkdirAll(filepath.Join(badReceiptPath, "nonempty"), 0o700)
		rec.exitCode = 0
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(1, []byte("ran")))
	}
	eng.mu.Unlock()
	if _, err := drv.Exec(ctx, ag, ExecRequest{Command: "echo ran", ExecID: "persist-fail"}); err == nil || !strings.Contains(err.Error(), "persist exec receipt") {
		t.Fatalf("expected receipt persistence error to surface, got %v", err)
	}
	// Retry after persistence error must still fail closed with ErrExecAmbiguous.
	_ = os.RemoveAll(badReceiptPath)
	if _, err := drv.Exec(ctx, ag, ExecRequest{Command: "echo ran", ExecID: "persist-fail"}); !errors.Is(err, ErrExecAmbiguous) {
		t.Fatalf("expected ErrExecAmbiguous after failed receipt write, got %v", err)
	}
}

func TestContainerDriverDestroyEnsureFencing(t *testing.T) {
	ctx := context.Background()
	eng := newMockDockerEngine()
	unixHost := startMockUnixDocker(t, eng)
	drv, err := NewContainerDriver(ContainerOptions{
		Host:          unixHost,
		WorkspaceRoot: t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	ag := &model.AgentConfig{ID: "ag_fenced"}
	if err := drv.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatal(err)
	}

	destroyStarted := make(chan struct{})
	releaseDestroy := make(chan struct{})
	eng.mu.Lock()
	eng.destroyHook = func(_ string) {
		close(destroyStarted)
		<-releaseDestroy
	}
	eng.mu.Unlock()

	destroyDone := make(chan error, 1)
	go func() {
		destroyDone <- drv.Destroy(ctx, ag.ID)
	}()

	<-destroyStarted
	ensureDone := make(chan error, 1)
	go func() {
		ensureDone <- drv.EnsureWorkspace(ctx, ag)
	}()

	// EnsureWorkspace must stay blocked behind Destroy's per-agent lock.
	select {
	case err := <-ensureDone:
		t.Fatalf("EnsureWorkspace proceeded concurrently while Destroy was active (err=%v)", err)
	case <-time.After(80 * time.Millisecond):
	}

	// Unblock Destroy; EnsureWorkspace must then recreate cleanly and keep wsDir intact.
	close(releaseDestroy)
	if err := <-destroyDone; err != nil {
		t.Fatalf("Destroy: %v", err)
	}
	eng.mu.Lock()
	eng.destroyHook = nil
	eng.mu.Unlock()

	if err := <-ensureDone; err != nil {
		t.Fatalf("EnsureWorkspace after Destroy: %v", err)
	}
	if err := drv.WriteFile(ctx, ag, "alive.txt", []byte("ok")); err != nil {
		t.Fatalf("WriteFile after fenced Destroy+Ensure: %v", err)
	}
	got, err := drv.ReadFile(ctx, ag, "alive.txt")
	if err != nil || string(got) != "ok" {
		t.Fatalf("ReadFile after fenced Destroy+Ensure: (%q, %v)", got, err)
	}

	// Concurrent -race stress across EnsureWorkspace, file ops, Exec, and Destroy.
	var stressWG sync.WaitGroup
	for g := 0; g < 4; g++ {
		stressWG.Add(1)
		go func(gid int) {
			defer stressWG.Done()
			for step := 0; step < 8; step++ {
				switch (gid + step) % 5 {
				case 0:
					_ = drv.EnsureWorkspace(ctx, ag)
				case 1:
					_ = drv.WriteFile(ctx, ag, "race.txt", []byte("val"))
				case 2:
					_, _ = drv.ReadFile(ctx, ag, "race.txt")
				case 3:
					_, _ = drv.ListDir(ctx, ag, "")
				case 4:
					if step%4 == 0 {
						_ = drv.Destroy(ctx, ag.ID)
					} else {
						_, _ = drv.Exec(ctx, ag, ExecRequest{Command: "echo hi"})
					}
				}
			}
		}(g)
	}
	stressWG.Wait()
	if err := drv.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatalf("EnsureWorkspace after stress: %v", err)
	}
	if err := drv.Destroy(ctx, ag.ID); err != nil {
		t.Fatalf("Destroy after stress: %v", err)
	}
}

func TestContainerDriverRemoteEngineAndMountMarker(t *testing.T) {
	ctx := context.Background()
	eng := newMockDockerEngine()
	srv := httptest.NewServer(eng)
	defer srv.Close()

	// Remote endpoints rejected without SharedWorkspace=true.
	for _, remoteHost := range []string{"tcp://127.0.0.1:2375", srv.URL, "https://docker.example.com:2376"} {
		if _, err := NewContainerDriver(ContainerOptions{
			Host:          remoteHost,
			WorkspaceRoot: t.TempDir(),
		}); err == nil {
			t.Fatalf("expected remote host %q without SharedWorkspace=true to fail", remoteHost)
		}
	}

	// Accepted with SharedWorkspace=true, and mount marker verification fails when host/container diverge.
	wsRoot := t.TempDir()
	drv, err := NewContainerDriver(ContainerOptions{
		Host:            srv.URL,
		WorkspaceRoot:   wsRoot,
		SharedWorkspace: true,
	})
	if err != nil {
		t.Fatalf("NewContainerDriver with SharedWorkspace=true: %v", err)
	}
	ag := &model.AgentConfig{ID: "ag_remote_marker"}
	eng.mu.Lock()
	eng.mountCheckFail = true
	eng.mu.Unlock()
	if err := drv.EnsureWorkspace(ctx, ag); err == nil || !strings.Contains(err.Error(), "mount verification failed") {
		t.Fatalf("expected mount verification failure, got %v", err)
	}
	// Temporary marker file must be cleaned up even on failure.
	wsDir, _ := drv.WorkspaceDir(ag.ID)
	ents, _ := os.ReadDir(wsDir)
	for _, ent := range ents {
		if strings.HasPrefix(ent.Name(), mountCheckPrefix) {
			t.Fatalf("leftover mount check marker %q after failure", ent.Name())
		}
	}
}

func TestContainerDriverStdcopyStreamType3AndUnknown(t *testing.T) {
	// Type 3 daemon error frame.
	frame := encodeStdcopyFrame(3, []byte("daemon exec attachment error"))
	var out, errBuf bytes.Buffer
	if err := demuxDockerStream(bytes.NewReader(frame), &out, &errBuf); err == nil || !strings.Contains(err.Error(), "container daemon stream error: daemon exec attachment error") {
		t.Fatalf("expected bounded daemon stream error for type 3, got %v", err)
	}

	// Oversized type 3 daemon error is bounded.
	bigFrame := encodeStdcopyFrame(3, bytes.Repeat([]byte("X"), 64*1024))
	errBig := demuxDockerStream(bytes.NewReader(bigFrame), &out, &errBuf)
	if errBig == nil || len(errBig.Error()) > maxDaemonStreamErrBytes+128 || !strings.HasSuffix(errBig.Error(), "...") {
		t.Fatalf("expected bounded truncated daemon stream error, got %v (len=%d)", errBig, len(fmt.Sprint(errBig)))
	}

	// Unknown stream types return error.
	for _, st := range []byte{0, 4, 99} {
		unknown := encodeStdcopyFrame(st, []byte("abc"))
		if err := demuxDockerStream(bytes.NewReader(unknown), &out, &errBuf); err == nil || !strings.Contains(err.Error(), "unknown docker stdcopy stream type") {
			t.Fatalf("stream type %d: expected unknown stream type error, got %v", st, err)
		}
	}
}

func TestContainerDriverSeedAndChownErrors(t *testing.T) {
	ctx := context.Background()
	eng := newMockDockerEngine()
	unixHost := startMockUnixDocker(t, eng)

	// 1. Seed failure propagates error and leaves agent unseeded; succeeding later seeds cleanly.
	drv, err := NewContainerDriver(ContainerOptions{
		Host:          unixHost,
		WorkspaceRoot: t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	ag := &model.AgentConfig{
		ID: "ag_seed_err",
		Sandbox: &model.SandboxConfig{
			Files: []map[string]string{
				{"path": "sub/seed.txt", "content": "hello-seed"},
			},
		},
	}
	wsDir, _ := drv.WorkspaceDir(ag.ID)
	if err := os.MkdirAll(wsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Block "sub" directory creation with a regular file so seed mkdir fails deterministically (even as root).
	blocker := filepath.Join(wsDir, "sub")
	if err := os.WriteFile(blocker, []byte("not-a-dir"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := drv.EnsureWorkspace(ctx, ag); err == nil {
		t.Fatal("expected EnsureWorkspace to propagate seed error")
	}
	if drv.isSeeded(ag.ID) {
		t.Fatal("seeded flag must remain false when seed fails")
	}
	_ = os.Remove(blocker)
	if err := drv.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatalf("EnsureWorkspace after clearing blocker: %v", err)
	}
	if !drv.isSeeded(ag.ID) {
		t.Fatal("expected seeded flag true after successful EnsureWorkspace")
	}
	got, err := drv.ReadFile(ctx, ag, "sub/seed.txt")
	if err != nil || string(got) != "hello-seed" {
		t.Fatalf("ReadFile(sub/seed.txt) = (%q, %v)", got, err)
	}

	// A non-root process can still have CAP_CHOWN. Inject EPERM on every host.
	{
		drvChown, err := NewContainerDriver(ContainerOptions{
			Host:          unixHost,
			WorkspaceRoot: t.TempDir(),
		})
		if err != nil {
			t.Fatal(err)
		}
		drvChown.chownUID = 0
		drvChown.chownGID = 0
		drvChown.chownWorkspace = func(string, int, int) error { return os.ErrPermission }
		agChown := &model.AgentConfig{ID: "ag_chown_err"}
		if err := drvChown.EnsureWorkspace(ctx, agChown); !errors.Is(err, os.ErrPermission) {
			t.Fatal("expected chown error to propagate")
		}
		if drvChown.isSeeded(agChown.ID) {
			t.Fatal("seeded flag must remain false when chown fails")
		}
	}
}

func TestContainerDriverRealDockerSmoke(t *testing.T) {
	if os.Getenv("CAMELRUN_CONTAINER_SMOKE") != "1" {
		t.Skip("set CAMELRUN_CONTAINER_SMOKE=1 to run against local Docker daemon")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	t.Setenv("CAMELRUN_SMOKE_SERVER_SECRET", "must-not-leak-into-container")

	wsRoot := t.TempDir()
	drv, err := NewContainerDriver(ContainerOptions{
		Image:         defaultContainerImage,
		MemoryMB:      256,
		CPUs:          0.5,
		PidsLimit:     64,
		Network:       "none",
		WorkspaceRoot: wsRoot,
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
	name, _ := drv.ContainerName(ag.ID)
	st1, insp1, _, err := drv.inspectContainer(ctx, name)
	if err != nil || st1 != http.StatusOK || insp1.ID == "" {
		t.Fatalf("inspect after EnsureWorkspace 1: status=%d err=%v id=%q", st1, err, insp1.ID)
	}

	if err := drv.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatalf("EnsureWorkspace 2 (idempotent): %v", err)
	}
	st2, insp2, _, err := drv.inspectContainer(ctx, name)
	if err != nil || st2 != http.StatusOK || insp2.ID != insp1.ID {
		t.Fatalf("expected EnsureWorkspace 2 to reuse container ID %q, got %q (status=%d err=%v)", insp1.ID, insp2.ID, st2, err)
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

	// Timeout test with poisoned PATH, trapped TERM, and spawned background child: no survivors!
	resTO, err := drv.Exec(ctx, ag, ExecRequest{
		Command:        "trap '' TERM; (/bin/sleep 60 &) ; /bin/sleep 60",
		Env:            map[string]string{"PATH": "/nonexistent"},
		TimeoutSeconds: 1,
	})
	if !errors.Is(err, context.DeadlineExceeded) || resTO.ExitCode != 124 {
		t.Fatalf("Exec timeout = (%+v, %v), want ExitCode=124 and DeadlineExceeded", resTO, err)
	}
	resPS, err := drv.Exec(ctx, ag, ExecRequest{
		Command: "for f in /proc/[0-9]*/cmdline; do cmd=$(tr '\\0' ' ' < \"$f\" 2>/dev/null || true); case \"$cmd\" in *'sleep '60*) echo \"$cmd\";; esac; done",
	})
	if err != nil || resPS.ExitCode != 0 || strings.TrimSpace(resPS.Stdout) != "" {
		t.Fatalf("expected timed-out process tree (incl. background child) to leave no survivors, ps=%+v err=%v", resPS, err)
	}
	stTO, inspTO, _, err := drv.inspectContainer(ctx, name)
	if err != nil || stTO != http.StatusOK || inspTO.State.StartedAt != insp1.State.StartedAt {
		t.Fatalf("expected PGID kill on timeout without restarting container (before=%q after=%q status=%d err=%v)", insp1.State.StartedAt, inspTO.State.StartedAt, stTO, err)
	}

	// Caller ctx cancellation test with trapped TERM and spawned background child: no survivors!
	cancelCtx, cancelExec := context.WithCancel(ctx)
	go func() {
		time.Sleep(400 * time.Millisecond)
		cancelExec()
	}()
	_, errCancel := drv.Exec(cancelCtx, ag, ExecRequest{
		Command:        "trap '' TERM; (/bin/sleep 60 &) ; /bin/sleep 60",
		TimeoutSeconds: 30,
	})
	if !errors.Is(errCancel, context.Canceled) {
		t.Fatalf("expected context.Canceled on ctx cancel, got %v", errCancel)
	}
	resPSC, err := drv.Exec(ctx, ag, ExecRequest{
		Command: "for f in /proc/[0-9]*/cmdline; do cmd=$(tr '\\0' ' ' < \"$f\" 2>/dev/null || true); case \"$cmd\" in *'sleep '60*) echo \"$cmd\";; esac; done",
	})
	if err != nil || resPSC.ExitCode != 0 || strings.TrimSpace(resPSC.Stdout) != "" {
		t.Fatalf("expected cancelled process tree to leave no survivors, ps=%+v err=%v", resPSC, err)
	}
	stCancel, inspCancel, _, err := drv.inspectContainer(ctx, name)
	if err != nil || stCancel != http.StatusOK || inspCancel.State.StartedAt != insp1.State.StartedAt {
		t.Fatalf("expected PGID kill on ctx cancel without restarting container (before=%q after=%q status=%d err=%v)", insp1.State.StartedAt, inspCancel.State.StartedAt, stCancel, err)
	}

	// Stale config detection on real Docker: changing MemoryMB forces recreate with a new container ID.
	drvUpdated, err := NewContainerDriver(ContainerOptions{
		Image:         defaultContainerImage,
		MemoryMB:      128,
		CPUs:          0.5,
		PidsLimit:     64,
		Network:       "none",
		WorkspaceRoot: wsRoot,
		PullPolicy:    "if-not-present",
	})
	if err != nil {
		t.Fatalf("NewContainerDriver updated: %v", err)
	}
	if err := drvUpdated.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatalf("EnsureWorkspace stale recreate on real Docker: %v", err)
	}
	st3, insp3, _, err := drvUpdated.inspectContainer(ctx, name)
	if err != nil || st3 != http.StatusOK || insp3.ID == "" || insp3.ID == insp1.ID {
		t.Fatalf("expected stale container to be recreated with new ID != %q, got %q (status=%d err=%v)", insp1.ID, insp3.ID, st3, err)
	}

	// Destroy and verify container is removed + idempotent second Destroy.
	if err := drvUpdated.Destroy(ctx, ag.ID); err != nil {
		t.Fatalf("Destroy 1: %v", err)
	}
	status, _, _, err := drvUpdated.inspectContainer(ctx, name)
	if err != nil || status != http.StatusNotFound {
		t.Fatalf("expected 404 after Destroy, got status=%d err=%v", status, err)
	}
	if err := drvUpdated.Destroy(ctx, ag.ID); err != nil {
		t.Fatalf("Destroy 2 (idempotent): %v", err)
	}
}

func TestContainerDriverExecUnknownPGIDAndCleanupFailures(t *testing.T) {
	ctx := context.Background()

	// 1. Direct pgidPrefixFilter check for ":none" vs numeric PGID.
	var filterOut bytes.Buffer
	var pg atomic.Int64
	var est atomic.Bool
	pf := newPGIDPrefixFilter(&filterOut, "n1", &pg, &est)
	if _, err := pf.Write([]byte(pgidSentinelPrefix + "n1:none\nhello\n")); err != nil {
		t.Fatal(err)
	}
	pf.Flush()
	if est.Load() || pg.Load() != 0 || filterOut.String() != "hello\n" {
		t.Fatalf("unexpected filter state on :none: est=%v pg=%d out=%q", est.Load(), pg.Load(), filterOut.String())
	}

	// Verify launcher script emits :none (not $$) when setsid is unavailable, and numeric PGID when setsid establishes a group.
	noSetsidScript := strings.ReplaceAll(execLauncherScript, "/usr/bin/setsid", "/nonexistent/setsid")
	noSetsidScript = strings.ReplaceAll(noSetsidScript, "/bin/setsid", "/nonexistent/setsid")
	outNoSetsid, err := exec.Command("/bin/sh", "-c", noSetsidScript, "_", "n2", "echo payload").CombinedOutput()
	if err != nil {
		t.Fatalf("no-setsid launcher failed: %v (%s)", err, outNoSetsid)
	}
	if string(outNoSetsid) != pgidSentinelPrefix+"n2:none\npayload\n" {
		t.Fatalf("expected :none marker when setsid missing, got %q", string(outNoSetsid))
	}
	if _, err := os.Stat("/usr/bin/setsid"); err == nil {
		outSetsid, err := exec.Command("/bin/sh", "-c", execLauncherScript, "_", "n3", "echo payload").CombinedOutput()
		if err != nil {
			t.Fatalf("setsid launcher failed: %v (%s)", err, outSetsid)
		}
		lines := strings.SplitN(string(outSetsid), "\n", 2)
		if !strings.HasPrefix(lines[0], pgidSentinelPrefix+"n3:") || strings.HasSuffix(lines[0], ":none") || (len(lines) < 2 || lines[1] != "payload\n") {
			t.Fatalf("expected numeric PGID marker under setsid, got %q", string(outSetsid))
		}
	}

	eng := newMockDockerEngine()
	unixHost := startMockUnixDocker(t, eng)
	drv, err := NewContainerDriver(ContainerOptions{
		Host:          unixHost,
		WorkspaceRoot: t.TempDir(),
		ExecGrace:     50 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	ag := &model.AgentConfig{ID: "ag_unknown_pgid"}
	if err := drv.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatal(err)
	}
	name, _ := drv.ContainerName(ag.ID)

	var killCalls atomic.Int32
	eng.mu.Lock()
	eng.killHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		killCalls.Add(1)
		rec.exitCode = 0
		w.WriteHeader(http.StatusOK)
	}
	// 2. Cancel before PGID marker arrives while Docker reports Running=false -> must still restart container!
	cancelCtx, cancelFn := context.WithCancel(ctx)
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		rec.running = false
		w.WriteHeader(http.StatusOK)
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		go func() {
			time.Sleep(25 * time.Millisecond)
			cancelFn()
		}()
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
	}
	eng.mu.Unlock()

	_, errCancel := drv.Exec(cancelCtx, ag, ExecRequest{Command: "sleep 30", TimeoutSeconds: 10})
	if !errors.Is(errCancel, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", errCancel)
	}
	eng.mu.Lock()
	restartsAfterCancel := eng.containers[name].restartCount
	eng.mu.Unlock()
	if killCalls.Load() != 0 || restartsAfterCancel != 1 {
		t.Fatalf("cancel before PGID marker must skip pgid kill and restart container: killCalls=%d restarts=%d", killCalls.Load(), restartsAfterCancel)
	}

	// 3. Timeout when launcher reports :none (setsid unavailable) -> strips marker, skips pgid kill, restarts container.
	eng.mu.Lock()
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		nonce := rec.cmd[4]
		rec.running = false
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(1, []byte(pgidSentinelPrefix+nonce+":none\npartial-out")))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
	}
	eng.mu.Unlock()

	resNone, errNone := drv.Exec(ctx, ag, ExecRequest{Command: "sleep 30", TimeoutSeconds: 1})
	if !errors.Is(errNone, context.DeadlineExceeded) || resNone.ExitCode != 124 || resNone.Stdout != "partial-out" {
		t.Fatalf("expected DeadlineExceeded with ExitCode=124 and stripped marker, got (%+v, %v)", resNone, errNone)
	}
	eng.mu.Lock()
	restartsAfterNone := eng.containers[name].restartCount
	eng.mu.Unlock()
	if killCalls.Load() != 0 || restartsAfterNone != 2 {
		t.Fatalf(":none PGID must skip pgid kill and restart container: killCalls=%d restarts=%d", killCalls.Load(), restartsAfterNone)
	}

	// 4. Restart failure joins with base timeout error via errors.Join.
	eng.mu.Lock()
	eng.restartFail = true
	eng.mu.Unlock()
	_, errJoin := drv.Exec(ctx, ag, ExecRequest{Command: "sleep 30", TimeoutSeconds: 1})
	if !errors.Is(errJoin, context.DeadlineExceeded) || !strings.Contains(errJoin.Error(), "daemon restart failed") {
		t.Fatalf("expected joined DeadlineExceeded + restart error, got %v", errJoin)
	}
	if multi, ok := errJoin.(interface{ Unwrap() []error }); !ok || len(multi.Unwrap()) != 2 {
		t.Fatalf("expected errors.Join multi-unwrap error, got %T (%v)", errJoin, errJoin)
	}
}

func TestContainerDriverExecAmbiguousPostStartCleanup(t *testing.T) {
	ctx := context.Background()
	eng := newMockDockerEngine()
	unixHost := startMockUnixDocker(t, eng)
	drv, err := NewContainerDriver(ContainerOptions{
		Host:          unixHost,
		WorkspaceRoot: t.TempDir(),
		ExecGrace:     50 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	ag := &model.AgentConfig{ID: "ag_ambiguous_post_start"}
	if err := drv.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatal(err)
	}
	name, _ := drv.ContainerName(ag.ID)

	var killedPGID atomic.Value
	eng.mu.Lock()
	eng.killHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		killedPGID.Store(rec.cmd[4])
		eng.mu.Lock()
		for _, er := range eng.execs {
			if len(er.cmd) >= 3 && er.cmd[2] == execLauncherScript {
				er.running = false
			}
		}
		eng.mu.Unlock()
		rec.exitCode = 0
		w.WriteHeader(http.StatusOK)
	}

	// 1. Truncated stream after PGID marker kills PGID cleanly without restart.
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		nonce := rec.cmd[4]
		rec.running = true
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(1, []byte(pgidSentinelPrefix+nonce+":4321\n")))
		var truncated [12]byte
		truncated[0] = 1
		binary.BigEndian.PutUint32(truncated[4:8], 100)
		copy(truncated[8:], "abcd")
		_, _ = w.Write(truncated[:])
	}
	eng.mu.Unlock()

	if _, err := drv.Exec(ctx, ag, ExecRequest{Command: "trunc-after-pgid"}); err == nil {
		t.Fatal("expected error on truncated stream")
	}
	if got, _ := killedPGID.Load().(string); got != "4321" {
		t.Fatalf("expected PGID 4321 kill on truncated stream, got %q", got)
	}
	eng.mu.Lock()
	if eng.containers[name].restartCount != 0 {
		eng.mu.Unlock()
		t.Fatalf("expected 0 restarts when PGID kill succeeded on truncated stream, got %d", eng.containers[name].restartCount)
	}

	// 2. Truncated stream before PGID marker triggers container restart.
	killedPGID.Store("")
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		rec.running = true
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte{1, 0, 0, 0}) // incomplete 8-byte header
	}
	eng.mu.Unlock()

	if _, err := drv.Exec(ctx, ag, ExecRequest{Command: "trunc-before-pgid"}); err == nil {
		t.Fatal("expected error on truncated header")
	}
	eng.mu.Lock()
	restartsAfterTrunc := eng.containers[name].restartCount
	if restartsAfterTrunc != 1 {
		eng.mu.Unlock()
		t.Fatalf("expected 1 restart on truncated stream without PGID, got %d", restartsAfterTrunc)
	}

	// 3. Stream type 3 daemon error after /start triggers container restart.
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		rec.running = true
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(3, []byte("stream attach failure")))
	}
	eng.mu.Unlock()

	errType3 := execErrOnly(drv, ctx, ag, ExecRequest{Command: "type3"})
	if errType3 == nil || !strings.Contains(errType3.Error(), "stream attach failure") {
		t.Fatalf("expected stream type 3 error, got %v", errType3)
	}
	eng.mu.Lock()
	if eng.containers[name].restartCount != 2 {
		eng.mu.Unlock()
		t.Fatalf("expected container restart after type 3 stream error, got %d", eng.containers[name].restartCount)
	}

	// 4. Non-context /exec/{id}/json inspect error triggers cleanup and joins restart failure without misclassifying as DeadlineExceeded.
	eng.execInspectFail = true
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		nonce := rec.cmd[4]
		rec.running = true
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(1, []byte(pgidSentinelPrefix+nonce+":4321\nok\n")))
	}
	eng.mu.Unlock()

	if err := execErrOnly(drv, ctx, ag, ExecRequest{Command: "inspect-500", TimeoutSeconds: 10}); err == nil || !strings.Contains(err.Error(), "exec inspect unavailable") || errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected non-timeout exec inspect error, got %v", err)
	}
	eng.mu.Lock()
	if eng.containers[name].restartCount != 3 {
		eng.mu.Unlock()
		t.Fatalf("expected restart fallback when waitExecStopped fails with 500, got %d", eng.containers[name].restartCount)
	}
	eng.restartFail = true
	eng.mu.Unlock()

	errInspectJoin := execErrOnly(drv, ctx, ag, ExecRequest{Command: "inspect-500-restart-fail", TimeoutSeconds: 10})
	if errInspectJoin == nil || !strings.Contains(errInspectJoin.Error(), "exec inspect unavailable") || !strings.Contains(errInspectJoin.Error(), "daemon restart failed") || errors.Is(errInspectJoin, context.DeadlineExceeded) {
		t.Fatalf("expected joined inspect + restart errors without DeadlineExceeded, got %v", errInspectJoin)
	}

	// 5. Connection drop during /exec/{id}/start (d.client.Do err) triggers cleanup and joins restart failure.
	eng.mu.Lock()
	eng.execInspectFail = false
	eng.restartFail = false
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		if hj, ok := w.(http.Hijacker); ok {
			if conn, _, err := hj.Hijack(); err == nil {
				_ = conn.Close()
			}
		}
	}
	eng.mu.Unlock()

	if err := execErrOnly(drv, ctx, ag, ExecRequest{Command: "drop-conn", TimeoutSeconds: 10}); err == nil {
		t.Fatal("expected transport error on dropped /start connection")
	}
	eng.mu.Lock()
	if eng.containers[name].restartCount != 4 {
		eng.mu.Unlock()
		t.Fatalf("expected container restart on /start transport error, got %d", eng.containers[name].restartCount)
	}
	eng.restartFail = true
	eng.mu.Unlock()

	errDropJoin := execErrOnly(drv, ctx, ag, ExecRequest{Command: "drop-conn-restart-fail", TimeoutSeconds: 10})
	if errDropJoin == nil || !strings.Contains(errDropJoin.Error(), "daemon restart failed") {
		t.Fatalf("expected joined transport + restart error, got %v", errDropJoin)
	}
}

func execErrOnly(d *ContainerDriver, ctx context.Context, ag *model.AgentConfig, req ExecRequest) error {
	_, err := d.Exec(ctx, ag, req)
	return err
}

func TestContainerDriverFullMountVerification(t *testing.T) {
	ctx := context.Background()
	eng := newMockDockerEngine()
	unixHost := startMockUnixDocker(t, eng)
	wsRoot := t.TempDir()

	drv, err := NewContainerDriver(ContainerOptions{
		Host:          unixHost,
		WorkspaceRoot: wsRoot,
	})
	if err != nil {
		t.Fatal(err)
	}

	assertRecreated := func(label string, mutate func(spec *containerCreateRequest, extra *[]containerMountInfo)) {
		t.Helper()
		ag := &model.AgentConfig{ID: "ag_mount_" + label}
		name, _ := drv.ContainerName(ag.ID)
		wsDir, _ := drv.WorkspaceDir(ag.ID)
		spec := drv.buildCreateSpec(ag, wsDir)
		var extra []containerMountInfo
		mutate(&spec, &extra)
		oldID := "cid-bad-" + label

		eng.mu.Lock()
		eng.containers[name] = &mockContainerState{
			id:          oldID,
			name:        name,
			exists:      true,
			running:     true,
			createSpec:  spec,
			extraMounts: extra,
		}
		eng.mu.Unlock()

		if err := drv.EnsureWorkspace(ctx, ag); err != nil {
			t.Fatalf("%s: EnsureWorkspace: %v", label, err)
		}
		eng.mu.Lock()
		cur := eng.containers[name]
		eng.mu.Unlock()
		if cur == nil || !cur.exists || cur.id == oldID || len(cur.createSpec.HostConfig.Mounts) > 0 || len(cur.createSpec.HostConfig.Binds) != 1 || len(cur.createSpec.HostConfig.Tmpfs) != 1 {
			t.Fatalf("%s: expected bad owned container %s to be recreated cleanly, got %+v", label, oldID, cur)
		}
	}

	// Normal reuse checks.
	assertRecreated("extra_host_mount", func(spec *containerCreateRequest, _ *[]containerMountInfo) {
		spec.HostConfig.Mounts = []containerHostMount{{Type: "bind", Source: "/etc", Target: "/host-etc", ReadOnly: true}}
	})
	assertRecreated("extra_inspect_mount", func(_ *containerCreateRequest, extra *[]containerMountInfo) {
		*extra = []containerMountInfo{{Type: "bind", Source: "/var/run", Destination: "/host-var", RW: false}}
	})
	assertRecreated("tmp_as_bind", func(_ *containerCreateRequest, extra *[]containerMountInfo) {
		*extra = []containerMountInfo{{Type: "bind", Source: "/tmp", Destination: "/tmp", RW: true}}
	})
	assertRecreated("extra_tmpfs", func(spec *containerCreateRequest, _ *[]containerMountInfo) {
		spec.HostConfig.Tmpfs["/var/tmp"] = "rw,nosuid,nodev"
	})
	assertRecreated("extra_bind", func(spec *containerCreateRequest, _ *[]containerMountInfo) {
		spec.HostConfig.Binds = append(spec.HostConfig.Binds, "/etc:/host-etc:ro")
	})

	// 409 conflict path checks (both HostConfig.Mounts and inspect .Mounts extras).
	ag409Struct := &model.AgentConfig{ID: "ag_mount_409_struct"}
	ws409Struct, _ := drv.WorkspaceDir(ag409Struct.ID)
	bad409Struct := drv.buildCreateSpec(ag409Struct, ws409Struct)
	bad409Struct.HostConfig.Mounts = []containerHostMount{{Type: "bind", Source: "/etc", Target: "/host-etc", ReadOnly: true}}
	eng.mu.Lock()
	eng.conflictRace = true
	eng.conflictRun = true
	eng.conflictSpec = &bad409Struct
	eng.mu.Unlock()
	if err := drv.EnsureWorkspace(ctx, ag409Struct); err != nil {
		t.Fatalf("409 structured mount recreate: %v", err)
	}
	name409Struct, _ := drv.ContainerName(ag409Struct.ID)
	eng.mu.Lock()
	if got := eng.containers[name409Struct]; got == nil || len(got.createSpec.HostConfig.Mounts) != 0 {
		eng.mu.Unlock()
		t.Fatalf("expected 409 container with HostConfig.Mounts to be recreated, got %+v", got)
	}
	eng.mu.Unlock()

	ag409Extra := &model.AgentConfig{ID: "ag_mount_409_extra"}
	ws409Extra, _ := drv.WorkspaceDir(ag409Extra.ID)
	bad409Extra := drv.buildCreateSpec(ag409Extra, ws409Extra)
	eng.mu.Lock()
	eng.conflictRace = true
	eng.conflictRun = true
	eng.conflictSpec = &bad409Extra
	eng.conflictExtraMounts = []containerMountInfo{{Type: "volume", Source: "unexpected-vol", Destination: "/data", RW: true}}
	eng.mu.Unlock()
	if err := drv.EnsureWorkspace(ctx, ag409Extra); err != nil {
		t.Fatalf("409 extra inspect mount recreate: %v", err)
	}
	name409Extra, _ := drv.ContainerName(ag409Extra.ID)
	eng.mu.Lock()
	if got := eng.containers[name409Extra]; got == nil || len(got.extraMounts) != 0 {
		eng.mu.Unlock()
		t.Fatalf("expected 409 container with extra .Mounts to be recreated, got %+v", got)
	}
	eng.mu.Unlock()

	// Valid container with /workspace bind AND /tmp tmpfs present in .Mounts is reused without recreation.
	agValid := &model.AgentConfig{ID: "ag_mount_valid_tmpfs"}
	nameValid, _ := drv.ContainerName(agValid.ID)
	wsValid, _ := drv.WorkspaceDir(agValid.ID)
	if _, err := drv.ensureHostWorkspace(agValid); err != nil {
		t.Fatal(err)
	}
	eng.mu.Lock()
	eng.containers[nameValid] = &mockContainerState{
		id:         "cid-valid-with-tmpfs",
		name:       nameValid,
		exists:     true,
		running:    true,
		createSpec: drv.buildCreateSpec(agValid, wsValid),
		extraMounts: []containerMountInfo{
			{Type: "tmpfs", Source: "", Destination: "/tmp", RW: true},
		},
	}
	eng.mu.Unlock()
	if err := drv.EnsureWorkspace(ctx, agValid); err != nil {
		t.Fatalf("valid reuse with /tmp tmpfs in .Mounts: %v", err)
	}
	eng.mu.Lock()
	if eng.containers[nameValid].id != "cid-valid-with-tmpfs" || eng.containers[nameValid].createCount != 0 {
		eng.mu.Unlock()
		t.Fatalf("expected valid container with /workspace bind and /tmp tmpfs to be reused, got %+v", eng.containers[nameValid])
	}
	eng.mu.Unlock()
}

func TestContainerDriverExecClaimReceiptDurability(t *testing.T) {
	ctx := context.Background()
	eng := newMockDockerEngine()
	unixHost := startMockUnixDocker(t, eng)
	nestedRoot := filepath.Join(t.TempDir(), "nested", "wsroot")

	drv, err := NewContainerDriver(ContainerOptions{
		Host:          unixHost,
		WorkspaceRoot: nestedRoot,
	})
	if err != nil {
		t.Fatal(err)
	}
	ag := &model.AgentConfig{ID: "ag_durable_claims"}
	rDir, err := drv.receiptsDir(ag.ID)
	if err != nil {
		t.Fatal(err)
	}
	receiptBase := filepath.Join(nestedRoot, ".camelrun-receipts")
	rPath, cPath := execReceiptPaths(rDir, "durable-1")

	var mu sync.Mutex
	var events []string
	var postStartSyncSawBoth bool
	startedDocker := false

	drv.syncDirFn = func(dir string) error {
		mu.Lock()
		events = append(events, "SYNC:"+dir)
		if startedDocker && dir == rDir {
			_, rErr := os.Stat(rPath)
			_, cErr := os.Stat(cPath)
			if rErr == nil && cErr == nil {
				postStartSyncSawBoth = true
			}
		}
		mu.Unlock()
		return syncDir(dir)
	}
	eng.mu.Lock()
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		startedDocker = true
		events = append(events, "DOCKER_START")
		mu.Unlock()
		rec.exitCode = 0
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(1, []byte("ok\n")))
	}
	eng.mu.Unlock()

	if _, err := drv.Exec(ctx, ag, ExecRequest{Command: "echo durable", ExecID: "durable-1"}); err != nil {
		t.Fatalf("Exec durable-1: %v", err)
	}

	mu.Lock()
	evSnapshot := append([]string(nil), events...)
	sawBoth := postStartSyncSawBoth
	mu.Unlock()

	startIdx := -1
	for i, ev := range evSnapshot {
		if ev == "DOCKER_START" {
			startIdx = i
			break
		}
	}
	if startIdx < 0 {
		t.Fatalf("missing DOCKER_START event: %v", evSnapshot)
	}
	preStart := evSnapshot[:startIdx]
	postStart := evSnapshot[startIdx+1:]

	countSync := func(list []string, dir string) int {
		n := 0
		for _, ev := range list {
			if ev == "SYNC:"+dir {
				n++
			}
		}
		return n
	}
	if countSync(preStart, filepath.Dir(nestedRoot)) == 0 || countSync(preStart, nestedRoot) == 0 || countSync(preStart, receiptBase) == 0 {
		t.Fatalf("expected newly created receipt parent dirs synced before DOCKER_START, preStart=%v", preStart)
	}

	// Verify ensureReceiptsDir directly syncs newly created nested parents even without prior EnsureWorkspace.
	directParent := filepath.Join(t.TempDir(), "direct-parent")
	directRoot := filepath.Join(directParent, "direct-ws")
	drvDirect, err := NewContainerDriver(ContainerOptions{
		Host:          unixHost,
		WorkspaceRoot: directRoot,
	})
	if err != nil {
		t.Fatal(err)
	}
	var directSyncs []string
	drvDirect.syncDirFn = func(dir string) error {
		directSyncs = append(directSyncs, dir)
		return syncDir(dir)
	}
	directDir, err := drvDirect.ensureReceiptsDir("ag_direct_receipts")
	if err != nil {
		t.Fatalf("ensureReceiptsDir: %v", err)
	}
	directBase := filepath.Join(directRoot, ".camelrun-receipts")
	for _, wantDir := range []string{filepath.Dir(directParent), directParent, directRoot, directBase, directDir} {
		if countSync(func() []string {
			out := make([]string, len(directSyncs))
			for i, d := range directSyncs {
				out[i] = "SYNC:" + d
			}
			return out
		}(), wantDir) == 0 {
			t.Fatalf("ensureReceiptsDir missed sync for %s (synced=%v)", wantDir, directSyncs)
		}
	}
	// rDir must be synced for dir creation, initial claim creation, and claim update rename before DOCKER_START.
	if got := countSync(preStart, rDir); got < 3 {
		t.Fatalf("expected >=3 syncs on %s before DOCKER_START (mkdir + claim create + claim update), got %d (%v)", rDir, got, preStart)
	}
	if countSync(postStart, rDir) == 0 || !sawBoth {
		t.Fatalf("expected receipt dir sync after rename while claim still existed on disk, postStart=%v sawBoth=%v", postStart, sawBoth)
	}
	if _, err := os.Stat(cPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected claim file %s removed after durable receipt sync, stat err=%v", cPath, err)
	}

	// Failure to sync claim before /start fails closed without invoking Docker /start.
	var execCalls atomic.Int32
	eng.mu.Lock()
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		execCalls.Add(1)
		rec.exitCode = 0
		w.WriteHeader(http.StatusOK)
	}
	eng.mu.Unlock()

	drv.syncDirFn = func(dir string) error {
		if dir == rDir {
			return fmt.Errorf("injected pre-start dir sync error")
		}
		return syncDir(dir)
	}
	if _, err := drv.Exec(ctx, ag, ExecRequest{Command: "never-start", ExecID: "sync-fail-pre"}); err == nil || !strings.Contains(err.Error(), "injected pre-start dir sync error") {
		t.Fatalf("expected pre-start dir sync error, got %v", err)
	}
	if execCalls.Load() != 0 {
		t.Fatalf("pre-start dir sync failure must not call Docker /start, calls=%d", execCalls.Load())
	}

	// Failure to sync directory after receipt rename returns an error and leaves the claim intact.
	rPathPost, cPathPost := execReceiptPaths(rDir, "sync-fail-post")
	var failAfterStart atomic.Bool
	drv.syncDirFn = func(dir string) error {
		if failAfterStart.Load() && dir == rDir {
			return fmt.Errorf("injected post-rename dir sync error")
		}
		return syncDir(dir)
	}
	eng.mu.Lock()
	eng.execHandler = func(rec *mockExecRecord, w http.ResponseWriter, r *http.Request) {
		execCalls.Add(1)
		failAfterStart.Store(true)
		rec.exitCode = 0
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encodeStdcopyFrame(1, []byte("done\n")))
	}
	eng.mu.Unlock()

	if _, err := drv.Exec(ctx, ag, ExecRequest{Command: "post-rename-sync-fail", ExecID: "sync-fail-post"}); err == nil || !strings.Contains(err.Error(), "injected post-rename dir sync error") {
		t.Fatalf("expected post-rename dir sync error, got %v", err)
	}
	if _, err := os.Stat(cPathPost); err != nil {
		t.Fatalf("claim %s must remain on disk when post-rename dir sync fails: %v", cPathPost, err)
	}
	// If the non-fsynced receipt rename were lost on crash, retry must fail closed with ErrExecAmbiguous.
	_ = os.Remove(rPathPost)
	callsBeforeRetry := execCalls.Load()
	if _, err := drv.Exec(ctx, ag, ExecRequest{Command: "post-rename-sync-fail", ExecID: "sync-fail-post"}); !errors.Is(err, ErrExecAmbiguous) || execCalls.Load() != callsBeforeRetry {
		t.Fatalf("expected ErrExecAmbiguous on retry after lost rename with preserved claim, err=%v", err)
	}
}

func TestContainerRuntimeLookupFailurePreservesWorkspace(t *testing.T) {
	eng := newMockDockerEngine()
	var fail atomic.Bool
	host := startMockUnixDocker(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/info") && fail.Load() {
			w.WriteHeader(503)
			return
		}
		eng.ServeHTTP(w, r)
	}))
	opts := ContainerOptions{Host: host, WorkspaceRoot: t.TempDir(), Runtime: "runc"}
	d, err := NewContainerDriver(opts)
	if err != nil {
		t.Fatal(err)
	}
	ag := &model.AgentConfig{ID: "runtime-check"}
	ctx := context.Background()
	if err = d.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatal(err)
	}
	opts.Runtime = ""
	d, err = NewContainerDriver(opts)
	if err != nil {
		t.Fatal(err)
	}
	fail.Store(true)
	if err = d.EnsureWorkspace(ctx, ag); err == nil {
		t.Fatal("unverified reuse")
	}
	fail.Store(false)
	if err = d.EnsureWorkspace(ctx, ag); err != nil {
		t.Fatal(err)
	}
	eng.mu.Lock()
	count := eng.containerSeq.Load()
	eng.mu.Unlock()
	if count != 1 {
		t.Fatal("recreated on transient error", count)
	}
	slug, _ := sanitizeAgentSlug(ag.ID)
	gate := d.getFence(slug).execGate
	gate <- struct{}{}
	defer func() { <-gate }()
	ctx, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
	defer cancel()
	_, err = d.Exec(ctx, ag, ExecRequest{ExecID: "queued", Command: "true"})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
}
