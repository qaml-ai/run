// Package config loads runtime configuration from environment variables with
// safe development defaults for pure S3-compatible object storage.
package config

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// Config holds the runtime configuration for camelrund.
type Config struct {
	ListenAddr         string
	StoreBackend       string // "mem", "fs", "s3", "s3-express", "tiered", "azure"
	StoreFSRoot        string
	BlobBackend        string // "mem", "fs", "s3", "s3-express", "tiered", "azure"
	BlobFSRoot         string
	S3Endpoint         string
	S3Bucket           string
	S3Region           string
	S3AccessKey        string
	S3SecretKey        string
	S3ExpressEndpoint  string
	S3ExpressBucket    string
	S3ExpressRegion    string
	S3ExpressAZID      string
	S3ExpressAccessKey string
	S3ExpressSecretKey string
	S3ExpressSessionMode string
	TieredPromoteMode     string // "async" (default) | "sync"
	TieredPromoteInterval time.Duration
	TieredBillingSync     bool
	AzureBlobEndpoint   string
	AzureBlobAccount    string
	AzureBlobKey        string
	AzureBlobContainer  string
	AzureBlobRedundancy string // "zrs" (default) | "lrs"
	AzureBlobUseLeases  bool
	DurabilityMode         string // "bucket" (default per relaxed SLA) | "fleet"
	FleetSecret            string
	PeerAdvertiseURL       string
	FleetZone              string
	FleetDataDir           string
	FleetReplicationFactor int
	FleetNodeTTL           time.Duration
	FleetHeartbeatInterval time.Duration
	FleetClockSkew         time.Duration
	OwnerRoutingEnabled    bool
	JournalBatchEvents int
	JournalBatchMs     int
	AdminSecret        string
	VaultSecret        string
	VaultSecretNext    string
	VaultSealKey       string // "current" (default) or "next"
	AllowDevVault      bool
	DefaultModel       string
	OpenRouterAPIKey             string
	OpenRouterBaseURL            string
	OpenRouterPricesURL          string
	OpenRouterGenerationURL      string
	PendingCostBaseDelayMs       int64
	OpenAIAPIKey                 string
	OpenAIBaseURL                string
	AnthropicAPIKey              string
	ToolIdentityIssuer           string
	ToolIdentityPrivateJWK       string
	ToolIdentityNextPublicJWK    string
	ToolIdentityPrevPublicJWK    string
	SandboxDriver                string // "sprites" (default) | "fake"
	SandboxDir                   string
	FlySpritesAPIURL             string
	FlySpritesToken              string
	FlySpritesOrg                string
	WorkflowSleepParkThresholdMs int64
	BuilderCutoverTenantID       string
	WorkerEnabled                bool
	WorkerID           string
	LeaseTTL           time.Duration
	LeaseRenewInterval time.Duration
	WorkerPollInterval time.Duration
	AllowMockModels    bool
	AllowLoopbackURLs  bool
	CommitSHA          string
}

// LoadFromEnv loads configuration from process environment variables.
func LoadFromEnv() Config {
	allowDevVault := envBool("ALLOW_DEV_VAULT_SECRET", false)
	storeBackend := strings.ToLower(envStr("CAMELRUN_STORE_BACKEND", envStr("CAMELRUN_BLOB_BACKEND", "fs")))
	blobBackend := strings.ToLower(envStr("CAMELRUN_BLOB_BACKEND", storeBackend))
	openRouterBase := envStr("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1")
	openRouterBaseTrim := strings.TrimRight(openRouterBase, "/")
	s3Region := envStr("CAMELRUN_S3_REGION", "auto")
	s3AccessKey := os.Getenv("CAMELRUN_S3_ACCESS_KEY")
	s3SecretKey := os.Getenv("CAMELRUN_S3_SECRET_KEY")
	expressAccessKey := envStr("CAMELRUN_S3_EXPRESS_ACCESS_KEY", s3AccessKey)
	expressSecretKey := envStr("CAMELRUN_S3_EXPRESS_SECRET_KEY", s3SecretKey)
	fleetSecret := os.Getenv("CAMELRUN_FLEET_SECRET")
	peerAdvertiseURL := strings.TrimRight(strings.TrimSpace(os.Getenv("CAMELRUN_PEER_ADVERTISE_URL")), "/")
	ownerRouting := peerAdvertiseURL != "" && fleetSecret != ""
	if v := strings.TrimSpace(os.Getenv("CAMELRUN_OWNER_ROUTING")); v != "" {
		ownerRouting = envBool("CAMELRUN_OWNER_ROUTING", ownerRouting)
	}
	durability := strings.ToLower(envStr("CAMELRUN_DURABILITY", envStr("DURABILITY", "bucket")))
	fleetRep := 1
	if v := strings.TrimSpace(os.Getenv("CAMELRUN_FLEET_REPLICATION_FACTOR")); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			fleetRep = n
		} else {
			fleetRep = -1
		}
	}

	return Config{
		ListenAddr:                   envStr("CAMELRUN_LISTEN_ADDR", ":8080"),
		StoreBackend:                 storeBackend,
		StoreFSRoot:                  envStr("CAMELRUN_STORE_FS_ROOT", "./camelrun-data"),
		BlobBackend:                  blobBackend,
		BlobFSRoot:                   envStr("CAMELRUN_BLOB_FS_ROOT", "./camelrun-blobs"),
		S3Endpoint:                   os.Getenv("CAMELRUN_S3_ENDPOINT"),
		S3Bucket:                     os.Getenv("CAMELRUN_S3_BUCKET"),
		S3Region:                     s3Region,
		S3AccessKey:                  s3AccessKey,
		S3SecretKey:                  s3SecretKey,
		S3ExpressEndpoint:            os.Getenv("CAMELRUN_S3_EXPRESS_ENDPOINT"),
		S3ExpressBucket:              os.Getenv("CAMELRUN_S3_EXPRESS_BUCKET"),
		S3ExpressRegion:              envStr("CAMELRUN_S3_EXPRESS_REGION", s3Region),
		S3ExpressAZID:                os.Getenv("CAMELRUN_S3_EXPRESS_AZ_ID"),
		S3ExpressAccessKey:           expressAccessKey,
		S3ExpressSecretKey:           expressSecretKey,
		S3ExpressSessionMode:         envStr("CAMELRUN_S3_EXPRESS_SESSION_MODE", "ReadWrite"),
		TieredPromoteMode:            strings.ToLower(envStr("CAMELRUN_TIERED_PROMOTE_MODE", "async")),
		TieredPromoteInterval:        envDuration("CAMELRUN_TIERED_PROMOTE_INTERVAL", 500*time.Millisecond),
		TieredBillingSync:            envBool("CAMELRUN_TIERED_BILLING_SYNC", true),
		AzureBlobEndpoint:            os.Getenv("CAMELRUN_AZURE_BLOB_ENDPOINT"),
		AzureBlobAccount:             os.Getenv("CAMELRUN_AZURE_BLOB_ACCOUNT"),
		AzureBlobKey:                 os.Getenv("CAMELRUN_AZURE_BLOB_KEY"),
		AzureBlobContainer:           os.Getenv("CAMELRUN_AZURE_BLOB_CONTAINER"),
		AzureBlobRedundancy:          strings.ToLower(envStr("CAMELRUN_AZURE_BLOB_REDUNDANCY", "zrs")),
		AzureBlobUseLeases:           envBool("CAMELRUN_AZURE_BLOB_USE_LEASES", false),
		DurabilityMode:               durability,
		FleetSecret:                  fleetSecret,
		PeerAdvertiseURL:             peerAdvertiseURL,
		FleetZone:                    os.Getenv("CAMELRUN_FLEET_ZONE"),
		FleetDataDir:                 envStr("CAMELRUN_FLEET_DATA_DIR", "./camelrun-fleet-wal"),
		FleetReplicationFactor:       fleetRep,
		FleetNodeTTL:                 envDuration("CAMELRUN_FLEET_NODE_TTL", 10*time.Second),
		FleetHeartbeatInterval:       envDuration("CAMELRUN_FLEET_HEARTBEAT_INTERVAL", 2*time.Second),
		FleetClockSkew:               envDuration("CAMELRUN_FLEET_CLOCK_SKEW", 30*time.Second),
		OwnerRoutingEnabled:          ownerRouting,
		JournalBatchEvents:           envInt("CAMELRUN_JOURNAL_BATCH_EVENTS", 32),
		JournalBatchMs:               envInt("CAMELRUN_JOURNAL_BATCH_MS", 250),
		AdminSecret:                  os.Getenv("ADMIN_SECRET"),
		VaultSecret:                  os.Getenv("VAULT_SECRET"),
		VaultSecretNext:              os.Getenv("VAULT_SECRET_NEXT"),
		VaultSealKey:                 envStr("VAULT_SEAL_KEY", "current"),
		AllowDevVault:                allowDevVault,
		DefaultModel:                 envStr("DEFAULT_MODEL", "azure/gpt-6-luna"),
		OpenRouterAPIKey:             os.Getenv("OPENROUTER_API_KEY"),
		OpenRouterBaseURL:            openRouterBase,
		OpenRouterPricesURL:          envStr("OPENROUTER_PRICES_URL", openRouterBaseTrim+"/models"),
		OpenRouterGenerationURL:      envStr("OPENROUTER_GENERATION_URL", openRouterBaseTrim+"/generation"),
		PendingCostBaseDelayMs:       int64(envInt("CAMELRUN_PENDING_COST_BASE_MS", 2000)),
		OpenAIAPIKey:                 os.Getenv("OPENAI_API_KEY"),
		OpenAIBaseURL:                envStr("OPENAI_BASE_URL", "https://api.openai.com/v1"),
		AnthropicAPIKey:              os.Getenv("ANTHROPIC_API_KEY"),
		ToolIdentityIssuer:           envStr("TOOL_IDENTITY_ISSUER", "http://127.0.0.1:8080/v2"),
		ToolIdentityPrivateJWK:       os.Getenv("TOOL_IDENTITY_PRIVATE_JWK"),
		ToolIdentityNextPublicJWK:    os.Getenv("TOOL_IDENTITY_NEXT_PUBLIC_JWK"),
		ToolIdentityPrevPublicJWK:    os.Getenv("TOOL_IDENTITY_PREVIOUS_PUBLIC_JWK"),
		SandboxDriver:                strings.ToLower(envStr("CAMELRUN_SANDBOX_DRIVER", "sprites")),
		SandboxDir:                   envStr("CAMELRUN_SANDBOX_DIR", ""),
		FlySpritesAPIURL:             envStr("FLY_SPRITES_API_URL", "https://api.sprites.dev"),
		FlySpritesToken:              os.Getenv("FLY_SPRITES_TOKEN"),
		FlySpritesOrg:                os.Getenv("FLY_SPRITES_ORG"),
		WorkflowSleepParkThresholdMs: int64(envInt("CAMELRUN_WF_SLEEP_PARK_MS", 2000)),
		BuilderCutoverTenantID:       os.Getenv("BUILDER_CUTOVER_CREDIT_TENANT_ID"),
		WorkerEnabled:                envBool("CAMELRUN_WORKER_ENABLED", true),
		WorkerID:                     os.Getenv("CAMELRUN_WORKER_ID"),
		LeaseTTL:                     envDuration("CAMELRUN_LEASE_TTL", 15*time.Second),
		LeaseRenewInterval:           envDuration("CAMELRUN_LEASE_RENEW_INTERVAL", 5*time.Second),
		WorkerPollInterval:           envDuration("CAMELRUN_WORKER_POLL_INTERVAL", 100*time.Millisecond),
		AllowMockModels:              envBool("ALLOW_MOCK_MODELS", true),
		AllowLoopbackURLs:            envBool("ALLOW_LOOPBACK_URLS", false),
		CommitSHA:                    envStr("CAMELRUN_COMMIT_SHA", "dev"),
	}
}

// Validate checks backend, durability, and driver configuration values without falling back silently.
func (c Config) Validate() error {
	switch strings.ToLower(strings.TrimSpace(c.StoreBackend)) {
	case "", "mem", "fs", "s3", "s3-express", "tiered", "azure":
	default:
		return fmt.Errorf("unknown store backend %q (supported: mem, fs, s3, s3-express, tiered, azure)", c.StoreBackend)
	}
	switch strings.ToLower(strings.TrimSpace(c.BlobBackend)) {
	case "", "mem", "fs", "s3", "s3-express", "tiered", "azure":
	default:
		return fmt.Errorf("unknown blob backend %q (supported: mem, fs, s3, s3-express, tiered, azure)", c.BlobBackend)
	}
	switch strings.ToLower(strings.TrimSpace(c.TieredPromoteMode)) {
	case "", "async", "sync":
	default:
		return fmt.Errorf("unknown tiered promote mode %q (supported: async, sync)", c.TieredPromoteMode)
	}
	switch strings.ToLower(strings.TrimSpace(c.AzureBlobRedundancy)) {
	case "", "zrs", "lrs":
	default:
		return fmt.Errorf("unknown azure blob redundancy %q (supported: zrs, lrs)", c.AzureBlobRedundancy)
	}
	dur := strings.ToLower(strings.TrimSpace(c.DurabilityMode))
	switch dur {
	case "", "bucket", "fleet":
	default:
		return fmt.Errorf("unknown durability mode %q (supported: bucket, fleet)", c.DurabilityMode)
	}
	if dur == "fleet" {
		if strings.TrimSpace(c.FleetSecret) == "" {
			return fmt.Errorf("CAMELRUN_FLEET_SECRET is required when durability mode is fleet")
		}
		if c.FleetReplicationFactor < 1 || c.FleetReplicationFactor > 2 {
			return fmt.Errorf("CAMELRUN_FLEET_REPLICATION_FACTOR must be 1 or 2, got %d", c.FleetReplicationFactor)
		}
	}
	if c.OwnerRoutingEnabled && strings.TrimSpace(c.PeerAdvertiseURL) != "" && strings.TrimSpace(c.FleetSecret) == "" {
		return fmt.Errorf("CAMELRUN_FLEET_SECRET is required when owner routing is enabled")
	}
	switch strings.ToLower(strings.TrimSpace(c.SandboxDriver)) {
	case "", "sprites", "fake":
	default:
		return fmt.Errorf("unknown sandbox driver %q (supported: sprites, fake)", c.SandboxDriver)
	}
	return nil
}

func envStr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envInt(key string, fallback int) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	if n, err := strconv.Atoi(v); err == nil && n > 0 {
		return n
	}
	return fallback
}

func envBool(key string, fallback bool) bool {
	v := strings.TrimSpace(strings.ToLower(os.Getenv(key)))
	if v == "" {
		return fallback
	}
	switch v {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return fallback
	}
}

func envDuration(key string, fallback time.Duration) time.Duration {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	if d, err := time.ParseDuration(v); err == nil && d > 0 {
		return d
	}
	if ms, err := strconv.Atoi(v); err == nil && ms > 0 {
		return time.Duration(ms) * time.Millisecond
	}
	return fallback
}
