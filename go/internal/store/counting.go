package store

import (
	"context"
	"io"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

// ObjectStoreStats records exact storage operation counts and transferred byte totals.
type ObjectStoreStats struct {
	Puts            int64 `json:"puts"`
	PutIfNotExists  int64 `json:"putIfNotExists"`
	PutIfMatch      int64 `json:"putIfMatch"`
	CasConflicts    int64 `json:"casConflicts"`
	Gets            int64 `json:"gets"`
	GetRanges       int64 `json:"getRanges"`
	Heads           int64 `json:"heads"`
	Deletes         int64 `json:"deletes"`
	Lists           int64 `json:"lists"`
	BytesUploaded   int64 `json:"bytesUploaded"`
	BytesDownloaded int64 `json:"bytesDownloaded"`
}

// TotalWriteOps returns Put + PutIfNotExists + PutIfMatch.
func (s ObjectStoreStats) TotalWriteOps() int64 {
	return s.Puts + s.PutIfNotExists + s.PutIfMatch
}

// TotalReadOps returns Gets + GetRanges + Heads + Lists.
func (s ObjectStoreStats) TotalReadOps() int64 {
	return s.Gets + s.GetRanges + s.Heads + s.Lists
}

// TotalOps returns the sum of all storage API calls.
func (s ObjectStoreStats) TotalOps() int64 {
	return s.TotalWriteOps() + s.TotalReadOps() + s.Deletes
}

// LatencyProfile models per-operation RTT for simulated cloud bake-off benchmarks.
// Zero durations disable delay injection (local loopback benchmark).
type LatencyProfile struct {
	Name    string
	Put     time.Duration
	CondPut time.Duration
	Get     time.Duration
	Head    time.Duration
	List    time.Duration
	Delete  time.Duration
}

// CountingObjectStore wraps any ObjectStore to record exact ops, bytes, and write/commit latencies
// with optional per-operation RTT simulation.
type CountingObjectStore struct {
	Inner   ObjectStore
	Profile LatencyProfile

	puts            atomic.Int64
	putIfNotExists  atomic.Int64
	putIfMatch      atomic.Int64
	casConflicts    atomic.Int64
	gets            atomic.Int64
	getRanges       atomic.Int64
	heads           atomic.Int64
	deletes         atomic.Int64
	lists           atomic.Int64
	bytesUploaded   atomic.Int64
	bytesDownloaded atomic.Int64

	latMu       sync.Mutex
	writeLatsMs []float64
}

// NewCountingObjectStore wraps inner with optional LatencyProfile.
func NewCountingObjectStore(inner ObjectStore, prof ...LatencyProfile) *CountingObjectStore {
	var p LatencyProfile
	if len(prof) > 0 {
		p = prof[0]
	}
	return &CountingObjectStore{Inner: inner, Profile: p}
}

func (c *CountingObjectStore) injectDelay(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func (c *CountingObjectStore) recordWriteLat(d time.Duration) {
	c.latMu.Lock()
	c.writeLatsMs = append(c.writeLatsMs, float64(d.Microseconds())/1000.0)
	c.latMu.Unlock()
}

func (c *CountingObjectStore) Put(ctx context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	c.puts.Add(1)
	c.bytesUploaded.Add(int64(len(data)))
	t0 := time.Now()
	if err := c.injectDelay(ctx, c.Profile.Put); err != nil {
		return ObjectMeta{}, err
	}
	meta, err := c.Inner.Put(ctx, key, data, contentType)
	c.recordWriteLat(time.Since(t0))
	return meta, err
}

func (c *CountingObjectStore) PutIfNotExists(ctx context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	c.putIfNotExists.Add(1)
	c.bytesUploaded.Add(int64(len(data)))
	t0 := time.Now()
	d := c.Profile.CondPut
	if d <= 0 {
		d = c.Profile.Put
	}
	if err := c.injectDelay(ctx, d); err != nil {
		return ObjectMeta{}, err
	}
	meta, err := c.Inner.PutIfNotExists(ctx, key, data, contentType)
	c.recordWriteLat(time.Since(t0))
	if err == ErrPreconditionFailed {
		c.casConflicts.Add(1)
	}
	return meta, err
}

func (c *CountingObjectStore) PutIfMatch(ctx context.Context, key string, etag string, data []byte, contentType string) (ObjectMeta, error) {
	c.putIfMatch.Add(1)
	c.bytesUploaded.Add(int64(len(data)))
	t0 := time.Now()
	d := c.Profile.CondPut
	if d <= 0 {
		d = c.Profile.Put
	}
	if err := c.injectDelay(ctx, d); err != nil {
		return ObjectMeta{}, err
	}
	meta, err := c.Inner.PutIfMatch(ctx, key, etag, data, contentType)
	c.recordWriteLat(time.Since(t0))
	if err == ErrPreconditionFailed {
		c.casConflicts.Add(1)
	}
	return meta, err
}

func (c *CountingObjectStore) Get(ctx context.Context, key string) ([]byte, ObjectMeta, error) {
	c.gets.Add(1)
	if err := c.injectDelay(ctx, c.Profile.Get); err != nil {
		return nil, ObjectMeta{}, err
	}
	data, meta, err := c.Inner.Get(ctx, key)
	if err == nil {
		c.bytesDownloaded.Add(int64(len(data)))
	}
	return data, meta, err
}

func (c *CountingObjectStore) GetRange(ctx context.Context, key string, offset, limit int64) (io.ReadCloser, ObjectMeta, error) {
	c.getRanges.Add(1)
	if err := c.injectDelay(ctx, c.Profile.Get); err != nil {
		return nil, ObjectMeta{}, err
	}
	rc, meta, err := c.Inner.GetRange(ctx, key, offset, limit)
	if err == nil && meta.Size > 0 {
		c.bytesDownloaded.Add(meta.Size)
	}
	return rc, meta, err
}

func (c *CountingObjectStore) Head(ctx context.Context, key string) (ObjectMeta, error) {
	c.heads.Add(1)
	d := c.Profile.Head
	if d <= 0 {
		d = c.Profile.Get
	}
	if err := c.injectDelay(ctx, d); err != nil {
		return ObjectMeta{}, err
	}
	return c.Inner.Head(ctx, key)
}

func (c *CountingObjectStore) Delete(ctx context.Context, key string) error {
	c.deletes.Add(1)
	d := c.Profile.Delete
	if d <= 0 {
		d = c.Profile.Put
	}
	if err := c.injectDelay(ctx, d); err != nil {
		return err
	}
	return c.Inner.Delete(ctx, key)
}

func (c *CountingObjectStore) List(ctx context.Context, prefix, startAfter string, limit int) ([]ObjectMeta, error) {
	c.lists.Add(1)
	d := c.Profile.List
	if d <= 0 {
		d = c.Profile.Get
	}
	if err := c.injectDelay(ctx, d); err != nil {
		return nil, err
	}
	return c.Inner.List(ctx, prefix, startAfter, limit)
}

// Stats returns a point-in-time snapshot of operation counts and bytes transferred.
func (c *CountingObjectStore) Stats() ObjectStoreStats {
	return ObjectStoreStats{
		Puts:            c.puts.Load(),
		PutIfNotExists:  c.putIfNotExists.Load(),
		PutIfMatch:      c.putIfMatch.Load(),
		CasConflicts:    c.casConflicts.Load(),
		Gets:            c.gets.Load(),
		GetRanges:       c.getRanges.Load(),
		Heads:           c.heads.Load(),
		Deletes:         c.deletes.Load(),
		Lists:           c.lists.Load(),
		BytesUploaded:   c.bytesUploaded.Load(),
		BytesDownloaded: c.bytesDownloaded.Load(),
	}
}

// WriteLatenciesMs returns a sorted copy of recorded write latencies in milliseconds.
func (c *CountingObjectStore) WriteLatenciesMs() []float64 {
	c.latMu.Lock()
	cp := append([]float64(nil), c.writeLatsMs...)
	c.latMu.Unlock()
	sort.Float64s(cp)
	return cp
}

// Percentiles returns (p50, p99) over a slice of durations in milliseconds.
func Percentiles(sortedOrUnsorted []float64) (p50, p99 float64) {
	if len(sortedOrUnsorted) == 0 {
		return 0, 0
	}
	cp := append([]float64(nil), sortedOrUnsorted...)
	sort.Float64s(cp)
	p50 = cp[(len(cp)-1)/2]
	p99Idx := (len(cp) * 99) / 100
	if p99Idx >= len(cp) {
		p99Idx = len(cp) - 1
	}
	p99 = cp[p99Idx]
	return p50, p99
}

// Reset clears counters and latency samples for the next benchmark phase.
func (c *CountingObjectStore) Reset() {
	c.puts.Store(0)
	c.putIfNotExists.Store(0)
	c.putIfMatch.Store(0)
	c.casConflicts.Store(0)
	c.gets.Store(0)
	c.getRanges.Store(0)
	c.heads.Store(0)
	c.deletes.Store(0)
	c.lists.Store(0)
	c.bytesUploaded.Store(0)
	c.bytesDownloaded.Store(0)
	c.latMu.Lock()
	c.writeLatsMs = nil
	c.latMu.Unlock()
}
