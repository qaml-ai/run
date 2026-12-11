// Command camelrund starts the Go camelRun API server and durable background worker.
package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/qaml-ai/run/go/internal/api"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/postgres"
	"github.com/qaml-ai/run/go/internal/store/sqlite"
)

func main() {
	cfg := config.LoadFromEnv()
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	vault, err := crypto.NewVaultKeys(cfg.VaultSecret, cfg.VaultSecretNext, cfg.VaultSealKey, cfg.AllowDevVault)
	if err != nil {
		log.Fatalf("vault init: %v", err)
	}

	var st store.Store
	switch cfg.DBDriver {
	case "postgres", "postgresql":
		pg, err := postgres.Open(ctx, cfg.DBDSN)
		if err != nil {
			log.Fatalf("open postgres: %v", err)
		}
		st = pg
	default:
		sq, err := sqlite.Open(cfg.DBDSN)
		if err != nil {
			log.Fatalf("open sqlite: %v", err)
		}
		st = sq
	}
	defer st.Close()

	if err := st.Migrate(ctx); err != nil {
		log.Fatalf("migrate db: %v", err)
	}

	var blobs store.ObjectStore
	switch cfg.BlobBackend {
	case "fs":
		fs, err := store.NewFSObjectStore(cfg.BlobFSRoot)
		if err != nil {
			log.Fatalf("open fs blob store: %v", err)
		}
		blobs = fs
	case "s3":
		blobs = store.NewS3ObjectStore(cfg.S3Endpoint, cfg.S3Bucket, cfg.S3Region, cfg.S3AccessKey, cfg.S3SecretKey)
	default:
		blobs = store.NewMemObjectStore()
	}

	broker := events.NewBroker()
	tools := engine.NewRegistry(cfg.AllowLoopbackURLs)
	llmClient := &llm.RouterClient{
		Cfg:   cfg,
		Store: st,
		Vault: vault,
	}
	eng := &engine.Engine{
		Store:  st,
		LLM:    llmClient,
		Tools:  tools,
		Broker: broker,
		Cfg:    cfg,
	}
	runner := engine.NewRunner(eng, cfg.WorkerID, cfg.WorkerPollInterval)
	if cfg.WorkerEnabled {
		runner.Start(ctx)
	}

	srv := api.NewServer(cfg, st, blobs, vault, llmClient, tools, broker, eng, runner)
	httpSrv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("camelrund listening on %s (driver=%s worker=%v)", cfg.ListenAddr, cfg.DBDriver, cfg.WorkerEnabled)
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("http server: %v", err)
		}
	}()

	<-ctx.Done()
	log.Printf("camelrund shutting down...")
	shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(shutCtx)
	runner.WaitShutdown()
	os.Exit(0)
}
