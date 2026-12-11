package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

type memObject struct {
	data []byte
	meta ObjectMeta
}

// MemObjectStore is an in-memory ObjectStore with ETag CAS and List support for fast tests.
type MemObjectStore struct {
	mu   sync.RWMutex
	objs map[string]memObject
}

// NewMemObjectStore creates an empty MemObjectStore.
func NewMemObjectStore() *MemObjectStore {
	return &MemObjectStore{objs: make(map[string]memObject)}
}

func computeETag(data []byte) string {
	sum := sha256.Sum256(data)
	return `"` + hex.EncodeToString(sum[:16]) + `"`
}

func (m *MemObjectStore) Put(_ context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := append([]byte(nil), data...)
	meta := ObjectMeta{Key: key, Size: int64(len(cp)), ETag: computeETag(cp), ContentType: contentType}
	m.objs[key] = memObject{data: cp, meta: meta}
	return meta, nil
}

func (m *MemObjectStore) PutIfNotExists(_ context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, exists := m.objs[key]; exists {
		return ObjectMeta{}, ErrPreconditionFailed
	}
	cp := append([]byte(nil), data...)
	meta := ObjectMeta{Key: key, Size: int64(len(cp)), ETag: computeETag(cp), ContentType: contentType}
	m.objs[key] = memObject{data: cp, meta: meta}
	return meta, nil
}

func (m *MemObjectStore) PutIfMatch(_ context.Context, key, etag string, data []byte, contentType string) (ObjectMeta, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cur, exists := m.objs[key]
	if !exists || cur.meta.ETag != etag {
		return ObjectMeta{}, ErrPreconditionFailed
	}
	cp := append([]byte(nil), data...)
	meta := ObjectMeta{Key: key, Size: int64(len(cp)), ETag: computeETag(cp), ContentType: contentType}
	m.objs[key] = memObject{data: cp, meta: meta}
	return meta, nil
}

func (m *MemObjectStore) Get(_ context.Context, key string) ([]byte, ObjectMeta, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	obj, ok := m.objs[key]
	if !ok {
		return nil, ObjectMeta{}, ErrObjectNotFound
	}
	return append([]byte(nil), obj.data...), obj.meta, nil
}

func (m *MemObjectStore) GetRange(_ context.Context, key string, offset, limit int64) (io.ReadCloser, ObjectMeta, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	obj, ok := m.objs[key]
	if !ok {
		return nil, ObjectMeta{}, ErrObjectNotFound
	}
	if offset < 0 {
		offset = 0
	}
	if offset >= int64(len(obj.data)) {
		return io.NopCloser(bytes.NewReader(nil)), obj.meta, nil
	}
	end := int64(len(obj.data))
	if limit > 0 && limit < end-offset {
		end = offset + limit
	}
	slice := append([]byte(nil), obj.data[offset:end]...)
	return io.NopCloser(bytes.NewReader(slice)), obj.meta, nil
}

func (m *MemObjectStore) Head(_ context.Context, key string) (ObjectMeta, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	obj, ok := m.objs[key]
	if !ok {
		return ObjectMeta{}, ErrObjectNotFound
	}
	return obj.meta, nil
}

func (m *MemObjectStore) Delete(_ context.Context, key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.objs, key)
	return nil
}

func (m *MemObjectStore) List(_ context.Context, prefix, startAfter string, limit int) ([]ObjectMeta, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	keys := make([]string, 0, len(m.objs))
	for k := range m.objs {
		if prefix != "" && !strings.HasPrefix(k, prefix) {
			continue
		}
		if startAfter != "" && k <= startAfter {
			continue
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if limit > 0 && len(keys) > limit {
		keys = keys[:limit]
	}
	out := make([]ObjectMeta, 0, len(keys))
	for _, k := range keys {
		out = append(out, m.objs[k].meta)
	}
	return out, nil
}

// FSObjectStore implements ObjectStore on local disk with cross-process flock CAS serialization.
type FSObjectStore struct {
	root string
	mu   sync.Mutex
}

// NewFSObjectStore initializes a filesystem-backed ObjectStore under root.
func NewFSObjectStore(root string) (*FSObjectStore, error) {
	if err := os.MkdirAll(root, 0o755); err != nil {
		return nil, err
	}
	return &FSObjectStore{root: root}, nil
}

func (f *FSObjectStore) withLock(exclusive bool, fn func() error) error {
	f.mu.Lock()
	defer f.mu.Unlock()

	lockPath := filepath.Join(f.root, ".cas.lock")
	lf, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return err
	}
	defer lf.Close()

	mode := syscall.LOCK_SH
	if exclusive {
		mode = syscall.LOCK_EX
	}
	if err := syscall.Flock(int(lf.Fd()), mode); err != nil {
		return err
	}
	defer func() { _ = syscall.Flock(int(lf.Fd()), syscall.LOCK_UN) }()
	return fn()
}

func (f *FSObjectStore) resolve(key string) (string, error) {
	clean := filepath.Clean(strings.TrimPrefix(key, "/"))
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", ErrObjectNotFound
	}
	return filepath.Join(f.root, clean), nil
}

func (f *FSObjectStore) writeAtomicLocked(key string, p string, data []byte, contentType string) (ObjectMeta, error) {
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return ObjectMeta{}, err
	}
	tmp := fmt.Sprintf("%s.tmp.%d.%d", p, os.Getpid(), time.Now().UnixNano())
	tf, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return ObjectMeta{}, err
	}
	if _, wErr := tf.Write(data); wErr != nil {
		_ = tf.Close()
		_ = os.Remove(tmp)
		return ObjectMeta{}, wErr
	}
	if err := tf.Sync(); err != nil {
		_ = tf.Close()
		_ = os.Remove(tmp)
		return ObjectMeta{}, err
	}
	if cErr := tf.Close(); cErr != nil {
		_ = os.Remove(tmp)
		return ObjectMeta{}, cErr
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return ObjectMeta{}, err
	}
	return ObjectMeta{Key: key, Size: int64(len(data)), ETag: computeETag(data), ContentType: contentType}, nil
}

func (f *FSObjectStore) Put(_ context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	var meta ObjectMeta
	err := f.withLock(true, func() error {
		p, err := f.resolve(key)
		if err != nil {
			return err
		}
		meta, err = f.writeAtomicLocked(key, p, data, contentType)
		return err
	})
	return meta, err
}

func (f *FSObjectStore) PutIfNotExists(_ context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	var meta ObjectMeta
	err := f.withLock(true, func() error {
		p, err := f.resolve(key)
		if err != nil {
			return err
		}
		if _, statErr := os.Stat(p); statErr == nil {
			return ErrPreconditionFailed
		}
		var wErr error
		meta, wErr = f.writeAtomicLocked(key, p, data, contentType)
		return wErr
	})
	return meta, err
}

func (f *FSObjectStore) PutIfMatch(_ context.Context, key, etag string, data []byte, contentType string) (ObjectMeta, error) {
	var meta ObjectMeta
	err := f.withLock(true, func() error {
		p, err := f.resolve(key)
		if err != nil {
			return ErrPreconditionFailed
		}
		cur, rErr := os.ReadFile(p)
		if rErr != nil {
			return ErrPreconditionFailed
		}
		if computeETag(cur) != etag {
			return ErrPreconditionFailed
		}
		var wErr error
		meta, wErr = f.writeAtomicLocked(key, p, data, contentType)
		return wErr
	})
	return meta, err
}

func (f *FSObjectStore) Get(_ context.Context, key string) ([]byte, ObjectMeta, error) {
	var data []byte
	var meta ObjectMeta
	err := f.withLock(false, func() error {
		p, err := f.resolve(key)
		if err != nil {
			return err
		}
		raw, rErr := os.ReadFile(p)
		if rErr != nil {
			if os.IsNotExist(rErr) {
				return ErrObjectNotFound
			}
			return rErr
		}
		data = raw
		meta = ObjectMeta{Key: key, Size: int64(len(raw)), ETag: computeETag(raw)}
		return nil
	})
	return data, meta, err
}

func (f *FSObjectStore) GetRange(ctx context.Context, key string, offset, limit int64) (io.ReadCloser, ObjectMeta, error) {
	data, meta, err := f.Get(ctx, key)
	if err != nil {
		return nil, ObjectMeta{}, err
	}
	if offset < 0 {
		offset = 0
	}
	if offset >= int64(len(data)) {
		return io.NopCloser(bytes.NewReader(nil)), meta, nil
	}
	end := int64(len(data))
	if limit > 0 && limit < end-offset {
		end = offset + limit
	}
	return io.NopCloser(bytes.NewReader(data[offset:end])), meta, nil
}

func (f *FSObjectStore) Head(_ context.Context, key string) (ObjectMeta, error) {
	var meta ObjectMeta
	err := f.withLock(false, func() error {
		p, err := f.resolve(key)
		if err != nil {
			return err
		}
		raw, rErr := os.ReadFile(p)
		if rErr != nil {
			if os.IsNotExist(rErr) {
				return ErrObjectNotFound
			}
			return rErr
		}
		meta = ObjectMeta{Key: key, Size: int64(len(raw)), ETag: computeETag(raw)}
		return nil
	})
	return meta, err
}

func (f *FSObjectStore) Delete(_ context.Context, key string) error {
	return f.withLock(true, func() error {
		p, err := f.resolve(key)
		if err != nil {
			return nil
		}
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	})
}

func (f *FSObjectStore) List(_ context.Context, prefix, startAfter string, limit int) ([]ObjectMeta, error) {
	type fileItem struct {
		key  string
		path string
		size int64
	}
	var items []fileItem
	err := f.withLock(false, func() error {
		return filepath.WalkDir(f.root, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				return nil
			}
			base := d.Name()
			if base == ".cas.lock" || strings.Contains(base, ".tmp.") {
				return nil
			}
			rel, rErr := filepath.Rel(f.root, p)
			if rErr != nil {
				return rErr
			}
			key := filepath.ToSlash(rel)
			if prefix != "" && !strings.HasPrefix(key, prefix) {
				return nil
			}
			if startAfter != "" && key <= startAfter {
				return nil
			}
			info, iErr := d.Info()
			var sz int64
			if iErr == nil {
				sz = info.Size()
			}
			items = append(items, fileItem{key: key, path: p, size: sz})
			return nil
		})
	})
	if err != nil {
		return nil, err
	}
	sort.Slice(items, func(i, j int) bool { return items[i].key < items[j].key })
	if limit > 0 && len(items) > limit {
		items = items[:limit]
	}
	out := make([]ObjectMeta, 0, len(items))
	for _, it := range items {
		meta := ObjectMeta{Key: it.key, Size: it.size}
		if raw, rErr := os.ReadFile(it.path); rErr == nil {
			meta.ETag = computeETag(raw)
			meta.Size = int64(len(raw))
		}
		out = append(out, meta)
	}
	return out, nil
}
