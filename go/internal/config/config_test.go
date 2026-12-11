package config

import "testing"

func TestConfigDefaultsAndValidation(t *testing.T) {
	for _, k := range []string{
		"ALLOW_DEV_VAULT_SECRET",
		"CAMELRUN_SANDBOX_DRIVER",
		"ALLOW_LOOPBACK_URLS",
		"CAMELRUN_STORE_BACKEND",
		"CAMELRUN_BLOB_BACKEND",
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
		for _, sb := range []string{"mem", "fs", "s3"} {
			c := cfg
			c.StoreBackend = sb
			c.BlobBackend = sb
			c.SandboxDriver = drv
			if err := c.Validate(); err != nil {
				t.Fatalf("valid combo (%s, %s) failed: %v", sb, drv, err)
			}
		}
	}
}
