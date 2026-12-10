package main

// Root users (root-in-userns): tenant commands in every dedicated Cloudflare container run as root of their own user
// namespace, with uids and gids 0-4294867294 (Docker's range but for its last 100000 ids), in a root filesystem of
// their own. The threat model is in
// v2/docs/CAMELFS_SECURITY.md ("Root users").
//
// The mapping (inside -> kernel id):
//
//	0          -> 1000            the tenant's uid today: the workspace's files belong to root inside
//	1..4294867294 -> 100001..4294967294  ids that own nothing outside the namespace (4294967295 is no id)
//
// Nothing the daemon owns is mapped: uid/gid 0 outside is the overflow id (65534) inside, so the tenant's root has
// no capability over the daemon's processes, memory, files or mounts. Its capabilities hold only in its own user
// namespace, which is what an unprivileged `unshare -Ur` already gives every tenant today.
//
// The root filesystem: a directory on the container's disk (owned by the tenant's root) whose top-level directories
// are overlays. Each lower layer is an idmapped, read-only clone of the image's directory (on-disk uid 0 reads as
// root inside; the image's files never change); each upper layer is a directory beside it on the container's disk.
// /proc, /sys and /dev are the container's (recursive binds). /tmp is an overlay over a read-only, nosuid, nodev,
// non-idmapped clone of the image's /tmp (so files an environment build wrote as uid 1000 read as root inside while
// real uid 0 files stay unmapped; when /tmp is a separate mount or holds the daemon's data directory it falls back to
// a new empty directory). /run is a new tmpfs. The daemon's data directory is masked by an empty tmpfs that holds only
// this VM's workspace, cache and home. The tenant shell enters it with pivot_root in a mount namespace of its own
// (sandboxInitMain), so the daemon's view of the container is not reachable from it. Nothing outside /workspace is
// checkpointed, as before.

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	// rootUsersTenantUID is the kernel uid (and gid) of root inside: the tenant uid of a plain VM.
	rootUsersTenantUID = 1000
	// rootUsersSubBase + n is the kernel id of uid n inside (1 <= n < rootUsersIDs).
	rootUsersSubBase = 100000
	// rootUsersIDs: uids 0-4294867294 inside, every kernel id from rootUsersSubBase+1 up to the last valid one
	// (4294967294). Programs pick ids anywhere in Docker's 32-bit range (rewardkit and useradd from 10000 up, a
	// Terminal-Bench verifier 10000 + randbelow(10^9)); a chown or setresuid to an id outside the map is EINVAL.
	// The kernel ids go up to 4294967294, so SysProcIDMap.Size, isTenantUID's int and suspend.go's strconv.Atoi
	// assume a 64-bit int (amd64, arm64: what the container runs); on a 32-bit build the map's Size does not compile.
	rootUsersIDs = 1<<32 - 1 - rootUsersSubBase

	sandboxInitArg = "__sandbox-init"
	usernsHoldArg  = "__userns-hold"
)

// selfExe is the daemon binary, re-executed for the helpers above. It is a static Go binary from the trusted image
// layer, never a program the tenant can change (tests point it at the test binary).
var selfExe = "/proc/self/exe"

func rootUsersIDMaps() []syscall.SysProcIDMap {
	return []syscall.SysProcIDMap{
		{ContainerID: 0, HostID: rootUsersTenantUID, Size: 1},
		{ContainerID: 1, HostID: rootUsersSubBase + 1, Size: rootUsersIDs - 1},
	}
}

// isTenantUID reports whether a kernel uid is the tenant's: uid 1000, or one of the root users' mapped ids.
func isTenantUID(uid int) bool {
	return uid == rootUsersTenantUID || (uid > rootUsersSubBase && uid < rootUsersSubBase+rootUsersIDs)
}

// mapToRootUsers is the kernel id an on-disk id of the image reads as inside (through the idmapped lower layers).
func mapToRootUsers(id uint32) (uint32, bool) {
	switch {
	case id == 0:
		return rootUsersTenantUID, true
	case id < rootUsersIDs:
		return rootUsersSubBase + id, true
	}
	return 0, false
}

// runRootUsersHelper handles the two helper modes of the daemon binary. It runs before anything else in main.
func runRootUsersHelper(args []string) (handled bool, code int) {
	if len(args) == 0 {
		return false, 0
	}
	switch args[0] {
	case usernsHoldArg:
		// Holds a user namespace with the mapping open until the daemon closes stdin.
		_, _ = io.Copy(io.Discard, os.Stdin)
		return true, 0
	case sandboxInitArg:
		// Until pivot_root the helper still sees the container's root. A leftover tenant process has the same kernel
		// uid; non-dumpable, it cannot open /proc/<helper>/root or ptrace it (the exec of the tenant program resets
		// this). The daemon also stops every tenant process while a helper starts (freezeTenantProcesses).
		_ = unix.Prctl(unix.PR_SET_DUMPABLE, 0, 0, 0, 0)
		err := sandboxInitMain(args[1:])
		fmt.Fprintf(os.Stderr, "camelfs sandbox: %v\n", err)
		return true, 126
	}
	return false, 0
}

// sandboxInitMain runs as root of the new user namespace, in a mount namespace it owns (a copy of the daemon's, with
// every mount locked to its parent). It switches to the prepared root, drops the old one, and execs the tenant
// program. It returns only on failure.
func sandboxInitMain(args []string) error {
	if len(args) < 2 {
		return errors.New("usage: __sandbox-init <root> <program> [args...]")
	}
	root, argv := args[0], args[1:]
	if err := unix.Mount("", "/", "", unix.MS_REC|unix.MS_PRIVATE, ""); err != nil {
		return fmt.Errorf("make mounts private: %w", err)
	}
	// pivot_root refuses a locked mount as the new root; a bind made here is not locked (its children stay locked
	// to it, so nothing under them can be uncovered).
	if err := unix.Mount(root, root, "", unix.MS_BIND|unix.MS_REC, ""); err != nil {
		return fmt.Errorf("bind root: %w", err)
	}
	if err := unix.Chdir(root); err != nil {
		return fmt.Errorf("enter root: %w", err)
	}
	if err := unix.PivotRoot(".", "."); err != nil {
		return fmt.Errorf("pivot_root: %w", err)
	}
	// The old root is stacked under the new one at "/": detach it and everything the daemon had mounted.
	if err := unix.Unmount(".", unix.MNT_DETACH); err != nil {
		return fmt.Errorf("detach old root: %w", err)
	}
	if err := unix.Chdir("/"); err != nil {
		return err
	}
	runtime.LockOSThread()
	// Inherited from the daemon's forking thread already; set again so this never depends on it.
	if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil {
		return fmt.Errorf("no_new_privs: %w", err)
	}
	path, err := exec.LookPath(argv[0])
	if err != nil {
		return err
	}
	return syscall.Exec(path, argv, os.Environ())
}

// sandboxRoot is one VM's root filesystem for root users.
type sandboxRoot struct {
	dir  string // <baseDir>/sbx, root-only
	root string // <dir>/root: the tenant's "/"
	// lowers are the idmapped clones, unmounted after root.
	lowers []string
}

// configureRootUsersCommand makes cmd (configured by configureTenant*) start the tenant program as root of a new
// user namespace inside s. Start it with startTenantCommand (no_new_privs).
func (s *sandboxRoot) configureCommand(cmd *exec.Cmd) {
	program := append([]string(nil), cmd.Args...)
	if len(program) > 0 && program[0] == "bash" {
		program[0] = "/bin/bash" // not resolved through the tenant's PATH
	}
	argv := append([]string{selfExe, sandboxInitArg, s.root}, program...)
	cmd.Path = selfExe
	cmd.Args = argv
	cmd.Env = rootUsersEnv(cmd.Env)
	cmd.Err = nil
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid:    true,
		Cloneflags: syscall.CLONE_NEWUSER | syscall.CLONE_NEWNS,
		// Root inside, with no supplementary groups: the daemon's group 0 must not reach the tenant.
		Credential:                 &syscall.Credential{Uid: 0, Gid: 0, Groups: []uint32{}},
		UidMappings:                rootUsersIDMaps(),
		GidMappings:                rootUsersIDMaps(),
		GidMappingsEnableSetgroups: true, // useradd, su and initgroups need setgroups inside
	}
}

// openRootUsersNamespace returns a user namespace with the root users' mapping, for idmapping the lower layers.
func openRootUsersNamespace() (*os.File, error) {
	cmd := exec.Command(selfExe, usernsHoldArg)
	cmd.Env = []string{}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Cloneflags:  syscall.CLONE_NEWUSER,
		UidMappings: rootUsersIDMaps(),
		GidMappings: rootUsersIDMaps(),
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start user namespace holder: %w", err)
	}
	ns, err := os.Open(fmt.Sprintf("/proc/%d/ns/user", cmd.Process.Pid))
	_ = stdin.Close()
	_ = cmd.Wait()
	if err != nil {
		return nil, fmt.Errorf("open user namespace: %w", err)
	}
	return ns, nil
}

// idmappedClone attaches a read-only clone of src (not its submounts) at dst, with on-disk ids read through userns.
func idmappedClone(src, dst string, userns *os.File) error {
	fd, err := unix.OpenTree(unix.AT_FDCWD, src, unix.OPEN_TREE_CLONE|unix.OPEN_TREE_CLOEXEC)
	if err != nil {
		return fmt.Errorf("open_tree %s: %w", src, err)
	}
	defer unix.Close(fd)
	attr := &unix.MountAttr{
		Attr_set:  unix.MOUNT_ATTR_IDMAP | unix.MOUNT_ATTR_RDONLY | unix.MOUNT_ATTR_NOSUID | unix.MOUNT_ATTR_NODEV,
		Userns_fd: uint64(userns.Fd()),
	}
	if err := unix.MountSetattr(fd, "", unix.AT_EMPTY_PATH, attr); err != nil {
		return fmt.Errorf("idmap %s: %w", src, err)
	}
	if err := unix.MoveMount(fd, "", unix.AT_FDCWD, dst, unix.MOVE_MOUNT_F_EMPTY_PATH); err != nil {
		return fmt.Errorf("attach %s: %w", dst, err)
	}
	return nil
}

// readOnlyClone attaches a read-only, nosuid, nodev clone of src (not its submounts) at dst, without idmapping:
// real uid 0 on disk stays unmapped (65534) inside the user namespace, while uid 1000 (files an environment build
// wrote as the tenant) reads as root inside.
func readOnlyClone(src, dst string) error {
	fd, err := unix.OpenTree(unix.AT_FDCWD, src, unix.OPEN_TREE_CLONE|unix.OPEN_TREE_CLOEXEC)
	if err != nil {
		return fmt.Errorf("open_tree %s: %w", src, err)
	}
	defer unix.Close(fd)
	attr := &unix.MountAttr{
		Attr_set: unix.MOUNT_ATTR_RDONLY | unix.MOUNT_ATTR_NOSUID | unix.MOUNT_ATTR_NODEV,
	}
	if err := unix.MountSetattr(fd, "", unix.AT_EMPTY_PATH, attr); err != nil {
		return fmt.Errorf("mount_setattr %s: %w", src, err)
	}
	if err := unix.MoveMount(fd, "", unix.AT_FDCWD, dst, unix.MOVE_MOUNT_F_EMPTY_PATH); err != nil {
		return fmt.Errorf("attach %s: %w", dst, err)
	}
	return nil
}

// chownLikeImage gives path the owner and mode src has inside (an overlay's root directory takes its upper's).
func chownLikeImage(path string, src fs.FileInfo) error {
	st, ok := src.Sys().(*syscall.Stat_t)
	if !ok {
		return nil
	}
	uid, uok := mapToRootUsers(st.Uid)
	gid, gok := mapToRootUsers(st.Gid)
	if uok && gok {
		if err := os.Lchown(path, int(uid), int(gid)); err != nil {
			return err
		}
	}
	if src.Mode()&fs.ModeSymlink != 0 {
		return nil
	}
	return os.Chmod(path, src.Mode().Perm()|src.Mode()&(fs.ModeSticky|fs.ModeSetgid))
}

// sandboxOverlayDirs are the only top-level image directories the tenant's root sees through idmapped overlays,
// and only while they are on the root filesystem's own mount (a directory with a filesystem of its own, such as the
// platform's /run tmpfs, is never cloned: security review C1, 2026-12-08, where the idmapped /run exposed the runtime's
// OCI config with the container's start environment). Everything else at the top level (lost+found, a directory the
// image or platform adds later) is left out. /run is a new tmpfs; /tmp overlays a non-idmapped read-only clone of the
// image's /tmp (or falls back to a new empty directory); /proc, /sys and /dev are bound.
var sandboxOverlayDirs = map[string]bool{
	"usr": true, "etc": true, "var": true, "opt": true, "home": true, "srv": true, "root": true, "media": true,
	"mnt": true, "boot": true, "bin": true, "sbin": true, "lib": true, "lib32": true, "lib64": true, "libx32": true,
}

// sameMount reports whether path is on the same mount as root (statx mount IDs).
func sameMount(path, root string) (bool, error) {
	var a, b unix.Statx_t
	if err := unix.Statx(unix.AT_FDCWD, path, unix.AT_SYMLINK_NOFOLLOW, unix.STATX_MNT_ID, &a); err != nil {
		return false, err
	}
	if err := unix.Statx(unix.AT_FDCWD, root, unix.AT_SYMLINK_NOFOLLOW, unix.STATX_MNT_ID, &b); err != nil {
		return false, err
	}
	if a.Mask&unix.STATX_MNT_ID == 0 || b.Mask&unix.STATX_MNT_ID == 0 {
		return false, errors.New("statx: no mount id")
	}
	return a.Mnt_id == b.Mnt_id, nil
}

// The container's pseudo filesystems, bound recursively as they are. Files there owned by uid 0 are unmapped inside
// (the overflow id), so the tenant's root gets no access a uid-1000 process did not have.
var sandboxSystemDirs = map[string]bool{"proc": true, "sys": true, "dev": true}

// prepareSandboxRoot builds the root filesystem of a root-users VM under baseDir/sbx. dataDir is the daemon's data
// directory (masked); keep are this VM's own paths under it that the tenant uses (workspace, cache, home), bound at
// the same paths. imageRoot is "/" in production.
func prepareSandboxRoot(imageRoot, baseDir, dataDir string, keep []string) (s *sandboxRoot, err error) {
	s = &sandboxRoot{dir: filepath.Join(baseDir, "sbx")}
	s.root = filepath.Join(s.dir, "root")
	defer func() {
		if err != nil {
			if cerr := s.Close(); cerr != nil {
				err = fmt.Errorf("%w (cleanup: %v)", err, cerr)
			}
		}
	}()
	// sbx is searchable (not listable): sandboxInitMain, already root of the user namespace where the daemon's uid 0
	// is unmapped, reaches sbx/root through it. The layers stay root-only.
	if err := os.Mkdir(s.dir, 0o711); err != nil {
		return s, err
	}
	if err := os.Chmod(s.dir, 0o711); err != nil {
		return s, err
	}
	for _, d := range []string{filepath.Join(s.dir, "lower"), filepath.Join(s.dir, "upper"), filepath.Join(s.dir, "work")} {
		if err := os.Mkdir(d, 0o700); err != nil {
			return s, err
		}
	}
	if err := os.Mkdir(s.root, 0o755); err != nil {
		return s, err
	}
	// The root is a mount of its own so Close detaches everything under it at once.
	if err := unix.Mount(s.root, s.root, "", unix.MS_BIND, ""); err != nil {
		return s, fmt.Errorf("bind sandbox root: %w", err)
	}
	if err := unix.Mount("", s.root, "", unix.MS_PRIVATE, ""); err != nil {
		return s, fmt.Errorf("make sandbox root private: %w", err)
	}
	rootInfo, err := os.Lstat(imageRoot)
	if err != nil {
		return s, err
	}
	if err := chownLikeImage(s.root, rootInfo); err != nil {
		return s, err
	}
	userns, err := openRootUsersNamespace()
	if err != nil {
		return s, err
	}
	defer userns.Close()

	entries, err := os.ReadDir(imageRoot)
	if err != nil {
		return s, err
	}
	for _, e := range entries {
		name := e.Name()
		src, dst := filepath.Join(imageRoot, name), filepath.Join(s.root, name)
		info, err := os.Lstat(src)
		if err != nil {
			return s, err
		}
		switch {
		case info.Mode()&fs.ModeSymlink != 0:
			target, err := os.Readlink(src)
			if err != nil {
				return s, err
			}
			if err := os.Symlink(target, dst); err != nil {
				return s, err
			}
			if err := chownLikeImage(dst, info); err != nil {
				return s, err
			}
		case !info.IsDir():
			// A top-level file (/.dockerenv): not part of the tenant's root.
		case sandboxSystemDirs[name]:
			if err := os.Mkdir(dst, 0o755); err != nil {
				return s, err
			}
			if err := unix.Mount(src, dst, "", unix.MS_BIND|unix.MS_REC, ""); err != nil {
				return s, fmt.Errorf("bind %s: %w", src, err)
			}
		case name == "tmp":
			// Overlay the image's /tmp with a non-idmapped read-only lower layer when it is on the root filesystem's
			// own mount and does not hold the daemon's data directory or this sandbox's layers (which would overlap
			// overlayfs upperdir/workdir with lowerdir). Otherwise fall back to a new, empty 01777 /tmp.
			if err := s.prepareTmp(src, dst, imageRoot, dataDir); err != nil {
				return s, err
			}
		case name == "run":
			// Never the container's /run (the platform's tmpfs: the runtime's state and the container's start
			// environment): a new tmpfs owned by root inside, with /run/lock.
			if err := s.freshRun(dst); err != nil {
				return s, err
			}
		case sandboxOverlayDirs[name]:
			same, err := sameMount(src, imageRoot)
			if err != nil {
				return s, err
			}
			if !same {
				// Another filesystem mounted over an image directory: not the image's, never cloned.
				continue
			}
			if err := s.overlay(name, src, dst, info, userns); err != nil {
				return s, err
			}
		default:
			// Not an image directory the tenant needs (lost+found, ...): left out.
		}
	}
	if err := s.bindContainerMounts(imageRoot, dataDir); err != nil {
		return s, err
	}
	// The daemon's data directory: an empty tmpfs with only this VM's own paths in it.
	masked := filepath.Join(s.root, dataDir)
	if err := os.MkdirAll(masked, 0o711); err != nil {
		return s, err
	}
	if err := unix.Mount("tmpfs", masked, "tmpfs", unix.MS_NOSUID|unix.MS_NODEV|unix.MS_NOEXEC, "mode=0711,size=1m"); err != nil {
		return s, fmt.Errorf("mask data directory: %w", err)
	}
	for _, p := range keep {
		if p == "" {
			continue
		}
		dst := filepath.Join(s.root, p)
		if err := os.MkdirAll(dst, 0o711); err != nil {
			return s, err
		}
		if err := unix.Mount(p, dst, "", unix.MS_BIND|unix.MS_REC, ""); err != nil {
			return s, fmt.Errorf("bind %s: %w", p, err)
		}
		if err := setNosuidNodev(dst); err != nil {
			return s, err
		}
	}
	return s, nil
}

func (s *sandboxRoot) overlay(name, src, dst string, info fs.FileInfo, userns *os.File) error {
	lower := filepath.Join(s.dir, "lower", name)
	upper := filepath.Join(s.dir, "upper", name)
	work := filepath.Join(s.dir, "work", name)
	for _, d := range []string{lower, upper, work, dst} {
		if err := os.Mkdir(d, 0o755); err != nil {
			return err
		}
	}
	if err := idmappedClone(src, lower, userns); err != nil {
		return err
	}
	s.lowers = append(s.lowers, lower)
	if err := chownLikeImage(upper, info); err != nil {
		return err
	}
	opts := "lowerdir=" + lower + ",upperdir=" + upper + ",workdir=" + work
	if err := unix.Mount("overlay", dst, "overlay", unix.MS_NOSUID|unix.MS_NODEV, opts); err != nil {
		return fmt.Errorf("overlay %s: %w", src, err)
	}
	return nil
}

// overlapsTmpLower reports whether dataDir or sbxDir lies inside src (/tmp), which would both expose the daemon's
// data directory inside /tmp's lower layer and make overlayfs reject upperdir/workdir overlapping lowerdir.
func overlapsTmpLower(src, dataDir, sbxDir string) bool {
	src = filepath.Clean(src)
	if dataDir != "" && under(filepath.Clean(dataDir), src) {
		return true
	}
	if sbxDir != "" && under(filepath.Clean(sbxDir), src) {
		return true
	}
	return false
}

// prepareTmp mounts a non-idmapped overlay over src (/tmp) when it is on the same mount as imageRoot and does not
// contain dataDir or s.dir; otherwise it creates a fresh empty 01777 directory owned by root inside.
func (s *sandboxRoot) prepareTmp(src, dst, imageRoot, dataDir string) error {
	if overlapsTmpLower(src, dataDir, s.dir) {
		return freshTmp(dst)
	}
	same, err := sameMount(src, imageRoot)
	if err != nil {
		return err
	}
	if !same {
		return freshTmp(dst)
	}
	return s.overlayTmp(src, dst)
}

// freshTmp makes a new, empty 01777 /tmp on the container's disk, owned by root inside.
func freshTmp(dst string) error {
	if err := os.Mkdir(dst, 0o755); err != nil {
		return err
	}
	if err := os.Lchown(dst, rootUsersTenantUID, rootUsersTenantUID); err != nil {
		return err
	}
	return os.Chmod(dst, 0o777|fs.ModeSticky)
}

// overlayTmp mounts a per-VM overlay at dst (/tmp) over a read-only, nosuid, nodev, non-idmapped clone of src.
// Environment build steps run as uid 1000, which maps directly to root inside without idmapping, so files the build
// placed in /tmp read as root and can be modified or removed in the VM's upper layer. Real uid 0 files remain
// unmapped (65534) so root-only files stay unreadable. The upper directory is owned by rootUsersTenantUID with mode
// 01777 so root inside owns /tmp and can clean up files created by unprivileged worker uids.
func (s *sandboxRoot) overlayTmp(src, dst string) error {
	lower := filepath.Join(s.dir, "lower", "tmp")
	upper := filepath.Join(s.dir, "upper", "tmp")
	work := filepath.Join(s.dir, "work", "tmp")
	for _, d := range []string{lower, upper, work, dst} {
		if err := os.Mkdir(d, 0o755); err != nil {
			return err
		}
	}
	if err := readOnlyClone(src, lower); err != nil {
		return err
	}
	s.lowers = append(s.lowers, lower)
	if err := os.Lchown(upper, rootUsersTenantUID, rootUsersTenantUID); err != nil {
		return err
	}
	if err := os.Chmod(upper, 0o777|fs.ModeSticky); err != nil {
		return err
	}
	opts := "lowerdir=" + lower + ",upperdir=" + upper + ",workdir=" + work
	if err := unix.Mount("overlay", dst, "overlay", unix.MS_NOSUID|unix.MS_NODEV, opts); err != nil {
		return fmt.Errorf("overlay %s: %w", src, err)
	}
	return nil
}

// shouldBindContainerFileMount reports whether a container file mount at mp should be bound read-only into the
// sandbox root. Only file mounts inside allowlisted image directories (such as /etc/resolv.conf, /etc/hosts,
// /etc/hostname) qualify: never /run (the platform runtime's tmpfs), /tmp, pseudo filesystems, the daemon's data
// directory, or any non-allowlisted top-level path.
func shouldBindContainerFileMount(mp, dataDir string) bool {
	if mp == "" || mp == "/" || under(mp, dataDir) {
		return false
	}
	return sandboxOverlayDirs[topComponent(mp)]
}

// bindContainerMounts binds the platform's file mounts (/etc/resolv.conf, /etc/hosts, /etc/hostname) over the
// overlays, read-only. The pseudo filesystems are already there, /run is a new tmpfs, /tmp is overlaid (or new),
// and the data directory is masked.
func (s *sandboxRoot) bindContainerMounts(imageRoot, dataDir string) error {
	if imageRoot != "/" {
		return nil // tests: a directory, not the container's root
	}
	points, err := mountPoints("/proc/self/mountinfo")
	if err != nil {
		return err
	}
	for _, mp := range points {
		if !shouldBindContainerFileMount(mp, dataDir) {
			continue
		}
		info, err := os.Stat(mp)
		if err != nil || info.IsDir() {
			// Directory mounts are never carried over: /run is a fresh tmpfs, and only allowlisted directories on /
			// are overlaid.
			continue
		}
		dst := filepath.Join(s.root, mp)
		if _, err := os.Lstat(dst); errors.Is(err, fs.ErrNotExist) {
			if err = os.MkdirAll(filepath.Dir(dst), 0o755); err == nil {
				err = os.WriteFile(dst, nil, 0o644)
			}
			if err != nil {
				return err
			}
		}
		if err := unix.Mount(mp, dst, "", unix.MS_BIND, ""); err != nil {
			return fmt.Errorf("bind %s: %w", mp, err)
		}
		if err := unix.Mount("", dst, "", unix.MS_BIND|unix.MS_REMOUNT|unix.MS_RDONLY|unix.MS_NOSUID|unix.MS_NODEV, ""); err != nil {
			// Fail closed: never leave /etc/resolv.conf and the like bound writable over the overlay.
			return fmt.Errorf("make %s read-only: %w", mp, err)
		}
	}
	return nil
}

// Close detaches the sandbox root and its lower layers and removes its directory. It removes nothing while any of
// it is still mounted.
func (s *sandboxRoot) Close() error {
	if s == nil {
		return nil
	}
	var errs []error
	if err := unix.Unmount(s.root, unix.MNT_DETACH); err != nil && !errors.Is(err, unix.EINVAL) && !errors.Is(err, unix.ENOENT) {
		errs = append(errs, fmt.Errorf("detach %s: %w", s.root, err))
	}
	for i := len(s.lowers) - 1; i >= 0; i-- {
		if err := unix.Unmount(s.lowers[i], unix.MNT_DETACH); err != nil && !errors.Is(err, unix.EINVAL) {
			errs = append(errs, fmt.Errorf("detach %s: %w", s.lowers[i], err))
		}
	}
	if len(errs) == 0 {
		if points, err := mountPoints("/proc/self/mountinfo"); err != nil {
			errs = append(errs, err)
		} else {
			for _, mp := range points {
				if under(mp, s.dir) {
					errs = append(errs, fmt.Errorf("%s is still mounted", mp))
					break
				}
			}
		}
	}
	if len(errs) != 0 {
		return errors.Join(errs...)
	}
	return os.RemoveAll(s.dir)
}

// mountPoints lists the mount points of a mountinfo file, parents before children.
func mountPoints(path string) ([]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []string
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 5 {
			continue
		}
		out = append(out, unescapeMountinfo(fields[4]))
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	sort.SliceStable(out, func(i, j int) bool { return strings.Count(out[i], "/") < strings.Count(out[j], "/") })
	return out, nil
}

func unescapeMountinfo(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) {
			var v int
			if _, err := fmt.Sscanf(s[i+1:i+4], "%o", &v); err == nil {
				b.WriteByte(byte(v))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func topComponent(p string) string {
	p = strings.TrimPrefix(filepath.Clean(p), "/")
	if i := strings.IndexByte(p, '/'); i >= 0 {
		return p[:i]
	}
	return p
}

func under(p, dir string) bool {
	return p == dir || strings.HasPrefix(p, strings.TrimSuffix(dir, "/")+"/")
}

// homeIfScratch is the shell's HOME when it is a scratch directory beside the workspace ("" when HOME is the
// workspace itself).
func homeIfScratch(p *persistentShell, mountDir string) string {
	if p.home == mountDir {
		return ""
	}
	return p.home
}

// rootUsersEnv is the tenant environment for root: USER and LOGNAME root, and the sbin directories on PATH (useradd,
// groupadd, service daemons).
func rootUsersEnv(env []string) []string {
	out := make([]string, 0, len(env))
	for _, kv := range env {
		switch {
		case kv == "USER=node":
			kv = "USER=root"
		case kv == "LOGNAME=node":
			kv = "LOGNAME=root"
		case strings.HasPrefix(kv, "PATH="):
			path := strings.TrimPrefix(kv, "PATH=")
			for _, d := range []string{"/sbin", "/usr/sbin", "/usr/local/sbin"} {
				if !strings.Contains(":"+path+":", ":"+d+":") {
					path = d + ":" + path
				}
			}
			kv = "PATH=" + path
		}
		out = append(out, kv)
	}
	return out
}

// layoutTargets are the container paths of the current environment's layout (/app, /logs, /opt/venv, ...). A root
// users VM's root binds each at the same path, as it binds the workspace: the top-level ones are not image
// directories it shows, and an overlay over /opt would not carry a workspace-backed bind under it.
func layoutTargets(root string) []string {
	m := currentEnv()
	if m == nil || m.Layout == nil {
		return nil
	}
	var out []string
	for _, k := range layoutKeys(m.Layout) {
		out = append(out, layoutTarget(root, k))
	}
	return out
}

// freshRun mounts the tenant's /run: an empty tmpfs owned by root inside, with a sticky /run/lock.
func (s *sandboxRoot) freshRun(dst string) error {
	if err := os.Mkdir(dst, 0o755); err != nil {
		return err
	}
	opts := fmt.Sprintf("mode=0755,uid=%d,gid=%d,size=64m", rootUsersTenantUID, rootUsersTenantUID)
	if err := unix.Mount("tmpfs", dst, "tmpfs", unix.MS_NOSUID|unix.MS_NODEV, opts); err != nil {
		return fmt.Errorf("mount /run: %w", err)
	}
	lock := filepath.Join(dst, "lock")
	if err := os.Mkdir(lock, 0o755); err != nil {
		return err
	}
	if err := os.Chmod(lock, 0o777|os.ModeSticky); err != nil {
		return err
	}
	return os.Lchown(lock, rootUsersTenantUID, rootUsersTenantUID)
}

// setNosuidNodev adds nosuid and nodev to the mount at path and every mount under it, keeping their other flags
// (a read-only workspace stays read-only).
func setNosuidNodev(path string) error {
	attr := &unix.MountAttr{Attr_set: unix.MOUNT_ATTR_NOSUID | unix.MOUNT_ATTR_NODEV}
	if err := unix.MountSetattr(unix.AT_FDCWD, path, unix.AT_RECURSIVE, attr); err != nil {
		return fmt.Errorf("nosuid,nodev %s: %w", path, err)
	}
	return nil
}

// freezeTenantProcesses stops every running tenant process (all the uids isTenantUID covers) and returns a function
// that continues them. The daemon calls it around a root users helper's start, so no tenant process left from an
// earlier shell runs while the helper still sees the container's root (security review L3). Processes that were
// already stopped are left as they are.
func freezeTenantProcesses() (thaw func(), err error) {
	stopped := map[int]string{}
	thaw = func() {
		for pid, started := range stopped {
			if p, err := readTenantProcess(pid); err == nil && p.started == started {
				_ = syscall.Kill(pid, syscall.SIGCONT)
			}
		}
	}
	self := os.Getpid()
	for round := 0; round < 50; round++ {
		procs, err := tenantProcesses()
		if err != nil {
			thaw()
			return func() {}, err
		}
		added := false
		for _, p := range procs {
			if p.pid <= 1 || p.pid == self || !isTenantUID(p.uid) {
				continue
			}
			if _, ok := stopped[p.pid]; ok {
				continue
			}
			if processState(p.pid) == 'T' {
				continue // stopped by someone else (an operator pause): not ours to continue
			}
			if syscall.Kill(p.pid, syscall.SIGSTOP) == nil {
				stopped[p.pid] = p.started
				added = true
			}
		}
		if !added {
			return thaw, nil
		}
	}
	thaw()
	return func() {}, errors.New("tenant processes kept forking while stopping them")
}

func processState(pid int) byte {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return 0
	}
	end := strings.LastIndexByte(string(raw), ')')
	if end < 0 || end+2 >= len(raw) {
		return 0
	}
	return raw[end+2]
}

// waitExeced waits until pid has executed another program than this one (the helper reached the tenant program, past
// pivot_root) or exited, for at most timeout.
func waitExeced(pid int, timeout time.Duration) {
	self, _ := os.Readlink("/proc/self/exe")
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		exe, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid))
		if err != nil || exe != self {
			return
		}
		time.Sleep(time.Millisecond)
	}
}

// sandboxStartMu serializes helper starts: one freeze at a time, so a concurrent freeze never stops another helper
// before it has passed pivot_root.
var sandboxStartMu sync.Mutex

// startSandboxed starts a tenant command (configured by configureTenant*, and by configureCommand when sbx is set). In
// a root users VM no other tenant process runs while the helper still sees the container's root: they are stopped
// until it has executed the tenant program (security review L3). Without a sandbox it is startTenantCommand.
func startSandboxed(cmd *exec.Cmd, sbx *sandboxRoot) error {
	if sbx == nil {
		return startTenantCommand(cmd)
	}
	sandboxStartMu.Lock()
	defer sandboxStartMu.Unlock()
	thaw, err := freezeTenantProcesses()
	if err != nil {
		return err
	}
	defer thaw()
	if err := startTenantCommand(cmd); err != nil {
		return err
	}
	waitExeced(cmd.Process.Pid, 5*time.Second)
	return nil
}

// bindReadOnly shows a directory of the container (the services' logs) in the sandbox's root at the same path,
// read-only, nosuid, nodev, noexec. The commands' shell sees it; it must be bound before that shell starts.
func (s *sandboxRoot) bindReadOnly(path string) error {
	dst := filepath.Join(s.root, path)
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return err
	}
	if err := unix.Mount(path, dst, "", unix.MS_BIND, ""); err != nil {
		return fmt.Errorf("bind %s: %w", path, err)
	}
	flags := uintptr(unix.MS_BIND | unix.MS_REMOUNT | unix.MS_RDONLY | unix.MS_NOSUID | unix.MS_NODEV | unix.MS_NOEXEC)
	if err := unix.Mount("", dst, "", flags, ""); err != nil {
		return fmt.Errorf("make %s read-only: %w", dst, err)
	}
	return nil
}
