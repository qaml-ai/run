package fleet

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

func TestPeerHMACAuthSkewReplayAndTamper(t *testing.T) {
	const secret = "test-fleet-secret-do-not-print"
	guard := NewReplayGuard()
	now := time.Unix(1730000000, 0)

	body := []byte(`{"agentId":"ag1","seq":1}`)
	req := httptest.NewRequest(http.MethodPost, "/internal/fleet/replicate?epoch=1", bytes.NewReader(body))
	SignRequest(req, body, "node-a", secret, now)

	// Valid verify passes once
	sender, err := VerifyRequest(req, body, secret, 30*time.Second, guard, now.Add(5*time.Second))
	if err != nil || sender != "node-a" {
		t.Fatalf("VerifyRequest = (%q, %v)", sender, err)
	}

	// Same nonce replayed is rejected
	if _, err := VerifyRequest(req, body, secret, 30*time.Second, guard, now.Add(6*time.Second)); !errors.Is(err, ErrPeerReplay) {
		t.Fatalf("expected ErrPeerReplay, got %v", err)
	}

	// Body tampering is rejected
	reqTamper := httptest.NewRequest(http.MethodPost, "/internal/fleet/replicate?epoch=1", nil)
	SignRequest(reqTamper, body, "node-a", secret, now)
	if _, err := VerifyRequest(reqTamper, []byte(`{"agentId":"ag1","seq":999}`), secret, 30*time.Second, NewReplayGuard(), now); !errors.Is(err, ErrPeerBodyMismatch) {
		t.Fatalf("expected ErrPeerBodyMismatch, got %v", err)
	}

	// Path tampering is rejected
	reqPath := httptest.NewRequest(http.MethodPost, "/internal/fleet/replicate?epoch=1", nil)
	SignRequest(reqPath, body, "node-a", secret, now)
	reqPath.URL.RawQuery = "epoch=999"
	if _, err := VerifyRequest(reqPath, body, secret, 30*time.Second, NewReplayGuard(), now); !errors.Is(err, ErrBadPeerSignature) {
		t.Fatalf("expected ErrBadPeerSignature on path tamper, got %v", err)
	}

	// Clock skew exceeded is rejected
	reqOld := httptest.NewRequest(http.MethodPost, "/internal/fleet/replicate", nil)
	SignRequest(reqOld, nil, "node-a", secret, now.Add(-60*time.Second))
	if _, err := VerifyRequest(reqOld, nil, secret, 30*time.Second, NewReplayGuard(), now); !errors.Is(err, ErrPeerClockSkew) {
		t.Fatalf("expected ErrPeerClockSkew, got %v", err)
	}

	// Wrong secret is rejected
	reqBadSec := httptest.NewRequest(http.MethodPost, "/internal/fleet/replicate", nil)
	SignRequest(reqBadSec, nil, "node-a", "wrong-secret", now)
	if _, err := VerifyRequest(reqBadSec, nil, secret, 30*time.Second, NewReplayGuard(), now); !errors.Is(err, ErrBadPeerSignature) {
		t.Fatalf("expected ErrBadPeerSignature, got %v", err)
	}
}

func TestWALStoreFsyncFenceAndReopen(t *testing.T) {
	dir := t.TempDir()
	w1, err := NewWALStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	rec1 := WALRecord{
		AgentID:   "ag_wal",
		OwnerID:   "node-a",
		Epoch:     1,
		CommitSeq: 1,
		HeadKey:   "agents/ag_wal/head.json",
		HeadBody:  json.RawMessage(`{"entrySeq":2}`),
		Segments:  []s3store.FleetSegmentBlob{{Key: "agents/ag_wal/journal/e0000000001/seg_1.json", Body: []byte(`[{"seq":1}]`)}},
		EntrySeq:  2,
	}
	if err := w1.AppendAndFsync(rec1); err != nil {
		t.Fatalf("AppendAndFsync: %v", err)
	}

	// Fence epoch to 2 -> survives reopen and rejects stale epoch 1 writes!
	if err := w1.FenceEpoch("ag_wal", 2); err != nil {
		t.Fatal(err)
	}
	w2, err := NewWALStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	stale := rec1
	stale.CommitSeq = 2
	if err := w2.AppendAndFsync(stale); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("expected ErrLeaseLost for stale epoch after reopen, got %v", err)
	}

	recs, err := w2.ListUnuploaded("ag_wal", 1)
	if err != nil || len(recs) != 1 || recs[0].CommitSeq != 1 {
		t.Fatalf("ListUnuploaded = (%+v, %v)", recs, err)
	}
	if err := w2.MarkUploaded("ag_wal", 1, 1); err != nil {
		t.Fatal(err)
	}
	recsAfter, _ := w2.ListUnuploaded("ag_wal", 1)
	if len(recsAfter) != 0 {
		t.Fatalf("expected pruned WAL, got %d records", len(recsAfter))
	}
}

func TestRegistryDiscoveryAndOwnerResolution(t *testing.T) {
	mem := store.NewMemObjectStore()
	ctx := context.Background()
	regA := NewRegistry(mem, "node-a", "http://127.0.0.1:9001", "az1", 5*time.Second, time.Second)
	regB := NewRegistry(mem, "node-b", "http://127.0.0.1:9002", "az2", 5*time.Second, time.Second)
	_ = regA.RegisterOnce(ctx)
	_ = regB.RegisterOnce(ctx)

	peersOfB, err := regB.LivePeers(ctx)
	if err != nil || len(peersOfB) != 1 || peersOfB[0].NodeID != "node-a" {
		t.Fatalf("LivePeers = (%+v, %v)", peersOfB, err)
	}

	now := time.Now().UnixMilli()
	leaseBytes, _ := json.Marshal(model.AgentLease{
		AgentID:   "ag_1",
		OwnerID:   "node-a",
		Epoch:     3,
		ExpiresAt: now + 10_000,
	})
	_, _ = mem.Put(ctx, "agents/ag_1/lease.json", leaseBytes, "application/json")

	ownerID, ownerURL, epoch, remote := regB.ResolveAgentOwner(ctx, "ag_1")
	if !remote || ownerID != "node-a" || ownerURL != "http://127.0.0.1:9001" || epoch != 3 {
		t.Fatalf("ResolveAgentOwner from B = (%q, %q, %d, remote=%v)", ownerID, ownerURL, epoch, remote)
	}
	_, _, _, remoteSelf := regA.ResolveAgentOwner(ctx, "ag_1")
	if remoteSelf {
		t.Fatal("owner resolving itself should not mark remote=true")
	}
}
