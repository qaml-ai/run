// Package crypto implements camelRun's ID generation, bearer token minting and
// parsing, AES-256-GCM vault sealing/opening with key rotation, and deterministic
// Anthropic organization/workspace ID derivation.
package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"

	"github.com/qaml-ai/run/go/internal/apierr"
)

const (
	// RepoTokenPrefix is the bearer prefix for single-repo scoped tokens.
	RepoTokenPrefix = "cr_repo_"

	// DevVaultSecret is used only when AllowDevVault is true and VAULT_SECRET is unset.
	DevVaultSecret = "default-dev-vault-secret"

	// organizationNamespace matches v2/worker/src/compat/anthropic/identity.ts.
	organizationNamespace = "6f1d0c52-8a3e-4b7c-9d2e-5a4f3c1b0e97"
)

// RandomID returns "<prefix>_<hex>" using byteLen cryptographically random bytes.
func RandomID(prefix string, byteLen int) string {
	buf := make([]byte, byteLen)
	if _, err := rand.Read(buf); err != nil {
		panic(fmt.Errorf("crypto/rand failed: %w", err))
	}
	return prefix + "_" + hex.EncodeToString(buf)
}

// SHA256Hex returns the lowercase hex SHA-256 digest of s.
func SHA256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// ConstantTimeEqual compares two strings in constant time.
func ConstantTimeEqual(a, b string) bool {
	ba := []byte(a)
	bb := []byte(b)
	return subtle.ConstantTimeCompare(ba, bb) == 1
}

// MintedTenantKey holds a freshly generated tenant API key and its storage metadata.
type MintedTenantKey struct {
	ID      string
	Token   string
	Prefix  string
	KeyHash string
}

// MintTenantAPIKey generates a cr_live_<tenantId>.<12hex>_<secret> token.
func MintTenantAPIKey(tenantID string) MintedTenantKey {
	idBytes := make([]byte, 6)
	secBytes := make([]byte, 18)
	_, _ = rand.Read(idBytes)
	_, _ = rand.Read(secBytes)

	shortID := hex.EncodeToString(idBytes)
	id := "key_" + shortID
	secret := base64.RawURLEncoding.EncodeToString(secBytes)
	token := fmt.Sprintf("cr_live_%s.%s_%s", tenantID, shortID, secret)
	prefix := fmt.Sprintf("cr_live_%s.%s_%s...", tenantID, shortID, secret[:min(4, len(secret))])
	return MintedTenantKey{
		ID:      id,
		Token:   token,
		Prefix:  prefix,
		KeyHash: SHA256Hex(token),
	}
}

// ParseTenantAPIKeyTenant extracts tenantId from cr_live_<tenantId>.<rest>.
func ParseTenantAPIKeyTenant(token string) (string, bool) {
	if !strings.HasPrefix(token, "cr_live_") {
		return "", false
	}
	rest := strings.TrimPrefix(token, "cr_live_")
	dot := strings.IndexByte(rest, '.')
	if dot <= 0 || dot >= len(rest)-1 {
		return "", false
	}
	return rest[:dot], true
}

// MintAgentToken generates an agt_tok_<tenantId>.<agentId>.<secret> token.
func MintAgentToken(tenantID, agentID string) (token string, tokenHash string) {
	secBytes := make([]byte, 18)
	_, _ = rand.Read(secBytes)
	secret := base64.RawURLEncoding.EncodeToString(secBytes)
	token = fmt.Sprintf("agt_tok_%s.%s.%s", tenantID, agentID, secret)
	return token, SHA256Hex(token)
}

// ParseAgentTokenIDs extracts (tenantId, agentId) from agt_tok_<tenantId>.<agentId>.<secret>.
func ParseAgentTokenIDs(token string) (tenantID, agentID string, ok bool) {
	if !strings.HasPrefix(token, "agt_tok_") {
		return "", "", false
	}
	rest := strings.TrimPrefix(token, "agt_tok_")
	firstDot := strings.IndexByte(rest, '.')
	if firstDot <= 0 {
		return "", "", false
	}
	secondDot := strings.IndexByte(rest[firstDot+1:], '.')
	if secondDot <= 0 {
		return "", "", false
	}
	secondDot += firstDot + 1
	if secondDot >= len(rest)-1 {
		return "", "", false
	}
	return rest[:firstDot], rest[firstDot+1 : secondDot], true
}

// MintedRepoToken holds a freshly minted cr_repo_ token and metadata.
type MintedRepoToken struct {
	ID        string
	Token     string
	TokenHash string
}

// MintRepoToken generates a cr_repo_<tenantId>.<16hex>_<secret> token.
func MintRepoToken(tenantID string) MintedRepoToken {
	idBytes := make([]byte, 8)
	secBytes := make([]byte, 24)
	_, _ = rand.Read(idBytes)
	_, _ = rand.Read(secBytes)

	shortID := hex.EncodeToString(idBytes)
	secret := base64.RawURLEncoding.EncodeToString(secBytes)
	token := fmt.Sprintf("%s%s.%s_%s", RepoTokenPrefix, tenantID, shortID, secret)
	return MintedRepoToken{
		ID:        "rtok_" + shortID,
		Token:     token,
		TokenHash: SHA256Hex(token),
	}
}

// ParseRepoTokenTenant extracts tenantId from cr_repo_<tenantId>.<shortId>_<secret>.
func ParseRepoTokenTenant(token string) (string, bool) {
	if !strings.HasPrefix(token, RepoTokenPrefix) {
		return "", false
	}
	rest := strings.TrimPrefix(token, RepoTokenPrefix)
	dot := strings.IndexByte(rest, '.')
	if dot <= 0 {
		return "", false
	}
	after := rest[dot+1:]
	under := strings.IndexByte(after, '_')
	if under <= 0 || under >= len(after)-1 {
		return "", false
	}
	return rest[:dot], true
}

// VaultKeys holds the active vault key ring matching v2/worker/src/crypto.ts.
type VaultKeys struct {
	Current string
	Next    string
	Seal    string // "current" or "next"
}

// NewVaultKeys constructs a VaultKeys ring or returns vault_secret_missing.
func NewVaultKeys(current, next, seal string, allowDev bool) (VaultKeys, error) {
	c := strings.TrimSpace(current)
	if c == "" && allowDev {
		c = DevVaultSecret
	}
	if c == "" {
		return VaultKeys{}, apierr.New("vault_secret_missing", "VAULT_SECRET is not configured")
	}
	n := strings.TrimSpace(next)
	slot := strings.TrimSpace(seal)
	if slot != "next" || n == "" {
		slot = "current"
	}
	return VaultKeys{Current: c, Next: n, Seal: slot}, nil
}

// VaultKeyID returns the 16-hex-char fingerprint for secret, matching crypto.ts:261.
func VaultKeyID(secret string) string {
	return SHA256Hex("camelrun-vault-key-id-v1\x00" + secret)[:16]
}

func (v VaultKeys) sealingSecret() string {
	if v.Seal == "next" && v.Next != "" {
		return v.Next
	}
	return v.Current
}

func (v VaultKeys) configuredKeys() []string {
	if v.Next != "" && v.Next != v.Current {
		return []string{v.Current, v.Next}
	}
	return []string{v.Current}
}

func (v VaultKeys) keyForID(id string) (string, bool) {
	for _, s := range v.configuredKeys() {
		if VaultKeyID(s) == id {
			return s, true
		}
	}
	return "", false
}

func deriveAESGCM(secret string) (cipher.AEAD, error) {
	sum := sha256.Sum256([]byte("camelrun-vault-v2:" + secret))
	blk, err := aes.NewCipher(sum[:])
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(blk)
}

func buildAAD(kid string, aad *string) []byte {
	if kid == "" {
		if aad == nil {
			return nil
		}
		return []byte(*aad)
	}
	if aad == nil {
		return []byte("camelrun-vault-v2\x00" + kid)
	}
	return []byte("camelrun-vault-b2\x00" + kid + "\x00" + *aad)
}

func sealWith(plaintext string, keys VaultKeys, aad *string) (string, error) {
	secret := keys.sealingSecret()
	if secret == "" {
		return "", apierr.New("vault_secret_missing", "VAULT_SECRET is not configured")
	}
	var kid string
	if keys.Seal == "next" && keys.Next != "" {
		kid = VaultKeyID(secret)
	}
	gcm, err := deriveAESGCM(secret)
	if err != nil {
		return "", err
	}
	iv := make([]byte, 12)
	if _, err := rand.Read(iv); err != nil {
		return "", err
	}
	ct := gcm.Seal(nil, iv, []byte(plaintext), buildAAD(kid, aad))
	family := "v"
	if aad != nil {
		family = "b"
	}
	ver := "1"
	if kid != "" {
		ver = "2." + kid
	}
	return fmt.Sprintf("%s%s.%s.%s", family, ver, base64.RawURLEncoding.EncodeToString(iv), base64.RawURLEncoding.EncodeToString(ct)), nil
}

func openWith(sealed string, keys VaultKeys, aad *string) (string, error) {
	family := "v"
	if aad != nil {
		family = "b"
	}
	parts := strings.Split(sealed, ".")
	var kid string
	if len(parts) == 4 && parts[0] == family+"2" && len(parts[1]) == 16 {
		kid = parts[1]
	} else if len(parts) != 3 || parts[0] != family+"1" {
		return "", errors.New("malformed sealed secret")
	}

	candidates := keys.configuredKeys()
	if kid != "" {
		matched, ok := keys.keyForID(kid)
		if !ok {
			return "", apierr.New("vault_key_missing", fmt.Sprintf("vault key %s is not configured", kid))
		}
		candidates = []string{matched}
	}

	iv, err := base64.RawURLEncoding.DecodeString(parts[len(parts)-2])
	if err != nil || len(iv) != 12 {
		return "", errors.New("malformed sealed secret IV")
	}
	ct, err := base64.RawURLEncoding.DecodeString(parts[len(parts)-1])
	if err != nil {
		return "", errors.New("malformed sealed secret ciphertext")
	}
	aadBytes := buildAAD(kid, aad)

	for _, secret := range candidates {
		gcm, err := deriveAESGCM(secret)
		if err != nil {
			continue
		}
		plain, err := gcm.Open(nil, iv, ct, aadBytes)
		if err == nil {
			return string(plain), nil
		}
	}
	return "", errors.New("stored secret failed decryption")
}

// SealSecret encrypts plaintext with AES-256-GCM under the active sealing key.
func SealSecret(plaintext string, keys VaultKeys) (string, error) {
	return sealWith(plaintext, keys, nil)
}

// OpenSecret decrypts a value produced by SealSecret.
func OpenSecret(sealed string, keys VaultKeys) (string, error) {
	return openWith(sealed, keys, nil)
}

// SealSecretBound encrypts plaintext bound to aad (authenticated additional data).
func SealSecretBound(plaintext string, keys VaultKeys, aad string) (string, error) {
	return sealWith(plaintext, keys, &aad)
}

// OpenSecretBound decrypts a value produced by SealSecretBound with matching aad.
func OpenSecretBound(sealed string, keys VaultKeys, aad string) (string, error) {
	return openWith(sealed, keys, &aad)
}

// AnthropicIdentity computes the deterministic Managed Agents organization UUIDv5
// and workspace ID ("wrkspc_<tenantId>") matching compat/anthropic/identity.ts.
func AnthropicIdentity(tenantID string) (organizationID, workspaceID string) {
	nsHex := strings.ReplaceAll(organizationNamespace, "-", "")
	nsBytes, _ := hex.DecodeString(nsHex)
	h := sha1.New()
	_, _ = h.Write(nsBytes)
	_, _ = h.Write([]byte(tenantID))
	sum := h.Sum(nil)[:16]
	sum[6] = (sum[6] & 0x0f) | 0x50
	sum[8] = (sum[8] & 0x3f) | 0x80
	hx := hex.EncodeToString(sum)
	orgID := fmt.Sprintf("%s-%s-%s-%s-%s", hx[0:8], hx[8:12], hx[12:16], hx[16:20], hx[20:32])

	var wb strings.Builder
	wb.WriteString("wrkspc_")
	for i := 0; i < len(tenantID); i++ {
		c := tenantID[i]
		isAlnum := (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_'
		if isAlnum {
			wb.WriteByte(c)
		} else {
			wb.WriteByte('_')
		}
	}
	return orgID, wb.String()
}
