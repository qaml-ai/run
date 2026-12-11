package fleet

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

const validTestSecret = "test-fleet-secret-at-least-32-bytes-long!"

func TestPeerHMACAuthSkewReplayTargetAndMinSecret(t *testing.T) {
	guard := NewReplayGuard()
	now := time.Unix(1730000000, 0)

	body := []byte(`{"agentId":"ag1","seq":1}`)
	req := httptest.NewRequest(http.MethodPost, "/v2/agents/ag1/runs", bytes.NewReader(body))
	SignRequest(req, body, "node-a", "node-b", validTestSecret, now)

	// Valid verify passes once for target node-b
	sender, err := VerifyRequest(req, body, "node-b", validTestSecret, 30*time.Second, guard, now.Add(5*time.Second))
	if err != nil || sender != "node-a" {
		t.Fatalf("VerifyRequest = (%q, %v)", sender, err)
	}

	// Same nonce replayed is rejected
	if _, err := VerifyRequest(req, body, "node-b", validTestSecret, 30*time.Second, guard, now.Add(6*time.Second)); !errors.Is(err, ErrPeerReplay) {
		t.Fatalf("expected ErrPeerReplay, got %v", err)
	}

	// Replaying a request captured for node-b against node-c MUST fail target binding!
	reqWrongTarget := httptest.NewRequest(http.MethodPost, "/v2/agents/ag1/runs", bytes.NewReader(body))
	SignRequest(reqWrongTarget, body, "node-a", "node-b", validTestSecret, now)
	if _, err := VerifyRequest(reqWrongTarget, body, "node-c", validTestSecret, 30*time.Second, NewReplayGuard(), now); !errors.Is(err, ErrPeerTargetMismatch) {
		t.Fatalf("expected ErrPeerTargetMismatch when replayed to another node, got %v", err)
	}

	// Tampering HeaderPeerTarget to node-c fails signature check
	reqWrongTarget.Header.Set(HeaderPeerTarget, "node-c")
	if _, err := VerifyRequest(reqWrongTarget, body, "node-c", validTestSecret, 30*time.Second, NewReplayGuard(), now); !errors.Is(err, ErrBadPeerSignature) {
		t.Fatalf("expected ErrBadPeerSignature when target header tampered, got %v", err)
	}

	// Weak secret (< 32 bytes) is rejected
	if _, err := VerifyRequest(req, body, "node-b", "too-short-secret", 30*time.Second, NewReplayGuard(), now); !errors.Is(err, ErrWeakPeerSecret) {
		t.Fatalf("expected ErrWeakPeerSecret, got %v", err)
	}
	if _, err := NewManager(config.Config{OwnerRoutingEnabled: true, FleetSecret: "short"}, store.NewMemObjectStore(), "node-b"); !errors.Is(err, ErrWeakPeerSecret) {
		t.Fatalf("expected NewManager to reject weak secret, got %v", err)
	}

	// Body tampering is rejected
	reqTamper := httptest.NewRequest(http.MethodPost, "/v2/agents/ag1/runs", nil)
	SignRequest(reqTamper, body, "node-a", "node-b", validTestSecret, now)
	if _, err := VerifyRequest(reqTamper, []byte(`{"agentId":"ag1","seq":999}`), "node-b", validTestSecret, 30*time.Second, NewReplayGuard(), now); !errors.Is(err, ErrPeerBodyMismatch) {
		t.Fatalf("expected ErrPeerBodyMismatch, got %v", err)
	}

	// Path tampering is rejected
	reqPath := httptest.NewRequest(http.MethodPost, "/v2/agents/ag1/runs?wait=false", nil)
	SignRequest(reqPath, body, "node-a", "node-b", validTestSecret, now)
	reqPath.URL.RawQuery = "wait=true"
	if _, err := VerifyRequest(reqPath, body, "node-b", validTestSecret, 30*time.Second, NewReplayGuard(), now); !errors.Is(err, ErrBadPeerSignature) {
		t.Fatalf("expected ErrBadPeerSignature on path tamper, got %v", err)
	}

	// Clock skew exceeded is rejected
	reqOld := httptest.NewRequest(http.MethodPost, "/v2/agents/ag1/runs", nil)
	SignRequest(reqOld, nil, "node-a", "node-b", validTestSecret, now.Add(-60*time.Second))
	if _, err := VerifyRequest(reqOld, nil, "node-b", validTestSecret, 30*time.Second, NewReplayGuard(), now); !errors.Is(err, ErrPeerClockSkew) {
		t.Fatalf("expected ErrPeerClockSkew, got %v", err)
	}

	// Wrong secret is rejected
	reqBadSec := httptest.NewRequest(http.MethodPost, "/v2/agents/ag1/runs", nil)
	SignRequest(reqBadSec, nil, "node-a", "node-b", "wrong-secret-with-more-than-32-bytes", now)
	if _, err := VerifyRequest(reqBadSec, nil, "node-b", validTestSecret, 30*time.Second, NewReplayGuard(), now); !errors.Is(err, ErrBadPeerSignature) {
		t.Fatalf("expected ErrBadPeerSignature, got %v", err)
	}
}

func TestRegistryDiscoveryAndOwnerResolution(t *testing.T) {
	mem := store.NewMemObjectStore()
	ctx := context.Background()
	regA := NewRegistry(mem, "node-a", "http://127.0.0.1:9001", 5*time.Second, time.Second)
	regB := NewRegistry(mem, "node-b", "http://127.0.0.1:9002", 5*time.Second, time.Second)
	_ = regA.RegisterOnce(ctx)
	_ = regB.RegisterOnce(ctx)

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

func TestSSEProxyMidFrameDeathDoesNotAdvanceLastSeqOrCorruptFrame(t *testing.T) {
	mem := store.NewMemObjectStore()
	ctx := context.Background()

	// Owner sends complete frame 1, then half of frame 2 (incl. id: 2 and partial data) and drops TCP connection.
	ownerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hj, ok := w.(http.Hijacker)
		if !ok {
			t.Fatal("ResponseWriter does not support Hijacker")
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			t.Fatalf("hijack: %v", err)
		}
		defer conn.Close()
		_, _ = rw.WriteString("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\n\r\n")
		_, _ = rw.WriteString("id: 1\nevent: run_started\ndata: {\"seq\":1,\"type\":\"run_started\"}\n\n")
		// Mid-frame truncation BEFORE terminating blank line!
		_, _ = rw.WriteString("id: 2\nevent: text_delta\ndata: {\"seq\":2,\"part")
		_ = rw.Flush()
	}))
	defer ownerSrv.Close()

	regOwner := NewRegistry(mem, "owner-1", ownerSrv.URL, 10*time.Second, time.Second)
	_ = regOwner.RegisterOnce(ctx)
	leaseBytes, _ := json.Marshal(model.AgentLease{
		AgentID: "ag_sse", OwnerID: "owner-1", Epoch: 1, ExpiresAt: time.Now().Add(30 * time.Second).UnixMilli(),
	})
	_, _ = mem.Put(ctx, "agents/ag_sse/lease.json", leaseBytes, "application/json")

	mgr, err := NewManager(config.Config{
		OwnerRoutingEnabled: true,
		FleetSecret:         validTestSecret,
		PeerAdvertiseURL:    "http://127.0.0.1:9999",
		FleetClockSkew:      30 * time.Second,
	}, mem, "proxy-2")
	if err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/v2/agents/ag_sse/events?format=sse"), nil)
	handled, headersSent, lastSeq := mgr.Router.TryProxySSE(rec, req, "ag_sse", 0)
	if handled {
		t.Fatal("expected handled=false so caller resumes S3 replay after owner died mid-frame")
	}
	if !headersSent {
		t.Fatal("expected headersSent=true")
	}
	if lastSeq != 1 {
		t.Fatalf("expected lastSeq=1 (must NOT advance on partial frame 2), got %d", lastSeq)
	}
	body := rec.Body.String()
	if !strings.Contains(body, "id: 1\nevent: run_started\ndata: {\"seq\":1,\"type\":\"run_started\"}\n\n") {
		t.Fatalf("missing complete frame 1 in proxied output: %q", body)
	}
	if strings.Contains(body, "id: 2") || strings.Contains(body, "text_delta") {
		t.Fatalf("partial frame 2 leaked into proxied SSE stream: %q", body)
	}
}
