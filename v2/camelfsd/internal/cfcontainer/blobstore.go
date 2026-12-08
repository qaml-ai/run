package cfcontainer

import (
	"errors"
	"fmt"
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
// Caching is skipped on write failure (e.g. ENOSPC) rather than falling back to RAM and OOMing the daemon.
type blobStore struct {
	dir string

	mu   sync.RWMutex
	disk map[string]int64 // hash -> size of blobs on disk

	diskBytes   atomic.Int64
	diskFailLog sync.Once
}

func newBlobStore(dir string) (*blobStore, error) {
	if dir == "" {
		return nil, fmt.Errorf("blob cache dir is required")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	return &blobStore{dir: dir, disk: make(map[string]int64)}, nil
}

func (b *blobStore) path(hash string) string { return filepath.Join(b.dir, hash) }

// has reports whether the blob is cached on disk.
func (b *blobStore) has(hash string) bool {
	b.mu.RLock()
	_, ok := b.disk[hash]
	b.mu.RUnlock()
	return ok
}

// put caches a verified blob on disk, skipping caching if the disk write fails.
func (b *blobStore) put(hash string, data []byte) {
	if b.has(hash) || !validBlobName(hash) {
		return
	}
	if err := b.writeFile(hash, data); err != nil {
		b.diskFailLog.Do(func() { log.Printf("cowfuse: blob cache write failed, skipping cache: %v", err) })
		return
	}
	b.mu.Lock()
	if _, ok := b.disk[hash]; !ok {
		b.disk[hash] = int64(len(data))
		b.diskBytes.Add(int64(len(data)))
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

// adopt moves a verified blob the caller assembled in this store's directory (a ranged read's file) into the cache.
func (b *blobStore) adopt(hash, tmp string, size int64) error {
	if !validBlobName(hash) {
		_ = os.Remove(tmp)
		return fmt.Errorf("invalid blob name")
	}
	if b.has(hash) {
		return os.Remove(tmp)
	}
	if err := os.Rename(tmp, b.path(hash)); err != nil {
		return err
	}
	b.mu.Lock()
	if _, ok := b.disk[hash]; !ok {
		b.disk[hash] = size
		b.diskBytes.Add(size)
	}
	b.mu.Unlock()
	return nil
}

// get returns the whole cached blob, or ok=false when it is not cached.
func (b *blobStore) get(hash string) ([]byte, bool) {
	if !b.has(hash) {
		return nil, false
	}
	data, err := os.ReadFile(b.path(hash))
	if err != nil {
		b.forget(hash)
		return nil, false
	}
	return data, true
}

// readAt reads up to len(buf) bytes of the blob at off. ok=false: the blob is not cached.
func (b *blobStore) readAt(hash string, buf []byte, off int64) (int, bool) {
	if !b.has(hash) {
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

// freeBytes is the space left on the store's disk, or -1 when unknown.
func (b *blobStore) freeBytes() int64 {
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
