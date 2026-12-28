package llm

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/model"
)

var (
	// ErrGenerationCostNotReady indicates OpenRouter has not published total_cost for a generation yet.
	ErrGenerationCostNotReady = errors.New("openrouter generation total_cost not ready")
)

// FetchOpenRouterGenerationCost queries OpenRouter /api/v1/generation?id=<id> and returns the billed total_cost.
// Security: generationURL MUST come strictly from operator config (OPENROUTER_GENERATION_URL / OPENROUTER_BASE_URL),
// never from tenant-supplied input.
// retryable is true for 200 without total_cost, 404, 408, 429, 5xx, and transport errors.
func FetchOpenRouterGenerationCost(ctx context.Context, generationURL, apiKey, generationID string, client *http.Client) (*float64, bool, error) {
	if strings.TrimSpace(generationID) == "" {
		return nil, false, errors.New("missing generationId")
	}
	if strings.TrimSpace(generationURL) == "" {
		return nil, true, errors.New("generation URL not configured")
	}
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	u, err := url.Parse(strings.TrimSpace(generationURL))
	if err != nil {
		return nil, false, err
	}
	q := u.Query()
	q.Set("id", generationID)
	u.RawQuery = q.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, false, err
	}
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}

	resp, err := client.Do(req)
	if err != nil {
		return nil, true, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusRequestTimeout || resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500 {
		return nil, true, fmt.Errorf("openrouter generation HTTP %d", resp.StatusCode)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, false, fmt.Errorf("openrouter generation HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return nil, true, err
	}
	var payload struct {
		Data *struct {
			TotalCost *float64 `json:"total_cost"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, true, err
	}
	if payload.Data == nil || payload.Data.TotalCost == nil {
		return nil, true, ErrGenerationCostNotReady
	}
	v := *payload.Data.TotalCost
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return nil, true, ErrGenerationCostNotReady
	}
	rounded := model.RoundUSD(v)
	return &rounded, false, nil
}
