package cfcontainer

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/safepath"
	"golang.org/x/sys/unix"
)

const (
	// MaxDeltaFileBytes caps one file a checkpoint collects, in both cowfuse and overlay modes (and the 500 MiB the
	// API takes for one file stays under it). Files of at least CollectOptions.BlobMinBytes never travel in a chunk
	// (the daemon keeps them and the Worker copies or uploads them in parts), so the size bounds the daemon's memory
	// for one file, not a response. The overlay's writable layer is on the container's disk and holds larger files: one
	// is reported in CollectResult.Skipped, stays in the sandbox, and the rest of the delta is committed: one file
	// never fails a checkpoint.
	MaxDeltaFileBytes int64 = 512 << 20
	// MaxCowFuseFileSize caps regular file sizes created via truncate/write in cowfuse mode,
	// matching MaxDeltaFileBytes so cowfuse writes never create files larger than checkpointing can collect.
	MaxCowFuseFileSize uint64 = uint64(MaxDeltaFileBytes)
)

// Linux POSIX S_IFMT constants.
const (
	S_IFMT  uint32 = 0o170000
	S_IFDIR uint32 = 0o040000
	S_IFREG uint32 = 0o100000
	S_IFLNK uint32 = 0o120000
)

// Linux /usr/include/linux/fuse.h protocol constants.
const (
	fuseKernelVersion      = 7
	fuseKernelMinorVersion = 39
	fuseRootID             = 1
	fuseInHeaderSize       = 40
	fuseOutHeaderSize      = 16
	fuseAttrSize           = 88
	fuseEntryOutSize       = 128
	fuseAttrOutSize        = 104
	fuseInitOutSize        = 64
	fuseOpenOutSize        = 16
	fuseWriteOutSize       = 8
	fuseKstatfsSize        = 80
	fuseDirentHdrSize      = 24
	fuseDirentPlusHdrSize  = fuseEntryOutSize + fuseDirentHdrSize
)

const (
	opLookup      uint32 = 1
	opForget      uint32 = 2
	opGetattr     uint32 = 3
	opSetattr     uint32 = 4
	opReadlink    uint32 = 5
	opSymlink     uint32 = 6
	opMknod       uint32 = 8
	opMkdir       uint32 = 9
	opUnlink      uint32 = 10
	opRmdir       uint32 = 11
	opRename      uint32 = 12
	opOpen        uint32 = 14
	opRead        uint32 = 15
	opWrite       uint32 = 16
	opStatfs      uint32 = 17
	opRelease     uint32 = 18
	opFsync       uint32 = 20
	opGetxattr    uint32 = 22
	opListxattr   uint32 = 23
	opFlush       uint32 = 25
	opInit        uint32 = 26
	opOpendir     uint32 = 27
	opReaddir     uint32 = 28
	opReleasedir  uint32 = 29
	opFsyncdir    uint32 = 30
	opAccess      uint32 = 34
	opCreate      uint32 = 35
	opDestroy     uint32 = 38
	opPoll        uint32 = 40
	opBatchForget uint32 = 42
	opReaddirplus uint32 = 44
	opRename2     uint32 = 45
)

const (
	fattrMode     uint32 = 1 << 0
	fattrSize     uint32 = 1 << 3
	fattrMtime    uint32 = 1 << 5
	fattrMtimeNow uint32 = 1 << 8
)

const (
	fopenDirectIO  uint32 = 1 << 0
	fopenKeepCache uint32 = 1 << 1
)

const (
	capAsyncRead      uint32 = 1 << 0
	capAtomicOTrunc   uint32 = 1 << 3
	capBigWrites      uint32 = 1 << 5
	capDoReaddirplus  uint32 = 1 << 13
	capReaddirplusAut uint32 = 1 << 14
	capWritebackCache uint32 = 1 << 16
	capParallelDirops uint32 = 1 << 18
	capMaxPages       uint32 = 1 << 22
	capInitExt        uint32 = 1 << 30
)

// FileOwner is the unprivileged workspace owner, distinct from the mount daemon.
type FileOwner struct {
	UID uint32
	GID uint32
}

// MountConfig tunes FUSE caching behavior (direct vs writeback+dentry cache).
type MountConfig struct {
	WritebackCache bool
	CacheTTLSec    uint64
	ReadOnly       bool
	Owner          *FileOwner
	// Access is enforced per FUSE request (EROFS), on top of any read-only kernel mount.
	Access WorkspaceAccess
}

// TreeEntry describes one immutable file, directory, or symlink in a snapshot manifest.
type TreeEntry struct {
	Path       string `json:"path"`
	Type       string `json:"type"`
	Mode       uint32 `json:"mode"`
	Size       uint64 `json:"size"`
	BlobHash   string `json:"hash"`
	LinkTarget string `json:"linkTarget,omitempty"`
}

// BlobFetcher fetches immutable blob bytes lazily by content hash (e.g. from Cloudflare Worker / R2).
type BlobFetcher interface {
	FetchBlob(ctx context.Context, hash string) ([]byte, error)
}

type BlobFetcherFunc func(ctx context.Context, hash string) ([]byte, error)

func (f BlobFetcherFunc) FetchBlob(ctx context.Context, hash string) ([]byte, error) {
	return f(ctx, hash)
}

// DeltaPut records a created or modified file/symlink since the last checkpoint.
// ErrInvalidTree: a workspace tree no filesystem can hold (a file with descendants). The mount refuses it.
var ErrInvalidTree = errors.New("invalid workspace tree")

type DeltaPut struct {
	Path       string
	Mode       uint32
	Data       []byte
	LinkTarget string
}

// WorkspaceDelta is the O(changed files) diff returned at checkpoint.
type WorkspaceDelta struct {
	Puts    []DeltaPut
	Deletes []string
	// Skipped: files left out because they are larger than MaxDeltaFileBytes. They stay dirty (never acked) and are
	// reported again by every collect until they shrink or go.
	Skipped []SkippedFile
}

// SkippedFile is a file a collect left out, and why.
type SkippedFile struct {
	Path string
	Size int64
}

// LiveOp is an external API write applied directly to the live FUSE workspace.
type LiveOp struct {
	Kind string
	Path string
	From string
	Mode uint32
	Data []byte
}

// Stats exposes counters proving lazy blob hydration and metadata locality.
type Stats struct {
	FuseRequests     int64 `json:"fuseRequests"`
	MetadataCalls    int64 `json:"metadataCalls"`
	ReadCalls        int64 `json:"readCalls"`
	WriteCalls       int64 `json:"writeCalls"`
	BlobFetches      int64 `json:"blobFetches"`
	BlobBytesFetched int64 `json:"blobBytesFetched"`
	// BlobCacheDiskBytes: fetched blobs held on the container's disk.
	BlobCacheDiskBytes int64          `json:"blobCacheDiskBytes"`
	Prefetch           *PrefetchStats `json:"prefetch,omitempty"`
	Ranged             *RangedStats   `json:"ranged,omitempty"`
	InodeCount         int            `json:"inodeCount"`
	DirtyCount         int            `json:"dirtyCount"`
	DeletedCount       int            `json:"deletedCount"`
}

type cowNode struct {
	ino            uint64
	parent         uint64
	name           string
	mode           uint32
	size           uint64
	mtimeSec       uint64
	mtimeNsec      uint32
	nlink          uint32
	uid            uint32
	gid            uint32
	blobHash       string
	linkTarget     string
	upperPath      string // non-empty once created or copied-up on local scratch disk
	dirty          bool
	children       map[string]*cowNode
	sortedChildren []*cowNode
}

func (n *cowNode) setChildLocked(name string, child *cowNode) {
	n.children[name] = child
	n.sortedChildren = nil
}

func (n *cowNode) deleteChildLocked(name string) {
	delete(n.children, name)
	n.sortedChildren = nil
}

func (n *cowNode) isDir() bool     { return n.mode&S_IFMT == S_IFDIR }
func (n *cowNode) isSymlink() bool { return n.mode&S_IFMT == S_IFLNK }

type commitSig struct {
	hash       [32]byte
	mode       uint32
	linkTarget string
	isSymlink  bool
}

type inFlightCall struct {
	done chan struct{}
	data []byte
	err  error
}

// CowFuseServer is a single-layer writable Copy-on-Write lazy FUSE filesystem.
// It requires ZERO kernel overlayfs, ZERO tmpfs mounts, ZERO CAP_SYS_ADMIN, and ZERO CAP_MKNOD,
// and mounts unprivileged via fusermount3 — making it directly compatible with Cloudflare Containers.
type CowFuseServer struct {
	fetcher  BlobFetcher
	upperDir string
	uid      uint32
	gid      uint32
	workers  int
	cfg      MountConfig

	mu           sync.RWMutex
	nextIno      uint64
	nodes        map[uint64]*cowNode
	root         *cowNode
	dirtyPaths   map[string]struct{}
	deletedPaths map[string]struct{}
	knownPaths   map[string]commitSig // baseline paths as of last acked checkpoint / ApplyOps
	pathSeq      map[string]uint64    // per-path mutation sequence for two-phase acks
	seqCounter   uint64
	pending      pendingSet
	blobs        *blobStore
	sfMu         sync.Mutex
	inFlight     map[string]*inFlightCall
	prefetch     atomic.Pointer[prefetcher] // set while a background prefetch runs (StartPrefetch)
	demandActive atomic.Int32               // on-demand blob fetches in flight; prefetch yields to them
	ranged       *rangedState               // chunked reads of large lower blobs (ranged.go)

	fuseRequests     atomic.Int64
	metadataCalls    atomic.Int64
	readCalls        atomic.Int64
	writeCalls       atomic.Int64
	blobFetches      atomic.Int64
	blobBytesFetched atomic.Int64
	pollRequests     atomic.Int64

	// pollHackLookup makes pollHackName resolve in the root while MountWithConfig disables
	// FUSE_POLL for the connection; see disableKernelPoll.
	pollHackLookup atomic.Bool
}

// The Go runtime registers every file os.OpenFile returns with its epoll netpoller. On a FUSE
// file, epoll_ctl(EPOLL_CTL_ADD) sends FUSE_POLL and waits for the answer, and the runtime makes
// that call without leaving its P (it is not a syscall the scheduler knows about). If this same
// process serves the mount, a garbage-collector stop-the-world that starts in that window waits
// for the blocked P forever, while the worker that read FUSE_POLL waits for the world to restart:
// the whole process freezes, timers included, and exit then waits on the unanswered request.
// The kernel stops sending FUSE_POLL on a connection once it is answered ENOSYS, so
// MountWithConfig triggers one with plain open(2)+poll(2), which do leave the P, before anything
// can open a file through the mount. (go-fuse does the same; see its pollHack.)
const (
	pollHackName = ".camelfs-poll-hack"
	pollHackIno  = ^uint64(0)
)

func normalizeEntryMode(e TreeEntry) uint32 {
	if e.Type == "dir" {
		perm := e.Mode & 0o777
		if perm == 0 {
			perm = 0o755
		}
		return S_IFDIR | perm
	}
	if e.Type == "symlink" || e.LinkTarget != "" {
		return S_IFLNK | 0o777
	}
	perm := e.Mode & 0o777
	if perm == 0 {
		perm = 0o644
	}
	return S_IFREG | perm
}

// LowerMtimeSec is the modification time of every file and directory of a mounted commit (2000-01-01T00:00:00Z).
// A tree does not record mtimes, and one that changes on every mount (the mount's time, before) made every
// Python bytecode file stale after a VM restart: `.pyc` records its source's mtime, so the first `import pandas`
// on a new VM recompiled every module it imported (about 4-5 s of CPU on the pilot, after the blobs were all on
// disk) and the rewritten `.pyc` files were committed again. With a fixed time, a file rewritten after one restore
// (the bytecode, a git index refreshed against it) stays valid on every later one.
const LowerMtimeSec uint64 = 946684800

// NewCowFuseServer initializes the in-memory inode tree from a commit manifest (zero blob RPCs).
func NewCowFuseServer(manifest []TreeEntry, fetcher BlobFetcher, upperDir string) (*CowFuseServer, error) {
	return NewCowFuseServerWithConfig(manifest, fetcher, upperDir, MountConfig{})
}

func NewCowFuseServerWithConfig(manifest []TreeEntry, fetcher BlobFetcher, upperDir string, cfg MountConfig) (*CowFuseServer, error) {
	if err := os.MkdirAll(upperDir, 0o755); err != nil {
		return nil, fmt.Errorf("mkdir upperDir: %w", err)
	}
	blobs, err := newBlobStore(filepath.Join(filepath.Dir(upperDir), "blobs"))
	if err != nil {
		return nil, fmt.Errorf("init blob cache: %w", err)
	}
	now := time.Now()
	uid := uint32(os.Getuid())
	gid := uint32(os.Getgid())
	if cfg.Owner != nil {
		uid, gid = cfg.Owner.UID, cfg.Owner.GID
	}
	root := &cowNode{
		ino:       fuseRootID,
		parent:    fuseRootID,
		name:      "",
		mode:      S_IFDIR | 0o755,
		nlink:     2,
		uid:       uid,
		gid:       gid,
		mtimeSec:  uint64(now.Unix()),
		mtimeNsec: uint32(now.Nanosecond()),
		children:  make(map[string]*cowNode),
	}
	s := &CowFuseServer{
		fetcher:      fetcher,
		upperDir:     upperDir,
		uid:          uid,
		gid:          gid,
		workers:      4,
		cfg:          cfg,
		nextIno:      fuseRootID + 1,
		nodes:        map[uint64]*cowNode{fuseRootID: root},
		root:         root,
		dirtyPaths:   make(map[string]struct{}),
		deletedPaths: make(map[string]struct{}),
		knownPaths:   make(map[string]commitSig),
		pathSeq:      make(map[string]uint64),
		blobs:        blobs,
		inFlight:     make(map[string]*inFlightCall),
		ranged:       newRangedState(manifest),
	}

	sorted := append([]TreeEntry(nil), manifest...)
	sort.Slice(sorted, func(i, j int) bool {
		di := strings.Count(sorted[i].Path, "/")
		dj := strings.Count(sorted[j].Path, "/")
		if di != dj {
			return di < dj
		}
		return sorted[i].Path < sorted[j].Path
	})

	for _, e := range sorted {
		clean := strings.Trim(path.Clean(e.Path), "/")
		if clean == "" || clean == "." {
			continue
		}
		parts := strings.Split(clean, "/")
		cur := root
		for i, part := range parts {
			if part == "" || part == "." || part == ".." {
				continue
			}
			isLast := i == len(parts)-1
			if !cur.isDir() {
				// A file or symlink with a descendant: no filesystem can hold this tree.
				return nil, fmt.Errorf("%w: %q is inside %q, which is not a directory", ErrInvalidTree, clean, strings.Join(parts[:i], "/"))
			}
			if existing, ok := cur.children[part]; ok {
				if isLast && (normalizeEntryMode(e)&S_IFMT == S_IFDIR) != existing.isDir() {
					return nil, fmt.Errorf("%w: %q is both a directory and a file", ErrInvalidTree, clean)
				}
				if isLast {
					existing.mode = normalizeEntryMode(e)
					existing.size = e.Size
					existing.blobHash = e.BlobHash
					existing.linkTarget = e.LinkTarget
				}
				cur = existing
				continue
			}
			ino := s.nextIno
			s.nextIno++
			n := &cowNode{
				ino:      ino,
				parent:   cur.ino,
				name:     part,
				mode:     S_IFDIR | 0o755,
				nlink:    1,
				uid:      uid,
				gid:      gid,
				mtimeSec: LowerMtimeSec,
			}
			if isLast {
				n.mode = normalizeEntryMode(e)
				n.size = e.Size
				n.blobHash = e.BlobHash
				n.linkTarget = e.LinkTarget
			}
			if n.isDir() {
				n.nlink = 2
				n.children = make(map[string]*cowNode)
				cur.nlink++
			}
			cur.children[part] = n
			s.nodes[ino] = n
			cur = n
		}
		if cur != nil && !cur.isDir() {
			s.knownPaths[clean] = commitSig{
				mode:       cur.mode,
				linkTarget: cur.linkTarget,
				isSymlink:  cur.isSymlink(),
			}
		}
	}
	s.addGitRepoDirsLocked(sorted)
	for _, n := range s.nodes {
		if n.isDir() && len(n.children) > 0 {
			children := make([]*cowNode, 0, len(n.children))
			for _, ch := range n.children {
				children = append(children, ch)
			}
			sort.Slice(children, func(i, j int) bool { return children[i].name < children[j].name })
			n.sortedChildren = children
		}
	}
	return s, nil
}

// addGitRepoDirsLocked gives every git repository in the tree (a .git directory with a HEAD file) its refs and
// objects directories. A checkpoint stores files, not empty directories, and git refuses a .git without both
// ("not a git repository"): a fresh `git init`, or a repository whose refs `git gc` packed, would otherwise come
// back unusable. The directories are only in the lower view, so they are never collected unless something is written
// in them; a path the tree already has (even as a file) is left as it is.
func (s *CowFuseServer) addGitRepoDirsLocked(entries []TreeEntry) {
	for _, e := range entries {
		clean := strings.Trim(path.Clean(e.Path), "/")
		if path.Base(clean) != "HEAD" || path.Base(path.Dir(clean)) != ".git" || normalizeEntryMode(e)&S_IFMT != S_IFREG {
			continue
		}
		gitDir := path.Dir(clean)
		for _, sub := range []string{"refs", "objects"} {
			if s.lookupPathLocked(gitDir+"/"+sub) == nil {
				s.ensureDirPathLocked(gitDir + "/" + sub)
			}
		}
	}
}

// MountSession manages an active FUSE (or RO FUSE + kernel overlayfs) mount.
type MountSession struct {
	MountDir  string
	UpperDir  string
	Server    *CowFuseServer
	fuseDev   *os.File
	cancel    context.CancelFunc
	serveDone chan error
	usedFuser bool

	overlayMode  bool
	lowerDir     string
	ovStateDir   string
	ovOnTmpfs    bool
	ovMu         *sync.Mutex
	ovLowerPaths map[string]struct{} // files/symlinks present in the read-only lower manifest
	ovBaseline   map[string]commitSig
	ovSeq        map[string]uint64 // per-path mutation sequence (ApplyOps) for two-phase acks
	ovSeqCounter uint64
	ovPending    pendingSet
	ovStat       map[string]statKey // stat of files known to match ovBaseline (statcache.go)
	ovGen        uint64             // moves with every ack and ApplyOps: what a kept scan (ovWalk) was computed against
	ovWalkCache  *ovWalk            // the last chunk's scan, for the chunk that continues it
	ovWalkReuses uint64             // chunks that reused a scan (tests, stats)
	ovNow        func() time.Time   // scan clock; nil is time.Now (a test hook)
	ovInspect    *overlayInspect    // optional test hook for whiteouts/opaque dirs without CAP_MKNOD

	access  WorkspaceAccess
	roBinds []string // read-only bind mounts over the overlay, unmounted (in reverse) before it
}

// Mount mounts CowFuseServer at mountDir. Root mounts with /dev/fuse and mount(2) itself;
// an unprivileged process uses the setuid fusermount3 (or fusermount) helper.
func Mount(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string) (*MountSession, error) {
	return MountWithConfig(ctx, manifest, fetcher, stateDir, mountDir, MountConfig{})
}

func MountWithConfig(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string, cfg MountConfig) (*MountSession, error) {
	upperDir := filepath.Join(stateDir, "upper")
	if err := os.MkdirAll(mountDir, 0o755); err != nil {
		return nil, err
	}
	srv, err := NewCowFuseServerWithConfig(manifest, fetcher, upperDir, cfg)
	if err != nil {
		return nil, err
	}

	var dev *os.File
	usedFuser := false
	if os.Geteuid() == 0 {
		// Root (the Cloudflare Containers daemon) never runs a mount helper: the image's
		// programs are outside the daemon's trust boundary, so a failure here is final.
		dev, err = mountDirect(mountDir, cfg.ReadOnly || cfg.Access.ReadOnly)
	} else if fmPath, lkErr := exec.LookPath("fusermount3"); lkErr == nil {
		dev, err = mountViaFusermount(fmPath, mountDir)
		usedFuser = true
	} else if fmPath, lkErr := exec.LookPath("fusermount"); lkErr == nil {
		dev, err = mountViaFusermount(fmPath, mountDir)
		usedFuser = true
	} else {
		dev, err = mountDirect(mountDir, cfg.ReadOnly || cfg.Access.ReadOnly)
	}
	if err != nil {
		return nil, err
	}

	// Ensure blocking fd mode before serving raw read(2)/write(2) syscalls.
	_ = unix.SetNonblock(int(dev.Fd()), false)

	sCtx, cancel := context.WithCancel(ctx)
	sess := &MountSession{
		MountDir:  mountDir,
		UpperDir:  upperDir,
		Server:    srv,
		fuseDev:   dev,
		cancel:    cancel,
		serveDone: make(chan error, 1),
		usedFuser: usedFuser,
		access:    cfg.Access,
	}
	srv.pollHackLookup.Store(true)
	go func() {
		sess.serveDone <- srv.ServeConcurrent(sCtx, dev)
	}()
	if err := sess.disableKernelPoll(); err != nil {
		// The mount still works; only an in-process open through it can freeze this process.
		log.Printf("cowfuse: could not disable FUSE_POLL on %s: %v", mountDir, err)
	}
	return sess, nil
}

// disableKernelPoll makes the kernel send FUSE_POLL once, from raw syscalls, so that it is
// answered ENOSYS and never sent again on this connection (see pollHackName).
func (s *MountSession) disableKernelPoll() error {
	defer s.Server.pollHackLookup.Store(false)
	p := filepath.Join(s.MountDir, pollHackName)
	var fd int
	var err error
	for {
		fd, err = unix.Open(p, unix.O_RDONLY|unix.O_CLOEXEC, 0)
		if !errors.Is(err, unix.EINTR) {
			break
		}
	}
	if err != nil {
		return fmt.Errorf("open %s: %w", pollHackName, err)
	}
	defer unix.Close(fd)
	for {
		_, err = unix.Poll([]unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}, 0)
		if !errors.Is(err, unix.EINTR) {
			break
		}
	}
	if err != nil {
		return fmt.Errorf("poll %s: %w", pollHackName, err)
	}
	if s.Server.pollRequests.Load() == 0 {
		return fmt.Errorf("poll %s: kernel sent no FUSE_POLL", pollHackName)
	}
	return nil
}

func mountViaFusermount(fmPath, mountDir string) (*os.File, error) {
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_SEQPACKET|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		fds, err = unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
		if err != nil {
			return nil, fmt.Errorf("socketpair: %w", err)
		}
	}
	parentSock := os.NewFile(uintptr(fds[0]), "fuse-comm-parent")
	childSock := os.NewFile(uintptr(fds[1]), "fuse-comm-child")
	defer parentSock.Close()
	defer childSock.Close()

	// Clear CLOEXEC on childSock passed via ExtraFiles (fd 3 in child).
	cmd := exec.Command(fmPath, "-o", "fsname=camelfs-cow,subtype=camelfs,default_permissions", mountDir)
	cmd.Env = append(os.Environ(), "_FUSE_COMMFD=3")
	cmd.ExtraFiles = []*os.File{childSock}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("%s failed: %w: %s", fmPath, err, strings.TrimSpace(string(out)))
	}

	buf := make([]byte, 32)
	oob := make([]byte, unix.CmsgSpace(4))
	_, oobn, _, _, err := unix.Recvmsg(int(parentSock.Fd()), buf, oob, 0)
	if err != nil {
		return nil, fmt.Errorf("recvmsg fuse fd: %w", err)
	}
	cmsgs, err := unix.ParseSocketControlMessage(oob[:oobn])
	if err != nil || len(cmsgs) == 0 {
		return nil, fmt.Errorf("parse fuse fd control message: %v", err)
	}
	rxFds, err := unix.ParseUnixRights(&cmsgs[0])
	if err != nil || len(rxFds) == 0 {
		return nil, fmt.Errorf("parse fuse unix rights: %v", err)
	}
	return os.NewFile(uintptr(rxFds[0]), "/dev/fuse"), nil
}

func mountDirect(mountDir string, readOnly bool) (*os.File, error) {
	// Open /dev/fuse with raw unix.Open so Go's runtime netpoller does not register
	// an unbound /dev/fuse fd in epoll before mount(2) binds the FUSE connection.
	fd, err := unix.Open("/dev/fuse", unix.O_RDWR|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("open /dev/fuse: %w", err)
	}
	opts := fmt.Sprintf("fd=%d,rootmode=040755,user_id=%d,group_id=%d,default_permissions", fd, os.Getuid(), os.Getgid())
	if os.Geteuid() == 0 {
		opts += ",allow_other"
	}
	var flags uintptr = unix.MS_NOSUID | unix.MS_NODEV
	if readOnly {
		flags |= unix.MS_RDONLY
	}
	if err := unix.Mount("camelfs-cow", mountDir, "fuse", flags, opts); err != nil {
		_ = unix.Close(fd)
		return nil, fmt.Errorf("mount fuse: %w", err)
	}
	return os.NewFile(uintptr(fd), "/dev/fuse"), nil
}

// Close unmounts the overlayfs (if active) and FUSE mountpoint and stops worker goroutines cleanly.
func (s *MountSession) Close() error {
	s.Server.stopPrefetch()
	s.Server.stopRanged()
	var firstErr error
	fuseTarget := s.MountDir
	for i := len(s.roBinds) - 1; i >= 0; i-- {
		if err := unix.Unmount(s.roBinds[i], unix.MNT_DETACH); err != nil && firstErr == nil {
			firstErr = fmt.Errorf("unmount read-only bind %s: %w", s.roBinds[i], err)
		}
	}
	if s.overlayMode {
		if err := unix.Unmount(s.MountDir, 0); err != nil {
			if err2 := unix.Unmount(s.MountDir, unix.MNT_DETACH); err2 != nil {
				firstErr = err2
			}
		}
		fuseTarget = s.lowerDir
	}
	if s.usedFuser { // only an unprivileged mount (see MountWithConfig)
		fm := "fusermount3"
		if _, err := exec.LookPath(fm); err != nil {
			fm = "fusermount"
		}
		if out, err := exec.Command(fm, "-u", fuseTarget).CombinedOutput(); err != nil {
			if out2, err2 := exec.Command(fm, "-uz", fuseTarget).CombinedOutput(); err2 != nil {
				firstErr = fmt.Errorf("unmount %s: %w (%s / %s)", fuseTarget, err2, strings.TrimSpace(string(out)), strings.TrimSpace(string(out2)))
			}
		}
	} else {
		if err := unix.Unmount(fuseTarget, 0); err != nil {
			if err2 := unix.Unmount(fuseTarget, unix.MNT_DETACH); err2 != nil && firstErr == nil {
				firstErr = err2
			}
		}
	}
	// The unmount aborts the connection, so the workers' reads return ENODEV. Close the device fd
	// only after they stop: a worker still answering a request would write to a closed fd (EBADF),
	// or, once the number is reused by the next Mount, read and answer that mount's requests.
	s.cancel()
	select {
	case err := <-s.serveDone:
		if err != nil && !errors.Is(err, context.Canceled) && firstErr == nil {
			firstErr = err
		}
	case <-time.After(2 * time.Second):
	}
	if s.fuseDev != nil {
		_ = s.fuseDev.Close()
	}
	if s.overlayMode && s.ovStateDir != "" {
		if s.ovOnTmpfs {
			_ = unix.Unmount(s.ovStateDir, unix.MNT_DETACH)
		} else {
			// A layer on disk frees its room only when removed (the overlay is unmounted, or detached, above).
			_ = os.RemoveAll(filepath.Join(s.ovStateDir, "upper"))
			_ = os.RemoveAll(filepath.Join(s.ovStateDir, "work"))
		}
	}
	return firstErr
}

// Stats returns current lazy-hydration and operation telemetry.
func (s *CowFuseServer) Stats() Stats {
	s.mu.RLock()
	inodes := len(s.nodes)
	dirty := len(s.dirtyPaths)
	deleted := len(s.deletedPaths)
	s.mu.RUnlock()
	var diskBytes int64
	if s.blobs != nil {
		diskBytes = s.blobs.diskBytes.Load()
	}
	return Stats{
		FuseRequests:       s.fuseRequests.Load(),
		MetadataCalls:      s.metadataCalls.Load(),
		ReadCalls:          s.readCalls.Load(),
		WriteCalls:         s.writeCalls.Load(),
		BlobFetches:        s.blobFetches.Load(),
		BlobBytesFetched:   s.blobBytesFetched.Load(),
		BlobCacheDiskBytes: diskBytes,
		InodeCount:         inodes,
		DirtyCount:         dirty,
		DeletedCount:       deleted,
		Prefetch:           s.prefetchStats(),
		Ranged:             s.rangedStats(),
	}
}

func (s *CowFuseServer) nodePathLocked(n *cowNode) string {
	if n == nil || n.ino == fuseRootID {
		return ""
	}
	var parts []string
	cur := n
	for cur != nil && cur.ino != fuseRootID {
		parts = append(parts, cur.name)
		cur = s.nodes[cur.parent]
	}
	for i, j := 0, len(parts)-1; i < j; i, j = i+1, j-1 {
		parts[i], parts[j] = parts[j], parts[i]
	}
	return strings.Join(parts, "/")
}

func (s *CowFuseServer) lookupPathLocked(relPath string) *cowNode {
	clean := strings.Trim(path.Clean(relPath), "/")
	if clean == "" || clean == "." {
		return s.root
	}
	cur := s.root
	for _, part := range strings.Split(clean, "/") {
		if !cur.isDir() {
			return nil
		}
		next, ok := cur.children[part]
		if !ok {
			return nil
		}
		cur = next
	}
	return cur
}

func (s *CowFuseServer) ensureDirPathLocked(relDir string) *cowNode {
	clean := strings.Trim(path.Clean(relDir), "/")
	if clean == "" || clean == "." {
		return s.root
	}
	now := time.Now()
	cur := s.root
	for _, part := range strings.Split(clean, "/") {
		if existing, ok := cur.children[part]; ok && existing.isDir() {
			cur = existing
			continue
		}
		ino := s.nextIno
		s.nextIno++
		dir := &cowNode{
			ino:       ino,
			parent:    cur.ino,
			name:      part,
			mode:      S_IFDIR | 0o755,
			nlink:     2,
			uid:       s.uid,
			gid:       s.gid,
			mtimeSec:  uint64(now.Unix()),
			mtimeNsec: uint32(now.Nanosecond()),
			children:  make(map[string]*cowNode),
		}
		cur.setChildLocked(part, dir)
		cur.nlink++
		s.nodes[ino] = dir
		cur = dir
	}
	return cur
}

func (s *CowFuseServer) touchLocked(rel string) {
	s.seqCounter++
	s.pathSeq[rel] = s.seqCounter
}

// CollectDelta is the one-shot form: collect everything and ack it in the same call.
// See CollectDeltaChunk for the two-phase protocol.
func (s *CowFuseServer) CollectDelta() (*WorkspaceDelta, error) {
	res, err := s.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		return nil, err
	}
	if err := s.AckDelta(res.DeltaID); err != nil {
		return nil, err
	}
	return res.Delta, nil
}

func readFileBounded(path string, maxBytes int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	size := info.Size()
	if maxBytes > 0 && size > maxBytes {
		return nil, safepath.ErrFileTooLarge
	}
	capHint := size + 1
	if maxBytes > 0 && capHint > maxBytes+1 {
		capHint = maxBytes + 1
	}
	if capHint < 1 {
		capHint = 1
	}
	buf := make([]byte, 0, capHint)
	for {
		if maxBytes > 0 && int64(len(buf)) > maxBytes {
			return nil, safepath.ErrFileTooLarge
		}
		if len(buf) == cap(buf) {
			buf = append(buf, 0)[:len(buf)]
		}
		readEnd := cap(buf)
		if maxBytes > 0 && int64(readEnd) > maxBytes+1 {
			readEnd = int(maxBytes + 1)
		}
		n, err := f.Read(buf[len(buf):readEnd])
		buf = buf[:len(buf)+n]
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return nil, err
		}
	}
	if maxBytes > 0 && int64(len(buf)) > maxBytes {
		return nil, safepath.ErrFileTooLarge
	}
	return buf, nil
}

// CollectDeltaChunk returns one bounded, path-ordered chunk of the puts and deletes since the
// committed baseline WITHOUT advancing it or clearing the dirty sets. Dirty marks that resolve
// to nothing to commit (path gone, a directory, or content equal to the baseline) are dropped
// here, since no data depends on them.
func (s *CowFuseServer) CollectDeltaChunk(opts CollectOptions) (*CollectResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	type candidate struct {
		path string
		del  bool
	}
	cands := make([]candidate, 0, len(s.deletedPaths)+len(s.dirtyPaths))
	for dp := range s.deletedPaths {
		cands = append(cands, candidate{path: dp, del: true})
	}
	for p := range s.dirtyPaths {
		cands = append(cands, candidate{path: p})
	}
	sort.Slice(cands, func(i, j int) bool {
		if cands[i].path != cands[j].path {
			return cands[i].path < cands[j].path
		}
		return cands[i].del && !cands[j].del
	})

	res := &CollectResult{Delta: &WorkspaceDelta{}, DeltaID: newDeltaID()}
	pend := &pendingDelta{id: res.DeltaID}
	budget := chunkBudget{opts: opts}
	delSet := make(map[string]struct{})

	for _, c := range cands {
		p := c.path
		clean := strings.Trim(path.Clean(p), "/")
		if clean == "" || clean == "." {
			continue
		}
		if budget.skip(p) {
			continue
		}
		if budget.full() {
			res.HasMore = true
			break
		}

		if c.del {
			if _, wasKnown := s.knownPaths[p]; !wasKnown {
				delete(s.deletedPaths, p)
				continue
			}
			if _, dup := delSet[clean]; dup {
				continue
			}
			delSet[clean] = struct{}{}
			res.Delta.Deletes = append(res.Delta.Deletes, clean)
			pend.updates = append(pend.updates, baselineUpdate{path: p, del: true, seq: s.pathSeq[p]})
			budget.addDelete(clean)
			res.NextAfterPath = p
			continue
		}

		n := s.lookupPathLocked(p)
		if n == nil || n.isDir() {
			delete(s.dirtyPaths, p)
			continue
		}
		if n.isSymlink() {
			sig := commitSig{mode: S_IFLNK | 0o777, linkTarget: n.linkTarget, isSymlink: true}
			prev, existed := s.knownPaths[p]
			if existed && prev == sig && !n.dirty {
				delete(s.dirtyPaths, p)
				continue
			}
			res.Delta.Puts = append(res.Delta.Puts, DeltaPut{
				Path:       p,
				Mode:       S_IFLNK | 0o777,
				LinkTarget: n.linkTarget,
			})
			pend.updates = append(pend.updates, baselineUpdate{path: p, sig: sig, seq: s.pathSeq[p]})
			budget.addSymlink(p, n.linkTarget)
			res.NextAfterPath = p
			continue
		}
		var data []byte
		var err error
		if budget.blobsOverflow(int64(n.size)) {
			res.HasMore = true // a large file goes in a chunk of its own (chunkBudget.blobsOverflow)
			break
		}
		if n.upperPath != "" {
			data, err = readFileBounded(n.upperPath, MaxDeltaFileBytes)
			if err != nil {
				if errors.Is(err, os.ErrNotExist) {
					continue
				}
				if errors.Is(err, safepath.ErrFileTooLarge) {
					var size int64
					if info, serr := os.Stat(n.upperPath); serr == nil {
						size = info.Size()
					}
					res.Delta.Skipped = append(res.Delta.Skipped, SkippedFile{Path: p, Size: size})
					res.NextAfterPath = p
					continue
				}
				return nil, fmt.Errorf("read dirty upper file %s: %w", p, err)
			}
		}
		sig := commitSig{hash: sha256.Sum256(data), mode: n.mode}
		prev, existed := s.knownPaths[p]
		if existed && prev == sig && !n.dirty {
			delete(s.dirtyPaths, p)
			continue
		}
		res.Delta.Puts = append(res.Delta.Puts, DeltaPut{
			Path: p,
			Mode: n.mode,
			Data: data,
		})
		pend.updates = append(pend.updates, baselineUpdate{path: p, sig: sig, seq: s.pathSeq[p]})
		budget.addFile(p, int64(len(data)))
		res.NextAfterPath = p
	}
	if res.Delta.Deletes == nil {
		res.Delta.Deletes = []string{}
	}
	s.pending.add(pend)
	return res, nil
}

// AckDelta advances the committed baseline for the paths reported under deltaID and clears
// their dirty marks. A path mutated since that collect keeps its mark and the newer baseline.
func (s *CowFuseServer) AckDelta(deltaID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	pend, ok := s.pending.take(deltaID)
	if !ok {
		return ErrDeltaUnknown
	}
	for _, u := range pend.updates {
		if s.pathSeq[u.path] != u.seq {
			continue
		}
		if u.del {
			delete(s.knownPaths, u.path)
			delete(s.deletedPaths, u.path)
			continue
		}
		s.knownPaths[u.path] = u.sig
		delete(s.dirtyPaths, u.path)
		if n := s.lookupPathLocked(u.path); n != nil && !n.isDir() {
			n.dirty = false
		}
	}
	return nil
}

// StaleDeltaPaths: see MountSession.StaleDeltaPaths.
func (s *CowFuseServer) StaleDeltaPaths(ids []string) (stale []string, unknown []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pending.stale(ids, func(p string) uint64 { return s.pathSeq[p] })
}

// PendingDeltas reports how many collected chunks await an ack.
func (s *CowFuseServer) PendingDeltas() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pending.len()
}

// ApplyOps applies Worker API writes/deletes/moves directly into the live mounted FUSE workspace
// and updates the committed baseline so CollectDelta does not double-commit them.
func (s *CowFuseServer) ApplyOps(ops []LiveOp) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()

	for _, op := range ops {
		switch op.Kind {
		case "put":
			clean := strings.Trim(path.Clean(op.Path), "/")
			if clean == "" || clean == "." {
				continue
			}
			dirPart := path.Dir(clean)
			base := path.Base(clean)
			parent := s.root
			if dirPart != "." && dirPart != "" {
				parent = s.ensureDirPathLocked(dirPart)
			}
			mode := op.Mode
			if mode == 0 {
				mode = 0o644
			}
			if mode&S_IFMT == 0 {
				mode |= S_IFREG
			}
			n, exists := parent.children[base]
			if !exists || n.isDir() {
				ino := s.nextIno
				s.nextIno++
				n = &cowNode{
					ino:    ino,
					parent: parent.ino,
					name:   base,
					nlink:  1,
					uid:    s.uid,
					gid:    s.gid,
				}
				parent.setChildLocked(base, n)
				s.nodes[ino] = n
			}
			up := filepath.Join(s.upperDir, fmt.Sprintf("%d.blob", n.ino))
			if err := os.WriteFile(up, op.Data, 0o644); err != nil {
				return err
			}
			n.upperPath = up
			n.blobHash = ""
			n.mode = mode
			n.size = uint64(len(op.Data))
			n.mtimeSec = uint64(now.Unix())
			n.mtimeNsec = uint32(now.Nanosecond())
			n.dirty = false
			delete(s.dirtyPaths, clean)
			delete(s.deletedPaths, clean)
			s.knownPaths[clean] = commitSig{hash: sha256.Sum256(op.Data), mode: mode}
			s.touchLocked(clean)

		case "delete":
			clean := strings.Trim(path.Clean(op.Path), "/")
			if clean == "" || clean == "." {
				continue
			}
			dirPart := path.Dir(clean)
			base := path.Base(clean)
			parent := s.root
			if dirPart != "." && dirPart != "" {
				parent = s.lookupPathLocked(dirPart)
			}
			if parent != nil && parent.isDir() {
				if target, ok := parent.children[base]; ok {
					parent.deleteChildLocked(base)
					if target.isDir() && parent.nlink > 2 {
						parent.nlink--
					}
					if target.upperPath != "" {
						_ = os.Remove(target.upperPath)
					}
				}
			}
			delete(s.dirtyPaths, clean)
			delete(s.deletedPaths, clean)
			delete(s.knownPaths, clean)
			s.touchLocked(clean)

		case "move":
			fromClean := strings.Trim(path.Clean(op.From), "/")
			toClean := strings.Trim(path.Clean(op.Path), "/")
			if fromClean == "" || toClean == "" || fromClean == toClean {
				continue
			}
			oldParent := s.root
			if d := path.Dir(fromClean); d != "." && d != "" {
				oldParent = s.lookupPathLocked(d)
			}
			if oldParent == nil || !oldParent.isDir() {
				continue
			}
			node, ok := oldParent.children[path.Base(fromClean)]
			if !ok {
				continue
			}
			oldParent.deleteChildLocked(path.Base(fromClean))
			newParent := s.root
			if d := path.Dir(toClean); d != "." && d != "" {
				newParent = s.ensureDirPathLocked(d)
			}
			node.parent = newParent.ino
			node.name = path.Base(toClean)
			newParent.setChildLocked(node.name, node)
			if sig, ok := s.knownPaths[fromClean]; ok {
				delete(s.knownPaths, fromClean)
				s.knownPaths[toClean] = sig
			}
			delete(s.dirtyPaths, fromClean)
			delete(s.dirtyPaths, toClean)
			delete(s.deletedPaths, fromClean)
			delete(s.deletedPaths, toClean)
			s.touchLocked(fromClean)
			s.touchLocked(toClean)
		}
	}
	return nil
}

type rawFuseFD struct {
	fd int
}

func (r rawFuseFD) Read(p []byte) (int, error) {
	return unix.Read(r.fd, p)
}

func (r rawFuseFD) Write(p []byte) (int, error) {
	return unix.Write(r.fd, p)
}

// ServeConcurrent spawns worker goroutines reading /dev/fuse concurrently via raw blocking syscalls.
func (s *CowFuseServer) ServeConcurrent(ctx context.Context, dev *os.File) error {
	raw := rawFuseFD{fd: int(dev.Fd())}
	var wg sync.WaitGroup
	errCh := make(chan error, s.workers)
	for i := 0; i < s.workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := s.Serve(ctx, raw); err != nil {
				select {
				case errCh <- err:
				default:
				}
			}
		}()
	}
	wg.Wait()
	select {
	case err := <-errCh:
		return err
	default:
		return nil
	}
}

func (s *CowFuseServer) Serve(ctx context.Context, dev io.ReadWriter) error {
	// Linux 6.18+ can use larger FUSE request buffers; allocate 1 MiB + 8 KiB.
	buf := make([]byte, 1024*1024+8192)
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		n, err := dev.Read(buf)
		if err != nil {
			if errors.Is(err, syscall.EINTR) {
				continue
			}
			if errors.Is(err, io.EOF) || errors.Is(err, syscall.ENODEV) || errors.Is(err, syscall.EBADF) || errors.Is(err, os.ErrClosed) {
				return nil
			}
			log.Printf("cowfuse: dev.Read error: %v", err)
			return err
		}
		if n < fuseInHeaderSize {
			continue
		}
		reply := s.HandlePacket(ctx, buf[:n])
		if len(reply) == 0 {
			continue
		}
		if _, err := dev.Write(reply); err != nil {
			if errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.EINTR) {
				continue
			}
			if errors.Is(err, syscall.ENODEV) || errors.Is(err, os.ErrClosed) {
				return nil
			}
			log.Printf("cowfuse: dev.Write error (len=%d): %v", len(reply), err)
			return err
		}
	}
}

func (s *CowFuseServer) HandlePacket(ctx context.Context, req []byte) []byte {
	if len(req) < fuseInHeaderSize {
		return nil
	}
	le := binary.LittleEndian
	opcode := le.Uint32(req[4:8])
	unique := le.Uint64(req[8:16])
	nodeid := le.Uint64(req[16:24])
	body := req[fuseInHeaderSize:]

	s.fuseRequests.Add(1)

	if nodeid == pollHackIno {
		return s.handlePollHackNode(opcode, unique, body)
	}
	if reply := s.denyMutation(opcode, unique, nodeid, body); reply != nil {
		return reply
	}

	switch opcode {
	case opForget, opBatchForget:
		return nil
	case opDestroy:
		return makeErrorReply(unique, 0)
	case opInit:
		return s.handleInit(unique, body)
	case opLookup:
		s.metadataCalls.Add(1)
		return s.handleLookup(unique, nodeid, body)
	case opGetattr:
		s.metadataCalls.Add(1)
		return s.handleGetattr(unique, nodeid)
	case opSetattr:
		s.writeCalls.Add(1)
		return s.handleSetattr(ctx, unique, nodeid, body)
	case opReadlink:
		s.metadataCalls.Add(1)
		return s.handleReadlink(unique, nodeid)
	case opSymlink:
		s.writeCalls.Add(1)
		return s.handleSymlink(unique, nodeid, body)
	case opMknod:
		s.writeCalls.Add(1)
		return s.handleMknod(unique, nodeid, body)
	case opMkdir:
		s.writeCalls.Add(1)
		return s.handleMkdir(unique, nodeid, body)
	case opUnlink:
		s.writeCalls.Add(1)
		return s.handleUnlink(unique, nodeid, body, false)
	case opRmdir:
		s.writeCalls.Add(1)
		return s.handleUnlink(unique, nodeid, body, true)
	case opRename:
		s.writeCalls.Add(1)
		return s.handleRename(unique, nodeid, body, false)
	case opRename2:
		s.writeCalls.Add(1)
		return s.handleRename(unique, nodeid, body, true)
	case opOpen:
		return s.handleOpen(ctx, unique, nodeid, body, false)
	case opOpendir:
		return s.handleOpen(ctx, unique, nodeid, body, true)
	case opCreate:
		s.writeCalls.Add(1)
		return s.handleCreate(unique, nodeid, body)
	case opRead:
		s.readCalls.Add(1)
		return s.handleRead(ctx, unique, nodeid, body)
	case opWrite:
		s.writeCalls.Add(1)
		return s.handleWrite(ctx, unique, nodeid, body)
	case opReaddir:
		s.metadataCalls.Add(1)
		return s.handleReaddir(unique, nodeid, body, false)
	case opReaddirplus:
		s.metadataCalls.Add(1)
		return s.handleReaddir(unique, nodeid, body, true)
	case opStatfs:
		s.metadataCalls.Add(1)
		return s.handleStatfs(unique)
	case opRelease, opReleasedir, opFlush, opFsync, opFsyncdir:
		return makeErrorReply(unique, 0)
	case opAccess:
		s.metadataCalls.Add(1)
		s.mu.RLock()
		_, ok := s.nodes[nodeid]
		s.mu.RUnlock()
		if !ok {
			return makeErrorReply(unique, -int32(syscall.ENOENT))
		}
		return makeErrorReply(unique, 0)
	case opPoll:
		// ENOSYS makes the kernel stop sending FUSE_POLL on this connection (fc->no_poll).
		s.pollRequests.Add(1)
		return makeErrorReply(unique, -int32(syscall.ENOSYS))
	case opGetxattr:
		return makeErrorReply(unique, -int32(syscall.ENODATA))
	case opListxattr:
		if len(body) >= 4 && le.Uint32(body[0:4]) == 0 {
			out := make([]byte, fuseOutHeaderSize+8)
			return finishReply(out, unique, 0)
		}
		return makeErrorReply(unique, 0)
	default:
		return makeErrorReply(unique, -int32(syscall.ENOSYS))
	}
}

func (s *CowFuseServer) handleInit(unique uint64, body []byte) []byte {
	if len(body) < 16 {
		return makeErrorReply(unique, -int32(syscall.EIO))
	}
	le := binary.LittleEndian
	inMajor := le.Uint32(body[0:4])
	inMinor := le.Uint32(body[4:8])
	inReadahead := le.Uint32(body[8:12])
	inFlags := le.Uint32(body[12:16])
	var inFlags2 uint32
	if len(body) >= 20 && inFlags&capInitExt != 0 {
		inFlags2 = le.Uint32(body[16:20])
	}
	log.Printf("cowfuse: FUSE_INIT in=%d.%d flags=0x%08x flags2=0x%08x bodyLen=%d", inMajor, inMinor, inFlags, inFlags2, len(body))

	wantFlags := capAsyncRead | capAtomicOTrunc | capBigWrites | capDoReaddirplus | capReaddirplusAut | capParallelDirops | capMaxPages
	if s.cfg.WritebackCache {
		wantFlags |= capWritebackCache
	}
	outFlags := inFlags & wantFlags
	minor := fuseKernelMinorVersion
	if inMinor < uint32(minor) {
		minor = int(inMinor)
	}
	readahead := inReadahead
	if readahead == 0 || readahead > 128*1024 {
		readahead = 128 * 1024
	}

	out := make([]byte, fuseOutHeaderSize+fuseInitOutSize)
	b := out[fuseOutHeaderSize:]
	le.PutUint32(b[0:4], min(inMajor, fuseKernelVersion))
	le.PutUint32(b[4:8], uint32(minor))
	le.PutUint32(b[8:12], readahead)
	le.PutUint32(b[12:16], outFlags)
	le.PutUint16(b[16:18], 64)
	le.PutUint16(b[18:20], 48)
	le.PutUint32(b[20:24], 128*1024)
	le.PutUint32(b[24:28], 1)
	le.PutUint16(b[28:30], 32)
	return finishReply(out, unique, 0)
}

// pollHackNode is the read-only empty file disableKernelPoll opens. It is never in s.nodes, so
// readdir does not list it and nothing else can reach it.
func (s *CowFuseServer) pollHackNode() *cowNode {
	return &cowNode{ino: pollHackIno, parent: fuseRootID, name: pollHackName, mode: S_IFREG | 0o444, nlink: 1, uid: s.uid, gid: s.gid}
}

func (s *CowFuseServer) handlePollHackNode(opcode uint32, unique uint64, body []byte) []byte {
	switch opcode {
	case opForget, opBatchForget:
		return nil
	case opGetattr:
		out := make([]byte, fuseOutHeaderSize+fuseAttrOutSize)
		encodeAttr(out[fuseOutHeaderSize+16:], s.pollHackNode())
		return finishReply(out, unique, 0)
	case opOpen:
		if len(body) >= 4 && binary.LittleEndian.Uint32(body[0:4])&uint32(syscall.O_ACCMODE) != uint32(syscall.O_RDONLY) {
			return makeErrorReply(unique, -int32(syscall.EACCES))
		}
		out := make([]byte, fuseOutHeaderSize+fuseOpenOutSize)
		binary.LittleEndian.PutUint64(out[fuseOutHeaderSize:], pollHackIno)
		binary.LittleEndian.PutUint32(out[fuseOutHeaderSize+8:], fopenDirectIO)
		return finishReply(out, unique, 0)
	case opPoll:
		s.pollRequests.Add(1)
		return makeErrorReply(unique, -int32(syscall.ENOSYS))
	case opRead, opFlush, opRelease, opFsync:
		return makeErrorReply(unique, 0)
	case opGetxattr:
		return makeErrorReply(unique, -int32(syscall.ENODATA))
	default:
		return makeErrorReply(unique, -int32(syscall.EACCES))
	}
}

func (s *CowFuseServer) handleLookup(unique, parentIno uint64, body []byte) []byte {
	name := cString(body)
	if parentIno == fuseRootID && name == pollHackName && s.pollHackLookup.Load() {
		// Zero entry and attr timeouts: the kernel asks again, and gets ENOENT once the hack is done.
		out := make([]byte, fuseOutHeaderSize+fuseEntryOutSize)
		s.encodeEntryOut(out[fuseOutHeaderSize:], s.pollHackNode())
		binary.LittleEndian.PutUint64(out[fuseOutHeaderSize+16:], 0)
		binary.LittleEndian.PutUint64(out[fuseOutHeaderSize+24:], 0)
		return finishReply(out, unique, 0)
	}
	s.mu.RLock()
	parent := s.nodes[parentIno]
	if parent == nil || !parent.isDir() {
		s.mu.RUnlock()
		return makeErrorReply(unique, -int32(syscall.ENOENT))
	}
	child, ok := parent.children[name]
	if !ok {
		s.mu.RUnlock()
		return makeErrorReply(unique, -int32(syscall.ENOENT))
	}
	out := make([]byte, fuseOutHeaderSize+fuseEntryOutSize)
	s.encodeEntryOut(out[fuseOutHeaderSize:], child)
	s.mu.RUnlock()
	return finishReply(out, unique, 0)
}

func (s *CowFuseServer) handleGetattr(unique, nodeid uint64) []byte {
	s.mu.RLock()
	n := s.nodes[nodeid]
	if n == nil {
		s.mu.RUnlock()
		return makeErrorReply(unique, -int32(syscall.ENOENT))
	}
	out := make([]byte, fuseOutHeaderSize+fuseAttrOutSize)
	binary.LittleEndian.PutUint64(out[fuseOutHeaderSize:fuseOutHeaderSize+8], s.cfg.CacheTTLSec)
	encodeAttr(out[fuseOutHeaderSize+16:], n)
	s.mu.RUnlock()
	return finishReply(out, unique, 0)
}

func (s *CowFuseServer) handleReadlink(unique, nodeid uint64) []byte {
	s.mu.RLock()
	n := s.nodes[nodeid]
	if n == nil {
		s.mu.RUnlock()
		return makeErrorReply(unique, -int32(syscall.ENOENT))
	}
	if !n.isSymlink() {
		s.mu.RUnlock()
		return makeErrorReply(unique, -int32(syscall.EINVAL))
	}
	target := n.linkTarget
	s.mu.RUnlock()
	out := make([]byte, fuseOutHeaderSize+len(target))
	copy(out[fuseOutHeaderSize:], target)
	return finishReply(out, unique, 0)
}

func (s *CowFuseServer) handleSymlink(unique, parentIno uint64, body []byte) []byte {
	idx := 0
	for idx < len(body) && body[idx] != 0 {
		idx++
	}
	if idx >= len(body) {
		return makeErrorReply(unique, -int32(syscall.EINVAL))
	}
	name := string(body[:idx])
	linkTarget := cString(body[idx+1:])
	now := time.Now()

	s.mu.Lock()
	parent := s.nodes[parentIno]
	if parent == nil || !parent.isDir() {
		s.mu.Unlock()
		return makeErrorReply(unique, -int32(syscall.ENOTDIR))
	}
	if _, exists := parent.children[name]; exists {
		s.mu.Unlock()
		return makeErrorReply(unique, -int32(syscall.EEXIST))
	}
	ino := s.nextIno
	s.nextIno++
	n := &cowNode{
		ino:        ino,
		parent:     parent.ino,
		name:       name,
		mode:       S_IFLNK | 0o777,
		size:       uint64(len(linkTarget)),
		nlink:      1,
		uid:        s.uid,
		gid:        s.gid,
		mtimeSec:   uint64(now.Unix()),
		mtimeNsec:  uint32(now.Nanosecond()),
		linkTarget: linkTarget,
		dirty:      true,
	}
	parent.setChildLocked(name, n)
	s.nodes[ino] = n
	rel := s.nodePathLocked(n)
	s.dirtyPaths[rel] = struct{}{}
	s.touchLocked(rel)
	delete(s.deletedPaths, rel)

	out := make([]byte, fuseOutHeaderSize+fuseEntryOutSize)
	s.encodeEntryOut(out[fuseOutHeaderSize:], n)
	s.mu.Unlock()
	return finishReply(out, unique, 0)
}

func (s *CowFuseServer) handleMkdir(unique, parentIno uint64, body []byte) []byte {
	if len(body) < 9 {
		return makeErrorReply(unique, -int32(syscall.EINVAL))
	}
	mode := binary.LittleEndian.Uint32(body[0:4])
	name := cString(body[8:])
	now := time.Now()

	s.mu.Lock()
	parent := s.nodes[parentIno]
	if parent == nil || !parent.isDir() {
		s.mu.Unlock()
		return makeErrorReply(unique, -int32(syscall.ENOTDIR))
	}
	if _, exists := parent.children[name]; exists {
		s.mu.Unlock()
		return makeErrorReply(unique, -int32(syscall.EEXIST))
	}
	ino := s.nextIno
	s.nextIno++
	n := &cowNode{
		ino:       ino,
		parent:    parent.ino,
		name:      name,
		mode:      S_IFDIR | (mode & 0o777),
		nlink:     2,
		uid:       s.uid,
		gid:       s.gid,
		mtimeSec:  uint64(now.Unix()),
		mtimeNsec: uint32(now.Nanosecond()),
		children:  make(map[string]*cowNode),
	}
	parent.setChildLocked(name, n)
	parent.nlink++
	s.nodes[ino] = n

	out := make([]byte, fuseOutHeaderSize+fuseEntryOutSize)
	s.encodeEntryOut(out[fuseOutHeaderSize:], n)
	s.mu.Unlock()
	return finishReply(out, unique, 0)
}

func (s *CowFuseServer) createFileLocked(parent *cowNode, name string, mode uint32) (*cowNode, error) {
	now := time.Now()
	ino := s.nextIno
	s.nextIno++
	up := filepath.Join(s.upperDir, fmt.Sprintf("%d.blob", ino))
	f, err := os.OpenFile(up, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o644)
	if err != nil {
		return nil, err
	}
	_ = f.Close()
	perm := mode & 0o777
	if perm == 0 {
		perm = 0o644
	}
	n := &cowNode{
		ino:       ino,
		parent:    parent.ino,
		name:      name,
		mode:      S_IFREG | perm,
		size:      0,
		nlink:     1,
		uid:       s.uid,
		gid:       s.gid,
		mtimeSec:  uint64(now.Unix()),
		mtimeNsec: uint32(now.Nanosecond()),
		upperPath: up,
		dirty:     true,
	}
	parent.setChildLocked(name, n)
	s.nodes[ino] = n
	rel := s.nodePathLocked(n)
	s.dirtyPaths[rel] = struct{}{}
	s.touchLocked(rel)
	delete(s.deletedPaths, rel)
	return n, nil
}

func (s *CowFuseServer) handleMknod(unique, parentIno uint64, body []byte) []byte {
	if len(body) < 17 {
		return makeErrorReply(unique, -int32(syscall.EINVAL))
	}
	mode := binary.LittleEndian.Uint32(body[0:4])
	name := cString(body[16:])
	s.mu.Lock()
	parent := s.nodes[parentIno]
	if parent == nil || !parent.isDir() {
		s.mu.Unlock()
		return makeErrorReply(unique, -int32(syscall.ENOTDIR))
	}
	if _, exists := parent.children[name]; exists {
		s.mu.Unlock()
		return makeErrorReply(unique, -int32(syscall.EEXIST))
	}
	n, err := s.createFileLocked(parent, name, mode)
	if err != nil {
		s.mu.Unlock()
		return makeErrorReply(unique, -int32(syscall.EIO))
	}
	out := make([]byte, fuseOutHeaderSize+fuseEntryOutSize)
	s.encodeEntryOut(out[fuseOutHeaderSize:], n)
	s.mu.Unlock()
	return finishReply(out, unique, 0)
}

func (s *CowFuseServer) handleCreate(unique, parentIno uint64, body []byte) []byte {
	if len(body) < 17 {
		return makeErrorReply(unique, -int32(syscall.EINVAL))
	}
	mode := binary.LittleEndian.Uint32(body[4:8])
	name := cString(body[16:])
	s.mu.Lock()
	parent := s.nodes[parentIno]
	if parent == nil || !parent.isDir() {
		s.mu.Unlock()
		return makeErrorReply(unique, -int32(syscall.ENOTDIR))
	}
	n, exists := parent.children[name]
	if !exists {
		var err error
		n, err = s.createFileLocked(parent, name, mode)
		if err != nil {
			s.mu.Unlock()
			return makeErrorReply(unique, -int32(syscall.EIO))
		}
	}
	out := make([]byte, fuseOutHeaderSize+fuseEntryOutSize+fuseOpenOutSize)
	s.encodeEntryOut(out[fuseOutHeaderSize:fuseOutHeaderSize+fuseEntryOutSize], n)
	le := binary.LittleEndian
	openOff := fuseOutHeaderSize + fuseEntryOutSize
	le.PutUint64(out[openOff:openOff+8], n.ino)
	openFlags := fopenDirectIO
	if s.cfg.WritebackCache {
		openFlags = fopenKeepCache
	}
	le.PutUint32(out[openOff+8:openOff+12], openFlags)
	s.mu.Unlock()
	return finishReply(out, unique, 0)
}

func (s *CowFuseServer) handleUnlink(unique, parentIno uint64, body []byte, isDir bool) []byte {
	name := cString(body)
	s.mu.Lock()
	parent := s.nodes[parentIno]
	if parent == nil || !parent.isDir() {
		s.mu.Unlock()
		return makeErrorReply(unique, -int32(syscall.ENOTDIR))
	}
	child, ok := parent.children[name]
	if !ok {
		s.mu.Unlock()
		return makeErrorReply(unique, -int32(syscall.ENOENT))
	}
	if isDir {
		if !child.isDir() {
			s.mu.Unlock()
			return makeErrorReply(unique, -int32(syscall.ENOTDIR))
		}
		if len(child.children) > 0 {
			s.mu.Unlock()
			return makeErrorReply(unique, -int32(syscall.ENOTEMPTY))
		}
		parent.deleteChildLocked(name)
		if parent.nlink > 2 {
			parent.nlink--
		}
		s.mu.Unlock()
		return makeErrorReply(unique, 0)
	}
	if child.isDir() {
		s.mu.Unlock()
		return makeErrorReply(unique, -int32(syscall.EISDIR))
	}
	rel := s.nodePathLocked(child)
	parent.deleteChildLocked(name)
	delete(s.dirtyPaths, rel)
	s.deletedPaths[rel] = struct{}{}
	s.touchLocked(rel)
	if child.upperPath != "" {
		_ = os.Remove(child.upperPath)
		child.upperPath = ""
	}
	s.mu.Unlock()
	return makeErrorReply(unique, 0)
}

func (s *CowFuseServer) collectLeafPathsLocked(n *cowNode, prefix string, out *[]string) {
	if !n.isDir() {
		*out = append(*out, prefix)
		return
	}
	for name, ch := range n.children {
		sub := name
		if prefix != "" {
			sub = prefix + "/" + name
		}
		s.collectLeafPathsLocked(ch, sub, out)
	}
}

func (s *CowFuseServer) handleRename(unique, oldParentIno uint64, body []byte, v2 bool) []byte {
	hdrLen := 8
	if v2 {
		hdrLen = 16
	}
	if len(body) <= hdrLen {
		return makeErrorReply(unique, -int32(syscall.EINVAL))
	}
	newParentIno := binary.LittleEndian.Uint64(body[0:8])
	rest := body[hdrLen:]
	idx := 0
	for idx < len(rest) && rest[idx] != 0 {
		idx++
	}
	if idx >= len(rest) {
		return makeErrorReply(unique, -int32(syscall.EINVAL))
	}
	oldName := string(rest[:idx])
	newName := cString(rest[idx+1:])

	s.mu.Lock()
	oldParent := s.nodes[oldParentIno]
	newParent := s.nodes[newParentIno]
	if oldParent == nil || newParent == nil || !oldParent.isDir() || !newParent.isDir() {
		s.mu.Unlock()
		return makeErrorReply(unique, -int32(syscall.ENOENT))
	}
	node, ok := oldParent.children[oldName]
	if !ok {
		s.mu.Unlock()
		return makeErrorReply(unique, -int32(syscall.ENOENT))
	}

	oldRel := s.nodePathLocked(node)
	var oldLeaves []string
	s.collectLeafPathsLocked(node, oldRel, &oldLeaves)

	if replaced, exists := newParent.children[newName]; exists {
		if replaced.isDir() && len(replaced.children) > 0 {
			s.mu.Unlock()
			return makeErrorReply(unique, -int32(syscall.ENOTEMPTY))
		}
		repRel := s.nodePathLocked(replaced)
		delete(s.dirtyPaths, repRel)
		s.deletedPaths[repRel] = struct{}{}
		s.touchLocked(repRel)
	}

	oldParent.deleteChildLocked(oldName)
	if node.isDir() && oldParent != newParent {
		if oldParent.nlink > 2 {
			oldParent.nlink--
		}
		newParent.nlink++
	}
	node.parent = newParent.ino
	node.name = newName
	newParent.setChildLocked(newName, node)

	for _, ol := range oldLeaves {
		delete(s.dirtyPaths, ol)
		s.deletedPaths[ol] = struct{}{}
		s.touchLocked(ol)
	}

	newRel := s.nodePathLocked(node)
	var newLeaves []string
	s.collectLeafPathsLocked(node, newRel, &newLeaves)
	for _, nl := range newLeaves {
		leaf := s.lookupPathLocked(nl)
		if leaf != nil && !leaf.isDir() {
			// Ensure untouched lower blobs moved to a new path get copied up before CollectDelta.
			if leaf.upperPath == "" && !leaf.isSymlink() && leaf.blobHash != "" {
				hash := leaf.blobHash
				s.mu.Unlock()
				data, err := s.fetchBlobSingleFlight(context.Background(), hash)
				s.mu.Lock()
				if err == nil && leaf.upperPath == "" {
					up := filepath.Join(s.upperDir, fmt.Sprintf("%d.blob", leaf.ino))
					if wErr := os.WriteFile(up, data, 0o644); wErr == nil {
						leaf.upperPath = up
					}
				}
			}
			leaf.dirty = true
			s.dirtyPaths[nl] = struct{}{}
			s.touchLocked(nl)
			delete(s.deletedPaths, nl)
		}
	}

	s.mu.Unlock()
	return makeErrorReply(unique, 0)
}

func (s *CowFuseServer) ensureUpperFile(ctx context.Context, nodeid uint64, truncateToZero bool) (string, error) {
	s.mu.RLock()
	n := s.nodes[nodeid]
	if n == nil {
		s.mu.RUnlock()
		return "", syscall.ENOENT
	}
	if n.upperPath != "" {
		up := n.upperPath
		s.mu.RUnlock()
		return up, nil
	}
	hash := n.blobHash
	size := n.size
	s.mu.RUnlock()

	var initial []byte
	if !truncateToZero && size > 0 && hash != "" {
		var err error
		initial, err = s.fetchBlobSingleFlight(ctx, hash)
		if err != nil {
			return "", err
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	n = s.nodes[nodeid]
	if n == nil {
		return "", syscall.ENOENT
	}
	if n.upperPath == "" {
		up := filepath.Join(s.upperDir, fmt.Sprintf("%d.blob", n.ino))
		if err := os.WriteFile(up, initial, 0o644); err != nil {
			return "", err
		}
		n.upperPath = up
	}
	return n.upperPath, nil
}

func (s *CowFuseServer) handleSetattr(ctx context.Context, unique, nodeid uint64, body []byte) []byte {
	if len(body) < 88 {
		return makeErrorReply(unique, -int32(syscall.EINVAL))
	}
	le := binary.LittleEndian
	valid := le.Uint32(body[0:4])
	newSize := le.Uint64(body[16:24])
	newMtime := le.Uint64(body[40:48])
	newMtimeNsec := le.Uint32(body[60:64])
	newMode := le.Uint32(body[68:72])

	if valid&fattrSize != 0 && newSize > MaxCowFuseFileSize {
		return makeErrorReply(unique, -int32(syscall.EFBIG))
	}

	if valid&(fattrSize|fattrMode) != 0 {
		s.mu.RLock()
		n := s.nodes[nodeid]
		isReg := n != nil && !n.isDir() && !n.isSymlink()
		s.mu.RUnlock()
		if isReg {
			up, err := s.ensureUpperFile(ctx, nodeid, valid&fattrSize != 0 && newSize == 0)
			if err != nil {
				return makeErrorReply(unique, -int32(syscall.EIO))
			}
			if valid&fattrSize != 0 {
				if err := os.Truncate(up, int64(newSize)); err != nil {
					return makeErrorReply(unique, -int32(syscall.EIO))
				}
			}
		}
	}

	now := time.Now()
	s.mu.Lock()
	n := s.nodes[nodeid]
	if n == nil {
		s.mu.Unlock()
		return makeErrorReply(unique, -int32(syscall.ENOENT))
	}
	mutated := false
	if valid&fattrSize != 0 && !n.isDir() {
		n.size = newSize
		mutated = true
	}
	if valid&fattrMode != 0 {
		n.mode = (n.mode & S_IFMT) | (newMode & 0o7777)
		mutated = true
	}
	if valid&fattrMtimeNow != 0 {
		n.mtimeSec = uint64(now.Unix())
		n.mtimeNsec = uint32(now.Nanosecond())
	} else if valid&fattrMtime != 0 {
		n.mtimeSec = newMtime
		n.mtimeNsec = newMtimeNsec
	}
	if mutated && !n.isDir() {
		n.dirty = true
		rel := s.nodePathLocked(n)
		s.dirtyPaths[rel] = struct{}{}
		s.touchLocked(rel)
		delete(s.deletedPaths, rel)
	}
	out := make([]byte, fuseOutHeaderSize+fuseAttrOutSize)
	binary.LittleEndian.PutUint64(out[fuseOutHeaderSize:fuseOutHeaderSize+8], s.cfg.CacheTTLSec)
	encodeAttr(out[fuseOutHeaderSize+16:], n)
	s.mu.Unlock()
	return finishReply(out, unique, 0)
}

func (s *CowFuseServer) handleOpen(ctx context.Context, unique, nodeid uint64, body []byte, dir bool) []byte {
	flags := uint32(0)
	if len(body) >= 4 {
		flags = binary.LittleEndian.Uint32(body[0:4])
	}
	s.mu.RLock()
	n := s.nodes[nodeid]
	if n == nil {
		s.mu.RUnlock()
		return makeErrorReply(unique, -int32(syscall.ENOENT))
	}
	if dir && !n.isDir() {
		s.mu.RUnlock()
		return makeErrorReply(unique, -int32(syscall.ENOTDIR))
	}
	if !dir && n.isDir() {
		s.mu.RUnlock()
		return makeErrorReply(unique, -int32(syscall.EISDIR))
	}
	s.mu.RUnlock()

	if !dir && flags&uint32(syscall.O_TRUNC) != 0 {
		up, err := s.ensureUpperFile(ctx, nodeid, true)
		if err != nil {
			return makeErrorReply(unique, -int32(syscall.EIO))
		}
		if err := os.Truncate(up, 0); err != nil {
			return makeErrorReply(unique, -int32(syscall.EIO))
		}
		s.mu.Lock()
		if n := s.nodes[nodeid]; n != nil {
			n.size = 0
			n.dirty = true
			rel := s.nodePathLocked(n)
			s.dirtyPaths[rel] = struct{}{}
			s.touchLocked(rel)
			delete(s.deletedPaths, rel)
		}
		s.mu.Unlock()
	}

	out := make([]byte, fuseOutHeaderSize+fuseOpenOutSize)
	binary.LittleEndian.PutUint64(out[fuseOutHeaderSize:], nodeid)
	if !dir {
		openFlags := fopenDirectIO
		if s.cfg.WritebackCache {
			openFlags = fopenKeepCache
		}
		binary.LittleEndian.PutUint32(out[fuseOutHeaderSize+8:], openFlags)
	}
	return finishReply(out, unique, 0)
}

func (s *CowFuseServer) handleRead(ctx context.Context, unique, nodeid uint64, body []byte) []byte {
	if len(body) < 20 {
		return makeErrorReply(unique, -int32(syscall.EINVAL))
	}
	le := binary.LittleEndian
	offset := le.Uint64(body[8:16])
	size := le.Uint32(body[16:20])

	s.mu.RLock()
	n := s.nodes[nodeid]
	if n == nil {
		s.mu.RUnlock()
		return makeErrorReply(unique, -int32(syscall.ENOENT))
	}
	if n.isDir() {
		s.mu.RUnlock()
		return makeErrorReply(unique, -int32(syscall.EISDIR))
	}
	up := n.upperPath
	hash := n.blobHash
	fileSize := n.size
	s.mu.RUnlock()

	if offset >= fileSize || size == 0 {
		return makeErrorReply(unique, 0)
	}
	readLen := int(min(uint64(size), fileSize-offset))
	out := make([]byte, fuseOutHeaderSize+readLen)

	if up != "" {
		f, err := os.Open(up)
		if err != nil {
			return makeErrorReply(unique, -int32(syscall.EIO))
		}
		nr, rErr := f.ReadAt(out[fuseOutHeaderSize:], int64(offset))
		_ = f.Close()
		if rErr != nil && !errors.Is(rErr, io.EOF) {
			return makeErrorReply(unique, -int32(syscall.EIO))
		}
		return finishReply(out[:fuseOutHeaderSize+nr], unique, 0)
	}

	if hash != "" {
		if nr, ok := s.blobs.readAt(hash, out[fuseOutHeaderSize:], int64(offset)); ok {
			return finishReply(out[:fuseOutHeaderSize+nr], unique, 0)
		}
		// A miss: the reader waits on this blob, so what sits next to it is likely read next.
		s.boostPrefetch(nodeid)
		// A large blob with a chunk index: only the chunks this read covers (ranged.go).
		if rb := s.rangedFor(ctx, hash); rb != nil {
			if nr, err := rb.readAt(ctx, out[fuseOutHeaderSize:], int64(offset)); err == nil {
				return finishReply(out[:fuseOutHeaderSize+nr], unique, 0)
			} else if ctx.Err() == nil {
				s.ranged.fallbacks.Add(1)
			}
		}
	}
	data, err := s.fetchBlobSingleFlight(ctx, hash)
	if err != nil {
		return makeErrorReply(unique, -int32(syscall.EIO))
	}
	if offset >= uint64(len(data)) {
		return makeErrorReply(unique, 0)
	}
	end := min(offset+uint64(size), uint64(len(data)))
	slice := data[offset:end]
	if len(slice) <= readLen {
		out = out[:fuseOutHeaderSize+len(slice)]
		copy(out[fuseOutHeaderSize:], slice)
		return finishReply(out, unique, 0)
	}
	grown := make([]byte, fuseOutHeaderSize+len(slice))
	copy(grown[fuseOutHeaderSize:], slice)
	return finishReply(grown, unique, 0)
}

func (s *CowFuseServer) handleWrite(ctx context.Context, unique, nodeid uint64, body []byte) []byte {
	if len(body) < 40 {
		return makeErrorReply(unique, -int32(syscall.EINVAL))
	}
	le := binary.LittleEndian
	offset := le.Uint64(body[8:16])
	size := le.Uint32(body[16:20])
	payload := body[40:]
	if uint32(len(payload)) > size {
		payload = payload[:size]
	}
	if offset > MaxCowFuseFileSize || uint64(len(payload)) > MaxCowFuseFileSize-offset {
		return makeErrorReply(unique, -int32(syscall.EFBIG))
	}

	up, err := s.ensureUpperFile(ctx, nodeid, false)
	if err != nil {
		return makeErrorReply(unique, -int32(syscall.EIO))
	}
	f, err := os.OpenFile(up, os.O_RDWR, 0o644)
	if err != nil {
		return makeErrorReply(unique, -int32(syscall.EIO))
	}
	nw, wErr := f.WriteAt(payload, int64(offset))
	_ = f.Close()
	if wErr != nil {
		return makeErrorReply(unique, -int32(syscall.EIO))
	}

	now := time.Now()
	s.mu.Lock()
	if n := s.nodes[nodeid]; n != nil {
		end := offset + uint64(nw)
		if end > n.size {
			n.size = end
		}
		n.mtimeSec = uint64(now.Unix())
		n.mtimeNsec = uint32(now.Nanosecond())
		n.dirty = true
		rel := s.nodePathLocked(n)
		s.dirtyPaths[rel] = struct{}{}
		s.touchLocked(rel)
		delete(s.deletedPaths, rel)
	}
	s.mu.Unlock()

	out := make([]byte, fuseOutHeaderSize+fuseWriteOutSize)
	le.PutUint32(out[fuseOutHeaderSize:fuseOutHeaderSize+4], uint32(nw))
	return finishReply(out, unique, 0)
}

func (s *CowFuseServer) fetchBlobSingleFlight(ctx context.Context, hash string) ([]byte, error) {
	if hash == "" {
		return nil, nil
	}
	if cached, ok := s.blobs.get(hash); ok {
		return cached, nil
	}

	s.sfMu.Lock()
	if call, ok := s.inFlight[hash]; ok {
		s.sfMu.Unlock()
		select {
		case <-call.done:
			return call.data, call.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	call := &inFlightCall{done: make(chan struct{})}
	s.inFlight[hash] = call
	s.sfMu.Unlock()

	// A blob a prefetch batch stored since the check above needs no request of its own.
	fetched, ok := s.blobs.get(hash)
	var err error
	if !ok {
		s.demandActive.Add(1)
		fetched, err = s.fetchWhole(ctx, hash)
		s.demandActive.Add(-1)
		if p := s.prefetch.Load(); p != nil {
			p.wake()
		}
		if err == nil {
			s.blobFetches.Add(1)
			s.blobBytesFetched.Add(int64(len(fetched)))
			s.blobs.put(hash, fetched)
		}
	}
	call.data = fetched
	call.err = err
	close(call.done)

	s.sfMu.Lock()
	delete(s.inFlight, hash)
	s.sfMu.Unlock()
	return fetched, err
}

// fetchWhole fetches a blob's bytes for fetchBlobSingleFlight. A large blob with a chunk index is filled in verified
// chunks and checked whole (a copy-up of a partly read file needs all of it); anything else, or a failed fill, is one
// whole-blob request, as before.
func (s *CowFuseServer) fetchWhole(ctx context.Context, hash string) ([]byte, error) {
	if rb := s.rangedFor(ctx, hash); rb != nil {
		if err := rb.fill(ctx); err == nil {
			if data, ok := s.blobs.get(hash); ok {
				return data, nil
			}
		} else if ctx.Err() != nil {
			return nil, err
		}
		s.ranged.fallbacks.Add(1)
	}
	return s.fetcher.FetchBlob(ctx, hash)
}

func (s *CowFuseServer) handleReaddir(unique, nodeid uint64, body []byte, plus bool) []byte {
	if len(body) < 20 {
		return makeErrorReply(unique, -int32(syscall.EINVAL))
	}
	le := binary.LittleEndian
	offset := le.Uint64(body[8:16])
	maxSize := int(le.Uint32(body[16:20]))
	if maxSize <= 0 {
		return makeErrorReply(unique, 0)
	}

	s.mu.RLock()
	n := s.nodes[nodeid]
	if n == nil || !n.isDir() {
		s.mu.RUnlock()
		return makeErrorReply(unique, -int32(syscall.ENOTDIR))
	}
	parentNode := s.nodes[n.parent]
	if parentNode == nil {
		parentNode = n
	}
	total := 2 + len(n.children)
	if int(offset) >= total {
		s.mu.RUnlock()
		return makeErrorReply(unique, 0)
	}
	children := n.sortedChildren
	if children == nil && len(n.children) > 0 {
		children = make([]*cowNode, 0, len(n.children))
		for _, ch := range n.children {
			children = append(children, ch)
		}
		sort.Slice(children, func(i, j int) bool { return children[i].name < children[j].name })
	}

	outCap := fuseOutHeaderSize + min(maxSize, 64*1024)
	out := make([]byte, fuseOutHeaderSize, outCap)

	for idx := int(offset); idx < total; idx++ {
		var entryName string
		var target *cowNode
		switch idx {
		case 0:
			entryName = "."
			target = n
		case 1:
			entryName = ".."
			target = parentNode
		default:
			target = children[idx-2]
			entryName = target.name
		}
		nextOff := uint64(idx + 1)
		nameLen := len(entryName)
		hdrSize := fuseDirentHdrSize
		if plus {
			hdrSize = fuseDirentPlusHdrSize
		}
		recLen := align8(hdrSize + nameLen)
		if len(out)-fuseOutHeaderSize+recLen > maxSize {
			break
		}
		start := len(out)
		out = slices.Grow(out, recLen)[:start+recLen]
		clear(out[start:])
		dOff := start
		if plus {
			s.encodeEntryOut(out[start:start+fuseEntryOutSize], target)
			dOff = start + fuseEntryOutSize
		}
		le.PutUint64(out[dOff:dOff+8], target.ino)
		le.PutUint64(out[dOff+8:dOff+16], nextOff)
		le.PutUint32(out[dOff+16:dOff+20], uint32(nameLen))
		le.PutUint32(out[dOff+20:dOff+24], direntType(target.mode))
		copy(out[dOff+24:], entryName)
	}
	s.mu.RUnlock()
	return finishReply(out, unique, 0)
}

func (s *CowFuseServer) handleStatfs(unique uint64) []byte {
	out := make([]byte, fuseOutHeaderSize+fuseKstatfsSize)
	le := binary.LittleEndian
	b := out[fuseOutHeaderSize:]
	le.PutUint64(b[0:8], 1<<20)
	le.PutUint64(b[8:16], 1<<19)
	le.PutUint64(b[16:24], 1<<19)
	le.PutUint64(b[24:32], 1<<16)
	le.PutUint64(b[32:40], 1<<15)
	le.PutUint32(b[40:44], 4096)
	le.PutUint32(b[44:48], 255)
	le.PutUint32(b[48:52], 4096)
	return finishReply(out, unique, 0)
}

func (s *CowFuseServer) encodeEntryOut(dst []byte, n *cowNode) {
	le := binary.LittleEndian
	le.PutUint64(dst[0:8], n.ino)
	le.PutUint64(dst[8:16], 1)
	le.PutUint64(dst[16:24], s.cfg.CacheTTLSec)
	le.PutUint64(dst[24:32], s.cfg.CacheTTLSec)
	encodeAttr(dst[40:40+fuseAttrSize], n)
}

func encodeAttr(dst []byte, n *cowNode) {
	le := binary.LittleEndian
	blocks := (n.size + 511) / 512
	le.PutUint64(dst[0:8], n.ino)
	le.PutUint64(dst[8:16], n.size)
	le.PutUint64(dst[16:24], blocks)
	le.PutUint64(dst[24:32], n.mtimeSec)
	le.PutUint64(dst[32:40], n.mtimeSec)
	le.PutUint64(dst[40:48], n.mtimeSec)
	le.PutUint32(dst[48:52], n.mtimeNsec)
	le.PutUint32(dst[52:56], n.mtimeNsec)
	le.PutUint32(dst[56:60], n.mtimeNsec)
	le.PutUint32(dst[60:64], n.mode)
	le.PutUint32(dst[64:68], n.nlink)
	le.PutUint32(dst[68:72], n.uid)
	le.PutUint32(dst[72:76], n.gid)
	le.PutUint32(dst[80:84], 4096)
}

func makeErrorReply(unique uint64, errno int32) []byte {
	out := make([]byte, fuseOutHeaderSize)
	return finishReply(out, unique, errno)
}

func finishReply(pkt []byte, unique uint64, errno int32) []byte {
	binary.LittleEndian.PutUint32(pkt[0:4], uint32(len(pkt)))
	binary.LittleEndian.PutUint32(pkt[4:8], uint32(errno))
	binary.LittleEndian.PutUint64(pkt[8:16], unique)
	return pkt
}

func cString(b []byte) string {
	for i, c := range b {
		if c == 0 {
			return string(b[:i])
		}
	}
	return string(b)
}

func align8(n int) int { return (n + 7) &^ 7 }

func direntType(mode uint32) uint32 {
	switch mode & S_IFMT {
	case S_IFDIR:
		return 4
	case S_IFLNK:
		return 10
	default:
		return 8
	}
}
