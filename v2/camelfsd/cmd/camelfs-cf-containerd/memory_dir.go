package main

import (
	"fmt"
	"path/filepath"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/cfcontainer"
)

// Claude Managed Agents' memory stores. Anthropic mounts each store a session attaches at /mnt/memory/<slug>/ (the
// resource's mount_path). camelRun copies each store into the workspace at mnt/memory/<slug>/, and a VM mounted with
// memoryDir gets /mnt/memory as a symlink to the workspace's mnt/memory/, so the path the API returns works in the
// shell too. A symlink, not a copy or a bind mount: a read_only store's directory is a read-only path of the mount
// (readOnlyPaths), and that holds through the link unchanged; writes to a read_write store are workspace changes,
// checkpointed and synced to the store like writes by the workspace path.
const memoryLinkPath = "/mnt/memory"

// memoryWorkspaceDir is the workspace-relative directory /mnt/memory points at.
const memoryWorkspaceDir = "mnt/memory"

// prepareMemoryDir makes mountDir/mnt/memory (tenant-owned, so the link never dangles while every store is empty)
// when the workspace is writable, and points linkPath at it. A read-only workspace gets the link only.
//
// The link is container-global, so the caller makes it only in a dedicated container (one VM per container). An
// existing symlink at linkPath (a remount) is replaced; anything else there is an error.
func prepareMemoryDir(mountDir, linkPath string, owner cfcontainer.FileOwner, writable bool) error {
	if writable {
		if err := ensureTenantDirs(mountDir, owner, "mnt", "memory"); err != nil {
			return fmt.Errorf("memory dir: %w", err)
		}
	}
	if err := replaceOwnSymlink(linkPath, filepath.Join(mountDir, memoryWorkspaceDir)); err != nil {
		return fmt.Errorf("memory link: %w", err)
	}
	return nil
}
