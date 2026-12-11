package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

type memObject struct {
	data []byte
	meta ObjectMeta
}

// MemObjectStore is an in-memory ObjectStore with ETag CAS support for tests and dev.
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
	if limit > 0 && offset+limit < end {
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

// FSObjectStore implements ObjectStore on local disk with atomic writes.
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

func (f *FSObjectStore) resolve(key string) (string, error) {
	clean := filepath.Clean(strings.TrimPrefix(key, "/"))
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", ErrObjectNotFound
	}
	return filepath.Join(f.root, clean), nil
}

func (f *FSObjectStore) Put(_ context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	p, err := f.resolve(key)
	if err != nil {
		return ObjectMeta{}, err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return ObjectMeta{}, err
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return ObjectMeta{}, err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return ObjectMeta{}, err
	}
	return ObjectMeta{Key: key, Size: int64(len(data)), ETag: computeETag(data), ContentType: contentType}, nil
}

func (f *FSObjectStore) PutIfNotExists(ctx context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	f.mu.Lock()
	p, err := f.resolve(key)
	if err != nil {
		f.mu.Unlock()
		return ObjectMeta{}, err
	}
	_, statErr := os.Stat(p)
	f.mu.Unlock()
	if statErr == nil {
		return ObjectMeta{}, ErrPreconditionFailed
	}
	return f.Put(ctx, key, data, contentType)
}

func (f *FSObjectStore) PutIfMatch(ctx context.Context, key, etag string, data []byte, contentType string) (ObjectMeta, error) {
	cur, meta, err := f.Get(ctx, key)
	if err != nil {
		return ObjectMeta{}, ErrPreconditionFailed
	}
	_ = cur
	if meta.ETag != etag {
		return ObjectMeta{}, ErrPreconditionFailed
	}
	return f.Put(ctx, key, data, contentType)
}

func (f *FSObjectStore) Get(_ context.Context, key string) ([]byte, ObjectMeta, error) {
	p, err := f.resolve(key)
	if err != nil {
		return nil, ObjectMeta{}, err
	}
	data, err := os.ReadFile(p)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ObjectMeta{}, ErrObjectNotFound
		}
		return nil, ObjectMeta{}, err
	}
	return data, ObjectMeta{Key: key, Size: int64(len(data)), ETag: computeETag(data)}, nil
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
	if limit > 0 && offset+limit < end {
		end = offset + limit
	}
	return io.NopCloser(bytes.NewReader(data[offset:end])), meta, nil
}

func (f *FSObjectStore) Head(_ context.Context, key string) (ObjectMeta, error) {
	p, err := f.resolve(key)
	if err != nil {
		return ObjectMeta{}, err
	}
	data, err := os.ReadFile(p)
	if err != nil {
		if os.IsNotExist(err) {
			return ObjectMeta{}, ErrObjectNotFound
		}
		return ObjectMeta{}, err
	}
	return ObjectMeta{Key: key, Size: int64(len(data)), ETag: computeETag(data)}, nil
}

func (f *FSObjectStore) Delete(_ context.Context, key string) error {
	p, err := f.resolve(key)
	if err != nil {
		return nil
	}
	if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}
