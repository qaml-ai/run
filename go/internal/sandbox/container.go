package sandbox

import (
	"bufio"
	"bytes"
	"context"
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
	"strings"
	"sync"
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

	defaultNonRootUID = 65532
	defaultNonRootGID = 65532
)

// ContainerOptions configures a ContainerDriver backed by the Docker/Moby Engine HTTP API.
type ContainerOptions struct {
	Host           string
	Runtime        string
	Image          string
	MemoryMB       int
	CPUs           float64
	PidsLimit      int64
	Network        string
	WorkspaceRoot  string
	PullPolicy     string
	User           string
	MaxOutputBytes int
	ControlTimeout time.Duration
	PullTimeout    time.Duration
	ExecGrace      time.Duration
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
// Destroy removes both the container (DELETE ?force=1&v=1) and its host workspace directory,
// matching FakeDriver.Destroy semantics.
type ContainerDriver struct {
	Host           string
	Runtime        string
	Image          string
	MemoryMB       int
	CPUs           float64
	PidsLimit      int64
	Network        string
	WorkspaceRoot  string
	PullPolicy     string
	MaxOutputBytes int

	baseURL        string
	client         *http.Client
	user           string
	chownUID       int
	chownGID       int
	controlTimeout time.Duration
	pullTimeout    time.Duration
	execGrace      time.Duration

	mu     sync.Mutex
	seeded map[string]bool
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
		Host:           host,
		Runtime:        runtimeName,
		Image:          image,
		MemoryMB:       memoryMB,
		CPUs:           cpus,
		PidsLimit:      pidsLimit,
		Network:        network,
		WorkspaceRoot:  absRoot,
		PullPolicy:     pullPolicy,
		MaxOutputBytes: maxOut,
		baseURL:        baseURL,
		client:         &http.Client{Transport: transport},
		user:           user,
		chownUID:       chownUID,
		chownGID:       chownGID,
		controlTimeout: ctrlTimeout,
		pullTimeout:    pullTimeout,
		execGrace:      execGrace,
		seeded:         make(map[string]bool),
	}, nil
}

func parseContainerHost(raw string) (string, *http.Transport, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", nil, err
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
		return "", nil, fmt.Errorf("unsupported container host scheme %q", u.Scheme)
	}
}

func (d *ContainerDriver) maxOutputBytes() int {
	if d != nil && d.MaxOutputBytes > 0 {
		return d.MaxOutputBytes
	}
	return defaultMaxOutputBytes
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

type containerInspectResponse struct {
	ID    string `json:"Id"`
	State struct {
		Status  string `json:"Status"`
		Running bool   `json:"Running"`
		Paused  bool   `json:"Paused"`
		Dead    bool   `json:"Dead"`
	} `json:"State"`
}

type containerHostConfig struct {
	Binds          []string          `json:"Binds"`
	NetworkMode    string            `json:"NetworkMode"`
	Runtime        string            `json:"Runtime,omitempty"`
	CapDrop        []string          `json:"CapDrop"`
	SecurityOpt    []string          `json:"SecurityOpt"`
	Privileged     bool              `json:"Privileged"`
	ReadonlyRootfs bool              `json:"ReadonlyRootfs"`
	Tmpfs          map[string]string `json:"Tmpfs,omitempty"`
	Memory         int64             `json:"Memory"`
	MemorySwap     int64             `json:"MemorySwap"`
	NanoCpus       int64             `json:"NanoCpus"`
	PidsLimit      *int64            `json:"PidsLimit"`
	Init           *bool             `json:"Init"`
	PidMode        string            `json:"PidMode"`
	IpcMode        string            `json:"IpcMode"`
	UTSMode        string            `json:"UTSMode"`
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

func (d *ContainerDriver) buildCreateSpec(ag *model.AgentConfig, wsDir string) containerCreateRequest {
	initTrue := true
	pidsLimit := d.PidsLimit
	memBytes := int64(d.MemoryMB) * 1024 * 1024
	nanoCPUs := int64(math.Round(d.CPUs * 1e9))
	return containerCreateRequest{
		Image:      d.Image,
		User:       d.user,
		WorkingDir: "/workspace",
		Env: []string{
			"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
			"HOME=/workspace",
			"TMPDIR=/tmp",
		},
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

func (d *ContainerDriver) ensureHostWorkspace(ag *model.AgentConfig) (string, error) {
	if ag == nil {
		return "", fmt.Errorf("agent config is required")
	}
	wsDir, err := d.WorkspaceDir(ag.ID)
	if err != nil {
		return "", err
	}
	d.mu.Lock()
	defer d.mu.Unlock()

	if err := os.MkdirAll(d.WorkspaceRoot, 0o755); err != nil {
		return "", fmt.Errorf("create workspace root: %w", err)
	}
	if err := os.MkdirAll(wsDir, 0o755); err != nil {
		return "", fmt.Errorf("create agent workspace: %w", err)
	}
	if d.chownUID >= 0 && d.chownGID >= 0 {
		_ = os.Chown(wsDir, d.chownUID, d.chownGID)
	}
	if d.seeded[ag.ID] {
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
					continue
				}
				_ = d.writeFileRoot(root, rel, []byte(content))
			}
		}
	}
	d.seeded[ag.ID] = true
	return wsDir, nil
}

func (d *ContainerDriver) inspectContainer(ctx context.Context, name string) (int, containerInspectResponse, []byte, error) {
	var insp containerInspectResponse
	status, raw, err := d.doJSON(ctx, http.MethodGet, "/containers/"+url.PathEscape(name)+"/json", nil, &insp)
	return status, insp, raw, err
}

func (d *ContainerDriver) startContainer(ctx context.Context, name string) (int, []byte, error) {
	return d.doJSON(ctx, http.MethodPost, "/containers/"+url.PathEscape(name)+"/start", nil, nil)
}

func (d *ContainerDriver) unpauseContainer(ctx context.Context, name string) error {
	status, raw, err := d.doJSON(ctx, http.MethodPost, "/containers/"+url.PathEscape(name)+"/unpause", nil, nil)
	if err != nil {
		return err
	}
	if status >= 200 && status < 300 {
		return nil
	}
	return formatDockerError("unpause", status, raw)
}

func (d *ContainerDriver) removeContainer(ctx context.Context, name string) error {
	status, raw, err := d.doJSON(ctx, http.MethodDelete, "/containers/"+url.PathEscape(name)+"?force=1&v=1", nil, nil)
	if err != nil {
		return err
	}
	if status == http.StatusNotFound || (status >= 200 && status < 300) {
		return nil
	}
	return formatDockerError("remove", status, raw)
}

func (d *ContainerDriver) ensureRunningAfterConflict(ctx context.Context, name string) error {
	status, insp, raw, err := d.inspectContainer(ctx, name)
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		return formatDockerError("inspect after conflict", status, raw)
	}
	if insp.State.Running && !insp.State.Paused {
		return nil
	}
	if insp.State.Paused {
		return d.unpauseContainer(ctx, name)
	}
	startStatus, startRaw, err := d.startContainer(ctx, name)
	if err != nil {
		return err
	}
	if (startStatus >= 200 && startStatus < 300) || startStatus == http.StatusNotModified {
		return nil
	}
	return formatDockerError("start after conflict", startStatus, startRaw)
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
// the agent's hardened OCI container exists and is running.
func (d *ContainerDriver) EnsureWorkspace(ctx context.Context, ag *model.AgentConfig) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	wsDir, err := d.ensureHostWorkspace(ag)
	if err != nil {
		return err
	}
	name, err := d.ContainerName(ag.ID)
	if err != nil {
		return err
	}

	status, insp, raw, err := d.inspectContainer(ctx, name)
	if err != nil {
		return err
	}
	switch {
	case status >= 200 && status < 300:
		if insp.State.Running && !insp.State.Paused {
			return nil
		}
		if insp.State.Paused {
			return d.unpauseContainer(ctx, name)
		}
		if insp.State.Dead {
			if err := d.removeContainer(ctx, name); err != nil {
				return err
			}
		} else {
			startStatus, startRaw, err := d.startContainer(ctx, name)
			if err != nil {
				return err
			}
			if (startStatus >= 200 && startStatus < 300) || startStatus == http.StatusNotModified {
				return nil
			}
			if startStatus != http.StatusNotFound {
				return formatDockerError("start", startStatus, startRaw)
			}
		}
	case status != http.StatusNotFound:
		return formatDockerError("inspect", status, raw)
	}

	if d.PullPolicy == "always" {
		if err := d.pullImage(ctx, d.Image); err != nil {
			return err
		}
	}

	payload := d.buildCreateSpec(ag, wsDir)
	createPath := "/containers/create?name=" + url.QueryEscape(name)
	cStatus, cRaw, err := d.doJSON(ctx, http.MethodPost, createPath, payload, nil)
	if err != nil {
		return err
	}
	if cStatus == http.StatusNotFound && d.PullPolicy != "never" {
		if err := d.pullImage(ctx, d.Image); err != nil {
			return err
		}
		cStatus, cRaw, err = d.doJSON(ctx, http.MethodPost, createPath, payload, nil)
		if err != nil {
			return err
		}
	}

	switch {
	case cStatus >= 200 && cStatus < 300:
		startStatus, startRaw, err := d.startContainer(ctx, name)
		if err != nil {
			return err
		}
		if (startStatus >= 200 && startStatus < 300) || startStatus == http.StatusNotModified {
			return nil
		}
		return formatDockerError("start", startStatus, startRaw)
	case cStatus == http.StatusConflict:
		return d.ensureRunningAfterConflict(ctx, name)
	default:
		return formatDockerError("create", cStatus, cRaw)
	}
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
		if frameSize == 0 {
			continue
		}
		var dst io.Writer
		switch hdr[0] {
		case 1:
			dst = stdout
		case 2, 3:
			dst = stderr
		default:
			dst = io.Discard
		}
		n, copyErr := io.CopyBuffer(dst, io.LimitReader(r, int64(frameSize)), scratch)
		if copyErr != nil {
			return copyErr
		}
		if n != int64(frameSize) {
			return io.ErrUnexpectedEOF
		}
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

func (d *ContainerDriver) inspectExecWithPoll(ctx context.Context, execID string) (int, error) {
	type execInspect struct {
		Running  bool `json:"Running"`
		ExitCode int  `json:"ExitCode"`
	}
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
		var insp execInspect
		status, raw, err := d.doJSON(ctx, http.MethodGet, "/exec/"+url.PathEscape(execID)+"/json", nil, &insp)
		if err != nil {
			return 0, err
		}
		if status < 200 || status >= 300 {
			return 0, formatDockerError("exec inspect", status, raw)
		}
		if !insp.Running {
			return insp.ExitCode, nil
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
	fi, statErr := root.Stat(rel)
	if statErr == nil {
		if !fi.IsDir() {
			return "", fmt.Errorf("invalid_workdir: %q is not a directory", reqWorkdir)
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return "", fmt.Errorf("invalid_workdir: %w", statErr)
	}
	return path.Join("/workspace", rel), nil
}

func (d *ContainerDriver) loadExecReceipt(agentID, execID string) (ExecResult, bool) {
	if execID == "" {
		return ExecResult{}, false
	}
	dir, err := d.receiptsDir(agentID)
	if err != nil {
		return ExecResult{}, false
	}
	sum := sha256.Sum256([]byte(execID))
	p := filepath.Join(dir, hex.EncodeToString(sum[:])+".json")
	raw, err := os.ReadFile(p)
	if err != nil {
		return ExecResult{}, false
	}
	var cached ExecResult
	if json.Unmarshal(raw, &cached) != nil {
		return ExecResult{}, false
	}
	return cached, true
}

func (d *ContainerDriver) saveExecReceipt(agentID, execID string, res ExecResult) {
	if execID == "" {
		return
	}
	dir, err := d.receiptsDir(agentID)
	if err != nil {
		return
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return
	}
	sum := sha256.Sum256([]byte(execID))
	p := filepath.Join(dir, hex.EncodeToString(sum[:])+".json")
	if b, err := json.Marshal(res); err == nil {
		_ = os.WriteFile(p, b, 0o644)
	}
}

// Exec executes a command inside the agent's OCI container with a demultiplexed, byte-capped
// output stream, timeout enforcement, and replay-safe ExecID receipts.
func (d *ContainerDriver) Exec(ctx context.Context, ag *model.AgentConfig, req ExecRequest) (ExecResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := d.EnsureWorkspace(ctx, ag); err != nil {
		return ExecResult{}, err
	}
	if cached, ok := d.loadExecReceipt(ag.ID, req.ExecID); ok {
		return cached, nil
	}
	wsDir, err := d.WorkspaceDir(ag.ID)
	if err != nil {
		return ExecResult{}, err
	}
	containerWorkdir, err := d.resolveExecWorkdir(wsDir, req.Workdir)
	if err != nil {
		return ExecResult{}, err
	}
	name, err := d.ContainerName(ag.ID)
	if err != nil {
		return ExecResult{}, err
	}

	timeoutSec := d.execTimeoutSeconds(req.TimeoutSeconds)
	timeout := time.Duration(timeoutSec) * time.Second
	if deadline, ok := ctx.Deadline(); ok {
		if rem := time.Until(deadline); rem > 0 && rem < timeout {
			if remSec := int(rem / time.Second); remSec >= 1 && remSec < timeoutSec {
				timeoutSec = remSec
				timeout = rem
			}
		}
	}

	wrappedCmd := []string{
		"/bin/sh", "-c",
		fmt.Sprintf(
			"if command -v timeout >/dev/null 2>&1; then exec timeout -k 1 %d /bin/sh -c \"$1\"; "+
				"else /bin/sh -c \"$1\" & pid=$!; "+
				"(sleep %d & ks=$!; trap 'kill \"$ks\" 2>/dev/null; exit 0' TERM INT; wait \"$ks\" 2>/dev/null; "+
				"kill -TERM \"$pid\" 2>/dev/null; sleep 1 & ks2=$!; trap 'kill \"$ks2\" 2>/dev/null; exit 0' TERM INT; wait \"$ks2\" 2>/dev/null; "+
				"kill -KILL \"$pid\" 2>/dev/null) & killer=$!; "+
				"wait \"$pid\"; rc=$?; kill \"$killer\" 2>/dev/null; wait \"$killer\" 2>/dev/null; exit \"$rc\"; fi",
			timeoutSec, timeoutSec,
		),
		"sh",
		req.Command,
	}

	var execResp struct {
		ID string `json:"Id"`
	}
	status, raw, err := d.doJSON(ctx, http.MethodPost, "/containers/"+url.PathEscape(name)+"/exec", map[string]any{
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

	startCtx, startCancel := context.WithTimeout(ctx, timeout+d.execGrace)
	defer startCancel()

	startBody, _ := json.Marshal(map[string]any{
		"Detach": false,
		"Tty":    false,
	})
	startReq, err := http.NewRequestWithContext(startCtx, http.MethodPost, d.apiURL("/exec/"+url.PathEscape(execResp.ID)+"/start"), bytes.NewReader(startBody))
	if err != nil {
		return ExecResult{}, err
	}
	startReq.Header.Set("Content-Type", "application/json")

	start := time.Now()
	resp, err := d.client.Do(startReq)
	if err != nil {
		dur := max(int64(1), time.Since(start).Milliseconds())
		if errors.Is(startCtx.Err(), context.DeadlineExceeded) && ctx.Err() == nil {
			return ExecResult{ExitCode: 124, DurationMs: dur}, context.DeadlineExceeded
		}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return ExecResult{ExitCode: 124, DurationMs: dur}, context.DeadlineExceeded
		}
		return ExecResult{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errRaw, _ := io.ReadAll(io.LimitReader(resp.Body, maxControlResponseBytes))
		return ExecResult{}, formatDockerError("exec start", resp.StatusCode, errRaw)
	}

	limit := d.maxOutputBytes()
	outBuf := limitedBuffer{max: limit}
	errBuf := limitedBuffer{max: limit}
	demuxErr := demuxDockerStream(resp.Body, &outBuf, &errBuf)
	dur := max(int64(1), time.Since(start).Milliseconds())

	if demuxErr != nil {
		if errors.Is(ctx.Err(), context.Canceled) {
			return ExecResult{}, ctx.Err()
		}
		if errors.Is(startCtx.Err(), context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return ExecResult{
				ExitCode:   124,
				Stdout:     outBuf.StringWithNote(),
				Stderr:     errBuf.StringWithNote(),
				DurationMs: dur,
				Truncated:  outBuf.truncated || errBuf.truncated,
			}, context.DeadlineExceeded
		}
		return ExecResult{}, fmt.Errorf("container exec stream: %w", demuxErr)
	}

	exitCode, err := d.inspectExecWithPoll(ctx, execResp.ID)
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return ExecResult{
				ExitCode:   124,
				Stdout:     outBuf.StringWithNote(),
				Stderr:     errBuf.StringWithNote(),
				DurationMs: dur,
				Truncated:  outBuf.truncated || errBuf.truncated,
			}, context.DeadlineExceeded
		}
		return ExecResult{}, err
	}

	elapsed := time.Since(start)
	if (exitCode == 124 || exitCode == 137 || exitCode == 143) && elapsed >= timeout-200*time.Millisecond {
		return ExecResult{
			ExitCode:   124,
			Stdout:     outBuf.StringWithNote(),
			Stderr:     errBuf.StringWithNote(),
			DurationMs: dur,
			Truncated:  outBuf.truncated || errBuf.truncated,
		}, context.DeadlineExceeded
	}

	res := ExecResult{
		ExitCode:   exitCode,
		Stdout:     outBuf.StringWithNote(),
		Stderr:     errBuf.StringWithNote(),
		DurationMs: dur,
		Truncated:  outBuf.truncated || errBuf.truncated,
	}
	d.saveExecReceipt(ag.ID, req.ExecID, res)
	return res, nil
}

func (d *ContainerDriver) openWorkspaceRoot(ctx context.Context, ag *model.AgentConfig) (*os.Root, string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	wsDir, err := d.ensureHostWorkspace(ag)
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
		if _, err := root.Stat(cur); errors.Is(err, os.ErrNotExist) {
			if mkErr := root.Mkdir(cur, 0o755); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
				return mkErr
			}
			if d.chownUID >= 0 && d.chownGID >= 0 {
				_ = root.Chown(cur, d.chownUID, d.chownGID)
			}
		} else if err != nil {
			return err
		}
	}
	return nil
}

func (d *ContainerDriver) writeFileRoot(root *os.Root, rel string, data []byte) error {
	fh, err := root.OpenFile(rel, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	_, writeErr := fh.Write(data)
	closeErr := fh.Close()
	if writeErr != nil {
		return writeErr
	}
	if closeErr != nil {
		return closeErr
	}
	if d.chownUID >= 0 && d.chownGID >= 0 {
		_ = root.Chown(rel, d.chownUID, d.chownGID)
	}
	return nil
}

// ReadFile reads a workspace file safely from the host bind-mount using os.Root,
// rejecting absolute paths, '..' segments, and symlinks pointing outside the workspace.
func (d *ContainerDriver) ReadFile(ctx context.Context, ag *model.AgentConfig, relPath string) ([]byte, error) {
	rel, err := SafeRelPath(relPath)
	if err != nil {
		return nil, err
	}
	if rel == "." {
		return nil, fmt.Errorf("invalid_path: file path is required")
	}
	root, _, err := d.openWorkspaceRoot(ctx, ag)
	if err != nil {
		return nil, err
	}
	defer root.Close()

	fh, err := root.Open(rel)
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

// WriteFile writes a workspace file safely inside the host bind-mount using os.Root,
// creating parent directories and rejecting path/symlink escapes.
func (d *ContainerDriver) WriteFile(ctx context.Context, ag *model.AgentConfig, relPath string, data []byte) error {
	rel, err := SafeRelPath(relPath)
	if err != nil {
		return err
	}
	if rel == "." {
		return fmt.Errorf("invalid_path: file path is required")
	}
	root, _, err := d.openWorkspaceRoot(ctx, ag)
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

// ListDir lists entries in a workspace directory safely using os.Root, mirroring FakeDriver semantics.
func (d *ContainerDriver) ListDir(ctx context.Context, ag *model.AgentConfig, relPath string) ([]FileEntry, error) {
	rel, err := SafeRelPath(relPath)
	if err != nil {
		return nil, err
	}
	root, _, err := d.openWorkspaceRoot(ctx, ag)
	if err != nil {
		return nil, err
	}
	defer root.Close()

	dirFh, err := root.Open(rel)
	if err != nil {
		return nil, err
	}
	defer dirFh.Close()

	entries, err := dirFh.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	out := make([]FileEntry, 0, len(entries))
	for _, ent := range entries {
		if ent.Name() == ".camelrun_exec" {
			continue
		}
		info, _ := ent.Info()
		var sz int64
		if info != nil {
			sz = info.Size()
		}
		entryPath := ent.Name()
		if rel != "." {
			entryPath = path.Join(rel, ent.Name())
		}
		out = append(out, FileEntry{
			Path:  entryPath,
			IsDir: ent.IsDir(),
			Size:  sz,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, nil
}

// Destroy idempotently removes the agent's container (404 treated as success)
// and deletes its host workspace directory and exec receipts (matching FakeDriver.Destroy).
func (d *ContainerDriver) Destroy(ctx context.Context, agentID string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	name, err := d.ContainerName(agentID)
	if err != nil {
		return err
	}
	wsDir, err := d.WorkspaceDir(agentID)
	if err != nil {
		return err
	}
	receiptDir, err := d.receiptsDir(agentID)
	if err != nil {
		return err
	}
	if err := d.removeContainer(ctx, name); err != nil {
		return err
	}

	d.mu.Lock()
	delete(d.seeded, agentID)
	d.mu.Unlock()

	if err := os.RemoveAll(wsDir); err != nil {
		return err
	}
	return os.RemoveAll(receiptDir)
}
