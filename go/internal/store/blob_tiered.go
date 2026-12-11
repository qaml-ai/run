package store

import (
	"context"
	"errors"
	"io"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// TieredPromoteMode selects how TieredObjectStore copies writes from Hot (Express) to Cold (Standard).
type TieredPromoteMode string

const (
	PromoteAsync TieredPromoteMode = "async"
	PromoteSync  TieredPromoteMode = "sync"
)

// TieredConfig configures TieredObjectStore wrapping Hot (S3 Express) and Cold (S3 Standard / R2).
type TieredConfig struct {
	Hot             ObjectStore
	Cold            ObjectStore
	Mode            TieredPromoteMode
	PromoteInterval time.Duration
	// BillingSync forces critical billing objects (settlement outbox, pending costs, tenant ledger)
	// to write synchronously to Cold even when Mode == PromoteAsync, ensuring 0 billing loss on Express zone loss.
	BillingSync bool
}

// TieredStats exposes promotion queue and lag metrics for observability and bake-off reporting.
type TieredStats struct {
	Mode              TieredPromoteMode `json:"mode"`
	PendingKeys       int               `json:"pendingKeys"`
	PromotedWrites    int64             `json:"promotedWrites"`
	PromotedDeletes   int64             `json:"promotedDeletes"`
	SyncBillingWrites int64             `json:"syncBillingWrites"`
	LastPromoteLagMs  int64             `json:"lastPromoteLagMs"`
	MaxPromoteLagMs   int64             `json:"maxPromoteLagMs"`
}

type tieredDirtyOp struct {
	delete      bool
	data        []byte
	contentType string
	queuedAt    time.Time
}

// TieredObjectStore writes through Hot (low-latency S3 Express) and promotes to Cold (durable Standard/R2)
// either synchronously (zero zone-loss window) or asynchronously (bounded promotion lag, billing keys always synced).
type TieredObjectStore struct {
	hot             ObjectStore
	cold            ObjectStore
	mode            TieredPromoteMode
	promoteInterval time.Duration
	billingSync     bool

	dirtyMu sync.Mutex
	dirty   map[string]tieredDirtyOp

	flushMu sync.Mutex

	paused          atomic.Bool
	promotedWrites  atomic.Int64
	promotedDeletes atomic.Int64
	syncBilling     atomic.Int64
	lastLagMs       atomic.Int64
	maxLagMs        atomic.Int64

	stopOnce sync.Once
	stopCh   chan struct{}
	doneCh   chan struct{}
}

// NewTieredObjectStore creates a TieredObjectStore and starts the async promoter when Mode == PromoteAsync.
func NewTieredObjectStore(cfg TieredConfig) *TieredObjectStore {
	mode := cfg.Mode
	if mode == "" {
		mode = PromoteAsync
	}
	interval := cfg.PromoteInterval
	if interval <= 0 {
		interval = 250 * time.Millisecond
	}
	ts := &TieredObjectStore{
		hot:             cfg.Hot,
		cold:            cfg.Cold,
		mode:            mode,
		promoteInterval: interval,
		billingSync:     cfg.BillingSync,
		dirty:           make(map[string]tieredDirtyOp),
		stopCh:          make(chan struct{}),
		doneCh:          make(chan struct{}),
	}
	if mode == PromoteAsync {
		go ts.promoteLoop()
	} else {
		close(ts.doneCh)
	}
	return ts
}

// PauseAsyncPromotion pauses or resumes background promotion (used to test Express zone-loss windows).
func (t *TieredObjectStore) PauseAsyncPromotion(pause bool) {
	t.paused.Store(pause)
}

func isBillingCriticalKey(key string) bool {
	if strings.HasPrefix(key, "outbox/settlements/") || strings.HasPrefix(key, "pending_costs/") {
		return true
	}
	return strings.HasPrefix(key, "tenants/") && strings.Contains(key, "/ledger/")
}

func (t *TieredObjectStore) shouldSyncCold(key string) bool {
	if t.mode == PromoteSync {
		return true
	}
	return t.billingSync && isBillingCriticalKey(key)
}

func (t *TieredObjectStore) Put(ctx context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	meta, err := t.hot.Put(ctx, key, data, contentType)
	if err != nil {
		return ObjectMeta{}, err
	}
	return t.handleWritePromotion(ctx, key, data, contentType, meta)
}

func (t *TieredObjectStore) PutIfNotExists(ctx context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	// If key wasn't in Hot yet (e.g. cold recovery / Express zone wipe), ensure Hot is warm from Cold first!
	if _, hErr := t.hot.Head(ctx, key); errors.Is(hErr, ErrObjectNotFound) {
		if cData, cMeta, cErr := t.cold.Get(ctx, key); cErr == nil {
			_, _ = t.hot.PutIfNotExists(ctx, key, cData, cMeta.ContentType)
			return ObjectMeta{}, ErrPreconditionFailed
		}
	}
	meta, err := t.hot.PutIfNotExists(ctx, key, data, contentType)
	if err != nil {
		return ObjectMeta{}, err
	}
	return t.handleWritePromotion(ctx, key, data, contentType, meta)
}

func (t *TieredObjectStore) PutIfMatch(ctx context.Context, key string, etag string, data []byte, contentType string) (ObjectMeta, error) {
	meta, err := t.hot.PutIfMatch(ctx, key, etag, data, contentType)
	if err != nil {
		return ObjectMeta{}, err
	}
	return t.handleWritePromotion(ctx, key, data, contentType, meta)
}

func (t *TieredObjectStore) handleWritePromotion(ctx context.Context, key string, data []byte, contentType string, meta ObjectMeta) (ObjectMeta, error) {
	if t.shouldSyncCold(key) {
		if _, cErr := t.cold.Put(ctx, key, data, contentType); cErr != nil {
			return ObjectMeta{}, cErr
		}
		if t.mode == PromoteAsync && isBillingCriticalKey(key) {
			t.syncBilling.Add(1)
		}
		t.promotedWrites.Add(1)
		t.dirtyMu.Lock()
		delete(t.dirty, key)
		t.dirtyMu.Unlock()
		return meta, nil
	}
	cp := append([]byte(nil), data...)
	t.dirtyMu.Lock()
	t.dirty[key] = tieredDirtyOp{
		data:        cp,
		contentType: contentType,
		queuedAt:    time.Now(),
	}
	t.dirtyMu.Unlock()
	return meta, nil
}

func (t *TieredObjectStore) Get(ctx context.Context, key string) ([]byte, ObjectMeta, error) {
	data, meta, err := t.hot.Get(ctx, key)
	if err == nil {
		return data, meta, nil
	}
	if !errors.Is(err, ErrObjectNotFound) {
		return nil, ObjectMeta{}, err
	}
	// Fallback to Cold (e.g. after Express zone loss or cold start), backfilling Hot so subsequent PutIfMatch has an ETag.
	cData, cMeta, cErr := t.cold.Get(ctx, key)
	if cErr != nil {
		return nil, ObjectMeta{}, cErr
	}
	if hMeta, pErr := t.hot.PutIfNotExists(ctx, key, cData, cMeta.ContentType); pErr == nil {
		return cData, hMeta, nil
	}
	if _, hMeta, hErr := t.hot.Get(ctx, key); hErr == nil {
		return cData, hMeta, nil
	}
	return cData, cMeta, nil
}

func (t *TieredObjectStore) GetRange(ctx context.Context, key string, offset, limit int64) (io.ReadCloser, ObjectMeta, error) {
	rc, meta, err := t.hot.GetRange(ctx, key, offset, limit)
	if err == nil {
		return rc, meta, nil
	}
	if !errors.Is(err, ErrObjectNotFound) {
		return nil, ObjectMeta{}, err
	}
	return t.cold.GetRange(ctx, key, offset, limit)
}

func (t *TieredObjectStore) Head(ctx context.Context, key string) (ObjectMeta, error) {
	meta, err := t.hot.Head(ctx, key)
	if err == nil {
		return meta, nil
	}
	if !errors.Is(err, ErrObjectNotFound) {
		return ObjectMeta{}, err
	}
	return t.cold.Head(ctx, key)
}

func (t *TieredObjectStore) Delete(ctx context.Context, key string) error {
	if err := t.hot.Delete(ctx, key); err != nil {
		return err
	}
	if t.shouldSyncCold(key) {
		if err := t.cold.Delete(ctx, key); err != nil {
			return err
		}
		t.promotedDeletes.Add(1)
		t.dirtyMu.Lock()
		delete(t.dirty, key)
		t.dirtyMu.Unlock()
		return nil
	}
	t.dirtyMu.Lock()
	t.dirty[key] = tieredDirtyOp{delete: true, queuedAt: time.Now()}
	t.dirtyMu.Unlock()
	return nil
}

func (t *TieredObjectStore) List(ctx context.Context, prefix, startAfter string, limit int) ([]ObjectMeta, error) {
	hotItems, err := t.hot.List(ctx, prefix, startAfter, limit)
	if err != nil {
		return nil, err
	}
	coldItems, err := t.cold.List(ctx, prefix, startAfter, limit)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]ObjectMeta, len(hotItems)+len(coldItems))
	for _, m := range coldItems {
		if startAfter != "" && m.Key <= startAfter {
			continue
		}
		seen[m.Key] = m
	}
	for _, m := range hotItems {
		if startAfter != "" && m.Key <= startAfter {
			continue
		}
		seen[m.Key] = m
	}
	// Exclude keys with pending local deletes not yet promoted to Cold.
	t.dirtyMu.Lock()
	for k, op := range t.dirty {
		if op.delete {
			delete(seen, k)
		}
	}
	t.dirtyMu.Unlock()

	keys := make([]string, 0, len(seen))
	for k := range seen {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if limit > 0 && len(keys) > limit {
		keys = keys[:limit]
	}
	out := make([]ObjectMeta, 0, len(keys))
	for _, k := range keys {
		out = append(out, seen[k])
	}
	return out, nil
}

func (t *TieredObjectStore) promoteLoop() {
	defer close(t.doneCh)
	ticker := time.NewTicker(t.promoteInterval)
	defer ticker.Stop()
	for {
		select {
		case <-t.stopCh:
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = t.Flush(ctx)
			cancel()
			return
		case <-ticker.C:
			if !t.paused.Load() {
				_ = t.Flush(context.Background())
			}
		}
	}
}

// Flush synchronously promotes all currently queued async dirty writes/deletes from Hot to Cold.
func (t *TieredObjectStore) Flush(ctx context.Context) error {
	t.flushMu.Lock()
	defer t.flushMu.Unlock()

	t.dirtyMu.Lock()
	if len(t.dirty) == 0 {
		t.dirtyMu.Unlock()
		return nil
	}
	snapshot := make(map[string]tieredDirtyOp, len(t.dirty))
	for k, v := range t.dirty {
		snapshot[k] = v
	}
	t.dirtyMu.Unlock()

	keys := make([]string, 0, len(snapshot))
	for k := range snapshot {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	for _, k := range keys {
		op := snapshot[k]
		var err error
		if op.delete {
			err = t.cold.Delete(ctx, k)
			if err == nil {
				t.promotedDeletes.Add(1)
			}
		} else {
			_, err = t.cold.Put(ctx, k, op.data, op.contentType)
			if err == nil {
				t.promotedWrites.Add(1)
			}
		}
		if err != nil {
			return err
		}
		lag := time.Since(op.queuedAt).Milliseconds()
		t.lastLagMs.Store(lag)
		for {
			prev := t.maxLagMs.Load()
			if lag <= prev || t.maxLagMs.CompareAndSwap(prev, lag) {
				break
			}
		}
		t.dirtyMu.Lock()
		if cur, ok := t.dirty[k]; ok && cur.queuedAt.Equal(op.queuedAt) {
			delete(t.dirty, k)
		}
		t.dirtyMu.Unlock()
	}
	return nil
}

// Close stops the background promoter and flushes remaining queued writes to Cold.
func (t *TieredObjectStore) Close() {
	t.stopOnce.Do(func() {
		close(t.stopCh)
	})
	<-t.doneCh
}

// Stats returns a point-in-time snapshot of tiered promotion status and lag.
func (t *TieredObjectStore) Stats() TieredStats {
	t.dirtyMu.Lock()
	pend := len(t.dirty)
	t.dirtyMu.Unlock()
	return TieredStats{
		Mode:              t.mode,
		PendingKeys:       pend,
		PromotedWrites:    t.promotedWrites.Load(),
		PromotedDeletes:   t.promotedDeletes.Load(),
		SyncBillingWrites: t.syncBilling.Load(),
		LastPromoteLagMs:  t.lastLagMs.Load(),
		MaxPromoteLagMs:   t.maxLagMs.Load(),
	}
}
