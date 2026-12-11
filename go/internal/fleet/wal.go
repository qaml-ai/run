package fleet

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

// WALRecord represents one peer-replicated fenced commit stored fsync-durably on local disk.
type WALRecord struct {
	AgentID   string                     `json:"agentId"`
	OwnerID   string                     `json:"ownerId"`
	Epoch     int64                      `json:"epoch"`
	CommitSeq int64                      `json:"commitSeq"`
	HeadKey   string                     `json:"headKey"`
	HeadBody  json.RawMessage            `json:"headBody"`
	Segments  []s3store.FleetSegmentBlob `json:"segments,omitempty"`
	EntrySeq  int64                      `json:"entrySeq"`
	EventSeq  int64                      `json:"eventSeq"`
	UpdatedAt int64                      `json:"updatedAt"`
}

// WALStore persists replicated commit batches to local filesystem with atomic temp+fsync+rename+dirsync
// and maintains a monotonic per-agent fenced epoch to reject stale owners across restarts.
type WALStore struct {
	root string
	mu   sync.Map // agentID -> *sync.Mutex
}

// NewWALStore creates a WALStore rooted at dir.
func NewWALStore(dir string) (*WALStore, error) {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, err
	}
	return &WALStore{root: dir}, nil
}

func (w *WALStore) agentLock(agentID string) *sync.Mutex {
	v, _ := w.mu.LoadOrStore(agentID, &sync.Mutex{})
	return v.(*sync.Mutex)
}

func (w *WALStore) agentDir(agentID string) string {
	enc := base64.RawURLEncoding.EncodeToString([]byte(agentID))
	return filepath.Join(w.root, enc)
}

func writeAtomicFsync(dir, finalName string, data []byte) error {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	tmpPath := filepath.Join(dir, fmt.Sprintf(".tmp_%s_%d", finalName, os.Getpid()))
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	finalPath := filepath.Join(dir, finalName)
	if err := os.Rename(tmpPath, finalPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if df, err := os.Open(dir); err == nil {
		_ = df.Sync()
		_ = df.Close()
	}
	return nil
}

func (w *WALStore) readFencedEpochLocked(dir string) int64 {
	b, err := os.ReadFile(filepath.Join(dir, "fence.epoch"))
	if err != nil {
		return 0
	}
	v, _ := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
	return v
}

// FenceEpoch advances the persisted minimum allowed epoch for agentID so any delayed RPC from
// a superseded owner (epoch < minEpoch) is rejected with store.ErrLeaseLost.
func (w *WALStore) FenceEpoch(agentID string, minEpoch int64) error {
	mu := w.agentLock(agentID)
	mu.Lock()
	defer mu.Unlock()
	dir := w.agentDir(agentID)
	cur := w.readFencedEpochLocked(dir)
	if minEpoch <= cur {
		return nil
	}
	return writeAtomicFsync(dir, "fence.epoch", []byte(strconv.FormatInt(minEpoch, 10)))
}

// AppendAndFsync durably writes rec to disk unless rec.Epoch has been fenced by a higher epoch.
func (w *WALStore) AppendAndFsync(rec WALRecord) error {
	if rec.AgentID == "" || rec.Epoch <= 0 {
		return store.ErrLeaseLost
	}
	mu := w.agentLock(rec.AgentID)
	mu.Lock()
	defer mu.Unlock()

	dir := w.agentDir(rec.AgentID)
	if fenced := w.readFencedEpochLocked(dir); rec.Epoch < fenced {
		return store.ErrLeaseLost
	}
	b, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	name := fmt.Sprintf("e%010d_s%010d.wal", rec.Epoch, rec.CommitSeq)
	return writeAtomicFsync(dir, name, b)
}

// ListUnuploaded returns all un-ACKed WAL records for agentID with Epoch >= minEpoch, sorted by (Epoch, CommitSeq).
func (w *WALStore) ListUnuploaded(agentID string, minEpoch int64) ([]WALRecord, error) {
	mu := w.agentLock(agentID)
	mu.Lock()
	defer mu.Unlock()

	dir := w.agentDir(agentID)
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var out []WALRecord
	for _, ent := range entries {
		name := ent.Name()
		if !strings.HasSuffix(name, ".wal") || strings.HasPrefix(name, ".tmp_") {
			continue
		}
		raw, rErr := os.ReadFile(filepath.Join(dir, name))
		if rErr != nil {
			continue
		}
		var rec WALRecord
		if json.Unmarshal(raw, &rec) != nil {
			continue
		}
		if minEpoch > 0 && rec.Epoch < minEpoch {
			continue
		}
		out = append(out, rec)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Epoch != out[j].Epoch {
			return out[i].Epoch < out[j].Epoch
		}
		return out[i].CommitSeq < out[j].CommitSeq
	})
	return out, nil
}

// MarkUploaded prunes peer WAL records that are durably committed to the bucket up to (epoch, maxCommitSeq).
func (w *WALStore) MarkUploaded(agentID string, epoch, maxCommitSeq int64) error {
	mu := w.agentLock(agentID)
	mu.Lock()
	defer mu.Unlock()

	dir := w.agentDir(agentID)
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	for _, ent := range entries {
		name := ent.Name()
		if !strings.HasSuffix(name, ".wal") || strings.HasPrefix(name, ".tmp_") {
			continue
		}
		raw, rErr := os.ReadFile(filepath.Join(dir, name))
		if rErr != nil {
			continue
		}
		var rec WALRecord
		if json.Unmarshal(raw, &rec) != nil {
			continue
		}
		if rec.Epoch < epoch || (rec.Epoch == epoch && rec.CommitSeq <= maxCommitSeq) {
			_ = os.Remove(filepath.Join(dir, name))
		}
	}
	return nil
}
