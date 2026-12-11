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
	} {
		t.Setenv(envKey, badVal)
		c := LoadFromEnv()
		if err := c.Validate(); err == nil {
			t.Fatalf("expected malformed %s=%q to fail Validate()", envKey, badVal)
		}
		t.Setenv(envKey, "")
	}
}
