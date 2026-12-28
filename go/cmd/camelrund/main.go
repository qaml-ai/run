// Command camelrund starts the Go camelRun API server and durable background worker
// backed purely by S3/Azure-compatible ObjectStore CAS (Azure Blob, S3, R2, MinIO, FS, or Mem).
package main

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"runtime/debug"
	"syscall"
	"time"

	"github.com/qaml-ai/run/go/internal/api"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/fleet"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/netguard"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

func openObjectStore(backend, fsRoot string, cfg config.Config) (store.ObjectStore, func(), error) {
	noop := func() {}
	switch backend {
	case "s3":
		if cfg.S3Bucket == "" {
			return nil, noop, fmt.Errorf("CAMELRUN_S3_BUCKET is required when backend is s3")
		}
		return store.NewS3ObjectStore(cfg.S3Endpoint, cfg.S3Bucket, cfg.S3Region, cfg.S3AccessKey, cfg.S3SecretKey), noop, nil
	case "s3-express":
		if cfg.S3ExpressBucket == "" {
			return nil, noop, fmt.Errorf("CAMELRUN_S3_EXPRESS_BUCKET is required when backend is s3-express")
		}
		return store.NewS3ExpressObjectStore(store.S3ExpressConfig{
			Endpoint:    cfg.S3ExpressEndpoint,
			Bucket:      cfg.S3ExpressBucket,
			Region:      cfg.S3ExpressRegion,
			AZID:        cfg.S3ExpressAZID,
			AccessKey:   cfg.S3ExpressAccessKey,
			SecretKey:   cfg.S3ExpressSecretKey,
			SessionMode: cfg.S3ExpressSessionMode,
		}), noop, nil
	case "azure":
		az, err := store.NewAzureBlobObjectStore(store.AzureBlobConfig{
			Endpoint:  cfg.AzureBlobEndpoint,
			Account:   cfg.AzureBlobAccount,
			Key:       cfg.AzureBlobKey,
			Container: cfg.AzureBlobContainer,
		})
		return az, noop, err
	case "fs":
		fs, err := store.NewFSObjectStore(fsRoot)
		return fs, noop, err
	case "mem":
		return store.NewMemObjectStore(), noop, nil
	default:
		return nil, noop, fmt.Errorf("unknown object store backend %q", backend)
	}
}

func applyMemoryLimit(cfg config.Config) (bool, int64) {
	if cfg.MemoryLimitBytes <= 0 {
		return false, 0
	}
	return true, debug.SetMemoryLimit(cfg.MemoryLimitBytes)
}

func main() {
	cfg := config.LoadFromEnv()
	if err := cfg.Validate(); err != nil {
		log.Fatalf("config validation: %v", err)
	}
	if applied, _ := applyMemoryLimit(cfg); applied {
		log.Printf("applied CAMELRUN_MEMORY_LIMIT=%d bytes", cfg.MemoryLimitBytes)
	}
	if cfg.WorkerID == "" {
		cfg.WorkerID = crypto.RandomID("wrk", 6)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	vault, err := crypto.NewVaultKeys(cfg.VaultSecret, cfg.VaultSecretNext, cfg.VaultSealKey, cfg.AllowDevVault)
	if err != nil {
		log.Fatalf("vault init: %v", err)
	}

	stateObjStore, closeStateObj, err := openObjectStore(cfg.StoreBackend, cfg.StoreFSRoot, cfg)
	if err != nil {
		log.Fatalf("open state object store (%s): %v", cfg.StoreBackend, err)
	}
	defer closeStateObj()

	st := s3store.New(stateObjStore, s3store.Options{
		JournalBatchEvents:   cfg.JournalBatchEvents,
		JournalBatchMs:       cfg.JournalBatchMs,
		MaxHeadSegments:      cfg.HeadMaxSegments,
		MaxHeadEventSegments: cfg.HeadMaxEventSegments,
		MaxHeadSteps:         cfg.HeadMaxSteps,
		MaxHeadRunSummaries:  cfg.HeadMaxRunSummaries,
		MaxHeadIdempKeys:     cfg.HeadMaxIdempKeys,
	})
	defer st.Close()

	var fleetMgr *fleet.Manager
	if cfg.OwnerRoutingEnabled && cfg.PeerAdvertiseURL != "" {
		fleetMgr, err = fleet.NewManager(cfg, stateObjStore, cfg.WorkerID)
		if err != nil {
			log.Fatalf("owner router init: %v", err)
		}
	}

	if err := st.Migrate(ctx); err != nil {
		log.Fatalf("store init: %v", err)
	}

	var blobs store.ObjectStore
	closeBlobs := func() {}
	if cfg.BlobBackend == cfg.StoreBackend && cfg.BlobFSRoot == cfg.StoreFSRoot {
		blobs = stateObjStore
	} else {
		blobs, closeBlobs, err = openObjectStore(cfg.BlobBackend, cfg.BlobFSRoot, cfg)
		if err != nil {
			log.Fatalf("open blob store (%s): %v", cfg.BlobBackend, err)
		}
	}
	defer closeBlobs()

	broker := events.NewBroker()
	tools := engine.NewRegistry(cfg.AllowLoopbackURLs)
	tools.MaxToolOutputBytes = cfg.ToolOutputMaxBytes
	llmClient := &llm.RouterClient{
		Cfg:   cfg,
		Store: st,
		Vault: vault,
		TenantHTTP: netguard.NewSafeHTTPClient(netguard.Options{
			AllowLoopback: cfg.AllowLoopbackURLs,
			RequireHTTPS:  !cfg.AllowLoopbackURLs,
			Timeout:       5 * time.Minute,
		}),
	}
	eng := &engine.Engine{
		Store:  st,
		Blobs:  blobs,
		LLM:    llmClient,
		Tools:  tools,
		Broker: broker,
		Cfg:    cfg,
	}
	runner := engine.NewRunner(eng, cfg.WorkerID, cfg.WorkerPollInterval)
	srv, err := api.NewServer(cfg, st, blobs, vault, llmClient, tools, broker, eng, runner)
	if err != nil {
		log.Fatalf("server init: %v", err)
	}
	srv.Fleet = fleetMgr
	if fleetMgr != nil {
		fleetMgr.Start(ctx)
	}
	if cfg.WorkerEnabled {
		runner.Start(ctx)
	}
	httpSrv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("camelrund listening on %s (storage=%s routing=%v worker=%v)", cfg.ListenAddr, cfg.StoreBackend, fleetMgr != nil, cfg.WorkerEnabled)
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("http server: %v", err)
		}
	}()

	<-ctx.Done()
	log.Printf("camelrund shutting down...")
	shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	srv.Shutdown()
	_ = httpSrv.Shutdown(shutCtx)
	if srv.Workflows != nil {
		srv.Workflows.Wait()
	}
	runner.WaitShutdown()
	if fleetMgr != nil {
		fleetMgr.Close()
	}
	os.Exit(0)
}
