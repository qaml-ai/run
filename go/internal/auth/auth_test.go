package auth

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/crypto"
)

type stubVerifier struct {
	apiKey    *VerifiedAPIKey
	agentTok  *VerifiedAgentToken
	repoTok   *VerifiedRepoToken
	repoCalls int
}

func (s *stubVerifier) VerifyAPIKey(_ context.Context, _, _ string) (*VerifiedAPIKey, error) {
	return s.apiKey, nil
}

func (s *stubVerifier) VerifyAgentToken(_ context.Context, _, _, _ string) (*VerifiedAgentToken, error) {
	return s.agentTok, nil
}

func (s *stubVerifier) VerifyRepoToken(_ context.Context, _, _ string) (*VerifiedRepoToken, error) {
	s.repoCalls++
	return s.repoTok, nil
}

func assertAPIErrorCode(t *testing.T, err error, code string, status int) {
	t.Helper()
	var ae *apierr.Error
	if !errors.As(err, &ae) {
		t.Fatalf("expected *apierr.Error, got %T (%v)", err, err)
	}
	if ae.Code != code || ae.Status != status {
		t.Fatalf("got (%s, %d), want (%s, %d)", ae.Code, ae.Status, code, status)
	}
}

func TestScopeGrants(t *testing.T) {
	if !ScopeGrants([]string{"*"}, "anything:write", false) {
		t.Fatal("wildcard * should grant all")
	}
	if !ScopeGrants([]string{"agents"}, "agent:run", false) {
		t.Fatal("agents alias should grant agent:run")
	}
	if ScopeGrants([]string{"agents"}, "tokens:write", false) {
		t.Fatal("agents alias must not grant tokens:write")
	}
	if !ScopeGrants([]string{"member"}, "agent:admin", true) {
		t.Fatal("memberGrant should allow agent:admin")
	}
	if ScopeGrants([]string{"member"}, "billing:write", true) {
		t.Fatal("memberGrant must withhold billing:write")
	}
	if ScopeGrants([]string{"member"}, "credential:read", true) {
		t.Fatal("memberGrant must withhold credential:read")
	}
}

func TestAuthenticateRequestAndQueryRepoRejection(t *testing.T) {
	rt := crypto.MintRepoToken("tnt_1")
	v := &stubVerifier{repoTok: &VerifiedRepoToken{ID: rt.ID, TenantID: "tnt_1", RepoID: "repo_1", Mode: "read"}}

	// cr_repo_ in query param must fail 401 before DB lookup even when AllowQueryToken is true.
	req := httptest.NewRequest(http.MethodGet, "/v2/agents/a/events?token="+rt.Token, nil)
	_, err := AuthenticateRequest(context.Background(), req, v, ParseOptions{AllowQueryToken: true})
	assertAPIErrorCode(t, err, "unauthorized", http.StatusUnauthorized)
	if v.repoCalls != 0 {
		t.Fatalf("expected 0 repo DB lookups for query cr_repo_ token, got %d", v.repoCalls)
	}

	// Agent token scoped to single agent and cannot access admin or tenant routes.
	at, _ := crypto.MintAgentToken("tnt_1", "agt_1")
	v.agentTok = &VerifiedAgentToken{TenantID: "tnt_1", AgentID: "agt_1"}
	req2 := httptest.NewRequest(http.MethodPost, "/v2/agents/agt_1/runs", nil)
	req2.Header.Set("Authorization", "Bearer "+at)
	actx, err := AuthenticateRequest(context.Background(), req2, v, ParseOptions{})
	if err != nil {
		t.Fatalf("AuthenticateRequest agent token: %v", err)
	}
	if err := AssertAgentAccess(actx, "agt_1", "run"); err != nil {
		t.Fatalf("agent token should run own agent: %v", err)
	}
	assertAPIErrorCode(t, AssertAgentAccess(actx, "agt_2", "run"), "forbidden", http.StatusForbidden)
	assertAPIErrorCode(t, AssertAgentAccess(actx, "agt_1", "admin"), "forbidden", http.StatusForbidden)
	assertAPIErrorCode(t, AssertTenantScope(actx, false, "*"), "forbidden", http.StatusForbidden)

	// Admin header
	reqAdmin := httptest.NewRequest(http.MethodPost, "/v2/tenants", nil)
	reqAdmin.Header.Set("X-Admin-Key", "adm-secret")
	reqAdmin.Header.Set("X-Tenant-Id", "tnt_9")
	adm, err := AuthenticateRequest(context.Background(), reqAdmin, v, ParseOptions{AllowAdmin: true, AdminSecret: "adm-secret"})
	if err != nil || adm.Kind != KindAdmin || adm.TenantID != "tnt_9" {
		t.Fatalf("admin auth failed: %+v, err=%v", adm, err)
	}
}

func TestAssertCanMintScopes(t *testing.T) {
	memberCtx := Context{Kind: KindTenant, TenantID: "tnt_1", Scopes: []string{"member", "tokens:write"}, MemberGrant: true}
	if err := AssertCanMintScopes(memberCtx, []string{"agent:run", "agent:read"}); err != nil {
		t.Fatalf("member should mint non-privileged scopes: %v", err)
	}
	assertAPIErrorCode(t, AssertCanMintScopes(memberCtx, []string{"*"}), "forbidden", http.StatusForbidden)
	assertAPIErrorCode(t, AssertCanMintScopes(memberCtx, []string{"billing:write"}), "forbidden", http.StatusForbidden)
}
