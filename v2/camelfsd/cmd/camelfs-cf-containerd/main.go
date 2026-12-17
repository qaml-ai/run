package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/apperr"
	"github.com/qaml-ai/camelrun-next/camelfsd/internal/cfcontainer"
	"github.com/qaml-ai/camelrun-next/camelfsd/internal/repo"
	"github.com/qaml-ai/camelrun-next/camelfsd/internal/safepath"
	"golang.org/x/sys/unix"
)

const blobBaseURL = "http://camelfs.internal/objects"

type httpBlobFetcher struct {
	client *http.Client
}

func (f *httpBlobFetcher) FetchBlob(ctx context.Context, hash string) ([]byte, error) {
	if len(hash) != 64 || hash != strings.ToLower(hash) {
		return nil, fmt.Errorf("invalid blob hash")
	}
	if _, err := hex.DecodeString(hash); err != nil {
		return nil, fmt.Errorf("invalid blob hash")
	}
	data, err := f.fetchOnce(ctx, hash)
	if err != nil {
		return nil, err
	}
	if objectHash(data) != hash {
		return nil, fmt.Errorf("blob %s: %d bytes arrived that do not hash to it", hash, len(data))
	}
	return data, nil
}

func (f *httpBlobFetcher) fetchOnce(ctx context.Context, hash string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, blobBaseURL+"/"+hash, nil)
	if err != nil {
		return nil, err
	}
	resp, err := f.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("blob fetch %s HTTP %d: %s", hash, resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	return io.ReadAll(resp.Body)
}

// The batch blob endpoint (CamelfsBlobGateway, POST /objects/batch): the request is {"hashes": [...]}, and a 200
// answer carrying blobBatchHeader is one frame per requested hash, in order: the 64-character hash, '1' (served) or
// '0' (not served: missing, foreign, or left for a single fetch), a big-endian uint64 length, then that many bytes.
// A Worker from before the endpoint answers 404 without the header.
const (
	blobBatchURL       = blobBaseURL + "/batch"
	blobBatchHeader    = "X-Camelfs-Blob-Batch"
	blobBatchMaxHashes = 256
	blobBatchMaxBytes  = 64 << 20
)

// FetchBlobs fetches several blobs in one request (cfcontainer.BatchBlobFetcher). Every blob is checked against its
// hash; one that does not match is left out, so the caller fetches it alone.
func (f *httpBlobFetcher) FetchBlobs(ctx context.Context, hashes []string) (map[string][]byte, error) {
	if len(hashes) == 0 {
		return map[string][]byte{}, nil
	}
	if len(hashes) > blobBatchMaxHashes {
		return nil, fmt.Errorf("blob batch of %d hashes exceeds %d", len(hashes), blobBatchMaxHashes)
	}
	want := make(map[string]struct{}, len(hashes))
	for _, h := range hashes {
		if len(h) != 64 || h != strings.ToLower(h) {
			return nil, fmt.Errorf("invalid blob hash")
		}
		if _, err := hex.DecodeString(h); err != nil {
			return nil, fmt.Errorf("invalid blob hash")
		}
		want[h] = struct{}{}
	}
	body, err := json.Marshal(struct {
		Hashes []string `json:"hashes"`
	}{hashes})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, blobBatchURL, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := f.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.Header.Get(blobBatchHeader) != "1" {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed {
			return nil, cfcontainer.ErrBatchUnsupported
		}
		return nil, fmt.Errorf("blob batch HTTP %d", resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("blob batch HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	r := bufio.NewReaderSize(resp.Body, 64<<10)
	out := make(map[string][]byte, len(hashes))
	var total int64
	head := make([]byte, 64+1+8)
	for range hashes {
		if _, err := io.ReadFull(r, head); err != nil {
			return nil, fmt.Errorf("blob batch: truncated frame: %w", err)
		}
		hash := string(head[:64])
		if _, ok := want[hash]; !ok {
			return nil, fmt.Errorf("blob batch: unexpected hash in answer")
		}
		n := binary.BigEndian.Uint64(head[65:])
		if head[64] != '1' {
			if head[64] != '0' || n != 0 {
				return nil, fmt.Errorf("blob batch: malformed frame")
			}
			continue
		}
		total += int64(n)
		if n > blobBatchMaxBytes || total > blobBatchMaxBytes {
			return nil, fmt.Errorf("blob batch: answer exceeds %d bytes", blobBatchMaxBytes)
		}
		data := make([]byte, n)
		if _, err := io.ReadFull(r, data); err != nil {
			return nil, fmt.Errorf("blob batch: truncated blob: %w", err)
		}
		if objectHash(data) != hash {
			log.Printf(`{"event":"camelfs_blob_hash_mismatch","hash":%q,"bytes":%d,"batch":true}`, hash, len(data))
			continue
		}
		out[hash] = data
	}
	return out, nil
}

var errShellClosed = errors.New("shell closed")

type persistentShell struct {
	paused          atomic.Bool
	processPID      atomic.Int64
	processStarted  atomic.Value
	pauseMu         sync.Mutex
	pausedProcesses map[int]string
	execMu          sync.Mutex // serializes Exec() calls; Close() never acquires execMu
	procMu          sync.Mutex // protects closed, cmd, and pipe handles
	closed          bool
	cmd             *exec.Cmd
	stdin           io.WriteCloser
	stdoutPipe      *os.File
	stderrPipe      *os.File
	stdout          *bufio.Reader
	stderr          *bufio.Reader
	baseDir         string
	workdir         string            // where the shell starts (the environment's layout workdir); empty: baseDir
	home            string            // HOME; the workspace unless that is read-only
	envDefaults     map[string]string // under the environment's manifest and initEnv (packageCacheEnv)
	initEnv         map[string]string
	sandbox         *sandboxRoot // root users: the shell runs as root of its own user namespace there (rootns.go)
}

func newPersistentShell(baseDir string, initEnv map[string]string) *persistentShell {
	return &persistentShell{baseDir: baseDir, home: baseDir, initEnv: initEnv}
}

func (p *persistentShell) ensureStartedLocked() error {
	if p.closed {
		return errShellClosed
	}
	p.pauseMu.Lock()
	defer p.pauseMu.Unlock()
	if p.paused.Load() {
		return fmt.Errorf("VM is paused by an operator control")
	}
	if p.cmd != nil && p.cmd.Process != nil {
		return nil
	}
	stdinR, stdinW, err := os.Pipe()
	if err != nil {
		return err
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		_ = stdinR.Close()
		_ = stdinW.Close()
		return err
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		_ = stdinR.Close()
		_ = stdinW.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		return err
	}

	cmd := exec.Command("bash", "--noprofile", "--norc")
	// The shell starts outside the workspace and changes into it as its first command (below).
	// The workspace is this daemon's own FUSE mount, and Go starts a child with vfork: the
	// forking thread stays in clone, where the runtime cannot stop it, until the child execs.
	// A child that changed into the workspace first waited for a FUSE request this process
	// serves; a garbage collection starting then deadlocked the daemon (the stop waited for the
	// forking thread, the FUSE worker holding the request waited for the stop).
	cmd.Dir = "/"
	configureTenantCommandWithDefaults(cmd, p.home, p.envDefaults, p.initEnv)
	if p.sandbox != nil {
		p.sandbox.configureCommand(cmd)
	}
	cmd.Stdin = stdinR
	cmd.Stdout = stdoutW
	cmd.Stderr = stderrW
	startErr := startSandboxed(cmd, p.sandbox)
	// Parent always closes the child ends after Start.
	_ = stdinR.Close()
	_ = stdoutW.Close()
	_ = stderrW.Close()
	if startErr != nil {
		_ = stdinW.Close()
		_ = stdoutR.Close()
		_ = stderrR.Close()
		return startErr
	}
	// Now a separate program, the shell changes into the workspace without holding up the daemon.
	// It exits if it cannot, as a failed start did; OLDPWD stays unset, as in a shell started there.
	start := p.baseDir
	if p.workdir != "" {
		start = p.workdir
	}
	if _, err := io.WriteString(stdinW, "cd -- "+shellQuote(start)+" || exit 125\nunset OLDPWD\n"); err != nil {
		_ = stdinW.Close()
		_ = stdoutR.Close()
		_ = stderrR.Close()
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_ = cmd.Wait()
		return fmt.Errorf("enter the workspace: %w", err)
	}
	p.cmd = cmd
	p.processPID.Store(int64(cmd.Process.Pid))
	if process, err := readTenantProcess(cmd.Process.Pid); err == nil {
		p.processStarted.Store(process.started)
	}
	p.stdin = stdinW
	p.stdoutPipe = stdoutR
	p.stderrPipe = stderrR
	p.stdout = bufio.NewReaderSize(stdoutR, execLineBufBytes)
	p.stderr = bufio.NewReaderSize(stderrR, execLineBufBytes)
	return nil
}

func (p *persistentShell) detachProcLocked(only *exec.Cmd) (cmd *exec.Cmd, stdin io.WriteCloser, stdoutPipe, stderrPipe *os.File) {
	if only != nil && p.cmd != only {
		return nil, nil, nil, nil
	}
	cmd = p.cmd
	stdin = p.stdin
	stdoutPipe = p.stdoutPipe
	stderrPipe = p.stderrPipe
	p.cmd = nil
	p.processPID.Store(0)
	p.processStarted.Store("")
	p.stdin = nil
	p.stdoutPipe = nil
	p.stderrPipe = nil
	p.stdout = nil
	p.stderr = nil
	return cmd, stdin, stdoutPipe, stderrPipe
}

func exitStatusFromWait(err error) (int, syscall.Signal) {
	if err == nil {
		return 0, 0
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		if ws, ok := exitErr.Sys().(syscall.WaitStatus); ok {
			if ws.Signaled() {
				sig := ws.Signal()
				return 128 + int(sig), sig
			}
			return ws.ExitStatus(), 0
		}
		if code := exitErr.ExitCode(); code >= 0 {
			return code, 0
		}
	}
	return 1, 0
}

func killDetachedProc(cmd *exec.Cmd, stdin io.WriteCloser, stdoutPipe, stderrPipe *os.File) {
	if stdin != nil {
		_ = stdin.Close()
	}
	if cmd != nil && cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	if stdoutPipe != nil {
		_ = stdoutPipe.Close()
	}
	if stderrPipe != nil {
		_ = stderrPipe.Close()
	}
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Wait()
	}
}

// reapDetachedProc awaits an already-exiting shell process before sending SIGKILL so its real
// exit code or terminating signal (128 + sig) is preserved instead of overwritten with SIGKILL.
// If the process closed stdout/stderr without exiting, SIGKILL fires after grace.
func reapDetachedProc(cmd *exec.Cmd, stdin io.WriteCloser, stdoutPipe, stderrPipe *os.File, grace time.Duration) (int, syscall.Signal) {
	if stdin != nil {
		_ = stdin.Close()
	}
	if stdoutPipe != nil {
		_ = stdoutPipe.Close()
	}
	if stderrPipe != nil {
		_ = stderrPipe.Close()
	}
	if cmd == nil || cmd.Process == nil {
		return 1, 0
	}
	waitCh := make(chan error, 1)
	go func() {
		waitCh <- cmd.Wait()
	}()
	var waitErr error
	timer := time.NewTimer(grace)
	defer timer.Stop()
	select {
	case waitErr = <-waitCh:
	case <-timer.C:
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		waitErr = <-waitCh
	}
	return exitStatusFromWait(waitErr)
}

func (p *persistentShell) killProc(only *exec.Cmd) {
	p.procMu.Lock()
	cmd, stdin, stdoutPipe, stderrPipe := p.detachProcLocked(only)
	p.procMu.Unlock()
	if cmd != nil {
		p.killPausedProcesses()
	}
	killDetachedProc(cmd, stdin, stdoutPipe, stderrPipe)
}

func (p *persistentShell) reapProc(only *exec.Cmd, grace time.Duration) (int, syscall.Signal, bool) {
	p.procMu.Lock()
	cmd, stdin, stdoutPipe, stderrPipe := p.detachProcLocked(only)
	p.procMu.Unlock()
	if cmd == nil {
		return 0, 0, false
	}
	p.killPausedProcesses()
	code, sig := reapDetachedProc(cmd, stdin, stdoutPipe, stderrPipe, grace)
	return code, sig, true
}

func (p *persistentShell) isClosed() bool {
	p.procMu.Lock()
	closed := p.closed
	p.procMu.Unlock()
	return closed
}

func (p *persistentShell) Close() {
	p.procMu.Lock()
	p.closed = true
	cmd, stdin, stdoutPipe, stderrPipe := p.detachProcLocked(nil)
	p.procMu.Unlock()
	p.killPausedProcesses()
	killDetachedProc(cmd, stdin, stdoutPipe, stderrPipe)
}

func randHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

type execResp struct {
	ExitCode int    `json:"exitCode"`
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
	Cwd      string `json:"cwd"`
	TimedOut bool   `json:"timedOut"`
	// Set when the stream exceeded execHeadBytes+execTailBytes and its middle was replaced by a
	// marker; the *Bytes fields are the full size the command produced.
	StdoutTruncated bool  `json:"stdoutTruncated,omitempty"`
	StderrTruncated bool  `json:"stderrTruncated,omitempty"`
	StdoutBytes     int64 `json:"stdoutBytes,omitempty"`
	StderrBytes     int64 `json:"stderrBytes,omitempty"`
}

func (p *persistentShell) Exec(ctx context.Context, command, cwd string, extraEnv map[string]string, timeoutS int) (*execResp, error) {
	p.execMu.Lock()
	defer p.execMu.Unlock()

	p.procMu.Lock()
	if err := p.ensureStartedLocked(); err != nil {
		p.procMu.Unlock()
		return nil, err
	}
	// Capture local references under procMu so Close() can tear down the running process
	// concurrently without blocking on execMu or nil-dereferencing reader handles.
	cmd, stdin, stdout, stderr, baseDir := p.cmd, p.stdin, p.stdout, p.stderr, p.baseDir
	p.procMu.Unlock()

	if timeoutS <= 0 {
		timeoutS = 60
	}
	sentinel := "__CAMELFS_DONE_" + randHex(8) + "__"
	var script strings.Builder
	if cwd != "" {
		targetDir := cwd
		if cwd == "/workspace" {
			targetDir = baseDir
		} else if strings.HasPrefix(cwd, "/workspace/") {
			targetDir = filepath.Join(baseDir, strings.TrimPrefix(cwd, "/workspace/"))
		}
		fmt.Fprintf(&script, "cd %q\n", targetDir)
	}
	for k, v := range extraEnv {
		fmt.Fprintf(&script, "export %s=%q\n", k, v)
	}
	script.WriteString(command)
	if !strings.HasSuffix(command, "\n") {
		script.WriteString("\n")
	}
	fmt.Fprintf(&script, "__cf_rc=$?\nprintf '\\n%s:%%s:%%s\\n' \"$__cf_rc\" \"$PWD\"\nprintf '\\n%s\\n' >&2\n", sentinel, sentinel)

	if _, err := io.WriteString(stdin, script.String()); err != nil {
		p.killProc(cmd)
		if p.isClosed() {
			return nil, errShellClosed
		}
		return nil, fmt.Errorf("write shell stdin: %w", err)
	}

	outCh := make(chan streamReadResult, 1)
	errCh := make(chan streamReadResult, 1)

	go func() {
		outCh <- readStdoutUntilSentinel(stdout, sentinel, baseDir, execHeadBytes, execTailBytes)
	}()

	go func() {
		errCh <- readStderrUntilSentinel(stderr, sentinel, execHeadBytes, execTailBytes)
	}()

	timer := time.NewTimer(time.Duration(timeoutS) * time.Second)
	defer timer.Stop()

	var so, se streamReadResult
	gotOut, gotErr := false, false
	drainAfterKill := func() {
		// Pipes are closed by killProc(), so both reader goroutines exit promptly.
		// Drain them with a short safety bound to avoid goroutine leaks and preserve partial output.
		drainTimer := time.NewTimer(time.Second)
		defer drainTimer.Stop()
		for !(gotOut && gotErr) {
			select {
			case so = <-outCh:
				gotOut = true
			case se = <-errCh:
				gotErr = true
			case <-drainTimer.C:
				return
			}
		}
	}

	for !(gotOut && gotErr) {
		select {
		case so = <-outCh:
			gotOut = true
		case se = <-errCh:
			gotErr = true
		case <-timer.C:
			p.killProc(cmd)
			drainAfterKill()
			return &execResp{
				ExitCode: 124, Stdout: so.text, Stderr: se.text, Cwd: "/workspace", TimedOut: true,
				StdoutTruncated: so.truncated, StderrTruncated: se.truncated, StdoutBytes: so.bytes, StderrBytes: se.bytes,
			}, nil
		case <-ctx.Done():
			p.killProc(cmd)
			drainAfterKill()
			return nil, ctx.Err()
		}
	}
	if so.err != nil {
		if errors.Is(so.err, io.EOF) && !p.isClosed() {
			// The persistent shell exited (e.g. `exit N`, `set -e`, `exec`, or signal) before
			// emitting the sentinel. Reap it to recover the real exit status and keep the
			// bounded output already captured; the next Exec starts a fresh bash process.
			code, sig, reaped := p.reapProc(cmd, 2*time.Second)
			if p.isClosed() {
				return nil, errShellClosed
			}
			if reaped {
				if sig != 0 {
					log.Printf(`{"event":"camelfs_shell_exited_on_signal","signal":%q,"exitCode":%d}`, sig.String(), code)
				}
				return &execResp{
					ExitCode:        code,
					Stdout:          so.text,
					Stderr:          se.text,
					Cwd:             "/workspace",
					TimedOut:        false,
					StdoutTruncated: so.truncated,
					StderrTruncated: se.truncated,
					StdoutBytes:     so.bytes,
					StderrBytes:     se.bytes,
				}, nil
			}
		}
		p.killProc(cmd)
		if p.isClosed() {
			return nil, errShellClosed
		}
		return nil, so.err
	}
	if se.err != nil {
		p.killProc(cmd)
		if p.isClosed() {
			return nil, errShellClosed
		}
	}

	reportedCwd := "/workspace"
	if so.cwd != "" {
		if rel, err := filepath.Rel(baseDir, so.cwd); err == nil && !strings.HasPrefix(rel, "..") {
			if rel == "." || rel == "" {
				reportedCwd = "/workspace"
			} else {
				reportedCwd = "/workspace/" + filepath.ToSlash(rel)
			}
		} else {
			reportedCwd = so.cwd
		}
	}
	return &execResp{
		ExitCode:        so.exitCode,
		Stdout:          so.text,
		Stderr:          se.text,
		Cwd:             reportedCwd,
		TimedOut:        false,
		StdoutTruncated: so.truncated,
		StderrTruncated: se.truncated,
		StdoutBytes:     so.bytes,
		StderrBytes:     se.bytes,
	}, nil
}

type vmSession struct {
	mu       sync.Mutex
	vmID     string
	baseDir  string
	mountDir string
	fuse     *cfcontainer.MountSession
	shell    *persistentShell
	// sessionDir and sessionLink: what the mount made for SessionDir (see session_dir.go).
	sessionDir  bool
	sessionLink bool
	// memoryDir: the mount linked /mnt/memory to the workspace's mnt/memory (see memory_dir.go).
	memoryDir bool
	// rootUsers: commands run as root of a user namespace with uids 0-4294867294, in sandbox (rootns.go).
	rootUsers bool
	sandbox   *sandboxRoot
	// blobs holds the large files of collected chunks until the Worker read them (delta_blobs.go).
	blobs *deltaBlobStore
	// services: the session's background services (services.go), nil without any.
	services    *serviceSupervisor
	servicesKey string
	// layout: the bind mounts the environment's layout made for this VM (layout.go), undone before the workspace.
	layout []layoutMount
}

// close ends the session's services, then its shell and mount.
// close stops the session's processes and unmounts it. It reports whether nothing of a root users sandbox is still
// mounted (the session directory may be removed).
func (s *vmSession) close() (sandboxGone bool) {
	s.services.Stop()
	if s.shell != nil {
		s.shell.Close()
	}
	sandboxGone = true
	if s.sandbox != nil {
		if err := s.sandbox.Close(); err != nil {
			sandboxGone = false
			log.Printf(`{"event":"camelfs_root_users_close_failed","vmId":%q,"error":%q}`, s.vmID, err.Error())
		}
	}
	// The layout's bind mounts go before the workspace they point into.
	undoLayout(s.layout)
	if s.fuse != nil {
		_ = s.fuse.Close()
	}
	return sandboxGone
}

type daemonServer struct {
	controlResponseBytes  atomic.Uint64
	containerProcessScope bool
	// diskUpper: workspaces' writable layers on the data directory's disk (cfcontainer.MountOptions.DiskUpper).
	diskUpper bool
	mountMu   sync.Mutex
	rootDir   string
	mu        sync.RWMutex
	sessions  map[string]*vmSession
	mounting  map[string]struct{}
	httpCli   *http.Client
	env       envBuilder
	// sessionLinkPath is where a sessionDir mount links the workspace's mnt/session, memoryLinkPath where a memoryDir
	// mount links its mnt/memory, and workspaceLinkPath where a dedicated container links the workspace root. main
	// sets them; empty (tests) never links.
	sessionLinkPath   string
	memoryLinkPath    string
	workspaceLinkPath string
	// servicesDir holds the services' logs and status.json (a dedicated container: containerServicesDir); empty: a
	// services directory beside each session's workspace.
	servicesDir string
	// layoutRoot is where an environment's layout paths are made ("": the container's root; tests set a directory).
	layoutRoot string
}

func newDaemonServer(rootDir string) *daemonServer {
	return &daemonServer{
		env:      envBuilder{paths: defaultEnvPaths, sys: defaultSystemPaths, egressCA: defaultEgressCAPaths},
		rootDir:  rootDir,
		sessions: make(map[string]*vmSession),
		mounting: make(map[string]struct{}),
		httpCli: &http.Client{
			Timeout:       30 * time.Second,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
			Transport: &http.Transport{
				Proxy:               http.ProxyFromEnvironment,
				MaxIdleConns:        64,
				MaxIdleConnsPerHost: 32,
				IdleConnTimeout:     90 * time.Second,
			},
		},
	}
}

func enabledContainerProcessScope(requested bool, pid, uid int) bool {
	if !requested {
		return false
	}
	if pid != 1 || uid != 0 {
		log.Printf("container-process-scope unavailable outside root PID 1; using per-session process scope")
		return false
	}
	return true
}

func isValidVMID(id string) bool {
	if len(id) == 0 || len(id) > 128 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	// Command output and file names are not HTML: "<" stays one byte instead of six ("\u003c").
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

// execCollectMinBytes: below this much room left by the command's output, /exec does not embed the first chunk.
const execCollectMinBytes = 256 << 10

func mustJSON(v any) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return buf.Bytes()
}

func writeErr(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, map[string]any{"error": map[string]string{"code": code, "message": msg}})
}

func (d *daemonServer) getSession(vmID string) (*vmSession, bool) {
	d.mu.RLock()
	s, ok := d.sessions[vmID]
	d.mu.RUnlock()
	return s, ok
}

func (d *daemonServer) handleProbe(w http.ResponseWriter, _ *http.Request) {
	_, fuseErr := os.Stat("/dev/fuse")
	fm3, _ := exec.LookPath("fusermount3")
	fm, _ := exec.LookPath("fusermount")
	ovFS := false
	if raw, err := os.ReadFile("/proc/filesystems"); err == nil {
		ovFS = strings.Contains(string(raw), "overlay")
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"uid":              os.Getuid(),
		"gid":              os.Getgid(),
		"devFusePresent":   fuseErr == nil,
		"fusermount3Path":  fm3,
		"fusermountPath":   fm,
		"kernelOverlayfs":  ovFS,
		"cowFuseSupported": fuseErr == nil && (fm3 != "" || fm != "" || os.Getuid() == 0),
		"rootUsers":        os.Getuid() == 0,
	})
}

type mountRequest struct {
	VMID string                  `json:"vmId"`
	Tree []cfcontainer.TreeEntry `json:"tree"`
	Env  map[string]string       `json:"env"`
	// ReadOnly makes the whole workspace read-only; ReadOnlyPaths only those subtrees.
	ReadOnly      bool     `json:"readOnly"`
	ReadOnlyPaths []string `json:"readOnlyPaths"`
	// SessionDir: /mnt/session is the workspace's mnt/session/ (Claude Managed Agents' uploads and outputs paths).
	SessionDir bool `json:"sessionDir"`
	// MemoryDir: /mnt/memory is the workspace's mnt/memory/ (Claude Managed Agents' memory store mounts). Only a
	// dedicated container can make the link; anywhere else the mount is refused, never mounted without it.
	MemoryDir bool `json:"memoryDir"`
	// RootUsers is accepted for compatibility; a dedicated container (--container-process-scope) always runs in
	// root-in-userns mode (rootns.go) and echoes access.rootUsers:true. A shared/local daemon refuses rootUsers:true.
	RootUsers bool `json:"rootUsers"`
	// Prefetch false: no background prefetch of the workspace's blobs after the mount (the Worker's switch,
	// CAMELFS_PREFETCH=off). Absent: on.
	Prefetch *bool `json:"prefetch,omitempty"`
	// Services: background processes the daemon starts after the mount and supervises until the unmount
	// (services.go). ServicesKey is echoed in the response, so the Worker can tell a daemon that started them from
	// one that ignored the field.
	Services    []serviceSpec `json:"services,omitempty"`
	ServicesKey string        `json:"servicesKey,omitempty"`
}

func (d *daemonServer) handleMount(w http.ResponseWriter, r *http.Request) {
	var req mountRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	if req.VMID == "" {
		req.VMID = r.Header.Get("X-Camel-Vm-Id")
	}
	if req.VMID == "" {
		writeErr(w, http.StatusBadRequest, "invalid_request", "vmId is required")
		return
	}
	if !isValidVMID(req.VMID) {
		writeErr(w, http.StatusBadRequest, "invalid_request", "invalid vmId")
		return
	}
	access, err := cfcontainer.NormalizeAccess(cfcontainer.WorkspaceAccess{ReadOnly: req.ReadOnly, ReadOnlyPaths: req.ReadOnlyPaths})
	if err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	if err := validateServices(req.Services); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	if len(req.Services) > 0 && req.ServicesKey == "" {
		writeErr(w, http.StatusBadRequest, "invalid_request", "servicesKey is required with services")
		return
	}
	// A retried mount returns the existing session, including its dirty workspace
	// and shell. Serialize creation and unmount cleanup so retries cannot replace
	// an active workspace or race removal of an earlier session's directory.
	d.mountMu.Lock()
	defer d.mountMu.Unlock()
	d.mu.Lock()
	existing := d.sessions[req.VMID]
	occupied := len(d.sessions) != 0
	if existing != nil {
		d.mu.Unlock()
		if !existing.fuse.Access().Equal(access) || existing.sessionDir != req.SessionDir || existing.memoryDir != req.MemoryDir ||
			existing.servicesKey != req.ServicesKey || (req.RootUsers && !existing.rootUsers) {
			// A retry must not change what the session may write; the Worker boots a new VM instead.
			writeErr(w, http.StatusConflict, "access_mismatch", "vm session is mounted with another read-only policy")
			return
		}
		writeMountResponse(w, existing)
		return
	}
	if req.MemoryDir && (!d.containerProcessScope || d.memoryLinkPath == "") {
		// The link is container-global: a shared daemon (local development) cannot give one VM /mnt/memory. Refuse
		// rather than mount without it, so the memory stores' mount_path is never silently missing.
		d.mu.Unlock()
		writeErr(w, http.StatusConflict, "memory_dir_unsupported", "memoryDir needs a dedicated container (--container-process-scope) to link "+memoryLinkPath)
		return
	}
	if (d.containerProcessScope || req.RootUsers) && (os.Geteuid() != 0 || !d.containerProcessScope) {
		// Every dedicated container runs in root-in-userns mode, which requires root and a dedicated container (one VM):
		// every root-users VM uses the same kernel ids, so two in one daemon could reach each other's processes and
		// files (security review L1).
		d.mu.Unlock()
		writeErr(w, http.StatusConflict, "root_users_unsupported", "rootUsers needs a dedicated container (--container-process-scope) and a daemon running as root")
		return
	}
	if m := currentEnv(); m != nil && m.Layout != nil && !d.containerProcessScope {
		// Layout paths are container-global, as /mnt/memory is: refuse rather than mount without them.
		d.mu.Unlock()
		writeErr(w, http.StatusConflict, "layout_unsupported", "the environment's layout needs a dedicated container (--container-process-scope)")
		return
	}
	if d.containerProcessScope && occupied {
		d.mu.Unlock()
		writeErr(w, http.StatusConflict, "container_occupied", "a dedicated container accepts one VM session")
		return
	}
	if _, busy := d.mounting[req.VMID]; busy {
		d.mu.Unlock()
		writeErr(w, http.StatusConflict, "vm_already_mounted", "vm session mount already in progress")
		return
	}
	if d.mounting == nil {
		d.mounting = make(map[string]struct{})
	}
	d.mounting[req.VMID] = struct{}{}
	d.mu.Unlock()

	mounted := false
	defer func() {
		if !mounted {
			d.mu.Lock()
			delete(d.mounting, req.VMID)
			d.mu.Unlock()
		}
	}()

	baseDir := filepath.Join(d.rootDir, req.VMID)
	stateDir, mountDir, err := prepareSessionDirs(baseDir)
	if err != nil {
		_ = os.RemoveAll(baseDir)
		writeErr(w, http.StatusInternalServerError, "internal", err.Error())
		return
	}

	shell := newPersistentShell(mountDir, req.Env)
	if access.ReadOnly {
		// Tools expect a writable HOME (git, npm, pip caches). It lives beside the workspace,
		// on the container's disk, and is never checkpointed.
		if shell.home, err = prepareScratchHome(baseDir); err != nil {
			_ = os.RemoveAll(baseDir)
			writeErr(w, http.StatusInternalServerError, "internal", err.Error())
			return
		}
	}
	// Package managers' download caches live beside the workspace too, never in it (packageCacheEnv).
	cacheDir, err := prepareScratchCache(baseDir)
	if err != nil {
		_ = os.RemoveAll(baseDir)
		writeErr(w, http.StatusInternalServerError, "internal", err.Error())
		return
	}
	shell.envDefaults = packageCacheEnv(cacheDir)
	seedStart := time.Now()
	if linked, err := seedPycache(imagePycacheMirror, pycachePrefix(cacheDir), tenantFileOwner()); err != nil {
		log.Printf(`{"event":"camelfs_pycache_seed_failed","vmId":%q,"linked":%d,"error":%q}`, req.VMID, linked, err.Error())
	} else if linked > 0 {
		log.Printf(`{"event":"camelfs_pycache_seeded","vmId":%q,"linked":%d,"ms":%d}`, req.VMID, linked, time.Since(seedStart).Milliseconds())
	}

	fetcher := &httpBlobFetcher{client: d.httpCli}
	mnt, err := cfcontainer.MountBestOwnedWith(context.Background(), req.Tree, fetcher, stateDir, mountDir, tenantFileOwner(),
		cfcontainer.MountOptions{Access: access, DiskUpper: d.diskUpper})
	if err != nil {
		_ = os.RemoveAll(baseDir)
		if errors.Is(err, cfcontainer.ErrInvalidTree) {
			// The head names a file with descendants: no mount can hold it. Never mount part of it.
			writeErr(w, http.StatusUnprocessableEntity, "invalid_tree", err.Error())
			return
		}
		writeErr(w, http.StatusInternalServerError, "fuse_mount_failed", err.Error())
		return
	}

	sess := &vmSession{
		vmID:     req.VMID,
		baseDir:  baseDir,
		mountDir: mountDir,
		fuse:     mnt,
		shell:    shell,
	}
	if mnt.UpperOnDisk() && !access.ReadOnly { // a read-only workspace never checkpoints
		// The workspace shares the disk with the blobs a checkpoint keeps for the Worker: hold room for them.
		sess.deltaBlobs().reserve()
	}
	if d.containerProcessScope && d.workspaceLinkPath != "" {
		// One VM per container: /workspace is this VM's workspace root (see session_dir.go).
		if err := replaceOwnSymlink(d.workspaceLinkPath, mountDir); err != nil {
			_ = mnt.Close()
			_ = os.RemoveAll(baseDir)
			writeErr(w, http.StatusInternalServerError, "workspace_link_failed", err.Error())
			return
		}
	}
	if req.SessionDir {
		// The link is container-global: only a dedicated container (one VM) may own it. A shared daemon (local
		// development) makes the outputs directory and says it did not link.
		link := d.containerProcessScope && d.sessionLinkPath != ""
		if err := prepareSessionDir(mountDir, d.sessionLinkPath, tenantFileOwner(), access.Writable(), link); err != nil {
			_ = mnt.Close()
			_ = os.RemoveAll(baseDir)
			writeErr(w, http.StatusInternalServerError, "session_dir_failed", err.Error())
			return
		}
		if !link {
			log.Printf("vm %s: sessionDir without a dedicated container; %s is not linked", req.VMID, d.sessionLinkPath)
		}
		sess.sessionDir, sess.sessionLink = true, link
	}
	if req.MemoryDir {
		if err := prepareMemoryDir(mountDir, d.memoryLinkPath, tenantFileOwner(), !access.DeniesWrite(memoryWorkspaceDir)); err != nil {
			_ = mnt.Close()
			_ = os.RemoveAll(baseDir)
			writeErr(w, http.StatusInternalServerError, "memory_dir_failed", err.Error())
			return
		}
		sess.memoryDir = true
	}
	if m := currentEnv(); m != nil && m.Layout != nil {
		mounts, took, err := applyLayout(d.layoutRoot, m.Layout, mountDir, shell.home, tenantFileOwner(), func(rel string) bool { return !access.DeniesWrite(rel) })
		if err != nil {
			undoLayout(mounts)
			_ = mnt.Close()
			_ = os.RemoveAll(baseDir)
			writeErr(w, http.StatusInternalServerError, "layout_failed", err.Error())
			return
		}
		sess.layout = mounts
		if m.Layout.Workdir != "" {
			shell.workdir = layoutTarget(d.layoutRoot, m.Layout.Workdir)
		}
		log.Printf(`{"event":"camelfs_layout_applied","vmId":%q,"paths":%d,"binds":%d,"ms":%d}`, req.VMID, len(m.Layout.Paths), len(mounts), took.Milliseconds())
	}
	if d.containerProcessScope {
		// Every dedicated container VM runs in root-in-userns mode (rootns.go).
		// Last: the root binds the workspace and the links made above.
		start := time.Now()
		// Setuid files and device nodes in the workspace never take effect, in any namespace (security review L5).
		err := setNosuidNodev(mountDir)
		var sbx *sandboxRoot
		if err == nil {
			sbx, err = prepareSandboxRoot("/", baseDir, d.rootDir, append([]string{mountDir, cacheDir, homeIfScratch(shell, mountDir)}, layoutTargets(d.layoutRoot)...))
		}
		if err != nil {
			sandboxGone := sbx == nil || sbx.Close() == nil
			undoLayout(sess.layout)
			_ = mnt.Close()
			if sandboxGone {
				_ = os.RemoveAll(baseDir)
			}
			writeErr(w, http.StatusInternalServerError, "root_users_failed", err.Error())
			return
		}
		log.Printf(`{"event":"camelfs_root_users_ready","vmId":%q,"ms":%d}`, req.VMID, time.Since(start).Milliseconds())
		sess.rootUsers, sess.sandbox, shell.sandbox = true, sbx, sbx
	}
	d.mu.Lock()
	delete(d.mounting, req.VMID)
	d.sessions[req.VMID] = sess
	mounted = true
	d.mu.Unlock()
	if len(req.Services) > 0 {
		dir := d.servicesDir
		if dir == "" {
			dir = filepath.Join(baseDir, "services")
		}
		// Commands find the services' logs and status.json through CAMELRUN_SERVICES_DIR (the shell starts at its first
		// command, after this).
		shell.envDefaults["CAMELRUN_SERVICES_DIR"] = dir
		sup := newServiceSupervisor(dir, mountDir, shell.home, shell.envDefaults, req.Env, req.ServicesKey, req.Services)
		// Root users: services run as root of the VM's user namespace in its root, like its commands.
		sup.sandbox = sess.sandbox
		err := sup.start()
		if err == nil && sess.sandbox != nil {
			// The services' logs and status.json live in the container's /run, which the sandbox's root does not
			// show: bind that one directory in, read-only.
			err = sess.sandbox.bindReadOnly(dir)
		}
		if err != nil {
			// The VM must not run without the services it was asked for: refuse the mount (the Worker destroys it).
			log.Printf(`{"event":"camelfs_services_start_failed","vmId":%q,"error":%q}`, req.VMID, err.Error())
			d.mu.Lock()
			delete(d.sessions, req.VMID)
			d.mu.Unlock()
			sess.services = sup
			// The services, the shell, the sandbox root, the layout's bind mounts, the workspace. Never remove the session
			// directory while a sandbox root under it is still mounted.
			if sess.close() {
				_ = os.RemoveAll(baseDir)
			}
			writeErr(w, http.StatusInternalServerError, "services_start_failed", err.Error())
			return
		}
		sess.services, sess.servicesKey = sup, req.ServicesKey
	}
	if req.Prefetch == nil || *req.Prefetch {
		// The committed tree comes back lazily, one blob per file read; fetch it in the background, in batches.
		mnt.StartPrefetch(cfcontainer.DefaultPrefetchConfig())
	}

	writeMountResponse(w, sess)
}

// mountedEnvKey is the environment this container was restored with ("" for the bare image).
func mountedEnvKey() string {
	if m := currentEnv(); m != nil {
		return m.EnvKey
	}
	return ""
}

func writeMountResponse(w http.ResponseWriter, sess *vmSession) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"vmId":     sess.vmID,
		"mountDir": sess.mountDir,
		"fsMode":   sess.fuse.ModeName(),
		"access":   mountedAccess{WorkspaceAccess: sess.fuse.Access(), SessionDir: sess.sessionDir, SessionLink: sess.sessionLink, MemoryDir: sess.memoryDir, RootUsers: sess.rootUsers},
		"envKey":   mountedEnvKey(),
		// The services this session runs ("" none); the Worker refuses a mount that does not echo its key.
		"servicesKey": sess.servicesKey,
		"stats":       sess.fuse.Server.Stats(),
	})
}

func (d *daemonServer) handleExec(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID     string            `json:"vmId"`
		Command  string            `json:"command"`
		Cwd      string            `json:"cwd"`
		Env      map[string]string `json:"env"`
		TimeoutS int               `json:"timeoutS"`
		// Collect: also return the first two-phase delta chunk after the command (what /collect_delta with
		// twoPhase would answer), so the Worker commits without a second round trip.
		Collect *struct {
			MaxBytes     int64 `json:"maxBytes"`
			MaxPuts      int   `json:"maxPuts"`
			BlobMinBytes int64 `json:"blobMinBytes"`
			MaxBlobBytes int64 `json:"maxBlobBytes"`
		} `json:"collect"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	sess, ok := d.getSession(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "vm session not found")
		return
	}
	// A session's first commands wait for its services' first readiness, within the command's own timeout (one second
	// of it is always left to the command). Then the command runs whatever state they are in.
	timeoutS := req.TimeoutS
	if timeoutS <= 0 {
		timeoutS = 60
	}
	var serviceNotes []string
	if limit := sess.services.WaitLimit(); sess.services != nil {
		if max := time.Duration(timeoutS-1) * time.Second; limit > max {
			limit = max
		}
		waitStart := time.Now()
		serviceNotes = sess.services.AwaitSettled(r.Context(), limit)
		if waited := int(time.Since(waitStart) / time.Second); waited > 0 {
			timeoutS -= waited
			if timeoutS < 1 {
				timeoutS = 1
			}
		}
	}
	res, err := sess.shell.Exec(r.Context(), req.Command, req.Cwd, req.Env, timeoutS)
	if err == nil && len(serviceNotes) > 0 {
		res.Stderr = strings.Join(serviceNotes, "\n") + "\n" + res.Stderr
	}
	if err != nil {
		if errors.Is(err, errShellClosed) {
			writeErr(w, http.StatusGone, "vm_lost", "vm session not found")
			return
		}
		writeErr(w, http.StatusInternalServerError, "exec_failed", err.Error())
		return
	}
	if req.Collect == nil {
		writeJSON(w, http.StatusOK, res)
		return
	}
	// A collect that fails here leaves "delta" out and names its error in "deltaError" (what /collect_delta would have
	// answered): the Worker reports it as the command's commit failure. The command's own result never depends on it.
	type deltaError struct {
		Status  int    `json:"status"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	// maxBytes bounds the whole response: the command's output takes its share first. A Worker that reads blob
	// references (blobMinBytes) is told to collect the first chunk itself when the output leaves too little room.
	opts := cfcontainer.CollectOptions{MaxBytes: req.Collect.MaxBytes, MaxPuts: req.Collect.MaxPuts,
		BlobMinBytes: req.Collect.BlobMinBytes, MaxBlobBytes: req.Collect.MaxBlobBytes}
	if opts.MaxBytes > 0 {
		outBytes := int64(len(mustJSON(res)))
		opts.MaxBytes -= outBytes
		if opts.MaxBytes < execCollectMinBytes {
			if opts.BlobMinBytes > 0 {
				writeJSON(w, http.StatusOK, struct {
					*execResp
					DeltaDeferred bool `json:"deltaDeferred"`
				}{res, true})
				return
			}
			opts.MaxBytes = 1 // an older Worker: the first entry alone, as before
		}
	}
	delta, _, status, code, err := collectWire(sess, opts, true, false)
	var derr *deltaError
	if err != nil {
		derr = &deltaError{Status: status, Code: code, Message: err.Error()}
	}
	writeJSON(w, http.StatusOK, struct {
		*execResp
		Delta      map[string]any `json:"delta,omitempty"`
		DeltaError *deltaError    `json:"deltaError,omitempty"`
	}{res, delta, derr})
}

// handleCollectDelta reports the workspace changes since the committed baseline.
//
// Legacy (no "twoPhase"): one shot, the baseline advances in this call. A Worker that fails to
// commit the response has lost those changes; kept only for Workers predating /ack_delta.
//
// Two-phase ("twoPhase": true): read-only. The response carries a deltaId and the baseline moves
// only when the Worker POSTs /ack_delta with it after its commit is durable. "afterPath",
// "maxBytes" and "maxPuts" bound one chunk; "hasMore"/"nextAfterPath" drive the next call.
func (d *daemonServer) handleCollectDelta(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID      string `json:"vmId"`
		TwoPhase  bool   `json:"twoPhase"`
		AfterPath string `json:"afterPath"`
		MaxBytes  int64  `json:"maxBytes"`
		MaxPuts   int    `json:"maxPuts"`
		// See cfcontainer.CollectOptions; two-phase only.
		BlobMinBytes int64 `json:"blobMinBytes"`
		MaxBlobBytes int64 `json:"maxBlobBytes"`
		// Binary: answer in the binary delta framing (writeBinaryDelta) instead of JSON with base64. Two-phase only.
		Binary bool `json:"binary"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	sess, ok := d.getSession(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "vm session not found")
		return
	}
	binaryOut := req.Binary && req.TwoPhase
	out, data, status, code, err := collectWire(sess, cfcontainer.CollectOptions{
		AfterPath:    req.AfterPath,
		MaxBytes:     req.MaxBytes,
		MaxPuts:      req.MaxPuts,
		BlobMinBytes: req.BlobMinBytes,
		MaxBlobBytes: req.MaxBlobBytes,
	}, req.TwoPhase, binaryOut)
	if err != nil {
		writeErr(w, status, code, err.Error())
		return
	}
	if binaryOut {
		writeBinaryDelta(w, out, data)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// binaryDeltaContentType names the binary delta framing: a 4-byte big-endian length, that many bytes of the JSON
// answer (each file put has "offset" and "length" into the data section instead of "base64"), then the data section:
// the files' raw bytes, back to back. It spares the base64 (a third more bytes) on the way to the Worker and its
// decoding there. Only a Worker that asks ("binary": true) gets it; the JSON answer stays for every other.
const binaryDeltaContentType = "application/vnd.camelfs.delta-v1"

func writeBinaryDelta(w http.ResponseWriter, out map[string]any, data [][]byte) {
	header, err := json.Marshal(out)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "delta_failed", err.Error())
		return
	}
	total := 4 + len(header)
	for _, d := range data {
		total += len(d)
	}
	w.Header().Set("Content-Type", binaryDeltaContentType)
	w.Header().Set("Content-Length", strconv.Itoa(total))
	w.WriteHeader(http.StatusOK)
	var n [4]byte
	binary.BigEndian.PutUint32(n[:], uint32(len(header)))
	_, _ = w.Write(n[:])
	_, _ = w.Write(header)
	for _, d := range data {
		_, _ = w.Write(d)
	}
}

// collectWire is /collect_delta's answer: the workspace delta (two-phase: one bounded chunk with its deltaId; legacy:
// all of it, the baseline moving now), as the wire map, or the HTTP status and code of its error.
func collectWire(sess *vmSession, opts cfcontainer.CollectOptions, twoPhase, binaryData bool) (map[string]any, [][]byte, int, string, error) {
	var (
		delta *cfcontainer.WorkspaceDelta
		res   *cfcontainer.CollectResult
		err   error
	)
	if !twoPhase {
		opts.BlobMinBytes, opts.MaxBlobBytes = 0, 0 // the one-shot form has no delta id to read blobs under
	}
	collectStart := time.Now()
	if twoPhase {
		res, err = sess.fuse.CollectDeltaChunk(opts)
		if err == nil {
			delta = res.Delta
			sess.deltaBlobs().collected(res.DeltaID) // its place in collect order (deltaBlobStore.dropAcked)
		}
	} else {
		delta, err = sess.fuse.CollectDelta()
	}
	if err != nil {
		if errors.Is(err, cfcontainer.ErrReadOnly) {
			return nil, nil, http.StatusConflict, "workspace_read_only", err
		}
		if errors.Is(err, safepath.ErrFileTooLarge) {
			return nil, nil, http.StatusRequestEntityTooLarge, "file_too_large", err
		}
		return nil, nil, http.StatusInternalServerError, "delta_failed", err
	}
	collectMs := time.Since(collectStart).Milliseconds()
	encodeStart := time.Now()
	type wireBlob struct {
		Size       int64  `json:"size"`
		ObjectHash string `json:"objectHash"`
	}
	type wirePut struct {
		Path       string    `json:"path"`
		Mode       uint32    `json:"mode"`
		Base64     string    `json:"base64,omitempty"`
		Offset     *int64    `json:"offset,omitempty"`
		Length     *int64    `json:"length,omitempty"`
		LinkTarget string    `json:"linkTarget,omitempty"`
		Blob       *wireBlob `json:"blob,omitempty"`
	}
	puts := make([]wirePut, 0, len(delta.Puts))
	var data [][]byte
	var dataBytes int64
	for i, p := range delta.Puts {
		mode := uint32(0o644)
		if p.Mode&cfcontainer.S_IFMT == cfcontainer.S_IFLNK {
			mode = 0o777
		} else if p.Mode&0o111 != 0 {
			mode = 0o755
		}
		if p.LinkTarget == "" && opts.IsBlob(int64(len(p.Data))) {
			hash, err := sess.deltaBlobs().put(res.DeltaID, p.Data)
			if err != nil {
				// The chunk is never answered: its blobs kept so far are no one's.
				sess.deltaBlobs().drop([]string{res.DeltaID})
				return nil, nil, http.StatusInternalServerError, "delta_failed", fmt.Errorf("keep %s for the Worker: %w", p.Path, err)
			}
			delta.Puts[i].Data = nil // the store has it (on disk, or this slice); the loop does not need it again
			puts = append(puts, wirePut{Path: p.Path, Mode: mode, Blob: &wireBlob{Size: int64(len(p.Data)), ObjectHash: hash}})
			continue
		}
		if binaryData && p.LinkTarget == "" {
			offset, length := dataBytes, int64(len(p.Data))
			data = append(data, p.Data)
			dataBytes += length
			puts = append(puts, wirePut{Path: p.Path, Mode: mode, Offset: &offset, Length: &length})
			continue
		}
		puts = append(puts, wirePut{
			Path:       p.Path,
			Mode:       mode,
			Base64:     base64.StdEncoding.EncodeToString(p.Data),
			LinkTarget: p.LinkTarget,
		})
	}
	deletes := delta.Deletes
	if deletes == nil {
		deletes = []string{}
	}
	out := map[string]any{
		"puts":    puts,
		"deletes": deletes,
		// Where the daemon's time went: the walk, reads and hashes of the collect, then the base64 encoding and the
		// blob store writes. The JSON encoding of the answer comes after and is not in either.
		"timing": map[string]int64{"collectMs": collectMs, "encodeMs": time.Since(encodeStart).Milliseconds()},
	}
	if len(delta.Skipped) > 0 {
		type wireSkipped struct {
			Path  string `json:"path"`
			Size  int64  `json:"size"`
			Limit int64  `json:"limit"`
		}
		skipped := make([]wireSkipped, 0, len(delta.Skipped))
		for _, f := range delta.Skipped {
			skipped = append(skipped, wireSkipped{Path: f.Path, Size: f.Size, Limit: cfcontainer.MaxDeltaFileBytes})
		}
		out["skipped"] = skipped
	}
	if res != nil {
		out["deltaId"] = res.DeltaID
		out["hasMore"] = res.HasMore
		out["nextAfterPath"] = res.NextAfterPath
	}
	return out, data, http.StatusOK, "", nil
}

func (d *daemonServer) handleAckDelta(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID     string   `json:"vmId"`
		DeltaIDs []string `json:"deltaIds"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	sess, ok := d.getSession(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "vm session not found")
		return
	}
	acked, unknown := 0, 0
	// Acked chunks are committed: their blobs were read, and so were those of every chunk collected before them.
	defer sess.deltaBlobs().dropAcked(req.DeltaIDs)
	for _, id := range req.DeltaIDs {
		if err := sess.fuse.AckDelta(id); err != nil {
			unknown++
			continue
		}
		acked++
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"acked":   acked,
		"unknown": unknown,
		"pending": sess.fuse.PendingDeltas(),
	})
}

func (d *daemonServer) handleApplyOps(w http.ResponseWriter, r *http.Request) {
	d.applyOps(w, r, false)
}

// handleApplyBlobOps is /apply_ops where a put may name a blob by hash ("blob", "size") instead of carrying its bytes:
// the daemon fetches it through the blob gateway (which serves only blobs this VM's lineage owns) and checks it against
// the hash, so a large file written through the repo API never rides the Worker's call. A separate path so that a
// Worker never sends such a put to a daemon from before it, which would write an empty file: that daemon answers 404.
func (d *daemonServer) handleApplyBlobOps(w http.ResponseWriter, r *http.Request) {
	d.applyOps(w, r, true)
}

func (d *daemonServer) applyOps(w http.ResponseWriter, r *http.Request, byHash bool) {
	var req struct {
		VMID string `json:"vmId"`
		Ops  []struct {
			Kind   string `json:"kind"`
			Path   string `json:"path"`
			From   string `json:"from"`
			Mode   uint32 `json:"mode"`
			Base64 string `json:"base64"`
			Blob   string `json:"blob"`
			Size   int64  `json:"size"`
		} `json:"ops"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	sess, ok := d.getSession(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "vm session not found")
		return
	}
	var blobBytes int64
	for _, op := range req.Ops {
		if op.Blob != "" {
			if !byHash {
				writeErr(w, http.StatusBadRequest, "invalid_request", "a put naming a blob goes to /apply_blob_ops")
				return
			}
			if op.Size < 0 || op.Size > cfcontainer.MaxDeltaFileBytes {
				writeErr(w, http.StatusBadRequest, "invalid_request", fmt.Sprintf("blob %s: size %d out of bounds", op.Blob, op.Size))
				return
			}
			blobBytes += op.Size
		}
	}
	// Each blob is held in memory before it is written into the writable layer: more than MaxDeltaFileBytes in one call
	// could exhaust the sandbox's memory on the way. The Worker refuses it first.
	if blobBytes > cfcontainer.MaxDeltaFileBytes {
		writeErr(w, http.StatusRequestEntityTooLarge, "payload_too_large", fmt.Sprintf("%d bytes of blobs in one call (at most %d)", blobBytes, cfcontainer.MaxDeltaFileBytes))
		return
	}
	// The client's own 30 s bound is for small blob reads; fetching blobs gets one scaled to their size (at least
	// 1 MB/s), as uploads do (uploadBlob).
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second+time.Duration(blobBytes/(1<<20))*time.Second)
	defer cancel()
	fetcher := &httpBlobFetcher{client: &http.Client{Transport: d.httpCli.Transport, CheckRedirect: d.httpCli.CheckRedirect}}
	ops := make([]cfcontainer.LiveOp, 0, len(req.Ops))
	for _, op := range req.Ops {
		var data []byte
		switch {
		case op.Blob != "":
			var err error
			data, err = fetcher.FetchBlob(ctx, op.Blob)
			if err != nil {
				writeErr(w, http.StatusBadGateway, "blob_fetch_failed", err.Error())
				return
			}
			if int64(len(data)) != op.Size {
				writeErr(w, http.StatusBadGateway, "blob_fetch_failed", fmt.Sprintf("blob %s has %d bytes, not %d", op.Blob, len(data), op.Size))
				return
			}
		case op.Base64 != "":
			var err error
			data, err = base64.StdEncoding.DecodeString(op.Base64)
			if err != nil {
				writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
				return
			}
		}
		ops = append(ops, cfcontainer.LiveOp{
			Kind: op.Kind,
			Path: op.Path,
			From: op.From,
			Mode: op.Mode,
			Data: data,
		})
	}
	if err := sess.fuse.ApplyOps(ops); err != nil {
		if errors.Is(err, cfcontainer.ErrReadOnly) {
			writeErr(w, http.StatusForbidden, "workspace_read_only", err.Error())
			return
		}
		writeErr(w, http.StatusInternalServerError, "apply_ops_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *vmSession) tmpDir() string {
	if s.sandbox != nil {
		return filepath.Join(s.sandbox.root, "tmp")
	}
	return "/tmp"
}

func (d *daemonServer) handleTmpRead(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID   string `json:"vmId"`
		Path   string `json:"path"`
		Offset int64  `json:"offset"`
		Limit  int64  `json:"limit"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	sess, ok := d.getSession(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "vm session not found")
		return
	}
	resp, err := repo.DirReadFile(sess.tmpDir(), "", req.Path, req.Offset, req.Limit)
	if err != nil {
		writeRepoError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (d *daemonServer) handleTmpWrite(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID string `json:"vmId"`
		Ops  []struct {
			Kind   string `json:"kind"`
			Path   string `json:"path"`
			From   string `json:"from"`
			Mode   uint32 `json:"mode"`
			Base64 string `json:"base64"`
		} `json:"ops"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	sess, ok := d.getSession(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "vm session not found")
		return
	}
	remaining := 32 << 20
	ops := make([]cfcontainer.LiveOp, 0, len(req.Ops))
	for _, op := range req.Ops {
		live := cfcontainer.LiveOp{Kind: op.Kind, Path: op.Path, From: op.From, Mode: op.Mode}
		switch op.Kind {
		case "put":
			data, err := io.ReadAll(io.LimitReader(base64.NewDecoder(base64.StdEncoding, strings.NewReader(op.Base64)), int64(remaining)+1))
			if err != nil {
				writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
				return
			}
			if len(data) > remaining {
				writeErr(w, http.StatusRequestEntityTooLarge, "payload_too_large", "tmp write exceeds 32 MiB")
				return
			}
			remaining -= len(data)
			live.Data = data
		case "delete", "move":
		default:
			writeErr(w, http.StatusBadRequest, "invalid_request", "unknown tmp operation")
			return
		}
		ops = append(ops, live)
	}
	if err := cfcontainer.ApplyOpsToDir(sess.tmpDir(), tenantFileOwner(), ops); err != nil {
		if errors.Is(err, unix.ELOOP) || errors.Is(err, cfcontainer.ErrInvalidWorkspacePath) {
			writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
			return
		}
		writeErr(w, http.StatusInternalServerError, "tmp_write_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (d *daemonServer) handleReadFile(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID   string `json:"vmId"`
		Path   string `json:"path"`
		Offset int64  `json:"offset"`
		Limit  int64  `json:"limit"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	sess, ok := d.getSession(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "vm session not found")
		return
	}
	resp, err := repo.DirReadFile(sess.mountDir, "", req.Path, req.Offset, req.Limit)
	if err != nil {
		writeRepoError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (d *daemonServer) handleListFiles(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID      string `json:"vmId"`
		Path      string `json:"path"`
		Recursive bool   `json:"recursive"`
		Glob      string `json:"glob"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	sess, ok := d.getSession(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "vm session not found")
		return
	}
	entries, err := repo.DirListEntries(sess.mountDir, req.Path, req.Recursive, req.Glob)
	if err != nil {
		writeRepoError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"entries": entries})
}

func (d *daemonServer) handleGrepFiles(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID       string `json:"vmId"`
		Pattern    string `json:"pattern"`
		Path       string `json:"path"`
		MaxMatches int    `json:"maxMatches"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	sess, ok := d.getSession(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "vm session not found")
		return
	}
	matches, err := repo.DirGrepFiles(sess.mountDir, repo.GrepRequest{
		Pattern: req.Pattern, PathPrefix: req.Path, MaxMatches: req.MaxMatches,
	})
	if err != nil {
		writeRepoError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"matches": matches})
}

func writeRepoError(w http.ResponseWriter, err error) {
	if ae, ok := apperr.As(err); ok {
		writeErr(w, ae.Status, string(ae.Code), ae.Message)
		return
	}
	writeErr(w, http.StatusInternalServerError, "internal", "repository read failed")
}

func (d *daemonServer) handleStats(w http.ResponseWriter, r *http.Request) {
	vmID := r.URL.Query().Get("vmId")
	sess, ok := d.getSession(vmID)
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "vm session not found")
		return
	}
	// A failure omits the measurement; missing telemetry must never trigger suspension.
	response := struct {
		cfcontainer.Stats
		EgressBytes *uint64 `json:"egressBytes,omitempty"`
	}{Stats: sess.fuse.Server.Stats()}
	if n, err := d.egressBytes(); err == nil {
		response.EgressBytes = &n
	}
	writeJSON(w, http.StatusOK, response)
}

func (d *daemonServer) handleUnmount(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID string `json:"vmId"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	// Keep a same-ID mount from reusing the directory while the old shell,
	// FUSE mount and workspace are still being removed.
	d.mountMu.Lock()
	defer d.mountMu.Unlock()
	d.mu.Lock()
	sess, ok := d.sessions[req.VMID]
	delete(d.sessions, req.VMID)
	d.mu.Unlock()
	if !ok {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}
	// The sandbox root binds /proc, /dev and the workspace: never remove the directory while any of it is mounted.
	if sandboxGone := sess.close(); sess.baseDir != "" && sandboxGone {
		_ = os.RemoveAll(sess.baseDir)
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// runProbeCommand handles the readiness probes the platform runs as root (see egress_ca.go).
func runProbeCommand(args []string) (handled bool, code int) {
	if len(args) == 0 {
		return false, 0
	}
	switch args[0] {
	case "ready":
		return true, 0
	case "install-egress-ca":
		if err := installEgressCA(defaultEgressCAPaths); err != nil {
			fmt.Fprintf(os.Stderr, "install-egress-ca: %v\n", err)
			return true, 1
		}
		return true, 0
	}
	return false, 0
}

func main() {
	if handled, code := runRootUsersHelper(os.Args[1:]); handled {
		os.Exit(code)
	}
	if handled, code := runProbeCommand(os.Args[1:]); handled {
		os.Exit(code)
	}
	listen := flag.String("listen", ":8080", "HTTP listen address")
	dataDir := flag.String("data-dir", "", "Scratch directory for mounted VM sessions")
	containerProcessScope := flag.Bool("container-process-scope", false, "Pause every tenant process in this dedicated container PID namespace")
	diskUpper := flag.Bool("disk-upper", false, "Keep workspaces' writable layers on the data directory's disk even without --container-process-scope (tests: one VM at a time)")
	flag.Parse()
	useContainerProcessScope := enabledContainerProcessScope(*containerProcessScope, os.Getpid(), os.Geteuid())

	if err := checkImageTrust(ldPreloadPath); err != nil {
		log.Fatalf("image trust: %v", err)
	}
	if err := hardenDaemon(); err != nil {
		log.Fatalf("daemon isolation: %v", err)
	}
	// An environment's VMs share one snapshot: give this boot its own machine ID and SSH host keys before any tenant
	// process runs (identity.go).
	logIdentityRefresh(defaultIdentityPaths)
	manifest, err := loadEnvManifest(defaultEnvPaths.Manifest)
	if err != nil {
		log.Fatalf("environment: %v", err)
	}
	setActiveEnv(manifest)
	controlToken := os.Getenv("CAMELFS_DAEMON_TOKEN")
	if len(controlToken) < 32 {
		log.Fatal("CAMELFS_DAEMON_TOKEN must contain at least 32 bytes")
	}
	// Never inherit the control credential into child processes.
	_ = os.Unsetenv("CAMELFS_DAEMON_TOKEN")

	rootDir := *dataDir
	if rootDir == "" {
		var err error
		rootDir, err = os.MkdirTemp("", "camelfs-cf-containerd-*")
		if err != nil {
			log.Fatalf("mkdirtemp: %v", err)
		}
		defer os.RemoveAll(rootDir)
	}
	srv := newDaemonServer(rootDir)
	srv.containerProcessScope = useContainerProcessScope
	// The writable layer goes on the disk only where this daemon's VM is its only user (cfcontainer.MountOptions).
	srv.diskUpper = useContainerProcessScope || *diskUpper
	srv.sessionLinkPath, srv.memoryLinkPath, srv.workspaceLinkPath = sessionLinkPath, memoryLinkPath, workspaceLinkPath
	if useContainerProcessScope {
		srv.servicesDir = containerServicesDir
	}
	if err := os.MkdirAll(rootDir, 0o711); err != nil {
		log.Fatalf("mkdir data-dir: %v", err)
	}
	if err := os.Chmod(rootDir, 0o711); err != nil {
		log.Fatalf("protect data-dir: %v", err)
	}
	httpSrv := &http.Server{Addr: *listen, Handler: srv.handler(controlToken)}
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		srv.mu.Lock()
		all := make([]*vmSession, 0, len(srv.sessions))
		for id, s := range srv.sessions {
			all = append(all, s)
			delete(srv.sessions, id)
		}
		srv.mu.Unlock()
		for _, s := range all {
			if s.close() && s.baseDir != "" {
				_ = os.RemoveAll(s.baseDir)
			}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(ctx)
	}()

	log.Printf("camelfs-cf-containerd listening on %s (root=%s)", *listen, rootDir)
	if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
}

// shellQuote quotes s as one POSIX shell word.
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
