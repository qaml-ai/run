package config

import (
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestConfigDefaultsAndValidation(t *testing.T) {
	for _, k := range []string{
		"ALLOW_DEV_VAULT_SECRET",
		"CAMELRUN_SANDBOX_DRIVER",
		"CAMELRUN_ALLOW_DEV_FAKE_SANDBOX",
		"CAMELRUN_STORE_FS_ROOT",
		"CAMELRUN_CONTAINER_HOST",
		"CAMELRUN_CONTAINER_RUNTIME",
		"CAMELRUN_CONTAINER_IMAGE",
		"CAMELRUN_CONTAINER_MEMORY_MB",
		"CAMELRUN_CONTAINER_CPUS",
		"CAMELRUN_CONTAINER_PIDS_LIMIT",
		"CAMELRUN_CONTAINER_NETWORK",
		"CAMELRUN_CONTAINER_WORKSPACE_ROOT",
		"CAMELRUN_CONTAINER_SHARED_WORKSPACE",
		"CAMELRUN_CONTAINER_PULL_POLICY",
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
		"CAMELRUN_CODEMODE_POOL_SIZE",
		"CAMELRUN_CODEMODE_MAX_MEMORY_MB",
		"CAMELRUN_CODEMODE_TIMEOUT_MS",
	} {
		t.Setenv(k, "")
	}

	cfg := LoadFromEnv()
	if cfg.CodemodePoolSize != 2 {
		t.Fatal(cfg.CodemodePoolSize)
	}
	t.Setenv("CAMELRUN_CODEMODE_POOL_SIZE", "0")
	if LoadFromEnv().CodemodePoolSize != 0 {
		t.Fatal("cannot disable")
	}
	if cfg.AllowDevVault {
		t.Fatal("expected AllowDevVault to default to false")
	}
	if cfg.AllowDevFakeSandbox {
		t.Fatal("expected AllowDevFakeSandbox to default to false")
	}
	if cfg.SandboxDriver != "container" {
		t.Fatalf("expected SandboxDriver default 'container', got %q", cfg.SandboxDriver)
	}
	if cfg.ContainerHost != "unix:///var/run/docker.sock" || cfg.ContainerRuntime != "" ||
		cfg.ContainerImage != "debian:bookworm-slim" || cfg.ContainerMemoryMB != 512 ||
		cfg.ContainerCPUs != 1.0 || cfg.ContainerPidsLimit != 256 ||
		cfg.ContainerNetwork != "none" || cfg.ContainerPullPolicy != "if-not-present" ||
		cfg.ContainerSharedWorkspace ||
		cfg.ContainerWorkspaceRoot != filepath.Join("./camelrun-data", "workspaces") {
		t.Fatalf("unexpected container defaults: %+v", cfg)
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
		cfg.HeadMaxSteps != 200 || cfg.HeadMaxRunSummaries != 200 || cfg.HeadMaxIdempKeys != 256 ||
		cfg.CodemodeMaxMemoryMB != 32 || cfg.CodemodeTimeoutMs != 30000 {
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

	for _, badSandbox := range []string{"sprites", "docker", "unknown"} {
		badDrv := cfg
		badDrv.SandboxDriver = badSandbox
		if err := badDrv.Validate(); err == nil {
			t.Fatalf("expected unknown SandboxDriver %q to fail validation", badSandbox)
		}
	}

	for _, drv := range []string{"container", "fake"} {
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
		"poll_max_lt_base":      func(c *Config) { c.WorkerPollInterval = time.Second; c.WorkerPollMaxInterval = 100 * time.Millisecond },
		"bad_host_scheme":       func(c *Config) { c.ContainerHost = "ssh://example.com" },
		"bad_host_unix_rel":     func(c *Config) { c.ContainerHost = "unix://var/run/docker.sock" },
		"bad_host_tcp_no_port":  func(c *Config) { c.ContainerHost = "tcp://127.0.0.1"; c.ContainerSharedWorkspace = true },
		"bad_host_space":        func(c *Config) { c.ContainerHost = "http://127.0.0.1:2375/bad path"; c.ContainerSharedWorkspace = true },
		"remote_tcp_no_shared":  func(c *Config) { c.ContainerHost = "tcp://127.0.0.1:2375"; c.ContainerSharedWorkspace = false },
		"remote_http_no_shared": func(c *Config) { c.ContainerHost = "http://127.0.0.1:2375"; c.ContainerSharedWorkspace = false },
		"remote_https_no_shared": func(c *Config) {
			c.ContainerHost = "https://docker.example.com:2376"
			c.ContainerSharedWorkspace = false
		},
		"bad_runtime_chars":     func(c *Config) { c.ContainerRuntime = "runsc;rm -rf /" },
		"bad_runtime_lead_dot":  func(c *Config) { c.ContainerRuntime = ".runsc" },
		"bad_image_flag":        func(c *Config) { c.ContainerImage = "--privileged" },
		"bad_image_space":       func(c *Config) { c.ContainerImage = "debian bookworm" },
		"bad_network_host":      func(c *Config) { c.ContainerNetwork = "host" },
		"bad_network_HOST_case": func(c *Config) { c.ContainerNetwork = "HOST" },
		"bad_network_container": func(c *Config) { c.ContainerNetwork = "container:other" },
		"bad_network_ns":        func(c *Config) { c.ContainerNetwork = "ns:/proc/1/ns/net" },
		"bad_network_chars":     func(c *Config) { c.ContainerNetwork = "bridge;evil" },
		"bad_pull_policy":       func(c *Config) { c.ContainerPullPolicy = "sometimes" },
		"bad_memory_low":        func(c *Config) { c.ContainerMemoryMB = 8 },
		"bad_memory_neg":        func(c *Config) { c.ContainerMemoryMB = -1 },
		"bad_cpus_low":          func(c *Config) { c.ContainerCPUs = 0.001 },
		"bad_cpus_high":         func(c *Config) { c.ContainerCPUs = 512 },
		"bad_pids_low":          func(c *Config) { c.ContainerPidsLimit = 4 },
		"bad_ws_nul":            func(c *Config) { c.ContainerWorkspaceRoot = "/tmp/ws\x00bad" },
		"bad_codemode_mem_neg":  func(c *Config) { c.CodemodeMaxMemoryMB = -1 },
		"bad_codemode_mem_low":  func(c *Config) { c.CodemodeMaxMemoryMB = 3 },
		"bad_codemode_mem_high": func(c *Config) { c.CodemodeMaxMemoryMB = 4096 },
		"bad_codemode_to_neg":   func(c *Config) { c.CodemodeTimeoutMs = -1 },
		"bad_codemode_to_low":   func(c *Config) { c.CodemodeTimeoutMs = 5 },
		"bad_codemode_to_high":  func(c *Config) { c.CodemodeTimeoutMs = 700000 },
	} {
		bad := cfg
		mutate(&bad)
		if err := bad.Validate(); err == nil {
			t.Fatalf("case %s should have failed Validate()", name)
		}
	}

	// Malformed env bool/int/duration values MUST fail Validate() rather than silently falling back.
	for envKey, badVal := range map[string]string{
		"CAMELRUN_WORKER_ENABLED":             "flase",
		"CAMELRUN_ALLOW_DEV_FAKE_SANDBOX":     "maybe",
		"CAMELRUN_WORKER_POLL_MAX_INTERVAL":   "not-a-duration",
		"CAMELRUN_WORKER_POLL_INTERVAL":       "-5s",
		"CAMELRUN_JOURNAL_BATCH_EVENTS":       "xyz",
		"CAMELRUN_MEMORY_LIMIT":               "bad-size",
		"CAMELRUN_MAX_REQUEST_BODY_BYTES":     "0",
		"CAMELRUN_AUTO_COMPACT_RATIO":         "1.5",
		"CAMELRUN_AUTO_COMPACT_ENABLED":       "notabool",
		"CAMELRUN_HEAD_MAX_STEPS":             "-1",
		"CAMELRUN_CONTAINER_MEMORY_MB":        "0",
		"CAMELRUN_CONTAINER_CPUS":             "-2",
		"CAMELRUN_CONTAINER_PIDS_LIMIT":       "abc",
		"CAMELRUN_CONTAINER_NETWORK":          "host",
		"CAMELRUN_CONTAINER_RUNTIME":          "bad runtime!",
		"CAMELRUN_CONTAINER_HOST":             "ftp://bad",
		"CAMELRUN_CONTAINER_SHARED_WORKSPACE": "notabool",
		"CAMELRUN_CONTAINER_PULL_POLICY":      "invalid",
		"CAMELRUN_CODEMODE_MAX_MEMORY_MB":     "0",
		"CAMELRUN_CODEMODE_TIMEOUT_MS":        "abc",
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
	t.Setenv("CAMELRUN_CODEMODE_MAX_MEMORY_MB", "64")
	t.Setenv("CAMELRUN_CODEMODE_TIMEOUT_MS", "5000")
	cValid := LoadFromEnv()
	if err := cValid.Validate(); err != nil {
		t.Fatalf("valid memory overrides failed Validate(): %v", err)
	}
	if cValid.MemoryLimitBytes != 512<<20 || cValid.MaxRequestBodyBytes != 16<<20 ||
		cValid.BlobSpillBytes != 64_000 || cValid.ToolOutputMaxBytes != 2<<20 ||
		cValid.AutoCompactRatio != 0.75 || cValid.AutoCompactMaxTokens != 50000 || cValid.HeadMaxRunSummaries != 150 ||
		cValid.CodemodeMaxMemoryMB != 64 || cValid.CodemodeTimeoutMs != 5000 {
		t.Fatalf("unexpected parsed memory config: %+v", cValid)
	}

	// Valid container runtime/host/network/limit overrides validate cleanly.
	for _, rt := range []string{"", "runc", "runsc", "kata", "kata-runtime", "io.containerd.kata.v2"} {
		t.Setenv("CAMELRUN_CONTAINER_RUNTIME", rt)
		t.Setenv("CAMELRUN_CONTAINER_HOST", "tcp://127.0.0.1:2375")
		t.Setenv("CAMELRUN_CONTAINER_SHARED_WORKSPACE", "true")
		t.Setenv("CAMELRUN_CONTAINER_NETWORK", "bridge")
		t.Setenv("CAMELRUN_CONTAINER_MEMORY_MB", "1024")
		t.Setenv("CAMELRUN_CONTAINER_CPUS", "1.5")
		t.Setenv("CAMELRUN_CONTAINER_PIDS_LIMIT", "512")
		t.Setenv("CAMELRUN_CONTAINER_PULL_POLICY", "always")
		cCont := LoadFromEnv()
		if err := cCont.Validate(); err != nil {
			t.Fatalf("valid container config (runtime=%q) failed Validate(): %v", rt, err)
		}
	}
}

func TestValidateContainerHostRedactsSecrets(t *testing.T) {
	secret := "secret-pw-999"
	hostName := "private-docker.internal"
	cases := []struct {
		name string
		raw  string
	}{
		{"userinfo_https", "https://user:" + secret + "@" + hostName + ":2376"},
		{"userinfo_tcp", "tcp://user:" + secret + "@" + hostName + ":2375"},
		{"malformed_url", "http://user:" + secret + "@[::1"},
		{"whitespace_with_secret", "https://user:" + secret + "@" + hostName + "/bad path"},
		{"invalid_port_with_secret", "http://" + hostName + ":99999?token=" + secret},
		{"unknown_scheme_with_secret", "secret-pw-999://" + hostName + ":2375"},
		{"query_with_secret", "https://" + hostName + ":2376?apiKey=" + secret},
	}
	for _, tc := range cases {
		err := ValidateContainerHost(tc.raw)
		if err == nil {
			t.Fatalf("case %s: expected validation error", tc.name)
		}
		msg := err.Error()
		if strings.Contains(msg, secret) || strings.Contains(msg, hostName) || strings.Contains(msg, tc.raw) {
			t.Fatalf("case %s: error leaked sensitive endpoint details: %q", tc.name, msg)
		}
	}

	cfg := Config{
		ContainerHost:            "https://" + hostName + ":2376",
		ContainerSharedWorkspace: false,
	}
	if err := cfg.Validate(); err == nil {
		t.Fatal("expected remote host without shared workspace to fail validation")
	} else if strings.Contains(err.Error(), hostName) {
		t.Fatalf("remote host validation error leaked endpoint hostname: %q", err.Error())
	}
}
