// Package s3store implements store.Store purely on top of store.ObjectStore
// using S3 conditional writes (If-None-Match: * and If-Match ETag CAS),
// single-writer lease epoch fencing, immutable batched journal segments,
// and time-bucketed durable timer objects — with zero SQL databases.
package s3store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	mrand "math/rand"
	"sync"
	"sync/atomic"
	"time"

	"github.com/qaml-ai/run/go/internal/store"
)

// QueueShardCount shards runnable-queue and timer prefixes into 16 hex buckets (`0`..`f`)
// so independent worker pods can claim disjoint key ranges instead of contending on one prefix.
const QueueShardCount = 16

// Options tunes s3store journal segment batching, compaction thresholds, and optional fleet replication.
type Options struct {
	JournalBatchEvents int
	JournalBatchMs     int
	Fleet              FleetHooks
}

// Store implements store.Store on any S3-compatible ObjectStore (S3, R2, MinIO, FS, Mem, Express, Tiered, Azure).
type Store struct {
	blobs              store.ObjectStore
	journalBatchEvents int
	journalBatchMs     int
	fleet              FleetHooks

	cursorMu        sync.Mutex
	runnableCursors [QueueShardCount]string
	timerCursors    [QueueShardCount]string
	runnableShard   atomic.Uint64
	timerShard      atomic.Uint64
}

// New constructs a Store backed by blobs.
func New(blobs store.ObjectStore, opts ...Options) *Store {
	batchEvents := 32
	batchMs := 250
	var fleetHooks FleetHooks
	if len(opts) > 0 {
		if opts[0].JournalBatchEvents > 0 {
			batchEvents = opts[0].JournalBatchEvents
		}
		if opts[0].JournalBatchMs > 0 {
			batchMs = opts[0].JournalBatchMs
		}
		fleetHooks = opts[0].Fleet
	}
	st := &Store{
		blobs:              blobs,
		journalBatchEvents: batchEvents,
		journalBatchMs:     batchMs,
		fleet:              fleetHooks,
	}
	var seed [16]byte
	if _, err := rand.Read(seed[:]); err == nil {
		st.runnableShard.Store(binary.LittleEndian.Uint64(seed[:8]))
		st.timerShard.Store(binary.LittleEndian.Uint64(seed[8:]))
	}
	return st
}

// SetFleetHooks attaches or replaces the FleetHooks instance (typically before starting HTTP/worker loops).
func (s *Store) SetFleetHooks(f FleetHooks) {
	s.fleet = f
}

// Blobs returns the underlying ObjectStore for fleet/admin helpers.
func (s *Store) Blobs() store.ObjectStore {
	return s.blobs
}

// Migrate is a no-op for schema-less object storage.
func (s *Store) Migrate(context.Context) error { return nil }

// Close is a no-op for stateless object storage clients.
func (s *Store) Close() error { return nil }

// Ping verifies ObjectStore connectivity with a lightweight bounded List call.
func (s *Store) Ping(ctx context.Context) error {
	_, err := s.blobs.List(ctx, "__ping_probe__", "", 1)
	return err
}

func urlSafe(v string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(v))
}

func hashHex(v string) string {
	sum := sha256.Sum256([]byte(v))
	return hex.EncodeToString(sum[:])
}

func getJSON[T any](ctx context.Context, blobs store.ObjectStore, key string) (T, string, error) {
	var zero T
	raw, meta, err := blobs.Get(ctx, key)
	if err != nil {
		return zero, "", err
	}
	if err := json.Unmarshal(raw, &zero); err != nil {
		return zero, "", fmt.Errorf("decode %s: %w", key, err)
	}
	return zero, meta.ETag, nil
}

func putJSON[T any](ctx context.Context, blobs store.ObjectStore, key string, val T) (store.ObjectMeta, error) {
	b, err := json.Marshal(val)
	if err != nil {
		return store.ObjectMeta{}, err
	}
	return blobs.Put(ctx, key, b, "application/json")
}

func putJSONIfNotExists[T any](ctx context.Context, blobs store.ObjectStore, key string, val T) (store.ObjectMeta, error) {
	b, err := json.Marshal(val)
	if err != nil {
		return store.ObjectMeta{}, err
	}
	return blobs.PutIfNotExists(ctx, key, b, "application/json")
}

// casJSON performs an optimistic read-modify-write loop over an ObjectStore object using If-Match.
// Business/domain errors returned from mutate are propagated immediately without retry.
func casJSON[T any](ctx context.Context, blobs store.ObjectStore, key string, initFn func() *T, mutate func(*T) error) (T, error) {
	var zero T
	for attempt := 0; attempt < 64; attempt++ {
		if ctx.Err() != nil {
			return zero, ctx.Err()
		}
		raw, meta, err := blobs.Get(ctx, key)
		if errors.Is(err, store.ErrObjectNotFound) {
			if initFn == nil {
				return zero, store.ErrNotFound
			}
			doc := initFn()
			if err := mutate(doc); err != nil {
				return zero, err
			}
			b, mErr := json.Marshal(doc)
			if mErr != nil {
				return zero, mErr
			}
			_, pErr := blobs.PutIfNotExists(ctx, key, b, "application/json")
			if errors.Is(pErr, store.ErrPreconditionFailed) {
				backoffCAS(ctx, attempt)
				continue
			}
			if pErr != nil {
				return zero, pErr
			}
			return *doc, nil
		}
		if err != nil {
			return zero, err
		}

		var doc T
		if err := json.Unmarshal(raw, &doc); err != nil {
			return zero, fmt.Errorf("decode %s: %w", key, err)
		}
		if err := mutate(&doc); err != nil {
			return zero, err
		}
		b, mErr := json.Marshal(doc)
		if mErr != nil {
			return zero, mErr
		}
		_, pErr := blobs.PutIfMatch(ctx, key, meta.ETag, b, "application/json")
		if errors.Is(pErr, store.ErrPreconditionFailed) {
			backoffCAS(ctx, attempt)
			continue
		}
		if pErr != nil {
			return zero, pErr
		}
		return doc, nil
	}
	return zero, fmt.Errorf("cas %s exceeded retry budget", key)
}

func backoffCAS(ctx context.Context, attempt int) {
	d := time.Duration(2+min(attempt*2, 80)+mrand.Intn(8)) * time.Millisecond
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}
