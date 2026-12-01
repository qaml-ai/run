package cfcontainer

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

const resolveInWorkspace = unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_XDEV

// bindReadOnlyPaths puts a read-only bind mount over every read-only path of the overlay.
//
// Each path is resolved beneath the workspace without following symlinks (a manifest symlink
// cannot redirect the mount outside it); a missing path becomes an empty tenant-owned directory.
// The bind is made from and remounted through O_PATH descriptors (/proc/self/fd/N), so nothing is
// resolved twice. MS_RDONLY on a bind is a per-mount flag: the kernel locks it (MNT_LOCK_READONLY)
// in any mount namespace a less privileged user namespace copies, so even a tenant that gets
// CAP_SYS_ADMIN inside its own user namespace cannot clear it, nor unmount the bind to reach the
// writable overlay beneath.
func (s *MountSession) bindReadOnlyPaths(owner *FileOwner) error {
	if len(s.access.ReadOnlyPaths) == 0 {
		return nil
	}
	root, err := unix.Open(s.MountDir, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return fmt.Errorf("open workspace: %w", err)
	}
	defer unix.Close(root)
	for _, rel := range s.access.ReadOnlyPaths {
		if err := ensureWorkspaceDir(root, rel, owner); err != nil {
			return fmt.Errorf("read-only path %q: %w", rel, err)
		}
		fd, err := unix.Openat2(root, rel, &unix.OpenHow{Flags: unix.O_PATH | unix.O_CLOEXEC, Resolve: resolveInWorkspace})
		if err != nil {
			return fmt.Errorf("read-only path %q: %w", rel, err)
		}
		src := fmt.Sprintf("/proc/self/fd/%d", fd)
		err = unix.Mount(src, src, "", unix.MS_BIND, "")
		_ = unix.Close(fd)
		if err != nil {
			return fmt.Errorf("bind read-only path %q: %w", rel, err)
		}
		full := filepath.Join(s.MountDir, rel)
		s.roBinds = append(s.roBinds, full)
		// Reopen: the earlier descriptor names the dentry under the new bind, not the bind itself.
		top, err := unix.Openat2(root, rel, &unix.OpenHow{Flags: unix.O_PATH | unix.O_CLOEXEC, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS})
		if err != nil {
			return fmt.Errorf("reopen read-only path %q: %w", rel, err)
		}
		topPath := fmt.Sprintf("/proc/self/fd/%d", top)
		err = unix.Mount("", topPath, "", unix.MS_REMOUNT|unix.MS_BIND|unix.MS_RDONLY|unix.MS_NOSUID|unix.MS_NODEV, "")
		_ = unix.Close(top)
		if err != nil {
			return fmt.Errorf("remount read-only path %q: %w", rel, err)
		}
	}
	return nil
}

// ensureWorkspaceDir creates the missing directories of rel beneath root, refusing symlinks.
// An existing path of any type (file or directory) is left as is: both can be bind mounted.
func ensureWorkspaceDir(root int, rel string, owner *FileOwner) error {
	cur := ""
	for _, part := range strings.Split(rel, "/") {
		next := part
		if cur != "" {
			next = cur + "/" + part
		}
		fd, err := unix.Openat2(root, next, &unix.OpenHow{Flags: unix.O_PATH | unix.O_CLOEXEC, Resolve: resolveInWorkspace})
		if err == nil {
			_ = unix.Close(fd)
			cur = next
			continue
		}
		if !errors.Is(err, unix.ENOENT) {
			return err
		}
		parent := root
		if cur != "" {
			parent, err = unix.Openat2(root, cur, &unix.OpenHow{Flags: unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: resolveInWorkspace})
			if err != nil {
				return err
			}
		}
		err = unix.Mkdirat(parent, part, 0o755)
		if err == nil && owner != nil {
			err = unix.Fchownat(parent, part, int(owner.UID), int(owner.GID), unix.AT_SYMLINK_NOFOLLOW)
		}
		if parent != root {
			_ = unix.Close(parent)
		}
		if err != nil && !errors.Is(err, unix.EEXIST) {
			return err
		}
		cur = next
	}
	return nil
}
