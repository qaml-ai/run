package sandbox

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/qaml-ai/run/go/internal/model"
)

const defaultMaxOutputBytes = 1 << 20

// FakeDriver implements Driver using local workspace directories and OS subprocesses.
// Workspace files and idempotent exec receipts persist on disk across process restarts.
type FakeDriver struct {
	BaseDir        string
	MaxOutputBytes int
	allowDev       bool
	mu             sync.Mutex
	inited         map[string]bool
}

func (f *FakeDriver) maxOutputBytes() int {
	if f != nil && f.MaxOutputBytes > 0 {
		return f.MaxOutputBytes
	}
	return defaultMaxOutputBytes
}

// NewFakeDriver creates a FakeDriver rooted at baseDir (or os.TempDir if empty).
// Refuses to initialize unless allowDev is explicitly true (host shell exec runs as server uid).
func NewFakeDriver(baseDir string, allowDev bool) (*FakeDriver, error) {
	if !allowDev {
		return nil, errors.New("fake sandbox driver requires explicit dev/test opt-in (allowDev=true)")
	}
	if strings.TrimSpace(baseDir) == "" {
		baseDir = filepath.Join(os.TempDir(), "camelrun-workspaces")
	}
	if err := os.MkdirAll(baseDir, 0o755); err != nil {
		return nil, err
	}
	return &FakeDriver{
		BaseDir:  baseDir,
		allowDev: true,
		inited:   make(map[string]bool),
	}, nil
}

func (f *FakeDriver) workspaceDir(agentID string) string {
	safeID := strings.ReplaceAll(strings.TrimSpace(agentID), "/", "_")
	if safeID == "" {
		safeID = "default"
	}
	return filepath.Join(f.BaseDir, safeID)
}

func (f *FakeDriver) EnsureWorkspace(_ context.Context, ag *model.AgentConfig) error {
	dir := f.workspaceDir(ag.ID)
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if f.inited[ag.ID] {
		return nil
	}
	if ag.Sandbox != nil {
		for _, fileSpec := range ag.Sandbox.Files {
			p := fileSpec["path"]
			content := fileSpec["content"]
			if p == "" {
				continue
			}
			dst, err := SafeJoin(dir, p)
			if err != nil {
				continue
			}
			if _, statErr := os.Stat(dst); errors.Is(statErr, os.ErrNotExist) {
				_ = os.MkdirAll(filepath.Dir(dst), 0o755)
				_ = os.WriteFile(dst, []byte(content), 0o644)
			}
		}
	}
	f.inited[ag.ID] = true
	return nil
}

func (f *FakeDriver) Exec(ctx context.Context, ag *model.AgentConfig, req ExecRequest) (ExecResult, error) {
	if !f.allowDev {
		return ExecResult{}, errors.New("fake sandbox driver refuses to execute without explicit dev opt-in")
	}
	if err := f.EnsureWorkspace(ctx, ag); err != nil {
		return ExecResult{}, err
	}
	ws := f.workspaceDir(ag.ID)
	if req.ExecID != "" {
		receiptPath := filepath.Join(ws, ".camelrun_exec", req.ExecID+".json")
		if raw, err := os.ReadFile(receiptPath); err == nil {
			var cached ExecResult
			if json.Unmarshal(raw, &cached) == nil {
				return cached, nil
			}
		}
	}

	timeout := 30 * time.Second
	if req.TimeoutSeconds > 0 {
		if req.TimeoutSeconds > 1170 {
			req.TimeoutSeconds = 1170
		}
		timeout = time.Duration(req.TimeoutSeconds) * time.Second
	}
	execCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	workdir := ws
	if req.Workdir != "" && req.Workdir != "." {
		sub, err := SafeJoin(ws, req.Workdir)
		if err != nil {
			return ExecResult{}, err
		}
		workdir = sub
	}

	cmd := exec.CommandContext(execCtx, "sh", "-c", req.Command)
	cmd.Dir = workdir
	// Never inherit the server process environment (secrets, API keys, tokens).
	env := []string{
		"PATH=/usr/local/bin:/usr/bin:/bin",
		"HOME=" + workdir,
		"TMPDIR=" + os.TempDir(),
	}
	if ag.Sandbox != nil {
		for k, v := range ag.Sandbox.Env {
			env = append(env, k+"="+v)
		}
	}
	for k, v := range req.Env {
		env = append(env, k+"="+v)
	}
	cmd.Env = env

	limit := f.maxOutputBytes()
	var outBuf, errBuf limitedBuffer
	outBuf.max = limit
	errBuf.max = limit
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf

	start := time.Now()
	err := cmd.Run()
	dur := time.Since(start).Milliseconds()
	if dur < 1 {
		dur = 1
	}

	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
			err = nil
		} else if errors.Is(execCtx.Err(), context.DeadlineExceeded) {
			return ExecResult{
				ExitCode:   124,
				Stdout:     outBuf.StringWithNote(),
				Stderr:     errBuf.StringWithNote(),
				DurationMs: dur,
				Truncated:  outBuf.truncated || errBuf.truncated,
			}, context.DeadlineExceeded
		} else {
			return ExecResult{}, err
		}
	}

	res := ExecResult{
		ExitCode:   exitCode,
		Stdout:     outBuf.StringWithNote(),
		Stderr:     errBuf.StringWithNote(),
		DurationMs: dur,
		Truncated:  outBuf.truncated || errBuf.truncated,
	}
	if req.ExecID != "" {
		receiptDir := filepath.Join(ws, ".camelrun_exec")
		_ = os.MkdirAll(receiptDir, 0o755)
		if b, mErr := json.Marshal(res); mErr == nil {
			_ = os.WriteFile(filepath.Join(receiptDir, req.ExecID+".json"), b, 0o644)
		}
	}
	return res, nil
}

func (f *FakeDriver) ReadFile(ctx context.Context, ag *model.AgentConfig, relPath string) ([]byte, error) {
	if err := f.EnsureWorkspace(ctx, ag); err != nil {
		return nil, err
	}
	target, err := SafeJoin(f.workspaceDir(ag.ID), relPath)
	if err != nil {
		return nil, err
	}
	fh, err := os.Open(target)
	if err != nil {
		return nil, err
	}
	defer fh.Close()
	limit := f.maxOutputBytes()
	raw, err := io.ReadAll(io.LimitReader(fh, int64(limit)+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > limit {
		raw = append(raw[:limit], []byte(fmt.Sprintf("\n[truncated: file exceeded %d byte limit]", limit))...)
	}
	return raw, nil
}

func (f *FakeDriver) WriteFile(ctx context.Context, ag *model.AgentConfig, relPath string, data []byte) error {
	if err := f.EnsureWorkspace(ctx, ag); err != nil {
		return err
	}
	target, err := SafeJoin(f.workspaceDir(ag.ID), relPath)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	return os.WriteFile(target, data, 0o644)
}

func (f *FakeDriver) ListDir(ctx context.Context, ag *model.AgentConfig, relPath string) ([]FileEntry, error) {
	if err := f.EnsureWorkspace(ctx, ag); err != nil {
		return nil, err
	}
	ws := f.workspaceDir(ag.ID)
	target, err := SafeJoin(ws, relPath)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(target)
	if err != nil {
		return nil, err
	}
	var out []FileEntry
	for _, ent := range entries {
		if ent.Name() == ".camelrun_exec" {
			continue
		}
		info, _ := ent.Info()
		var sz int64
		if info != nil {
			sz = info.Size()
		}
		rel := ent.Name()
		if relPath != "" && relPath != "." {
			rel = filepath.ToSlash(filepath.Join(relPath, ent.Name()))
		}
		out = append(out, FileEntry{
			Path:  rel,
			IsDir: ent.IsDir(),
			Size:  sz,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, nil
}

func (f *FakeDriver) Destroy(_ context.Context, agentID string) error {
	f.mu.Lock()
	delete(f.inited, agentID)
	f.mu.Unlock()
	return os.RemoveAll(f.workspaceDir(agentID))
}

type limitedBuffer struct {
	buf       bytes.Buffer
	max       int
	truncated bool
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	origLen := len(p)
	if b.max > 0 && b.buf.Len() < b.max {
		room := b.max - b.buf.Len()
		if len(p) > room {
			p = p[:room]
			b.truncated = true
		}
		_, _ = b.buf.Write(p)
	} else if b.max > 0 {
		b.truncated = true
	}
	return origLen, nil
}

func (b *limitedBuffer) String() string {
	return b.buf.String()
}

func (b *limitedBuffer) StringWithNote() string {
	if !b.truncated {
		return b.buf.String()
	}
	return b.buf.String() + fmt.Sprintf("\n[truncated: output exceeded %d byte limit]", b.max)
}
