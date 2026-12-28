package crypto

import (
	"strings"
	"testing"
)

func TestMintAndParseTokens(t *testing.T) {
	tk := MintTenantAPIKey("tnt_abc123")
	if !strings.HasPrefix(tk.Token, "cr_live_tnt_abc123.") {
		t.Fatalf("unexpected tenant token: %q", tk.Token)
	}
	if !strings.HasPrefix(tk.ID, "key_") || len(tk.KeyHash) != 64 {
		t.Fatalf("unexpected key metadata: %+v", tk)
	}
	tid, ok := ParseTenantAPIKeyTenant(tk.Token)
	if !ok || tid != "tnt_abc123" {
		t.Fatalf("ParseTenantAPIKeyTenant = (%q, %v)", tid, ok)
	}

	atok, ahash := MintAgentToken("tnt_abc123", "agt_xyz789")
	if !strings.HasPrefix(atok, "agt_tok_tnt_abc123.agt_xyz789.") || len(ahash) != 64 {
		t.Fatalf("unexpected agent token: %q", atok)
	}
	parsedTid, parsedAid, ok := ParseAgentTokenIDs(atok)
	if !ok || parsedTid != "tnt_abc123" || parsedAid != "agt_xyz789" {
		t.Fatalf("ParseAgentTokenIDs = (%q, %q, %v)", parsedTid, parsedAid, ok)
	}

	rt := MintRepoToken("tnt_abc123")
	if !strings.HasPrefix(rt.Token, "cr_repo_tnt_abc123.") || !strings.HasPrefix(rt.ID, "rtok_") {
		t.Fatalf("unexpected repo token: %+v", rt)
	}
	rtid, ok := ParseRepoTokenTenant(rt.Token)
	if !ok || rtid != "tnt_abc123" {
		t.Fatalf("ParseRepoTokenTenant = (%q, %v)", rtid, ok)
	}
}

func TestVaultSealOpenAndRotation(t *testing.T) {
	keys1, err := NewVaultKeys("secret-one", "", "current", false)
	if err != nil {
		t.Fatalf("NewVaultKeys: %v", err)
	}
	sealed1, err := SealSecret("sk-test-123", keys1)
	if err != nil {
		t.Fatalf("SealSecret: %v", err)
	}
	if !strings.HasPrefix(sealed1, "v1.") {
		t.Fatalf("expected v1 prefix, got %q", sealed1)
	}
	plain1, err := OpenSecret(sealed1, keys1)
	if err != nil || plain1 != "sk-test-123" {
		t.Fatalf("OpenSecret = (%q, %v)", plain1, err)
	}

	// Rotation: sealing with next writes v2.<kid>., opening still reads v1.
	keys2, err := NewVaultKeys("secret-one", "secret-two", "next", false)
	if err != nil {
		t.Fatalf("NewVaultKeys next: %v", err)
	}
	plainLegacy, err := OpenSecret(sealed1, keys2)
	if err != nil || plainLegacy != "sk-test-123" {
		t.Fatalf("OpenSecret legacy under rotated ring = (%q, %v)", plainLegacy, err)
	}
	sealed2, err := SealSecret("sk-rotated-456", keys2)
	if err != nil {
		t.Fatalf("SealSecret v2: %v", err)
	}
	if !strings.HasPrefix(sealed2, "v2."+VaultKeyID("secret-two")+".") {
		t.Fatalf("expected v2.<kid>. prefix, got %q", sealed2)
	}
	plain2, err := OpenSecret(sealed2, keys2)
	if err != nil || plain2 != "sk-rotated-456" {
		t.Fatalf("OpenSecret v2 = (%q, %v)", plain2, err)
	}

	// Bound AAD isolation
	bound, err := SealSecretBound("ghp_abc", keys2, "tnt_1:repo_1")
	if err != nil {
		t.Fatalf("SealSecretBound: %v", err)
	}
	if _, err := OpenSecretBound(bound, keys2, "tnt_2:repo_1"); err == nil {
		t.Fatal("expected AAD mismatch to fail decryption")
	}
	gotBound, err := OpenSecretBound(bound, keys2, "tnt_1:repo_1")
	if err != nil || gotBound != "ghp_abc" {
		t.Fatalf("OpenSecretBound = (%q, %v)", gotBound, err)
	}
}

func TestAnthropicIdentity(t *testing.T) {
	org, wrk := AnthropicIdentity("tnt_81cf13ab960b84a7")
	if wrk != "wrkspc_tnt_81cf13ab960b84a7" {
		t.Fatalf("unexpected workspace ID: %q", wrk)
	}
	// Version 5 UUID check: byte 6 high nibble = 5, variant = RFC4122 (8/9/a/b)
	parts := strings.Split(org, "-")
	if len(parts) != 5 || parts[2][0] != '5' {
		t.Fatalf("unexpected UUIDv5 format: %q", org)
	}
	org2, _ := AnthropicIdentity("tnt_81cf13ab960b84a7")
	if org != org2 {
		t.Fatalf("non-deterministic org ID: %q vs %q", org, org2)
	}
}
