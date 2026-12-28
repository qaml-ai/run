// Package auth handles request credential parsing and scope authorization
// matching v2/worker/src/auth.ts and v2/worker/src/lib/scopes.ts.
package auth

import (
	"context"
	"net/http"
	"slices"
	"strings"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/crypto"
)

// Kind identifies the credential class used on an authenticated request.
type Kind string

const (
	KindAdmin  Kind = "admin"
	KindTenant Kind = "tenant"
	KindOAuth  Kind = "oauth"
	KindAgent  Kind = "agent"
	KindRepo   Kind = "repo"
)

// Context holds the verified caller identity and granted scopes.
type Context struct {
	Kind               Kind
	TenantID           string
	KeyID              string
	AgentID            string
	AgentTokenHash     string
	RepoID             string
	RepoMode           string // "read" | "write"
	Scopes             []string
	MemberGrant        bool
	AccountID          string
	CreatedByAccountID string
}

// VerifiedAPIKey is returned by key verification storage lookups.
type VerifiedAPIKey struct {
	TenantID           string
	KeyID              string
	Scopes             []string
	MemberGrant        bool
	AccountID          string
	CreatedByAccountID string
}

// VerifiedAgentToken is returned by agent token verification storage lookups.
type VerifiedAgentToken struct {
	TenantID string
	AgentID  string
}

// VerifiedRepoToken is returned by repo token verification storage lookups.
type VerifiedRepoToken struct {
	ID       string
	TenantID string
	RepoID   string
	Mode     string
}

// Verifier looks up hashed tokens in persistent storage.
type Verifier interface {
	VerifyAPIKey(ctx context.Context, tenantID, keyHash string) (*VerifiedAPIKey, error)
	VerifyAgentToken(ctx context.Context, tenantID, agentID, tokenHash string) (*VerifiedAgentToken, error)
	VerifyRepoToken(ctx context.Context, tenantID, tokenHash string) (*VerifiedRepoToken, error)
}

var (
	memberWithheld = map[string]bool{
		"admin":            true,
		"billing:write":    true,
		"team:write":       true,
		"credential:read":  true,
		"credential:write": true,
		"credential:*":     true,
	}
	memberUnmintable = map[string]bool{
		"*":                true,
		"admin":            true,
		"billing:write":    true,
		"team:write":       true,
		"billing:*":        true,
		"team:*":           true,
		"credential:read":  true,
		"credential:write": true,
		"credential:*":     true,
	}
	reservedKeyNames = map[string]bool{
		"console-session":    true,
		"console-member":     true,
		"scan-login-session": true,
	}
)

// IsReservedKeyName reports whether name is reserved for console sign-in keys.
func IsReservedKeyName(name string) bool {
	return reservedKeyNames[name]
}

// ScopeGrants evaluates whether held scopes satisfy target, matching scopes.ts.
func ScopeGrants(held []string, target string, memberGrant bool) bool {
	if slices.Contains(held, "*") {
		return true
	}
	if memberGrant && slices.Contains(held, "member") && !memberWithheld[target] {
		return true
	}
	if target == "*" {
		return false
	}
	if slices.Contains(held, target) {
		return true
	}
	if colon := strings.IndexByte(target, ':'); colon > 0 {
		prefix := target[:colon]
		if slices.Contains(held, prefix+":*") {
			return true
		}
		if prefix == "agent" && slices.Contains(held, "agents") {
			return true
		}
	}
	return false
}

// HasScope checks if auth satisfies any scope in required.
func HasScope(auth Context, required ...string) bool {
	if auth.Kind == KindAdmin {
		return true
	}
	for _, req := range required {
		if ScopeGrants(auth.Scopes, req, auth.MemberGrant) {
			return true
		}
	}
	return false
}

// AssertScope returns 403 forbidden if auth lacks every scope in required.
func AssertScope(auth Context, required ...string) error {
	if HasScope(auth, required...) {
		return nil
	}
	return apierr.New("forbidden", "Missing required scope: "+strings.Join(required, " or "))
}

// CanReceiveAgentToken checks whether caller holds agent:run, agent:read, and agent:input.
func CanReceiveAgentToken(auth Context) bool {
	return HasScope(auth, "agent:run") && HasScope(auth, "agent:read") && HasScope(auth, "agent:input")
}

// AssertTenantScope checks tenant-management access and scope permissions.
func AssertTenantScope(auth Context, disallowOAuth bool, required ...string) error {
	if auth.Kind == KindAgent {
		return apierr.New("forbidden", "Agent-scoped tokens cannot access tenant management routes")
	}
	if auth.Kind == KindRepo {
		return apierr.New("forbidden", "Repository-scoped tokens cannot access this endpoint")
	}
	if disallowOAuth && auth.Kind == KindOAuth {
		return apierr.New("forbidden", "OAuth tokens cannot access this endpoint")
	}
	if len(required) == 0 {
		required = []string{"*"}
	}
	return AssertScope(auth, required...)
}

// AssertAgentAccess checks single-agent token restrictions and scope permissions.
func AssertAgentAccess(auth Context, targetAgentID, operation string) error {
	if auth.Kind == KindRepo {
		return apierr.New("forbidden", "Repository-scoped tokens cannot access agent endpoints")
	}
	if auth.Kind == KindAgent {
		if auth.AgentID != targetAgentID {
			return apierr.New("forbidden", "Agent token is scoped to a different agent")
		}
		if operation == "admin" {
			return apierr.New("forbidden", "Agent token cannot modify configuration or delete agents")
		}
	}
	return AssertScope(auth, "agent:"+operation)
}

// AssertCanMintScopes enforces scope-escalation rules for POST /v2/tokens.
func AssertCanMintScopes(auth Context, requested []string) error {
	if auth.Kind == KindAdmin {
		return nil
	}
	if auth.Kind == KindAgent || auth.Kind == KindOAuth || auth.Kind == KindRepo {
		return apierr.New("forbidden", "Only tenant API keys can mint API tokens")
	}
	if err := AssertScope(auth, "tokens:write", "admin"); err != nil {
		return apierr.New("forbidden", "Missing required scope to mint API tokens")
	}
	if slices.Contains(auth.Scopes, "*") {
		return nil
	}
	for _, req := range requested {
		if auth.MemberGrant && slices.Contains(auth.Scopes, "member") {
			if memberUnmintable[req] {
				return apierr.New("forbidden", "Members cannot mint scope '"+req+"'")
			}
			continue
		}
		if req == "*" {
			return apierr.New("forbidden", "Scoped API keys cannot mint wildcard (*) tokens")
		}
		if strings.HasSuffix(req, ":*") {
			prefix := strings.TrimSuffix(req, ":*")
			allowed := slices.Contains(auth.Scopes, req) || (prefix == "agent" && slices.Contains(auth.Scopes, "agents"))
			if !allowed {
				return apierr.New("forbidden", "Cannot mint scope '"+req+"' that is not granted to the caller")
			}
			continue
		}
		if !ScopeGrants(auth.Scopes, req, auth.MemberGrant) {
			return apierr.New("forbidden", "Cannot mint scope '"+req+"' that is not granted to the caller")
		}
	}
	return nil
}

// VerifyAdminHeader checks X-Admin-Key in constant time.
func VerifyAdminHeader(r *http.Request, adminSecret string) bool {
	if adminSecret == "" {
		return false
	}
	provided := r.Header.Get("X-Admin-Key")
	if provided == "" {
		return false
	}
	return crypto.ConstantTimeEqual(provided, adminSecret)
}

// ParseOptions configures request authentication parsing.
type ParseOptions struct {
	AllowQueryToken bool
	AllowAdmin      bool
	AdminSecret     string
	AdminTenantID   string
}

func extractRawToken(r *http.Request, allowQuery bool) (token, source string, ok bool) {
	if authz := r.Header.Get("Authorization"); authz != "" {
		if len(authz) > 7 && strings.EqualFold(authz[:7], "Bearer ") {
			t := strings.TrimSpace(authz[7:])
			if t != "" {
				return t, "header", true
			}
		}
	}
	if allowQuery {
		if q := strings.TrimSpace(r.URL.Query().Get("token")); q != "" {
			return q, "query", true
		}
	}
	return "", "", false
}

// AuthenticateRequest parses and verifies bearer/admin credentials on r.
func AuthenticateRequest(ctx context.Context, r *http.Request, verifier Verifier, opts ParseOptions) (Context, error) {
	if opts.AllowAdmin && VerifyAdminHeader(r, opts.AdminSecret) {
		tid := strings.TrimSpace(opts.AdminTenantID)
		if tid == "" {
			tid = strings.TrimSpace(r.Header.Get("X-Tenant-Id"))
		}
		return Context{
			Kind:     KindAdmin,
			TenantID: tid,
			Scopes:   []string{"*"},
		}, nil
	}

	raw, source, ok := extractRawToken(r, opts.AllowQueryToken)
	if !ok {
		return Context{}, apierr.New("unauthorized", "Missing Bearer token")
	}
	if source == "query" && strings.HasPrefix(raw, crypto.RepoTokenPrefix) {
		return Context{}, apierr.New("unauthorized", "Repository tokens are not accepted in query parameters")
	}

	tokenHash := crypto.SHA256Hex(raw)

	if strings.HasPrefix(raw, "cr_live_") {
		tid, ok := crypto.ParseTenantAPIKeyTenant(raw)
		if !ok {
			return Context{}, apierr.New("unauthorized", "Invalid API key")
		}
		verified, err := verifier.VerifyAPIKey(ctx, tid, tokenHash)
		if err != nil {
			return Context{}, err
		}
		if verified == nil {
			return Context{}, apierr.New("unauthorized", "Invalid API key")
		}
		return Context{
			Kind:               KindTenant,
			TenantID:           verified.TenantID,
			KeyID:              verified.KeyID,
			Scopes:             verified.Scopes,
			MemberGrant:        verified.MemberGrant,
			AccountID:          verified.AccountID,
			CreatedByAccountID: verified.CreatedByAccountID,
		}, nil
	}

	if strings.HasPrefix(raw, "agt_tok_") {
		tid, aid, ok := crypto.ParseAgentTokenIDs(raw)
		if !ok {
			return Context{}, apierr.New("unauthorized", "Invalid agent token")
		}
		verified, err := verifier.VerifyAgentToken(ctx, tid, aid, tokenHash)
		if err != nil {
			return Context{}, err
		}
		if verified == nil {
			return Context{}, apierr.New("unauthorized", "Invalid agent token")
		}
		return Context{
			Kind:           KindAgent,
			TenantID:       verified.TenantID,
			AgentID:        verified.AgentID,
			AgentTokenHash: tokenHash,
			Scopes:         []string{"agent:run", "agent:read", "agent:input"},
		}, nil
	}

	if strings.HasPrefix(raw, crypto.RepoTokenPrefix) {
		tid, ok := crypto.ParseRepoTokenTenant(raw)
		if !ok {
			return Context{}, apierr.New("unauthorized", "Invalid repo token")
		}
		verified, err := verifier.VerifyRepoToken(ctx, tid, tokenHash)
		if err != nil {
			return Context{}, err
		}
		if verified == nil {
			return Context{}, apierr.New("unauthorized", "Invalid, expired, or revoked repo token")
		}
		return Context{
			Kind:     KindRepo,
			TenantID: verified.TenantID,
			KeyID:    verified.ID,
			RepoID:   verified.RepoID,
			RepoMode: verified.Mode,
			Scopes:   []string{},
		}, nil
	}

	return Context{}, apierr.New("unauthorized", "Unrecognized token format")
}
