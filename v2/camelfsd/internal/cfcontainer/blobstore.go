package cfcontainer

import (
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"

	"golang.org/x/sys/unix"
)

// blobStore keeps the lower layer's fetched blobs on the container's disk, one file per content hash, so a mount's
// memory does not grow with what it has read (or prefetched): a read is a pread of that file, served from the page
// cache when it is hot. Blobs arrive here only from the fetcher, which has already checked them against their hash.
//
// A blob the disk cannot take (no directory, ENOSPC) is kept in memory instead, as every fetched blob was before
// this store; reads never fail because the disk is full.
type blobStore struct {
	dir string // "" keeps every blob in memory

	mu   sync.RWMutex
	disk map[string]int64 // hash -> size of blobs on disk
	mem  map[string][]byte

	diskBytes   atomic.Int64
	memBytes    atomic.Int64
	diskFailLog sync.Once
}

func newBlobStore(dir string) *blobStore {
	b := &blobStore{disk: make(map[string]int64), mem: make(map[string][]byte)}
	if dir != "" {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			log.Printf("cowfuse: blob cache %s unavailable, blobs stay in memory: %v", dir, err)
		} else {
			b.dir = dir
		}
	}
	return b
}

func (b *blobStore) path(hash string) string { return filepath.Join(b.dir, hash) }

// has reports whether the blob is held, on disk or in memory.
func (b *blobStore) has(hash string) bool {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if _, ok := b.disk[hash]; ok {
		return true
	}
	_, ok := b.mem[hash]
	return ok
}

// put stores a verified blob. It never fails: a blob the disk does not take stays in memory.
func (b *blobStore) put(hash string, data []byte) {
	if b.has(hash) {
		return
	}
	if b.dir != "" && validBlobName(hash) {
		if err := b.writeFile(hash, data); err == nil {
			b.mu.Lock()
			if _, ok := b.disk[hash]; !ok {
				b.disk[hash] = int64(len(data))
				b.diskBytes.Add(int64(len(data)))
			}
			b.mu.Unlock()
			return
		} else {
			b.diskFailLog.Do(func() { log.Printf("cowfuse: blob cache write failed, keeping blobs in memory: %v", err) })
		}
	}
	b.mu.Lock()
	if _, ok := b.mem[hash]; !ok {
		b.mem[hash] = data
		b.memBytes.Add(int64(len(data)))
	}
	b.mu.Unlock()
}

func (b *blobStore) writeFile(hash string, data []byte) error {
	f, err := os.CreateTemp(b.dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	_, werr := f.Write(data)
	cerr := f.Close()
	if werr == nil {
		werr = cerr
	}
	if werr == nil {
		werr = os.Rename(tmp, b.path(hash))
	}
	if werr != nil {
		_ = os.Remove(tmp)
	}
	return werr
}

// get returns the whole blob, or ok=false when it is not held.
func (b *blobStore) get(hash string) ([]byte, bool) {
	b.mu.RLock()
	data, inMem := b.mem[hash]
	_, onDisk := b.disk[hash]
	b.mu.RUnlock()
	if inMem {
		return data, true
	}
	if !onDisk {
		return nil, false
	}
	data, err := os.ReadFile(b.path(hash))
	if err != nil {
		b.forget(hash)
		return nil, false
	}
	return data, true
}

// readAt reads up to len(buf) bytes of the blob at off. ok=false: the blob is not held.
func (b *blobStore) readAt(hash string, buf []byte, off int64) (int, bool) {
	b.mu.RLock()
	data, inMem := b.mem[hash]
	_, onDisk := b.disk[hash]
	b.mu.RUnlock()
	if inMem {
		if off >= int64(len(data)) {
			return 0, true
		}
		return copy(buf, data[off:]), true
	}
	if !onDisk {
		return 0, false
	}
	f, err := os.Open(b.path(hash))
	if err != nil {
		b.forget(hash)
		return 0, false
	}
	defer f.Close()
	n, err := f.ReadAt(buf, off)
	if err != nil && !errors.Is(err, io.EOF) {
		return 0, false
	}
	return n, true
}

func (b *blobStore) forget(hash string) {
	b.mu.Lock()
	if size, ok := b.disk[hash]; ok {
		delete(b.disk, hash)
		b.diskBytes.Add(-size)
	}
	b.mu.Unlock()
}

// freeBytes is the space left on the store's disk, or -1 when unknown (in memory only).
func (b *blobStore) freeBytes() int64 {
	if b.dir == "" {
		return -1
	}
	var st unix.Statfs_t
	if err := unix.Statfs(b.dir, &st); err != nil {
		return -1
	}
	return int64(st.Bavail) * int64(st.Bsize)
}

func validBlobName(hash string) bool {
	if hash == "" || len(hash) > 128 {
		return false
	}
	for _, c := range hash {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}
