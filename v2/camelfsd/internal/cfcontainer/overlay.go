package cfcontainer

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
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

// overlayInspect allows unit tests to simulate overlayfs whiteouts, opaque dirs, and redirect_dir
// xattrs without CAP_MKNOD or CAP_SYS_ADMIN.
type overlayInspect struct {
	isWhiteout  func(rel string, info fs.FileInfo) bool
	isOpaque    func(rel string) bool
	redirectDir func(rel string) (string, bool)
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
//     mounts Read-Only Lazy FUSE as lowerdir + tmpfs upperdir + native kernel overlayfs at mountDir!
//     This matches production EC2 camelfs and gives 100% native RAM write speed (~45ms vs ~415ms for writable FUSE).
//   - On unprivileged hosts (e.g. local Linux dev UID 1000 without CAP_SYS_ADMIN):
//     falls back to single-layer unprivileged CowFuse via fusermount3.
func MountBest(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string) (*MountSession, error) {
	return mountBest(ctx, manifest, fetcher, stateDir, mountDir, nil, WorkspaceAccess{})
}

// MountBestOwned gives workspace files to the tenant without granting daemon privileges.
func MountBestOwned(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string, owner FileOwner) (*MountSession, error) {
	return mountBest(ctx, manifest, fetcher, stateDir, mountDir, &owner, WorkspaceAccess{})
}

// MountBestOwnedAccess is MountBestOwned with a read-only workspace or read-only subtrees.
//
// In the kernel overlay mode a read-only workspace is an overlay mounted MS_RDONLY, and each
// read-only path is a bind mount of that path remounted MS_RDONLY: the kernel refuses every write
// with EROFS whatever process makes it, and the tenant (no CAP_SYS_ADMIN, no_new_privs) cannot
// remount or unmount them. In the CowFuse fallback the FUSE server refuses the writes itself.
// There is no silent downgrade: a policy a mode cannot enforce fails the mount.
func MountBestOwnedAccess(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string, owner FileOwner, access WorkspaceAccess) (*MountSession, error) {
	access, err := NormalizeAccess(access)
	if err != nil {
		return nil, err
	}
	return mountBest(ctx, manifest, fetcher, stateDir, mountDir, &owner, access)
}

func mountBest(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string, owner *FileOwner, access WorkspaceAccess) (*MountSession, error) {
	if os.Geteuid() == 0 {
		sess, err := mountOverlay(ctx, manifest, fetcher, stateDir, mountDir, owner, access)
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

// MountOverlay mounts Read-Only Lazy FUSE at stateDir/lower, a RAM tmpfs at stateDir/ovstate
// (holding upper/ and work/), and native kernel overlayfs at mountDir.
func MountOverlay(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string) (*MountSession, error) {
	return mountOverlay(ctx, manifest, fetcher, stateDir, mountDir, nil, WorkspaceAccess{})
}

func mountOverlay(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string, owner *FileOwner, access WorkspaceAccess) (*MountSession, error) {
	lowerDir := filepath.Join(stateDir, "lower")
	ovState := filepath.Join(stateDir, "ovstate")
	for _, p := range []string{lowerDir, ovState, mountDir} {
		if err := os.MkdirAll(p, 0o755); err != nil {
			return nil, fmt.Errorf("mkdir %s: %w", p, err)
		}
	}
	onTmpfs := unix.Mount("tmpfs", ovState, "tmpfs", 0, "size=512m") == nil
	upperDir := filepath.Join(ovState, "upper")
	workDir := filepath.Join(ovState, "work")
	if err := os.MkdirAll(upperDir, 0o755); err != nil {
		if onTmpfs {
			_ = unix.Unmount(ovState, unix.MNT_DETACH)
		}
		return nil, err
	}
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		if onTmpfs {
			_ = unix.Unmount(ovState, unix.MNT_DETACH)
		}
		return nil, err
	}

	if owner != nil {
		if err := os.Chown(upperDir, int(owner.UID), int(owner.GID)); err != nil {
			if onTmpfs {
				_ = unix.Unmount(ovState, unix.MNT_DETACH)
			}
			return nil, fmt.Errorf("set workspace owner: %w", err)
		}
	}

	// Mount Read-Only Lazy FUSE as lowerdir with long dentry/attr TTL.
	roSess, err := MountWithConfig(ctx, manifest, fetcher, filepath.Join(stateDir, "ro-state"), lowerDir, MountConfig{
		CacheTTLSec: 3600,
		ReadOnly:    true,
		Owner:       owner,
	})
	if err != nil {
		if onTmpfs {
			_ = unix.Unmount(ovState, unix.MNT_DETACH)
		}
		return nil, fmt.Errorf("mount ro fuse lowerdir: %w", err)
	}

	// Disable redirect_dir and metacopy so directory renames copy up files into upperdir instead of
	// creating metadata-only redirects, and metadata-only chmod/chown copies up full file contents.
	baseOvOpts := fmt.Sprintf("lowerdir=%s,upperdir=%s,workdir=%s", lowerDir, upperDir, workDir)
	// A read-only workspace is a read-only overlay (superblock and mount): writes fail with EROFS
	// in the VFS and the tmpfs upper stays empty, so there is never anything to checkpoint.
	var ovFlags uintptr
	if access.ReadOnly {
		ovFlags = unix.MS_RDONLY
	}
	err = unix.Mount("overlay", mountDir, "overlay", ovFlags, baseOvOpts+",redirect_dir=off,metacopy=off")
	if errors.Is(err, unix.EINVAL) {
		err = unix.Mount("overlay", mountDir, "overlay", ovFlags, baseOvOpts+",redirect_dir=off")
	}
	if err != nil {
		_ = roSess.Close()
		if onTmpfs {
			_ = unix.Unmount(ovState, unix.MNT_DETACH)
		}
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

// ovItem is one path of a collect: a delete, or a file or symlink to report, read from the upper layer or (lower) from
// the lower one at sourceRel (a redirected directory's contents).
type ovItem struct {
	rel       string
	del       bool
	info      fs.FileInfo
	lower     bool
	sourceRel string
}

// ovScanLocked walks the upper layer and works out, against the baseline, every path a collect has to consider, in
// path order. scanStart is when it started (statcache.go).
func (s *MountSession) ovScanLocked() (items []ovItem, scanStart time.Time, err error) {
	upperFiles := make(map[string]fs.FileInfo)
	upperDirs := make(map[string]struct{})
	whiteouts := make(map[string]struct{})
	opaqueDirs := make(map[string]struct{})
	dirLowerMap := make(map[string]string)
	redirectedDirs := make(map[string]string)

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
			if rel == ".git" || strings.HasPrefix(rel, ".git/") {
				if d.IsDir() {
					return fs.SkipDir
				}
				return nil
			}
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
				redir, hasRedir := root.OverlayRedirect(rel)
				if !hasRedir && s.ovInspect != nil && s.ovInspect.redirectDir != nil {
					redir, hasRedir = s.ovInspect.redirectDir(rel)
				}
				if hasRedir {
					var resolved string
					if strings.HasPrefix(redir, "/") {
						resolved = strings.Trim(path.Clean(redir), "/")
					} else {
						parent := path.Dir(rel)
						lowerParent := ""
						if parent != "." && parent != "/" {
							if lp, ok := dirLowerMap[parent]; ok {
								lowerParent = lp
							} else {
								lowerParent = parent
							}
						}
						resolved = strings.Trim(path.Clean(path.Join(lowerParent, redir)), "/")
					}
					if resolved != "" && resolved != "." && fs.ValidPath(resolved) {
						dirLowerMap[rel] = resolved
						redirectedDirs[rel] = resolved
					}
				} else if !isOpq {
					parent := path.Dir(rel)
					if lp, ok := dirLowerMap[parent]; ok {
						dirLowerMap[rel] = path.Join(lp, path.Base(rel))
					}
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

	// Defense-in-depth for OverlayFS redirect_dir: if any upper directory carries a redirect xattr
	// (e.g., on a kernel that ignored redirect_dir=off), project the redirected lower subtree under
	// the renamed path so committed contents are preserved instead of deleted.
	type redirectedFile struct {
		lowerRel string
		info     fs.FileInfo
	}
	redirectedFiles := make(map[string]redirectedFile)
	var lowerRoot *safepath.Root
	if len(redirectedDirs) > 0 {
		if s.lowerDir == "" {
			return nil, time.Time{}, fmt.Errorf("overlay redirect_dir detected without lowerdir")
		}
		lowerRoot, err = safepath.OpenRoot(s.lowerDir)
		if err != nil {
			return nil, time.Time{}, fmt.Errorf("open lowerdir for overlay redirect: %w", err)
		}
		defer lowerRoot.Close()

		redirKeys := make([]string, 0, len(redirectedDirs))
		for k := range redirectedDirs {
			redirKeys = append(redirKeys, k)
		}
		sort.Strings(redirKeys)

		for _, upperDirRel := range redirKeys {
			lowerDirRel := redirectedDirs[upperDirRel]
			err = fs.WalkDir(lowerRoot, lowerDirRel, func(lowerRel string, d fs.DirEntry, walkErr error) error {
				if walkErr != nil {
					if isTransientUpperErr(walkErr) {
						return nil
					}
					return walkErr
				}
				if lowerRel == lowerDirRel {
					return nil
				}
				suffix := strings.TrimPrefix(lowerRel, lowerDirRel+"/")
				if suffix == lowerRel || suffix == "" {
					return nil
				}
				projected := upperDirRel + "/" + suffix
				if projected == ".git" || strings.HasPrefix(projected, ".git/") {
					if d.IsDir() {
						return fs.SkipDir
					}
					return nil
				}
				if d.IsDir() {
					if _, isWh := whiteouts[projected]; isWh {
						return fs.SkipDir
					}
					if _, isOpq := opaqueDirs[projected]; isOpq {
						return fs.SkipDir
					}
					if _, isFile := upperFiles[projected]; isFile {
						return fs.SkipDir
					}
					if _, hasOwnRedir := redirectedDirs[projected]; hasOwnRedir {
						return fs.SkipDir
					}
					return nil
				}
				if _, existsUpper := upperFiles[projected]; existsUpper {
					return nil
				}
				if _, isDir := upperDirs[projected]; isDir {
					return nil
				}
				if _, isWh := whiteouts[projected]; isWh {
					return nil
				}
				info, err := d.Info()
				if err != nil {
					if isTransientUpperErr(err) {
						return nil
					}
					return err
				}
				if info.Mode()&os.ModeSymlink != 0 || info.Mode().IsRegular() {
					redirectedFiles[projected] = redirectedFile{lowerRel: lowerRel, info: info}
				}
				return nil
			})
			if err != nil {
				return nil, time.Time{}, fmt.Errorf("walk redirected lower %s -> %s: %w", upperDirRel, lowerDirRel, err)
			}
		}
	}

	// Determine all baseline paths that have been deleted via:
	//  1. Direct or ancestor whiteout char(0,0) (e.g. `rm lowerfile` or `rm -rf lowerdir`),
	//  2. Ancestor opaque directory (e.g. `rm -rf d && mkdir d`) when not recreated in upper or redirected,
	//  3. File/dir type replacement (directory replacing baseline file, or file replacing dir),
	//  4. Upper-only file deleted without a whiteout (created after mount, committed, then unlinked).
	deletePaths := make(map[string]struct{})
	for k := range s.ovBaseline {
		_, existsInUpper := upperFiles[k]
		_, existsInRedirect := redirectedFiles[k]
		existsInMerged := existsInUpper || existsInRedirect
		if _, isWh := whiteouts[k]; isWh {
			deletePaths[k] = struct{}{}
			continue
		}
		if _, isDir := upperDirs[k]; isDir {
			deletePaths[k] = struct{}{}
			continue
		}
		if !existsInMerged {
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
			if _, isOpq := opaqueDirs[anc]; isOpq && !existsInMerged {
				deletePaths[k] = struct{}{}
				break
			}
			if _, isFile := upperFiles[anc]; isFile {
				deletePaths[k] = struct{}{}
				break
			}
		}
	}

	items = make([]ovItem, 0, len(deletePaths)+len(upperFiles)+len(redirectedFiles))
	for rel := range deletePaths {
		items = append(items, ovItem{rel: rel, del: true})
	}
	for rel, info := range upperFiles {
		items = append(items, ovItem{rel: rel, info: info, sourceRel: rel})
	}
	for rel, rf := range redirectedFiles {
		items = append(items, ovItem{rel: rel, info: rf.info, lower: true, sourceRel: rf.lowerRel})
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
	var lowerRoot *safepath.Root
	for _, it := range items {
		if it.lower && lowerRoot == nil {
			if lowerRoot, err = safepath.OpenRoot(s.lowerDir); err != nil {
				return nil, fmt.Errorf("open lowerdir for overlay redirect: %w", err)
			}
			defer lowerRoot.Close()
		}
	}

	res := &CollectResult{Delta: &WorkspaceDelta{}, DeltaID: newDeltaID()}
	pend := &pendingDelta{id: res.DeltaID}
	budget := chunkBudget{opts: opts}

	for _, it := range items {
		sourceRoot := root
		if it.lower {
			sourceRoot = lowerRoot
		}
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
			target, err := sourceRoot.Readlink(it.sourceRel)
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
			// Only upper files are cached: a file projected from a redirected lower dir has no stable stat here.
			walkStat, statOK := statKeyOf(it.info)
			statOK = statOK && !it.lower
			if statOK && s.ovStatHitLocked(rel, walkStat) {
				continue // unchanged since its bytes were known to match the baseline
			}
			data, readInfo, err := sourceRoot.ReadFileLimit(it.sourceRel, MaxDeltaFileBytes)
			if err != nil {
				if isTransientUpperErr(err) {
					continue
				}
				if errors.Is(err, safepath.ErrFileTooLarge) {
					// One file over the limit never fails the checkpoint: it is reported, stays dirty, and the rest commits.
					res.Delta.Skipped = append(res.Delta.Skipped, SkippedFile{Path: rel, Size: it.info.Size()})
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
