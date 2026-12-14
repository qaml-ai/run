package cfcontainer

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"strings"

	"golang.org/x/sys/unix"
)

// Root daemon writes must not follow paths supplied by the unprivileged shell.
// Resolve each directory below a held descriptor, and replace files atomically:
// neither symlinks nor hardlinks can redirect writes into daemon-owned files.
type workspaceWriter struct {
	root int
	uid  int
	gid  int
}

func openWorkspaceWriter(dir string, uid, gid int) (*workspaceWriter, error) {
	fd, err := unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	return &workspaceWriter{root: fd, uid: uid, gid: gid}, nil
}

func (w *workspaceWriter) close() { _ = unix.Close(w.root) }

var ErrInvalidWorkspacePath = errors.New("invalid workspace path")

// ApplyOpsToDir applies live operations beneath a directory without following tenant symlinks.
func ApplyOpsToDir(dir string, owner FileOwner, ops []LiveOp) error {
	writer, err := openWorkspaceWriter(dir, int(owner.UID), int(owner.GID))
	if err != nil {
		return err
	}
	defer writer.close()
	for _, op := range ops {
		switch op.Kind {
		case "put", "delete", "move":
		default:
			return fmt.Errorf("unknown operation kind %q", op.Kind)
		}
		clean, err := applyPath(op.Path)
		if err != nil {
			return err
		}
		switch op.Kind {
		case "put":
			perm := op.Mode & 0o777
			if perm == 0 {
				perm = 0o644
			}
			err = writer.put(clean, op.Data, perm)
		case "delete":
			err = writer.remove(clean)
		case "move":
			from, pathErr := applyPath(op.From)
			if pathErr != nil {
				return pathErr
			}
			if from == clean {
				continue
			}
			err = writer.move(from, clean)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func applyPath(raw string) (string, error) {
	if raw == "" || path.IsAbs(raw) || strings.ContainsRune(raw, '\x00') {
		return "", ErrInvalidWorkspacePath
	}
	for _, part := range strings.Split(raw, "/") {
		if part == ".." {
			return "", ErrInvalidWorkspacePath
		}
	}
	clean := path.Clean(raw)
	if clean == "." {
		return "", ErrInvalidWorkspacePath
	}
	return clean, nil
}

func openApplyDir(parent int, name string) (int, error) {
	return unix.Openat2(parent, name, &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS,
	})
}

func (w *workspaceWriter) parent(name string, create bool) (int, string, error) {
	fd, err := unix.Dup(w.root)
	if err != nil {
		return -1, "", err
	}
	parts := strings.Split(name, "/")
	for _, part := range parts[:len(parts)-1] {
		next, openErr := openApplyDir(fd, part)
		if errors.Is(openErr, unix.ENOENT) && create {
			created := unix.Mkdirat(fd, part, 0o755)
			if created != nil && !errors.Is(created, unix.EEXIST) {
				_ = unix.Close(fd)
				return -1, "", created
			}
			next, openErr = openApplyDir(fd, part)
			if openErr == nil && created == nil {
				openErr = unix.Fchown(next, w.uid, w.gid)
			}
		}
		_ = unix.Close(fd)
		if openErr != nil {
			if next >= 0 {
				_ = unix.Close(next)
			}
			return -1, "", openErr
		}
		fd = next
	}
	return fd, parts[len(parts)-1], nil
}

func rejectApplySymlink(parent int, name string) error {
	var st unix.Stat_t
	if err := unix.Fstatat(parent, name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		if errors.Is(err, unix.ENOENT) {
			return nil
		}
		return err
	}
	if st.Mode&unix.S_IFMT == unix.S_IFLNK {
		return unix.ELOOP
	}
	return nil
}

func (w *workspaceWriter) put(name string, data []byte, mode uint32) error {
	parent, base, err := w.parent(name, true)
	if err != nil {
		return err
	}
	defer unix.Close(parent)
	if err := rejectApplySymlink(parent, base); err != nil {
		return err
	}
	// The temporary inode is never a tenant-controlled hardlink or symlink.
	tmp := ".camelfs-write-" + newDeltaID()
	fd, err := unix.Openat(parent, tmp, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_CLOEXEC|unix.O_NOFOLLOW, mode)
	if err != nil {
		return err
	}
	defer unix.Unlinkat(parent, tmp, 0)
	f := os.NewFile(uintptr(fd), tmp)
	if _, err = f.Write(data); err == nil {
		err = f.Chown(w.uid, w.gid)
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return unix.Renameat(parent, tmp, parent, base)
}

func removeApplyAt(parent int, name string) error {
	err := unix.Unlinkat(parent, name, 0)
	if err == nil || errors.Is(err, unix.ENOENT) {
		return nil
	}
	if !errors.Is(err, unix.EISDIR) && !errors.Is(err, unix.EPERM) {
		return err
	}
	fd, err := openApplyDir(parent, name)
	if err != nil {
		return err
	}
	f := os.NewFile(uintptr(fd), name)
	defer f.Close()
	for {
		names, readErr := f.Readdirnames(128)
		for _, child := range names {
			if err := removeApplyAt(fd, child); err != nil {
				return err
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return readErr
		}
	}
	return unix.Unlinkat(parent, name, unix.AT_REMOVEDIR)
}

func (w *workspaceWriter) remove(name string) error {
	parent, base, err := w.parent(name, false)
	if errors.Is(err, unix.ENOENT) {
		return nil
	}
	if err != nil {
		return err
	}
	defer unix.Close(parent)
	return removeApplyAt(parent, base)
}

func (w *workspaceWriter) move(from, to string) error {
	source, oldBase, err := w.parent(from, false)
	if err != nil {
		return err
	}
	defer unix.Close(source)
	target, newBase, err := w.parent(to, true)
	if err != nil {
		return err
	}
	defer unix.Close(target)
	if err := rejectApplySymlink(source, oldBase); err != nil {
		return err
	}
	if err := rejectApplySymlink(target, newBase); err != nil {
		return err
	}
	return unix.Renameat(source, oldBase, target, newBase)
}
