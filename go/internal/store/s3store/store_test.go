package s3store_test

import (
	"context"
	"encoding/xml"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
	"github.com/qaml-ai/run/go/internal/store/storetest"
)

func TestStoreContractMem(t *testing.T) {
	st := s3store.New(store.NewMemObjectStore())
	storetest.Run(t, st)
}

func TestStoreContractFSAndCrossHandleFencing(t *testing.T) {
	dir := t.TempDir()
	fs1, err := store.NewFSObjectStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	st1 := s3store.New(fs1)
	storetest.Run(t, st1)

	fs2, err := store.NewFSObjectStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	st2 := s3store.New(fs2)
	runZombieFencingTest(t, st1, st2)
}

func TestStoreContractHTTP_S3ObjectStore(t *testing.T) {
	srv := newMockS3Server(t)
	defer srv.Close()

	s3A := store.NewS3ObjectStore(srv.URL, "camelrun-bucket", "auto", "AKIA_TEST", "SECRET_TEST")
	s3B := store.NewS3ObjectStore(srv.URL, "camelrun-bucket", "auto", "AKIA_TEST", "SECRET_TEST")
	stA := s3store.New(s3A)
	stB := s3store.New(s3B)
	storetest.Run(t, stA)
	runZombieFencingTest(t, stA, stB)
}

func runZombieFencingTest(t *testing.T, st1, st2 store.Store) {
	t.Helper()
	ctx := context.Background()
	now := time.Now().UnixMilli()
	suffix := crypto.RandomID("z", 4)
	tenID := "ten_" + suffix
	agID := "ag_" + suffix
	runID := "run_" + suffix

	minted := crypto.MintTenantAPIKey(tenID)
	if _, err := st1.CreateTenant(ctx, store.CreateTenantParams{
		TenantID: tenID, Name: "ZombieTest", Tier: "pro", BillingMode: "prepaid", InitialCredits: 25,
		KeyID: minted.ID, KeyName: "default", KeyPrefix: minted.Prefix, KeyHash: minted.KeyHash, Now: now,
	}); err != nil {
		t.Fatalf("CreateTenant: %v", err)
	}
	_, tokHash := crypto.MintAgentToken(tenID, agID)
	if _, _, err := st1.UpsertAgent(ctx, store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: agID, TenantID: tenID, Key: "z-agent-" + suffix, Engine: "go-loop",
			Model: "azure/gpt-6-luna", TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
		CreateOnly: true,
	}); err != nil {
		t.Fatalf("UpsertAgent: %v", err)
	}
	if _, err := st1.CreateRun(ctx, model.RunRecord{
		ID: runID, AgentID: agID, TenantID: tenID, Status: model.RunStatusQueued,
		Prompt: "fence check", AdmissionState: "admitted", StartedAt: now,
	}); err != nil {
		t.Fatalf("CreateRun: %v", err)
	}

	// Worker 1 acquires epoch 1.
	lease1, err := st1.AcquireAgentLease(ctx, agID, "worker-A", 150*time.Millisecond, now)
	if err != nil || lease1.Epoch != 1 {
		t.Fatalf("AcquireAgentLease 1 = %+v err=%v", lease1, err)
	}
	if _, _, err := st1.BeginRunFenced(ctx, lease1, runID, "fence check", "azure/gpt-6-luna", now+1); err != nil {
		t.Fatalf("BeginRunFenced: %v", err)
	}

	// Lease expires -> Worker 2 takes over with epoch 2 and stamps FenceEpoch=2 on head.json.
	lease2, err := st2.AcquireAgentLease(ctx, agID, "worker-B", 5*time.Second, now+500)
	if err != nil || lease2.Epoch != 2 {
		t.Fatalf("AcquireAgentLease 2 = %+v err=%v", lease2, err)
	}

	// Zombie Worker 1 wakes up holding stale epoch 1 and tries fenced writes -> MUST ALL fail with ErrLeaseLost!
	if _, err := st1.CommitModelTurnFenced(ctx, lease1, store.CommitModelTurnParams{
		RunID: runID, StepID: "s_zombie", AssistantText: "corrupted zombie output", StopReason: "stop", Now: now + 600,
	}); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("zombie CommitModelTurnFenced err = %v, want ErrLeaseLost", err)
	}
	if _, err := st1.CommitToolResultFenced(ctx, lease1, store.CommitToolResultParams{
		RunID: runID, StepID: "st_z", StepStatus: "completed", ToolCallID: "tc_z", ToolName: "t", ResultText: "bad", Now: now + 601,
	}); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("zombie CommitToolResultFenced err = %v, want ErrLeaseLost", err)
	}
	if _, err := st1.CommitRunTerminalFenced(ctx, lease1, store.CommitRunTerminalParams{
		RunID: runID, Status: model.RunStatusCompleted, Text: "zombie won",
		Settlement: &model.SettlementOutboxItem{RefID: "run:zombie", TenantID: tenID, AgentID: agID, CostUSD: 99.0},
		Now:        now + 602,
	}); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("zombie CommitRunTerminalFenced err = %v, want ErrLeaseLost", err)
	}
	if _, err := st1.RenewAgentLease(ctx, lease1, 5*time.Second, now+603); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("zombie RenewAgentLease err = %v, want ErrLeaseLost", err)
	}

	// Worker 2 finishes cleanly; zombie writes left zero pollution in history or outbox.
	if _, err := st2.CommitModelTurnFenced(ctx, lease2, store.CommitModelTurnParams{
		RunID: runID, StepID: "s_real", AssistantText: "clean winner output", StopReason: "stop", Now: now + 700,
	}); err != nil {
		t.Fatalf("worker 2 CommitModelTurnFenced: %v", err)
	}
	if _, err := st2.CommitRunTerminalFenced(ctx, lease2, store.CommitRunTerminalParams{
		RunID: runID, Status: model.RunStatusCompleted, Text: "clean winner output",
		EventType: "run_completed", EventData: map[string]any{"runId": runID}, Now: now + 705,
	}); err != nil {
		t.Fatalf("worker 2 CommitRunTerminalFenced: %v", err)
	}

	entries, err := st2.ListAgentEntries(ctx, agID)
	if err != nil || len(entries) != 2 || entries[1].Content.Text != "clean winner output" {
		t.Fatalf("entries polluted or missing: %+v err=%v", entries, err)
	}
	if pending, _ := st2.ListPendingSettlementsForAgent(ctx, agID); len(pending) != 0 {
		t.Fatalf("zombie settlement leaked into outbox: %+v", pending)
	}
	_ = st2.ReleaseAgentLease(ctx, lease2)
}

func newMockS3Server(t *testing.T) *httptest.Server {
	t.Helper()
	mem := store.NewMemObjectStore()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 ") {
			http.Error(w, "missing sigv4", http.StatusForbidden)
			return
		}
		if r.Method == http.MethodGet && strings.TrimSuffix(r.URL.Path, "/") == "/camelrun-bucket" && r.URL.Query().Get("list-type") == "2" {
			prefix := r.URL.Query().Get("prefix")
			startAfter := r.URL.Query().Get("start-after")
			lim, _ := strconv.Atoi(r.URL.Query().Get("max-keys"))
			items, _ := mem.List(r.Context(), prefix, startAfter, lim)
			type xmlItem struct {
				Key  string `xml:"Key"`
				Size int64  `xml:"Size"`
				ETag string `xml:"ETag"`
			}
			var out struct {
				XMLName     xml.Name  `xml:"ListBucketResult"`
				IsTruncated bool      `xml:"IsTruncated"`
				Contents    []xmlItem `xml:"Contents"`
			}
			for _, it := range items {
				out.Contents = append(out.Contents, xmlItem{Key: it.Key, Size: it.Size, ETag: it.ETag})
			}
			w.Header().Set("Content-Type", "application/xml")
			_ = xml.NewEncoder(w).Encode(out)
			return
		}
		key := strings.TrimPrefix(r.URL.Path, "/camelrun-bucket/")
		switch r.Method {
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			if r.Header.Get("If-None-Match") == "*" {
				meta, err := mem.PutIfNotExists(r.Context(), key, body, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusOK)
				return
			}
			if etag := r.Header.Get("If-Match"); etag != "" {
				meta, err := mem.PutIfMatch(r.Context(), key, etag, body, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusOK)
				return
			}
			meta, _ := mem.Put(r.Context(), key, body, r.Header.Get("Content-Type"))
			w.Header().Set("ETag", meta.ETag)
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			data, meta, err := mem.Get(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.Header().Set("Content-Type", meta.ContentType)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
		case http.MethodHead:
			_, meta, err := mem.Get(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.Header().Set("Content-Length", strconv.FormatInt(meta.Size, 10))
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			_ = mem.Delete(r.Context(), key)
			w.WriteHeader(http.StatusNoContent)
		}
	}))
}
