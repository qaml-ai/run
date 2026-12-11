package config

import (
	"testing"
	"time"
)

func TestConfigDefaultsAndValidation(t *testing.T) {
	for _, k := range []string{
		"ALLOW_DEV_VAULT_SECRET",
		"CAMELRUN_SANDBOX_DRIVER",
		"CAMELRUN_ALLOW_DEV_FAKE_SANDBOX",
		"ALLOW_LOOPBACK_URLS",
		"CAMELRUN_STORE_BACKEND",
		"CAMELRUN_BLOB_BACKEND",
		"CAMELRUN_FLEET_SECRET",
		"CAMELRUN_PEER_ADVERTISE_URL",
		"CAMELRUN_WORKER_POLL_INTERVAL",
		"CAMELRUN_WORKER_POLL_MAX_INTERVAL",
		"CAMELRUN_WORKER_ENABLED",
		"CAMELRUN_JOURNAL_BATCH_EVENTS",
		"CAMELRUN_MEMORY_LIMIT",
		"CAMELRUN_MAX_REQUEST_BODY_BYTES",
		"CAMELRUN_BLOB_SPILL_BYTES",
		"CAMELRUN_TOOL_OUTPUT_MAX_BYTES",
		"CAMELRUN_ACTIVE_IMAGE_WINDOW",
		"CAMELRUN_MAX_REHYDRATE_BYTES",
		"CAMELRUN_AUTO_COMPACT_ENABLED",
		"CAMELRUN_AUTO_COMPACT_RATIO",
		"CAMELRUN_AUTO_COMPACT_TOKENS",
		"CAMELRUN_AUTO_COMPACT_BYTES",
		"CAMELRUN_HEAD_MAX_SEGMENTS",
		"CAMELRUN_HEAD_MAX_EVENT_SEGMENTS",
		"CAMELRUN_HEAD_MAX_STEPS",
		"CAMELRUN_HEAD_MAX_RUN_SUMMARIES",
		"CAMELRUN_HEAD_MAX_IDEMP_KEYS",
	} {
		t.Setenv(k, "")
	}

	cfg := LoadFromEnv()
	if cfg.AllowDevVault {
		t.Fatal("expected AllowDevVault to default to false")
	}
	if cfg.AllowDevFakeSandbox {
		t.Fatal("expected AllowDevFakeSandbox to default to false")
	}
	if cfg.SandboxDriver != "sprites" {
		t.Fatalf("expected SandboxDriver default 'sprites', got %q", cfg.SandboxDriver)
	}
	if cfg.AllowLoopbackURLs {
		t.Fatal("expected AllowLoopbackURLs to default to false")
	}
	if cfg.WorkerPollInterval != 100*time.Millisecond || cfg.WorkerPollMaxInterval != 3*time.Second {
		t.Fatalf("unexpected default poll intervals: %v / %v", cfg.WorkerPollInterval, cfg.WorkerPollMaxInterval)
	}
	if cfg.MemoryLimitBytes != 0 || cfg.MaxRequestBodyBytes != 8<<20 || cfg.BlobSpillBytes != 32*1024 ||
		cfg.ToolOutputMaxBytes != 1<<20 || cfg.ActiveImageWindow != 4 || cfg.MaxRehydrateBytes != 2<<20 ||
		cfg.AutoCompactDisabled || cfg.AutoCompactRatio != 0.80 ||
		cfg.HeadMaxSegments != 32 || cfg.HeadMaxEventSegments != 32 ||
		cfg.HeadMaxSteps != 200 || cfg.HeadMaxRunSummaries != 200 || cfg.HeadMaxIdempKeys != 256 {
		t.Fatalf("unexpected bounded-memory defaults: %+v", cfg)
	}
	if err := cfg.Validate(); err != nil {
		t.Fatalf("default config should validate cleanly, got %v", err)
	}

	for _, badBackend := range []string{"sqlite", "tiered"} {
		t.Setenv("CAMELRUN_STORE_BACKEND", badBackend)
		badStore := LoadFromEnv()
		if badStore.StoreBackend != badBackend {
			t.Fatalf("expected raw StoreBackend preserved, got %q", badStore.StoreBackend)
		}
		if err := badStore.Validate(); err == nil {
			t.Fatalf("expected unknown/removed StoreBackend %q to fail validation", badBackend)
		}
	}
	t.Setenv("CAMELRUN_STORE_BACKEND", "")

	badDrv := cfg
	badDrv.SandboxDriver = "docker"
	if err := badDrv.Validate(); err == nil {
		t.Fatal("expected unknown SandboxDriver to fail validation")
	}

	for _, drv := range []string{"sprites", "fake"} {
		for _, sb := range []string{"mem", "fs", "s3", "s3-express", "azure"} {
			c := cfg
			c.StoreBackend = sb
			c.BlobBackend = sb
			c.SandboxDriver = drv
			c.AllowDevFakeSandbox = (drv == "fake")
			if err := c.Validate(); err != nil {
				t.Fatalf("valid combo (%s, %s) failed: %v", sb, drv, err)
			}
		}
	}

	for name, mutate := range map[string]func(*Config){
		"fake_without_dev_flag": func(c *Config) { c.SandboxDriver = "fake"; c.AllowDevFakeSandbox = false },
		"owner_no_sec": func(c *Config) {
			c.OwnerRoutingEnabled = true
			c.PeerAdvertiseURL = "http://127.0.0.1:8080"
			c.FleetSecret = ""
		},
		"owner_short_sec": func(c *Config) {
			c.OwnerRoutingEnabled = true
			c.PeerAdvertiseURL = "http://127.0.0.1:8080"
			c.FleetSecret = "too-short"
		},
		"poll_max_lt_base": func(c *Config) { c.WorkerPollInterval = time.Second; c.WorkerPollMaxInterval = 100 * time.Millisecond },
	} {
		bad := cfg
		mutate(&bad)
		if err := bad.Validate(); err == nil {
			t.Fatalf("case %s should have failed Validate()", name)
		}
	}

	// Malformed env bool/int/duration values MUST fail Validate() rather than silently falling back.
	for envKey, badVal := range map[string]string{
		"CAMELRUN_WORKER_ENABLED":           "flase",
		"CAMELRUN_ALLOW_DEV_FAKE_SANDBOX":   "maybe",
		"CAMELRUN_WORKER_POLL_MAX_INTERVAL": "not-a-duration",
		"CAMELRUN_WORKER_POLL_INTERVAL":     "-5s",
		"CAMELRUN_JOURNAL_BATCH_EVENTS":     "xyz",
		"CAMELRUN_MEMORY_LIMIT":             "bad-size",
		"CAMELRUN_MAX_REQUEST_BODY_BYTES":   "0",
		"CAMELRUN_AUTO_COMPACT_RATIO":       "1.5",
		"CAMELRUN_AUTO_COMPACT_ENABLED":     "notabool",
		"CAMELRUN_HEAD_MAX_STEPS":           "-1",
	} {
		t.Setenv(envKey, badVal)
		c := LoadFromEnv()
		if err := c.Validate(); err == nil {
			t.Fatalf("expected malformed %s=%q to fail Validate()", envKey, badVal)
		}
		t.Setenv(envKey, "")
	}

	// Valid byte-size suffixes and memory settings load cleanly.
	t.Setenv("CAMELRUN_MEMORY_LIMIT", "512MiB")
	t.Setenv("CAMELRUN_MAX_REQUEST_BODY_BYTES", "16M")
	t.Setenv("CAMELRUN_BLOB_SPILL_BYTES", "64KB")
	t.Setenv("CAMELRUN_TOOL_OUTPUT_MAX_BYTES", "2MiB")
	t.Setenv("CAMELRUN_AUTO_COMPACT_RATIO", "0.75")
	t.Setenv("CAMELRUN_AUTO_COMPACT_TOKENS", "50000")
	t.Setenv("CAMELRUN_HEAD_MAX_RUN_SUMMARIES", "150")
	cValid := LoadFromEnv()
	if err := cValid.Validate(); err != nil {
		t.Fatalf("valid memory overrides failed Validate(): %v", err)
	}
	if cValid.MemoryLimitBytes != 512<<20 || cValid.MaxRequestBodyBytes != 16<<20 ||
		cValid.BlobSpillBytes != 64_000 || cValid.ToolOutputMaxBytes != 2<<20 ||
		cValid.AutoCompactRatio != 0.75 || cValid.AutoCompactMaxTokens != 50000 || cValid.HeadMaxRunSummaries != 150 {
		t.Fatalf("unexpected parsed memory config: %+v", cValid)
	}
}
