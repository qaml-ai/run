// Package safepath reads tenant-controlled trees without following symlinks.
package safepath

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"runtime"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"
)

var openat2Unavailable atomic.Bool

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

func (r *Root) openFd(name, origPath string, extraFlags int) (int, error) {
	if !fs.ValidPath(name) {
		return -1, &fs.PathError{Op: "open", Path: origPath, Err: fs.ErrInvalid}
	}
	baseFlags := unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NOFOLLOW | unix.O_NONBLOCK
	flags := baseFlags | extraFlags
	dirFd := int(r.dir.Fd())
	if !openat2Unavailable.Load() {
		how := unix.OpenHow{
			Flags:   uint64(flags),
			Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS,
		}
		fd, err := unix.Openat2(dirFd, name, &how)
		runtime.KeepAlive(r.dir)
		if err == nil {
			return fd, nil
		}
		if err == unix.ENOSYS {
			openat2Unavailable.Store(true)
		} else if err != unix.EPERM {
			return -1, &fs.PathError{Op: "open", Path: origPath, Err: err}
		}
	}
	curFd := dirFd
	rest := name
	for {
		slash := strings.IndexByte(rest, '/')
		var part string
		partFlags := baseFlags
		if slash >= 0 {
			part = rest[:slash]
			rest = rest[slash+1:]
			partFlags |= unix.O_DIRECTORY
		} else {
			part = rest
			partFlags |= extraFlags
		}
		nextFd, err := unix.Openat(curFd, part, partFlags, 0)
		if curFd != dirFd {
			_ = unix.Close(curFd)
		} else {
			runtime.KeepAlive(r.dir)
		}
		if err != nil {
			return -1, &fs.PathError{Op: "open", Path: origPath, Err: err}
		}
		if slash < 0 {
			return nextFd, nil
		}
		curFd = nextFd
	}
}

func (r *Root) Open(name string) (fs.File, error) {
	fd, err := r.openFd(name, name, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), name), nil
}

func (r *Root) openParent(name string) (int, string, bool, error) {
	if !fs.ValidPath(name) || name == "." {
		return -1, "", false, &fs.PathError{Op: "open", Path: name, Err: fs.ErrInvalid}
	}
	slash := strings.LastIndexByte(name, '/')
	if slash < 0 {
		return int(r.dir.Fd()), name, false, nil
	}
	fd, err := r.openFd(name[:slash], name, unix.O_DIRECTORY)
	if err != nil {
		return -1, "", false, err
	}
	return fd, name[slash+1:], true, nil
}

// Readlink reads a symlink target relative to the pinned root without following
// symlinks in any ancestor directory component.
func (r *Root) Readlink(name string) (string, error) {
	parentFd, base, ownParent, err := r.openParent(name)
	if err != nil {
		return "", err
	}
	if ownParent {
		defer unix.Close(parentFd)
	} else {
		defer runtime.KeepAlive(r.dir)
	}
	var stackBuf [256]byte
	if n, err := unix.Readlinkat(parentFd, base, stackBuf[:]); err != nil {
		return "", &fs.PathError{Op: "readlink", Path: name, Err: err}
	} else if n < len(stackBuf) {
		return string(stackBuf[:n]), nil
	}
	for size := 512; size <= 64*1024; size *= 2 {
		buf := make([]byte, size)
		n, err := unix.Readlinkat(parentFd, base, buf)
		if err != nil {
			return "", &fs.PathError{Op: "readlink", Path: name, Err: err}
		}
		if n < size {
			return string(buf[:n]), nil
		}
	}
	return "", &fs.PathError{Op: "readlink", Path: name, Err: unix.ENAMETOOLONG}
}

// IsOpaqueDir reports whether the directory at name carries OverlayFS's opaque xattr. Only trusted.overlay.*: the
// daemon mounts its overlays as root without userxattr, where the kernel ignores user.overlay.* and lets the tenant
// set it on its own directories.
func (r *Root) IsOpaqueDir(name string) bool {
	fd, err := r.openFd(name, name, unix.O_DIRECTORY)
	if err != nil {
		return false
	}
	defer unix.Close(fd)
	var buf [8]byte
	n, err := unix.Fgetxattr(fd, "trusted.overlay.opaque", buf[:])
	return err == nil && n > 0 && buf[0] == 'y'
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
		slice = make([]byte, toRead)
		var off int64
		for off < toRead {
			n, rErr := osFile.ReadAt(slice[off:], start+off)
			off += int64(n)
			if errors.Is(rErr, io.EOF) {
				break
			}
			if rErr != nil {
				return nil, nil, info, rErr
			}
		}
		slice = slice[:off]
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
	return r.ReadDirLimit(name, -1)
}

// ReadDirLimit examines at most n names before sorting. A nonpositive n reads all names.
func (r *Root) ReadDirLimit(name string, n int) ([]fs.DirEntry, error) {
	fd, err := r.openFd(name, name, unix.O_DIRECTORY)
	if err != nil {
		return nil, err
	}
	dir := os.NewFile(uintptr(fd), name)
	defer dir.Close()
	names, err := dir.Readdirnames(n)
	if err != nil && err != io.EOF {
		return nil, err
	}
	infos := make([]fileInfo, 0, len(names))
	dirFd := int(dir.Fd())
	for _, entName := range names {
		var st unix.Stat_t
		if err := unix.Fstatat(dirFd, entName, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return nil, err
		}
		infos = append(infos, fileInfo{name: entName, st: st})
	}
	runtime.KeepAlive(dir)
	sort.Slice(infos, func(i, j int) bool { return infos[i].name < infos[j].name })
	out := make([]fs.DirEntry, len(infos))
	for i := range infos {
		out[i] = &infos[i]
	}
	return out, nil
}

type fileInfo struct {
	name string
	st   unix.Stat_t
}

func (i *fileInfo) Name() string               { return i.name }
func (i *fileInfo) Size() int64                { return i.st.Size }
func (i *fileInfo) ModTime() time.Time         { return time.Time{} }
func (i *fileInfo) IsDir() bool                { return i.Mode().IsDir() }
func (i *fileInfo) Sys() any                   { return &i.st }
func (i *fileInfo) Type() fs.FileMode          { return i.Mode().Type() }
func (i *fileInfo) Info() (fs.FileInfo, error) { return i, nil }
func (i *fileInfo) Mode() fs.FileMode {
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

var _ fs.ReadDirFS = (*Root)(nil)
