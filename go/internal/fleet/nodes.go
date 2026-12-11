package fleet

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

// NodeRecord describes a camelrund worker registered in the shared bucket for signed owner routing.
type NodeRecord struct {
	NodeID    string `json:"nodeId"`
	URL       string `json:"url"`
	UpdatedAt int64  `json:"updatedAt"`
	ExpiresAt int64  `json:"expiresAt"`
}

func nodeKey(nodeID string) string {
	return "fleet/nodes/" + nodeID + ".json"
}

func agentLeaseObjKey(agentID string) string {
	return "agents/" + agentID + "/lease.json"
}

type cachedOwner struct {
	ownerID   string
	url       string
	epoch     int64
	expiresAt time.Time
}

// Registry discovers current agent lease owners and their advertise URLs purely via ObjectStore records.
type Registry struct {
	blobs             store.ObjectStore
	selfID            string
	selfURL           string
	nodeTTL           time.Duration
	heartbeatInterval time.Duration

	ownerMu    sync.Mutex
	ownerCache map[string]cachedOwner
}

// NewRegistry constructs a bucket-backed node and owner registry.
func NewRegistry(blobs store.ObjectStore, selfID, selfURL string, nodeTTL, heartbeat time.Duration) *Registry {
	if nodeTTL <= 0 {
		nodeTTL = 10 * time.Second
	}
	if heartbeat <= 0 {
		heartbeat = 2 * time.Second
	}
	return &Registry{
		blobs:             blobs,
		selfID:            selfID,
		selfURL:           strings.TrimRight(selfURL, "/"),
		nodeTTL:           nodeTTL,
		heartbeatInterval: heartbeat,
		ownerCache:        make(map[string]cachedOwner),
	}
}

// SelfID returns this worker's node identifier.
func (r *Registry) SelfID() string { return r.selfID }

// RegisterOnce writes or refreshes this node's registration record in the bucket.
func (r *Registry) RegisterOnce(ctx context.Context) error {
	if r.selfID == "" || r.selfURL == "" {
		return nil
	}
	now := time.Now().UnixMilli()
	rec := NodeRecord{
		NodeID:    r.selfID,
		URL:       r.selfURL,
		UpdatedAt: now,
		ExpiresAt: now + r.nodeTTL.Milliseconds(),
	}
	b, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	_, err = r.blobs.Put(ctx, nodeKey(r.selfID), b, "application/json")
	return err
}

// Deregister removes this node's registration record on graceful shutdown.
func (r *Registry) Deregister(ctx context.Context) {
	if r.selfID == "" {
		return
	}
	_ = r.blobs.Delete(ctx, nodeKey(r.selfID))
}

// StartHeartbeat maintains this node's registration in the bucket until ctx is cancelled,
// returning a channel closed after Deregister completes.
func (r *Registry) StartHeartbeat(ctx context.Context) <-chan struct{} {
	done := make(chan struct{})
	_ = r.RegisterOnce(ctx)
	go func() {
		defer close(done)
		ticker := time.NewTicker(r.heartbeatInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				r.Deregister(shutCtx)
				cancel()
				return
			case <-ticker.C:
				_ = r.RegisterOnce(ctx)
			}
		}
	}()
	return done
}

// LookupNode returns a specific live node's record if present and unexpired.
func (r *Registry) LookupNode(ctx context.Context, nodeID string) (NodeRecord, bool) {
	if nodeID == "" {
		return NodeRecord{}, false
	}
	raw, _, err := r.blobs.Get(ctx, nodeKey(nodeID))
	if err != nil {
		return NodeRecord{}, false
	}
	var rec NodeRecord
	if json.Unmarshal(raw, &rec) != nil {
		return NodeRecord{}, false
	}
	if rec.ExpiresAt <= time.Now().UnixMilli() || rec.URL == "" {
		return NodeRecord{}, false
	}
	return rec, true
}

// InvalidateOwner evicts cached owner routing info for agentID.
func (r *Registry) InvalidateOwner(agentID string) {
	r.ownerMu.Lock()
	delete(r.ownerCache, agentID)
	r.ownerMu.Unlock()
}

// ResolveAgentOwner finds the current live lease owner URL for agentID (remote=false if unowned or owned locally).
func (r *Registry) ResolveAgentOwner(ctx context.Context, agentID string) (ownerID string, ownerURL string, epoch int64, remote bool) {
	nowTime := time.Now()
	r.ownerMu.Lock()
	if ce, ok := r.ownerCache[agentID]; ok && nowTime.Before(ce.expiresAt) {
		r.ownerMu.Unlock()
		return ce.ownerID, ce.url, ce.epoch, ce.ownerID != "" && ce.ownerID != r.selfID && ce.url != ""
	}
	r.ownerMu.Unlock()

	raw, _, err := r.blobs.Get(ctx, agentLeaseObjKey(agentID))
	if err != nil {
		if errors.Is(err, store.ErrObjectNotFound) {
			return "", "", 0, false
		}
		return "", "", 0, false
	}
	var lease model.AgentLease
	if json.Unmarshal(raw, &lease) != nil {
		return "", "", 0, false
	}
	nowMs := nowTime.UnixMilli()
	if lease.ExpiresAt <= nowMs || lease.OwnerID == "" {
		return "", "", lease.Epoch, false
	}
	if lease.OwnerID == r.selfID {
		return r.selfID, r.selfURL, lease.Epoch, false
	}

	node, ok := r.LookupNode(ctx, lease.OwnerID)
	if !ok {
		return lease.OwnerID, "", lease.Epoch, false
	}

	cacheTTL := min(250*time.Millisecond, time.Duration(lease.ExpiresAt-nowMs)*time.Millisecond)
	r.ownerMu.Lock()
	r.ownerCache[agentID] = cachedOwner{
		ownerID:   lease.OwnerID,
		url:       node.URL,
		epoch:     lease.Epoch,
		expiresAt: nowTime.Add(cacheTTL),
	}
	r.ownerMu.Unlock()
	return lease.OwnerID, node.URL, lease.Epoch, true
}
