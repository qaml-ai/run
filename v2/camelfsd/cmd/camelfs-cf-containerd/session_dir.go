package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/cfcontainer"
)

// Claude Managed Agents' session directory. Its agents read uploads at /mnt/session/uploads/ and deliver files by
// writing to /mnt/session/outputs/. A VM mounted with sessionDir gets /mnt/session as a symlink to the workspace's
// mnt/session/, so those paths are camelFS files: the outputs are committed like any workspace write, and the
// Worker publishes them through the compatibility Files API. The file tools already resolve /mnt/session/... to the
// same workspace path.
const sessionLinkPath = "/mnt/session"

// sessionWorkspaceDir is the workspace-relative directory /mnt/session points at.
const sessionWorkspaceDir = "mnt/session"

// prepareSessionDir makes mountDir/mnt/session/outputs (tenant-owned, so `ls` and `cp x /mnt/session/outputs/` work
// before the agent makes it) when the workspace is writable, and, when link is
// set, points linkPath at mountDir/mnt/session. A read-only workspace gets the link only: its outputs directory
// cannot be written, so it is not made (a write there fails with the kernel's own error).
//
// The link is container-global, so it is made only in a dedicated container (one VM per container). An existing
// symlink at linkPath (a remount) is replaced; anything else there is an error.
func prepareSessionDir(mountDir, linkPath string, owner cfcontainer.FileOwner, writable, link bool) error {
	if writable {
		if err := ensureTenantDirs(mountDir, owner, "mnt", "session", "outputs"); err != nil {
			return fmt.Errorf("session dir: %w", err)
		}
	}
	if !link {
		return nil
	}
	if err := replaceOwnSymlink(linkPath, filepath.Join(mountDir, sessionWorkspaceDir)); err != nil {
		return fmt.Errorf("session link: %w", err)
	}
	return nil
}

// ensureTenantDirs makes mountDir/parts[0]/parts[1]/... as tenant-owned directories where they are missing. An
// existing non-directory on the way is an error. Empty directories are not workspace changes (collect_delta skips
// them), so making them never shows up in a checkpoint.
func ensureTenantDirs(mountDir string, owner cfcontainer.FileOwner, parts ...string) error {
	cur := mountDir
	for _, part := range parts {
		cur = filepath.Join(cur, part)
		info, err := os.Lstat(cur)
		switch {
		case err == nil && info.IsDir():
			continue
		case err == nil:
			return fmt.Errorf("%s exists in the workspace and is not a directory", filepath.ToSlash(cur[len(mountDir)+1:]))
		case !errors.Is(err, fs.ErrNotExist):
			return err
		}
		if err := os.Mkdir(cur, 0o755); err != nil && !errors.Is(err, fs.ErrExist) {
			return err
		}
		if os.Geteuid() == 0 {
			if err := os.Lchown(cur, int(owner.UID), int(owner.GID)); err != nil {
				return err
			}
		}
	}
	return nil
}

// workspaceLinkPath is the sandbox's workspace root as agents and the vendor contracts name it (OpenAI's hosted
// environments: `/workspace`, and the file tools resolve `/workspace/...` the same way). The mount itself lives at
// <data-dir>/<vm>/workspace, so a dedicated container links /workspace to it. A symlink, not a copy or bind mount:
// whatever the mount enforces (read-only workspaces, read-only paths) holds for /workspace/... unchanged.
const workspaceLinkPath = "/workspace"

// replaceOwnSymlink points linkPath at target, replacing an earlier symlink there (a remount). Anything else at linkPath
// is an error, never removed.
func replaceOwnSymlink(linkPath, target string) error {
	if err := os.MkdirAll(filepath.Dir(linkPath), 0o755); err != nil {
		return err
	}
	if info, err := os.Lstat(linkPath); err == nil {
		if info.Mode()&os.ModeSymlink == 0 {
			return fmt.Errorf("%s exists and is not a symlink", linkPath)
		}
		if err := os.Remove(linkPath); err != nil {
			return err
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return os.Symlink(target, linkPath)
}

// mountedAccess is the policy a mount response echoes: the read-only policy plus sessionDir, so a Worker can tell a
// daemon that honours sessionDir from an older one that ignores it.
type mountedAccess struct {
	cfcontainer.WorkspaceAccess
	SessionDir bool `json:"sessionDir,omitempty"`
	// SessionLink is false when a shared (non-dedicated) daemon made the outputs directory but not /mnt/session.
	SessionLink bool `json:"sessionLink,omitempty"`
	// MemoryDir: /mnt/memory links to the workspace's mnt/memory (memory_dir.go). Echoed only when the link was made.
	MemoryDir bool `json:"memoryDir,omitempty"`
	// RootUsers: commands run as root of a user namespace with uids 0-4294867294 (rootns.go).
	RootUsers bool `json:"rootUsers,omitempty"`
}
