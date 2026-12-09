package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/cfcontainer"
	"golang.org/x/sys/unix"
)

// Sandbox path layout (`sandbox.layout` in the agent's environment): absolute top-level directories such as /app,
// /logs or /opt/venv that every tenant command sees, as in a Docker image. The layout is part of the environment:
// the build makes its directories (as root, tenant-owned) before the setup steps run, so a step can install into
// them, and the manifest in the snapshot carries it to every VM booted from that environment. A VM's mount then
// makes each path once, as root, in the container's own mount namespace, which every tenant process shares (the
// agent's bash tool, a workflow's wf.bash, a run's verify command): there is no per-command wrapper, re-exec or
// namespace entry, so a command pays nothing for it.
//
// Sources:
//   - workspace: a bind mount of a workspace directory (default: the path without its leading '/'). Writes are
//     workspace writes, committed by camelFS like any other, and survive the VM. What the build left in the
//     directory seeds the workspace directory when that is empty (a Docker named volume's first use), copied as the
//     tenant, so /app holds the image's files on a fresh workspace and the agent's own files afterwards.
//   - env: a directory of the environment's snapshot. What the build put there is there on every VM; writes are lost
//     when the VM stops (installed software: /opt/venv).
//   - tmp: an empty tenant-owned directory on the VM's disk, made at every VM start (scratch: /logs).
//
// A bind mount, not a symlink: the path is the path (`pwd -P`, os.getcwd() and realpath answer /app, not the
// workspace's mount directory), as programs that compare paths expect.

const (
	layoutSourceWorkspace = "workspace"
	layoutSourceEnv       = "env"
	layoutSourceTmp       = "tmp"
	maxLayoutPaths        = 16
	maxLayoutDepth        = 4
	// maxLayoutSeedBytes bounds what the build may leave in a workspace-backed directory: it is copied into every
	// fresh workspace, whose writable layer is a tmpfs.
	maxLayoutSeedBytes = 64 << 20
)

type layoutPath struct {
	Source string `json:"source"`
	// Path is the workspace-relative directory of a workspace source.
	Path string `json:"path,omitempty"`
}

type envLayoutSpec struct {
	Paths map[string]layoutPath `json:"paths"`
	// Workdir is where a VM's shell starts (absolute, a layout path or below one); empty: /workspace.
	Workdir string `json:"workdir,omitempty"`
}

var layoutComponentRE = regexp.MustCompile(`^[A-Za-z0-9._+-]{1,128}$`)

// layoutProtected are the system's and the sandbox's own trees: a layout path is none of them, inside none of them,
// and above none of them (a layout path /mnt would hide /mnt/session).
var layoutProtected = []string{
	"/bin", "/boot", "/camelfs", "/dev", "/etc", "/home", "/lib", "/lib32", "/lib64", "/libx32", "/proc", "/root", "/run", "/sbin",
	"/sys", "/tmp", "/usr", "/var", "/workspace", "/mnt/session", "/mnt/memory", "/opt/camelrun", "/nix", "/snap",
	"/lost+found",
}

func isUnder(p, dir string) bool { return p == dir || strings.HasPrefix(p, dir+"/") }

// validateLayoutKey checks an absolute layout path (also done by the Worker, lib/sandbox-layout.ts).
func validateLayoutKey(p string) error {
	if !strings.HasPrefix(p, "/") || path.Clean(p) != p || p == "/" {
		return fmt.Errorf("layout path %q must be an absolute, clean path other than /", truncate(p, 80))
	}
	parts := strings.Split(strings.TrimPrefix(p, "/"), "/")
	if len(parts) > maxLayoutDepth {
		return fmt.Errorf("layout path %q is deeper than %d levels", truncate(p, 80), maxLayoutDepth)
	}
	for _, c := range parts {
		if c == "." || c == ".." || !layoutComponentRE.MatchString(c) {
			return fmt.Errorf("layout path %q: %q is not a plain name", truncate(p, 80), truncate(c, 40))
		}
	}
	for _, sys := range layoutProtected {
		if isUnder(p, sys) || isUnder(sys, p) {
			return fmt.Errorf("layout path %q would cover %s", p, sys)
		}
	}
	return nil
}

func validateLayout(l *envLayoutSpec) error {
	if l == nil {
		return nil
	}
	if len(l.Paths) == 0 || len(l.Paths) > maxLayoutPaths {
		return fmt.Errorf("layout holds 1 to %d paths", maxLayoutPaths)
	}
	keys := layoutKeys(l)
	for i, k := range keys {
		if err := validateLayoutKey(k); err != nil {
			return err
		}
		for _, other := range keys[:i] {
			if isUnder(k, other) || isUnder(other, k) {
				return fmt.Errorf("layout paths %s and %s nest", other, k)
			}
		}
		src := l.Paths[k]
		switch src.Source {
		case layoutSourceWorkspace:
			rel := src.Path
			if rel == "" {
				rel = strings.TrimPrefix(k, "/")
			}
			if strings.HasPrefix(rel, "/") || path.Clean(rel) != rel || rel == "." {
				return fmt.Errorf("layout path %s: workspace path %q must be relative and clean", k, truncate(rel, 80))
			}
			for _, c := range strings.Split(rel, "/") {
				if c == ".." || !layoutComponentRE.MatchString(c) || c == ".git" {
					return fmt.Errorf("layout path %s: workspace path %q is not allowed", k, truncate(rel, 80))
				}
			}
		case layoutSourceEnv, layoutSourceTmp:
			if src.Path != "" {
				return fmt.Errorf("layout path %s: only a workspace source takes a path", k)
			}
		default:
			return fmt.Errorf("layout path %s: source must be workspace, env or tmp", k)
		}
	}
	if l.Workdir != "" {
		if path.Clean(l.Workdir) != l.Workdir || !strings.HasPrefix(l.Workdir, "/") {
			return fmt.Errorf("layout workdir must be an absolute, clean path")
		}
		ok := false
		for _, k := range keys {
			ok = ok || isUnder(l.Workdir, k)
		}
		if !ok {
			return fmt.Errorf("layout workdir %s is not a layout path or inside one", truncate(l.Workdir, 80))
		}
	}
	return nil
}

func layoutKeys(l *envLayoutSpec) []string {
	keys := make([]string, 0, len(l.Paths))
	for k := range l.Paths {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func workspaceRel(key string, src layoutPath) string {
	if src.Path != "" {
		return src.Path
	}
	return strings.TrimPrefix(key, "/")
}

// layoutTarget is a layout path under root ("" or "/": the container's root; tests use a temporary one).
func layoutTarget(root, key string) string {
	if root == "" {
		return key
	}
	return filepath.Join(root, filepath.FromSlash(key))
}

// Every path the daemon (root) resolves for a layout is walked one component at a time from a directory fd it holds,
// with openat2(RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_BENEATH) and O_PATH|O_NOFOLLOW|O_DIRECTORY:
// no symlink is ever followed, in an intermediate component or the last one, and what is checked is the fd that is
// then used, so a component swapped for a link after the check changes nothing. Inside the workspace the walk also
// refuses to cross a mount (RESOLVE_NO_XDEV), so the bind source is a directory of the workspace mount itself. The
// bind mount is made from that fd (open_tree + move_mount) onto the target's fd: no path is resolved again.

const layoutResolve = unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_BENEATH

func openDirAt(dirFd int, name string, resolve uint64) (int, error) {
	return unix.Openat2(dirFd, name, &unix.OpenHow{
		Flags:   unix.O_PATH | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC,
		Resolve: resolve,
	})
}

// openRootDir opens a directory the daemon names itself (the container's root, a test's layout root, the
// workspace's mount directory) as the start of a walk.
func openRootDir(p string) (int, error) {
	return unix.Open(p, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
}

// walkDirs opens parts below dirFd without following any link. With create, a missing component is made (0755);
// the last one is owned by owner when lastOwned (the others stay the daemon's). It returns the last component's fd
// (the caller closes it) and whether that component existed before.
func walkDirs(dirFd int, parts []string, resolve uint64, create, lastOwned bool, owner cfcontainer.FileOwner) (int, bool, error) {
	if len(parts) == 0 {
		return -1, false, fmt.Errorf("no path")
	}
	cur := dirFd
	closeCur := func() {
		if cur != dirFd {
			_ = unix.Close(cur)
		}
	}
	existed := true
	for i, part := range parts {
		last := i == len(parts)-1
		if part == "" || part == "." || part == ".." || strings.Contains(part, "/") {
			closeCur()
			return -1, false, fmt.Errorf("%q is not a plain name", part)
		}
		fd, err := openDirAt(cur, part, resolve)
		if errors.Is(err, unix.ENOENT) && create {
			err = unix.Mkdirat(cur, part, 0o755)
			if err == nil && last {
				existed = false
				if lastOwned && os.Geteuid() == 0 {
					// AT_SYMLINK_NOFOLLOW: a link put there meanwhile is changed, never what it points at; the open
					// below refuses it.
					err = unix.Fchownat(cur, part, int(owner.UID), int(owner.GID), unix.AT_SYMLINK_NOFOLLOW)
				}
			} else if errors.Is(err, unix.EEXIST) {
				err = nil
			}
			if err == nil {
				fd, err = openDirAt(cur, part, resolve)
			}
		}
		closeCur()
		if err != nil {
			where := strings.Join(parts[:i+1], "/")
			switch {
			case errors.Is(err, unix.ENOENT):
				return -1, false, err
			case errors.Is(err, unix.ELOOP), errors.Is(err, unix.ENOTDIR):
				return -1, false, fmt.Errorf("%s is a symlink or not a directory", where)
			case errors.Is(err, unix.EXDEV):
				return -1, false, fmt.Errorf("%s crosses into another mount", where)
			case errors.Is(err, unix.ENOSYS):
				return -1, false, fmt.Errorf("the kernel has no openat2 (Linux 5.6+), which a layout needs")
			}
			return -1, false, fmt.Errorf("%s: %w", where, err)
		}
		cur = fd
	}
	return cur, existed, nil
}

// openLayoutTarget opens (making it when missing) the layout path key under root: missing parents root-owned, the
// directory itself the tenant's. An existing directory is taken only when the tenant owns it (one this layout made:
// the build's own, or a remount); anything else there (a directory of the image, a file, a link) is an error.
func openLayoutTarget(root, key string, owner cfcontainer.FileOwner) (int, error) {
	if root == "" {
		root = "/"
	}
	rootFd, err := openRootDir(root)
	if err != nil {
		return -1, err
	}
	defer unix.Close(rootFd)
	fd, existed, err := walkDirs(rootFd, strings.Split(strings.TrimPrefix(key, "/"), "/"), layoutResolve, true, true, owner)
	if err != nil {
		return -1, fmt.Errorf("%s: %w", key, err)
	}
	if existed && os.Geteuid() == 0 {
		var st unix.Stat_t
		if err := unix.Fstat(fd, &st); err != nil {
			_ = unix.Close(fd)
			return -1, err
		}
		if st.Uid != owner.UID {
			_ = unix.Close(fd)
			return -1, fmt.Errorf("%s exists in the sandbox image (owned by uid %d); a layout path must be a new directory", key, st.Uid)
		}
	}
	return fd, nil
}

// makeLayoutDir is openLayoutTarget for a caller that needs no fd.
func makeLayoutDir(root, key string, owner cfcontainer.FileOwner) error {
	fd, err := openLayoutTarget(root, key, owner)
	if err == nil {
		_ = unix.Close(fd)
	}
	return err
}

// openWorkspaceDir opens the workspace directory rel below the mount directory, never following a link and never
// leaving the workspace mount; with create, missing components are made, tenant-owned. ENOENT (without create) is
// returned as is.
func openWorkspaceDir(mountDir, rel string, create bool, owner cfcontainer.FileOwner) (int, error) {
	mountFd, err := openRootDir(mountDir)
	if err != nil {
		return -1, err
	}
	defer unix.Close(mountFd)
	parts := strings.Split(rel, "/")
	if !create {
		fd, _, err := walkDirs(mountFd, parts, layoutResolve|unix.RESOLVE_NO_XDEV, false, false, owner)
		return fd, err
	}
	// Each directory made is the tenant's, as the workspace's own are.
	cur := mountFd
	for i := range parts {
		fd, _, err := walkDirs(cur, parts[i:i+1], layoutResolve|unix.RESOLVE_NO_XDEV, true, true, owner)
		if cur != mountFd {
			_ = unix.Close(cur)
		}
		if err != nil {
			return -1, fmt.Errorf("%s: %w", strings.Join(parts[:i+1], "/"), err)
		}
		cur = fd
	}
	return cur, nil
}

// fdDirEmpty reads one entry of the directory fd (an O_PATH fd) refers to.
func fdDirEmpty(fd int) (bool, error) {
	dfd, err := unix.Openat(fd, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return false, err
	}
	f := os.NewFile(uintptr(dfd), "layout-dir")
	defer f.Close()
	names, err := f.Readdirnames(1)
	if len(names) == 0 {
		return true, nil
	}
	return false, err
}

// fdPath is the path the kernel has for fd (what the tenant's seed copy is given).
func fdPath(fd int) (string, error) {
	return os.Readlink(fmt.Sprintf("/proc/self/fd/%d", fd))
}

// prepareBuildLayout makes every layout directory before the build's setup steps run.
func prepareBuildLayout(root string, l *envLayoutSpec, owner cfcontainer.FileOwner) error {
	if l == nil {
		return nil
	}
	for _, k := range layoutKeys(l) {
		if err := makeLayoutDir(root, k, owner); err != nil {
			return fmt.Errorf("layout %s: %w", k, err)
		}
	}
	return nil
}

// checkBuildLayoutSeed refuses a build that left more in its workspace-backed directories than a workspace can be
// seeded with. It walks without following links (lstat); the tenant's files are only measured.
func checkBuildLayoutSeed(root string, l *envLayoutSpec) error {
	if l == nil {
		return nil
	}
	for _, k := range layoutKeys(l) {
		if l.Paths[k].Source != layoutSourceWorkspace {
			continue
		}
		var total int64
		err := filepath.WalkDir(layoutTarget(root, k), func(_ string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.Type().IsRegular() {
				if info, err := d.Info(); err == nil {
					total += info.Size()
				}
			}
			if total > maxLayoutSeedBytes {
				return fmt.Errorf("the build left more than %d MiB in %s, which seeds every new workspace (writable layer: a tmpfs); install software into an env-backed layout path or $CAMELRUN_ENV instead", maxLayoutSeedBytes>>20, k)
			}
			return nil
		})
		if err != nil {
			return &envError{code: errBuildFailed, msg: err.Error()}
		}
	}
	return nil
}

// tmpLayoutDirs are the tmp-backed directories, which the build empties (they start empty on every VM).
func tmpLayoutDirs(root string, l *envLayoutSpec) []string {
	var out []string
	if l == nil {
		return out
	}
	for _, k := range layoutKeys(l) {
		if l.Paths[k].Source == layoutSourceTmp {
			out = append(out, layoutTarget(root, k))
		}
	}
	return out
}

// layoutMount is one bind mount a VM's layout made (unmounted before the workspace).
type layoutMount struct{ target string }

// bindMount attaches a clone of the directory srcFd refers to on the directory targetFd refers to (open_tree +
// move_mount: no path is resolved). A variable so tests without CAP_SYS_ADMIN see what would be mounted.
var bindMount = func(srcFd, targetFd int) error {
	tree, err := unix.OpenTree(srcFd, "", unix.OPEN_TREE_CLONE|unix.OPEN_TREE_CLOEXEC|unix.AT_EMPTY_PATH)
	if err != nil {
		return fmt.Errorf("open_tree: %w", err)
	}
	defer unix.Close(tree)
	if err := unix.MoveMount(tree, "", targetFd, "", unix.MOVE_MOUNT_F_EMPTY_PATH|unix.MOVE_MOUNT_T_EMPTY_PATH); err != nil {
		return fmt.Errorf("move_mount: %w", err)
	}
	return nil
}

var unbindMount = func(target string) error {
	return unix.Unmount(target, unix.MNT_DETACH|unix.UMOUNT_NOFOLLOW)
}

// seedLayoutDir copies what the environment's build left in target into the empty workspace directory wsDir, as the
// tenant (cp -a: modes, times and links as they are). Only the tenant's own rights apply to it, so a link in either
// tree gains nothing; the bind mount afterwards uses the fd checked before, whatever the copy did to the paths.
var seedLayoutDir = func(target, wsDir, home string) error {
	cmd := exec.Command("cp", "-a", "--no-preserve=ownership", "--", target+"/.", wsDir+"/")
	// Never start a child inside the workspace: see persistentShell.ensureStartedLocked.
	cmd.Dir = "/"
	configureTenantCommandWith(cmd, home, nil, nil)
	cmd.Env = append(cmd.Env, "PATH="+strings.Join(tenantSystemPath, ":"))
	out := &lockedTail{max: 2048}
	cmd.Stdout, cmd.Stderr = out, out
	if err := startTenantCommand(cmd); err != nil {
		return err
	}
	if err := cmd.Wait(); err != nil {
		return fmt.Errorf("%v: %s", err, strings.TrimSpace(out.String()))
	}
	return nil
}

// applyLayout makes a VM's layout after its workspace is mounted at mountDir: the directories, the seeds and the
// bind mounts. It returns the mounts made (also on error, so the caller undoes them). home is the tenant's HOME.
func applyLayout(root string, l *envLayoutSpec, mountDir, home string, owner cfcontainer.FileOwner, writable func(rel string) bool) ([]layoutMount, time.Duration, error) {
	t0 := time.Now()
	var mounts []layoutMount
	if l == nil {
		return nil, 0, nil
	}
	for _, k := range layoutKeys(l) {
		if err := applyLayoutPath(root, k, l.Paths[k], mountDir, home, owner, writable, &mounts); err != nil {
			return mounts, time.Since(t0), fmt.Errorf("layout %s: %w", k, err)
		}
	}
	return mounts, time.Since(t0), nil
}

func applyLayoutPath(root, k string, src layoutPath, mountDir, home string, owner cfcontainer.FileOwner, writable func(rel string) bool, mounts *[]layoutMount) error {
	targetFd, err := openLayoutTarget(root, k, owner)
	if err != nil {
		return err
	}
	defer unix.Close(targetFd)
	if src.Source != layoutSourceWorkspace {
		return nil
	}
	rel := workspaceRel(k, src)
	canWrite := writable(rel)
	wsFd, err := openWorkspaceDir(mountDir, rel, canWrite, owner)
	if err != nil {
		if !canWrite && errors.Is(err, unix.ENOENT) {
			// A read-only workspace without the directory: the path stays an empty directory, unbound.
			return nil
		}
		return fmt.Errorf("the workspace's %s: %w", rel, err)
	}
	defer unix.Close(wsFd)
	if canWrite {
		wsEmpty, err := fdDirEmpty(wsFd)
		if err != nil {
			return err
		}
		seedEmpty, err := fdDirEmpty(targetFd)
		if err != nil {
			return err
		}
		if wsEmpty && !seedEmpty {
			targetPath, err1 := fdPath(targetFd)
			wsPath, err2 := fdPath(wsFd)
			if err := errors.Join(err1, err2); err != nil {
				return err
			}
			if err := seedLayoutDir(targetPath, wsPath, home); err != nil {
				return fmt.Errorf("seed the workspace's %s: %w", rel, err)
			}
		}
	}
	if err := bindMount(wsFd, targetFd); err != nil {
		return fmt.Errorf("bind the workspace's %s: %w", rel, err)
	}
	*mounts = append(*mounts, layoutMount{target: layoutTarget(root, k)})
	return nil
}

// undoLayout unmounts a VM's layout bind mounts (lazily: a tenant process may still hold one).
func undoLayout(mounts []layoutMount) {
	for i := len(mounts) - 1; i >= 0; i-- {
		_ = unbindMount(mounts[i].target)
	}
}
