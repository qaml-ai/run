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

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/safepath"

	"golang.org/x/sys/unix"
)

// overlayInspect allows unit tests to simulate overlayfs whiteouts and opaque dirs without CAP_MKNOD.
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
//     mounts Read-Only Lazy FUSE as lowerdir + tmpfs upperdir + native kernel overlayfs at mountDir!
//     This matches production EC2 camelfs and gives 100% native RAM write speed (~45ms vs ~415ms for writable FUSE).
//   - On unprivileged hosts (e.g. local Linux dev UID 1000 without CAP_SYS_ADMIN):
//     falls back to single-layer unprivileged CowFuse via fusermount3.
func MountBest(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string) (*MountSession, error) {
	return mountBest(ctx, manifest, fetcher, stateDir, mountDir, nil)
}

// MountBestOwned gives workspace files to the tenant without granting daemon privileges.
func MountBestOwned(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string, owner FileOwner) (*MountSession, error) {
	return mountBest(ctx, manifest, fetcher, stateDir, mountDir, &owner)
}

func mountBest(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string, owner *FileOwner) (*MountSession, error) {
	if os.Geteuid() == 0 {
		sess, err := mountOverlay(ctx, manifest, fetcher, stateDir, mountDir, owner)
		if err == nil {
			return sess, nil
		}
	}
	// Unprivileged fallback (local dev without CAP_SYS_ADMIN): use direct I/O (CacheTTLSec=0)
	// so out-of-band ApplyOps mutations from Worker file tools are immediately visible to bash.
	return MountWithConfig(ctx, manifest, fetcher, stateDir, mountDir, MountConfig{
		WritebackCache: false,
		CacheTTLSec:    0,
		Owner:          owner,
	})
}

// MountOverlay mounts Read-Only Lazy FUSE at stateDir/lower, a RAM tmpfs at stateDir/ovstate
// (holding upper/ and work/), and native kernel overlayfs at mountDir.
func MountOverlay(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string) (*MountSession, error) {
	return mountOverlay(ctx, manifest, fetcher, stateDir, mountDir, nil)
}

func mountOverlay(ctx context.Context, manifest []TreeEntry, fetcher BlobFetcher, stateDir, mountDir string, owner *FileOwner) (*MountSession, error) {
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

	ovOpts := fmt.Sprintf("lowerdir=%s,upperdir=%s,workdir=%s", lowerDir, upperDir, workDir)
	if err := unix.Mount("overlay", mountDir, "overlay", 0, ovOpts); err != nil {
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
	if !s.overlayMode {
		return s.Server.CollectDeltaChunk(opts)
	}
	s.ovMu.Lock()
	defer s.ovMu.Unlock()

	upperFiles := make(map[string]fs.FileInfo)
	upperDirs := make(map[string]struct{})
	whiteouts := make(map[string]struct{})
	opaqueDirs := make(map[string]struct{})

	root, err := safepath.OpenRoot(s.UpperDir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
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
				return nil
			}

			if info.Mode()&os.ModeSymlink != 0 || info.Mode().IsRegular() {
				upperFiles[rel] = info
			}
			return nil
		})
		if err != nil {
			return nil, err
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

	type deltaItem struct {
		rel  string
		del  bool
		info fs.FileInfo
	}
	items := make([]deltaItem, 0, len(deletePaths)+len(upperFiles))
	for rel := range deletePaths {
		items = append(items, deltaItem{rel: rel, del: true})
	}
	for rel, info := range upperFiles {
		items = append(items, deltaItem{rel: rel, info: info})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].rel < items[j].rel })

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
			budget.add(0)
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
				budget.add(int64(len(target)))
				res.NextAfterPath = rel
			}
			continue
		}

		if mode.IsRegular() {
			data, _, err := root.ReadFileLimit(rel, MaxDeltaFileBytes)
			if err != nil {
				if isTransientUpperErr(err) {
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
			if prev, ok := s.ovBaseline[rel]; !ok || prev != sig {
				res.Delta.Puts = append(res.Delta.Puts, DeltaPut{
					Path: rel,
					Mode: fullMode,
					Data: data,
				})
				pend.updates = append(pend.updates, baselineUpdate{path: rel, sig: sig, seq: s.ovSeq[rel]})
				budget.add(int64(len(data)))
				res.NextAfterPath = rel
			}
		}
	}
	if res.Delta.Deletes == nil {
		res.Delta.Deletes = []string{}
	}
	s.ovPending.add(pend)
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
	for _, u := range pend.updates {
		if s.ovSeq[u.path] != u.seq {
			continue
		}
		if u.del {
			delete(s.ovBaseline, u.path)
		} else {
			s.ovBaseline[u.path] = u.sig
		}
	}
	return nil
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

func (s *MountSession) ovTouchLocked(rel string) {
	s.ovSeqCounter++
	s.ovSeq[rel] = s.ovSeqCounter
}

// ApplyOps applies Worker API writes/deletes/moves directly into the live mounted workspace
// and updates the baseline so CollectDelta does not double-commit them.
func (s *MountSession) ApplyOps(ops []LiveOp) error {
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
