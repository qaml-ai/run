// Package config loads runtime configuration from environment variables with
// safe development defaults for pure S3/Azure-compatible object storage.
package config

import (
	"fmt"
	"math"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// MinFleetSecretLen is the minimum length required for CAMELRUN_FLEET_SECRET (32 bytes).
const MinFleetSecretLen = 32

// Config holds the runtime configuration for camelrund.
type Config struct {
	ListenAddr                   string
	StoreBackend                 string // "mem", "fs", "s3", "s3-express", "azure"
	StoreFSRoot                  string
	BlobBackend                  string // "mem", "fs", "s3", "s3-express", "azure"
	BlobFSRoot                   string
	S3Endpoint                   string
	S3Bucket                     string
	S3Region                     string
	S3AccessKey                  string
	S3SecretKey                  string
	S3ExpressEndpoint            string
	S3ExpressBucket              string
	S3ExpressRegion              string
	S3ExpressAZID                string
	S3ExpressAccessKey           string
	S3ExpressSecretKey           string
	S3ExpressSessionMode         string
	AzureBlobEndpoint            string
	AzureBlobAccount             string
	AzureBlobKey                 string
	AzureBlobContainer           string
	FleetSecret                  string
	PeerAdvertiseURL             string
	FleetNodeTTL                 time.Duration
	FleetHeartbeatInterval       time.Duration
	FleetClockSkew               time.Duration
	OwnerRoutingEnabled          bool
	JournalBatchEvents           int
	JournalBatchMs               int
	AdminSecret                  string
	VaultSecret                  string
	VaultSecretNext              string
	VaultSealKey                 string // "current" (default) or "next"
	AllowDevVault                bool
	DefaultModel                 string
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
	SandboxDriver                string // "container" (default) | "fake"
	AllowDevFakeSandbox          bool
	SandboxDir                   string
	ContainerHost                string // "unix:///var/run/docker.sock" (default) | "tcp://..." | "http(s)://..."
	ContainerRuntime             string // "" | "runc" | "runsc" | "kata" | ...
	ContainerImage               string // default "debian:bookworm-slim"
	ContainerMemoryMB            int
	ContainerCPUs                float64
	ContainerPidsLimit           int64
	ContainerNetwork             string // "none" (default) | "bridge" | named network
	ContainerWorkspaceRoot       string
	ContainerSharedWorkspace     bool   // required true when CAMELRUN_CONTAINER_HOST is non-unix
	ContainerPullPolicy          string // "if-not-present" (default) | "always" | "never"
	WorkflowSleepParkThresholdMs int64
	CodemodePoolSize             int
	CodemodeMaxMemoryMB          int
	CodemodeTimeoutMs            int64
	BuilderCutoverTenantID       string
	WorkerEnabled                bool
	WorkerID                     string
	LeaseTTL                     time.Duration
	LeaseRenewInterval           time.Duration
	WorkerPollInterval           time.Duration
	WorkerPollMaxInterval        time.Duration
	AllowMockModels              bool
	AllowLoopbackURLs            bool
	CommitSHA                    string
	MemoryLimitBytes             int64
	MaxRequestBodyBytes          int64
	BlobSpillBytes               int
	ToolOutputMaxBytes           int
	ActiveImageWindow            int
	MaxRehydrateBytes            int64
	AutoCompactDisabled          bool
	AutoCompactRatio             float64
	AutoCompactMaxTokens         int
	AutoCompactMaxBytes          int
	HeadMaxSegments              int
	HeadMaxEventSegments         int
	HeadMaxSteps                 int
	HeadMaxRunSummaries          int
	HeadMaxIdempKeys             int

	parseErrors []string
}

// LoadFromEnv loads configuration from process environment variables.
func LoadFromEnv() Config {
	var parseErrs []string

	allowDevVault := parseEnvBool("ALLOW_DEV_VAULT_SECRET", false, &parseErrs)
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
		ownerRouting = parseEnvBool("CAMELRUN_OWNER_ROUTING", ownerRouting, &parseErrs)
	}

	storeFSRoot := envStr("CAMELRUN_STORE_FS_ROOT", "./camelrun-data")
	allowMockModels := parseEnvBool("ALLOW_MOCK_MODELS", true, &parseErrs)
	autoCompactEnabled := parseEnvBool("CAMELRUN_AUTO_COMPACT_ENABLED", true, &parseErrs)
	return Config{
		ListenAddr:                   envStr("CAMELRUN_LISTEN_ADDR", ":8080"),
		StoreBackend:                 storeBackend,
		StoreFSRoot:                  storeFSRoot,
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
		AzureBlobEndpoint:            os.Getenv("CAMELRUN_AZURE_BLOB_ENDPOINT"),
		AzureBlobAccount:             os.Getenv("CAMELRUN_AZURE_BLOB_ACCOUNT"),
		AzureBlobKey:                 os.Getenv("CAMELRUN_AZURE_BLOB_KEY"),
		AzureBlobContainer:           os.Getenv("CAMELRUN_AZURE_BLOB_CONTAINER"),
		FleetSecret:                  fleetSecret,
		PeerAdvertiseURL:             peerAdvertiseURL,
		FleetNodeTTL:                 parseEnvDuration("CAMELRUN_FLEET_NODE_TTL", 10*time.Second, &parseErrs),
		FleetHeartbeatInterval:       parseEnvDuration("CAMELRUN_FLEET_HEARTBEAT_INTERVAL", 2*time.Second, &parseErrs),
		FleetClockSkew:               parseEnvDuration("CAMELRUN_FLEET_CLOCK_SKEW", 30*time.Second, &parseErrs),
		OwnerRoutingEnabled:          ownerRouting,
		JournalBatchEvents:           parseEnvInt("CAMELRUN_JOURNAL_BATCH_EVENTS", 32, &parseErrs),
		JournalBatchMs:               parseEnvInt("CAMELRUN_JOURNAL_BATCH_MS", 250, &parseErrs),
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
		PendingCostBaseDelayMs:       int64(parseEnvInt("CAMELRUN_PENDING_COST_BASE_MS", 2000, &parseErrs)),
		OpenAIAPIKey:                 os.Getenv("OPENAI_API_KEY"),
		OpenAIBaseURL:                envStr("OPENAI_BASE_URL", "https://api.openai.com/v1"),
		AnthropicAPIKey:              os.Getenv("ANTHROPIC_API_KEY"),
		ToolIdentityIssuer:           envStr("TOOL_IDENTITY_ISSUER", "http://127.0.0.1:8080/v2"),
		ToolIdentityPrivateJWK:       os.Getenv("TOOL_IDENTITY_PRIVATE_JWK"),
		ToolIdentityNextPublicJWK:    os.Getenv("TOOL_IDENTITY_NEXT_PUBLIC_JWK"),
		ToolIdentityPrevPublicJWK:    os.Getenv("TOOL_IDENTITY_PREVIOUS_PUBLIC_JWK"),
		SandboxDriver:                strings.ToLower(envStr("CAMELRUN_SANDBOX_DRIVER", "container")),
		AllowDevFakeSandbox:          parseEnvBool("CAMELRUN_ALLOW_DEV_FAKE_SANDBOX", false, &parseErrs),
		SandboxDir:                   envStr("CAMELRUN_SANDBOX_DIR", ""),
		ContainerHost:                envStr("CAMELRUN_CONTAINER_HOST", "unix:///var/run/docker.sock"),
		ContainerRuntime:             envStr("CAMELRUN_CONTAINER_RUNTIME", ""),
		ContainerImage:               envStr("CAMELRUN_CONTAINER_IMAGE", "debian:bookworm-slim"),
		ContainerMemoryMB:            parseEnvInt("CAMELRUN_CONTAINER_MEMORY_MB", 512, &parseErrs),
		ContainerCPUs:                parseEnvFloat("CAMELRUN_CONTAINER_CPUS", 1.0, &parseErrs),
		ContainerPidsLimit:           int64(parseEnvInt("CAMELRUN_CONTAINER_PIDS_LIMIT", 256, &parseErrs)),
		ContainerNetwork:             envStr("CAMELRUN_CONTAINER_NETWORK", "none"),
		ContainerWorkspaceRoot:       envStr("CAMELRUN_CONTAINER_WORKSPACE_ROOT", filepath.Join(storeFSRoot, "workspaces")),
		ContainerSharedWorkspace:     parseEnvBool("CAMELRUN_CONTAINER_SHARED_WORKSPACE", false, &parseErrs),
		ContainerPullPolicy:          strings.ToLower(envStr("CAMELRUN_CONTAINER_PULL_POLICY", "if-not-present")),
		WorkflowSleepParkThresholdMs: int64(parseEnvInt("CAMELRUN_WF_SLEEP_PARK_MS", 2000, &parseErrs)),
		CodemodePoolSize:             parseCodemodePoolSize(&parseErrs),
		CodemodeMaxMemoryMB:          parseEnvInt("CAMELRUN_CODEMODE_MAX_MEMORY_MB", 32, &parseErrs),
		CodemodeTimeoutMs:            int64(parseEnvInt("CAMELRUN_CODEMODE_TIMEOUT_MS", 30000, &parseErrs)),
		BuilderCutoverTenantID:       os.Getenv("BUILDER_CUTOVER_CREDIT_TENANT_ID"),
		WorkerEnabled:                parseEnvBool("CAMELRUN_WORKER_ENABLED", true, &parseErrs),
		WorkerID:                     os.Getenv("CAMELRUN_WORKER_ID"),
		LeaseTTL:                     parseEnvDuration("CAMELRUN_LEASE_TTL", 15*time.Second, &parseErrs),
		LeaseRenewInterval:           parseEnvDuration("CAMELRUN_LEASE_RENEW_INTERVAL", 5*time.Second, &parseErrs),
		WorkerPollInterval:           parseEnvDuration("CAMELRUN_WORKER_POLL_INTERVAL", 100*time.Millisecond, &parseErrs),
		WorkerPollMaxInterval:        parseEnvDuration("CAMELRUN_WORKER_POLL_MAX_INTERVAL", 3*time.Second, &parseErrs),
		AllowMockModels:              allowMockModels,
		AllowLoopbackURLs:            parseEnvBool("ALLOW_LOOPBACK_URLS", false, &parseErrs),
		CommitSHA:                    envStr("CAMELRUN_COMMIT_SHA", "dev"),
		MemoryLimitBytes:             parseEnvByteSize("CAMELRUN_MEMORY_LIMIT", 0, &parseErrs),
		MaxRequestBodyBytes:          parseEnvByteSize("CAMELRUN_MAX_REQUEST_BODY_BYTES", 8<<20, &parseErrs),
		BlobSpillBytes:               parseEnvByteSizeInt("CAMELRUN_BLOB_SPILL_BYTES", 32*1024, &parseErrs),
		ToolOutputMaxBytes:           parseEnvByteSizeInt("CAMELRUN_TOOL_OUTPUT_MAX_BYTES", 1<<20, &parseErrs),
		ActiveImageWindow:            parseEnvInt("CAMELRUN_ACTIVE_IMAGE_WINDOW", 4, &parseErrs),
		MaxRehydrateBytes:            parseEnvByteSize("CAMELRUN_MAX_REHYDRATE_BYTES", 2<<20, &parseErrs),
		AutoCompactDisabled:          !autoCompactEnabled,
		AutoCompactRatio:             parseEnvFloat("CAMELRUN_AUTO_COMPACT_RATIO", 0.80, &parseErrs),
		AutoCompactMaxTokens:         parseEnvInt("CAMELRUN_AUTO_COMPACT_TOKENS", 0, &parseErrs),
		AutoCompactMaxBytes:          parseEnvByteSizeInt("CAMELRUN_AUTO_COMPACT_BYTES", 0, &parseErrs),
		HeadMaxSegments:              parseEnvInt("CAMELRUN_HEAD_MAX_SEGMENTS", 32, &parseErrs),
		HeadMaxEventSegments:         parseEnvInt("CAMELRUN_HEAD_MAX_EVENT_SEGMENTS", 32, &parseErrs),
		HeadMaxSteps:                 parseEnvInt("CAMELRUN_HEAD_MAX_STEPS", 200, &parseErrs),
		HeadMaxRunSummaries:          parseEnvInt("CAMELRUN_HEAD_MAX_RUN_SUMMARIES", 200, &parseErrs),
		HeadMaxIdempKeys:             parseEnvInt("CAMELRUN_HEAD_MAX_IDEMP_KEYS", 256, &parseErrs),
		parseErrors:                  parseErrs,
	}
}

// Validate checks backend, routing, poll/lease intervals, and driver configuration without falling back silently.
func (c Config) Validate() error {
	if len(c.parseErrors) > 0 {
		return fmt.Errorf("invalid environment configuration: %s", strings.Join(c.parseErrors, "; "))
	}
	switch strings.ToLower(strings.TrimSpace(c.StoreBackend)) {
	case "", "mem", "fs", "s3", "s3-express", "azure":
	default:
		return fmt.Errorf("unknown store backend %q (supported: mem, fs, s3, s3-express, azure)", c.StoreBackend)
	}
	switch strings.ToLower(strings.TrimSpace(c.BlobBackend)) {
	case "", "mem", "fs", "s3", "s3-express", "azure":
	default:
		return fmt.Errorf("unknown blob backend %q (supported: mem, fs, s3, s3-express, azure)", c.BlobBackend)
	}
	if c.OwnerRoutingEnabled {
		if strings.TrimSpace(c.FleetSecret) == "" {
			return fmt.Errorf("CAMELRUN_FLEET_SECRET is required when owner routing is enabled")
		}
		if len(c.FleetSecret) < MinFleetSecretLen {
			return fmt.Errorf("CAMELRUN_FLEET_SECRET must be at least %d bytes", MinFleetSecretLen)
		}
	} else if c.FleetSecret != "" && len(c.FleetSecret) < MinFleetSecretLen {
		return fmt.Errorf("CAMELRUN_FLEET_SECRET must be at least %d bytes", MinFleetSecretLen)
	}
	if c.WorkerPollInterval < 0 || c.WorkerPollMaxInterval < 0 || c.LeaseTTL < 0 || c.LeaseRenewInterval < 0 {
		return fmt.Errorf("poll and lease durations must be non-negative")
	}
	if c.WorkerPollMaxInterval > 0 && c.WorkerPollInterval > 0 && c.WorkerPollMaxInterval < c.WorkerPollInterval {
		return fmt.Errorf("CAMELRUN_WORKER_POLL_MAX_INTERVAL (%v) must be >= CAMELRUN_WORKER_POLL_INTERVAL (%v)", c.WorkerPollMaxInterval, c.WorkerPollInterval)
	}
	drv := strings.ToLower(strings.TrimSpace(c.SandboxDriver))
	switch drv {
	case "", "container":
	case "fake":
		if !c.AllowDevFakeSandbox {
			return fmt.Errorf("fake sandbox driver executes host commands as the server uid and requires CAMELRUN_ALLOW_DEV_FAKE_SANDBOX=true (dev/test only)")
		}
	default:
		return fmt.Errorf("unknown sandbox driver %q (supported: container, fake)", c.SandboxDriver)
	}
	if c.ContainerHost != "" {
		if err := ValidateContainerHost(c.ContainerHost); err != nil {
			return err
		}
		if IsRemoteContainerHost(c.ContainerHost) && !c.ContainerSharedWorkspace {
			return fmt.Errorf("remote CAMELRUN_CONTAINER_HOST requires CAMELRUN_CONTAINER_SHARED_WORKSPACE=true to confirm the workspace root is mounted identically on the daemon host")
		}
	}
	if c.ContainerRuntime != "" {
		if err := ValidateContainerRuntime(c.ContainerRuntime); err != nil {
			return err
		}
	}
	if c.ContainerImage != "" {
		if err := ValidateContainerImage(c.ContainerImage); err != nil {
			return err
		}
	}
	if c.ContainerNetwork != "" {
		if err := ValidateContainerNetwork(c.ContainerNetwork); err != nil {
			return err
		}
	}
	if c.ContainerPullPolicy != "" {
		if err := ValidateContainerPullPolicy(c.ContainerPullPolicy); err != nil {
			return err
		}
	}
	if c.ContainerMemoryMB < 0 || (c.ContainerMemoryMB > 0 && (c.ContainerMemoryMB < 16 || c.ContainerMemoryMB > 1048576)) {
		return fmt.Errorf("CAMELRUN_CONTAINER_MEMORY_MB (%d) must be in [16, 1048576]", c.ContainerMemoryMB)
	}
	if math.IsNaN(c.ContainerCPUs) || math.IsInf(c.ContainerCPUs, 0) || c.ContainerCPUs < 0 || (c.ContainerCPUs > 0 && (c.ContainerCPUs < 0.01 || c.ContainerCPUs > 256)) {
		return fmt.Errorf("CAMELRUN_CONTAINER_CPUS (%v) must be in [0.01, 256]", c.ContainerCPUs)
	}
	if c.ContainerPidsLimit < 0 || (c.ContainerPidsLimit > 0 && c.ContainerPidsLimit < 16) {
		return fmt.Errorf("CAMELRUN_CONTAINER_PIDS_LIMIT (%d) must be >= 16", c.ContainerPidsLimit)
	}
	if strings.ContainsRune(c.ContainerWorkspaceRoot, 0) {
		return fmt.Errorf("CAMELRUN_CONTAINER_WORKSPACE_ROOT contains NUL byte")
	}
	if c.MemoryLimitBytes < 0 || c.MaxRequestBodyBytes < 0 || c.BlobSpillBytes < 0 || c.ToolOutputMaxBytes < 0 ||
		c.ActiveImageWindow < 0 || c.MaxRehydrateBytes < 0 || c.AutoCompactMaxTokens < 0 || c.AutoCompactMaxBytes < 0 ||
		c.HeadMaxSegments < 0 || c.HeadMaxEventSegments < 0 || c.HeadMaxSteps < 0 || c.HeadMaxRunSummaries < 0 || c.HeadMaxIdempKeys < 0 {
		return fmt.Errorf("memory and rolling-cap settings must be non-negative")
	}
	if math.IsNaN(c.AutoCompactRatio) || math.IsInf(c.AutoCompactRatio, 0) || c.AutoCompactRatio < 0 || c.AutoCompactRatio > 1 {
		return fmt.Errorf("CAMELRUN_AUTO_COMPACT_RATIO (%v) must be in (0, 1]", c.AutoCompactRatio)
	}
	if c.CodemodePoolSize < 0 || c.CodemodePoolSize > 64 {
		return fmt.Errorf("CAMELRUN_CODEMODE_POOL_SIZE must be in [0, 64]")
	}
	if c.CodemodeMaxMemoryMB < 0 || (c.CodemodeMaxMemoryMB > 0 && (c.CodemodeMaxMemoryMB < 4 || c.CodemodeMaxMemoryMB > 2048)) {
		return fmt.Errorf("CAMELRUN_CODEMODE_MAX_MEMORY_MB (%d) must be in [4, 2048]", c.CodemodeMaxMemoryMB)
	}
	if c.CodemodeTimeoutMs < 0 || (c.CodemodeTimeoutMs > 0 && (c.CodemodeTimeoutMs < 10 || c.CodemodeTimeoutMs > 600000)) {
		return fmt.Errorf("CAMELRUN_CODEMODE_TIMEOUT_MS (%d) must be in [10, 600000]", c.CodemodeTimeoutMs)
	}
	return nil
}

// ParseByteSize parses a positive integer byte count or suffixed size (B, K/KB/KiB, M/MB/MiB, G/GB/GiB, T/TB/TiB).
func ParseByteSize(raw string) (int64, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, fmt.Errorf("empty byte size")
	}
	lower := strings.ToLower(s)
	type unit struct {
		suf  string
		mult int64
	}
	units := []unit{
		{"tib", 1 << 40}, {"gib", 1 << 30}, {"mib", 1 << 20}, {"kib", 1 << 10},
		{"tb", 1000 * 1000 * 1000 * 1000}, {"gb", 1000 * 1000 * 1000}, {"mb", 1000 * 1000}, {"kb", 1000},
		{"t", 1 << 40}, {"g", 1 << 30}, {"m", 1 << 20}, {"k", 1 << 10},
		{"b", 1},
	}
	mult := int64(1)
	numPart := lower
	for _, u := range units {
		if strings.HasSuffix(lower, u.suf) {
			mult = u.mult
			numPart = strings.TrimSpace(strings.TrimSuffix(lower, u.suf))
			break
		}
	}
	n, err := strconv.ParseInt(numPart, 10, 64)
	if err != nil || n <= 0 {
		return 0, fmt.Errorf("invalid positive byte size %q", raw)
	}
	if n > math.MaxInt64/mult {
		return 0, fmt.Errorf("byte size overflows int64: %q", raw)
	}
	return n * mult, nil
}

func envStr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func parseCodemodePoolSize(errs *[]string) int {
	const key = "CAMELRUN_CODEMODE_POOL_SIZE"
	if strings.TrimSpace(os.Getenv(key)) == "0" {
		return 0
	}
	return parseEnvInt(key, 2, errs)
}

func parseEnvInt(key string, fallback int, errs *[]string) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		*errs = append(*errs, fmt.Sprintf("%s=%q (expected positive integer)", key, v))
		return fallback
	}
	return n
}

func parseEnvBool(key string, fallback bool, errs *[]string) bool {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	switch strings.ToLower(raw) {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		*errs = append(*errs, fmt.Sprintf("%s=%q (expected boolean true/false)", key, raw))
		return fallback
	}
}

func parseEnvDuration(key string, fallback time.Duration, errs *[]string) time.Duration {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	if d, err := time.ParseDuration(v); err == nil {
		if d <= 0 {
			*errs = append(*errs, fmt.Sprintf("%s=%q (expected positive duration)", key, v))
			return fallback
		}
		return d
	}
	if ms, err := strconv.Atoi(v); err == nil {
		if ms <= 0 {
			*errs = append(*errs, fmt.Sprintf("%s=%q (expected positive duration or ms)", key, v))
			return fallback
		}
		return time.Duration(ms) * time.Millisecond
	}
	*errs = append(*errs, fmt.Sprintf("%s=%q (invalid duration)", key, v))
	return fallback
}

func parseEnvByteSize(key string, fallback int64, errs *[]string) int64 {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	n, err := ParseByteSize(v)
	if err != nil {
		*errs = append(*errs, fmt.Sprintf("%s=%q (%v)", key, v, err))
		return fallback
	}
	return n
}

func parseEnvByteSizeInt(key string, fallback int, errs *[]string) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	n, err := ParseByteSize(v)
	if err != nil || n > math.MaxInt {
		*errs = append(*errs, fmt.Sprintf("%s=%q (expected positive byte size within int range)", key, v))
		return fallback
	}
	return int(n)
}

func parseEnvFloat(key string, fallback float64, errs *[]string) float64 {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f <= 0 {
		*errs = append(*errs, fmt.Sprintf("%s=%q (expected positive number)", key, v))
		return fallback
	}
	return f
}

// IsRemoteContainerHost reports whether raw specifies a non-unix container engine endpoint.
func IsRemoteContainerHost(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return false
	}
	return !strings.EqualFold(u.Scheme, "unix")
}

// ValidateContainerHost validates CAMELRUN_CONTAINER_HOST (unix://, tcp://, http://, or https://).
// Errors intentionally omit the raw URL, parser errors containing it, and invalid schemes so credentials cannot leak into logs.
func ValidateContainerHost(raw string) error {
	if raw == "" {
		return fmt.Errorf("CAMELRUN_CONTAINER_HOST must not be empty")
	}
	for _, r := range raw {
		if r <= 0x20 || r == 0x7f {
			return fmt.Errorf("CAMELRUN_CONTAINER_HOST contains whitespace or control characters")
		}
	}
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("invalid CAMELRUN_CONTAINER_HOST: malformed endpoint URL")
	}
	if u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		return fmt.Errorf("invalid CAMELRUN_CONTAINER_HOST: query, fragment, and userinfo are not allowed")
	}
	switch strings.ToLower(u.Scheme) {
	case "unix":
		if u.Host != "" || !strings.HasPrefix(u.Path, "/") || u.Path == "/" {
			return fmt.Errorf("invalid unix CAMELRUN_CONTAINER_HOST: expected unix:///abs/path/to/docker.sock")
		}
	case "tcp":
		host, portStr, err := net.SplitHostPort(u.Host)
		if err != nil || host == "" {
			return fmt.Errorf("invalid tcp CAMELRUN_CONTAINER_HOST: expected tcp://host:port")
		}
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return fmt.Errorf("invalid port in tcp CAMELRUN_CONTAINER_HOST (must be in 1..65535)")
		}
	case "http", "https":
		scheme := strings.ToLower(u.Scheme)
		if u.Host == "" || u.Hostname() == "" || strings.HasSuffix(u.Host, ":") {
			return fmt.Errorf("invalid %s CAMELRUN_CONTAINER_HOST: expected %s://host[:port]", scheme, scheme)
		}
		if portStr := u.Port(); portStr != "" {
			port, err := strconv.Atoi(portStr)
			if err != nil || port < 1 || port > 65535 {
				return fmt.Errorf("invalid port in %s CAMELRUN_CONTAINER_HOST (must be in 1..65535)", scheme)
			}
		}
	default:
		return fmt.Errorf("unsupported CAMELRUN_CONTAINER_HOST scheme (supported: unix://, tcp://, http://, https://)")
	}
	return nil
}

// ValidateContainerRuntime validates CAMELRUN_CONTAINER_RUNTIME against a safe identifier charset.
func ValidateContainerRuntime(raw string) error {
	if raw == "" {
		return nil
	}
	if !isSafeContainerIdent(raw) {
		return fmt.Errorf("invalid CAMELRUN_CONTAINER_RUNTIME %q (must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$)", raw)
	}
	return nil
}

// ValidateContainerImage validates CAMELRUN_CONTAINER_IMAGE reference syntax cleanly.
func ValidateContainerImage(raw string) error {
	if raw == "" || len(raw) > 256 || strings.HasPrefix(raw, "-") {
		return fmt.Errorf("invalid CAMELRUN_CONTAINER_IMAGE %q", raw)
	}
	for _, r := range raw {
		if r <= 0x20 || r == 0x7f || r == '?' || r == '#' {
			return fmt.Errorf("invalid CAMELRUN_CONTAINER_IMAGE %q", raw)
		}
	}
	return nil
}

// ValidateContainerNetwork validates CAMELRUN_CONTAINER_NETWORK, forbidding host and container/ns sharing modes.
func ValidateContainerNetwork(raw string) error {
	if raw == "" || strings.EqualFold(raw, "none") {
		return nil
	}
	lower := strings.ToLower(raw)
	if lower == "host" || strings.HasPrefix(lower, "container:") || strings.HasPrefix(lower, "ns:") {
		return fmt.Errorf("unsafe CAMELRUN_CONTAINER_NETWORK %q (host and shared container/ns networks are forbidden)", raw)
	}
	if !isSafeContainerIdent(raw) {
		return fmt.Errorf("invalid CAMELRUN_CONTAINER_NETWORK %q (expected none, bridge, or safe network name)", raw)
	}
	return nil
}

// ValidateContainerPullPolicy validates CAMELRUN_CONTAINER_PULL_POLICY.
func ValidateContainerPullPolicy(raw string) error {
	switch strings.ToLower(raw) {
	case "", "if-not-present", "always", "never":
		return nil
	default:
		return fmt.Errorf("invalid CAMELRUN_CONTAINER_PULL_POLICY %q (supported: if-not-present, always, never)", raw)
	}
}

func isSafeContainerIdent(s string) bool {
	if len(s) == 0 || len(s) > 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if i == 0 {
			if !isAlphaNum {
				return false
			}
			continue
		}
		if !isAlphaNum && c != '.' && c != '_' && c != '-' {
			return false
		}
	}
	return true
}
