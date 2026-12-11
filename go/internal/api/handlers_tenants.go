package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/auth"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/netguard"
	"github.com/qaml-ai/run/go/internal/store"
)

func (s *Server) handleCreateTenantPublic(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name        string `json:"name"`
		BillingMode string `json:"billingMode"`
	}
	if err := s.readOptionalJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		name = "Default Tenant"
	}
	tid := crypto.RandomID("ten", 8)
	minted := crypto.MintTenantAPIKey(tid)
	now := time.Now().UnixMilli()
	ten, err := s.Store.CreateTenant(r.Context(), store.CreateTenantParams{
		TenantID:         tid,
		Name:             name,
		Tier:             "free",
		BillingMode:      "prepaid",
		StarterCreditUSD: 1.0,
		MonthlyCapUSD:    50,
		ConcurrencyLimit: 25,
		RateLimitRPM:     600,
		KeyID:            minted.ID,
		KeyName:          "default",
		KeyPrefix:        minted.Prefix,
		KeyHash:          minted.KeyHash,
		Now:              now,
	})
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"tenantId":         ten.ID,
		"name":             ten.Name,
		"tier":             ten.Tier,
		"billingMode":      ten.BillingMode,
		"balanceUsd":       ten.BalanceUSD,
		"starterCreditUsd": ten.StarterCreditUSD,
		"apiKey":           minted.Token,
		"keyId":            minted.ID,
		"prefix":           minted.Prefix,
		"createdAt":        ten.CreatedAt,
	})
}

func (s *Server) handleCreateTenantAdmin(w http.ResponseWriter, r *http.Request) {
	if err := s.requireAdmin(r); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body struct {
		TenantID          string   `json:"tenantId"`
		Name              string   `json:"name"`
		Tier              string   `json:"tier"`
		BillingMode       string   `json:"billingMode"`
		InitialCredits    float64  `json:"initialCredits"`
		InitialCreditsUSD *float64 `json:"initialCreditsUsd"`
		StarterCreditUSD  float64  `json:"starterCreditUsd"`
		MonthlyCapUSD     float64  `json:"monthlyCapUsd"`
		ConcurrencyLimit  int      `json:"concurrencyLimit"`
		RateLimitRPM      int      `json:"rateLimitRpm"`
	}
	if err := s.readOptionalJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	initialCredits := body.InitialCredits
	if body.InitialCreditsUSD != nil {
		initialCredits = *body.InitialCreditsUSD
	}
	tid := strings.TrimSpace(body.TenantID)
	if tid == "" {
		tid = crypto.RandomID("ten", 8)
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		name = tid
	}
	minted := crypto.MintTenantAPIKey(tid)
	now := time.Now().UnixMilli()
	ten, err := s.Store.CreateTenant(r.Context(), store.CreateTenantParams{
		TenantID:         tid,
		Name:             name,
		Tier:             body.Tier,
		BillingMode:      body.BillingMode,
		InitialCredits:   initialCredits,
		StarterCreditUSD: body.StarterCreditUSD,
		MonthlyCapUSD:    body.MonthlyCapUSD,
		ConcurrencyLimit: body.ConcurrencyLimit,
		RateLimitRPM:     body.RateLimitRPM,
		KeyID:            minted.ID,
		KeyName:          "default",
		KeyPrefix:        minted.Prefix,
		KeyHash:          minted.KeyHash,
		Now:              now,
	})
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"tenantId":         ten.ID,
		"name":             ten.Name,
		"tier":             ten.Tier,
		"billingMode":      ten.BillingMode,
		"balanceUsd":       ten.BalanceUSD,
		"starterCreditUsd": ten.StarterCreditUSD,
		"apiKey":           minted.Token,
		"keyId":            minted.ID,
		"prefix":           minted.Prefix,
		"createdAt":        ten.CreatedAt,
	})
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, true, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	ten, err := s.Store.GetTenant(r.Context(), authCtx.TenantID)
	if err != nil {
		writeStoreErr(w, err, "tenant_not_found", "Tenant not found")
		return
	}
	monthSpend, _ := s.Store.GetMonthSpendUSD(r.Context(), ten.ID, time.Now().UnixMilli())
	active, _, _, _ := s.Store.CountBusyAgents(r.Context(), ten.ID, time.Now().UnixMilli())
	orgID, wrkID := crypto.AnthropicIdentity(ten.ID)

	effDefault := llm.ConcreteModelID("", s.Cfg.DefaultModel)
	if ten.DefaultModel != nil && *ten.DefaultModel != "" {
		effDefault = llm.ConcreteModelID(*ten.DefaultModel, s.Cfg.DefaultModel)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"tenantId":                ten.ID,
		"name":                    ten.Name,
		"tier":                    ten.Tier,
		"billingMode":             ten.BillingMode,
		"balanceUsd":              ten.BalanceUSD,
		"starterCreditUsd":        ten.StarterCreditUSD,
		"starterCreditModel":      ten.StarterModel,
		"infraCreditUsd":          ten.InfraCreditUSD,
		"monthlyCapUsd":           ten.MonthlyCapUSD,
		"hardMonthlyCap":          ten.HardMonthlyCap,
		"concurrencyLimit":        ten.ConcurrencyLimit,
		"rateLimitRpm":            ten.RateLimitRPM,
		"defaultModel":            ten.DefaultModel,
		"effectiveDefaultModel":   effDefault,
		"setup":                   ten.SetupState,
		"firstApiKeyRunAt":        ten.FirstAPIKeyRunAt,
		"anthropicOrganizationId": orgID,
		"anthropicWorkspaceId":    wrkID,
		"activeAgents":            active,
		"monthSpendUsd":           monthSpend,
		"auth": map[string]any{
			"kind":   authCtx.Kind,
			"keyId":  authCtx.KeyID,
			"scopes": authCtx.Scopes,
		},
		"createdAt": ten.CreatedAt,
	})
}

func (s *Server) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "settings:read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	ten, err := s.Store.GetTenant(r.Context(), authCtx.TenantID)
	if err != nil {
		writeStoreErr(w, err, "tenant_not_found", "Tenant not found")
		return
	}
	eff := llm.ConcreteModelID("", s.Cfg.DefaultModel)
	if ten.DefaultModel != nil && *ten.DefaultModel != "" {
		eff = llm.ConcreteModelID(*ten.DefaultModel, s.Cfg.DefaultModel)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"defaultModel":          ten.DefaultModel,
		"effectiveDefaultModel": eff,
		"setup":                 ten.SetupState,
	})
}

func (s *Server) handlePatchSettings(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "settings:write"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var raw map[string]json.RawMessage
	if err := s.readJSON(r, &raw); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var patch store.TenantSettingsPatch
	if dmRaw, ok := raw["defaultModel"]; ok {
		patch.HasDefaultModel = true
		if string(dmRaw) != "null" {
			var dm string
			if err := json.Unmarshal(dmRaw, &dm); err != nil {
				apierr.WriteJSON(w, apierr.New("invalid_request", "`defaultModel` must be a string or null"))
				return
			}
			dm = strings.TrimSpace(dm)
			if dm != "" {
				if err := llm.AssertModelNotRetired(dm, s.Cfg.DefaultModel); err != nil {
					apierr.WriteJSON(w, err)
					return
				}
				if _, err := llm.ParseModelRef(dm, s.Cfg.DefaultModel); err != nil {
					apierr.WriteJSON(w, err)
					return
				}
				patch.DefaultModel = &dm
			}
		}
	}
	if stRaw, ok := raw["setup"]; ok {
		patch.HasSetupState = true
		if string(stRaw) != "null" {
			var stVal string
			if err := json.Unmarshal(stRaw, &stVal); err != nil {
				apierr.WriteJSON(w, apierr.New("invalid_request", "`setup` must be a string or null"))
				return
			}
			patch.SetupState = &stVal
		}
	}
	updated, err := s.Store.UpdateTenantSettings(r.Context(), authCtx.TenantID, patch)
	if err != nil {
		writeStoreErr(w, err, "tenant_not_found", "Tenant not found")
		return
	}
	eff := llm.ConcreteModelID("", s.Cfg.DefaultModel)
	if updated.DefaultModel != nil && *updated.DefaultModel != "" {
		eff = llm.ConcreteModelID(*updated.DefaultModel, s.Cfg.DefaultModel)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"defaultModel":          updated.DefaultModel,
		"effectiveDefaultModel": eff,
		"setup":                 updated.SetupState,
	})
}

func (s *Server) handleCreateToken(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, true, "tokens:write"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body struct {
		Name   string   `json:"name"`
		Scopes []string `json:"scopes"`
	}
	if err := s.readOptionalJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	scopes := body.Scopes
	if len(scopes) == 0 {
		scopes = []string{"*"}
	}
	if err := auth.AssertCanMintScopes(authCtx, scopes); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		name = "api-key"
	}
	if auth.IsReservedKeyName(name) {
		apierr.WriteJSON(w, apierr.New("invalid_request", "`name` cannot be a reserved console sign-in key name"))
		return
	}
	minted := crypto.MintTenantAPIKey(authCtx.TenantID)
	now := time.Now().UnixMilli()
	rec := model.APIKeyRecord{
		ID:                 minted.ID,
		TenantID:           authCtx.TenantID,
		Name:               name,
		Prefix:             minted.Prefix,
		KeyHash:            minted.KeyHash,
		Scopes:             scopes,
		MemberGrant:        authCtx.MemberGrant,
		CreatedByAccountID: authCtx.AccountID,
		CreatedAt:          now,
	}
	if err := s.Store.CreateAPIKey(r.Context(), rec); err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"id":        rec.ID,
		"name":      rec.Name,
		"token":     minted.Token,
		"prefix":    rec.Prefix,
		"scopes":    rec.Scopes,
		"createdAt": rec.CreatedAt,
	})
}

func (s *Server) handleListTokens(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, true, "tokens:read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	keys, err := s.Store.ListAPIKeys(r.Context(), authCtx.TenantID)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	out := make([]map[string]any, 0, len(keys))
	for _, k := range keys {
		out = append(out, map[string]any{
			"id":         k.ID,
			"name":       k.Name,
			"prefix":     k.Prefix,
			"scopes":     k.Scopes,
			"createdAt":  k.CreatedAt,
			"lastUsedAt": k.LastUsedAt,
			"current":    authCtx.Kind == auth.KindTenant && k.ID == authCtx.KeyID,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"tokens": out})
}

func (s *Server) handleDeleteToken(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, true, "tokens:write"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	id := r.PathValue("id")
	if authCtx.Kind == auth.KindTenant && authCtx.KeyID == id {
		apierr.WriteJSON(w, apierr.New("cannot_revoke_active_key", "Cannot revoke the API key authenticating this request."))
		return
	}
	deleted, err := s.Store.DeleteAPIKey(r.Context(), authCtx.TenantID, id)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	if !deleted {
		apierr.WriteJSON(w, apierr.New("not_found", "Token not found"))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

func providerScopeFromReq(r *http.Request) string {
	sc := strings.TrimSpace(r.PathValue("scope"))
	if sc == "" {
		return "default"
	}
	return sc
}

func rowToProviderView(row store.ProviderKeyRow) model.ProviderView {
	var basePtr *string
	if row.BaseURL != "" {
		v := row.BaseURL
		basePtr = &v
	}
	var stylePtr *string
	if row.APIStyle != "" {
		v := row.APIStyle
		stylePtr = &v
	}
	var aliases map[string]string
	_ = json.Unmarshal([]byte(row.ModelAliasesJSON), &aliases)
	var models map[string]model.DeclaredModelSpec
	_ = json.Unmarshal([]byte(row.ModelsJSON), &models)
	var sealedHdrs map[string]string
	_ = json.Unmarshal([]byte(row.SealedHeadersJSON), &sealedHdrs)
	return model.ProviderView{
		Provider:     row.Provider,
		Scope:        row.Scope,
		BaseURL:      basePtr,
		ModelAliases: aliases,
		APIStyle:     stylePtr,
		Models:       models,
		HasKey:       row.SealedAPIKey != "",
		HasHeaders:   len(sealedHdrs) > 0,
		UpdatedAt:    row.UpdatedAt,
	}
}

func (s *Server) handleUpsertProvider(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "credential:write"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	provider := strings.ToLower(strings.TrimSpace(r.PathValue("provider")))
	scope := providerScopeFromReq(r)

	var body struct {
		APIKey       *string                            `json:"apiKey"`
		BaseURL      *string                            `json:"baseUrl"`
		ModelAliases map[string]string                  `json:"modelAliases"`
		Headers      map[string]string                  `json:"headers"`
		APIStyle     *string                            `json:"apiStyle"`
		Models       map[string]model.DeclaredModelSpec `json:"models"`
	}
	if err := s.readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}

	existing, _ := s.Store.GetProviderKey(r.Context(), authCtx.TenantID, scope, provider)
	sealedKey := ""
	if existing != nil {
		sealedKey = existing.SealedAPIKey
	}
	if body.APIKey != nil {
		k := strings.TrimSpace(*body.APIKey)
		if k == "" {
			sealedKey = ""
		} else {
			sealed, err := crypto.SealSecretBound(k, s.Vault, authCtx.TenantID)
			if err != nil {
				apierr.WriteJSON(w, err)
				return
			}
			sealedKey = sealed
		}
	}

	sealedHdrs := make(map[string]string)
	if body.Headers != nil {
		for k, v := range body.Headers {
			sv, err := crypto.SealSecretBound(v, s.Vault, authCtx.TenantID)
			if err != nil {
				apierr.WriteJSON(w, err)
				return
			}
			sealedHdrs[k] = sv
		}
	} else if existing != nil && existing.SealedHeadersJSON != "" {
		_ = json.Unmarshal([]byte(existing.SealedHeadersJSON), &sealedHdrs)
	}

	aliasesJSON := "{}"
	if body.ModelAliases != nil {
		b, _ := json.Marshal(body.ModelAliases)
		aliasesJSON = string(b)
	} else if existing != nil && existing.ModelAliasesJSON != "" {
		aliasesJSON = existing.ModelAliasesJSON
	}
	modelsJSON := "{}"
	if body.Models != nil {
		b, _ := json.Marshal(body.Models)
		modelsJSON = string(b)
	} else if existing != nil && existing.ModelsJSON != "" {
		modelsJSON = existing.ModelsJSON
	}

	baseURL := ""
	if body.BaseURL != nil {
		baseURL = strings.TrimSpace(*body.BaseURL)
	} else if existing != nil {
		baseURL = existing.BaseURL
	}
	if baseURL != "" {
		if err := netguard.ValidateProviderBaseURL(r.Context(), baseURL, netguard.Options{
			AllowLoopback: s.Cfg.AllowLoopbackURLs,
			RequireHTTPS:  !s.Cfg.AllowLoopbackURLs,
		}); err != nil {
			apierr.WriteJSON(w, apierr.New("invalid_request", fmt.Sprintf("Invalid provider baseUrl: %v", err)))
			return
		}
	}
	apiStyle := ""
	if body.APIStyle != nil {
		apiStyle = strings.TrimSpace(*body.APIStyle)
	} else if existing != nil {
		apiStyle = existing.APIStyle
	}
	hdrsBytes, _ := json.Marshal(sealedHdrs)

	params := store.UpsertProviderKeyParams{
		TenantID:          authCtx.TenantID,
		Scope:             scope,
		Provider:          provider,
		SealedAPIKey:      sealedKey,
		BaseURL:           baseURL,
		ModelAliasesJSON:  aliasesJSON,
		SealedHeadersJSON: string(hdrsBytes),
		APIStyle:          apiStyle,
		ModelsJSON:        modelsJSON,
		UpdatedAt:         time.Now().UnixMilli(),
	}
	if err := s.Store.UpsertProviderKey(r.Context(), params); err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	row, _ := s.Store.GetProviderKey(r.Context(), authCtx.TenantID, scope, provider)
	if row == nil {
		row = &store.ProviderKeyRow{
			TenantID: params.TenantID, Scope: params.Scope, Provider: params.Provider,
			SealedAPIKey: params.SealedAPIKey, BaseURL: params.BaseURL,
			ModelAliasesJSON: params.ModelAliasesJSON, SealedHeadersJSON: params.SealedHeadersJSON,
			APIStyle: params.APIStyle, ModelsJSON: params.ModelsJSON, UpdatedAt: params.UpdatedAt,
		}
	}
	writeJSON(w, http.StatusOK, rowToProviderView(*row))
}

func (s *Server) handleGetProvider(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "credential:read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	provider := strings.ToLower(strings.TrimSpace(r.PathValue("provider")))
	scope := providerScopeFromReq(r)
	row, err := s.Store.GetProviderKey(r.Context(), authCtx.TenantID, scope, provider)
	if err != nil {
		writeStoreErr(w, err, "not_found", "Provider key not found")
		return
	}
	writeJSON(w, http.StatusOK, rowToProviderView(*row))
}

func (s *Server) handleListProviders(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "credential:read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	scope := providerScopeFromReq(r)
	rows, err := s.Store.ListProviderKeys(r.Context(), authCtx.TenantID, scope)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	views := make([]model.ProviderView, 0, len(rows))
	for _, row := range rows {
		views = append(views, rowToProviderView(row))
	}
	writeJSON(w, http.StatusOK, map[string]any{"providers": views, "scope": scope})
}

func (s *Server) handleDeleteProvider(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "credential:write"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	provider := strings.ToLower(strings.TrimSpace(r.PathValue("provider")))
	scope := providerScopeFromReq(r)
	if err := s.Store.DeleteProviderKey(r.Context(), authCtx.TenantID, scope, provider); err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

func (s *Server) handleDeleteKeyScope(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "credential:write"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	scope := r.PathValue("scope")
	if err := s.Store.DeleteKeyScope(r.Context(), authCtx.TenantID, scope); err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "scope": scope})
}

func (s *Server) handleListModels(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "models:read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	q := r.URL.Query()
	scope := strings.TrimSpace(q.Get("keyScope"))
	if scope == "" {
		scope = "default"
	}
	configured := map[string]bool{}
	if rows, err := s.Store.ListProviderKeys(r.Context(), authCtx.TenantID, scope); err == nil {
		for _, row := range rows {
			configured[strings.ToLower(row.Provider)] = true
		}
	}
	availOnly := q.Get("availableOnly") == "true" || q.Get("available") == "true"
	var reasoningFilter *bool
	if rs := q.Get("reasoning"); rs != "" {
		if b, err := strconv.ParseBool(rs); err == nil {
			reasoningFilter = &b
		}
	}
	queryStr := q.Get("q")
	if queryStr == "" {
		queryStr = q.Get("query")
	}
	models := llm.ListCatalog(
		configured,
		s.Cfg.OpenRouterAPIKey != "",
		s.Cfg.OpenAIAPIKey != "",
		q.Get("provider"),
		queryStr,
		reasoningFilter,
		availOnly,
	)
	writeJSON(w, http.StatusOK, map[string]any{"models": models})
}

func (s *Server) handleAdminAddCredits(w http.ResponseWriter, r *http.Request) {
	if err := s.requireAdmin(r); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body struct {
		TenantID  string  `json:"tenantId"`
		AmountUSD float64 `json:"amountUsd"`
		RefID     string  `json:"refId"`
		Kind      string  `json:"kind"`
		Note      string  `json:"note"`
	}
	if err := s.readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if strings.TrimSpace(body.TenantID) == "" {
		apierr.WriteJSON(w, apierr.New("missing_tenant", "`tenantId` is required"))
		return
	}
	if body.AmountUSD <= 0 {
		apierr.WriteJSON(w, apierr.New("invalid_amount", "`amountUsd` must be positive"))
		return
	}
	refID := strings.TrimSpace(body.RefID)
	if refID == "" {
		refID = crypto.RandomID("crd", 8)
	}
	bal, applied, err := s.Store.AddCredits(r.Context(), body.TenantID, body.AmountUSD, refID, body.Kind, body.Note, time.Now().UnixMilli())
	if err != nil {
		writeStoreErr(w, err, "tenant_not_found", "Tenant not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"tenantId":   body.TenantID,
		"balanceUsd": bal,
		"applied":    applied,
		"refId":      refID,
	})
}

func (s *Server) handleGetBilling(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "billing:read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	ten, err := s.Store.GetTenant(r.Context(), authCtx.TenantID)
	if err != nil {
		writeStoreErr(w, err, "tenant_not_found", "Tenant not found")
		return
	}
	monthSpend, _ := s.Store.GetMonthSpendUSD(r.Context(), ten.ID, time.Now().UnixMilli())
	ledger, _ := s.Store.ListLedger(r.Context(), ten.ID, 50)
	writeJSON(w, http.StatusOK, map[string]any{
		"tenantId":           ten.ID,
		"billingMode":        ten.BillingMode,
		"balanceUsd":         ten.BalanceUSD,
		"starterCreditUsd":   ten.StarterCreditUSD,
		"starterCreditModel": ten.StarterModel,
		"infraCreditUsd":     ten.InfraCreditUSD,
		"monthlyCapUsd":      ten.MonthlyCapUSD,
		"hardMonthlyCap":     ten.HardMonthlyCap,
		"monthSpendUsd":      monthSpend,
		"ledger":             ledger,
	})
}
