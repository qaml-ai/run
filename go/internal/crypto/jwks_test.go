package crypto

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/model"
)

func mustEdJWKJSON(t *testing.T, kid string, includePrivate bool) string {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	m := map[string]string{
		"kty": "OKP",
		"crv": "Ed25519",
		"kid": kid,
		"x":   base64.RawURLEncoding.EncodeToString(pub),
	}
	if includePrivate {
		m["d"] = base64.RawURLEncoding.EncodeToString(priv.Seed())
	}
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestToolSignerCallbackTokensAndJWKS(t *testing.T) {
	k1 := mustEdJWKJSON(t, "k1", true)
	k2 := mustEdJWKJSON(t, "k2", true)
	kNextPub := mustEdJWKJSON(t, "knext", false)

	cfg := config.Config{
		ToolIdentityIssuer:        "http://127.0.0.1:8080/v2/",
		ToolIdentityPrivateJWK:    k1,
		ToolIdentityNextPublicJWK: kNextPub,
	}
	signer, err := NewToolSigner(cfg)
	if err != nil {
		t.Fatalf("NewToolSigner: %v", err)
	}
	jwks := signer.JWKS()
	keys := jwks["keys"].([]PublicJWK)
	if len(keys) != 2 || keys[0].Kid != "k1" || keys[1].Kid != "knext" {
		t.Fatalf("unexpected jwks keys: %+v", keys)
	}

	if got := signer.CallbackURL("call 1"); got != "http://127.0.0.1:8080/v2/tool-callbacks/call%201" {
		t.Fatalf("unexpected callback URL: %q", got)
	}

	now := time.Now().UnixMilli()
	tok, err := signer.SignToolCallbackToken("tnt_1", "agt_1", "run_1", "call_1", now+60_000)
	if err != nil {
		t.Fatalf("SignToolCallbackToken: %v", err)
	}
	claims, err := signer.VerifyToolCallbackToken(tok)
	if err != nil {
		t.Fatalf("VerifyToolCallbackToken: %v", err)
	}
	if claims.TenantID != "tnt_1" || claims.AgentID != "agt_1" || claims.RunID != "run_1" || claims.CallID != "call_1" {
		t.Fatalf("unexpected claims: %+v", claims)
	}

	assertInvalidCallback := func(bad string, desc string) {
		t.Helper()
		_, err := signer.VerifyToolCallbackToken(bad)
		var ae *apierr.Error
		if !errors.As(err, &ae) || ae.Status != 401 || ae.Code != "invalid_callback_token" {
			t.Fatalf("%s: expected 401 invalid_callback_token, got %v", desc, err)
		}
	}

	parts := strings.Split(tok, ".")
	// Bad signature
	assertInvalidCallback(parts[0]+"."+parts[1]+".AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "bad sig")
	// Tampered payload
	payloadRaw, _ := base64.RawURLEncoding.DecodeString(parts[1])
	tampered := strings.ReplaceAll(string(payloadRaw), "call_1", "call_2")
	assertInvalidCallback(parts[0]+"."+base64.RawURLEncoding.EncodeToString([]byte(tampered))+"."+parts[2], "tampered payload")
	assertInvalidCallback("not-a-jwt", "malformed")
	assertInvalidCallback("", "empty")

	// Foreign key
	foreignSigner, err := NewToolSigner(config.Config{
		ToolIdentityIssuer:     "http://127.0.0.1:8080/v2",
		ToolIdentityPrivateJWK: k2,
	})
	if err != nil {
		t.Fatal(err)
	}
	foreignTok, err := foreignSigner.SignToolCallbackToken("tnt_1", "agt_1", "run_1", "call_1", now+60_000)
	if err != nil {
		t.Fatal(err)
	}
	assertInvalidCallback(foreignTok, "foreign key")

	// Expired token
	expiredTok, err := signer.SignToolCallbackToken("tnt_1", "agt_1", "run_1", "call_1", now-5_000)
	if err != nil {
		t.Fatal(err)
	}
	assertInvalidCallback(expiredTok, "expired")

	// Tool identity token (different audience) must NOT pass as callback token
	idTok, err := signer.SignToolIdentity(&model.AgentConfig{ID: "agt_1", TenantID: "tnt_1"}, "urn:other", "run_1", "call_1", "api")
	if err != nil {
		t.Fatal(err)
	}
	assertInvalidCallback(idTok, "wrong audience")

	// Dev fallback determinism across restarts
	d1, err := NewToolSigner(config.Config{ToolIdentityIssuer: "http://127.0.0.1:8080/v2", AllowDevVault: true, VaultSecret: "s"})
	if err != nil {
		t.Fatal(err)
	}
	d2, err := NewToolSigner(config.Config{ToolIdentityIssuer: "http://127.0.0.1:8080/v2", AllowDevVault: true, VaultSecret: "s"})
	if err != nil {
		t.Fatal(err)
	}
	dtok, _ := d1.SignToolCallbackToken("tnt_1", "agt_1", "run_1", "call_1", now+60_000)
	if _, err := d2.VerifyToolCallbackToken(dtok); err != nil {
		t.Fatalf("dev fallback keys must match across restarts: %v", err)
	}
}
