package config

import "testing"

func TestConfigDefaultsAndValidation(t *testing.T) {
	for _, k := range []string{
		"ALLOW_DEV_VAULT_SECRET",
		"CAMELRUN_SANDBOX_DRIVER",
		"ALLOW_LOOPBACK_URLS",
		"CAMELRUN_STORE_BACKEND",
		"CAMELRUN_BLOB_BACKEND",
		"CAMELRUN_DURABILITY",
		"DURABILITY",
		"CAMELRUN_FLEET_SECRET",
		"CAMELRUN_PEER_ADVERTISE_URL",
		"CAMELRUN_TIERED_PROMOTE_MODE",
		"CAMELRUN_TIERED_BILLING_SYNC",
		"CAMELRUN_AZURE_BLOB_REDUNDANCY",
		"CAMELRUN_FLEET_REPLICATION_FACTOR",
	} {
		t.Setenv(k, "")
	}

	cfg := LoadFromEnv()
	if cfg.AllowDevVault {
		t.Fatal("expected AllowDevVault to default to false")
	}
	if cfg.SandboxDriver != "sprites" {
		t.Fatalf("expected SandboxDriver default 'sprites', got %q", cfg.SandboxDriver)
	}
	if cfg.AllowLoopbackURLs {
		t.Fatal("expected AllowLoopbackURLs to default to false")
	}
	if cfg.DurabilityMode != "bucket" {
		t.Fatalf("expected relaxed-SLA DurabilityMode default 'bucket', got %q", cfg.DurabilityMode)
	}
	if cfg.TieredPromoteMode != "async" || !cfg.TieredBillingSync {
		t.Fatalf("unexpected tiered defaults: mode=%q billingSync=%v", cfg.TieredPromoteMode, cfg.TieredBillingSync)
	}
	if cfg.AzureBlobRedundancy != "zrs" {
		t.Fatalf("expected AzureBlobRedundancy default 'zrs', got %q", cfg.AzureBlobRedundancy)
	}
	if err := cfg.Validate(); err != nil {
		t.Fatalf("default config should validate cleanly, got %v", err)
	}

	t.Setenv("CAMELRUN_STORE_BACKEND", "sqlite")
	badStore := LoadFromEnv()
	if badStore.StoreBackend != "sqlite" {
		t.Fatalf("expected raw StoreBackend preserved, got %q", badStore.StoreBackend)
	}
	if err := badStore.Validate(); err == nil {
		t.Fatal("expected unknown StoreBackend to fail validation instead of silently falling back to fs")
	}
	t.Setenv("CAMELRUN_STORE_BACKEND", "")

	badDrv := cfg
	badDrv.SandboxDriver = "docker"
	if err := badDrv.Validate(); err == nil {
		t.Fatal("expected unknown SandboxDriver to fail validation")
	}

	for _, drv := range []string{"sprites", "fake"} {
		for _, sb := range []string{"mem", "fs", "s3", "s3-express", "tiered", "azure"} {
			c := cfg
			c.StoreBackend = sb
			c.BlobBackend = sb
			c.SandboxDriver = drv
			if err := c.Validate(); err != nil {
				t.Fatalf("valid combo (%s, %s) failed: %v", sb, drv, err)
			}
		}
	}

	// M2.5 validation checks: unknown durability/tiered/azure redundancy, missing fleet secret, invalid replication factor.
	for name, mutate := range map[string]func(*Config){
		"bad_durability": func(c *Config) { c.DurabilityMode = "quorum" },
		"bad_tiered":     func(c *Config) { c.TieredPromoteMode = "batch" },
		"bad_azure_red":  func(c *Config) { c.AzureBlobRedundancy = "grs" },
		"fleet_no_sec":   func(c *Config) { c.DurabilityMode = "fleet"; c.FleetSecret = "" },
		"fleet_bad_rep":  func(c *Config) { c.DurabilityMode = "fleet"; c.FleetSecret = "sec"; c.FleetReplicationFactor = 3 },
		"owner_no_sec":   func(c *Config) { c.OwnerRoutingEnabled = true; c.PeerAdvertiseURL = "http://127.0.0.1:8080"; c.FleetSecret = "" },
	} {
		bad := cfg
		mutate(&bad)
		if err := bad.Validate(); err == nil {
			t.Fatalf("case %s should have failed Validate()", name)
		}
	}
}
