package cfcontainer

import (
	"errors"
	"fmt"
	"path"
	"sort"
	"strings"
)

// ErrReadOnly is returned when a write targets a read-only workspace or a read-only path in it.
var ErrReadOnly = errors.New("workspace_read_only")

// MaxReadOnlyPaths bounds how many read-only subtrees one workspace may declare (one bind mount each).
const MaxReadOnlyPaths = 16

// WorkspaceAccess restricts what anything in the sandbox may change in a mounted workspace.
//
// ReadOnly makes the whole workspace read-only: the kernel overlay is mounted MS_RDONLY, so every
// write from any process (bash, git, compilers) fails with EROFS, and the session never produces
// a delta. ReadOnlyPaths makes only those workspace-relative subtrees read-only (each is a bind
// mount remounted MS_RDONLY); the rest of the workspace stays writable and is checkpointed as usual.
type WorkspaceAccess struct {
	ReadOnly      bool     `json:"readOnly,omitempty"`
	ReadOnlyPaths []string `json:"readOnlyPaths,omitempty"`
}

// NormalizeAccess validates and canonicalises a WorkspaceAccess: paths are cleaned, deduplicated,
// sorted, and a path nested under another listed path is dropped (the outer one already covers it).
// A whole read-only workspace keeps no paths.
func NormalizeAccess(a WorkspaceAccess) (WorkspaceAccess, error) {
	if a.ReadOnly {
		return WorkspaceAccess{ReadOnly: true}, nil
	}
	if len(a.ReadOnlyPaths) > MaxReadOnlyPaths {
		return WorkspaceAccess{}, fmt.Errorf("at most %d read-only paths", MaxReadOnlyPaths)
	}
	cleaned := make([]string, 0, len(a.ReadOnlyPaths))
	for _, raw := range a.ReadOnlyPaths {
		p := strings.Trim(strings.TrimPrefix(strings.TrimSpace(raw), "/workspace"), "/")
		if p == "" || p == "." {
			// "/workspace" itself: the whole workspace.
			return WorkspaceAccess{ReadOnly: true}, nil
		}
		clean, err := applyPath(p)
		if err != nil {
			return WorkspaceAccess{}, fmt.Errorf("read-only path %q: %w", raw, err)
		}
		cleaned = append(cleaned, clean)
	}
	sort.Strings(cleaned)
	out := make([]string, 0, len(cleaned))
	for _, p := range cleaned {
		if len(out) > 0 && (p == out[len(out)-1] || pathWithin(p, out[len(out)-1])) {
			continue
		}
		out = append(out, p)
	}
	if len(out) == 0 {
		return WorkspaceAccess{}, nil
	}
	return WorkspaceAccess{ReadOnlyPaths: out}, nil
}

// Writable reports whether the workspace accepts any write at all.
func (a WorkspaceAccess) Writable() bool { return !a.ReadOnly }

// Restricted reports whether any part of the workspace is read-only.
func (a WorkspaceAccess) Restricted() bool { return a.ReadOnly || len(a.ReadOnlyPaths) > 0 }

// Equal compares two normalized values.
func (a WorkspaceAccess) Equal(b WorkspaceAccess) bool {
	if a.ReadOnly != b.ReadOnly || len(a.ReadOnlyPaths) != len(b.ReadOnlyPaths) {
		return false
	}
	for i := range a.ReadOnlyPaths {
		if a.ReadOnlyPaths[i] != b.ReadOnlyPaths[i] {
			return false
		}
	}
	return true
}

// DeniesWrite reports whether changing the workspace-relative path rel is refused: anything in a
// read-only workspace, or rel inside a read-only path.
func (a WorkspaceAccess) DeniesWrite(rel string) bool {
	if a.ReadOnly {
		return true
	}
	rel = strings.Trim(path.Clean("/"+rel), "/")
	for _, p := range a.ReadOnlyPaths {
		if rel == p || pathWithin(rel, p) {
			return true
		}
	}
	return false
}

// DeniesRemove is DeniesWrite plus the ancestors of a read-only path: removing or renaming one
// would take the read-only subtree with it.
func (a WorkspaceAccess) DeniesRemove(rel string) bool {
	if a.DeniesWrite(rel) {
		return true
	}
	rel = strings.Trim(path.Clean("/"+rel), "/")
	for _, p := range a.ReadOnlyPaths {
		if rel == "" || pathWithin(p, rel) {
			return true
		}
	}
	return false
}

// pathWithin reports whether child is strictly below parent (both cleaned, relative).
func pathWithin(child, parent string) bool {
	return parent != "" && strings.HasPrefix(child, parent+"/")
}

// checkDeltaAccess fails when a collected delta touches a read-only path. The kernel mounts make
// that impossible; reaching it means enforcement failed, so the checkpoint must not commit it.
func checkDeltaAccess(a WorkspaceAccess, d *WorkspaceDelta) error {
	if d == nil || !a.Restricted() {
		return nil
	}
	for _, p := range d.Puts {
		if a.DeniesWrite(p.Path) {
			return fmt.Errorf("%w: delta changes read-only path %q", ErrReadOnly, p.Path)
		}
	}
	for _, p := range d.Deletes {
		if a.DeniesWrite(p) {
			return fmt.Errorf("%w: delta deletes read-only path %q", ErrReadOnly, p)
		}
	}
	return nil
}

// checkOpsAccess refuses Worker file-tool writes that would change read-only content.
func checkOpsAccess(a WorkspaceAccess, ops []LiveOp) error {
	if !a.Restricted() {
		return nil
	}
	if a.ReadOnly && len(ops) > 0 {
		return fmt.Errorf("%w: the workspace is read-only", ErrReadOnly)
	}
	for _, op := range ops {
		if a.DeniesWrite(op.Path) || (op.Kind == "move" && a.DeniesRemove(op.From)) || (op.Kind == "delete" && a.DeniesRemove(op.Path)) {
			target := op.Path
			if op.Kind == "move" && a.DeniesRemove(op.From) {
				target = op.From
			}
			return fmt.Errorf("%w: %q is read-only", ErrReadOnly, target)
		}
	}
	return nil
}
