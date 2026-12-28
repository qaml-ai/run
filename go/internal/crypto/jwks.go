package crypto

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/url"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/model"
)

// ToolCallbackAudience is the JWT audience required for async tool callback tokens.
const ToolCallbackAudience = "camelrun:tool-callback"

// PublicJWK represents a published Ed25519 OKP public key in JWKS format.
type PublicJWK struct {
	Kty string `json:"kty"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Kid string `json:"kid"`
	Alg string `json:"alg"`
	Use string `json:"use"`
}

// ToolCallbackClaims holds verified claims from a signed async tool callback bearer token.
type ToolCallbackClaims struct {
	TenantID string
	AgentID  string
	RunID    string
	CallID   string
}

type privateEdJWK struct {
	Kty string `json:"kty"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	D   string `json:"d"`
	Kid string `json:"kid"`
}

// ToolSigner signs and verifies EdDSA (Ed25519) tool identity and callback tokens,
// publishing active + optional next/previous rotation public keys via JWKS.
type ToolSigner struct {
	Issuer     string
	Kid        string
	PrivateKey ed25519.PrivateKey
	Published  []PublicJWK
	pubByKid   map[string]ed25519.PublicKey
	nowFn      func() time.Time
}

// NewToolSigner builds a ToolSigner from cfg. When ToolIdentityPrivateJWK is unset and
// AllowDevVault is true, it deterministically derives an Ed25519 keypair from VaultSecret
// so restarted dev workers keep identical signing/verification keys.
func NewToolSigner(cfg config.Config) (*ToolSigner, error) {
	issuer := strings.TrimRight(strings.TrimSpace(cfg.ToolIdentityIssuer), "/")
	if issuer == "" {
		return nil, apierr.New("tool_identity_unavailable", "TOOL_IDENTITY_ISSUER is not configured")
	}

	var priv ed25519.PrivateKey
	var pub ed25519.PublicKey
	var kid string

	rawPriv := strings.TrimSpace(cfg.ToolIdentityPrivateJWK)
	if rawPriv == "" {
		if !cfg.AllowDevVault {
			return nil, apierr.New("tool_identity_unavailable", "Runtime tool identity is not configured")
		}
		vaultSeed := strings.TrimSpace(cfg.VaultSecret)
		if vaultSeed == "" {
			vaultSeed = DevVaultSecret
		}
		seed := sha256.Sum256([]byte("camelrun-dev-tool-identity:" + vaultSeed))
		priv = ed25519.NewKeyFromSeed(seed[:])
		pub = priv.Public().(ed25519.PublicKey)
		kid = "dev-ed25519-1"
	} else {
		var parsed privateEdJWK
		if err := json.Unmarshal([]byte(rawPriv), &parsed); err != nil {
			return nil, apierr.New("tool_identity_unavailable", "Invalid runtime tool signing key")
		}
		if parsed.Kty != "OKP" || parsed.Crv != "Ed25519" || parsed.Kid == "" || parsed.X == "" || parsed.D == "" {
			return nil, apierr.New("tool_identity_unavailable", "Invalid runtime tool signing key")
		}
		seedBytes, err := base64.RawURLEncoding.DecodeString(parsed.D)
		if err != nil || len(seedBytes) != ed25519.SeedSize {
			return nil, apierr.New("tool_identity_unavailable", "Invalid runtime tool signing key seed")
		}
		xBytes, err := base64.RawURLEncoding.DecodeString(parsed.X)
		if err != nil || len(xBytes) != ed25519.PublicKeySize {
			return nil, apierr.New("tool_identity_unavailable", "Invalid runtime tool public key")
		}
		priv = ed25519.NewKeyFromSeed(seedBytes)
		derivedPub := priv.Public().(ed25519.PublicKey)
		if string(derivedPub) != string(xBytes) {
			return nil, apierr.New("tool_identity_unavailable", "Runtime tool key x/d mismatch")
		}
		pub = derivedPub
		kid = parsed.Kid
	}

	activePub := PublicJWK{
		Kty: "OKP",
		Crv: "Ed25519",
		X:   base64.RawURLEncoding.EncodeToString(pub),
		Kid: kid,
		Alg: "EdDSA",
		Use: "sig",
	}
	published := []PublicJWK{activePub}
	pubByKid := map[string]ed25519.PublicKey{kid: pub}

	for _, slot := range []string{cfg.ToolIdentityNextPublicJWK, cfg.ToolIdentityPrevPublicJWK} {
		slot = strings.TrimSpace(slot)
		if slot == "" {
			continue
		}
		var parsed privateEdJWK
		if err := json.Unmarshal([]byte(slot), &parsed); err != nil {
			return nil, apierr.New("tool_identity_unavailable", "Invalid rotation public JWK")
		}
		if parsed.Kty != "OKP" || parsed.Crv != "Ed25519" || parsed.Kid == "" || parsed.X == "" || parsed.D != "" {
			return nil, apierr.New("tool_identity_unavailable", "Rotation JWK must be a public Ed25519 key without private field d")
		}
		xBytes, err := base64.RawURLEncoding.DecodeString(parsed.X)
		if err != nil || len(xBytes) != ed25519.PublicKeySize {
			return nil, apierr.New("tool_identity_unavailable", "Invalid rotation JWK x bytes")
		}
		if existing, exists := pubByKid[parsed.Kid]; exists {
			if string(existing) != string(xBytes) {
				return nil, apierr.New("tool_identity_unavailable", "Duplicate kid with different key material")
			}
			continue
		}
		pubByKid[parsed.Kid] = ed25519.PublicKey(xBytes)
		published = append(published, PublicJWK{
			Kty: "OKP",
			Crv: "Ed25519",
			X:   parsed.X,
			Kid: parsed.Kid,
			Alg: "EdDSA",
			Use: "sig",
		})
	}

	return &ToolSigner{
		Issuer:     issuer,
		Kid:        kid,
		PrivateKey: priv,
		Published:  published,
		pubByKid:   pubByKid,
		nowFn:      time.Now,
	}, nil
}

// JWKS returns the public JSON Web Key Set for /v2/.well-known/jwks.json.
func (s *ToolSigner) JWKS() map[string]any {
	keys := make([]PublicJWK, len(s.Published))
	copy(keys, s.Published)
	return map[string]any{"keys": keys}
}

// CallbackURL builds the signed webhook callback destination for callID.
func (s *ToolSigner) CallbackURL(callID string) string {
	return s.Issuer + "/tool-callbacks/" + url.PathEscape(callID)
}

func (s *ToolSigner) signJWT(claims map[string]any) (string, error) {
	hdrBytes, err := json.Marshal(map[string]any{
		"alg": "EdDSA",
		"kid": s.Kid,
		"typ": "JWT",
	})
	if err != nil {
		return "", err
	}
	payloadBytes, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	signingInput := base64.RawURLEncoding.EncodeToString(hdrBytes) + "." + base64.RawURLEncoding.EncodeToString(payloadBytes)
	sig := ed25519.Sign(s.PrivateKey, []byte(signingInput))
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

// SignToolIdentity mints a short-lived EdDSA tool-identity JWT for outbound MCP/tool calls.
func (s *ToolSigner) SignToolIdentity(ag *model.AgentConfig, audience, runID, callID, actor string) (string, error) {
	now := s.nowFn().Unix()
	sub := ag.ID
	if ag.ToolIdentity != nil && ag.ToolIdentity.Subject != "" {
		sub = ag.ToolIdentity.Subject
	}
	claims := map[string]any{
		"iss":    s.Issuer,
		"aud":    audience,
		"sub":    sub,
		"iat":    now,
		"exp":    now + 120,
		"jti":    RandomID("jti", 8),
		"tenant": ag.TenantID,
		"agent":  ag.ID,
	}
	if ag.Definition != nil && *ag.Definition != "" {
		claims["definition"] = *ag.Definition
	}
	if ag.ToolIdentity != nil && len(ag.ToolIdentity.Context) > 0 {
		claims["ctx"] = ag.ToolIdentity.Context
	}
	if runID != "" {
		claims["req"] = runID
	}
	if callID != "" {
		claims["tcid"] = callID
	}
	if actor != "" {
		claims["act"] = actor
	}
	return s.signJWT(claims)
}

// SignToolCallbackToken mints a per-call callback bearer JWT redeemable at POST /v2/tool-callbacks/:callId.
func (s *ToolSigner) SignToolCallbackToken(tenantID, agentID, runID, callID string, expiresAtMs int64) (string, error) {
	now := s.nowFn().Unix()
	exp := expiresAtMs / 1000
	if expiresAtMs%1000 > 0 {
		exp++
	}
	return s.signJWT(map[string]any{
		"iss":    s.Issuer,
		"aud":    ToolCallbackAudience,
		"sub":    agentID,
		"iat":    now,
		"exp":    exp,
		"jti":    "cb:" + callID,
		"tenant": tenantID,
		"agent":  agentID,
		"req":    runID,
		"tcid":   callID,
	})
}

// VerifyToolCallbackToken verifies signature, kid in JWKS, issuer, audience, and expiry.
func (s *ToolSigner) VerifyToolCallbackToken(token string) (*ToolCallbackClaims, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, apierr.New("invalid_callback_token", "The callback token is invalid or has expired")
	}
	hdrRaw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, apierr.New("invalid_callback_token", "The callback token is invalid or has expired")
	}
	var hdr struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}
	if err := json.Unmarshal(hdrRaw, &hdr); err != nil || hdr.Alg != "EdDSA" || hdr.Kid == "" {
		return nil, apierr.New("invalid_callback_token", "The callback token is invalid or has expired")
	}
	pub, ok := s.pubByKid[hdr.Kid]
	if !ok {
		return nil, apierr.New("invalid_callback_token", "The callback token is invalid or has expired")
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return nil, apierr.New("invalid_callback_token", "The callback token is invalid or has expired")
	}
	signingInput := parts[0] + "." + parts[1]
	if !ed25519.Verify(pub, []byte(signingInput), sigBytes) {
		return nil, apierr.New("invalid_callback_token", "The callback token is invalid or has expired")
	}

	payloadRaw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, apierr.New("invalid_callback_token", "The callback token is invalid or has expired")
	}
	var claims struct {
		Iss    string  `json:"iss"`
		Aud    string  `json:"aud"`
		Exp    float64 `json:"exp"`
		Tenant string  `json:"tenant"`
		Agent  string  `json:"agent"`
		Req    string  `json:"req"`
		Tcid   string  `json:"tcid"`
	}
	if err := json.Unmarshal(payloadRaw, &claims); err != nil {
		return nil, apierr.New("invalid_callback_token", "The callback token is invalid or has expired")
	}
	if claims.Iss != s.Issuer || claims.Aud != ToolCallbackAudience {
		return nil, apierr.New("invalid_callback_token", "The callback token is invalid or has expired")
	}
	if int64(claims.Exp) <= s.nowFn().Unix() {
		return nil, apierr.New("invalid_callback_token", "The callback token is invalid or has expired")
	}
	if claims.Tenant == "" || claims.Agent == "" || claims.Req == "" || claims.Tcid == "" {
		return nil, apierr.New("invalid_callback_token", "The callback token is invalid or has expired")
	}
	return &ToolCallbackClaims{
		TenantID: claims.Tenant,
		AgentID:  claims.Agent,
		RunID:    claims.Req,
		CallID:   claims.Tcid,
	}, nil
}
