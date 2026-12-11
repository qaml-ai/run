package postgres_test

import (
	"context"
	"os"
	"testing"

	"github.com/qaml-ai/run/go/internal/store/postgres"
	"github.com/qaml-ai/run/go/internal/store/storetest"
)

func TestStoreContractPostgres(t *testing.T) {
	dsn := os.Getenv("TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("TEST_POSTGRES_DSN not set; compiled postgres package without live DB")
	}
	ctx := context.Background()
	st, err := postgres.Open(ctx, dsn)
	if err != nil {
		t.Fatalf("postgres.Open: %v", err)
	}
	defer st.Close()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	storetest.Run(t, st)
}
