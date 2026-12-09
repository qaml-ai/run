package cfcontainer

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/safepath"

	"golang.org/x/sys/unix"
)

// overlayInspect allows unit tests to simulate overlayfs whiteouts and opaque dirs
// without CAP_MKNOD or CAP_SYS_ADMIN.
type overlayInspect struct {
	isWhiteout func(rel string, info fs.FileInfo) bool
	isOpaque   func(rel string) bool
}

func isOverlayWhiteout(info fs.FileInfo) bool {
	if info.Mode()&os.ModeCharDevice == 0 {
		return false
	}
	switch st := info.Sys().(type) {
	case *unix.Stat_t:
		return st.Rdev == 0
	case *syscall.Stat_t:
		return st.Rdev == 0
	default:
		return false
	}
}

func isTransientUpperErr(err error) bool {
	return errors.Is(err, os.ErrNotExist) ||
		errors.Is(err, syscall.ENOENT) ||
		errors.Is(err, syscall.ELOOP) ||
		errors.Is(err, syscall.ENOTDIR) ||
		errors.Is(err, syscall.EINVAL) ||
		errors.Is(err, fs.ErrInvalid)
}

// MountBest mounts the optimal lazy FUSE workspace for the current environment:
//   - On root + CAP_SYS_ADMIN microVMs (e.g. Cloudflare Containers Linux 6.18 or EC2 Firecracker):
//     mounts Read-Only Lazy FUSE as lowerdir + an upperdir on the container's disk (a 512 MiB tmpfs where the disk
//     cannot hold it) + native kernel overlayfs at mountDir: native write speed, with no FUSE write syscalls
//     (~45ms vs ~415ms for writable FUSE).
//   - On unprivileged hosts (e.g. local Linux dev UID 1000 without CAP_SYS_ADMIN):
//     falls back to single-layer unprivileged CowFuse via fusermount3.
func MountBest(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string) (*MountSession, error) {
	return mountBest(ctx, manifest, fetcher, stateDir, mountDir, nil, MountOptions{})
}

// MountOptions are the overlay mode's choices beyond the owner.
type MountOptions struct {
	Access WorkspaceAccess
	// DiskUpper puts the writable layer on the state directory's disk (upperOnDisk) instead of a 512 MiB tmpfs. Only
	// for a daemon that is the only tenant of that disk (a dedicated container): the layer has no quota of its own, so
	// on a disk shared by several VMs one could fill it for all.
	DiskUpper bool
}

// MountBestOwned gives workspace files to the tenant without granting daemon privileges.
func MountBestOwned(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string, owner FileOwner) (*MountSession, error) {
	return mountBest(ctx, manifest, fetcher, stateDir, mountDir, &owner, MountOptions{})
}

// MountBestOwnedAccess is MountBestOwned with a read-only workspace or read-only subtrees.
//
// In the kernel overlay mode a read-only workspace is an overlay mounted MS_RDONLY, and each
// read-only path is a bind mount of that path remounted MS_RDONLY: the kernel refuses every write
// with EROFS whatever process makes it, and the tenant (no CAP_SYS_ADMIN, no_new_privs) cannot
// remount or unmount them. In the CowFuse fallback the FUSE server refuses the writes itself.
// There is no silent downgrade: a policy a mode cannot enforce fails the mount.
func MountBestOwnedAccess(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string, owner FileOwner, access WorkspaceAccess) (*MountSession, error) {
	return MountBestOwnedWith(ctx, manifest, fetcher, stateDir, mountDir, owner, MountOptions{Access: access})
}

// MountBestOwnedWith is MountBestOwnedAccess with every MountOptions.
func MountBestOwnedWith(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string, owner FileOwner, opts MountOptions) (*MountSession, error) {
	access, err := NormalizeAccess(opts.Access)
	if err != nil {
		return nil, err
	}
	opts.Access = access
	return mountBest(ctx, manifest, fetcher, stateDir, mountDir, &owner, opts)
}

func mountBest(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string, owner *FileOwner, opts MountOptions) (*MountSession, error) {
	access := opts.Access
	if os.Geteuid() == 0 {
		sess, err := mountOverlay(ctx, manifest, fetcher, stateDir, mountDir, owner, opts)
		if err == nil {
			return sess, nil
		}
		if errors.Is(err, ErrReadOnly) {
			// The overlay mounted but its read-only mounts did not: never fall back to a mode
			// that could leave the workspace writable.
			return nil, err
		}
	}
	// Unprivileged fallback (local dev without CAP_SYS_ADMIN): use direct I/O (CacheTTLSec=0)
	// so out-of-band ApplyOps mutations from Worker file tools are immediately visible to bash.
	return MountWithConfig(ctx, manifest, fetcher, stateDir, mountDir, MountConfig{
		WritebackCache: false,
		CacheTTLSec:    0,
		Owner:          owner,
		Access:         access,
	})
}

// MountOverlay mounts Read-Only Lazy FUSE at stateDir/lower, the writable layer at stateDir/ovstate (holding upper/
// and work/; a tmpfs, or the disk with MountOptions.DiskUpper), and native kernel overlayfs at mountDir.
func MountOverlay(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string) (*MountSession, error) {
	return mountOverlay(ctx, manifest, fetcher, stateDir, mountDir, nil, MountOptions{})
}

// upperTmpfsSize is the writable layer's size when it cannot be on disk: a RAM tmpfs, counted in the container's memory.
const upperTmpfsSize = "512m"

// upperDiskMinFreeBytes is the free space the state directory's filesystem needs for the writable layer to go there.
// Less than this (or a filesystem overlayfs cannot use as an upper layer) and it is the upperTmpfsSize tmpfs. 1.5 GiB:
// after the daemon's checkpoint reserve (576 MiB, delta_blobs.go) the disk still holds more than that tmpfs would.
var upperDiskMinFreeBytes uint64 = 1536 << 20

// upperOnDisk reports whether the writable layer goes directly on the filesystem of dir. On Cloudflare Containers the
// daemon's data directory is on the container's own ext4 disk (8-20 GB by instance type), where the root users
// sandbox's image layers (rootns.go) already keep their upper layers. overlayfs needs an upper layer with d_type,
// trusted.* xattrs and whiteout device nodes: ext4, xfs and btrfs have them; tmpfs is mounted for the rest (overlayfs,
// FUSE, 9p, virtiofs). The disk is shared with /tmp, caches and environment builds, so the workspace may use what is
// free on it, not a quota of its own: filling it fails this VM only (CAMELFS_SECURITY.md, Resources).
func upperOnDisk(dir string) (bool, string) {
	var st unix.Statfs_t
	if err := unix.Statfs(dir, &st); err != nil {
		return false, "statfs: " + err.Error()
	}
	if st.Flags&unix.ST_RDONLY != 0 {
		return false, "filesystem is read-only"
	}
	// btrfs reports no inode counts (Files 0): it allocates them as needed.
	if st.Files > 0 && st.Ffree < upperDiskMinFreeInodes {
		return false, fmt.Sprintf("%d inodes free, under %d", st.Ffree, upperDiskMinFreeInodes)
	}
	return upperDiskUsable(int64(st.Type), st.Bavail*uint64(st.Bsize))
}

// upperDiskMinFreeInodes: a disk out of inodes cannot take a workspace's new files either.
const upperDiskMinFreeInodes = 10000

func upperDiskUsable(fsType int64, availBytes uint64) (bool, string) {
	switch fsType {
	case unix.EXT4_SUPER_MAGIC, unix.XFS_SUPER_MAGIC, unix.BTRFS_SUPER_MAGIC:
	default:
		return false, fmt.Sprintf("filesystem 0x%x cannot hold an overlay upper layer", fsType)
	}
	if availBytes < upperDiskMinFreeBytes {
		return false, fmt.Sprintf("%d bytes free, under %d", availBytes, upperDiskMinFreeBytes)
	}
	return true, ""
}

// prepareUpper makes ovState/upper and ovState/work, empty, the upper owned by owner.
func prepareUpper(ovState string, owner *FileOwner) (upperDir, workDir string, err error) {
	upperDir, workDir = filepath.Join(ovState, "upper"), filepath.Join(ovState, "work")
	for _, d := range []string{upperDir, workDir} {
		// On disk nothing empties the layer between mounts: never let an earlier one's files show as changes.
		if err := os.RemoveAll(d); err != nil {
			return "", "", err
		}
		if err := os.MkdirAll(d, 0o755); err != nil {
			return "", "", err
		}
	}
	if owner != nil {
		if err := os.Chown(upperDir, int(owner.UID), int(owner.GID)); err != nil {
			return "", "", fmt.Errorf("set workspace owner: %w", err)
		}
	}
	return upperDir, workDir, nil
}

// logUpperTmpfs reports a writable layer that was meant for the disk and is a tmpfs, and why (its mode is
// rofuse_kernel_overlay_tmpfs then).
func logUpperTmpfs(why string) {
	log.Printf(`{"event":"camelfs_upper_tmpfs","reason":%q}`, why)
}

func mountOverlay(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string, owner *FileOwner, opts MountOptions) (*MountSession, error) {
	access := opts.Access
	lowerDir := filepath.Join(stateDir, "lower")
	ovState := filepath.Join(stateDir, "ovstate")
	for _, p := range []string{lowerDir, ovState, mountDir} {
		if err := os.MkdirAll(p, 0o755); err != nil {
			return nil, fmt.Errorf("mkdir %s: %w", p, err)
		}
	}
	var upperDir, workDir string
	var err error
	onDisk, why := false, ""
	if opts.DiskUpper {
		if onDisk, why = upperOnDisk(ovState); onDisk {
			if upperDir, workDir, err = prepareUpper(ovState, owner); err != nil {
				onDisk, why = false, "prepare the layer on disk: "+err.Error()
			}
		}
	}
	onTmpfs := false
	dropTmpfs := func() {
		if onTmpfs {
			_ = unix.Unmount(ovState, unix.MNT_DETACH)
			onTmpfs = false
		}
	}
	// useTmpfs makes the writable layer a fresh tmpfs. When that fails too the overlay mode fails (never a layer on a
	// filesystem upperOnDisk refused, under the wrong mode name).
	useTmpfs := func(why string) error {
		if err := unix.Mount("tmpfs", ovState, "tmpfs", 0, "size="+upperTmpfsSize); err != nil {
			return fmt.Errorf("mount the writable layer's tmpfs: %w", err)
		}
		onTmpfs = true
		if opts.DiskUpper {
			logUpperTmpfs(why)
		}
		var err error
		if upperDir, workDir, err = prepareUpper(ovState, owner); err != nil {
			dropTmpfs()
			return err
		}
		return nil
	}
	if !onDisk {
		if err := useTmpfs(why); err != nil {
			return nil, err
		}
	}

	// Mount Read-Only Lazy FUSE as lowerdir with long dentry/attr TTL.
	roSess, err := MountWithConfig(ctx, manifest, fetcher, filepath.Join(stateDir, "ro-state"), lowerDir, MountConfig{
		CacheTTLSec: 3600,
		ReadOnly:    true,
		Owner:       owner,
	})
	if err != nil {
		dropTmpfs()
		return nil, fmt.Errorf("mount ro fuse lowerdir: %w", err)
	}

	// Disable redirect_dir and metacopy so directory renames copy up files into upperdir instead of
	// creating metadata-only redirects, and metadata-only chmod/chown copies up full file contents.
	// A read-only workspace is a read-only overlay (superblock and mount): writes fail with EROFS
	// in the VFS and the upper stays empty, so there is never anything to checkpoint.
	var ovFlags uintptr
	if access.ReadOnly {
		ovFlags = unix.MS_RDONLY
	}
	mountOv := func() error {
		opts := fmt.Sprintf("lowerdir=%s,upperdir=%s,workdir=%s,redirect_dir=off,metacopy=off", lowerDir, upperDir, workDir)
		return unix.Mount("overlay", mountDir, "overlay", ovFlags, opts)
	}
	err = mountOv()
	if err != nil && !onTmpfs {
		// The kernel refused the disk as an upper layer: the tmpfs is what every mount used before.
		if terr := useTmpfs("overlay on disk: " + err.Error()); terr != nil {
			err = fmt.Errorf("%v; %w", err, terr)
		} else {
			err = mountOv()
		}
	}
	if err != nil {
		_ = roSess.Close()
		dropTmpfs()
		return nil, fmt.Errorf("mount kernel overlayfs: %w", err)
	}

	// Wrap the RO lower session into an overlay-backed MountSession.
	roSess.overlayMode = true
	roSess.lowerDir = lowerDir
	roSess.ovStateDir = ovState
	roSess.ovOnTmpfs = onTmpfs
	roSess.UpperDir = upperDir
	roSess.MountDir = mountDir
	roSess.ovMu = &sync.Mutex{}
	roSess.ovLowerPaths = make(map[string]struct{})
	roSess.ovBaseline = make(map[string]commitSig)
	roSess.ovSeq = make(map[string]uint64)
	roSess.access = access
	if err := roSess.bindReadOnlyPaths(owner); err != nil {
		_ = roSess.Close()
		return nil, fmt.Errorf("%w: %v", ErrReadOnly, err)
	}
	for _, e := range manifest {
		clean := strings.Trim(path.Clean(e.Path), "/")
		if clean == "" || clean == "." || e.Type == "dir" {
			continue
		}
		roSess.ovLowerPaths[clean] = struct{}{}
		roSess.ovBaseline[clean] = commitSig{
			mode:       normalizeEntryMode(e),
			linkTarget: e.LinkTarget,
			isSymlink:  e.Type == "symlink" || e.LinkTarget != "",
		}
	}
	return roSess, nil
}

// CollectDelta is the one-shot form: collect everything and ack it at once, so the baseline
// advances in the same call. The daemon uses it only for clients that do not run the two-phase
// protocol; see CollectDeltaChunk.
func (s *MountSession) CollectDelta() (*WorkspaceDelta, error) {
	res, err := s.CollectDeltaChunk(CollectOptions{})
	if err != nil {
		return nil, err
	}
	if err := s.AckDelta(res.DeltaID); err != nil {
		return nil, err
	}
	return res.Delta, nil
}

// CollectDeltaChunk returns one bounded, path-ordered chunk of the puts and deletes since the
// committed baseline WITHOUT advancing it. The baseline moves only on AckDelta(res.DeltaID).
func (s *MountSession) CollectDeltaChunk(opts CollectOptions) (*CollectResult, error) {
	if s.access.ReadOnly {
		return nil, fmt.Errorf("%w: a read-only workspace has nothing to checkpoint", ErrReadOnly)
	}
	res, err := s.collectDeltaChunk(opts)
	if err != nil {
		return nil, err
	}
	if err := checkDeltaAccess(s.access, res.Delta); err != nil {
		return nil, err
	}
	return res, nil
}

// ovItem is one path of a collect: a delete, or a file or symlink to report from the upper layer.
type ovItem struct {
	rel  string
	del  bool
	info fs.FileInfo
}

// ovScanLocked walks the upper layer and works out, against the baseline, every path a collect has to consider, in
// path order. scanStart is when it started (statcache.go).
func (s *MountSession) ovScanLocked() (items []ovItem, scanStart time.Time, err error) {
	upperFiles := make(map[string]fs.FileInfo)
	upperDirs := make(map[string]struct{})
	whiteouts := make(map[string]struct{})
	opaqueDirs := make(map[string]struct{})

	// Taken before any stat: a change after a file's stat stamps a ctime at or after this (statcache.go).
	scanStart = s.ovNowLocked()
	root, err := safepath.OpenRoot(s.UpperDir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, time.Time{}, err
	}
	if root != nil {
		defer root.Close()
		err = fs.WalkDir(root, ".", func(rel string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				if isTransientUpperErr(walkErr) {
					return nil
				}
				return walkErr
			}
			if rel == "." {
				return nil
			}
			// The workspace's own .git is collected like any directory: v2 has no disk image to keep it on, so a
			// path left out here is gone at the next boot (git init at /workspace came back as "not a git repository").
			info, err := d.Info()
			if err != nil {
				if isTransientUpperErr(err) {
					return nil
				}
				return err
			}

			isWh := isOverlayWhiteout(info)
			if s.ovInspect != nil && s.ovInspect.isWhiteout != nil {
				isWh = isWh || s.ovInspect.isWhiteout(rel, info)
			}
			if isWh {
				whiteouts[rel] = struct{}{}
				return nil
			}

			if info.IsDir() {
				upperDirs[rel] = struct{}{}
				isOpq := root.IsOpaqueDir(rel)
				if s.ovInspect != nil && s.ovInspect.isOpaque != nil {
					isOpq = isOpq || s.ovInspect.isOpaque(rel)
				}
				if isOpq {
					opaqueDirs[rel] = struct{}{}
				}
				return nil
			}

			if info.Mode()&os.ModeSymlink != 0 || info.Mode().IsRegular() {
				upperFiles[rel] = info
			}
			return nil
		})
		if err != nil {
			return nil, time.Time{}, err
		}
	}

	// Determine all baseline paths that have been deleted via:
	//  1. Direct or ancestor whiteout char(0,0) (e.g. `rm lowerfile` or `rm -rf lowerdir`),
	//  2. Ancestor opaque directory (e.g. `rm -rf d && mkdir d`) when not recreated in upper,
	//  3. File/dir type replacement (directory replacing baseline file, or file replacing dir),
	//  4. Upper-only file deleted without a whiteout (created after mount, committed, then unlinked).
	deletePaths := make(map[string]struct{})
	for k := range s.ovBaseline {
		_, existsInUpper := upperFiles[k]
		if _, isWh := whiteouts[k]; isWh {
			deletePaths[k] = struct{}{}
			continue
		}
		if _, isDir := upperDirs[k]; isDir {
			deletePaths[k] = struct{}{}
			continue
		}
		if !existsInUpper {
			if _, inLower := s.ovLowerPaths[k]; !inLower {
				deletePaths[k] = struct{}{}
				continue
			}
		}
		for anc := path.Dir(k); anc != "." && anc != "/"; anc = path.Dir(anc) {
			if _, isWh := whiteouts[anc]; isWh {
				deletePaths[k] = struct{}{}
				break
			}
			if _, isOpq := opaqueDirs[anc]; isOpq && !existsInUpper {
				deletePaths[k] = struct{}{}
				break
			}
			if _, isFile := upperFiles[anc]; isFile {
				deletePaths[k] = struct{}{}
				break
			}
		}
	}

	items = make([]ovItem, 0, len(deletePaths)+len(upperFiles))
	for rel := range deletePaths {
		items = append(items, ovItem{rel: rel, del: true})
	}
	for rel, info := range upperFiles {
		items = append(items, ovItem{rel: rel, info: info})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].rel < items[j].rel })
	return items, scanStart, nil
}

// ovWalk is the scan of a collect that has chunks left, kept for the next chunk: one walk of the upper layer serves
// every chunk of a collect instead of one walk per chunk (a pip venv's commit took 15 walks of 3.7k files). It is
// reused only by the chunk that continues it (AfterPath is its last path), while nothing the scan depends on moved
// (no ApplyOps, no ack: ovGen), and for at most ovWalkMaxAge. Files are still read when their chunk is built, so a
// file changed since the scan is reported with its current bytes; one created since then, or changed after the
// stat the scan kept, is left to the next collect, as a file changed after a collect always is.
type ovWalk struct {
	items     []ovItem
	scanStart time.Time
	gen       uint64
	nextAfter string
	at        time.Time
}

const ovWalkMaxAge = 2 * time.Minute

func (s *MountSession) collectDeltaChunk(opts CollectOptions) (*CollectResult, error) {
	if !s.overlayMode {
		return s.Server.CollectDeltaChunk(opts)
	}
	s.ovMu.Lock()
	defer s.ovMu.Unlock()

	now := s.ovNowLocked()
	var (
		items     []ovItem
		scanStart time.Time
	)
	if w := s.ovWalkCache; w != nil && opts.AfterPath != "" && w.nextAfter == opts.AfterPath && w.gen == s.ovGen && now.Sub(w.at) < ovWalkMaxAge && !now.Before(w.at) {
		items, scanStart = w.items, w.scanStart
		s.ovWalkReuses++
	} else {
		var err error
		if items, scanStart, err = s.ovScanLocked(); err != nil {
			s.ovWalkCache = nil
			return nil, err
		}
	}
	s.ovWalkCache = nil

	root, err := safepath.OpenRoot(s.UpperDir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if root != nil {
		defer root.Close()
	}

	res := &CollectResult{Delta: &WorkspaceDelta{}, DeltaID: newDeltaID()}
	pend := &pendingDelta{id: res.DeltaID}
	budget := chunkBudget{opts: opts}

	for _, it := range items {
		if budget.skip(it.rel) {
			continue
		}
		if budget.full() {
			res.HasMore = true
			break
		}
		rel := it.rel

		if it.del {
			res.Delta.Deletes = append(res.Delta.Deletes, rel)
			pend.updates = append(pend.updates, baselineUpdate{path: rel, del: true, seq: s.ovSeq[rel]})
			budget.addDelete(rel)
			res.NextAfterPath = rel
			continue
		}

		mode := it.info.Mode()
		if mode&os.ModeSymlink != 0 {
			target, err := root.Readlink(rel)
			if err != nil {
				if isTransientUpperErr(err) {
					continue
				}
				return nil, err
			}
			sig := commitSig{mode: S_IFLNK | 0o777, linkTarget: target, isSymlink: true}
			if prev, ok := s.ovBaseline[rel]; !ok || prev != sig {
				res.Delta.Puts = append(res.Delta.Puts, DeltaPut{
					Path:       rel,
					Mode:       S_IFLNK | 0o777,
					LinkTarget: target,
				})
				pend.updates = append(pend.updates, baselineUpdate{path: rel, sig: sig, seq: s.ovSeq[rel]})
				budget.addSymlink(rel, target)
				res.NextAfterPath = rel
			}
			continue
		}

		if mode.IsRegular() {
			walkStat, statOK := statKeyOf(it.info)
			if statOK && s.ovStatHitLocked(rel, walkStat) {
				continue // unchanged since its bytes were known to match the baseline
			}
			// A large file starts the next chunk rather than joining the blobs read into memory for this one. Checked on
			// the open file's size, not the walk's (a kept walk can be two minutes old).
			data, readInfo, err := root.ReadFileCheck(rel, MaxDeltaFileBytes, func(info fs.FileInfo) error {
				if budget.blobsOverflow(info.Size()) {
					return errChunkFull
				}
				return nil
			})
			if errors.Is(err, errChunkFull) {
				res.HasMore = true
				break
			}
			if err != nil {
				if isTransientUpperErr(err) {
					continue
				}
				if errors.Is(err, safepath.ErrFileTooLarge) {
					// One file over the limit never fails the checkpoint: it is reported, stays dirty, and the rest commits.
					size := it.info.Size()
					if readInfo != nil {
						size = readInfo.Size()
					}
					res.Delta.Skipped = append(res.Delta.Skipped, SkippedFile{Path: rel, Size: size})
					res.NextAfterPath = rel
					continue
				}
				return nil, fmt.Errorf("read upper file %s: %w", rel, err)
			}
			perm := uint32(mode.Perm())
			if perm == 0 {
				perm = 0o644
			}
			fullMode := S_IFREG | perm
			sig := commitSig{hash: sha256.Sum256(data), mode: fullMode}
			readStat, readOK := statKeyOf(readInfo)
			cacheable := statOK && readOK && readStat == walkStat && !walkStat.racy(scanStart)
			if prev, ok := s.ovBaseline[rel]; !ok || prev != sig {
				res.Delta.Puts = append(res.Delta.Puts, DeltaPut{
					Path: rel,
					Mode: fullMode,
					Data: data,
				})
				pend.updates = append(pend.updates, baselineUpdate{path: rel, sig: sig, seq: s.ovSeq[rel], stat: walkStat, hasStat: cacheable})
				budget.addFile(rel, int64(len(data)))
				res.NextAfterPath = rel
			} else if cacheable {
				// The file matches what is already committed: its stat can stand for those bytes now, with no ack.
				s.ovSetStatLocked(rel, walkStat)
			}
		}
	}
	if res.Delta.Deletes == nil {
		res.Delta.Deletes = []string{}
	}
	s.ovPending.add(pend)
	if res.HasMore {
		s.ovWalkCache = &ovWalk{items: items, scanStart: scanStart, gen: s.ovGen, nextAfter: res.NextAfterPath, at: now}
	}
	return res, nil
}

// AckDelta advances the committed baseline for the paths reported by CollectDeltaChunk under
// deltaID. Paths mutated through ApplyOps since that collect keep the newer baseline.
func (s *MountSession) AckDelta(deltaID string) error {
	if !s.overlayMode {
		return s.Server.AckDelta(deltaID)
	}
	s.ovMu.Lock()
	defer s.ovMu.Unlock()
	pend, ok := s.ovPending.take(deltaID)
	if !ok {
		return ErrDeltaUnknown
	}
	s.ovGen++ // the baseline moves: a kept scan's deletes no longer stand
	for _, u := range pend.updates {
		if s.ovSeq[u.path] != u.seq {
			continue
		}
		if u.del {
			delete(s.ovBaseline, u.path)
			delete(s.ovStat, u.path)
		} else {
			s.ovBaseline[u.path] = u.sig
			if u.hasStat {
				s.ovSetStatLocked(u.path, u.stat)
			} else {
				delete(s.ovStat, u.path)
			}
		}
	}
	return nil
}

// StaleDeltaPaths reports the paths of the pending deltas ids that changed through the daemon since their collect,
// and the ids that are not pending (see pendingSet.stale).
func (s *MountSession) StaleDeltaPaths(ids []string) (stale []string, unknown []string) {
	if !s.overlayMode {
		return s.Server.StaleDeltaPaths(ids)
	}
	s.ovMu.Lock()
	defer s.ovMu.Unlock()
	return s.ovPending.stale(ids, func(p string) uint64 { return s.ovSeq[p] })
}

// PendingDeltas reports how many collected chunks await an ack.
func (s *MountSession) PendingDeltas() int {
	if !s.overlayMode {
		return s.Server.PendingDeltas()
	}
	s.ovMu.Lock()
	defer s.ovMu.Unlock()
	return s.ovPending.len()
}

// ovTouchLocked records a daemon-side mutation of rel (ApplyOps): later acks of earlier collects skip it, and its
// cached stat no longer stands for the baseline.
func (s *MountSession) ovTouchLocked(rel string) {
	s.ovSeqCounter++
	s.ovSeq[rel] = s.ovSeqCounter
	s.ovGen++
	delete(s.ovStat, rel)
}

// ApplyOps applies Worker API writes/deletes/moves directly into the live mounted workspace
// and updates the baseline so CollectDelta does not double-commit them.
func (s *MountSession) ApplyOps(ops []LiveOp) error {
	if err := checkOpsAccess(s.access, ops); err != nil {
		return err
	}
	if !s.overlayMode {
		return s.Server.ApplyOps(ops)
	}
	s.ovMu.Lock()
	defer s.ovMu.Unlock()

	uid, gid := os.Getuid(), os.Getgid()
	if s.Server != nil {
		uid, gid = int(s.Server.uid), int(s.Server.gid)
	}
	writer, err := openWorkspaceWriter(s.MountDir, uid, gid)
	if err != nil {
		return err
	}
	defer writer.close()

	for _, op := range ops {
		switch op.Kind {
		case "put":
			clean, err := applyPath(op.Path)
			if err != nil {
				return err
			}
			perm := op.Mode & 0o777
			if perm == 0 {
				perm = 0o644
			}
			if err := writer.put(clean, op.Data, perm); err != nil {
				return err
			}
			s.ovBaseline[clean] = commitSig{hash: sha256.Sum256(op.Data), mode: S_IFREG | perm}
			s.ovTouchLocked(clean)
		case "delete":
			clean, err := applyPath(op.Path)
			if err != nil {
				return err
			}
			if err := writer.remove(clean); err != nil {
				return err
			}
			delete(s.ovBaseline, clean)
			s.ovTouchLocked(clean)
		case "move":
			fromClean, err := applyPath(op.From)
			if err != nil {
				return err
			}
			toClean, err := applyPath(op.Path)
			if err != nil {
				return err
			}
			if fromClean == toClean {
				continue
			}
			if err := writer.move(fromClean, toClean); err != nil {
				return err
			}
			if sig, ok := s.ovBaseline[fromClean]; ok {
				delete(s.ovBaseline, fromClean)
				s.ovBaseline[toClean] = sig
			}
			s.ovTouchLocked(fromClean)
			s.ovTouchLocked(toClean)
		}
	}
	return nil
}

// Access returns the read-only policy the session enforces.
func (s *MountSession) Access() WorkspaceAccess { return s.access }

// UpperOnDisk reports whether the writable layer is on the state directory's disk (rofuse_kernel_overlay_disk).
func (s *MountSession) UpperOnDisk() bool { return s.overlayMode && !s.ovOnTmpfs }

// ModeName returns the active mount mode ("rofuse_kernel_overlay_tmpfs", "rofuse_kernel_overlay_disk", or "cowfuse").
func (s *MountSession) ModeName() string {
	if s.overlayMode {
		if s.ovOnTmpfs {
			return "rofuse_kernel_overlay_tmpfs"
		}
		return "rofuse_kernel_overlay_disk"
	}
	return "cowfuse"
}
