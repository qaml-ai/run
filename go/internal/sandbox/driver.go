// Package sandbox defines a portable workspace and shell execution driver
// supporting self-managed OCI containers (Docker/Moby Engine API with runc, runsc, or kata)
// and a dev/test-only local directory fake.
package sandbox

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/model"
)

// ExecRequest configures one command invocation inside an agent workspace.
type ExecRequest struct {
	AgentID        string
	Command        string
	Workdir        string
	Env            map[string]string
	TimeoutSeconds int
	ExecID         string // optional idempotency key for replay-safe exec receipts
}

// ExecResult captures bounded command output and timing metrics.
type ExecResult struct {
	ExitCode   int    `json:"exitCode"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	DurationMs int64  `json:"durationMs"`
	Truncated  bool   `json:"truncated,omitempty"`
}

// FileEntry describes a file or directory inside a sandbox workspace.
type FileEntry struct {
	Path  string `json:"path"`
	IsDir bool   `json:"isDir"`
	Size  int64  `json:"size"`
}

// Driver abstracts stateful per-agent sandboxes (OCI container or dev/test FakeDriver).
type Driver interface {
	EnsureWorkspace(ctx context.Context, ag *model.AgentConfig) error
	Exec(ctx context.Context, ag *model.AgentConfig, req ExecRequest) (ExecResult, error)
	ReadFile(ctx context.Context, ag *model.AgentConfig, relPath string) ([]byte, error)
	WriteFile(ctx context.Context, ag *model.AgentConfig, relPath string, data []byte) error
	ListDir(ctx context.Context, ag *model.AgentConfig, relPath string) ([]FileEntry, error)
	Destroy(ctx context.Context, agentID string) error
}

// NewDriver instantiates the configured sandbox driver, rejecting unknown values instead of falling back.
func NewDriver(cfg config.Config) (Driver, error) {
	drv := strings.ToLower(strings.TrimSpace(cfg.SandboxDriver))
	if drv == "" {
		drv = "container"
	}
	switch drv {
	case "container":
		wsRoot := strings.TrimSpace(cfg.ContainerWorkspaceRoot)
		if wsRoot == "" {
			wsRoot = strings.TrimSpace(cfg.SandboxDir)
		}
		if wsRoot == "" && strings.TrimSpace(cfg.StoreFSRoot) != "" {
			wsRoot = filepath.Join(cfg.StoreFSRoot, "workspaces")
		}
		return NewContainerDriver(ContainerOptions{
			Host:            cfg.ContainerHost,
			Runtime:         cfg.ContainerRuntime,
			Image:           cfg.ContainerImage,
			MemoryMB:        cfg.ContainerMemoryMB,
			CPUs:            cfg.ContainerCPUs,
			PidsLimit:       cfg.ContainerPidsLimit,
			Network:         cfg.ContainerNetwork,
			WorkspaceRoot:   wsRoot,
			SharedWorkspace: cfg.ContainerSharedWorkspace,
			PullPolicy:      cfg.ContainerPullPolicy,
			MaxOutputBytes:  cfg.ToolOutputMaxBytes,
		})
	case "fake":
		if !cfg.AllowDevFakeSandbox {
			return nil, fmt.Errorf("fake sandbox driver is disabled unless CAMELRUN_ALLOW_DEV_FAKE_SANDBOX=true is explicitly set (dev/test only)")
		}
		dir := cfg.SandboxDir
		if dir == "" && cfg.StoreFSRoot != "" {
			dir = filepath.Join(cfg.StoreFSRoot, "workspaces")
		}
		fdrv, err := NewFakeDriver(dir, cfg.AllowDevFakeSandbox)
		if err != nil {
			return nil, err
		}
		if cfg.ToolOutputMaxBytes > 0 {
			fdrv.MaxOutputBytes = cfg.ToolOutputMaxBytes
		}
		return fdrv, nil
	default:
		return nil, fmt.Errorf("unknown sandbox driver %q (supported: container, fake)", cfg.SandboxDriver)
	}
}

// SafeRelPath validates and cleans a relative workspace path, rejecting NUL bytes, absolute paths, and '..' segments.
func SafeRelPath(rel string) (string, error) {
	if strings.ContainsRune(rel, 0) {
		return "", fmt.Errorf("invalid_path: NUL byte is not allowed")
	}
	trimmed := strings.TrimSpace(rel)
	if trimmed == "" || trimmed == "." {
		return ".", nil
	}
	if strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, "\\") || filepath.IsAbs(trimmed) {
		return "", fmt.Errorf("invalid_path: absolute paths are not allowed (%q)", rel)
	}
	normalized := strings.ReplaceAll(trimmed, "\\", "/")
	parts := strings.Split(normalized, "/")
	clean := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			return "", fmt.Errorf("invalid_path: '..' traversal is not allowed (%q)", rel)
		}
		clean = append(clean, seg)
	}
	if len(clean) == 0 {
		return ".", nil
	}
	return strings.Join(clean, "/"), nil
}

// SafeJoin resolves rel inside root, rejecting path traversal or absolute escapes.
func SafeJoin(root, rel string) (string, error) {
	cleanedRoot := filepath.Clean(root)
	cleanRel, err := SafeRelPath(rel)
	if err != nil {
		return "", err
	}
	if cleanRel == "." {
		return cleanedRoot, nil
	}
	joined := filepath.Clean(filepath.Join(cleanedRoot, filepath.FromSlash(cleanRel)))
	if joined != cleanedRoot && !strings.HasPrefix(joined, cleanedRoot+string(filepath.Separator)) {
		return "", fmt.Errorf("invalid_path: path escapes workspace (%q)", rel)
	}
	return joined, nil
}
