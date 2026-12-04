package provider

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/hashicorp/terraform-plugin-framework/providerserver"
	"github.com/hashicorp/terraform-plugin-go/tfprotov6"
)

// testAccProviders runs the provider in-process for terraform-plugin-testing.
var testAccProviders = map[string]func() (tfprotov6.ProviderServer, error){
	"camelrun": providerserver.NewProtocol6WithError(New("test")()),
}

// TestMain boots a local camelRun Worker for the acceptance tests (TF_ACC set) unless CAMELRUN_API_KEY already points
// them at one: v2/scripts/terraform-acc-worker.ts, in workerd, as the v2 E2E tests boot it. It needs v2's
// node_modules (npm ci in v2/).
func TestMain(m *testing.M) {
	stop := func() {}
	if os.Getenv("TF_ACC") != "" && os.Getenv("CAMELRUN_API_KEY") == "" {
		var err error
		stop, err = startLocalWorker()
		if err != nil {
			fmt.Fprintln(os.Stderr, "acceptance tests: starting the local camelRun Worker:", err)
			os.Exit(1)
		}
	}
	code := m.Run()
	stop()
	os.Exit(code)
}

func startLocalWorker() (func(), error) {
	v2, err := filepath.Abs(filepath.Join("..", "..", "..", "v2"))
	if err != nil {
		return nil, err
	}
	if _, err := os.Stat(filepath.Join(v2, "node_modules", "wrangler")); err != nil {
		return nil, fmt.Errorf("%s has no node_modules/wrangler: run npm ci there first", v2)
	}
	dir, err := os.MkdirTemp("", "camelrun-acc-")
	if err != nil {
		return nil, err
	}
	out := filepath.Join(dir, "worker.json")
	cmd := exec.Command("node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "scripts/terraform-acc-worker.ts", out)
	cmd.Dir = v2
	cmd.Env = append(os.Environ(), "XDG_CONFIG_HOME="+filepath.Join(dir, "xdg"), "WRANGLER_LOG_PATH="+filepath.Join(dir, "wrangler-logs"))
	cmd.Stdout = os.Stderr
	cmd.Stderr = os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	stop := func() {
		_ = stdin.Close()
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
		done := make(chan struct{})
		go func() { _ = cmd.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(15 * time.Second):
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		_ = os.RemoveAll(dir)
	}
	deadline := time.Now().Add(3 * time.Minute)
	for time.Now().Before(deadline) {
		b, err := os.ReadFile(out)
		if err == nil && len(b) > 0 {
			var w struct{ BaseURL, APIKey string }
			if err := json.Unmarshal(b, &w); err == nil && w.APIKey != "" {
				os.Setenv("CAMELRUN_BASE_URL", w.BaseURL)
				os.Setenv("CAMELRUN_API_KEY", w.APIKey)
				return stop, nil
			}
		}
		if cmd.ProcessState != nil {
			break
		}
		time.Sleep(250 * time.Millisecond)
	}
	stop()
	return nil, fmt.Errorf("the Worker did not start within 3 minutes")
}
