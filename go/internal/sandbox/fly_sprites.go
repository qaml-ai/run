package sandbox

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/model"
)

// FlySpritesDriver implements Driver against the Fly Sprites HTTP API.
type FlySpritesDriver struct {
	BaseURL        string
	Token          string
	Org            string
	Client         *http.Client
	MaxOutputBytes int
}

func (d *FlySpritesDriver) maxOutputBytes() int {
	if d != nil && d.MaxOutputBytes > 0 {
		return d.MaxOutputBytes
	}
	return 1 << 20
}

// NewFlySpritesDriver creates a Fly Sprites sandbox driver.
func NewFlySpritesDriver(baseURL, token, org string) *FlySpritesDriver {
	if strings.TrimSpace(baseURL) == "" {
		baseURL = "https://api.sprites.dev"
	}
	return &FlySpritesDriver{
		BaseURL:        strings.TrimRight(baseURL, "/"),
		Token:          strings.TrimSpace(token),
		Org:            strings.TrimSpace(org),
		Client:         &http.Client{Timeout: 120 * time.Second},
		MaxOutputBytes: 1 << 20,
	}
}

func (d *FlySpritesDriver) spriteName(agentID string) string {
	clean := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' {
			return r
		}
		if r >= 'A' && r <= 'Z' {
			return r - 'A' + 'a'
		}
		return '-'
	}, agentID)
	return "cr-" + strings.Trim(clean, "-")
}

func (d *FlySpritesDriver) doJSON(ctx context.Context, method, path string, body any, out any) (int, []byte, error) {
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return 0, nil, err
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, d.BaseURL+path, rdr)
	if err != nil {
		return 0, nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if d.Token != "" {
		req.Header.Set("Authorization", "Bearer "+d.Token)
	}
	if d.Org != "" {
		req.Header.Set("X-Sprites-Org", d.Org)
	}
	resp, err := d.Client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	maxResp := max(int64(2<<20), int64(d.maxOutputBytes())*2)
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResp+1))
	if err != nil {
		return resp.StatusCode, nil, err
	}
	if int64(len(raw)) > maxResp {
		return resp.StatusCode, nil, fmt.Errorf("sprites response exceeded %d byte limit", maxResp)
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 && out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return resp.StatusCode, raw, err
		}
	}
	return resp.StatusCode, raw, nil
}

func (d *FlySpritesDriver) EnsureWorkspace(ctx context.Context, ag *model.AgentConfig) error {
	name := d.spriteName(ag.ID)
	payload := map[string]any{
		"name": name,
	}
	if ag.Sandbox != nil {
		if ag.Sandbox.InstanceType != "" {
			payload["instanceType"] = ag.Sandbox.InstanceType
		}
		if ag.Sandbox.IdleTimeoutSeconds != nil {
			payload["idleTimeoutSeconds"] = *ag.Sandbox.IdleTimeoutSeconds
		}
	}
	status, raw, err := d.doJSON(ctx, http.MethodPost, "/v1/sprites", payload, nil)
	if err != nil {
		return err
	}
	if status == http.StatusConflict || (status >= 200 && status < 300) {
		return nil
	}
	return fmt.Errorf("sprites create HTTP %d: %s", status, strings.TrimSpace(string(raw)))
}

func (d *FlySpritesDriver) Exec(ctx context.Context, ag *model.AgentConfig, req ExecRequest) (ExecResult, error) {
	name := d.spriteName(ag.ID)
	start := time.Now()
	var out ExecResult
	status, raw, err := d.doJSON(ctx, http.MethodPost, "/v1/sprites/"+url.PathEscape(name)+"/exec", map[string]any{
		"command":        req.Command,
		"workdir":        req.Workdir,
		"env":            req.Env,
		"timeoutSeconds": req.TimeoutSeconds,
		"execId":         req.ExecID,
	}, &out)
	if err != nil {
		return ExecResult{}, err
	}
	if status < 200 || status >= 300 {
		return ExecResult{}, fmt.Errorf("sprites exec HTTP %d: %s", status, strings.TrimSpace(string(raw)))
	}
	if out.DurationMs == 0 {
		out.DurationMs = max(1, time.Since(start).Milliseconds())
	}
	return out, nil
}

func (d *FlySpritesDriver) ReadFile(ctx context.Context, ag *model.AgentConfig, relPath string) ([]byte, error) {
	name := d.spriteName(ag.ID)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet,
		d.BaseURL+"/v1/sprites/"+url.PathEscape(name)+"/fs?path="+url.QueryEscape(relPath), nil)
	if err != nil {
		return nil, err
	}
	if d.Token != "" {
		req.Header.Set("Authorization", "Bearer "+d.Token)
	}
	resp, err := d.Client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	limit := d.maxOutputBytes()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, int64(limit)+1))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("sprites read HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if len(raw) > limit {
		raw = append(raw[:limit], []byte(fmt.Sprintf("\n[truncated: file exceeded %d byte limit]", limit))...)
	}
	return raw, nil
}

func (d *FlySpritesDriver) WriteFile(ctx context.Context, ag *model.AgentConfig, relPath string, data []byte) error {
	name := d.spriteName(ag.ID)
	req, err := http.NewRequestWithContext(ctx, http.MethodPut,
		d.BaseURL+"/v1/sprites/"+url.PathEscape(name)+"/fs?path="+url.QueryEscape(relPath), bytes.NewReader(data))
	if err != nil {
		return err
	}
	if d.Token != "" {
		req.Header.Set("Authorization", "Bearer "+d.Token)
	}
	resp, err := d.Client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("sprites write HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	return nil
}

func (d *FlySpritesDriver) ListDir(ctx context.Context, ag *model.AgentConfig, relPath string) ([]FileEntry, error) {
	name := d.spriteName(ag.ID)
	var out struct {
		Entries []FileEntry `json:"entries"`
	}
	status, raw, err := d.doJSON(ctx, http.MethodGet,
		"/v1/sprites/"+url.PathEscape(name)+"/fs?list=1&path="+url.QueryEscape(relPath), nil, &out)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("sprites list HTTP %d: %s", status, strings.TrimSpace(string(raw)))
	}
	return out.Entries, nil
}

func (d *FlySpritesDriver) Destroy(ctx context.Context, agentID string) error {
	name := d.spriteName(agentID)
	status, raw, err := d.doJSON(ctx, http.MethodDelete, "/v1/sprites/"+url.PathEscape(name), nil, nil)
	if err != nil {
		return err
	}
	if status == http.StatusNotFound || (status >= 200 && status < 300) {
		return nil
	}
	return fmt.Errorf("sprites destroy HTTP %d: %s", status, strings.TrimSpace(string(raw)))
}
