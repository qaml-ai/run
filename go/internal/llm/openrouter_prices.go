package llm

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

const (
	openRouterPricesSnapshotKey = "system/openrouter_prices.json"
	defaultPricesRefreshTTL     = 6 * time.Hour
	defaultPricesRetryTTL       = 5 * time.Minute
	maxOpenRouterModelsBytes    = 32 << 20
)

var openRouterVariantSuffixes = []string{":nitro", ":floor", ":online", ":exacto"}

// OpenRouterModelPrice captures live pricing metadata fetched from OpenRouter /api/v1/models.
type OpenRouterModelPrice struct {
	ID            string         `json:"id"`
	Kind          string         `json:"kind"` // "free" | "priced" | "variable"
	Cost          *ModelCostSpec `json:"cost,omitempty"`
	ContextWindow *int           `json:"contextWindow,omitempty"`
	MaxTokens     *int           `json:"maxTokens,omitempty"`
	Reasoning     bool           `json:"reasoning"`
	Input         []string       `json:"input,omitempty"`
}

type openRouterPricesSnapshot struct {
	FetchedAt int64                  `json:"fetchedAt"`
	Models    []OpenRouterModelPrice `json:"models"`
}

// OpenRouterPriceTable caches OpenRouter's live model pricing table in memory and optionally S3.
// Security: ModelsURL MUST come strictly from operator config (OPENROUTER_PRICES_URL / OPENROUTER_BASE_URL),
// never from tenant-supplied input.
type OpenRouterPriceTable struct {
	ModelsURL  string
	HTTPClient *http.Client
	Blobs      store.ObjectStore
	RefreshTTL time.Duration
	RetryTTL   time.Duration

	mu        sync.RWMutex
	fetchedAt int64
	failedAt  int64
	models    map[string]OpenRouterModelPrice
	order     []string
	inflight  chan struct{}
}

// NewOpenRouterPriceTable constructs a live OpenRouter pricing cache.
func NewOpenRouterPriceTable(modelsURL string, blobs store.ObjectStore, client *http.Client) *OpenRouterPriceTable {
	return &OpenRouterPriceTable{
		ModelsURL:  strings.TrimSpace(modelsURL),
		HTTPClient: client,
		Blobs:      blobs,
		RefreshTTL: defaultPricesRefreshTTL,
		RetryTTL:   defaultPricesRetryTTL,
		models:     make(map[string]OpenRouterModelPrice),
	}
}

// SetTestEntries replaces the cached model table synchronously for tests.
func (t *OpenRouterPriceTable) SetTestEntries(entries []OpenRouterModelPrice) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.applyLocked(entries, time.Now().UnixMilli())
}

func (t *OpenRouterPriceTable) applyLocked(entries []OpenRouterModelPrice, fetchedAt int64) {
	m := make(map[string]OpenRouterModelPrice, len(entries))
	ord := make([]string, 0, len(entries))
	for _, e := range entries {
		key := strings.ToLower(strings.TrimSpace(e.ID))
		if key == "" {
			continue
		}
		m[key] = e
		ord = append(ord, key)
	}
	t.models = m
	t.order = ord
	t.fetchedAt = fetchedAt
	t.failedAt = 0
}

// Lookup returns the live OpenRouter listing for slug, falling back across :nitro/:floor/:online/:exacto variants.
func (t *OpenRouterPriceTable) Lookup(slug string) (*OpenRouterModelPrice, bool) {
	if t == nil {
		return nil, false
	}
	key := strings.ToLower(strings.TrimSpace(slug))
	if key == "" {
		return nil, false
	}
	t.mu.RLock()
	defer t.mu.RUnlock()
	if v, ok := t.models[key]; ok {
		cp := v
		return &cp, true
	}
	for _, suf := range openRouterVariantSuffixes {
		if strings.HasSuffix(key, suf) {
			base := strings.TrimSuffix(key, suf)
			if v, ok := t.models[base]; ok {
				cp := v
				return &cp, true
			}
		}
	}
	return nil, false
}

// Entries returns a copy of all cached live OpenRouter model prices.
func (t *OpenRouterPriceTable) Entries() []OpenRouterModelPrice {
	if t == nil {
		return nil
	}
	t.mu.RLock()
	defer t.mu.RUnlock()
	out := make([]OpenRouterModelPrice, 0, len(t.order))
	for _, k := range t.order {
		if v, ok := t.models[k]; ok {
			out = append(out, v)
		}
	}
	return out
}

// EnsureLoaded refreshes the live OpenRouter pricing table with single-flight deduplication and stale fallback.
func (t *OpenRouterPriceTable) EnsureLoaded(ctx context.Context) error {
	if t == nil {
		return nil
	}
	refreshTTL := t.RefreshTTL
	if refreshTTL <= 0 {
		refreshTTL = defaultPricesRefreshTTL
	}
	retryTTL := t.RetryTTL
	if retryTTL <= 0 {
		retryTTL = defaultPricesRetryTTL
	}
	now := time.Now().UnixMilli()

	t.mu.Lock()
	if len(t.models) > 0 && now-t.fetchedAt < refreshTTL.Milliseconds() {
		t.mu.Unlock()
		return nil
	}
	if len(t.models) == 0 && t.Blobs != nil {
		t.mu.Unlock()
		if raw, _, err := t.Blobs.Get(ctx, openRouterPricesSnapshotKey); err == nil {
			var snap openRouterPricesSnapshot
			if json.Unmarshal(raw, &snap) == nil && len(snap.Models) > 0 {
				t.mu.Lock()
				if len(t.models) == 0 {
					t.applyLocked(snap.Models, snap.FetchedAt)
				}
				fresh := time.Now().UnixMilli()-t.fetchedAt < refreshTTL.Milliseconds()
				t.mu.Unlock()
				if fresh {
					return nil
				}
				t.mu.Lock()
			} else {
				t.mu.Lock()
			}
		} else {
			t.mu.Lock()
		}
	}

	if len(t.models) > 0 && t.failedAt > 0 && now-t.failedAt < retryTTL.Milliseconds() {
		t.mu.Unlock()
		return nil
	}
	if t.ModelsURL == "" {
		t.mu.Unlock()
		return nil
	}
	if t.inflight != nil {
		waitCh := t.inflight
		t.mu.Unlock()
		select {
		case <-waitCh:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	doneCh := make(chan struct{})
	t.inflight = doneCh
	t.mu.Unlock()

	defer func() {
		t.mu.Lock()
		t.inflight = nil
		close(doneCh)
		t.mu.Unlock()
	}()

	entries, fetchErr := t.fetchRemote(ctx)
	t.mu.Lock()
	if fetchErr != nil {
		t.failedAt = time.Now().UnixMilli()
		hasCache := len(t.models) > 0
		t.mu.Unlock()
		if hasCache {
			return nil
		}
		return fetchErr
	}
	fetchedAt := time.Now().UnixMilli()
	t.applyLocked(entries, fetchedAt)
	t.mu.Unlock()

	if t.Blobs != nil {
		if b, mErr := json.Marshal(openRouterPricesSnapshot{FetchedAt: fetchedAt, Models: entries}); mErr == nil {
			_, _ = t.Blobs.Put(ctx, openRouterPricesSnapshotKey, b, "application/json")
		}
	}
	return nil
}

func (t *OpenRouterPriceTable) fetchRemote(ctx context.Context) ([]OpenRouterModelPrice, error) {
	client := t.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, t.ModelsURL, nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("openrouter models HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOpenRouterModelsBytes))
	if err != nil {
		return nil, err
	}
	var parsed struct {
		Data []struct {
			ID            string `json:"id"`
			ContextLength *int   `json:"context_length"`
			TopProvider   *struct {
				MaxCompletionTokens *int `json:"max_completion_tokens"`
			} `json:"top_provider"`
			Architecture *struct {
				InputModalities []string `json:"input_modalities"`
			} `json:"architecture"`
			SupportedParameters []string `json:"supported_parameters"`
			Pricing             *struct {
				Prompt          any `json:"prompt"`
				Completion      any `json:"completion"`
				InputCacheRead  any `json:"input_cache_read"`
				InputCacheWrite any `json:"input_cache_write"`
			} `json:"pricing"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, err
	}
	out := make([]OpenRouterModelPrice, 0, len(parsed.Data))
	for _, item := range parsed.Data {
		id := strings.TrimSpace(item.ID)
		if id == "" {
			continue
		}
		var maxTok *int
		if item.TopProvider != nil && item.TopProvider.MaxCompletionTokens != nil {
			v := *item.TopProvider.MaxCompletionTokens
			maxTok = &v
		}
		inputs := []string{"text"}
		if item.Architecture != nil && len(item.Architecture.InputModalities) > 0 {
			inputs = nil
			for _, mod := range item.Architecture.InputModalities {
				if mod == "text" || mod == "image" {
					inputs = append(inputs, mod)
				}
			}
			if len(inputs) == 0 {
				inputs = []string{"text"}
			}
		}
		reasoning := false
		for _, p := range item.SupportedParameters {
			if p == "reasoning" || p == "include_reasoning" {
				reasoning = true
				break
			}
		}

		kind := "variable"
		var cost *ModelCostSpec
		if item.Pricing != nil {
			inRate, inOK := parseOpenRouterPerMillion(item.Pricing.Prompt)
			outRate, outOK := parseOpenRouterPerMillion(item.Pricing.Completion)
			if inOK && outOK && inRate >= 0 && outRate >= 0 {
				if inRate == 0 && outRate == 0 && strings.HasSuffix(strings.ToLower(id), ":free") {
					kind = "free"
					cost = &ModelCostSpec{Input: 0, Output: 0}
				} else if inRate > 0 || outRate > 0 {
					kind = "priced"
					cacheRead := inRate
					if cr, ok := parseOpenRouterPerMillion(item.Pricing.InputCacheRead); ok && cr >= 0 {
						cacheRead = cr
					}
					cacheWrite := inRate
					if cw, ok := parseOpenRouterPerMillion(item.Pricing.InputCacheWrite); ok && cw >= 0 {
						cacheWrite = cw
					}
					cost = &ModelCostSpec{
						Input:      model.RoundUSD(inRate),
						Output:     model.RoundUSD(outRate),
						CacheRead:  model.RoundUSD(cacheRead),
						CacheWrite: model.RoundUSD(cacheWrite),
					}
				} else {
					kind = "variable"
				}
			}
		}
		out = append(out, OpenRouterModelPrice{
			ID:            id,
			Kind:          kind,
			Cost:          cost,
			ContextWindow: item.ContextLength,
			MaxTokens:     maxTok,
			Reasoning:     reasoning,
			Input:         inputs,
		})
	}
	return out, nil
}

func parseOpenRouterPerMillion(raw any) (float64, bool) {
	if raw == nil {
		return 0, false
	}
	var perTok float64
	switch v := raw.(type) {
	case float64:
		perTok = v
	case string:
		s := strings.TrimSpace(v)
		if s == "" {
			return 0, false
		}
		f, err := strconv.ParseFloat(s, 64)
		if err != nil {
			return 0, false
		}
		perTok = f
	default:
		return 0, false
	}
	if math.IsNaN(perTok) || math.IsInf(perTok, 0) || perTok < 0 {
		return 0, false
	}
	return perTok * 1_000_000.0, true
}
