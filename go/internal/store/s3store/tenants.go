package s3store

import (
	"context"
	"errors"
	"strings"

	"github.com/qaml-ai/run/go/internal/auth"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

type tenantProfileDoc struct {
	Tenant    model.Tenant `json:"tenant"`
	Suspended bool         `json:"suspended"`
}

type apiKeyDoc struct {
	Record model.APIKeyRecord `json:"record"`
	Hash   string             `json:"keyHash"`
}

type keyIDIndexDoc struct {
	Hash string `json:"keyHash"`
}

type agentTokenLookupDoc struct {
	AgentID   string `json:"agentId"`
	TenantID  string `json:"tenantId"`
	TokenHash string `json:"tokenHash"`
	Deleting  bool   `json:"deleting"`
}

func tenantProfileKey(tid string) string      { return "tenants/" + tid + "/profile.json" }
func tenantKeyByHashKey(tid, h string) string { return "tenants/" + tid + "/keys/" + h + ".json" }
func tenantKeyIDIndexKey(tid, id string) string {
	return "tenants/" + tid + "/key_ids/" + urlSafe(id) + ".json"
}
func providerObjKey(tid, scope, provider string) string {
	return "tenants/" + tid + "/providers/" + urlSafe(scope) + "/" + urlSafe(provider) + ".json"
}
func definitionObjKey(tid, slug string) string {
	return "tenants/" + tid + "/definitions/" + urlSafe(slug) + ".json"
}
func environmentObjKey(tid, id string) string {
	return "tenants/" + tid + "/environments/" + urlSafe(id) + ".json"
}

func (s *Store) VerifyAPIKey(ctx context.Context, tenantID, keyHash string) (*auth.VerifiedAPIKey, error) {
	prof, _, err := getJSON[tenantProfileDoc](ctx, s.blobs, tenantProfileKey(tenantID))
	if errors.Is(err, store.ErrObjectNotFound) || err != nil || prof.Suspended {
		return nil, nil
	}
	kd, _, err := getJSON[apiKeyDoc](ctx, s.blobs, tenantKeyByHashKey(tenantID, keyHash))
	if errors.Is(err, store.ErrObjectNotFound) || err != nil {
		return nil, nil
	}
	return &auth.VerifiedAPIKey{
		KeyID:              kd.Record.ID,
		TenantID:           tenantID,
		Scopes:             kd.Record.Scopes,
		MemberGrant:        kd.Record.MemberGrant,
		AccountID:          kd.Record.AccountID,
		CreatedByAccountID: kd.Record.CreatedByAccountID,
	}, nil
}

func (s *Store) VerifyAgentToken(ctx context.Context, tenantID, agentID, tokenHash string) (*auth.VerifiedAgentToken, error) {
	prof, _, err := getJSON[tenantProfileDoc](ctx, s.blobs, tenantProfileKey(tenantID))
	if errors.Is(err, store.ErrObjectNotFound) || err != nil || prof.Suspended {
		return nil, nil
	}
	ag, _, err := getJSON[agentConfigDoc](ctx, s.blobs, agentConfigKey(agentID))
	if errors.Is(err, store.ErrObjectNotFound) || err != nil {
		return nil, nil
	}
	if ag.TenantID != tenantID || ag.Deleting || !crypto.ConstantTimeEqual(ag.TokenHash, tokenHash) {
		return nil, nil
	}
	return &auth.VerifiedAgentToken{TenantID: ag.TenantID, AgentID: ag.ID}, nil
}

func (s *Store) VerifyRepoToken(_ context.Context, _, _ string) (*auth.VerifiedRepoToken, error) {
	// Implemented in M4 alongside camelFS repos.
	return nil, nil
}

func (s *Store) CreateTenant(ctx context.Context, p store.CreateTenantParams) (*model.Tenant, error) {
	if p.Tier == "" {
		p.Tier = "pro"
	}
	if p.BillingMode == "" {
		p.BillingMode = "prepaid"
	}
	if p.MonthlyCapUSD <= 0 {
		p.MonthlyCapUSD = 1000
	}
	if p.ConcurrencyLimit <= 0 {
		p.ConcurrencyLimit = 250
	}
	if p.RateLimitRPM <= 0 {
		p.RateLimitRPM = 6000
	}
	if p.KeyName == "" {
		p.KeyName = "default"
	}

	ten := model.Tenant{
		ID:               p.TenantID,
		Name:             p.Name,
		Tier:             p.Tier,
		BillingMode:      p.BillingMode,
		BalanceUSD:       model.RoundUSD(p.InitialCredits),
		StarterCreditUSD: model.RoundUSD(p.StarterCreditUSD),
		StarterModel:     "azure/gpt-6-luna",
		InfraCreditUSD:   model.RoundUSD(p.InfraCreditUSD),
		MonthlyCapUSD:    model.RoundUSD(p.MonthlyCapUSD),
		ConcurrencyLimit: p.ConcurrencyLimit,
		RateLimitRPM:     p.RateLimitRPM,
		CreatedAt:        p.Now,
	}

	if _, err := putJSONIfNotExists(ctx, s.blobs, tenantProfileKey(p.TenantID), tenantProfileDoc{Tenant: ten}); err != nil {
		if errors.Is(err, store.ErrPreconditionFailed) {
			return nil, store.ErrConflict
		}
		return nil, err
	}

	// Initialize authoritative billing ledger CAS head.
	lh := ledgerHeadDoc{
		TenantID:         p.TenantID,
		BalanceUSD:       ten.BalanceUSD,
		StarterCreditUSD: ten.StarterCreditUSD,
		StarterModel:     ten.StarterModel,
		BillingMode:      ten.BillingMode,
		InfraCreditUSD:   ten.InfraCreditUSD,
		MonthSpend:       map[string]float64{},
		RecentRefIDs:     []string{},
		RecentEntries:    []model.LedgerEntry{},
	}
	if p.InitialCredits > 0 {
		lh.RecentEntries = append(lh.RecentEntries, model.LedgerEntry{
			ID:        crypto.RandomID("led", 8),
			RefID:     "initial_grant",
			AmountUSD: model.RoundUSD(p.InitialCredits),
			Kind:      "grant",
			Note:      "Initial tenant credits",
			CreatedAt: p.Now,
		})
		lh.RecentRefIDs = append(lh.RecentRefIDs, "initial_grant")
	}
	if _, err := putJSON(ctx, s.blobs, ledgerHeadKey(p.TenantID), lh); err != nil {
		return nil, err
	}

	keyRec := model.APIKeyRecord{
		ID:        p.KeyID,
		TenantID:  p.TenantID,
		Name:      p.KeyName,
		Prefix:    p.KeyPrefix,
		KeyHash:   p.KeyHash,
		Scopes:    []string{"*"},
		CreatedAt: p.Now,
	}
	if err := s.CreateAPIKey(ctx, keyRec); err != nil {
		return nil, err
	}
	return s.GetTenant(ctx, p.TenantID)
}

func (s *Store) GetTenant(ctx context.Context, tenantID string) (*model.Tenant, error) {
	prof, _, err := getJSON[tenantProfileDoc](ctx, s.blobs, tenantProfileKey(tenantID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	// Merge authoritative CAS ledger balance & starter credit so readers never see stale copies.
	if lh, _, lErr := getJSON[ledgerHeadDoc](ctx, s.blobs, ledgerHeadKey(tenantID)); lErr == nil {
		prof.Tenant.BalanceUSD = model.RoundUSD(lh.BalanceUSD)
		prof.Tenant.StarterCreditUSD = model.RoundUSD(lh.StarterCreditUSD)
	}
	return &prof.Tenant, nil
}

func (s *Store) UpdateTenantSettings(ctx context.Context, tenantID string, patch store.TenantSettingsPatch) (*model.Tenant, error) {
	prof, err := casJSON[tenantProfileDoc](ctx, s.blobs, tenantProfileKey(tenantID), nil, func(doc *tenantProfileDoc) error {
		if patch.HasDefaultModel {
			doc.Tenant.DefaultModel = patch.DefaultModel
		}
		if patch.HasSetupState {
			doc.Tenant.SetupState = patch.SetupState
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if lh, _, lErr := getJSON[ledgerHeadDoc](ctx, s.blobs, ledgerHeadKey(tenantID)); lErr == nil {
		prof.Tenant.BalanceUSD = model.RoundUSD(lh.BalanceUSD)
		prof.Tenant.StarterCreditUSD = model.RoundUSD(lh.StarterCreditUSD)
	}
	return &prof.Tenant, nil
}

func (s *Store) MarkFirstAPIKeyRun(ctx context.Context, tenantID string, now int64) error {
	_, err := casJSON[tenantProfileDoc](ctx, s.blobs, tenantProfileKey(tenantID), nil, func(doc *tenantProfileDoc) error {
		if doc.Tenant.FirstAPIKeyRunAt == nil {
			v := now
			doc.Tenant.FirstAPIKeyRunAt = &v
		}
		return nil
	})
	if errors.Is(err, store.ErrNotFound) {
		return nil
	}
	return err
}

func (s *Store) CreateAPIKey(ctx context.Context, rec model.APIKeyRecord) error {
	if _, err := putJSON(ctx, s.blobs, tenantKeyByHashKey(rec.TenantID, rec.KeyHash), apiKeyDoc{
		Record: rec,
		Hash:   rec.KeyHash,
	}); err != nil {
		return err
	}
	_, err := putJSON(ctx, s.blobs, tenantKeyIDIndexKey(rec.TenantID, rec.ID), keyIDIndexDoc{Hash: rec.KeyHash})
	return err
}

func (s *Store) ListAPIKeys(ctx context.Context, tenantID string) ([]model.APIKeyRecord, error) {
	metas, err := s.blobs.List(ctx, "tenants/"+tenantID+"/keys/", "", 500)
	if err != nil {
		return nil, err
	}
	out := make([]model.APIKeyRecord, 0, len(metas))
	for _, m := range metas {
		kd, _, gErr := getJSON[apiKeyDoc](ctx, s.blobs, m.Key)
		if gErr == nil {
			r := kd.Record
			r.TenantID = tenantID
			r.KeyHash = kd.Hash
			out = append(out, r)
		}
	}
	return out, nil
}

func (s *Store) DeleteAPIKey(ctx context.Context, tenantID, keyID string) (bool, error) {
	idxKey := tenantKeyIDIndexKey(tenantID, keyID)
	idx, _, err := getJSON[keyIDIndexDoc](ctx, s.blobs, idxKey)
	if errors.Is(err, store.ErrObjectNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	_ = s.blobs.Delete(ctx, tenantKeyByHashKey(tenantID, idx.Hash))
	_ = s.blobs.Delete(ctx, idxKey)
	return true, nil
}

func (s *Store) UpsertProviderKey(ctx context.Context, p store.UpsertProviderKeyParams) error {
	row := store.ProviderKeyRow(p)
	_, err := putJSON(ctx, s.blobs, providerObjKey(p.TenantID, p.Scope, p.Provider), row)
	return err
}

func (s *Store) GetProviderKey(ctx context.Context, tenantID, scope, provider string) (*store.ProviderKeyRow, error) {
	row, _, err := getJSON[store.ProviderKeyRow](ctx, s.blobs, providerObjKey(tenantID, scope, provider))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &row, nil
}

func (s *Store) ListProviderKeys(ctx context.Context, tenantID, scope string) ([]store.ProviderKeyRow, error) {
	prefix := "tenants/" + tenantID + "/providers/" + urlSafe(scope) + "/"
	metas, err := s.blobs.List(ctx, prefix, "", 200)
	if err != nil {
		return nil, err
	}
	out := make([]store.ProviderKeyRow, 0, len(metas))
	for _, m := range metas {
		row, _, gErr := getJSON[store.ProviderKeyRow](ctx, s.blobs, m.Key)
		if gErr == nil {
			out = append(out, row)
		}
	}
	return out, nil
}

func (s *Store) DeleteProviderKey(ctx context.Context, tenantID, scope, provider string) error {
	return s.blobs.Delete(ctx, providerObjKey(tenantID, scope, provider))
}

func (s *Store) DeleteKeyScope(ctx context.Context, tenantID, scope string) error {
	prefix := "tenants/" + tenantID + "/providers/" + urlSafe(scope) + "/"
	metas, err := s.blobs.List(ctx, prefix, "", 500)
	if err != nil {
		return err
	}
	for _, m := range metas {
		_ = s.blobs.Delete(ctx, m.Key)
	}
	return nil
}

func (s *Store) UpsertDefinition(ctx context.Context, def model.DefinitionConfig, createOnly bool) (*model.DefinitionConfig, bool, error) {
	key := definitionObjKey(def.TenantID, def.Slug)
	if createOnly {
		if _, err := putJSONIfNotExists(ctx, s.blobs, key, def); err != nil {
			if errors.Is(err, store.ErrPreconditionFailed) {
				return nil, false, store.ErrConflict
			}
			return nil, false, err
		}
		return &def, true, nil
	}

	var created bool
	res, err := casJSON[model.DefinitionConfig](ctx, s.blobs, key, func() *model.DefinitionConfig {
		created = true
		cp := def
		return &cp
	}, func(doc *model.DefinitionConfig) error {
		if doc.CreatedAt > 0 && !created {
			origCreated := doc.CreatedAt
			*doc = def
			doc.CreatedAt = origCreated
		} else {
			*doc = def
		}
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	return &res, created, nil
}

func (s *Store) GetDefinition(ctx context.Context, tenantID, slug string) (*model.DefinitionConfig, error) {
	def, _, err := getJSON[model.DefinitionConfig](ctx, s.blobs, definitionObjKey(tenantID, slug))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	def.TenantID = tenantID
	return &def, nil
}

func (s *Store) ListDefinitions(ctx context.Context, tenantID string) ([]model.DefinitionConfig, error) {
	metas, err := s.blobs.List(ctx, "tenants/"+tenantID+"/definitions/", "", 500)
	if err != nil {
		return nil, err
	}
	out := make([]model.DefinitionConfig, 0, len(metas))
	for _, m := range metas {
		def, _, gErr := getJSON[model.DefinitionConfig](ctx, s.blobs, m.Key)
		if gErr == nil {
			def.TenantID = tenantID
			out = append(out, def)
		}
	}
	return out, nil
}

func (s *Store) DeleteDefinition(ctx context.Context, tenantID, slug string) (bool, error) {
	key := definitionObjKey(tenantID, slug)
	if _, err := s.blobs.Head(ctx, key); errors.Is(err, store.ErrObjectNotFound) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	return true, s.blobs.Delete(ctx, key)
}

func (s *Store) CreateEnvironment(ctx context.Context, env model.EnvironmentRecord) (*model.EnvironmentRecord, error) {
	if _, err := putJSON(ctx, s.blobs, environmentObjKey(env.TenantID, env.ID), env); err != nil {
		return nil, err
	}
	return &env, nil
}

func (s *Store) GetEnvironment(ctx context.Context, tenantID, id string) (*model.EnvironmentRecord, error) {
	env, _, err := getJSON[model.EnvironmentRecord](ctx, s.blobs, environmentObjKey(tenantID, id))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &env, nil
}

func (s *Store) ListEnvironments(ctx context.Context, tenantID string) ([]model.EnvironmentRecord, error) {
	metas, err := s.blobs.List(ctx, "tenants/"+tenantID+"/environments/", "", 500)
	if err != nil {
		return nil, err
	}
	out := make([]model.EnvironmentRecord, 0, len(metas))
	for _, m := range metas {
		env, _, gErr := getJSON[model.EnvironmentRecord](ctx, s.blobs, m.Key)
		if gErr == nil {
			out = append(out, env)
		}
	}
	return out, nil
}

func (s *Store) DeleteEnvironment(ctx context.Context, tenantID, id string) (bool, error) {
	key := environmentObjKey(tenantID, id)
	if _, err := s.blobs.Head(ctx, key); errors.Is(err, store.ErrObjectNotFound) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	return true, s.blobs.Delete(ctx, key)
}

func safeLower(s string) string { return strings.ToLower(s) }
