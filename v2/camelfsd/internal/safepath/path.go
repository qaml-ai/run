// Package safepath reads tenant-controlled trees without following symlinks.
package safepath

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"sort"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// DefaultMaxFileBytes caps full-file reads so a tenant-created sparse or huge file
// cannot exhaust daemon memory.
const DefaultMaxFileBytes int64 = 64 * 1024 * 1024

// ErrFileTooLarge is returned when a regular file exceeds the caller's size limit.
var ErrFileTooLarge = errors.New("file exceeds maximum allowed size")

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

func (r *Root) openParent(name string) (*os.File, string, bool, error) {
	if !fs.ValidPath(name) || name == "." {
		return nil, "", false, &fs.PathError{Op: "open", Path: name, Err: fs.ErrInvalid}
	}
	parent := r.dir
	parts := strings.Split(name, "/")
	for i := 0; i < len(parts)-1; i++ {
		flags := unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NOFOLLOW | unix.O_DIRECTORY | unix.O_NONBLOCK
		fd, err := unix.Openat(int(parent.Fd()), parts[i], flags, 0)
		if parent != r.dir {
			_ = parent.Close()
		}
		if err != nil {
			return nil, "", false, &fs.PathError{Op: "open", Path: name, Err: err}
		}
		parent = os.NewFile(uintptr(fd), parts[i])
	}
	return parent, parts[len(parts)-1], parent != r.dir, nil
}

func (r *Root) openDir(name string) (*os.File, error) {
	if !fs.ValidPath(name) {
		return nil, &fs.PathError{Op: "open", Path: name, Err: fs.ErrInvalid}
	}
	parent := r.dir
	parts := strings.Split(name, "/")
	for _, part := range parts {
		flags := unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NOFOLLOW | unix.O_DIRECTORY | unix.O_NONBLOCK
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

// Readlink reads a symlink target relative to the pinned root without following
// symlinks in any ancestor directory component.
func (r *Root) Readlink(name string) (string, error) {
	parent, base, ownParent, err := r.openParent(name)
	if err != nil {
		return "", err
	}
	if ownParent {
		defer parent.Close()
	}
	for size := 256; size <= 64*1024; size *= 2 {
		buf := make([]byte, size)
		n, err := unix.Readlinkat(int(parent.Fd()), base, buf)
		if err != nil {
			return "", &fs.PathError{Op: "readlink", Path: name, Err: err}
		}
		if n < size {
			return string(buf[:n]), nil
		}
	}
	return "", &fs.PathError{Op: "readlink", Path: name, Err: unix.ENAMETOOLONG}
}

// GetDirXattr reads an extended attribute from a directory via a descriptor pinned
// with O_NOFOLLOW|O_DIRECTORY, eliminating path-based symlink races.
func (r *Root) GetDirXattr(name, attr string) ([]byte, error) {
	dir, err := r.openDir(name)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	for size := 64; size <= 64*1024; size *= 2 {
		buf := make([]byte, size)
		n, err := unix.Fgetxattr(int(dir.Fd()), attr, buf)
		if err == unix.ERANGE {
			continue
		}
		if err != nil {
			return nil, err
		}
		return buf[:n], nil
	}
	return nil, unix.ERANGE
}

// IsOpaqueDir reports whether the directory at name carries OverlayFS's opaque xattr. Only trusted.overlay.*: the
// daemon mounts its overlays as root without userxattr, where the kernel ignores user.overlay.* and lets the tenant
// set it on its own directories.
func (r *Root) IsOpaqueDir(name string) bool {
	dir, err := r.openDir(name)
	if err != nil {
		return false
	}
	defer dir.Close()
	var buf [8]byte
	for _, attr := range []string{"trusted.overlay.opaque"} {
		n, err := unix.Fgetxattr(int(dir.Fd()), attr, buf[:])
		if err == nil && n > 0 && buf[0] == 'y' {
			return true
		}
	}
	return false
}

// OverlayRedirect returns OverlayFS's redirect xattr value on the directory at name, if present.
func (r *Root) OverlayRedirect(name string) (string, bool) {
	for _, attr := range []string{"trusted.overlay.redirect"} { // not user.*: see IsOpaqueDir
		val, err := r.GetDirXattr(name, attr)
		if err == nil {
			s := strings.TrimRight(string(val), "\x00")
			if s != "" {
				return s, true
			}
		}
	}
	return "", false
}

func (r *Root) ReadFile(name string) ([]byte, fs.FileInfo, error) {
	return r.ReadFileLimit(name, DefaultMaxFileBytes)
}

// ReadFileLimit reads a regular file relative to the pinned root, refusing files
// larger than maxBytes (when maxBytes > 0) before allocating full file memory.
func (r *Root) ReadFileLimit(name string, maxBytes int64) ([]byte, fs.FileInfo, error) {
	return r.ReadFileCheck(name, maxBytes, nil)
}

// ReadFileCheck is ReadFileLimit with check, called with the open file's stat before any byte is read: an error from
// it is returned as is (with that stat). The buffer is allocated at the file's size, not grown while reading.
func (r *Root) ReadFileCheck(name string, maxBytes int64, check func(fs.FileInfo) error) ([]byte, fs.FileInfo, error) {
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
	if maxBytes > 0 && info.Size() > maxBytes {
		return nil, info, &fs.PathError{Op: "read", Path: name, Err: ErrFileTooLarge}
	}
	if check != nil {
		if err := check(info); err != nil {
			return nil, info, err
		}
	}
	data := make([]byte, info.Size())
	n, err := io.ReadFull(f, data)
	switch {
	case errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF):
		data = data[:n] // it shrank since the stat
	case err != nil:
		return nil, info, err
	default:
		// It may have grown since the stat: the rest, still bounded.
		var rest io.Reader = f
		if maxBytes > 0 {
			rest = io.LimitReader(f, maxBytes+1-int64(n))
		}
		more, err := io.ReadAll(rest)
		if err != nil {
			return nil, info, err
		}
		data = append(data, more...)
	}
	if maxBytes > 0 && int64(len(data)) > maxBytes {
		return nil, info, &fs.PathError{Op: "read", Path: name, Err: ErrFileTooLarge}
	}
	return data, info, nil
}

// ReadFileRange reads at most limit bytes (or the remainder when limit == 0) starting at
// offset using ReadAt, refusing reads larger than maxBytes without reading the full file.
// head returns up to 8192 bytes from offset 0 for binary sniffing.
func (r *Root) ReadFileRange(name string, offset, limit, maxBytes int64) (slice []byte, head []byte, info fs.FileInfo, err error) {
	if offset < 0 || limit < 0 {
		return nil, nil, nil, &fs.PathError{Op: "read", Path: name, Err: fs.ErrInvalid}
	}
	f, err := r.Open(name)
	if err != nil {
		return nil, nil, nil, err
	}
	defer f.Close()
	info, err = f.Stat()
	if err != nil {
		return nil, nil, nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, nil, nil, &fs.PathError{Op: "read", Path: name, Err: fs.ErrInvalid}
	}
	fullSize := info.Size()
	start := offset
	if start > fullSize {
		start = fullSize
	}
	toRead := fullSize - start
	if limit > 0 && limit < toRead {
		toRead = limit
	}
	if maxBytes > 0 && toRead > maxBytes {
		return nil, nil, info, &fs.PathError{Op: "read", Path: name, Err: ErrFileTooLarge}
	}
	osFile := f.(*os.File)
	if toRead > 0 {
		sr := io.NewSectionReader(osFile, start, toRead)
		slice, err = io.ReadAll(sr)
		if err != nil {
			return nil, nil, info, err
		}
	} else {
		slice = []byte{}
	}
	if start == 0 {
		if len(slice) > 8192 {
			head = slice[:8192]
		} else {
			head = slice
		}
	} else if fullSize > 0 {
		sniffLen := fullSize
		if sniffLen > 8192 {
			sniffLen = 8192
		}
		headBuf := make([]byte, sniffLen)
		n, rErr := osFile.ReadAt(headBuf, 0)
		if rErr != nil && !errors.Is(rErr, io.EOF) {
			return nil, nil, info, rErr
		}
		head = headBuf[:n]
	}
	return slice, head, info, nil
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
	return ReadFileLimit(root, name, DefaultMaxFileBytes)
}

// ReadFileLimit opens root and reads name with an explicit byte cap.
func ReadFileLimit(root, name string, maxBytes int64) ([]byte, fs.FileInfo, error) {
	r, err := OpenRoot(root)
	if err != nil {
		return nil, nil, err
	}
	defer r.Close()
	return r.ReadFileLimit(name, maxBytes)
}

var _ fs.ReadDirFS = (*Root)(nil)
