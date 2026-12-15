/**
 * Shared Response-free handler for `PUT /v2/definitions/:slug` and Hosted MCP `upsert_definition`.
 */
import { assertTenantScope } from "./auth.ts";
import { normalizeBrowserConfig } from "./browser.ts";
import { useCloudflareCamelfsBackend } from "./camelfs.ts";
import {
  actorOf,
  attachesCredential,
  findCredentials,
  normalizeCredentialAttachments,
  recordAudit,
} from "./credentials/native.ts";
import { normalizeDelegateConfig } from "./lib/agent-policy.ts";
import { assertToolLists } from "./lib/agent-tool-lists.ts";
import { refuseGitHubRepos } from "./lib/github-repos.ts";
import { languageInput } from "./lib/language.ts";
import { redactDefinition, restoreDefinitionForWrite } from "./lib/redact.ts";
import { normalizeRunVerify } from "./lib/run-verify.ts";
import { CREDENTIAL_SCOPES } from "./lib/scopes.ts";
import { normalizeVmPrewarm } from "./lib/vm-prewarm.ts";
import { normalizeWebTools } from "./lib/web-tool-policy.ts";
import { assertRootUsersSupported, normalizeWorkspaceAccess } from "./lib/workspace-access.ts";
import { normalizeWebProviders } from "./types.ts";
import { normalizeSearchConfig } from "./pi/web/search.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, normalizeCompactOnIdleConfig, type AgentUpsertInput, type AuthContext, type Env } from "./types.ts";

/** Parses `If-None-Match` (`"*"` => create-only, null/undefined => upsert, anything else => 400). */
export function parseIfNoneMatch(value: string | null | undefined): boolean {
  if (value === null || value === undefined) return false;
  if (value.trim() === "*") return true;
  throw new ApiError(400, "invalid_request", "`If-None-Match` must be `*` (create only); this API has no ETags");
}

export interface UpsertDefinitionOptions {
  createOnly?: boolean;
  secretsFrom?: string;
}

/**
 * Validates, normalizes, restores redacted secrets, checks native credential scope/existence,
 * persists a definition (or creates if `createOnly`), records attach/detach audits, and returns
 * the redacted definition record.
 */
export async function upsertDefinitionFor(
  env: Env,
  auth: AuthContext,
  slug: string,
  rawConfig: AgentUpsertInput,
  opts: UpsertDefinitionOptions = {},
) {
  const config: AgentUpsertInput = { ...rawConfig };
  assertToolLists(config);
  refuseGitHubRepos(config, "definitions");
  const normalizeField = <K extends keyof AgentUpsertInput>(
    key: K,
    fn: (val: never) => AgentUpsertInput[K] | null | undefined,
  ) => {
    if (config[key] === undefined) return;
    const normalized = fn(config[key] as never);
    if (normalized == null) delete config[key];
    else config[key] = normalized;
  };

  normalizeField("language", languageInput);
  normalizeField("browser", normalizeBrowserConfig);
  normalizeField("search", normalizeSearchConfig);
  // Validated here too: a delegated child applies its definition's lists as stored (combineWebTools).
  normalizeField("webProviders", normalizeWebProviders);
  normalizeField("webTools", normalizeWebTools);
  normalizeField("compactOnIdle", normalizeCompactOnIdleConfig);
  normalizeField("verify", normalizeRunVerify);
  normalizeField("delegate", normalizeDelegateConfig);
  normalizeField("credentials", normalizeCredentialAttachments);

  if (config.workspace !== undefined && config.workspace !== null) {
    const rawWorkspace = config.workspace;
    config.workspace = normalizeWorkspaceAccess(rawWorkspace);
    assertRootUsersSupported(rawWorkspace, useCloudflareCamelfsBackend(env));
  }

  const tenant = getTenantStub(env, auth.tenantId);
  const nctx = { env, tenantId: auth.tenantId, tenant };
  // For the audit's attach/detach events (keys only).
  const previousDefinitionCredentials =
    normalizeCredentialAttachments((await tenant.getDefinition(slug))?.config.credentials) ?? [];
  // Record ids by key, for the audit's attach events.
  const credentialIds = new Map<string, string>();
  if (config.credentials?.length) {
    // Attaching wields a credential: a tenant API key with a credential scope, as on an agent (a member's session key
    // holds none; an OAuth token never manages credentials).
    if (attachesCredential(config.credentials)) assertTenantScope(auth, CREDENTIAL_SCOPES, { disallowOAuth: true });
    // Every key must exist now (an agent made from this definition resolves them at its upsert).
    const keys = [...new Set(config.credentials.map((a) => a.credential).filter((k): k is string => k !== null))];
    const found = await findCredentials(nctx, keys);
    const missing = keys.find((_, i) => !found[i]);
    if (missing) throw new ApiError(404, "credential_not_found", `Credential '${missing}' not found`);
    keys.forEach((k, i) => credentialIds.set(k, found[i]!.id));
  }
  if (config.sandbox !== undefined && config.sandbox !== null && typeof config.sandbox === "object" && !Array.isArray(config.sandbox)) {
    const rawPrewarm = (config.sandbox as Record<string, unknown>).prewarm;
    if (rawPrewarm !== undefined) normalizeVmPrewarm(rawPrewarm);
  }
  const restored = await restoreDefinitionForWrite(tenant, slug, config, opts.secretsFrom);
  const saved = opts.createOnly
    ? await tenant.createDefinition(slug, restored)
    : await tenant.upsertDefinition(slug, restored);
  const nextKeys = new Set((config.credentials ?? []).map((a) => a.credential).filter((k): k is string => k !== null));
  const prevKeys = new Set(previousDefinitionCredentials.map((a) => a.credential).filter((k): k is string => k !== null));
  const actor = actorOf(auth);
  const detached = [...prevKeys].filter((k) => !nextKeys.has(k));
  // A detached key's record id as it is now (null when the credential is gone).
  const detachedRecords = detached.length
    ? await findCredentials(nctx, detached).catch(() => detached.map(() => null))
    : [];
  for (const k of nextKeys) {
    if (!prevKeys.has(k)) {
      await recordAudit(nctx, { actor, action: "attach", credential: k, credentialId: credentialIds.get(k) ?? "", scope: `definition:${slug}` }).catch(() => {});
    }
  }
  for (const [i, k] of detached.entries()) {
    await recordAudit(nctx, { actor, action: "detach", credential: k, credentialId: detachedRecords[i]?.id ?? "", scope: `definition:${slug}` }).catch(() => {});
  }
  return redactDefinition(saved);
}
