package fleet

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

type agentReplState struct {
	mu          sync.Mutex
	ownerID     string
	epoch       int64
	fenced      bool
	fencedEpoch int64
	commitSeq   int64
	latestHead  []byte
	latestETag  string
	segCache    map[string][]byte
	pending     []WALRecord
}

// ReplicatorStats captures fleet durability operations and latency samples for bake-off reporting.
type ReplicatorStats struct {
	PeerAcks          int64     `json:"peerAcks"`
	BucketFallbacks   int64     `json:"bucketFallbacks"`
	AsyncUploads      int64     `json:"asyncUploads"`
	TakeoverRecoveries int64    `json:"takeoverRecoveries"`
	RecoveredRecords  int64     `json:"recoveredRecords"`
	CommitLatenciesMs []float64 `json:"commitLatenciesMs"`
}

// Replicator implements s3store.FleetHooks:
// - journal commits replicate to 1-2 peer nodes (fsync WAL) and ack at the first of peer ack or bucket CAS;
// - async background FIFO uploader mirrors peer-acked segments & head to the bucket with epoch fencing;
// - lease takeover gathers un-uploaded WAL records from peers (and fences stale epochs) before opening head.json.
type Replicator struct {
	cfg      config.Config
	blobs    store.ObjectStore
	wal      *WALStore
	nodes    *Registry
	client   *http.Client
	replay   *ReplayGuard
	enabled  atomic.Bool

	agentsMu sync.Mutex
	agents   map[string]*agentReplState

	uploadCh   chan string
	uploadWg   sync.WaitGroup
	stopOnce   sync.Once
	stopCh     chan struct{}

	peerAcks           atomic.Int64
	bucketFallbacks    atomic.Int64
	asyncUploads       atomic.Int64
	takeoverRecoveries atomic.Int64
	recoveredRecords   atomic.Int64
	latMu              sync.Mutex
	commitLatsMs       []float64
}

// NewReplicator constructs a fleet WAL replicator & async bucket uploader.
func NewReplicator(cfg config.Config, blobs store.ObjectStore, wal *WALStore, nodes *Registry) *Replicator {
	rep := &Replicator{
		cfg:    cfg,
		blobs:  blobs,
		wal:    wal,
		nodes:  nodes,
		client: &http.Client{Timeout: 4 * time.Second},
		replay: NewReplayGuard(),
		agents: make(map[string]*agentReplState),
		uploadCh: make(chan string, 256),
		stopCh: make(chan struct{}),
	}
	rep.enabled.Store(cfg.DurabilityMode == "fleet")
	return rep
}

// Enabled reports whether DURABILITY=fleet is active.
func (r *Replicator) Enabled() bool {
	return r != nil && r.enabled.Load()
}

// Start launches the background FIFO bucket upload loop and node heartbeat.
func (r *Replicator) Start(ctx context.Context) {
	if r.nodes != nil {
		r.nodes.StartHeartbeat(ctx)
	}
	if !r.Enabled() {
		return
	}
	r.uploadWg.Add(1)
	go r.uploadLoop(ctx)
}

// Close stops background uploaders and deregisters the node record.
func (r *Replicator) Close() {
	r.stopOnce.Do(func() {
		close(r.stopCh)
	})
	r.uploadWg.Wait()
	if r.nodes != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		r.nodes.Deregister(ctx)
		cancel()
	}
}

// Stats returns metrics accumulated by the Replicator.
func (r *Replicator) Stats() ReplicatorStats {
	r.latMu.Lock()
	lats := append([]float64(nil), r.commitLatsMs...)
	r.latMu.Unlock()
	sort.Float64s(lats)
	return ReplicatorStats{
		PeerAcks:           r.peerAcks.Load(),
		BucketFallbacks:    r.bucketFallbacks.Load(),
		AsyncUploads:       r.asyncUploads.Load(),
		TakeoverRecoveries: r.takeoverRecoveries.Load(),
		RecoveredRecords:   r.recoveredRecords.Load(),
		CommitLatenciesMs:  lats,
	}
}

func (r *Replicator) getAgentState(agentID string) *agentReplState {
	r.agentsMu.Lock()
	defer r.agentsMu.Unlock()
	st, ok := r.agents[agentID]
	if !ok {
		st = &agentReplState{segCache: make(map[string][]byte)}
		r.agents[agentID] = st
	}
	return st
}

// ReadOwnedHead returns the latest owner-committed agentHead if ahead of or cached on this owner.
func (r *Replicator) ReadOwnedHead(agentID string) ([]byte, string, bool) {
	if !r.Enabled() {
		return nil, "", false
	}
	st := r.getAgentState(agentID)
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.fenced || len(st.latestHead) == 0 {
		return nil, "", false
	}
	cp := append([]byte(nil), st.latestHead...)
	return cp, st.latestETag, true
}

// ReadOwnedBlob serves immutable segments committed via peer ack before async bucket upload completes.
func (r *Replicator) ReadOwnedBlob(key string) ([]byte, bool) {
	if !r.Enabled() {
		return nil, false
	}
	r.agentsMu.Lock()
	states := make([]*agentReplState, 0, len(r.agents))
	for _, st := range r.agents {
		states = append(states, st)
	}
	r.agentsMu.Unlock()

	for _, st := range states {
		st.mu.Lock()
		if !st.fenced {
			if raw, ok := st.segCache[key]; ok {
				cp := append([]byte(nil), raw...)
				st.mu.Unlock()
				return cp, true
			}
		}
		st.mu.Unlock()
	}
	return nil, false
}

// InvalidateAgent drops cached owner state on lease release or fencing rejection.
func (r *Replicator) InvalidateAgent(agentID string) {
	if r == nil {
		return
	}
	st := r.getAgentState(agentID)
	st.mu.Lock()
	st.latestHead = nil
	st.latestETag = ""
	st.pending = nil
	st.segCache = make(map[string][]byte)
	st.fenced = true
	st.mu.Unlock()
	if r.nodes != nil {
		r.nodes.InvalidateOwner(agentID)
	}
}

// FlushAgent waits until queued async uploads for agentID drain to the bucket (used before clean lease release).
func (r *Replicator) FlushAgent(ctx context.Context, agentID string) error {
	if !r.Enabled() {
		return nil
	}
	st := r.getAgentState(agentID)
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		st.mu.Lock()
		n := len(st.pending)
		fenced := st.fenced
		st.mu.Unlock()
		if n == 0 || fenced {
			return nil
		}
		if err := r.flushOneAgent(ctx, agentID); err != nil {
			return err
		}
	}
}

func (r *Replicator) recordLat(d time.Duration) {
	r.latMu.Lock()
	r.commitLatsMs = append(r.commitLatsMs, float64(d.Microseconds())/1000.0)
	r.latMu.Unlock()
}

// CommitFenced replicates a fenced commit to peers (fsync) raced with bucket CAS fallback.
// Never acknowledges a write before it is durable on at least one peer disk WAL or in the bucket.
func (r *Replicator) CommitFenced(ctx context.Context, batch s3store.FleetCommitBatch) (s3store.FleetCommitResult, error) {
	t0 := time.Now()
	st := r.getAgentState(batch.AgentID)

	st.mu.Lock()
	if batch.Epoch < st.fencedEpoch || (st.fenced && batch.Epoch <= st.epoch) {
		st.mu.Unlock()
		return s3store.FleetCommitResult{}, store.ErrLeaseLost
	}
	if batch.Epoch > st.epoch {
		st.epoch = batch.Epoch
		st.ownerID = batch.OwnerID
		st.fenced = false
		st.commitSeq = 0
		st.pending = nil
		st.latestHead = nil
		st.latestETag = ""
	} else if st.ownerID == "" {
		st.ownerID = batch.OwnerID
	} else if st.ownerID != batch.OwnerID {
		st.mu.Unlock()
		return s3store.FleetCommitResult{}, store.ErrLeaseLost
	}

	// Ensure optimistic concurrency against cached local owner state if two goroutines raced.
	if len(st.latestHead) > 0 {
		curEnt, curEv, curUpd, ok := s3store.ExtractHeadSeqs(st.latestHead)
		if ok && (batch.EntrySeq < curEnt || batch.EventSeq < curEv || (batch.EntrySeq == curEnt && batch.EventSeq == curEv && batch.UpdatedAt < curUpd)) {
			st.mu.Unlock()
			return s3store.FleetCommitResult{}, store.ErrConflict
		}
	}

	st.commitSeq++
	walRec := WALRecord{
		AgentID:   batch.AgentID,
		OwnerID:   batch.OwnerID,
		Epoch:     batch.Epoch,
		CommitSeq: st.commitSeq,
		HeadKey:   batch.HeadKey,
		HeadBody:  append([]byte(nil), batch.HeadBody...),
		Segments:  append([]s3store.FleetSegmentBlob(nil), batch.Segments...),
		EntrySeq:  batch.EntrySeq,
		EventSeq:  batch.EventSeq,
		UpdatedAt: batch.UpdatedAt,
	}

	var peers []NodeRecord
	if r.nodes != nil {
		if lp, err := r.nodes.LivePeers(ctx); err == nil {
			peers = lp
		}
	}
	repFactor := r.cfg.FleetReplicationFactor
	if repFactor <= 0 {
		repFactor = 1
	}
	if len(peers) > repFactor {
		peers = peers[:repFactor]
	}

	// Fast path / single-node fallback: 0 live peers -> synchronous bucket CAS.
	if len(peers) == 0 {
		st.mu.Unlock()
		etag, err := r.uploadRecordToBucket(ctx, batch.ExpectedETag, walRec)
		if err != nil {
			if errors.Is(err, store.ErrLeaseLost) {
				r.InvalidateAgent(batch.AgentID)
			}
			return s3store.FleetCommitResult{}, err
		}
		st.mu.Lock()
		if st.epoch == walRec.Epoch && !st.fenced {
			st.latestHead = walRec.HeadBody
			st.latestETag = etag
			for _, seg := range walRec.Segments {
				delete(st.segCache, seg.Key)
			}
		}
		st.mu.Unlock()
		r.bucketFallbacks.Add(1)
		r.recordLat(time.Since(t0))
		return s3store.FleetCommitResult{NewETag: etag}, nil
	}

	// Serialize commits per agent so async bucket uploads preserve strict commit order.
	// Send replication RPCs to targets and also allow immediate bucket CAS fallback if peers fail/partition.
	type peerResp struct {
		peer  NodeRecord
		fenced bool
		err   error
	}
	payloadBytes, mErr := json.Marshal(walRec)
	if mErr != nil {
		st.mu.Unlock()
		return s3store.FleetCommitResult{}, mErr
	}

	peerCtx, cancelPeer := context.WithCancel(ctx)
	defer cancelPeer()
	bktCtx, cancelBkt := context.WithCancel(ctx)
	defer cancelBkt()

	peerCh := make(chan peerResp, len(peers))
	for _, p := range peers {
		go func(peer NodeRecord) {
			fenced, pErr := r.sendReplicate(peerCtx, peer, payloadBytes)
			peerCh <- peerResp{peer: peer, fenced: fenced, err: pErr}
		}(p)
	}

	needAcks := min(repFactor, len(peers))
	acks := 0
	errs := 0
	peerGrace := time.NewTimer(80 * time.Millisecond)
	defer peerGrace.Stop()

	type bktRes struct {
		etag string
		err  error
	}
	var bucketCh chan bktRes
	startBucketFallback := func() {
		if bucketCh != nil {
			return
		}
		bucketCh = make(chan bktRes, 1)
		go func() {
			etag, bErr := r.uploadRecordToBucket(bktCtx, batch.ExpectedETag, walRec)
			bucketCh <- bktRes{etag: etag, err: bErr}
		}()
	}

	for {
		select {
		case pr := <-peerCh:
			if pr.fenced {
				cancelBkt()
				cancelPeer()
				st.fenced = true
				if batch.Epoch+1 > st.fencedEpoch {
					st.fencedEpoch = batch.Epoch + 1
				}
				st.latestHead = nil
				st.pending = nil
				st.mu.Unlock()
				return s3store.FleetCommitResult{}, store.ErrLeaseLost
			}
			if pr.err == nil {
				acks++
				if acks >= needAcks {
					// Peer fsync durable! Cancel any fallback bucket write, commit in memory, enqueue async upload.
					cancelBkt()
					st.latestHead = walRec.HeadBody
					for _, seg := range walRec.Segments {
						st.segCache[seg.Key] = seg.Body
					}
					st.pending = append(st.pending, walRec)
					st.mu.Unlock()
					r.enqueueUpload(batch.AgentID)
					r.peerAcks.Add(1)
					r.recordLat(time.Since(t0))
					return s3store.FleetCommitResult{DurableViaPeer: true}, nil
				}
			} else {
				errs++
				if errs == len(peers) {
					// All peers failed immediately -> trigger bucket CAS right away without waiting for grace timer.
					if r.nodes != nil {
						r.nodes.InvalidatePeers()
					}
					startBucketFallback()
				}
			}

		case <-peerGrace.C:
			// Peers taking long / partitioned -> race bucket CAS so first durable sink wins!
			startBucketFallback()

		case br := <-bucketCh:
			if br.err == nil {
				cancelPeer()
				st.latestHead = walRec.HeadBody
				st.latestETag = br.etag
				for _, seg := range walRec.Segments {
					delete(st.segCache, seg.Key)
				}
				st.mu.Unlock()
				r.bucketFallbacks.Add(1)
				r.recordLat(time.Since(t0))
				return s3store.FleetCommitResult{NewETag: br.etag}, nil
			}
			if errors.Is(br.err, store.ErrLeaseLost) {
				cancelPeer()
				st.fenced = true
				st.latestHead = nil
				st.pending = nil
				st.mu.Unlock()
				return s3store.FleetCommitResult{}, store.ErrLeaseLost
			}
			// Bucket failed; if peers could still succeed wait until all peers resolve, else fail!
			if acks >= needAcks || errs+acks >= len(peers) {
				st.mu.Unlock()
				return s3store.FleetCommitResult{}, br.err
			}
			// Disable further bucketCh reads and let remaining peerCh finish or fail.
			bucketCh = nil
			lastBucketErr := br.err
			for acks+errs < len(peers) {
				select {
				case pr := <-peerCh:
					if pr.fenced {
						st.fenced = true
						st.mu.Unlock()
						return s3store.FleetCommitResult{}, store.ErrLeaseLost
					}
					if pr.err == nil {
						acks++
						if acks >= needAcks {
							st.latestHead = walRec.HeadBody
							for _, seg := range walRec.Segments {
								st.segCache[seg.Key] = seg.Body
							}
							st.pending = append(st.pending, walRec)
							st.mu.Unlock()
							r.enqueueUpload(batch.AgentID)
							r.peerAcks.Add(1)
							r.recordLat(time.Since(t0))
							return s3store.FleetCommitResult{DurableViaPeer: true}, nil
						}
					} else {
						errs++
					}
				case <-ctx.Done():
					st.mu.Unlock()
					return s3store.FleetCommitResult{}, ctx.Err()
				}
			}
			st.mu.Unlock()
			return s3store.FleetCommitResult{}, lastBucketErr

		case <-ctx.Done():
			st.mu.Unlock()
			return s3store.FleetCommitResult{}, ctx.Err()
		}
	}
}

func (r *Replicator) enqueueUpload(agentID string) {
	select {
	case r.uploadCh <- agentID:
	default:
	}
}

func (r *Replicator) uploadLoop(ctx context.Context) {
	defer r.uploadWg.Done()
	ticker := time.NewTicker(150 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-r.stopCh:
			return
		case <-ctx.Done():
			return
		case aid := <-r.uploadCh:
			_ = r.flushOneAgent(ctx, aid)
		case <-ticker.C:
			r.agentsMu.Lock()
			var ids []string
			for id, st := range r.agents {
				st.mu.Lock()
				if !st.fenced && len(st.pending) > 0 {
					ids = append(ids, id)
				}
				st.mu.Unlock()
			}
			r.agentsMu.Unlock()
			for _, id := range ids {
				_ = r.flushOneAgent(ctx, id)
			}
		}
	}
}

func (r *Replicator) flushOneAgent(ctx context.Context, agentID string) error {
	st := r.getAgentState(agentID)
	for {
		st.mu.Lock()
		if st.fenced || len(st.pending) == 0 {
			st.mu.Unlock()
			return nil
		}
		rec := st.pending[0]
		expectedETag := st.latestETag
		st.mu.Unlock()

		etag, err := r.uploadRecordToBucket(ctx, expectedETag, rec)
		if err != nil {
			if errors.Is(err, store.ErrLeaseLost) {
				r.InvalidateAgent(agentID)
			}
			return err
		}
		r.asyncUploads.Add(1)

		st.mu.Lock()
		st.latestETag = etag
		if len(st.pending) > 0 && st.pending[0].Epoch == rec.Epoch && st.pending[0].CommitSeq == rec.CommitSeq {
			st.pending = st.pending[1:]
		}
		for _, seg := range rec.Segments {
			delete(st.segCache, seg.Key)
		}
		st.mu.Unlock()

		// Notify peers asynchronously so their WAL files can be pruned safely.
		go r.notifyAckUploaded(rec.AgentID, rec.Epoch, rec.CommitSeq)
	}
}

func (r *Replicator) uploadRecordToBucket(ctx context.Context, expectedETag string, rec WALRecord) (string, error) {
	for _, seg := range rec.Segments {
		if _, err := r.blobs.PutIfNotExists(ctx, seg.Key, seg.Body, "application/json"); err != nil && !errors.Is(err, store.ErrPreconditionFailed) {
			return "", err
		}
	}
	if expectedETag != "" {
		meta, err := r.blobs.PutIfMatch(ctx, rec.HeadKey, expectedETag, rec.HeadBody, "application/json")
		if err == nil {
			return meta.ETag, nil
		}
		if !errors.Is(err, store.ErrPreconditionFailed) {
			return "", err
		}
	}

	// Re-read current head.json, verify lease epoch+owner fencing, merge non-fenced additions, and CAS.
	for attempt := 0; attempt < 16; attempt++ {
		raw, meta, err := r.blobs.Get(ctx, rec.HeadKey)
		if errors.Is(err, store.ErrObjectNotFound) {
			return "", store.ErrLeaseLost
		}
		if err != nil {
			return "", err
		}
		merged, err := s3store.MergeAgentHeadOnConflict(rec.HeadBody, raw, rec.Epoch, rec.OwnerID)
		if err != nil {
			return "", err
		}
		newMeta, pErr := r.blobs.PutIfMatch(ctx, rec.HeadKey, meta.ETag, merged, "application/json")
		if pErr == nil {
			return newMeta.ETag, nil
		}
		if errors.Is(pErr, store.ErrPreconditionFailed) {
			select {
			case <-ctx.Done():
				return "", ctx.Err()
			case <-time.After(time.Duration(2+attempt*2) * time.Millisecond):
			}
			continue
		}
		return "", pErr
	}
	return "", store.ErrConflict
}

func (r *Replicator) sendReplicate(ctx context.Context, peer NodeRecord, body []byte) (fenced bool, err error) {
	reqCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, peer.URL+"/internal/fleet/replicate", bytes.NewReader(body))
	if err != nil {
		return false, err
	}
	req.Header.Set("Content-Type", "application/json")
	selfID := ""
	if r.nodes != nil {
		selfID = r.nodes.SelfID()
	}
	SignRequest(req, body, selfID, r.cfg.FleetSecret, time.Now())

	resp, err := r.client.Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusConflict {
		return true, store.ErrLeaseLost
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return false, fmt.Errorf("peer replicate status %d", resp.StatusCode)
	}
	return false, nil
}

func (r *Replicator) notifyAckUploaded(agentID string, epoch, maxCommitSeq int64) {
	if r.nodes == nil {
		return
	}
	peers, err := r.nodes.LivePeers(context.Background())
	if err != nil || len(peers) == 0 {
		return
	}
	body, _ := json.Marshal(map[string]any{
		"agentId":      agentID,
		"epoch":        epoch,
		"maxCommitSeq": maxCommitSeq,
	})
	for _, p := range peers {
		reqCtx, cancel := context.WithTimeout(context.Background(), 1*time.Second)
		req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, p.URL+"/internal/fleet/ack-uploaded", bytes.NewReader(body))
		if err != nil {
			cancel()
			continue
		}
		req.Header.Set("Content-Type", "application/json")
		SignRequest(req, body, r.nodes.SelfID(), r.cfg.FleetSecret, time.Now())
		if resp, doErr := r.client.Do(req); doErr == nil {
			_ = resp.Body.Close()
		}
		cancel()
	}
}

// OnBeforeLeaseTakeover fences peers at newEpoch, collects all un-uploaded WAL records from
// the prior owner's peers, uploads recovered segments idempotently, and returns the winning head state.
func (r *Replicator) OnBeforeLeaseTakeover(ctx context.Context, agentID, prevOwner string, minEpoch, newEpoch int64) (*s3store.FleetRecoveredState, error) {
	if !r.Enabled() {
		return nil, nil
	}
	r.takeoverRecoveries.Add(1)

	var allRecs []WALRecord
	if r.wal != nil {
		_ = r.wal.FenceEpoch(agentID, newEpoch)
		if recs, err := r.wal.ListUnuploaded(agentID, minEpoch); err == nil {
			allRecs = append(allRecs, recs...)
		}
	}

	if r.nodes != nil {
		peers, err := r.nodes.LivePeers(ctx)
		if err == nil {
			var wg sync.WaitGroup
			var mu sync.Mutex
			for _, peer := range peers {
				wg.Add(1)
				go func(p NodeRecord) {
					defer wg.Done()
					recs, fErr := r.fetchPeerWAL(ctx, p, agentID, minEpoch, newEpoch)
					if fErr == nil && len(recs) > 0 {
						mu.Lock()
						allRecs = append(allRecs, recs...)
						mu.Unlock()
					}
				}(peer)
			}
			wg.Wait()
		}
	}

	if len(allRecs) == 0 {
		return nil, nil
	}
	r.recoveredRecords.Add(int64(len(allRecs)))

	// Upload all recovered segments idempotently and pick highest-progress head record.
	uploadedSeg := make(map[string]bool)
	var best *WALRecord
	for i := range allRecs {
		rec := &allRecs[i]
		for _, seg := range rec.Segments {
			if uploadedSeg[seg.Key] {
				continue
			}
			uploadedSeg[seg.Key] = true
			if _, pErr := r.blobs.PutIfNotExists(ctx, seg.Key, seg.Body, "application/json"); pErr != nil && !errors.Is(pErr, store.ErrPreconditionFailed) {
				return nil, pErr
			}
		}
		if len(rec.HeadBody) == 0 {
			continue
		}
		if best == nil ||
			rec.Epoch > best.Epoch ||
			(rec.Epoch == best.Epoch && rec.EntrySeq > best.EntrySeq) ||
			(rec.Epoch == best.Epoch && rec.EntrySeq == best.EntrySeq && rec.EventSeq > best.EventSeq) ||
			(rec.Epoch == best.Epoch && rec.EntrySeq == best.EntrySeq && rec.EventSeq == best.EventSeq && rec.UpdatedAt > best.UpdatedAt) {
			cp := *rec
			best = &cp
		}
	}
	if best == nil {
		return nil, nil
	}
	return &s3store.FleetRecoveredState{
		HeadBody:  best.HeadBody,
		MaxEpoch:  best.Epoch,
		EntrySeq:  best.EntrySeq,
		EventSeq:  best.EventSeq,
		UpdatedAt: best.UpdatedAt,
	}, nil
}

func (r *Replicator) fetchPeerWAL(ctx context.Context, peer NodeRecord, agentID string, minEpoch, fenceEpoch int64) ([]WALRecord, error) {
	reqCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	q := url.Values{}
	q.Set("agentId", agentID)
	q.Set("minEpoch", strconv.FormatInt(minEpoch, 10))
	q.Set("fenceEpoch", strconv.FormatInt(fenceEpoch, 10))
	rawURL := peer.URL + "/internal/fleet/wal?" + q.Encode()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	selfID := ""
	if r.nodes != nil {
		selfID = r.nodes.SelfID()
	}
	SignRequest(req, nil, selfID, r.cfg.FleetSecret, time.Now())

	resp, err := r.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("fetch peer wal status %d", resp.StatusCode)
	}
	var out struct {
		Records []WALRecord `json:"records"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16*1024*1024)).Decode(&out); err != nil {
		return nil, err
	}
	return out.Records, nil
}

// VerifyHTTPRequest validates inbound signed peer HTTP requests using the fleet secret, clock skew, and replay guard.
func (r *Replicator) VerifyHTTPRequest(req *http.Request, body []byte) (string, error) {
	return VerifyRequest(req, body, r.cfg.FleetSecret, r.cfg.FleetClockSkew, r.replay, time.Now())
}

// HandleReplicate serves POST /internal/fleet/replicate, fsyncing the WAL record locally.
func (r *Replicator) HandleReplicate(w http.ResponseWriter, req *http.Request) {
	body, err := io.ReadAll(io.LimitReader(req.Body, 16*1024*1024))
	if err != nil {
		http.Error(w, `{"error":"read failed"}`, http.StatusBadRequest)
		return
	}
	if _, err := r.VerifyHTTPRequest(req, body); err != nil {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"unauthorized peer"}`))
		return
	}
	var rec WALRecord
	if err := json.Unmarshal(body, &rec); err != nil {
		http.Error(w, `{"error":"invalid wal record"}`, http.StatusBadRequest)
		return
	}
	if err := r.wal.AppendAndFsync(rec); err != nil {
		if errors.Is(err, store.ErrLeaseLost) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":"lease_lost"}`))
			return
		}
		http.Error(w, `{"error":"wal append failed"}`, http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(`{"ok":true}`))
}

// HandleGetWAL serves GET /internal/fleet/wal, atomically advancing fenceEpoch and returning un-uploaded records.
func (r *Replicator) HandleGetWAL(w http.ResponseWriter, req *http.Request) {
	if _, err := r.VerifyHTTPRequest(req, nil); err != nil {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"unauthorized peer"}`))
		return
	}
	q := req.URL.Query()
	agentID := q.Get("agentId")
	minEpoch, _ := strconv.ParseInt(q.Get("minEpoch"), 10, 64)
	fenceEpoch, _ := strconv.ParseInt(q.Get("fenceEpoch"), 10, 64)
	if agentID == "" {
		http.Error(w, `{"error":"agentId required"}`, http.StatusBadRequest)
		return
	}
	if fenceEpoch > 0 && r.wal != nil {
		_ = r.wal.FenceEpoch(agentID, fenceEpoch)
	}
	var recs []WALRecord
	if r.wal != nil {
		var err error
		recs, err = r.wal.ListUnuploaded(agentID, minEpoch)
		if err != nil {
			http.Error(w, `{"error":"wal read failed"}`, http.StatusInternalServerError)
			return
		}
	}
	if recs == nil {
		recs = []WALRecord{}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"records": recs})
}

// HandleAckUploaded serves POST /internal/fleet/ack-uploaded to prune durable bucket-uploaded WAL files.
func (r *Replicator) HandleAckUploaded(w http.ResponseWriter, req *http.Request) {
	body, err := io.ReadAll(io.LimitReader(req.Body, 1<<20))
	if err != nil {
		http.Error(w, `{"error":"read failed"}`, http.StatusBadRequest)
		return
	}
	if _, err := r.VerifyHTTPRequest(req, body); err != nil {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"unauthorized peer"}`))
		return
	}
	var payload struct {
		AgentID      string `json:"agentId"`
		Epoch        int64  `json:"epoch"`
		MaxCommitSeq int64  `json:"maxCommitSeq"`
	}
	if json.Unmarshal(body, &payload) == nil && payload.AgentID != "" && r.wal != nil {
		_ = r.wal.MarkUploaded(payload.AgentID, payload.Epoch, payload.MaxCommitSeq)
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write([]byte(`{"ok":true}`))
}
