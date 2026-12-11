// Package sandbox defines a portable workspace and shell execution driver
// supporting local directory fakes for tests/dev and Fly Sprites/Machines HTTP APIs.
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

// Driver abstracts stateful per-agent sandboxes (Fake local workspace or Fly Sprites).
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
		drv = "sprites"
	}
	switch drv {
	case "sprites":
		drv := NewFlySpritesDriver(cfg.FlySpritesAPIURL, cfg.FlySpritesToken, cfg.FlySpritesOrg)
		if cfg.ToolOutputMaxBytes > 0 {
			drv.MaxOutputBytes = cfg.ToolOutputMaxBytes
		}
		return drv, nil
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
		return nil, fmt.Errorf("unknown sandbox driver %q (supported: sprites, fake)", cfg.SandboxDriver)
	}
}

// SafeJoin resolves rel inside root, rejecting path traversal or absolute escapes.
func SafeJoin(root, rel string) (string, error) {
	cleanedRoot := filepath.Clean(root)
	cleanRel := filepath.ToSlash(strings.TrimSpace(rel))
	if cleanRel == "" || cleanRel == "." {
		return cleanedRoot, nil
	}
	if strings.HasPrefix(cleanRel, "/") {
		return "", fmt.Errorf("invalid_path: absolute paths are not allowed (%q)", rel)
	}
	joined := filepath.Clean(filepath.Join(cleanedRoot, filepath.FromSlash(cleanRel)))
	if joined != cleanedRoot && !strings.HasPrefix(joined, cleanedRoot+string(filepath.Separator)) {
		return "", fmt.Errorf("invalid_path: path escapes workspace (%q)", rel)
	}
	return joined, nil
}
