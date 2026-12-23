/**
 * Shared Response-free handler for `PUT /v2/definitions/:slug` and Hosted MCP `upsert_definition`.
 */
import { normalizeBrowserConfig } from "./browser.ts";
import { useCloudflareCamelfsBackend } from "./camelfs.ts";
import {
  actorOf,
  assertCredentialConfig,
  findCredentials,
  normalizeCredentialAttachments,
  recordAudit,
} from "./credentials/native.ts";
import { normalizeDelegateConfig, splitSandboxInput } from "./lib/agent-policy.ts";
import { assertToolLists } from "./lib/agent-tool-lists.ts";
import { refuseGitHubRepos } from "./lib/github-repos.ts";
import { languageInput } from "./lib/language.ts";
import { redactV3Agent, redactDefinition, restoreDefinitionForWrite } from "./lib/redact.ts";
import { normalizeRunVerify } from "./lib/run-verify.ts";
import { normalizeVmIdleTimeout } from "./lib/vm-idle.ts";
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
  v3?: import("./tenant/agents.ts").V3AgentOptions;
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
  const source = opts.v3
    ? { getDefinition: (ref: string) => tenant.getV3Agent(ref === slug ? opts.v3?.id ?? ref : ref) }
    : tenant;
  const nctx = { env, tenantId: auth.tenantId, tenant };
  // For the audit's attach/detach events (keys only).
  const previousDefinitionCredentials =
    normalizeCredentialAttachments((await source.getDefinition(slug))?.config.credentials) ?? [];
  // Record ids by key, for the audit's attach events.
  const credentialIds = new Map<string, string>();
  // A replacement with no credentials also detaches the previous list.
  assertCredentialConfig(auth, previousDefinitionCredentials.length && config.credentials === undefined
    ? { credentials: [] } : rawConfig);
  if (config.credentials?.length) {
    // Every key must exist now (an agent made from this definition resolves them at its upsert).
    const keys = [...new Set(config.credentials.map((a) => a.credential).filter((k): k is string => k !== null))];
    const found = await findCredentials(nctx, keys);
    const missing = keys.find((_, i) => !found[i]);
    if (missing) throw new ApiError(404, "credential_not_found", `Credential '${missing}' not found`);
    keys.forEach((k, i) => credentialIds.set(k, found[i]!.id));
  }
  if (config.sandbox != null) {
    // Keep explicit sizes (including the current default) as written. A delegate can inherit its
    // parent's size, so validate a size-dependent idle limit here only when a size is specified.
    const { instanceType, idleTimeoutSeconds } = splitSandboxInput(config.sandbox);
    if (instanceType) normalizeVmIdleTimeout(idleTimeoutSeconds, instanceType);
  }
  const restored = await restoreDefinitionForWrite(source, slug, config, opts.secretsFrom);
  const saved = opts.v3
    ? await tenant.saveV3Agent(slug, restored, opts.v3)
    : opts.createOnly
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
  return opts.v3 ? redactV3Agent(saved) : redactDefinition(saved);
}
