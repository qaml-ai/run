// Package safepath reads tenant-controlled trees without following symlinks.
package safepath

import (
	"io"
	"io/fs"
	"os"
	"sort"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// Root pins the trusted root directory. Every descendant component is opened
// relative to an already-open directory with O_NOFOLLOW, including during races
// with tenant renames. O_NONBLOCK prevents a substituted FIFO from hanging a read.
type Root struct{ dir *os.File }

func OpenRoot(name string) (*Root, error) {
	fd, err := unix.Open(name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	return &Root{dir: os.NewFile(uintptr(fd), name)}, nil
}

func (r *Root) Close() error { return r.dir.Close() }

func (r *Root) Open(name string) (fs.File, error) {
	if !fs.ValidPath(name) {
		return nil, &fs.PathError{Op: "open", Path: name, Err: fs.ErrInvalid}
	}
	parent := r.dir
	parts := strings.Split(name, "/")
	for i, part := range parts {
		flags := unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NOFOLLOW | unix.O_NONBLOCK
		if i < len(parts)-1 {
			flags |= unix.O_DIRECTORY
		}
		fd, err := unix.Openat(int(parent.Fd()), part, flags, 0)
		if parent != r.dir {
			_ = parent.Close()
		}
		if err != nil {
			return nil, &fs.PathError{Op: "open", Path: name, Err: err}
		}
		parent = os.NewFile(uintptr(fd), part)
	}
	return parent, nil
}

func (r *Root) ReadFile(name string) ([]byte, fs.FileInfo, error) {
	f, err := r.Open(name)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, nil, &fs.PathError{Op: "read", Path: name, Err: fs.ErrInvalid}
	}
	data, err := io.ReadAll(f)
	return data, info, err
}

// ReadDir snapshots metadata through the pinned directory fd, so neither a
// symlink nor a directory replacement can redirect a walker outside this root.
func (r *Root) ReadDir(name string) ([]fs.DirEntry, error) {
	f, err := r.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	dir := f.(*os.File)
	entries, err := dir.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	out := make([]fs.DirEntry, 0, len(entries))
	for _, ent := range entries {
		var st unix.Stat_t
		if err := unix.Fstatat(int(dir.Fd()), ent.Name(), &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return nil, err
		}
		out = append(out, fs.FileInfoToDirEntry(fileInfo{name: ent.Name(), st: st}))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name() < out[j].Name() })
	return out, nil
}

type fileInfo struct {
	name string
	st   unix.Stat_t
}

func (i fileInfo) Name() string       { return i.name }
func (i fileInfo) Size() int64        { return i.st.Size }
func (i fileInfo) ModTime() time.Time { return time.Time{} }
func (i fileInfo) IsDir() bool        { return i.Mode().IsDir() }
func (i fileInfo) Sys() any           { return &i.st }
func (i fileInfo) Mode() fs.FileMode {
	m := fs.FileMode(i.st.Mode & 0o777)
	switch i.st.Mode & unix.S_IFMT {
	case unix.S_IFDIR:
		m |= fs.ModeDir
	case unix.S_IFLNK:
		m |= fs.ModeSymlink
	case unix.S_IFIFO:
		m |= fs.ModeNamedPipe
	case unix.S_IFSOCK:
		m |= fs.ModeSocket
	case unix.S_IFCHR:
		m |= fs.ModeDevice | fs.ModeCharDevice
	case unix.S_IFBLK:
		m |= fs.ModeDevice
	}
	return m
}

// ReadFile is the single-file form used by delta exporters as well as repo reads.
func ReadFile(root, name string) ([]byte, fs.FileInfo, error) {
	r, err := OpenRoot(root)
	if err != nil {
		return nil, nil, err
	}
	defer r.Close()
	return r.ReadFile(name)
}

var _ fs.ReadDirFS = (*Root)(nil)
