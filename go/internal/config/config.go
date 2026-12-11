// Package config loads runtime configuration from environment variables with
// safe development defaults for pure S3-compatible object storage.
package config

import (
	"os"
	"strconv"
	"strings"
	"time"
)

// Config holds the runtime configuration for camelrund.
type Config struct {
	ListenAddr         string
	StoreBackend       string // "mem", "fs", or "s3"
	StoreFSRoot        string
	BlobBackend        string // "mem", "fs", or "s3" (shares S3 credentials if s3)
	BlobFSRoot         string
	S3Endpoint         string
	S3Bucket           string
	S3Region           string
	S3AccessKey        string
	S3SecretKey        string
	JournalBatchEvents int
	JournalBatchMs     int
	AdminSecret        string
	VaultSecret        string
	VaultSecretNext    string
	VaultSealKey       string // "current" (default) or "next"
	AllowDevVault      bool
	DefaultModel       string
	OpenRouterAPIKey   string
	OpenRouterBaseURL  string
	OpenAIAPIKey       string
	OpenAIBaseURL      string
	AnthropicAPIKey    string
	WorkerEnabled      bool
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
	allowDevVault := envBool("ALLOW_DEV_VAULT_SECRET", true)
	storeBackend := strings.ToLower(envStr("CAMELRUN_STORE_BACKEND", envStr("CAMELRUN_BLOB_BACKEND", "fs")))
	switch storeBackend {
	case "mem", "fs", "s3":
	default:
		storeBackend = "fs"
	}
	blobBackend := strings.ToLower(envStr("CAMELRUN_BLOB_BACKEND", storeBackend))

	return Config{
		ListenAddr:         envStr("CAMELRUN_LISTEN_ADDR", ":8080"),
		StoreBackend:       storeBackend,
		StoreFSRoot:        envStr("CAMELRUN_STORE_FS_ROOT", "./camelrun-data"),
		BlobBackend:        blobBackend,
		BlobFSRoot:         envStr("CAMELRUN_BLOB_FS_ROOT", "./camelrun-blobs"),
		S3Endpoint:         os.Getenv("CAMELRUN_S3_ENDPOINT"),
		S3Bucket:           os.Getenv("CAMELRUN_S3_BUCKET"),
		S3Region:           envStr("CAMELRUN_S3_REGION", "auto"),
		S3AccessKey:        os.Getenv("CAMELRUN_S3_ACCESS_KEY"),
		S3SecretKey:        os.Getenv("CAMELRUN_S3_SECRET_KEY"),
		JournalBatchEvents: envInt("CAMELRUN_JOURNAL_BATCH_EVENTS", 32),
		JournalBatchMs:     envInt("CAMELRUN_JOURNAL_BATCH_MS", 250),
		AdminSecret:        os.Getenv("ADMIN_SECRET"),
		VaultSecret:        os.Getenv("VAULT_SECRET"),
		VaultSecretNext:    os.Getenv("VAULT_SECRET_NEXT"),
		VaultSealKey:       envStr("VAULT_SEAL_KEY", "current"),
		AllowDevVault:      allowDevVault,
		DefaultModel:       envStr("DEFAULT_MODEL", "azure/gpt-6-luna"),
		OpenRouterAPIKey:   os.Getenv("OPENROUTER_API_KEY"),
		OpenRouterBaseURL:  envStr("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1"),
		OpenAIAPIKey:       os.Getenv("OPENAI_API_KEY"),
		OpenAIBaseURL:      envStr("OPENAI_BASE_URL", "https://api.openai.com/v1"),
		AnthropicAPIKey:    os.Getenv("ANTHROPIC_API_KEY"),
		WorkerEnabled:      envBool("CAMELRUN_WORKER_ENABLED", true),
		WorkerID:           os.Getenv("CAMELRUN_WORKER_ID"),
		LeaseTTL:           envDuration("CAMELRUN_LEASE_TTL", 15*time.Second),
		LeaseRenewInterval: envDuration("CAMELRUN_LEASE_RENEW_INTERVAL", 5*time.Second),
		WorkerPollInterval: envDuration("CAMELRUN_WORKER_POLL_INTERVAL", 100*time.Millisecond),
		AllowMockModels:    envBool("ALLOW_MOCK_MODELS", true),
		AllowLoopbackURLs:  envBool("ALLOW_LOOPBACK_URLS", true),
		CommitSHA:          envStr("CAMELRUN_COMMIT_SHA", "dev"),
	}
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
