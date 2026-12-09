package cfcontainer

import (
	"io/fs"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// Stat cache for overlay collects.
//
// Every command ends with a collect, and a collect used to read and SHA-256 every regular file in the upper layer to
// compare it with the committed baseline. With a Python venv in the workspace that is 6–13k files and 1.4–1.9 s per
// command, changed or not (docs/perf/sandbox-profile-2026-12-05.md, bottleneck 2). The cache keeps, per path, the
// stat of the file as it was when its bytes were known to match the baseline, and a collect reads a file only when
// its stat differs.
//
// Invariant: ovStat[p] is present only when a file whose stat is ovStat[p] holds exactly the bytes and mode of
// ovBaseline[p]. Every change to ovBaseline[p] sets or clears ovStat[p] in the same critical section:
//   - AckDelta sets it from the stat the collect saw (only after the commit is durable), or clears it.
//   - A collect that hashes a file and finds it equal to the baseline records its stat at once: that asserts nothing
//     about an uncommitted change, only that this file still matches what is already committed.
//   - ApplyOps (file-tool writes, deletes, moves) clears it.
//
// Racy files (git's "racy-git" problem): a file changed again within the same timestamp tick as the stat we keep
// would look unchanged. A stat is kept only when the file's ctime is older than the start of the scan by
// statRacyWindow. Any later change sets ctime to the time of that change (after the scan started), so it cannot
// reproduce a kept stat. ctime is the field to test: user space cannot set it (utimes sets mtime, and moves ctime),
// and every write, truncate, chmod, rename or copy-up moves it. A file written in the last statRacyWindow before a
// scan is hashed again by the next scan, and cached then.
//
// Known limit, shared with git: a process that keeps a writable shared mmap of a tmpfs file and writes through it
// after its first write fault does not move mtime or ctime, so the collect does not see those writes until the file
// changes some other way. The stat is also read twice (walk and open) and must match both times, so a file changed
// during its own read is never cached.

// statRacyWindow is how much older than the scan a file's ctime must be for its stat to be kept. tmpfs and ext4 stamp
// times from the coarse clock (one tick, at most 10 ms); the window also absorbs small clock steps.
const statRacyWindow = 2 * time.Second

// statKey is what a collect compares to decide that a file is unchanged without reading it.
type statKey struct {
	ino     uint64
	size    int64
	mode    uint32
	mtimeNs int64
	ctimeNs int64
}

func statKeyOf(info fs.FileInfo) (statKey, bool) {
	if info == nil {
		return statKey{}, false
	}
	switch st := info.Sys().(type) {
	case *unix.Stat_t:
		return statKey{
			ino:     uint64(st.Ino),
			size:    st.Size,
			mode:    uint32(st.Mode),
			mtimeNs: st.Mtim.Nano(),
			ctimeNs: st.Ctim.Nano(),
		}, true
	case *syscall.Stat_t:
		return statKey{
			ino:     uint64(st.Ino),
			size:    st.Size,
			mode:    uint32(st.Mode),
			mtimeNs: st.Mtim.Nano(),
			ctimeNs: st.Ctim.Nano(),
		}, true
	default:
		return statKey{}, false
	}
}

// racy reports whether the file may still change without moving its stat, measured against the scan's start.
func (k statKey) racy(scanStart time.Time) bool {
	return k.ctimeNs >= scanStart.Add(-statRacyWindow).UnixNano()
}

// ovNowLocked is the scan clock (a test hook can move it).
func (s *MountSession) ovNowLocked() time.Time {
	if s.ovNow != nil {
		return s.ovNow()
	}
	return time.Now()
}

func (s *MountSession) ovSetStatLocked(rel string, k statKey) {
	if s.ovStat == nil {
		s.ovStat = make(map[string]statKey)
	}
	s.ovStat[rel] = k
}

// ovStatHitLocked reports whether rel's file, with stat k, is known to hold the baseline without reading it.
func (s *MountSession) ovStatHitLocked(rel string, k statKey) bool {
	cached, ok := s.ovStat[rel]
	if !ok || cached != k {
		return false
	}
	_, inBaseline := s.ovBaseline[rel]
	return inBaseline
}
