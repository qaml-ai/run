package sandbox

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/model"
)

const (
	// Pin /v1.44: Docker Engine 29+ rejects API versions older than v1.44.
	dockerAPIVersion = "v1.44"

	defaultContainerHost       = "unix:///var/run/docker.sock"
	defaultContainerImage      = "debian:bookworm-slim"
	defaultContainerMemoryMB   = 512
	defaultContainerCPUs       = 1.0
	defaultContainerPidsLimit  = int64(256)
	defaultContainerNetwork    = "none"
	defaultContainerPullPolicy = "if-not-present"

	defaultExecTimeoutSeconds = 30
	maxExecTimeoutSeconds     = 1170

	defaultControlTimeout = 30 * time.Second
	defaultPullTimeout    = 5 * time.Minute
	defaultExecGrace      = 2 * time.Second

	maxControlResponseBytes = 1 << 20
	maxPullResponseBytes    = 16 << 20
	maxDaemonStreamErrBytes = 4096

	defaultMaxListDirEntries = 10000
	listDirBatchSize         = 256
	mountCheckPrefix         = ".camelrun-mount-check-"

	defaultNonRootUID = 65532
	defaultNonRootGID = 65532

	pgidSentinelPrefix = "__CAMELRUN_PGID__:"
)

var (
	// ErrExecAmbiguous indicates an idempotent ExecID has an incomplete claim on disk
	// (or corrupt receipt) and cannot be safely re-executed.
	ErrExecAmbiguous = errors.New("exec_ambiguous")

	// ErrDirEntriesLimitExceeded indicates ListDir exceeded the configured entry count or byte budget.
	ErrDirEntriesLimitExceeded = errors.New("dir_entries_limit_exceeded")
)

const execLauncherScript = `_s=""; ` +
	`if [ -x /usr/bin/setsid ]; then _s=/usr/bin/setsid; ` +
	`elif [ -x /bin/setsid ]; then _s=/bin/setsid; fi; ` +
	`if [ -n "$_s" ]; then ` +
	`"$_s" /bin/sh -c 'if IFS= read -r _cr_l < "/proc/$$/stat" 2>/dev/null; then ` +
	`_cr_r="${_cr_l##*) }"; _cr_r="${_cr_r#* }"; _cr_r="${_cr_r#* }"; _cr_pg="${_cr_r%% *}"; _cr_r="${_cr_r#* }"; _cr_sid="${_cr_r%% *}"; ` +
	`if [ "$_cr_pg" = "$$" ] && [ "$_cr_sid" = "$$" ]; then printf "__CAMELRUN_PGID__:%s:%s\n" "$1" "$$"; ` +
	`else printf "__CAMELRUN_PGID__:%s:none\n" "$1"; fi; ` +
	`else printf "__CAMELRUN_PGID__:%s:none\n" "$1"; fi; exec /bin/sh -c "$2"' _ "$1" "$2"; ` +
	`_rc=$?; exit "$_rc"; ` +
	`else printf "__CAMELRUN_PGID__:%s:none\n" "$1"; exec /bin/sh -c "$2"; fi`

const killPGIDScript = `pg="$1"; ` +
	`[ -n "$pg" ] && [ "$pg" -gt 1 ] && [ "$pg" != "$$" ] || exit 1; ` +
	`[ -r "/proc/$$/stat" ] || exit 1; ` +
	`kill -9 "-$pg" 2>/dev/null || true; ` +
	`for f in /proc/[0-9]*/stat; do ` +
	`[ -r "$f" ] || continue; ` +
	`read -r line < "$f" 2>/dev/null || continue; ` +
	`rest="${line##*) }"; set -- $rest; ` +
	`pid="${f#/proc/}"; pid="${pid%/stat}"; ` +
	`if [ "$pid" != "$$" ] && [ "$1" != "Z" ] && { [ "$3" = "$pg" ] || [ "$4" = "$pg" ]; }; then ` +
	`kill -9 "$pid" 2>/dev/null || true; fi; done; ` +
	`for f in /proc/[0-9]*/stat; do ` +
	`[ -r "$f" ] || continue; ` +
	`read -r line < "$f" 2>/dev/null || continue; ` +
	`rest="${line##*) }"; set -- $rest; ` +
	`pid="${f#/proc/}"; pid="${pid%/stat}"; ` +
	`if [ "$pid" != "$$" ] && [ "$1" != "Z" ] && { [ "$3" = "$pg" ] || [ "$4" = "$pg" ]; }; then ` +
	`exit 1; fi; done; exit 0`

const markerReadScript = `if [ -x /bin/cat ]; then exec /bin/cat "$1"; ` +
	`elif [ -x /usr/bin/cat ]; then exec /usr/bin/cat "$1"; ` +
	`else IFS= read -r _line < "$1" && printf '%s\n' "$_line"; fi`

// ContainerOptions configures a ContainerDriver backed by the Docker/Moby Engine HTTP API.
type ContainerOptions struct {
	Host            string
	Runtime         string
	Image           string
	MemoryMB        int
	CPUs            float64
	PidsLimit       int64
	Network         string
	WorkspaceRoot   string
	SharedWorkspace bool
	PullPolicy      string
	User            string
	MaxOutputBytes  int
	MaxListEntries  int
	ControlTimeout  time.Duration
	PullTimeout     time.Duration
	ExecGrace       time.Duration
}

type agentFence struct {
	opMu     sync.RWMutex  // Destroy takes Lock(); EnsureWorkspace, Exec, ReadFile, WriteFile, ListDir take RLock()
	ensureMu sync.Mutex    // serializes EnsureWorkspace + host workspace init (always under opMu.RLock())
	execGate chan struct{} // serializes keyed ExecID claims/executions (always under opMu.RLock(), never nested with ensureMu)
}

// ContainerDriver implements Driver against a local or remote Docker/Moby Engine API
// using only the Go standard library.
//
// Security defaults applied to every created container:
//   - CapDrop: ["ALL"] and SecurityOpt: ["no-new-privileges"], Privileged: false
//   - Host namespaces isolated (private IPC, default container PID/UTS namespaces)
//   - NetworkMode: "none" (and NetworkDisabled: true) unless explicitly configured
//   - Memory + MemorySwap capped (swap disabled) and NanoCpus + PidsLimit enforced
//   - ReadonlyRootfs: true with a nosuid,nodev 128 MiB tmpfs at /tmp
//   - Non-root UID:GID (host uid:gid when non-root so bind-mounted /workspace stays owned cleanly,
//     or 65532:65532 with workspace chown when camelrund runs as root)
//   - Init: true (tiny PID 1 reaper inside the container)
//
// Destroy verifies ownership labels, removes the container by verified ID (404 treated as success),
// and deletes its host workspace directory and receipts under per-agent fencing.
type ContainerDriver struct {
	Host            string
	Runtime         string
	Image           string
	MemoryMB        int
	CPUs            float64
	PidsLimit       int64
	Network         string
	WorkspaceRoot   string
	SharedWorkspace bool
	PullPolicy      string
	MaxOutputBytes  int
	MaxListEntries  int

	baseURL        string
	client         *http.Client
	user           string
	chownWorkspace func(string, int, int) error
	chownUID       int
	chownGID       int
	controlTimeout time.Duration
	pullTimeout    time.Duration
	execGrace      time.Duration

	mu              sync.Mutex
	seeded          map[string]bool
	fences          map[string]*agentFence
	verifiedMarkers map[string]string // slug -> verified containerID

	defaultRuntimeMu sync.Mutex
	defaultRuntime   string
	syncDirFn        func(string) error // optional test hook for directory fsync durability checks
}

// NewContainerDriver validates options and initializes a hardened OCI container sandbox driver.
func NewContainerDriver(opts ContainerOptions) (*ContainerDriver, error) {
	host := strings.TrimSpace(opts.Host)
	if host == "" {
		host = defaultContainerHost
	}
	if err := config.ValidateContainerHost(host); err != nil {
		return nil, err
	}
	if config.IsRemoteContainerHost(host) && !opts.SharedWorkspace {
		return nil, fmt.Errorf("remote container host requires SharedWorkspace=true (CAMELRUN_CONTAINER_SHARED_WORKSPACE=true) to confirm identical workspace mount on daemon host")
	}

	runtimeName := strings.TrimSpace(opts.Runtime)
	if err := config.ValidateContainerRuntime(runtimeName); err != nil {
		return nil, err
	}

	image := strings.TrimSpace(opts.Image)
	if image == "" {
		image = defaultContainerImage
	}
	if err := config.ValidateContainerImage(image); err != nil {
		return nil, err
	}

	memoryMB := opts.MemoryMB
	if memoryMB == 0 {
		memoryMB = defaultContainerMemoryMB
	}
	if memoryMB < 16 || memoryMB > 1048576 {
		return nil, fmt.Errorf("container memory limit %d MB must be in [16, 1048576]", memoryMB)
	}

	cpus := opts.CPUs
	if cpus == 0 {
		cpus = defaultContainerCPUs
	}
	if math.IsNaN(cpus) || math.IsInf(cpus, 0) || cpus < 0.01 || cpus > 256 {
		return nil, fmt.Errorf("container CPU limit %v must be in [0.01, 256]", cpus)
	}

	pidsLimit := opts.PidsLimit
	if pidsLimit == 0 {
		pidsLimit = defaultContainerPidsLimit
	}
	if pidsLimit < 16 {
		return nil, fmt.Errorf("container PIDs limit %d must be >= 16", pidsLimit)
	}

	network := strings.TrimSpace(opts.Network)
	if network == "" {
		network = defaultContainerNetwork
	}
	if err := config.ValidateContainerNetwork(network); err != nil {
		return nil, err
	}
	if strings.EqualFold(network, "none") {
		network = "none"
	}

	pullPolicy := strings.ToLower(strings.TrimSpace(opts.PullPolicy))
	if pullPolicy == "" {
		pullPolicy = defaultContainerPullPolicy
	}
	if err := config.ValidateContainerPullPolicy(pullPolicy); err != nil {
		return nil, err
	}

	wsRoot := strings.TrimSpace(opts.WorkspaceRoot)
	if wsRoot == "" {
		wsRoot = filepath.Join(os.TempDir(), "camelrun-workspaces")
	}
	if strings.ContainsRune(wsRoot, 0) || strings.ContainsRune(wsRoot, ':') {
		return nil, fmt.Errorf("invalid container workspace root %q (must not contain NUL or ':')", wsRoot)
	}
	absRoot, err := filepath.Abs(wsRoot)
	if err != nil {
		return nil, fmt.Errorf("resolve container workspace root %q: %w", wsRoot, err)
	}
	if strings.ContainsRune(absRoot, ':') {
		return nil, fmt.Errorf("invalid resolved container workspace root %q (must not contain ':')", absRoot)
	}

	baseURL, transport, err := parseContainerHost(host)
	if err != nil {
		return nil, err
	}

	user := strings.TrimSpace(opts.User)
	chownUID, chownGID := -1, -1
	if user == "" {
		if uid := os.Getuid(); uid != 0 {
			user = fmt.Sprintf("%d:%d", uid, os.Getgid())
		} else {
			user = fmt.Sprintf("%d:%d", defaultNonRootUID, defaultNonRootGID)
			chownUID = defaultNonRootUID
			chownGID = defaultNonRootGID
		}
	}

	maxOut := opts.MaxOutputBytes
	if maxOut <= 0 {
		maxOut = defaultMaxOutputBytes
	}
	maxList := opts.MaxListEntries
	if maxList <= 0 {
		maxList = defaultMaxListDirEntries
	}
	ctrlTimeout := opts.ControlTimeout
	if ctrlTimeout <= 0 {
		ctrlTimeout = defaultControlTimeout
	}
	pullTimeout := opts.PullTimeout
	if pullTimeout <= 0 {
		pullTimeout = defaultPullTimeout
	}
	execGrace := opts.ExecGrace
	if execGrace <= 0 {
		execGrace = defaultExecGrace
	}

	return &ContainerDriver{
		Host:            host,
		Runtime:         runtimeName,
		Image:           image,
		MemoryMB:        memoryMB,
		CPUs:            cpus,
		PidsLimit:       pidsLimit,
		Network:         network,
		WorkspaceRoot:   absRoot,
		SharedWorkspace: opts.SharedWorkspace,
		PullPolicy:      pullPolicy,
		MaxOutputBytes:  maxOut,
		MaxListEntries:  maxList,
		baseURL:         baseURL,
		client:          &http.Client{Transport: transport},
		user:            user,
		chownWorkspace:  os.Chown,
		chownUID:        chownUID,
		chownGID:        chownGID,
		controlTimeout:  ctrlTimeout,
		pullTimeout:     pullTimeout,
		execGrace:       execGrace,
		seeded:          make(map[string]bool),
		fences:          make(map[string]*agentFence),
		verifiedMarkers: make(map[string]string),
	}, nil
}

func parseContainerHost(raw string) (string, *http.Transport, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", nil, fmt.Errorf("invalid container host URL")
	}
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	switch strings.ToLower(u.Scheme) {
	case "unix":
		sockPath := u.Path
		tr := &http.Transport{
			DisableCompression: true,
			MaxIdleConns:       32,
			IdleConnTimeout:    30 * time.Second,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return dialer.DialContext(ctx, "unix", sockPath)
			},
		}
		return "http://docker", tr, nil
	case "tcp":
		tr := &http.Transport{
			DisableCompression: true,
			MaxIdleConns:       32,
			IdleConnTimeout:    30 * time.Second,
			DialContext:        dialer.DialContext,
		}
		return "http://" + u.Host + strings.TrimRight(u.Path, "/"), tr, nil
	case "http", "https":
		tr := &http.Transport{
			DisableCompression: true,
			MaxIdleConns:       32,
			IdleConnTimeout:    30 * time.Second,
			DialContext:        dialer.DialContext,
		}
		return strings.TrimRight(u.String(), "/"), tr, nil
	default:
		return "", nil, fmt.Errorf("unsupported container host scheme")
	}
}

func (d *ContainerDriver) maxOutputBytes() int {
	if d != nil && d.MaxOutputBytes > 0 {
		return d.MaxOutputBytes
	}
	return defaultMaxOutputBytes
}

func (d *ContainerDriver) maxListEntries() int {
	if d != nil && d.MaxListEntries > 0 {
		return d.MaxListEntries
	}
	return defaultMaxListDirEntries
}

func (d *ContainerDriver) getFence(slug string) *agentFence {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.fences == nil {
		d.fences = make(map[string]*agentFence)
	}
	f, ok := d.fences[slug]
	if !ok {
		f = &agentFence{execGate: make(chan struct{}, 1)}
		d.fences[slug] = f
	}
	return f
}

func (d *ContainerDriver) isSeeded(agentID string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.seeded[agentID]
}

func (d *ContainerDriver) setSeeded(agentID string, v bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.seeded == nil {
		d.seeded = make(map[string]bool)
	}
	if v {
		d.seeded[agentID] = true
	} else {
		delete(d.seeded, agentID)
	}
}

func (d *ContainerDriver) getVerifiedMarker(slug string) string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.verifiedMarkers[slug]
}

func (d *ContainerDriver) setVerifiedMarker(slug, containerID string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.verifiedMarkers == nil {
		d.verifiedMarkers = make(map[string]string)
	}
	d.verifiedMarkers[slug] = containerID
}

func (d *ContainerDriver) clearVerifiedMarker(slug string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	delete(d.verifiedMarkers, slug)
}

func sanitizeAgentSlug(agentID string) (string, error) {
	trimmed := strings.TrimSpace(agentID)
	if trimmed == "" {
		return "", fmt.Errorf("agentID must not be empty")
	}
	sum := sha256.Sum256([]byte(trimmed))
	hash16 := hex.EncodeToString(sum[:8])

	var b strings.Builder
	prevDash := false
	for _, r := range trimmed {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'):
			b.WriteRune(r)
			prevDash = false
		case r >= 'A' && r <= 'Z':
			b.WriteRune(r - 'A' + 'a')
			prevDash = false
		default:
			if !prevDash && b.Len() > 0 {
				b.WriteByte('-')
				prevDash = true
			}
		}
	}
	clean := strings.Trim(b.String(), "-")
	if len(clean) > 32 {
		clean = strings.TrimRight(clean[:32], "-")
	}
	if clean == "" {
		clean = "id"
	}
	return clean + "-" + hash16, nil
}

// ContainerName returns the deterministic, injection-safe OCI container name for an agent.
func (d *ContainerDriver) ContainerName(agentID string) (string, error) {
	slug, err := sanitizeAgentSlug(agentID)
	if err != nil {
		return "", err
	}
	return "camelrun-agent-" + slug, nil
}

// WorkspaceDir returns the persistent host workspace directory path for an agent.
func (d *ContainerDriver) WorkspaceDir(agentID string) (string, error) {
	slug, err := sanitizeAgentSlug(agentID)
	if err != nil {
		return "", err
	}
	return filepath.Join(d.WorkspaceRoot, slug), nil
}

func (d *ContainerDriver) receiptsDir(agentID string) (string, error) {
	slug, err := sanitizeAgentSlug(agentID)
	if err != nil {
		return "", err
	}
	return filepath.Join(d.WorkspaceRoot, ".camelrun-receipts", slug), nil
}

func syncDir(dir string) error {
	df, err := os.OpenFile(dir, os.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return err
	}
	syncErr := df.Sync()
	closeErr := df.Close()
	if syncErr != nil {
		return syncErr
	}
	return closeErr
}

func (d *ContainerDriver) syncDir(dir string) error {
	if d != nil && d.syncDirFn != nil {
		return d.syncDirFn(dir)
	}
	return syncDir(dir)
}

func (d *ContainerDriver) mkdirAllSynced(target string, perm os.FileMode, enforcePerm bool) error {
	clean := filepath.Clean(target)
	fi, err := os.Stat(clean)
	if err == nil {
		if !fi.IsDir() {
			return fmt.Errorf("%q exists and is not a directory", clean)
		}
		if enforcePerm && fi.Mode().Perm() != perm {
			if chErr := os.Chmod(clean, perm); chErr != nil {
				return chErr
			}
			if sErr := d.syncDir(clean); sErr != nil {
				return sErr
			}
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	parent := filepath.Dir(clean)
	if parent != clean {
		if pErr := d.mkdirAllSynced(parent, 0o755, false); pErr != nil {
			return pErr
		}
	}
	if mkErr := os.Mkdir(clean, perm); mkErr != nil {
		if !errors.Is(mkErr, os.ErrExist) {
			return mkErr
		}
		fi2, stErr := os.Stat(clean)
		if stErr != nil {
			return stErr
		}
		if !fi2.IsDir() {
			return fmt.Errorf("%q exists and is not a directory", clean)
		}
	}
	if enforcePerm {
		if chErr := os.Chmod(clean, perm); chErr != nil {
			return chErr
		}
	}
	if sErr := d.syncDir(clean); sErr != nil {
		return sErr
	}
	if parent != clean {
		if sErr := d.syncDir(parent); sErr != nil {
			return sErr
		}
	}
	return nil
}

func (d *ContainerDriver) ensureReceiptsDir(agentID string) (string, error) {
	slug, err := sanitizeAgentSlug(agentID)
	if err != nil {
		return "", err
	}
	if err := d.mkdirAllSynced(d.WorkspaceRoot, 0o755, false); err != nil {
		return "", fmt.Errorf("create workspace root: %w", err)
	}
	base := filepath.Join(d.WorkspaceRoot, ".camelrun-receipts")
	if err := d.mkdirAllSynced(base, 0o700, true); err != nil {
		return "", fmt.Errorf("create receipts dir: %w", err)
	}
	dir := filepath.Join(base, slug)
	if err := d.mkdirAllSynced(dir, 0o700, true); err != nil {
		return "", fmt.Errorf("create agent receipts dir: %w", err)
	}
	return dir, nil
}

func (d *ContainerDriver) apiURL(apiPath string) string {
	return d.baseURL + "/" + dockerAPIVersion + apiPath
}

func (d *ContainerDriver) withControlTimeout(ctx context.Context) (context.Context, context.CancelFunc) {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithTimeout(ctx, d.controlTimeout)
}

func (d *ContainerDriver) doJSON(ctx context.Context, method, apiPath string, body any, out any) (int, []byte, error) {
	reqCtx, cancel := d.withControlTimeout(ctx)
	defer cancel()

	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return 0, nil, err
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(reqCtx, method, d.apiURL(apiPath), rdr)
	if err != nil {
		return 0, nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := d.client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxControlResponseBytes+1))
	if err != nil {
		return resp.StatusCode, nil, err
	}
	if len(raw) > maxControlResponseBytes {
		return resp.StatusCode, nil, fmt.Errorf("docker API response exceeded %d byte limit", maxControlResponseBytes)
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 && out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return resp.StatusCode, raw, fmt.Errorf("decode docker API JSON (%s %s): %w", method, apiPath, err)
		}
	}
	return resp.StatusCode, raw, nil
}

func formatDockerError(action string, status int, raw []byte) error {
	var msgPayload struct {
		Message string `json:"message"`
	}
	msg := ""
	if len(raw) > 0 && json.Unmarshal(raw, &msgPayload) == nil && strings.TrimSpace(msgPayload.Message) != "" {
		msg = strings.TrimSpace(msgPayload.Message)
	} else {
		msg = strings.TrimSpace(string(raw))
	}
	if len(msg) > 512 {
		msg = msg[:512] + "..."
	}
	if msg == "" {
		return fmt.Errorf("container %s HTTP %d", action, status)
	}
	return fmt.Errorf("container %s HTTP %d: %s", action, status, msg)
}

type containerMountInfo struct {
	Type        string `json:"Type"`
	Source      string `json:"Source"`
	Destination string `json:"Destination"`
	Mode        string `json:"Mode"`
	RW          bool   `json:"RW"`
}

type containerInspectConfig struct {
	Image           string            `json:"Image"`
	User            string            `json:"User"`
	Labels          map[string]string `json:"Labels"`
	NetworkDisabled bool              `json:"NetworkDisabled"`
}

type containerHostMount struct {
	Type     string `json:"Type"`
	Source   string `json:"Source"`
	Target   string `json:"Target"`
	ReadOnly bool   `json:"ReadOnly"`
}

type containerHostConfig struct {
	Binds          []string             `json:"Binds"`
	Mounts         []containerHostMount `json:"Mounts,omitempty"`
	VolumesFrom    []string             `json:"VolumesFrom,omitempty"`
	NetworkMode    string               `json:"NetworkMode"`
	Runtime        string               `json:"Runtime,omitempty"`
	CapAdd         []string             `json:"CapAdd,omitempty"`
	CapDrop        []string             `json:"CapDrop"`
	SecurityOpt    []string             `json:"SecurityOpt"`
	Privileged     bool                 `json:"Privileged"`
	ReadonlyRootfs bool                 `json:"ReadonlyRootfs"`
	Tmpfs          map[string]string    `json:"Tmpfs,omitempty"`
	Memory         int64                `json:"Memory"`
	MemorySwap     int64                `json:"MemorySwap"`
	NanoCpus       int64                `json:"NanoCpus"`
	PidsLimit      *int64               `json:"PidsLimit"`
	Init           *bool                `json:"Init"`
	PidMode        string               `json:"PidMode"`
	IpcMode        string               `json:"IpcMode"`
	UTSMode        string               `json:"UTSMode"`
}

type containerInspectResponse struct {
	ID    string `json:"Id"`
	State struct {
		Status    string `json:"Status"`
		Running   bool   `json:"Running"`
		Paused    bool   `json:"Paused"`
		Dead      bool   `json:"Dead"`
		StartedAt string `json:"StartedAt"`
	} `json:"State"`
	Config     containerInspectConfig `json:"Config"`
	HostConfig containerHostConfig    `json:"HostConfig"`
	Mounts     []containerMountInfo   `json:"Mounts"`
}

type containerCreateRequest struct {
	Image           string              `json:"Image"`
	User            string              `json:"User"`
	WorkingDir      string              `json:"WorkingDir"`
	Env             []string            `json:"Env"`
	Entrypoint      []string            `json:"Entrypoint"`
	Cmd             []string            `json:"Cmd"`
	Labels          map[string]string   `json:"Labels"`
	NetworkDisabled bool                `json:"NetworkDisabled"`
	HostConfig      containerHostConfig `json:"HostConfig"`
}

func cleanSystemEnv() []string {
	return []string{
		"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		"HOME=/workspace",
		"TMPDIR=/tmp",
	}
}

func (d *ContainerDriver) buildCreateSpec(ag *model.AgentConfig, wsDir string) containerCreateRequest {
	initTrue := true
	pidsLimit := d.PidsLimit
	memBytes := int64(d.MemoryMB) * 1024 * 1024
	nanoCPUs := int64(math.Round(d.CPUs * 1e9))
	return containerCreateRequest{
		Image:      d.Image,
		User:       d.user,
		WorkingDir: "/workspace",
		Env:        cleanSystemEnv(),
		Entrypoint: []string{"/bin/sh", "-c"},
		Cmd:        []string{"trap 'exit 0' TERM INT; while :; do sleep 3600 & wait $!; done"},
		Labels: map[string]string{
			"camelrun.managed": "true",
			"camelrun.agent":   ag.ID,
		},
		NetworkDisabled: d.Network == "none",
		HostConfig: containerHostConfig{
			Binds:          []string{wsDir + ":/workspace:rw"},
			NetworkMode:    d.Network,
			Runtime:        d.Runtime,
			CapDrop:        []string{"ALL"},
			SecurityOpt:    []string{"no-new-privileges"},
			Privileged:     false,
			ReadonlyRootfs: true,
			Tmpfs: map[string]string{
				"/tmp": "rw,nosuid,nodev,mode=1777,size=128m",
			},
			Memory:     memBytes,
			MemorySwap: memBytes,
			NanoCpus:   nanoCPUs,
			PidsLimit:  &pidsLimit,
			Init:       &initTrue,
			PidMode:    "",
			IpcMode:    "private",
			UTSMode:    "",
		},
	}
}

func isManagedContainer(insp containerInspectResponse, agentID string) bool {
	if insp.Config.Labels == nil {
		return false
	}
	return insp.Config.Labels["camelrun.managed"] == "true" && insp.Config.Labels["camelrun.agent"] == agentID
}

func (d *ContainerDriver) daemonDefaultRuntime(ctx context.Context) (string, error) {
	d.defaultRuntimeMu.Lock()
	cached := d.defaultRuntime
	d.defaultRuntimeMu.Unlock()
	if cached != "" {
		return cached, nil
	}
	var info struct {
		DefaultRuntime string `json:"DefaultRuntime"`
	}
	status, _, err := d.doJSON(ctx, http.MethodGet, "/info", nil, &info)
	rt := ""
	if err == nil && status >= 200 && status < 300 {
		rt = strings.TrimSpace(info.DefaultRuntime)
	}
	if rt == "" {
		if err != nil {
			return "", err
		}
		return "", fmt.Errorf("cannot determine Docker default runtime (HTTP %d)", status)
	}
	d.defaultRuntimeMu.Lock()
	if d.defaultRuntime == "" {
		d.defaultRuntime = rt
	} else {
		rt = d.defaultRuntime
	}
	d.defaultRuntimeMu.Unlock()
	return rt, nil
}

func workspacePathsEqual(a, b string) bool {
	ca := filepath.Clean(a)
	cb := filepath.Clean(b)
	if ca == cb {
		return true
	}
	ra, errA := filepath.EvalSymlinks(ca)
	rb, errB := filepath.EvalSymlinks(cb)
	return errA == nil && errB == nil && ra == rb
}

func parseBindSpec(spec string) (src, dst, mode string, ok bool) {
	parts := strings.Split(spec, ":")
	if len(parts) < 2 || len(parts) > 3 {
		return "", "", "", false
	}
	src, dst = parts[0], parts[1]
	if len(parts) == 3 {
		mode = parts[2]
	}
	return src, dst, mode, true
}

func hasMountOpt(spec, target string) bool {
	for _, tok := range strings.Split(spec, ",") {
		if strings.TrimSpace(tok) == target {
			return true
		}
	}
	return false
}

func hasCapDropAll(caps []string) bool {
	for _, c := range caps {
		if strings.EqualFold(strings.TrimSpace(c), "ALL") {
			return true
		}
	}
	return false
}

func hasNoNewPrivileges(opts []string) bool {
	for _, opt := range opts {
		norm := strings.ToLower(strings.TrimSpace(opt))
		if norm == "no-new-privileges" || norm == "no-new-privileges:true" || norm == "no-new-privileges=true" {
			return true
		}
	}
	return false
}

// A failed /info request is not evidence of configuration drift.
// Never delete a running container on an indeterminate runtime check.
func (d *ContainerDriver) verifyContainerConfig(ctx context.Context, insp containerInspectResponse, wsDir string) (string, error) {
	runtime := d.Runtime
	if runtime == "" && insp.HostConfig.Runtime != "" {
		var err error
		runtime, err = d.daemonDefaultRuntime(ctx)
		if err != nil {
			return "", err
		}
	}
	return d.containerMismatch(insp, wsDir, runtime), nil
}

func (d *ContainerDriver) containerMismatch(insp containerInspectResponse, wsDir, runtime string) string {
	if strings.TrimSpace(insp.ID) == "" {
		return "missing container ID"
	}
	if len(insp.HostConfig.VolumesFrom) > 0 {
		return fmt.Sprintf("unexpected VolumesFrom %v", insp.HostConfig.VolumesFrom)
	}
	if len(insp.HostConfig.Mounts) > 0 {
		return fmt.Sprintf("unexpected HostConfig.Mounts (%d)", len(insp.HostConfig.Mounts))
	}
	if len(insp.HostConfig.Binds) != 1 {
		return fmt.Sprintf("unexpected bind count %d", len(insp.HostConfig.Binds))
	}
	src, dst, mode, ok := parseBindSpec(insp.HostConfig.Binds[0])
	if !ok || dst != "/workspace" || !workspacePathsEqual(src, wsDir) || (mode != "" && mode != "rw") {
		return fmt.Sprintf("bind spec mismatch (%q)", insp.HostConfig.Binds[0])
	}
	if len(insp.Mounts) == 0 {
		return "missing container mounts"
	}
	foundWS := false
	foundTmp := false
	for _, m := range insp.Mounts {
		switch m.Destination {
		case "/workspace":
			if foundWS {
				return "duplicate /workspace mount"
			}
			if m.Type != "bind" || !m.RW || !workspacePathsEqual(m.Source, wsDir) || (m.Mode != "" && m.Mode != "rw") {
				return fmt.Sprintf("workspace mount mismatch (type=%q rw=%v mode=%q source=%q)", m.Type, m.RW, m.Mode, m.Source)
			}
			foundWS = true
		case "/tmp":
			if foundTmp {
				return "duplicate /tmp mount"
			}
			if m.Type != "tmpfs" || !m.RW || m.Source != "" {
				return fmt.Sprintf("/tmp mount mismatch (type=%q rw=%v source=%q)", m.Type, m.RW, m.Source)
			}
			foundTmp = true
		default:
			return fmt.Sprintf("unexpected mount destination %q (type=%q source=%q)", m.Destination, m.Type, m.Source)
		}
	}
	if !foundWS {
		return "missing /workspace mount"
	}
	if !hasCapDropAll(insp.HostConfig.CapDrop) || len(insp.HostConfig.CapAdd) > 0 {
		return fmt.Sprintf("capabilities mismatch (drop=%v add=%v)", insp.HostConfig.CapDrop, insp.HostConfig.CapAdd)
	}
	if !hasNoNewPrivileges(insp.HostConfig.SecurityOpt) {
		return fmt.Sprintf("security options missing no-new-privileges (%v)", insp.HostConfig.SecurityOpt)
	}
	if insp.HostConfig.Privileged {
		return "privileged container"
	}
	wantDisabled := d.Network == "none"
	if insp.HostConfig.NetworkMode != d.Network || insp.Config.NetworkDisabled != wantDisabled {
		return fmt.Sprintf("network mismatch (mode=%q disabled=%v, want mode=%q disabled=%v)",
			insp.HostConfig.NetworkMode, insp.Config.NetworkDisabled, d.Network, wantDisabled)
	}
	if insp.HostConfig.Runtime != runtime {
		return fmt.Sprintf("runtime mismatch (%q != %q)", insp.HostConfig.Runtime, runtime)
	}
	if insp.Config.Image != d.Image {
		return fmt.Sprintf("image mismatch (%q != %q)", insp.Config.Image, d.Image)
	}
	if insp.Config.User != d.user {
		return fmt.Sprintf("user mismatch (%q != %q)", insp.Config.User, d.user)
	}
	if !insp.HostConfig.ReadonlyRootfs {
		return "ReadonlyRootfs is false"
	}
	if len(insp.HostConfig.Tmpfs) != 1 {
		return fmt.Sprintf("unexpected Tmpfs mount count %d", len(insp.HostConfig.Tmpfs))
	}
	tmpSpec, hasTmp := insp.HostConfig.Tmpfs["/tmp"]
	if !hasTmp || !hasMountOpt(tmpSpec, "nosuid") || !hasMountOpt(tmpSpec, "nodev") || hasMountOpt(tmpSpec, "ro") || hasMountOpt(tmpSpec, "suid") || hasMountOpt(tmpSpec, "dev") {
		return fmt.Sprintf("/tmp tmpfs mismatch (%q)", tmpSpec)
	}
	wantMem := int64(d.MemoryMB) * 1024 * 1024
	if insp.HostConfig.Memory != wantMem || insp.HostConfig.MemorySwap != wantMem {
		return fmt.Sprintf("memory limits mismatch (%d/%d != %d)", insp.HostConfig.Memory, insp.HostConfig.MemorySwap, wantMem)
	}
	wantNanoCPUs := int64(math.Round(d.CPUs * 1e9))
	if insp.HostConfig.NanoCpus != wantNanoCPUs {
		return fmt.Sprintf("cpu limit mismatch (%d != %d)", insp.HostConfig.NanoCpus, wantNanoCPUs)
	}
	if insp.HostConfig.PidsLimit == nil || *insp.HostConfig.PidsLimit != d.PidsLimit {
		return "pids limit mismatch"
	}
	if insp.HostConfig.Init == nil || !*insp.HostConfig.Init {
		return "init mismatch"
	}
	if insp.HostConfig.PidMode != "" || insp.HostConfig.UTSMode != "" || insp.HostConfig.IpcMode != "private" {
		return fmt.Sprintf("namespace isolation mismatch (pid=%q uts=%q ipc=%q)",
			insp.HostConfig.PidMode, insp.HostConfig.UTSMode, insp.HostConfig.IpcMode)
	}
	return ""
}

func (d *ContainerDriver) ensureHostWorkspace(ag *model.AgentConfig) (string, error) {
	if ag == nil {
		return "", fmt.Errorf("agent config is required")
	}
	slug, err := sanitizeAgentSlug(ag.ID)
	if err != nil {
		return "", err
	}
	fence := d.getFence(slug)
	fence.opMu.RLock()
	defer fence.opMu.RUnlock()
	fence.ensureMu.Lock()
	defer fence.ensureMu.Unlock()
	return d.ensureHostWorkspaceLocked(ag)
}

func (d *ContainerDriver) ensureHostWorkspaceLocked(ag *model.AgentConfig) (string, error) {
	if ag == nil {
		return "", fmt.Errorf("agent config is required")
	}
	wsDir, err := d.WorkspaceDir(ag.ID)
	if err != nil {
		return "", err
	}
	if err := d.mkdirAllSynced(d.WorkspaceRoot, 0o755, false); err != nil {
		return "", fmt.Errorf("create workspace root: %w", err)
	}
	if err := os.MkdirAll(wsDir, 0o755); err != nil {
		return "", fmt.Errorf("create agent workspace: %w", err)
	}
	if d.chownUID >= 0 && d.chownGID >= 0 {
		if err := d.chownWorkspace(wsDir, d.chownUID, d.chownGID); err != nil {
			return "", fmt.Errorf("chown agent workspace: %w", err)
		}
	}
	if d.isSeeded(ag.ID) {
		return wsDir, nil
	}
	if ag.Sandbox != nil && len(ag.Sandbox.Files) > 0 {
		root, err := os.OpenRoot(wsDir)
		if err != nil {
			return "", fmt.Errorf("open workspace root: %w", err)
		}
		defer root.Close()
		for _, fileSpec := range ag.Sandbox.Files {
			p := fileSpec["path"]
			content := fileSpec["content"]
			if p == "" {
				continue
			}
			rel, err := SafeRelPath(p)
			if err != nil || rel == "." {
				continue
			}
			if _, statErr := root.Stat(rel); errors.Is(statErr, os.ErrNotExist) {
				if err := d.mkdirAllRoot(root, path.Dir(rel)); err != nil {
					return "", fmt.Errorf("seed mkdir %q: %w", rel, err)
				}
				if err := d.writeFileRoot(root, rel, []byte(content)); err != nil {
					return "", fmt.Errorf("seed write %q: %w", rel, err)
				}
			} else if statErr != nil {
				return "", fmt.Errorf("seed stat %q: %w", rel, statErr)
			}
		}
	}
	d.setSeeded(ag.ID, true)
	return wsDir, nil
}

func (d *ContainerDriver) inspectContainer(ctx context.Context, idOrName string) (int, containerInspectResponse, []byte, error) {
	var insp containerInspectResponse
	status, raw, err := d.doJSON(ctx, http.MethodGet, "/containers/"+url.PathEscape(idOrName)+"/json", nil, &insp)
	return status, insp, raw, err
}

func (d *ContainerDriver) startContainer(ctx context.Context, containerID string) (int, []byte, error) {
	return d.doJSON(ctx, http.MethodPost, "/containers/"+url.PathEscape(containerID)+"/start", nil, nil)
}

func (d *ContainerDriver) unpauseContainer(ctx context.Context, containerID string) error {
	status, raw, err := d.doJSON(ctx, http.MethodPost, "/containers/"+url.PathEscape(containerID)+"/unpause", nil, nil)
	if err != nil {
		return err
	}
	if status >= 200 && status < 300 {
		return nil
	}
	return formatDockerError("unpause", status, raw)
}

func (d *ContainerDriver) removeContainer(ctx context.Context, containerID string) error {
	status, raw, err := d.doJSON(ctx, http.MethodDelete, "/containers/"+url.PathEscape(containerID)+"?force=1&v=1", nil, nil)
	if err != nil {
		return err
	}
	if status == http.StatusNotFound || (status >= 200 && status < 300) {
		return nil
	}
	return formatDockerError("remove", status, raw)
}

func (d *ContainerDriver) restartContainer(ctx context.Context, containerID string) error {
	status, raw, err := d.doJSON(ctx, http.MethodPost, "/containers/"+url.PathEscape(containerID)+"/restart?t=1", nil, nil)
	if err != nil {
		return err
	}
	if status >= 200 && status < 300 {
		return nil
	}
	return formatDockerError("restart", status, raw)
}

func randomHex(byteLen int) string {
	b := make([]byte, byteLen)
	if _, err := rand.Read(b); err == nil {
		return hex.EncodeToString(b)
	}
	return fmt.Sprintf("%016x", time.Now().UnixNano())
}

func (d *ContainerDriver) runInternalExec(ctx context.Context, containerID string, cmd []string, maxOut int) (int, string, error) {
	var execResp struct {
		ID string `json:"Id"`
	}
	status, raw, err := d.doJSON(ctx, http.MethodPost, "/containers/"+url.PathEscape(containerID)+"/exec", map[string]any{
		"AttachStdin":  false,
		"AttachStdout": true,
		"AttachStderr": true,
		"Tty":          false,
		"Cmd":          cmd,
		"Env":          cleanSystemEnv(),
		"WorkingDir":   "/",
		"User":         d.user,
	}, &execResp)
	if err != nil {
		return 0, "", err
	}
	if status < 200 || status >= 300 || execResp.ID == "" {
		return 0, "", formatDockerError("internal exec create", status, raw)
	}

	startCtx, cancel := d.withControlTimeout(ctx)
	defer cancel()

	startBody, _ := json.Marshal(map[string]any{
		"Detach": false,
		"Tty":    false,
	})
	startReq, err := http.NewRequestWithContext(startCtx, http.MethodPost, d.apiURL("/exec/"+url.PathEscape(execResp.ID)+"/start"), bytes.NewReader(startBody))
	if err != nil {
		return 0, "", err
	}
	startReq.Header.Set("Content-Type", "application/json")

	resp, err := d.client.Do(startReq)
	if err != nil {
		return 0, "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errRaw, _ := io.ReadAll(io.LimitReader(resp.Body, maxControlResponseBytes))
		return 0, "", formatDockerError("internal exec start", resp.StatusCode, errRaw)
	}

	outBuf := limitedBuffer{max: maxOut}
	errBuf := limitedBuffer{max: maxOut}
	if err := demuxDockerStream(resp.Body, &outBuf, &errBuf); err != nil {
		return 0, "", err
	}
	exitCode, err := d.inspectExecWithPoll(startCtx, execResp.ID)
	if err != nil {
		return 0, outBuf.String(), err
	}
	return exitCode, outBuf.String(), nil
}

func (d *ContainerDriver) verifyWorkspaceMountLocked(ctx context.Context, containerID, slug, wsDir string) error {
	if d.getVerifiedMarker(slug) == containerID {
		return nil
	}
	root, err := os.OpenRoot(wsDir)
	if err != nil {
		return fmt.Errorf("open workspace root for mount verification: %w", err)
	}
	defer root.Close()

	markerName := mountCheckPrefix + randomHex(8)
	markerVal := "camelrun-marker-" + randomHex(16)
	if err := d.writeFileRoot(root, markerName, []byte(markerVal+"\n")); err != nil {
		return fmt.Errorf("write mount verification marker: %w", err)
	}
	defer func() { _ = root.Remove(markerName) }()

	exitCode, stdout, err := d.runInternalExec(ctx, containerID, []string{
		"/bin/sh", "-c", markerReadScript, "_", "/workspace/" + markerName,
	}, 4096)
	if err != nil {
		return fmt.Errorf("workspace mount verification failed (container=%s): %w", containerID, err)
	}
	if exitCode != 0 || strings.TrimSpace(stdout) != markerVal {
		return fmt.Errorf("workspace mount verification failed: host marker file is not visible inside container %s (exit=%d)", containerID, exitCode)
	}
	d.setVerifiedMarker(slug, containerID)
	return nil
}

func (d *ContainerDriver) ensureExistingContainerLocked(ctx context.Context, ag *model.AgentConfig, name, slug, wsDir string) (containerID string, needCreate bool, err error) {
	status, insp, raw, err := d.inspectContainer(ctx, name)
	if err != nil {
		return "", false, err
	}
	if status == http.StatusNotFound {
		return "", true, nil
	}
	if status < 200 || status >= 300 {
		return "", false, formatDockerError("inspect", status, raw)
	}
	if !isManagedContainer(insp, ag.ID) {
		return "", false, fmt.Errorf("refusing foreign container %q: missing or mismatched camelrun ownership labels", name)
	}
	if insp.State.Dead {
		d.clearVerifiedMarker(slug)
		if err := d.removeContainer(ctx, insp.ID); err != nil {
			return "", false, err
		}
		return "", true, nil
	}
	mismatch, err := d.verifyContainerConfig(ctx, insp, wsDir)
	if err != nil {
		return "", false, err
	}
	if mismatch != "" {
		d.clearVerifiedMarker(slug)
		if err := d.removeContainer(ctx, insp.ID); err != nil {
			return "", false, err
		}
		return "", true, nil
	}

	cid := insp.ID
	switch {
	case insp.State.Running && !insp.State.Paused:
	case insp.State.Paused:
		d.clearVerifiedMarker(slug)
		if err := d.unpauseContainer(ctx, cid); err != nil {
			return "", false, err
		}
	default:
		d.clearVerifiedMarker(slug)
		startStatus, startRaw, err := d.startContainer(ctx, cid)
		if err != nil {
			return "", false, err
		}
		if startStatus == http.StatusNotFound {
			return "", true, nil
		}
		if (startStatus < 200 || startStatus >= 300) && startStatus != http.StatusNotModified {
			return "", false, formatDockerError("start", startStatus, startRaw)
		}
	}

	if err := d.verifyWorkspaceMountLocked(ctx, cid, slug, wsDir); err != nil {
		return "", false, err
	}
	return cid, false, nil
}

func (d *ContainerDriver) createAndStartContainerLocked(ctx context.Context, ag *model.AgentConfig, name, slug, wsDir string, allowConflictRetry bool) (string, error) {
	if d.PullPolicy == "always" {
		if err := d.pullImage(ctx, d.Image); err != nil {
			return "", err
		}
	}

	payload := d.buildCreateSpec(ag, wsDir)
	createPath := "/containers/create?name=" + url.QueryEscape(name)
	var createResp struct {
		ID string `json:"Id"`
	}
	cStatus, cRaw, err := d.doJSON(ctx, http.MethodPost, createPath, payload, &createResp)
	if err != nil {
		return "", err
	}
	if cStatus == http.StatusNotFound && d.PullPolicy != "never" {
		if err := d.pullImage(ctx, d.Image); err != nil {
			return "", err
		}
		createResp.ID = ""
		cStatus, cRaw, err = d.doJSON(ctx, http.MethodPost, createPath, payload, &createResp)
		if err != nil {
			return "", err
		}
	}

	switch {
	case cStatus >= 200 && cStatus < 300:
		cid := strings.TrimSpace(createResp.ID)
		if cid == "" {
			status, insp, raw, iErr := d.inspectContainer(ctx, name)
			if iErr != nil {
				return "", iErr
			}
			if status < 200 || status >= 300 {
				return "", formatDockerError("inspect after create", status, raw)
			}
			if !isManagedContainer(insp, ag.ID) {
				return "", fmt.Errorf("refusing foreign container %q: missing or mismatched camelrun ownership labels", name)
			}
			mismatch, err := d.verifyContainerConfig(ctx, insp, wsDir)
			if err != nil {
				return "", err
			}
			if mismatch != "" {
				return "", fmt.Errorf("newly created container %q failed config verification: %s", name, mismatch)
			}
			cid = insp.ID
		}
		d.clearVerifiedMarker(slug)
		startStatus, startRaw, err := d.startContainer(ctx, cid)
		if err != nil {
			return "", err
		}
		if (startStatus < 200 || startStatus >= 300) && startStatus != http.StatusNotModified {
			return "", formatDockerError("start", startStatus, startRaw)
		}
		if err := d.verifyWorkspaceMountLocked(ctx, cid, slug, wsDir); err != nil {
			return "", err
		}
		return cid, nil

	case cStatus == http.StatusConflict:
		status, insp, raw, err := d.inspectContainer(ctx, name)
		if err != nil {
			return "", err
		}
		if status == http.StatusNotFound && allowConflictRetry {
			return d.createAndStartContainerLocked(ctx, ag, name, slug, wsDir, false)
		}
		if status < 200 || status >= 300 {
			return "", formatDockerError("inspect after conflict", status, raw)
		}
		if !isManagedContainer(insp, ag.ID) {
			return "", fmt.Errorf("refusing foreign container %q: missing or mismatched camelrun ownership labels", name)
		}
		mismatch, err := d.verifyContainerConfig(ctx, insp, wsDir)
		if err != nil {
			return "", err
		}
		if mismatch != "" || insp.State.Dead {
			if !allowConflictRetry {
				if insp.State.Dead {
					return "", fmt.Errorf("container %q remained dead after conflict recreate", name)
				}
				return "", fmt.Errorf("container %q config mismatch after conflict recreate: %s", name, mismatch)
			}
			d.clearVerifiedMarker(slug)
			if err := d.removeContainer(ctx, insp.ID); err != nil {
				return "", err
			}
			return d.createAndStartContainerLocked(ctx, ag, name, slug, wsDir, false)
		}

		cid := insp.ID
		switch {
		case insp.State.Running && !insp.State.Paused:
		case insp.State.Paused:
			d.clearVerifiedMarker(slug)
			if err := d.unpauseContainer(ctx, cid); err != nil {
				return "", err
			}
		default:
			d.clearVerifiedMarker(slug)
			startStatus, startRaw, err := d.startContainer(ctx, cid)
			if err != nil {
				return "", err
			}
			if (startStatus < 200 || startStatus >= 300) && startStatus != http.StatusNotModified {
				return "", formatDockerError("start after conflict", startStatus, startRaw)
			}
		}
		if err := d.verifyWorkspaceMountLocked(ctx, cid, slug, wsDir); err != nil {
			return "", err
		}
		return cid, nil

	default:
		return "", formatDockerError("create", cStatus, cRaw)
	}
}

func (d *ContainerDriver) ensureWorkspaceAndContainerLocked(ctx context.Context, ag *model.AgentConfig) (containerID, wsDir string, err error) {
	wsDir, err = d.ensureHostWorkspaceLocked(ag)
	if err != nil {
		return "", "", err
	}
	slug, err := sanitizeAgentSlug(ag.ID)
	if err != nil {
		return "", "", err
	}
	name := "camelrun-agent-" + slug

	cid, needCreate, err := d.ensureExistingContainerLocked(ctx, ag, name, slug, wsDir)
	if err != nil {
		return "", "", err
	}
	if !needCreate {
		return cid, wsDir, nil
	}
	cid, err = d.createAndStartContainerLocked(ctx, ag, name, slug, wsDir, true)
	if err != nil {
		return "", "", err
	}
	return cid, wsDir, nil
}

func splitImageRef(image string) (fromImage, tag string) {
	if strings.Contains(image, "@") {
		return image, ""
	}
	lastSlash := strings.LastIndexByte(image, '/')
	lastColon := strings.LastIndexByte(image, ':')
	if lastColon > lastSlash {
		return image[:lastColon], image[lastColon+1:]
	}
	return image, "latest"
}

func (d *ContainerDriver) pullImage(ctx context.Context, image string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	pullCtx, cancel := context.WithTimeout(ctx, d.pullTimeout)
	defer cancel()

	fromImage, tag := splitImageRef(image)
	q := url.Values{}
	q.Set("fromImage", fromImage)
	if tag != "" {
		q.Set("tag", tag)
	}
	req, err := http.NewRequestWithContext(pullCtx, http.MethodPost, d.apiURL("/images/create?"+q.Encode()), nil)
	if err != nil {
		return err
	}
	resp, err := d.client.Do(req)
	if err != nil {
		return fmt.Errorf("pull image %q: %w", image, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, maxControlResponseBytes))
		return formatDockerError("pull image "+image, resp.StatusCode, raw)
	}

	scanner := bufio.NewScanner(io.LimitReader(resp.Body, maxPullResponseBytes))
	scanner.Buffer(make([]byte, 4096), 1<<20)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var frame struct {
			Error       string `json:"error"`
			ErrorDetail struct {
				Message string `json:"message"`
			} `json:"errorDetail"`
		}
		if json.Unmarshal([]byte(line), &frame) == nil {
			errMsg := strings.TrimSpace(frame.Error)
			if errMsg == "" {
				errMsg = strings.TrimSpace(frame.ErrorDetail.Message)
			}
			if errMsg != "" {
				return fmt.Errorf("container pull image %q: %s", image, errMsg)
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return fmt.Errorf("container pull image %q stream: %w", image, err)
	}
	return nil
}

// EnsureWorkspace idempotently provisions the host workspace directory and ensures
// the agent's hardened OCI container exists, matches policy, and is running.
func (d *ContainerDriver) EnsureWorkspace(ctx context.Context, ag *model.AgentConfig) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if ag == nil {
		return fmt.Errorf("agent config is required")
	}
	slug, err := sanitizeAgentSlug(ag.ID)
	if err != nil {
		return err
	}
	fence := d.getFence(slug)
	fence.opMu.RLock()
	defer fence.opMu.RUnlock()
	fence.ensureMu.Lock()
	defer fence.ensureMu.Unlock()

	_, _, err = d.ensureWorkspaceAndContainerLocked(ctx, ag)
	return err
}

func buildExecEnv(ag *model.AgentConfig, reqEnv map[string]string) []string {
	merged := map[string]string{
		"PATH":   "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		"HOME":   "/workspace",
		"TMPDIR": "/tmp",
	}
	if ag != nil && ag.Sandbox != nil {
		for k, v := range ag.Sandbox.Env {
			if isValidEnvKey(k) && !strings.ContainsRune(v, 0) {
				merged[k] = v
			}
		}
	}
	for k, v := range reqEnv {
		if isValidEnvKey(k) && !strings.ContainsRune(v, 0) {
			merged[k] = v
		}
	}
	keys := make([]string, 0, len(merged))
	for k := range merged {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, k+"="+merged[k])
	}
	return out
}

func isValidEnvKey(k string) bool {
	return k != "" && !strings.ContainsRune(k, '=') && !strings.ContainsRune(k, 0)
}

func demuxDockerStream(r io.Reader, stdout, stderr io.Writer) error {
	var hdr [8]byte
	scratch := make([]byte, 32*1024)
	for {
		_, err := io.ReadFull(r, hdr[:])
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		frameSize := binary.BigEndian.Uint32(hdr[4:8])
		switch hdr[0] {
		case 1:
			if frameSize == 0 {
				continue
			}
			n, copyErr := io.CopyBuffer(stdout, io.LimitReader(r, int64(frameSize)), scratch)
			if copyErr != nil {
				return copyErr
			}
			if n != int64(frameSize) {
				return io.ErrUnexpectedEOF
			}
		case 2:
			if frameSize == 0 {
				continue
			}
			n, copyErr := io.CopyBuffer(stderr, io.LimitReader(r, int64(frameSize)), scratch)
			if copyErr != nil {
				return copyErr
			}
			if n != int64(frameSize) {
				return io.ErrUnexpectedEOF
			}
		case 3:
			toRead := min(int64(frameSize), maxDaemonStreamErrBytes)
			msgBuf := make([]byte, toRead)
			if toRead > 0 {
				if _, err := io.ReadFull(r, msgBuf); err != nil {
					return err
				}
			}
			msg := strings.TrimSpace(string(msgBuf))
			if int64(frameSize) > maxDaemonStreamErrBytes {
				msg += "..."
			}
			if msg == "" {
				return fmt.Errorf("container daemon stream error")
			}
			return fmt.Errorf("container daemon stream error: %s", msg)
		default:
			return fmt.Errorf("unknown docker stdcopy stream type %d", hdr[0])
		}
	}
}

type pgidPrefixFilter struct {
	dst         io.Writer
	prefix      string
	pgid        *atomic.Int64
	established *atomic.Bool
	pending     []byte
	done        bool
}

func newPGIDPrefixFilter(dst io.Writer, nonce string, pgid *atomic.Int64, established *atomic.Bool) *pgidPrefixFilter {
	return &pgidPrefixFilter{
		dst:         dst,
		prefix:      pgidSentinelPrefix + nonce + ":",
		pgid:        pgid,
		established: established,
	}
}

func (f *pgidPrefixFilter) Write(p []byte) (int, error) {
	if f.done {
		return f.dst.Write(p)
	}
	origLen := len(p)
	f.pending = append(f.pending, p...)

	// Before we even see a newline, check whether pending can still match prefix.
	prefixBytes := []byte(f.prefix)
	if len(f.pending) < len(prefixBytes) {
		if !bytes.Equal(f.pending, prefixBytes[:len(f.pending)]) {
			if err := f.flushPending(); err != nil {
				return 0, err
			}
		}
		return origLen, nil
	}
	if !bytes.HasPrefix(f.pending, prefixBytes) {
		if err := f.flushPending(); err != nil {
			return 0, err
		}
		return origLen, nil
	}

	nlIdx := bytes.IndexByte(f.pending, '\n')
	if nlIdx < 0 {
		if len(f.pending) > 128 {
			if err := f.flushPending(); err != nil {
				return 0, err
			}
		}
		return origLen, nil
	}

	line := bytes.TrimSuffix(f.pending[:nlIdx], []byte("\r"))
	pidStr := strings.TrimSpace(string(line[len(prefixBytes):]))
	if parsed, err := strconv.ParseInt(pidStr, 10, 64); err == nil && parsed > 1 {
		f.pgid.Store(parsed)
		if f.established != nil {
			f.established.Store(true)
		}
	}
	rest := f.pending[nlIdx+1:]
	f.pending = nil
	f.done = true
	if len(rest) > 0 {
		if _, err := f.dst.Write(rest); err != nil {
			return 0, err
		}
	}
	return origLen, nil
}

func (f *pgidPrefixFilter) flushPending() error {
	f.done = true
	if len(f.pending) == 0 {
		return nil
	}
	buf := f.pending
	f.pending = nil
	_, err := f.dst.Write(buf)
	return err
}

func (f *pgidPrefixFilter) Flush() {
	if !f.done && len(f.pending) > 0 {
		_ = f.flushPending()
	}
}

func (d *ContainerDriver) execTimeoutSeconds(reqTimeout int) int {
	if reqTimeout <= 0 {
		return defaultExecTimeoutSeconds
	}
	if reqTimeout > maxExecTimeoutSeconds {
		return maxExecTimeoutSeconds
	}
	return reqTimeout
}

func (d *ContainerDriver) inspectExecOnce(ctx context.Context, execID string) (running bool, exitCode int, err error) {
	var insp struct {
		Running  bool `json:"Running"`
		ExitCode int  `json:"ExitCode"`
	}
	status, raw, err := d.doJSON(ctx, http.MethodGet, "/exec/"+url.PathEscape(execID)+"/json", nil, &insp)
	if err != nil {
		return false, 0, err
	}
	if status < 200 || status >= 300 {
		return false, 0, formatDockerError("exec inspect", status, raw)
	}
	return insp.Running, insp.ExitCode, nil
}

func (d *ContainerDriver) inspectExecWithPoll(ctx context.Context, execID string) (int, error) {
	backoffs := []time.Duration{
		10 * time.Millisecond,
		25 * time.Millisecond,
		50 * time.Millisecond,
		100 * time.Millisecond,
		100 * time.Millisecond,
		100 * time.Millisecond,
		200 * time.Millisecond,
		200 * time.Millisecond,
		200 * time.Millisecond,
		250 * time.Millisecond,
		250 * time.Millisecond,
		250 * time.Millisecond,
		250 * time.Millisecond,
	}
	for i := 0; i <= len(backoffs); i++ {
		running, exitCode, err := d.inspectExecOnce(ctx, execID)
		if err != nil {
			return 0, err
		}
		if !running {
			return exitCode, nil
		}
		if i == len(backoffs) {
			break
		}
		timer := time.NewTimer(backoffs[i])
		select {
		case <-ctx.Done():
			timer.Stop()
			return 0, ctx.Err()
		case <-timer.C:
		}
	}
	return 0, fmt.Errorf("container exec %s did not finish inspecting exit status", execID)
}

func (d *ContainerDriver) waitExecStopped(ctx context.Context, execID string, maxWait time.Duration) (bool, error) {
	if maxWait <= 0 {
		maxWait = defaultExecGrace
	}
	deadline := time.Now().Add(maxWait)
	step := 15 * time.Millisecond
	for {
		running, _, err := d.inspectExecOnce(ctx, execID)
		if err != nil {
			return false, err
		}
		if !running {
			return true, nil
		}
		rem := time.Until(deadline)
		if rem <= 0 {
			return false, nil
		}
		wait := min(step, rem)
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return false, ctx.Err()
		case <-timer.C:
		}
		if step < 150*time.Millisecond {
			step *= 2
		}
	}
}

func (d *ContainerDriver) terminateExecOutOfBand(containerID, slug, dockerExecID string, pgid int64, pgidEstablished bool) error {
	cleanupTimeout := min(max(d.controlTimeout, 10*time.Second), 15*time.Second)
	cleanupCtx, cancel := context.WithTimeout(context.Background(), cleanupTimeout)
	defer cancel()

	var killErr error
	killConfirmed := false
	if pgidEstablished && pgid > 1 {
		pgStr := strconv.FormatInt(pgid, 10)
		for attempt := 0; attempt < 3; attempt++ {
			exitCode, _, err := d.runInternalExec(cleanupCtx, containerID, []string{
				"/bin/sh", "-c", killPGIDScript, "_", pgStr,
			}, 4096)
			if err == nil && exitCode == 0 {
				killErr = nil
				killConfirmed = true
				break
			}
			if err != nil {
				killErr = err
			} else {
				killErr = fmt.Errorf("process group %d still had live processes (kill exit=%d)", pgid, exitCode)
			}
			if attempt < 2 {
				timer := time.NewTimer(time.Duration(attempt+1) * 50 * time.Millisecond)
				select {
				case <-cleanupCtx.Done():
					timer.Stop()
				case <-timer.C:
				}
				if cleanupCtx.Err() != nil {
					break
				}
			}
		}
	}

	stopped := false
	var inspectErr error
	if killConfirmed && dockerExecID != "" {
		stopped, inspectErr = d.waitExecStopped(cleanupCtx, dockerExecID, max(d.execGrace, 500*time.Millisecond))
	}
	if killConfirmed && stopped {
		return nil
	}

	d.clearVerifiedMarker(slug)
	if restartErr := d.restartContainer(cleanupCtx, containerID); restartErr != nil {
		if !pgidEstablished || pgid <= 1 {
			return fmt.Errorf("exec process group unknown/unestablished and container restart fallback failed: %w", restartErr)
		}
		if killErr != nil {
			return fmt.Errorf("kill failed (%v) and container restart fallback failed: %w", killErr, restartErr)
		}
		if inspectErr != nil {
			return fmt.Errorf("exec confirm failed (%v) and container restart fallback failed: %w", inspectErr, restartErr)
		}
		return fmt.Errorf("exec remained running and container restart fallback failed: %w", restartErr)
	}
	return nil
}

func joinTermErr(baseErr, termErr error) error {
	if termErr == nil {
		return baseErr
	}
	return errors.Join(baseErr, fmt.Errorf("out-of-band exec cleanup failed: %w", termErr))
}

func (d *ContainerDriver) resolveExecWorkdir(wsDir, reqWorkdir string) (string, error) {
	rel, err := SafeRelPath(reqWorkdir)
	if err != nil {
		return "", err
	}
	if rel == "." {
		return "/workspace", nil
	}
	root, err := os.OpenRoot(wsDir)
	if err != nil {
		return "", fmt.Errorf("open workspace root: %w", err)
	}
	defer root.Close()

	dirFh, openErr := root.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if openErr != nil {
		if errors.Is(openErr, os.ErrNotExist) {
			return "", fmt.Errorf("invalid_workdir: %q does not exist", reqWorkdir)
		}
		if errors.Is(openErr, syscall.ENOTDIR) {
			return "", fmt.Errorf("invalid_workdir: %q is not a directory", reqWorkdir)
		}
		return "", fmt.Errorf("invalid_workdir: %w", openErr)
	}
	fi, statErr := dirFh.Stat()
	_ = dirFh.Close()
	if statErr != nil {
		return "", fmt.Errorf("invalid_workdir: %w", statErr)
	}
	if !fi.IsDir() {
		return "", fmt.Errorf("invalid_workdir: %q is not a directory", reqWorkdir)
	}
	return path.Join("/workspace", rel), nil
}

type execClaimRecord struct {
	ExecID       string `json:"execId"`
	ContainerID  string `json:"containerId"`
	DockerExecID string `json:"dockerExecId,omitempty"`
	StartedAt    string `json:"startedAt"`
}

func (d *ContainerDriver) writeFileAtomic0600(dir, targetPath string, data []byte) error {
	tmp, err := os.CreateTemp(dir, ".tmp-receipt-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, targetPath); err != nil {
		return err
	}
	cleanupTmp = false
	if err := d.syncDir(dir); err != nil {
		return fmt.Errorf("sync receipts dir after rename: %w", err)
	}
	return nil
}

func execReceiptPaths(dir, execID string) (receiptPath, claimPath string) {
	sum := sha256.Sum256([]byte(execID))
	stem := hex.EncodeToString(sum[:])
	return filepath.Join(dir, stem+".json"), filepath.Join(dir, stem+".claim")
}

func (d *ContainerDriver) loadExecReceipt(agentID, execID string) (ExecResult, bool, error) {
	if execID == "" {
		return ExecResult{}, false, nil
	}
	dir, err := d.receiptsDir(agentID)
	if err != nil {
		return ExecResult{}, false, err
	}
	receiptPath, claimPath := execReceiptPaths(dir, execID)
	raw, err := os.ReadFile(receiptPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ExecResult{}, false, nil
		}
		return ExecResult{}, false, fmt.Errorf("%w: failed to read exec receipt: %v", ErrExecAmbiguous, err)
	}
	var cached ExecResult
	if err := json.Unmarshal(raw, &cached); err != nil {
		return ExecResult{}, false, fmt.Errorf("%w: corrupt exec receipt: %v", ErrExecAmbiguous, err)
	}
	_ = os.Remove(claimPath)
	return cached, true, nil
}

func (d *ContainerDriver) hasExecClaim(agentID, execID string) (bool, error) {
	if execID == "" {
		return false, nil
	}
	dir, err := d.receiptsDir(agentID)
	if err != nil {
		return false, err
	}
	_, claimPath := execReceiptPaths(dir, execID)
	_, err = os.Lstat(claimPath)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return false, fmt.Errorf("stat exec claim: %w", err)
}

func (d *ContainerDriver) claimExecID(agentID, execID, containerID string) (string, error) {
	dir, err := d.ensureReceiptsDir(agentID)
	if err != nil {
		return "", fmt.Errorf("prepare exec receipts dir: %w", err)
	}
	_, claimPath := execReceiptPaths(dir, execID)
	fh, err := os.OpenFile(claimPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return "", fmt.Errorf("%w: previous attempt with this exec id did not complete; not re-running", ErrExecAmbiguous)
		}
		return "", fmt.Errorf("create exec claim: %w", err)
	}
	rec := execClaimRecord{
		ExecID:      execID,
		ContainerID: containerID,
		StartedAt:   time.Now().UTC().Format(time.RFC3339Nano),
	}
	payload, mErr := json.Marshal(rec)
	if mErr != nil {
		_ = fh.Close()
		_ = os.Remove(claimPath)
		return "", fmt.Errorf("marshal exec claim: %w", mErr)
	}
	if err := fh.Chmod(0o600); err != nil {
		_ = fh.Close()
		_ = os.Remove(claimPath)
		return "", fmt.Errorf("chmod exec claim: %w", err)
	}
	if _, err := fh.Write(payload); err != nil {
		_ = fh.Close()
		return "", fmt.Errorf("write exec claim: %w", err)
	}
	if err := fh.Sync(); err != nil {
		_ = fh.Close()
		return "", fmt.Errorf("sync exec claim: %w", err)
	}
	if err := fh.Close(); err != nil {
		return "", fmt.Errorf("close exec claim: %w", err)
	}
	if err := d.syncDir(dir); err != nil {
		return "", fmt.Errorf("sync exec claim dir: %w", err)
	}
	return claimPath, nil
}

func (d *ContainerDriver) updateExecClaim(claimPath, execID, containerID, dockerExecID string) error {
	rec := execClaimRecord{
		ExecID:       execID,
		ContainerID:  containerID,
		DockerExecID: dockerExecID,
		StartedAt:    time.Now().UTC().Format(time.RFC3339Nano),
	}
	payload, err := json.Marshal(rec)
	if err != nil {
		return fmt.Errorf("marshal exec claim update: %w", err)
	}
	if err := d.writeFileAtomic0600(filepath.Dir(claimPath), claimPath, payload); err != nil {
		return fmt.Errorf("update exec claim: %w", err)
	}
	return nil
}

func (d *ContainerDriver) saveExecReceipt(agentID, execID string, res ExecResult) error {
	if execID == "" {
		return nil
	}
	dir, err := d.ensureReceiptsDir(agentID)
	if err != nil {
		return fmt.Errorf("prepare exec receipts dir: %w", err)
	}
	receiptPath, _ := execReceiptPaths(dir, execID)
	b, err := json.Marshal(res)
	if err != nil {
		return fmt.Errorf("marshal exec receipt: %w", err)
	}
	if err := d.writeFileAtomic0600(dir, receiptPath, b); err != nil {
		return fmt.Errorf("persist exec receipt: %w", err)
	}
	return nil
}

// Exec executes a command inside the agent's OCI container in its own session/process group
// with server-enforced timeout/cancellation kill, demultiplexed output caps, and atomic ExecID receipts.
func (d *ContainerDriver) Exec(ctx context.Context, ag *model.AgentConfig, req ExecRequest) (ExecResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return ExecResult{}, err
	}
	if ag == nil {
		return ExecResult{}, fmt.Errorf("agent config is required")
	}
	slug, err := sanitizeAgentSlug(ag.ID)
	if err != nil {
		return ExecResult{}, err
	}

	fence := d.getFence(slug)
	fence.opMu.RLock()
	defer fence.opMu.RUnlock()

	fence.ensureMu.Lock()
	containerID, wsDir, err := d.ensureWorkspaceAndContainerLocked(ctx, ag)
	fence.ensureMu.Unlock()
	if err != nil {
		return ExecResult{}, err
	}

	var claimPath string
	if req.ExecID != "" {
		select {
		case fence.execGate <- struct{}{}:
			defer func() { <-fence.execGate }()
		case <-ctx.Done():
			return ExecResult{}, ctx.Err()
		}
		if err := ctx.Err(); err != nil {
			return ExecResult{}, err
		}

		cached, ok, err := d.loadExecReceipt(ag.ID, req.ExecID)
		if err != nil {
			return ExecResult{}, err
		}
		if ok {
			return cached, nil
		}
		claimed, err := d.hasExecClaim(ag.ID, req.ExecID)
		if err != nil {
			return ExecResult{}, err
		}
		if claimed {
			return ExecResult{}, fmt.Errorf("%w: previous attempt with this exec id did not complete; not re-running", ErrExecAmbiguous)
		}
	}

	containerWorkdir, err := d.resolveExecWorkdir(wsDir, req.Workdir)
	if err != nil {
		return ExecResult{}, err
	}

	if req.ExecID != "" {
		claimPath, err = d.claimExecID(ag.ID, req.ExecID, containerID)
		if err != nil {
			return ExecResult{}, err
		}
	}

	timeout := time.Duration(d.execTimeoutSeconds(req.TimeoutSeconds)) * time.Second
	if deadline, ok := ctx.Deadline(); ok {
		if rem := time.Until(deadline); rem > 0 && rem < timeout {
			timeout = rem
		}
	}

	pgidNonce := randomHex(8)
	wrappedCmd := []string{
		"/bin/sh", "-c",
		execLauncherScript,
		"_",
		pgidNonce,
		req.Command,
	}

	var execResp struct {
		ID string `json:"Id"`
	}
	status, raw, err := d.doJSON(ctx, http.MethodPost, "/containers/"+url.PathEscape(containerID)+"/exec", map[string]any{
		"AttachStdin":  false,
		"AttachStdout": true,
		"AttachStderr": true,
		"Tty":          false,
		"Cmd":          wrappedCmd,
		"Env":          buildExecEnv(ag, req.Env),
		"WorkingDir":   containerWorkdir,
		"User":         d.user,
	}, &execResp)
	if err != nil {
		return ExecResult{}, err
	}
	if status < 200 || status >= 300 || execResp.ID == "" {
		return ExecResult{}, formatDockerError("exec create", status, raw)
	}
	if claimPath != "" {
		if err := d.updateExecClaim(claimPath, req.ExecID, containerID, execResp.ID); err != nil {
			return ExecResult{}, err
		}
	}

	execCtx, execCancel := context.WithTimeout(ctx, timeout)
	defer execCancel()

	startBody, _ := json.Marshal(map[string]any{
		"Detach": false,
		"Tty":    false,
	})
	startReq, err := http.NewRequestWithContext(execCtx, http.MethodPost, d.apiURL("/exec/"+url.PathEscape(execResp.ID)+"/start"), bytes.NewReader(startBody))
	if err != nil {
		return ExecResult{}, err
	}
	startReq.Header.Set("Content-Type", "application/json")

	start := time.Now()
	resp, err := d.client.Do(startReq)
	if err != nil {
		dur := max(int64(1), time.Since(start).Milliseconds())
		ctxErr, execCtxErr := ctx.Err(), execCtx.Err()
		termErr := d.terminateExecOutOfBand(containerID, slug, execResp.ID, 0, false)
		if errors.Is(ctxErr, context.Canceled) {
			return ExecResult{}, joinTermErr(context.Canceled, termErr)
		}
		if errors.Is(execCtxErr, context.DeadlineExceeded) || errors.Is(ctxErr, context.DeadlineExceeded) {
			return ExecResult{ExitCode: 124, DurationMs: dur}, joinTermErr(context.DeadlineExceeded, termErr)
		}
		return ExecResult{}, joinTermErr(err, termErr)
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errRaw, _ := io.ReadAll(io.LimitReader(resp.Body, maxControlResponseBytes))
		_ = resp.Body.Close()
		return ExecResult{}, formatDockerError("exec start", resp.StatusCode, errRaw)
	}

	limit := d.maxOutputBytes()
	outBuf := limitedBuffer{max: limit}
	errBuf := limitedBuffer{max: limit}
	var pgid atomic.Int64
	var pgidEstablished atomic.Bool
	pgidFilter := newPGIDPrefixFilter(&outBuf, pgidNonce, &pgid, &pgidEstablished)

	demuxErr := demuxDockerStream(resp.Body, pgidFilter, &errBuf)
	_ = resp.Body.Close()
	pgidFilter.Flush()
	dur := max(int64(1), time.Since(start).Milliseconds())

	if errors.Is(ctx.Err(), context.Canceled) {
		termErr := d.terminateExecOutOfBand(containerID, slug, execResp.ID, pgid.Load(), pgidEstablished.Load())
		return ExecResult{}, joinTermErr(context.Canceled, termErr)
	}
	if errors.Is(execCtx.Err(), context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		termErr := d.terminateExecOutOfBand(containerID, slug, execResp.ID, pgid.Load(), pgidEstablished.Load())
		return ExecResult{
			ExitCode:   124,
			Stdout:     outBuf.StringWithNote(),
			Stderr:     errBuf.StringWithNote(),
			DurationMs: dur,
			Truncated:  outBuf.truncated || errBuf.truncated,
		}, joinTermErr(context.DeadlineExceeded, termErr)
	}
	if demuxErr != nil {
		termErr := d.terminateExecOutOfBand(containerID, slug, execResp.ID, pgid.Load(), pgidEstablished.Load())
		return ExecResult{}, joinTermErr(fmt.Errorf("container exec stream: %w", demuxErr), termErr)
	}

	exitCode, err := d.inspectExecWithPoll(execCtx, execResp.ID)
	if err != nil {
		ctxErr, execCtxErr := ctx.Err(), execCtx.Err()
		termErr := d.terminateExecOutOfBand(containerID, slug, execResp.ID, pgid.Load(), pgidEstablished.Load())
		if errors.Is(ctxErr, context.Canceled) {
			return ExecResult{}, joinTermErr(context.Canceled, termErr)
		}
		if errors.Is(execCtxErr, context.DeadlineExceeded) || errors.Is(ctxErr, context.DeadlineExceeded) {
			return ExecResult{
				ExitCode:   124,
				Stdout:     outBuf.StringWithNote(),
				Stderr:     errBuf.StringWithNote(),
				DurationMs: dur,
				Truncated:  outBuf.truncated || errBuf.truncated,
			}, joinTermErr(context.DeadlineExceeded, termErr)
		}
		return ExecResult{}, joinTermErr(err, termErr)
	}

	res := ExecResult{
		ExitCode:   exitCode,
		Stdout:     outBuf.StringWithNote(),
		Stderr:     errBuf.StringWithNote(),
		DurationMs: dur,
		Truncated:  outBuf.truncated || errBuf.truncated,
	}
	if req.ExecID != "" {
		if err := d.saveExecReceipt(ag.ID, req.ExecID, res); err != nil {
			return ExecResult{}, err
		}
		_ = os.Remove(claimPath)
	}
	return res, nil
}

func (d *ContainerDriver) openWorkspaceRootLocked(ctx context.Context, fence *agentFence, ag *model.AgentConfig) (*os.Root, string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	fence.ensureMu.Lock()
	wsDir, err := d.ensureHostWorkspaceLocked(ag)
	fence.ensureMu.Unlock()
	if err != nil {
		return nil, "", err
	}
	root, err := os.OpenRoot(wsDir)
	if err != nil {
		return nil, "", fmt.Errorf("open workspace root: %w", err)
	}
	return root, wsDir, nil
}

func (d *ContainerDriver) mkdirAllRoot(root *os.Root, relDir string) error {
	if relDir == "" || relDir == "." {
		return nil
	}
	parts := strings.Split(relDir, "/")
	cur := ""
	for _, p := range parts {
		if p == "" || p == "." {
			continue
		}
		if cur == "" {
			cur = p
		} else {
			cur = cur + "/" + p
		}
		fi, err := root.Stat(cur)
		if err == nil {
			if !fi.IsDir() {
				return fmt.Errorf("%q is not a directory", cur)
			}
			continue
		}
		if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if mkErr := root.Mkdir(cur, 0o755); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
			return mkErr
		}
		if d.chownUID >= 0 && d.chownGID >= 0 {
			dirFh, openErr := root.OpenFile(cur, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
			if openErr != nil {
				return fmt.Errorf("open created dir %q for chown: %w", cur, openErr)
			}
			chownErr := dirFh.Chown(d.chownUID, d.chownGID)
			_ = dirFh.Close()
			if chownErr != nil {
				return fmt.Errorf("chown created dir %q: %w", cur, chownErr)
			}
		}
	}
	return nil
}

func (d *ContainerDriver) writeFileRoot(root *os.Root, rel string, data []byte) error {
	// Open without O_TRUNC and with O_NONBLOCK|O_NOFOLLOW so FIFOs/devices cannot block
	// or get truncated before we verify the opened descriptor is a regular file.
	fh, err := root.OpenFile(rel, os.O_WRONLY|os.O_CREATE|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0o644)
	if err != nil {
		if errors.Is(err, syscall.ENXIO) {
			return fmt.Errorf("write %s: not a regular file", rel)
		}
		return err
	}
	fi, statErr := fh.Stat()
	if statErr != nil {
		_ = fh.Close()
		return statErr
	}
	if !fi.Mode().IsRegular() {
		_ = fh.Close()
		return fmt.Errorf("write %s: not a regular file", rel)
	}
	if err := fh.Truncate(0); err != nil {
		_ = fh.Close()
		return err
	}
	if _, err := fh.Write(data); err != nil {
		_ = fh.Close()
		return err
	}
	if d.chownUID >= 0 && d.chownGID >= 0 {
		if err := fh.Chown(d.chownUID, d.chownGID); err != nil {
			_ = fh.Close()
			return fmt.Errorf("chown %s: %w", rel, err)
		}
	}
	return fh.Close()
}

// ReadFile reads a workspace file safely from the host bind-mount using os.Root with O_NONBLOCK,
// verifying the opened descriptor is a regular file before reading and rejecting symlink escapes.
func (d *ContainerDriver) ReadFile(ctx context.Context, ag *model.AgentConfig, relPath string) ([]byte, error) {
	if ag == nil {
		return nil, fmt.Errorf("agent config is required")
	}
	rel, err := SafeRelPath(relPath)
	if err != nil {
		return nil, err
	}
	if rel == "." {
		return nil, fmt.Errorf("invalid_path: file path is required")
	}
	slug, err := sanitizeAgentSlug(ag.ID)
	if err != nil {
		return nil, err
	}
	fence := d.getFence(slug)
	fence.opMu.RLock()
	defer fence.opMu.RUnlock()

	root, _, err := d.openWorkspaceRootLocked(ctx, fence, ag)
	if err != nil {
		return nil, err
	}
	defer root.Close()

	fh, err := root.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	defer fh.Close()

	fi, err := fh.Stat()
	if err != nil {
		return nil, err
	}
	if fi.IsDir() {
		return nil, fmt.Errorf("read %s: is a directory", relPath)
	}
	if !fi.Mode().IsRegular() {
		return nil, fmt.Errorf("read %s: not a regular file", relPath)
	}

	limit := d.maxOutputBytes()
	raw, err := io.ReadAll(io.LimitReader(fh, int64(limit)+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > limit {
		raw = append(raw[:limit], []byte(fmt.Sprintf("\n[truncated: file exceeded %d byte limit]", limit))...)
	}
	return raw, nil
}

// WriteFile writes a workspace file safely inside the host bind-mount using os.Root with O_NONBLOCK,
// verifying the opened descriptor is a regular file before truncating/writing.
func (d *ContainerDriver) WriteFile(ctx context.Context, ag *model.AgentConfig, relPath string, data []byte) error {
	if ag == nil {
		return fmt.Errorf("agent config is required")
	}
	rel, err := SafeRelPath(relPath)
	if err != nil {
		return err
	}
	if rel == "." {
		return fmt.Errorf("invalid_path: file path is required")
	}
	slug, err := sanitizeAgentSlug(ag.ID)
	if err != nil {
		return err
	}
	fence := d.getFence(slug)
	fence.opMu.RLock()
	defer fence.opMu.RUnlock()

	root, _, err := d.openWorkspaceRootLocked(ctx, fence, ag)
	if err != nil {
		return err
	}
	defer root.Close()

	if parent := path.Dir(rel); parent != "." {
		if err := d.mkdirAllRoot(root, parent); err != nil {
			return err
		}
	}
	return d.writeFileRoot(root, rel, data)
}

// ListDir lists entries in a workspace directory safely in batches using os.Root,
// requiring a directory descriptor and capping entry count and byte budget.
func (d *ContainerDriver) ListDir(ctx context.Context, ag *model.AgentConfig, relPath string) ([]FileEntry, error) {
	if ag == nil {
		return nil, fmt.Errorf("agent config is required")
	}
	rel, err := SafeRelPath(relPath)
	if err != nil {
		return nil, err
	}
	slug, err := sanitizeAgentSlug(ag.ID)
	if err != nil {
		return nil, err
	}
	fence := d.getFence(slug)
	fence.opMu.RLock()
	defer fence.opMu.RUnlock()

	root, _, err := d.openWorkspaceRootLocked(ctx, fence, ag)
	if err != nil {
		return nil, err
	}
	defer root.Close()

	dirFh, err := root.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	defer dirFh.Close()

	fi, err := dirFh.Stat()
	if err != nil {
		return nil, err
	}
	if !fi.IsDir() {
		return nil, fmt.Errorf("list %s: not a directory", relPath)
	}

	maxEntries := d.maxListEntries()
	maxBytes := d.maxOutputBytes()
	approxBytes := 16
	examined := 0
	var out []FileEntry

	for {
		if ctx != nil && ctx.Err() != nil {
			return nil, ctx.Err()
		}
		batchLimit := min(listDirBatchSize, maxEntries-examined+1)
		batch, readErr := dirFh.ReadDir(batchLimit)
		for _, ent := range batch {
			examined++
			if examined > maxEntries {
				return nil, fmt.Errorf("%w: directory %q exceeds max entries (%d)", ErrDirEntriesLimitExceeded, relPath, maxEntries)
			}
			name := ent.Name()
			if name == ".camelrun_exec" || strings.HasPrefix(name, mountCheckPrefix) {
				continue
			}
			entryPath := name
			if rel != "." {
				entryPath = path.Join(rel, name)
			}
			approxBytes += len(entryPath) + 40
			if approxBytes > maxBytes {
				return nil, fmt.Errorf("%w: directory %q exceeds listing output budget (%d bytes)", ErrDirEntriesLimitExceeded, relPath, maxBytes)
			}
			info, _ := ent.Info()
			var sz int64
			if info != nil {
				sz = info.Size()
			}
			out = append(out, FileEntry{
				Path:  entryPath,
				IsDir: ent.IsDir(),
				Size:  sz,
			})
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return nil, readErr
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, nil
}

// Destroy idempotently removes the verified owned container (404 treated as success)
// and deletes its host workspace directory and exec receipts under per-agent fencing.
func (d *ContainerDriver) Destroy(ctx context.Context, agentID string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	slug, err := sanitizeAgentSlug(agentID)
	if err != nil {
		return err
	}

	fence := d.getFence(slug)
	fence.opMu.Lock()
	defer fence.opMu.Unlock()

	name := "camelrun-agent-" + slug
	wsDir := filepath.Join(d.WorkspaceRoot, slug)
	receiptDir := filepath.Join(d.WorkspaceRoot, ".camelrun-receipts", slug)

	status, insp, raw, err := d.inspectContainer(ctx, name)
	if err != nil {
		return err
	}
	switch {
	case status >= 200 && status < 300:
		if !isManagedContainer(insp, agentID) {
			return fmt.Errorf("refusing to destroy foreign container %q: missing or mismatched camelrun ownership labels", name)
		}
		if insp.ID == "" {
			return fmt.Errorf("refusing to destroy container %q: missing container ID", name)
		}
		if err := d.removeContainer(ctx, insp.ID); err != nil {
			return err
		}
	case status == http.StatusNotFound:
	default:
		return formatDockerError("inspect before destroy", status, raw)
	}

	d.setSeeded(agentID, false)
	d.clearVerifiedMarker(slug)

	if err := os.RemoveAll(wsDir); err != nil {
		return err
	}
	return os.RemoveAll(receiptDir)
}
