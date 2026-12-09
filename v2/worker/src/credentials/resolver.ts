/**
 * The gateway's resolver (`lib/egress-secrets.ts` `EgressResolver`): the current state of each binding's credential,
 * grouped by source and read from the agent's TenantDO in one `compatGetMany` per source. Nothing is cached, so a
 * rotation, archive or delete takes effect on the next request.
 */
import { openSecretBound, vaultKeys } from "../crypto.ts";
import { resolveGitHubTokens } from "../compat/anthropic/github.ts";
import type { EgressCredentialState, EgressSecretBinding } from "../lib/egress-secrets.ts";
import type { getTenantStub } from "../tenant-do.ts";
import type { Env } from "../types.ts";
import { credentialAad, isEnvCredential, type CredentialRecord } from "./store.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

/**
 * The gateway's view of bound credentials (`lib/egress-secrets.ts` `EgressResolver`), read from the tenant's vaults now:
 * a credential that is gone, archived, not an environment variable or renamed is not usable; `open()` decrypts its
 * secret, bound to the tenant, facade and credential id. Throws when the tenant cannot be read.
 */
export async function resolveEgressCredentials(
  env: Env,
  tenant: TenantStub,
  tenantId: string,
  bindings: readonly EgressSecretBinding[],
): Promise<Map<string, EgressCredentialState>> {
  const out = new Map<string, EgressCredentialState>();
  // `github_repository` session resources' tokens (compat/anthropic/github.ts), not vault credentials.
  await resolveGitHubTokens(env, tenant, tenantId, bindings.filter((b) => b.kind === "github"), out);
  for (const prefix of ["cma", "oai"] as const) {
    const mine = bindings.filter((b) => b.facade === prefix && b.kind !== "github");
    if (mine.length === 0) continue;
    const docs = await tenant.compatGetMany(`${prefix}.vault_credential`, mine.map((b) => b.credentialId));
    mine.forEach((b, i) => {
      const c = (docs[i]?.credential ?? null) as CredentialRecord | null;
      if (!c) return out.set(b.placeholder, { ok: false, reason: "the credential was deleted" });
      if (!isEnvCredential(c) || c.secret_name !== b.name) return out.set(b.placeholder, { ok: false, reason: "the credential is not this environment variable" });
      if (c.archived_at || !c.sealed) return out.set(b.placeholder, { ok: false, reason: "the credential was archived" });
      const sealed = c.sealed;
      out.set(b.placeholder, {
        ok: true,
        networking: c.networking ?? { type: "limited", allowed_hosts: [] },
        injection: c.injection_location ?? { header: true, body: false },
        open: () => openSecretBound(sealed, vaultKeys(env), credentialAad(tenantId, prefix, c.id)),
      });
    });
  }
  return out;
}
