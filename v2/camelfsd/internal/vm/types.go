package vm

import (
	"context"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/repo"
)

type StartSpec struct {
	VMID      string                           `json:"vmId"`
	VCPUs     int                              `json:"vcpus"`
	MemoryMiB int                              `json:"memoryMiB"`
	Env       map[string]string                `json:"env,omitempty"`
	Files     map[string]repo.MaterializedFile `json:"files,omitempty"`
	Tree      []repo.TreeEntry                 `json:"tree,omitempty"`
}

// DriverCheckpoint carries either an O(delta) upperdir patch (Firecracker FUSE+overlayfs)
// or a full workspace snapshot (local/remote drivers).
type DriverCheckpoint struct {
	Delta    bool
	Puts     []repo.MaterializedFile
	Deletes  []string
	Snapshot map[string]repo.MaterializedFile
}

type DriverExecRequest struct {
	VMID     string             `json:"vmId"`
	ExecID   string             `json:"execId"`
	Command  string             `json:"command"`
	Cwd      string             `json:"cwd,omitempty"`
	Env      map[string]string  `json:"env,omitempty"`
	TimeoutS int                `json:"timeoutS,omitempty"`
	OnStdout func(chunk string) `json:"-"`
	OnStderr func(chunk string) `json:"-"`
}

type DriverExecResult struct {
	ExitCode int    `json:"exitCode"`
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
	Cwd      string `json:"cwd"`
	TimedOut bool   `json:"timedOut"`
}

// Driver abstracts VM execution backends (e.g. local persistent bash).
type Driver interface {
	Start(ctx context.Context, spec StartSpec) (hostID string, err error)
	Exec(ctx context.Context, req DriverExecRequest) (*DriverExecResult, error)
	ApplyWorkspaceOps(ctx context.Context, vmID string, ops []repo.WorkspaceFileOp) error
	ReadWorkspaceFile(ctx context.Context, vmID, commitHash, path string, offset, limit int64) (*repo.ReadResponse, error)
	ListWorkspaceEntries(ctx context.Context, vmID, dirPrefix string, recursive bool, glob string) ([]repo.TreeEntry, error)
	GrepWorkspace(ctx context.Context, vmID string, req repo.GrepRequest) ([]repo.GrepMatch, error)
	CheckpointWorkspace(ctx context.Context, vmID string) (*DriverCheckpoint, error)
	Stop(ctx context.Context, vmID string) error
	Close() error
}

type BootVMRequest struct {
	Lineage      string            `json:"lineage"`
	Ref          string            `json:"ref"`
	Holder       string            `json:"holder"`
	VCPUs        int               `json:"vcpus"`
	MemoryMiB    int               `json:"memoryMiB"`
	IdleTimeoutS int               `json:"idleTimeoutS"`
	LeaseS       int               `json:"leaseS"`
	Env          map[string]string `json:"env,omitempty"`
}

type BootVMResponse struct {
	VMID           string `json:"vmId"`
	Lineage        string `json:"lineage"`
	Ref            string `json:"ref"`
	Holder         string `json:"holder"`
	State          string `json:"state"`
	HeadCommit     string `json:"headCommit"`
	Reused         bool   `json:"reused"`
	LeaseExpiresAt int64  `json:"leaseExpiresAt"`
}

type ExecCommitOptions struct {
	Author  string `json:"author,omitempty"`
	Message string `json:"message,omitempty"`
	Skip    bool   `json:"skip,omitempty"`
}

type ExecRequest struct {
	ExecID   string             `json:"execId"`
	Command  string             `json:"command"`
	Cwd      string             `json:"cwd,omitempty"`
	Env      map[string]string  `json:"env,omitempty"`
	TimeoutS int                `json:"timeoutS,omitempty"`
	Commit   *ExecCommitOptions `json:"commit,omitempty"`
}

type ExecResponse struct {
	ExecID     string                     `json:"execId"`
	ExitCode   int                        `json:"exitCode"`
	Stdout     string                     `json:"stdout"`
	Stderr     string                     `json:"stderr"`
	Cwd        string                     `json:"cwd"`
	TimedOut   bool                       `json:"timedOut"`
	DurationMs int64                      `json:"durationMs"`
	BillableMs int64                      `json:"billableMs"`
	Commit     repo.WorkspaceCommitResult `json:"commit"`
}

type RenewLeaseRequest struct {
	LeaseS int `json:"leaseS"`
}

type RenewLeaseResponse struct {
	VMID           string `json:"vmId"`
	State          string `json:"state"`
	LeaseExpiresAt int64  `json:"leaseExpiresAt"`
}

type StopVMResponse struct {
	VMID       string `json:"vmId"`
	State      string `json:"state"`
	Commit     string `json:"commit"`
	UnbilledMs int64  `json:"unbilledMs"`
}

type GetVMResponse struct {
	VMID           string `json:"vmId"`
	Lineage        string `json:"lineage"`
	Ref            string `json:"ref"`
	Holder         string `json:"holder"`
	State          string `json:"state"`
	HeadCommit     string `json:"headCommit"`
	LeaseExpiresAt int64  `json:"leaseExpiresAt"`
}
