// Command camelrund starts the Go camelRun API server and durable background worker
// backed purely by S3-compatible ObjectStore CAS (S3, R2, MinIO, FS, or Mem).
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
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

func openObjectStore(backend, fsRoot string, cfg config.Config) (store.ObjectStore, error) {
	switch backend {
	case "s3":
		return store.NewS3ObjectStore(cfg.S3Endpoint, cfg.S3Bucket, cfg.S3Region, cfg.S3AccessKey, cfg.S3SecretKey), nil
	case "fs":
		return store.NewFSObjectStore(fsRoot)
	default:
		return store.NewMemObjectStore(), nil
	}
}

func main() {
	cfg := config.LoadFromEnv()
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	vault, err := crypto.NewVaultKeys(cfg.VaultSecret, cfg.VaultSecretNext, cfg.VaultSealKey, cfg.AllowDevVault)
	if err != nil {
		log.Fatalf("vault init: %v", err)
	}

	stateObjStore, err := openObjectStore(cfg.StoreBackend, cfg.StoreFSRoot, cfg)
	if err != nil {
		log.Fatalf("open state object store (%s): %v", cfg.StoreBackend, err)
	}
	st := s3store.New(stateObjStore, s3store.Options{
		JournalBatchEvents: cfg.JournalBatchEvents,
		JournalBatchMs:     cfg.JournalBatchMs,
	})
	defer st.Close()

	if err := st.Migrate(ctx); err != nil {
		log.Fatalf("store init: %v", err)
	}

	var blobs store.ObjectStore
	if cfg.BlobBackend == cfg.StoreBackend && cfg.BlobFSRoot == cfg.StoreFSRoot {
		blobs = stateObjStore
	} else {
		blobs, err = openObjectStore(cfg.BlobBackend, cfg.BlobFSRoot, cfg)
		if err != nil {
			log.Fatalf("open blob store (%s): %v", cfg.BlobBackend, err)
		}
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
		log.Printf("camelrund listening on %s (storage=%s worker=%v)", cfg.ListenAddr, cfg.StoreBackend, cfg.WorkerEnabled)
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
