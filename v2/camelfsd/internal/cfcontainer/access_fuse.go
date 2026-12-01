package cfcontainer

import (
	"encoding/binary"
	"syscall"
)

// fuseAccess is the access policy the FUSE server enforces itself, per request. In the kernel
// overlay mode the mounts already refuse writes (EROFS at the VFS, before FUSE sees them); this
// layer is what enforces read-only access in the unprivileged single-layer CowFuse fallback, and
// keeps the read-only lowerdir read-only even when it was mounted through fusermount3 (which does
// not pass MS_RDONLY).
func (s *CowFuseServer) fuseAccess() WorkspaceAccess {
	if s.cfg.ReadOnly {
		return WorkspaceAccess{ReadOnly: true}
	}
	return s.cfg.Access
}

func childPath(parent, name string) string {
	if parent == "" {
		return name
	}
	return parent + "/" + name
}

// denyMutation returns an EROFS reply when the request would change read-only content, nil otherwise.
func (s *CowFuseServer) denyMutation(opcode uint32, unique, nodeid uint64, body []byte) []byte {
	access := s.fuseAccess()
	if !access.Restricted() {
		return nil
	}
	erofs := func() []byte { return makeErrorReply(unique, -int32(syscall.EROFS)) }
	switch opcode {
	case opSetattr, opWrite, opSymlink, opMknod, opMkdir, opUnlink, opRmdir, opRename, opRename2, opCreate:
	case opOpen:
		if len(body) < 4 {
			return nil
		}
		flags := binary.LittleEndian.Uint32(body[0:4])
		if flags&syscall.O_ACCMODE == syscall.O_RDONLY && flags&syscall.O_TRUNC == 0 {
			return nil
		}
	default:
		return nil
	}
	if access.ReadOnly {
		return erofs()
	}

	s.mu.RLock()
	defer s.mu.RUnlock()
	nodePath := func(ino uint64) (string, bool) {
		n := s.nodes[ino]
		if n == nil {
			return "", false
		}
		return s.nodePathLocked(n), true
	}
	base, ok := nodePath(nodeid)
	if !ok {
		return nil // the handler answers ENOENT
	}
	switch opcode {
	case opSetattr, opWrite, opOpen:
		if access.DeniesWrite(base) {
			return erofs()
		}
	case opCreate, opMknod:
		if len(body) > 16 && access.DeniesWrite(childPath(base, cString(body[16:]))) {
			return erofs()
		}
	case opMkdir:
		if len(body) > 8 && access.DeniesWrite(childPath(base, cString(body[8:]))) {
			return erofs()
		}
	case opSymlink:
		if access.DeniesWrite(childPath(base, cString(body))) {
			return erofs()
		}
	case opUnlink, opRmdir:
		if access.DeniesRemove(childPath(base, cString(body))) {
			return erofs()
		}
	case opRename, opRename2:
		hdr := 8
		if opcode == opRename2 {
			hdr = 16
		}
		if len(body) <= hdr {
			return nil
		}
		rest := body[hdr:]
		oldName := cString(rest)
		if len(oldName)+1 > len(rest) {
			return nil
		}
		newName := cString(rest[len(oldName)+1:])
		newBase, ok := nodePath(binary.LittleEndian.Uint64(body[0:8]))
		if !ok {
			return nil
		}
		if access.DeniesRemove(childPath(base, oldName)) || access.DeniesRemove(childPath(newBase, newName)) {
			return erofs()
		}
	}
	return nil
}
