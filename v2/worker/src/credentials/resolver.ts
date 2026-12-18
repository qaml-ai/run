/**
 * The gateway's resolver (`lib/egress-secrets.ts` `EgressResolver`): the current state of each binding's credential,
 * grouped by source and read from the agent's TenantDO in one `compatGetMany` per source. Nothing is cached, so a
 * rotation, archive or delete takes effect on the next request.
 */
import { signAwsRequest } from "./aws-sign.ts";
import { resolveGitHubTokens } from "../lib/github-repos.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import type { EgressCredentialState, EgressSecretBinding, EgressUsage } from "../lib/egress-secrets.ts";
import type { getTenantStub } from "../tenant-do.ts";
import type { Env } from "../types.ts";
import { NS_CREDENTIAL, NS_CREDENTIAL_TOMBSTONE } from "./native-shared.ts";
import type { NativeCredentialRecord } from "./native.ts";
import { isEnvCredential, openCredentialValue, type CredentialRecord } from "./store.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

/**
 * The gateway's view of bound credentials (`lib/egress-secrets.ts` `EgressResolver`), read from the tenant's vaults now:
 * a credential that is gone, archived, not an environment variable or (a facade's) renamed is not usable; `open()`
 * decrypts its secret, bound to the tenant, source and record id. A native binding may name another variable than
 * the credential's default (an attachment's `env`), and a deleted native credential still reports its hosts (its
 * tombstone). Throws when the tenant cannot be read.
 */
export async function resolveEgressCredentials(
  env: Env,
  tenant: TenantStub,
  tenantId: string,
  bindings: readonly EgressSecretBinding[],
): Promise<Map<string, EgressCredentialState>> {
  const out = new Map<string, EgressCredentialState>();
  // GitHub repositories' tokens (`githubRepos` and `github_repository` session resources, lib/github-repos.ts), not vault credentials.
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
        open: () => openCredentialValue(env, tenantId, prefix, c.id, sealed),
      });
    });
  }
  await resolveNative(env, tenant, tenantId, bindings.filter((b) => b.facade === "v2"), out);
  return out;
}

async function resolveNative(env: Env, tenant: TenantStub, tenantId: string, mine: readonly EgressSecretBinding[], out: Map<string, EgressCredentialState>): Promise<void> {
  if (mine.length === 0) return;
  const docs = await tenant.compatGetMany(NS_CREDENTIAL, mine.map((b) => b.credentialId));
  const missing = mine.filter((_, i) => !docs[i]?.credential);
  const tombs = missing.length ? await tenant.compatGetMany(NS_CREDENTIAL_TOMBSTONE, missing.map((b) => b.credentialId)) : [];
  const tombOf = new Map(missing.map((b, i) => [b.placeholder, (tombs[i]?.tombstone ?? null) as { allowed_hosts?: string[] } | null]));
  mine.forEach((b, i) => {
    const c = (docs[i]?.credential ?? null) as NativeCredentialRecord | null;
    if (!c || c.id !== b.credentialId) {
      const hosts = tombOf.get(b.placeholder)?.allowed_hosts;
      return out.set(b.placeholder, {
        ok: false,
        reason: `credential '${b.key ?? b.credentialId}' was deleted`,
        ...(Array.isArray(hosts) ? { networking: { type: "limited" as const, allowed_hosts: hosts } } : {}),
      });
    }
    if (c.aws) {
      return out.set(b.placeholder, {
        ok: true,
        networking: { type: "limited", allowed_hosts: c.allowed_hosts },
        injection: { header: false, body: false },
        open: async () => { throw new Error("AWS roles have no stored value"); },
        sign: (request, body) => signAwsRequest(request, body, b.placeholder, async () => {
          const session = await tenant.awsRoleSession(tenantId, c.id, new URL(request.url).hostname);
          if (!session) throw new Error("AWS session unavailable");
          return session;
        }),
      });
    }
    const sealed = c.sealed;
    if (!sealed) return out.set(b.placeholder, { ok: false, reason: "missing credential value" });
    out.set(b.placeholder, {
      ok: true,
      networking: { type: "limited", allowed_hosts: c.allowed_hosts },
      injection: { header: c.inject.header, body: c.inject.body, query: c.inject.query, basic: c.inject.basic },
      open: () => openCredentialValue(env, tenantId, "v2", c.id, sealed),
    });
  });
}

/**
 * One Analytics Engine point per credential use on a request (never a value or the query string). A host the
 * credential does not allow is bucketed as `<disallowed>`: an attacker's random hosts never become rows.
 */
export function recordCredentialUsage(env: Env, tenantId: string, method: string, host: string, usage: readonly EgressUsage[]): void {
  for (const u of usage) {
    recordCamelRunAnalytics(env, {
      event: "credential_injection",
      tenantId,
      agentId: u.binding.key ?? u.binding.credentialId,
      runId: u.binding.credentialId,
      status: u.result,
      model: u.result === "host_not_allowed" ? "<disallowed>" : host.toLowerCase().slice(0, 253),
      errorCode: u.location,
      definitionSlug: method.toUpperCase().slice(0, 16),
      billingMode: "",
    });
  }
}
