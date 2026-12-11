package sqlite_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/sqlite"
	"github.com/qaml-ai/run/go/internal/store/storetest"
)

func openTestSQLite(t *testing.T, dsn string) *sqlite.Store {
	t.Helper()
	st, err := sqlite.Open(dsn)
	if err != nil {
		t.Fatalf("sqlite.Open(%q): %v", dsn, err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	return st
}

func TestStoreContractMemory(t *testing.T) {
	st := openTestSQLite(t, ":memory:")
	storetest.Run(t, st)
}

func TestStoreContractWALFileAndCrossHandleContention(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "test.db")
	st1 := openTestSQLite(t, dbPath)
	storetest.Run(t, st1)

	// Open a second handle against the same WAL database and verify fencing contention.
	st2, err := sqlite.Open(dbPath)
	if err != nil {
		t.Fatalf("sqlite.Open second handle: %v", err)
	}
	defer st2.Close()

	ctx := context.Background()
	now := time.Now().UnixMilli()
	minted := crypto.MintTenantAPIKey("ten_wal")
	if _, err := st1.CreateTenant(ctx, store.CreateTenantParams{
		TenantID: "ten_wal", Name: "WAL", Tier: "free", BillingMode: "prepaid",
		KeyID: minted.ID, KeyName: "k", KeyPrefix: minted.Prefix, KeyHash: minted.KeyHash, Now: now,
	}); err != nil {
		t.Fatalf("CreateTenant: %v", err)
	}
	_, tokHash := crypto.MintAgentToken("ten_wal", "ag_wal")
	if _, _, err := st1.UpsertAgent(ctx, store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID: "ag_wal", TenantID: "ten_wal", Key: "wal-agent", Engine: "pi",
			Model: "azure/gpt-6-luna", TokenHash: tokHash, CreatedAt: now, UpdatedAt: now,
		},
		CreateOnly: true,
	}); err != nil {
		t.Fatalf("UpsertAgent: %v", err)
	}

	lease1, err := st1.AcquireAgentLease(ctx, "ag_wal", "proc-1", 5*time.Second, now)
	if err != nil || lease1.Epoch != 1 {
		t.Fatalf("st1.AcquireAgentLease: %+v err=%v", lease1, err)
	}
	if _, err := st2.AcquireAgentLease(ctx, "ag_wal", "proc-2", 5*time.Second, now+100); !errors.Is(err, store.ErrLeaseHeld) {
		t.Fatalf("st2.AcquireAgentLease active contention err = %v, want ErrLeaseHeld", err)
	}
	lease2, err := st2.AcquireAgentLease(ctx, "ag_wal", "proc-2", 5*time.Second, now+6000)
	if err != nil || lease2.Epoch != 2 {
		t.Fatalf("st2.AcquireAgentLease takeover: %+v err=%v", lease2, err)
	}
	if err := st1.ReleaseAgentLease(ctx, lease1); err != nil {
		t.Fatalf("st1 stale ReleaseAgentLease err = %v, want nil (idempotent no-op)", err)
	}
	if _, err := st1.RenewAgentLease(ctx, lease1, 5*time.Second, now+6100); !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("st1 stale RenewAgentLease err = %v, want ErrLeaseLost", err)
	}
	if renewed, err := st2.RenewAgentLease(ctx, lease2, 5*time.Second, now+6100); err != nil || renewed.Epoch != 2 {
		t.Fatalf("st2 RenewAgentLease failed after stale release: %+v err=%v", renewed, err)
	}
	if err := st2.ReleaseAgentLease(ctx, lease2); err != nil {
		t.Fatalf("st2 ReleaseAgentLease: %v", err)
	}
}
