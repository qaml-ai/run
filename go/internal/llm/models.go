package llm

import (
	"fmt"
	"sort"
	"strings"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/model"
)

const (
	// DefaultModelID is the production default platform model.
	DefaultModelID = "azure/gpt-6-luna"

	openRouterPricingNote = "At cost via OpenRouter"
	openRouterPricingURL  = "https://openrouter.ai/models"
)

// VirtualAliases maps camelRun virtual model names to real provider/model ids.
var VirtualAliases = map[string]string{
	"camelrun/default": DefaultModelID,
	"camelrun/fast":    "openrouter/meta/muse-ember",
	"camelrun/strong":  "openrouter/google/gemini-4-carbon",
	"muse-ember":       "openrouter/meta/muse-ember",
}

// CanonicalProvider normalizes provider aliases.
var CanonicalProvider = map[string]string{
	"google":           "gemini",
	"openai-responses": "openai",
}

// ProviderSecretAliases lists credential lookup order per canonical provider.
var ProviderSecretAliases = map[string][]string{
	"gemini": {"gemini", "google"},
	"openai": {"openai", "openai-responses"},
}

var knownOpenAIModels = map[string]bool{
	"gpt-4": true, "gpt-4-turbo": true, "gpt-4o": true, "gpt-4o-mini": true,
	"gpt-4o-2024-05-13": true, "gpt-4.1": true, "gpt-4.1-mini": true, "gpt-4.1-nano": true,
	"gpt-5": true, "gpt-5-mini": true, "gpt-5-nano": true, "gpt-5-chat-latest": true,
	"gpt-5.3-codex-spark": true, "o1": true, "o1-pro": true, "o3": true, "o3-mini": true, "o4-mini": true,
}

// ModelRetirement describes a model discontinued by its upstream provider.
type ModelRetirement struct {
	ID          string
	Name        string
	RetiredOn   string
	Replacement string
	RetiredBy   string
}

var retiredModels = func() map[string]ModelRetirement {
	list := []ModelRetirement{
		{ID: "anthropic/claude-3-5-haiku-latest", Name: "Claude Haiku 3.5", RetiredOn: "2026-02-19", Replacement: "anthropic/claude-haiku-5-5", RetiredBy: "Anthropic"},
		{ID: "anthropic/claude-3-5-haiku-20241022", Name: "Claude Haiku 3.5", RetiredOn: "2026-02-19", Replacement: "anthropic/claude-haiku-5-5", RetiredBy: "Anthropic"},
		{ID: "anthropic/claude-sonnet-4-0", Name: "Claude Sonnet 4", RetiredOn: "2026-06-15", Replacement: "anthropic/claude-sonnet-5-5", RetiredBy: "Anthropic"},
		{ID: "anthropic/claude-sonnet-4-20250514", Name: "Claude Sonnet 4", RetiredOn: "2026-06-15", Replacement: "anthropic/claude-sonnet-5-5", RetiredBy: "Anthropic"},
		{ID: "anthropic/claude-sonnet-4-5", Name: "Claude Sonnet 4.5", RetiredOn: "2026-11-30", Replacement: "anthropic/claude-sonnet-5-5", RetiredBy: "Anthropic"},
		{ID: "anthropic/claude-sonnet-4-5-20250929", Name: "Claude Sonnet 4.5", RetiredOn: "2026-11-30", Replacement: "anthropic/claude-sonnet-5-5", RetiredBy: "Anthropic"},
	}
	m := make(map[string]ModelRetirement, len(list))
	for _, r := range list {
		m[strings.ToLower(r.ID)] = r
	}
	return m
}()

// ModelRef is the parsed canonical provider and provider-specific model ID.
type ModelRef struct {
	Provider         string
	ModelID          string
	ExplicitProvider string
	IsMock           bool
	Candidates       []string
}

// ExpandModelAlias resolves virtual aliases such as camelrun/default -> azure/gpt-6-luna.
func ExpandModelAlias(rawModel, configuredDefault string) string {
	trimmed := strings.TrimSpace(rawModel)
	if trimmed == "camelrun/default" {
		target := strings.TrimSpace(configuredDefault)
		if target == "" || target == "camelrun/default" {
			target = DefaultModelID
		}
		if v, ok := VirtualAliases[target]; ok {
			return v
		}
		return target
	}
	if v, ok := VirtualAliases[trimmed]; ok {
		return v
	}
	return trimmed
}

// ConcreteModelID resolves empty/virtual model strings to a concrete model reference.
func ConcreteModelID(rawModel, configuredDefault string) string {
	val := strings.TrimSpace(rawModel)
	if val == "" {
		val = strings.TrimSpace(configuredDefault)
	}
	if val == "" {
		val = DefaultModelID
	}
	return ExpandModelAlias(val, configuredDefault)
}

func inferBareProvider(modelID string) string {
	switch {
	case strings.HasPrefix(modelID, "claude-"):
		return "anthropic"
	case strings.HasPrefix(modelID, "gemini-"), strings.HasPrefix(modelID, "gemma-"):
		return "gemini"
	case strings.HasPrefix(modelID, "grok-"):
		return "xai"
	case knownOpenAIModels[modelID]:
		return "openai"
	default:
		return ""
	}
}

// ParseModelRef parses rawModel into a canonical provider + modelId and provider key lookup candidates.
func ParseModelRef(rawModel, configuredDefault string) (ModelRef, error) {
	expanded := ConcreteModelID(rawModel, configuredDefault)
	if expanded == "mock" || strings.HasPrefix(expanded, "mock/") {
		mid := "default"
		if strings.HasPrefix(expanded, "mock/") {
			mid = strings.TrimPrefix(expanded, "mock/")
			if mid == "" {
				mid = "default"
			}
		}
		return ModelRef{Provider: "mock", ModelID: mid, IsMock: true}, nil
	}

	if idx := strings.IndexByte(expanded, '/'); idx > 0 {
		rawProv := strings.ToLower(expanded[:idx])
		canon := rawProv
		if c, ok := CanonicalProvider[rawProv]; ok {
			canon = c
		}
		modelID := expanded[idx+1:]
		candidates := buildProviderCandidates(rawProv, canon)
		return ModelRef{
			Provider:         canon,
			ModelID:          modelID,
			ExplicitProvider: rawProv,
			Candidates:       candidates,
		}, nil
	}

	if inferred := inferBareProvider(expanded); inferred != "" {
		return ModelRef{
			Provider:   inferred,
			ModelID:    expanded,
			Candidates: buildProviderCandidates("", inferred),
		}, nil
	}
	err := apierr.New("model_provider_required", fmt.Sprintf("Model '%s' names no provider; use provider/model-id, e.g. openai/%s (see GET /v2/models)", expanded, expanded))
	return ModelRef{}, err
}

func buildProviderCandidates(explicit, canonical string) []string {
	base := ProviderSecretAliases[canonical]
	if len(base) == 0 {
		base = []string{canonical}
	}
	if explicit != "" && explicit != canonical {
		out := []string{explicit}
		for _, p := range base {
			if p != explicit {
				out = append(out, p)
			}
		}
		return out
	}
	out := make([]string, len(base))
	copy(out, base)
	return out
}

// AssertModelNotRetired rejects models retired by their upstream provider with 400 model_retired.
func AssertModelNotRetired(rawModel, configuredDefault string) error {
	trimmed := strings.TrimSpace(rawModel)
	if trimmed == "" {
		return nil
	}
	if r, ok := retiredModels[strings.ToLower(trimmed)]; ok {
		return retiredErr(r)
	}
	exp := ExpandModelAlias(trimmed, configuredDefault)
	if r, ok := retiredModels[strings.ToLower(exp)]; ok {
		return retiredErr(r)
	}
	if ref, err := ParseModelRef(trimmed, configuredDefault); err == nil {
		if r, ok := retiredModels[strings.ToLower(ref.Provider+"/"+ref.ModelID)]; ok {
			return retiredErr(r)
		}
	}
	return nil
}

func retiredErr(r ModelRetirement) *apierr.Error {
	e := apierr.New("model_retired", fmt.Sprintf("%s (`%s`) was retired by %s; use `%s`", r.Name, r.ID, r.RetiredBy, r.Replacement))
	e.Replacement = r.Replacement
	return e
}

// ModelCostSpec stores token prices in USD per 1M tokens.
type ModelCostSpec struct {
	Input      float64 `json:"input"`
	Output     float64 `json:"output"`
	CacheRead  float64 `json:"cacheRead,omitempty"`
	CacheWrite float64 `json:"cacheWrite,omitempty"`
}

// CatalogEntry represents one entry in GET /v2/models.
type CatalogEntry struct {
	ID                string         `json:"id"`
	Provider          string         `json:"provider"`
	ModelID           string         `json:"modelId"`
	Reasoning         bool           `json:"reasoning"`
	ContextWindow     *int           `json:"contextWindow"`
	MaxTokens         *int           `json:"maxTokens"`
	Input             []string       `json:"input"`
	Cost              *ModelCostSpec `json:"cost"`
	PricingNote       string         `json:"pricingNote,omitempty"`
	PricingURL        string         `json:"pricingUrl,omitempty"`
	Available         bool           `json:"available"`
	UnavailableReason string         `json:"unavailableReason,omitempty"`
	Replacement       string         `json:"replacement,omitempty"`
	RetiredOn         string         `json:"retiredOn,omitempty"`
}

func intPtr(v int) *int { return &v }

var builtinCatalog = []CatalogEntry{
	{ID: "azure/gpt-6-luna", Provider: "azure", ModelID: "gpt-6-luna", Reasoning: true, ContextWindow: intPtr(1050000), MaxTokens: intPtr(128000), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 0.10, Output: 0.50, CacheRead: 0.01, CacheWrite: 0.125}},
	{ID: "azure/gpt-6.1-terra", Provider: "azure", ModelID: "gpt-6.1-terra", Reasoning: true, ContextWindow: intPtr(1050000), MaxTokens: intPtr(128000), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 0.30, Output: 1.50, CacheRead: 0.03}},
	{ID: "azure/gpt-6.2-sol", Provider: "azure", ModelID: "gpt-6.2-sol", Reasoning: true, ContextWindow: intPtr(1050000), MaxTokens: intPtr(128000), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 1.25, Output: 10.0, CacheRead: 0.125}},
	{ID: "azure/deepseek-v4.1-flash", Provider: "azure", ModelID: "deepseek-v4.1-flash", Reasoning: true, ContextWindow: intPtr(1048576), MaxTokens: intPtr(131072), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 0.30, Output: 1.20, CacheRead: 0.006}},
	{ID: "openrouter/meta/muse-ember", Provider: "openrouter", ModelID: "meta/muse-ember", Reasoning: false, ContextWindow: intPtr(1048576), MaxTokens: intPtr(32768), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 0.10, Output: 0.50, CacheRead: 0.004, CacheWrite: 0.125}, PricingNote: openRouterPricingNote, PricingURL: openRouterPricingURL},
	{ID: "openrouter/meta/muse-ember-1.1:free", Provider: "openrouter", ModelID: "meta/muse-ember-1.1:free", Reasoning: true, ContextWindow: intPtr(1048576), MaxTokens: intPtr(524288), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 0, Output: 0}, PricingNote: openRouterPricingNote, PricingURL: openRouterPricingURL},
	{ID: "openrouter/google/gemini-4-carbon", Provider: "openrouter", ModelID: "google/gemini-4-carbon", Reasoning: true, ContextWindow: intPtr(1048576), MaxTokens: intPtr(65536), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 2.0, Output: 10.0, CacheRead: 0.10, CacheWrite: 0.1875}, PricingNote: openRouterPricingNote, PricingURL: openRouterPricingURL},
	{ID: "openrouter/deepseek/deepseek-v4.1-flash", Provider: "openrouter", ModelID: "deepseek/deepseek-v4.1-flash", Reasoning: true, ContextWindow: intPtr(1048576), MaxTokens: intPtr(131072), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 0.15, Output: 0.60, CacheRead: 0.003}, PricingNote: openRouterPricingNote, PricingURL: openRouterPricingURL},
	{ID: "openrouter/openai/gpt-6-luna", Provider: "openrouter", ModelID: "openai/gpt-6-luna", Reasoning: true, ContextWindow: intPtr(1050000), MaxTokens: intPtr(128000), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 0.10, Output: 0.50, CacheRead: 0.01, CacheWrite: 0.125}, PricingNote: openRouterPricingNote, PricingURL: openRouterPricingURL},
	{ID: "openai/gpt-4o", Provider: "openai", ModelID: "gpt-4o", Reasoning: false, ContextWindow: intPtr(128000), MaxTokens: intPtr(16384), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 2.5, Output: 10.0, CacheRead: 1.25}},
	{ID: "openai/gpt-4o-mini", Provider: "openai", ModelID: "gpt-4o-mini", Reasoning: false, ContextWindow: intPtr(128000), MaxTokens: intPtr(16384), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 0.15, Output: 0.60, CacheRead: 0.075}},
	{ID: "openai/gpt-4.1", Provider: "openai", ModelID: "gpt-4.1", Reasoning: false, ContextWindow: intPtr(1047576), MaxTokens: intPtr(32768), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 2.0, Output: 8.0, CacheRead: 0.50}},
	{ID: "openai/o3-mini", Provider: "openai", ModelID: "o3-mini", Reasoning: true, ContextWindow: intPtr(200000), MaxTokens: intPtr(100000), Input: []string{"text"}, Cost: &ModelCostSpec{Input: 1.1, Output: 4.4, CacheRead: 0.55}},
	{ID: "anthropic/claude-sonnet-5-5", Provider: "anthropic", ModelID: "claude-sonnet-5-5", Reasoning: true, ContextWindow: intPtr(200000), MaxTokens: intPtr(64000), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 3.0, Output: 15.0, CacheRead: 0.30, CacheWrite: 3.75}},
	{ID: "anthropic/claude-haiku-5-5", Provider: "anthropic", ModelID: "claude-haiku-5-5", Reasoning: false, ContextWindow: intPtr(200000), MaxTokens: intPtr(64000), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 0.8, Output: 4.0, CacheRead: 0.08, CacheWrite: 1.0}},
	{ID: "anthropic/claude-3-5-haiku-latest", Provider: "anthropic", ModelID: "claude-3-5-haiku-latest", Reasoning: false, ContextWindow: intPtr(200000), MaxTokens: intPtr(8192), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 0.8, Output: 4.0, CacheRead: 0.08, CacheWrite: 1.0}},
	{ID: "anthropic/claude-sonnet-4-0", Provider: "anthropic", ModelID: "claude-sonnet-4-0", Reasoning: true, ContextWindow: intPtr(200000), MaxTokens: intPtr(64000), Input: []string{"text", "image"}, Cost: &ModelCostSpec{Input: 3.0, Output: 15.0, CacheRead: 0.30, CacheWrite: 3.75}},
}

var catalogByID = func() map[string]CatalogEntry {
	m := make(map[string]CatalogEntry, len(builtinCatalog))
	for _, e := range builtinCatalog {
		m[strings.ToLower(e.ID)] = e
	}
	return m
}()

// ListCatalog returns available and configured models for GET /v2/models.
func ListCatalog(configuredProviders map[string]bool, hasPlatformOpenRouter, hasPlatformOpenAI bool, providerFilter, query string, reasoningFilter *bool, availableOnly bool) []CatalogEntry {
	pf := strings.ToLower(strings.TrimSpace(providerFilter))
	if pf == "google" {
		pf = "gemini"
	} else if pf == "openai-responses" {
		pf = "openai"
	}
	q := strings.ToLower(strings.TrimSpace(query))

	out := make([]CatalogEntry, 0, len(builtinCatalog))
	for _, item := range builtinCatalog {
		c := item
		if r, ok := retiredModels[strings.ToLower(c.ID)]; ok {
			c.Available = false
			c.UnavailableReason = "model_retired"
			c.Replacement = r.Replacement
			c.RetiredOn = r.RetiredOn
		} else if c.Provider == "azure" {
			c.Available = true
		} else if c.Provider == "openrouter" {
			c.Available = hasPlatformOpenRouter || configuredProviders["openrouter"]
			if !c.Available {
				c.UnavailableReason = "missing_provider_key"
			}
		} else if c.Provider == "openai" {
			c.Available = hasPlatformOpenAI || configuredProviders["openai"]
			if !c.Available {
				c.UnavailableReason = "missing_provider_key"
			}
		} else {
			c.Available = configuredProviders[c.Provider]
			if !c.Available {
				c.UnavailableReason = "missing_provider_key"
			}
		}

		if pf != "" && c.Provider != pf {
			continue
		}
		if q != "" && !strings.Contains(strings.ToLower(c.ID), q) {
			continue
		}
		if reasoningFilter != nil && c.Reasoning != *reasoningFilter {
			continue
		}
		if availableOnly && !c.Available {
			continue
		}
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// MergeCostSource combines response cost sources across multi-turn runs.
func MergeCostSource(a, b string) string {
	if b == "" {
		return a
	}
	if a == "" || a == b {
		return b
	}
	return "estimate"
}

// LookupModelContextWindow resolves the model context window in tokens
// (declared BYOK specs -> built-in catalog -> conservative 128000 default).
func LookupModelContextWindow(modelID, defaultModel string, declared map[string]model.DeclaredModelSpec) int {
	trimmed := strings.TrimSpace(modelID)
	if trimmed != "" && len(declared) > 0 {
		if spec, ok := declared[trimmed]; ok && spec.ContextWindow > 0 {
			return spec.ContextWindow
		}
		if ref, err := ParseModelRef(trimmed, defaultModel); err == nil {
			if spec, ok := declared[ref.ModelID]; ok && spec.ContextWindow > 0 {
				return spec.ContextWindow
			}
			if spec, ok := declared[ref.Provider+"/"+ref.ModelID]; ok && spec.ContextWindow > 0 {
				return spec.ContextWindow
			}
		}
	}
	if trimmed != "" {
		if entry, ok := catalogByID[strings.ToLower(trimmed)]; ok && entry.ContextWindow != nil && *entry.ContextWindow > 0 {
			return *entry.ContextWindow
		}
	}
	if ref, err := ParseModelRef(trimmed, defaultModel); err == nil {
		canon := strings.ToLower(ref.Provider + "/" + ref.ModelID)
		if entry, ok := catalogByID[canon]; ok && entry.ContextWindow != nil && *entry.ContextWindow > 0 {
			return *entry.ContextWindow
		}
		if entry, ok := catalogByID[strings.ToLower(ref.ModelID)]; ok && entry.ContextWindow != nil && *entry.ContextWindow > 0 {
			return *entry.ContextWindow
		}
	}
	return 128000
}

// LookupModelCost resolves catalog or live OpenRouter token rates without any hardcoded default price.
func LookupModelCost(modelID, defaultModel string, live *OpenRouterPriceTable) (*ModelCostSpec, bool) {
	resolved := strings.TrimSpace(modelID)
	if ref, err := ParseModelRef(resolved, defaultModel); err == nil {
		canonKey := strings.ToLower(ref.Provider + "/" + ref.ModelID)
		if entry, ok := catalogByID[canonKey]; ok && entry.Cost != nil {
			cp := *entry.Cost
			return &cp, true
		}
		if ref.Provider == "openrouter" && live != nil {
			if lp, ok := live.Lookup(ref.ModelID); ok && lp.Cost != nil {
				cp := *lp.Cost
				return &cp, true
			}
		}
	}
	if entry, ok := catalogByID[strings.ToLower(resolved)]; ok && entry.Cost != nil {
		cp := *entry.Cost
		return &cp, true
	}
	return nil, false
}

// ModelPriceStatus classifies how a platform-billed call to rawModel is priced:
// "priced" | "free" | "cost_reported" | "unknown".
func ModelPriceStatus(rawModel, defaultModel string, live *OpenRouterPriceTable) string {
	trimmed := strings.TrimSpace(rawModel)
	if trimmed == "mock" || strings.HasPrefix(trimmed, "mock/") {
		return "priced"
	}
	ref, err := ParseModelRef(trimmed, defaultModel)
	if err != nil {
		return "unknown"
	}
	if ref.IsMock {
		return "priced"
	}
	isOpenRouter := ref.Provider == "openrouter"
	var liveEntry *OpenRouterModelPrice
	if isOpenRouter && live != nil {
		liveEntry, _ = live.Lookup(ref.ModelID)
		if liveEntry != nil && liveEntry.Kind == "variable" {
			return "cost_reported"
		}
	}
	canonKey := strings.ToLower(ref.Provider + "/" + ref.ModelID)
	catEntry, hasCat := catalogByID[canonKey]
	var spec *ModelCostSpec
	if hasCat && catEntry.Cost != nil {
		spec = catEntry.Cost
	}
	if liveEntry != nil && liveEntry.Cost != nil {
		spec = liveEntry.Cost
	}
	if spec == nil {
		if isOpenRouter && (hasCat || liveEntry != nil) {
			if strings.HasSuffix(strings.ToLower(ref.ModelID), ":free") && (liveEntry == nil || liveEntry.Kind == "free") {
				return "free"
			}
			return "cost_reported"
		}
		return "unknown"
	}
	if spec.Input > 0 || spec.Output > 0 {
		return "priced"
	}
	if !isOpenRouter {
		return "unknown"
	}
	if strings.HasSuffix(strings.ToLower(ref.ModelID), ":free") && (liveEntry == nil || liveEntry.Kind == "free") {
		return "free"
	}
	return "cost_reported"
}

// ComputeCatalogEstimateUSD calculates token cost from known catalog/live rates (never a hardcoded default price).
func ComputeCatalogEstimateUSD(modelID, defaultModel string, usage Usage, live *OpenRouterPriceTable) (float64, bool) {
	status := ModelPriceStatus(modelID, defaultModel, live)
	if status == "free" {
		return 0, true
	}
	spec, ok := LookupModelCost(modelID, defaultModel, live)
	if !ok || spec == nil || (spec.Input <= 0 && spec.Output <= 0) {
		return 0, false
	}
	cacheReadRate := spec.CacheRead
	if cacheReadRate == 0 {
		cacheReadRate = spec.Input
	}
	cacheWriteRate := spec.CacheWrite
	if cacheWriteRate == 0 {
		cacheWriteRate = spec.Input
	}
	nonCachedInput := max(int64(0), usage.InputTokens-usage.CacheReadTokens-usage.CacheWriteTokens)
	usd := float64(nonCachedInput)/1_000_000*spec.Input +
		float64(usage.OutputTokens)/1_000_000*spec.Output +
		float64(usage.CacheReadTokens)/1_000_000*cacheReadRate +
		float64(usage.CacheWriteTokens)/1_000_000*cacheWriteRate
	return model.RoundUSD(usd), true
}

// ResponseCost describes the resolved billing charge or deferred OpenRouter generation lookup.
type ResponseCost struct {
	CostUSD      float64
	CostSource   string
	Pending      bool
	GenerationID *string
	Unknown      bool
}

// ResolveResponseCost resolves billing for one provider response matching v2/worker/src/pi/models.ts.
// On platform-billed OpenRouter calls, final cost comes ONLY from OpenRouter's reported usage.cost or
// a deferred generation lookup (`Pending: true`) — never from catalog estimates or hardcoded fallback rates.
func ResolveResponseCost(rawModel, defaultModel string, resp Response, live *OpenRouterPriceTable) ResponseCost {
	trimmed := strings.TrimSpace(rawModel)
	ref, err := ParseModelRef(trimmed, defaultModel)
	if resp.Provider == "mock" || (err == nil && ref.IsMock) {
		if resp.Usage.BilledCostUSD != nil && *resp.Usage.BilledCostUSD >= 0 {
			return ResponseCost{CostUSD: model.RoundUSD(*resp.Usage.BilledCostUSD), CostSource: "estimate"}
		}
		return ResponseCost{CostUSD: 0, CostSource: "estimate"}
	}
	if resp.Usage.BilledCostUSD != nil && *resp.Usage.BilledCostUSD >= 0 {
		return ResponseCost{CostUSD: model.RoundUSD(*resp.Usage.BilledCostUSD), CostSource: "openrouter"}
	}
	isOpenRouter := resp.Provider == "openrouter" || (err == nil && ref.Provider == "openrouter")
	if isOpenRouter {
		if ModelPriceStatus(trimmed, defaultModel, live) == "free" {
			return ResponseCost{CostUSD: 0, CostSource: "openrouter"}
		}
		if resp.BYOK {
			if est, ok := ComputeCatalogEstimateUSD(trimmed, defaultModel, resp.Usage, live); ok {
				return ResponseCost{CostUSD: est, CostSource: "estimate"}
			}
			return ResponseCost{CostUSD: 0, Unknown: true}
		}
		// Platform-billed OpenRouter response without usage.cost MUST stay pending (never charged as catalog estimate).
		var genPtr *string
		if id := strings.TrimSpace(resp.Usage.GenerationID); id != "" {
			genPtr = &id
		}
		return ResponseCost{CostUSD: 0, Pending: true, GenerationID: genPtr}
	}
	if est, ok := ComputeCatalogEstimateUSD(trimmed, defaultModel, resp.Usage, live); ok {
		return ResponseCost{CostUSD: est, CostSource: "estimate"}
	}
	if resp.Usage.InputTokens > 0 || resp.Usage.OutputTokens > 0 {
		return ResponseCost{CostUSD: 0, Unknown: true}
	}
	return ResponseCost{CostUSD: 0, CostSource: "estimate"}
}
