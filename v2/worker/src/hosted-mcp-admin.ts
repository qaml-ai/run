/**
 * Held-back admin Hosted MCP tools (`admin_*`): API-key only (`disallowOAuth: true`, excluded
 * for OAuth sessions), requiring `admin` / `*` + strictest REST scope per action and explicit
 * `confirm: true` on all mutations and plaintext secret reads. Thin adapters over shared REST
 * core modules. The separate credentials_read/write tools share only the metadata-safe actions; compat modules load lazily on demand to keep worker startup size low.
 */
import * as z from "zod";
import { pickDefined } from "./lib/pick-defined.ts";
import { assertTenantScope } from "./auth.ts";
import { billingPatch } from "./billing-controls.ts";
import { changeAutoTopUpForAuth, createStripeCheckoutForAuth } from "./billing-stripe.ts";
import {
  actorOf,
  deleteCredential,
  getCredential,
  listAudit,
  listCredentials,
  parseCredentialKey,
  parseCredentialPut,
  putCredential,
  renderCredential,
  type NativeCtx,
} from "./credentials/native.ts";
import { lazy } from "./lib/lazy.ts";
import { apiError } from "./lib/reliable.ts";
import { CREDENTIAL_SCOPES, hasScope } from "./lib/scopes.ts";
import {
  deleteKeyScope,
  deleteProvider,
  listProviders,
  upsertProvider,
} from "./providers.ts";
import {
  createTeamInvitesFor,
  getTeamView,
  removeTeamMemberFor,
  renameTeamFor,
  resendTeamInviteFor,
  revokeTeamInviteFor,
  updateTeamMemberRoleFor,
} from "./team-service.ts";
import { callTenantRpcOrPending, type getTenantStub } from "./tenant-rpc.ts";
import {
  createRepoToken,
  createTenantToken,
  deleteTenantToken,
  listRepoTokens,
  listTenantTokens,
  revokeRepoToken,
} from "./tokens.ts";
import { ApiError, extractApiError, type AuthContext, type Env } from "./types.ts";

export const ADMIN_REPLY_MAX_BYTES = 40_000;

type TenantStub = ReturnType<typeof getTenantStub>;

type AdminToolAnn = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
  idempotentHint?: boolean;
};

export type AdminRegisterFn = <S extends z.ZodRawShape>(
  name: string,
  title: string,
  description: string,
  inputSchema: z.ZodObject<S>,
  annotations: AdminToolAnn,
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
  options: {
    scope: string | readonly string[];
    disallowOAuth: boolean;
    skipCap: true;
    sensitive?: boolean;
  },
) => void;

export interface AdminMcpContext {
  env: Env;
  ctx: Pick<ExecutionContext, "waitUntil">;
  auth: AuthContext;
  tenantStub: TenantStub;
  publicOrigin: string;
  rawBearer: string | null;
  dispatch?: (request: Request) => Promise<Response>;
  register: AdminRegisterFn;
}

const utf8Encoder = new TextEncoder();

const ARRAY_TRIM_KEYS = [
  "tokens",
  "accessKeys",
  "credentials",
  "audit",
  "events",
  "data",
  "providers",
  "members",
  "invites",
  "items",
  "notImported",
  "actionRequired",
  "warnings",
  "notes",
] as const;

const ARRAY_TRIM_KEY_SET = new Set<string>(ARRAY_TRIM_KEYS);

export function assertConfirmed(confirm: unknown, action: string): void {
  if (confirm !== true) {
    throw apiError("confirmation_required", `Pass confirm: true to run '${action}'`);
  }
}

export function requireAdminScope(auth: AuthContext, extraScope?: string | readonly string[]): void {
  assertTenantScope(auth, "admin", { disallowOAuth: true });
  if (extraScope !== undefined) {
    assertTenantScope(auth, extraScope, { disallowOAuth: true });
  }
}

export function paginateSlice<T>(
  items: readonly T[],
  limit?: number,
  cursor?: string,
  defaultLimit = 50,
  maxLimit = 200,
): { items: T[]; nextCursor?: string; total: number } {
  const pageLimit = Math.min(maxLimit, Math.max(1, Math.floor(limit ?? defaultLimit)));
  let offset = 0;
  if (cursor !== undefined) {
    if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) {
      throw apiError("invalid_cursor", "Pagination cursor must be a non-negative integer");
    }
    offset = Number(cursor);
  }
  const slice = items.slice(offset, offset + pageLimit);
  return {
    items: slice,
    ...(offset + slice.length < items.length ? { nextCursor: String(offset + slice.length) } : {}),
    total: items.length,
  };
}

export function boundAdminJsonReply<T>(payload: T, maxBytes = ADMIN_REPLY_MAX_BYTES): T {
  const initialBytes = utf8Encoder.encode(JSON.stringify(payload)).byteLength;
  if (initialBytes <= maxBytes) return payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { truncated: true, summary: "Response exceeded 40KB limit; narrow your request." } as unknown as T;
  }

  const clone: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
  for (const k of ARRAY_TRIM_KEYS) {
    if (Array.isArray(clone[k])) clone[k] = [...(clone[k] as unknown[])];
  }

  const arrays: Array<{ key: string; arr: unknown[] }> = [];
  for (const k of ARRAY_TRIM_KEYS) {
    const val = clone[k];
    if (Array.isArray(val) && val.length > 0) arrays.push({ key: k, arr: val });
  }
  for (const [k, val] of Object.entries(clone)) {
    if (!ARRAY_TRIM_KEY_SET.has(k) && Array.isArray(val) && val.length > 0) {
      arrays.push({ key: k, arr: val });
    }
  }

  for (let i = 0; i < 64; i++) {
    const serialized = JSON.stringify({ ...clone, truncated: true });
    if (utf8Encoder.encode(serialized).byteLength <= maxBytes) {
      return { ...clone, truncated: true } as T;
    }
    let longest: { key: string; arr: unknown[] } | undefined;
    for (const entry of arrays) {
      if (entry.arr.length > 0 && (!longest || entry.arr.length > longest.arr.length)) {
        longest = entry;
      }
    }
    if (!longest) break;
    const drop = Math.max(1, Math.ceil(longest.arr.length / 4));
    longest.arr.length = Math.max(0, longest.arr.length - drop);
  }

  return {
    truncated: true,
    summary: "Response exceeded 40KB limit; use limit/cursor pagination or narrower filters.",
  } as unknown as T;
}

function normalizeAdminError(err: unknown): unknown {
  if (extractApiError(err)) return err;
  if (err && typeof err === "object") {
    const e = err as { status?: unknown; code?: unknown; type?: unknown; message?: unknown };
    if (typeof e.status === "number" && e.status >= 400 && e.status <= 599) {
      const code =
        typeof e.code === "string" && e.code
          ? e.code
          : typeof e.type === "string" && e.type
            ? e.type
            : "request_failed";
      const message = typeof e.message === "string" && e.message ? e.message : code;
      return new ApiError(e.status, code, message);
    }
  }
  return err;
}

function requireField<T>(val: T | undefined, name: string): T {
  if (val === undefined || val === null || (typeof val === "string" && !val.trim())) {
    throw apiError("invalid_request", `\`${name}\` is required`);
  }
  return val;
}

function requireDispatch(m: AdminMcpContext): {
  dispatch: (request: Request) => Promise<Response>;
  bearer: string;
  exec: ExecutionContext;
} {
  if (!m.dispatch) throw apiError("internal", "Internal request dispatcher unavailable");
  if (!m.rawBearer) throw apiError("unauthorized", "Missing Bearer token");
  return {
    dispatch: m.dispatch,
    bearer: m.rawBearer,
    exec: m.ctx as ExecutionContext,
  };
}

function nativeCtx(env: Env, auth: AuthContext, tenantStub: TenantStub): NativeCtx {
  return {
    env,
    tenantId: auth.tenantId,
    tenant: tenantStub as unknown as NativeCtx["tenant"],
  };
}

const READ_ANN: AdminToolAnn = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_ANN: AdminToolAnn = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const WRITE_OPEN_ANN: AdminToolAnn = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

const adminToolSchemas = lazy(() => {
  const otelScope = {
    agentId: z.string().min(1).optional().describe("Agent ID for an override. Omit for the account default."),
  };
  const otelWrite = { ...otelScope, confirm: z.boolean().optional() };
  const paginationFields = {
    limit: z.number().int().min(1).max(200).optional(),
    cursor: z.string().min(1).optional(),
  };

  const credentialsRead = z.object({
    action: z.enum([
      "list_credentials",
      "get_credential",
      "list_credential_audit",
      "list_cma_vaults",
      "get_cma_vault",
      "list_cma_vault_credentials",
      "get_cma_vault_credential",
      "list_openai_vaults",
      "get_openai_vault",
      "list_openai_vault_credentials",
      "get_openai_vault_credential",
    ]),
    confirm: z.boolean().optional(),
    key: z.string().min(1).optional(),
    vaultId: z.string().min(1).optional(),
    credentialId: z.string().min(1).optional(),
    includeArchived: z.boolean().optional(),
    order: z.enum(["asc", "desc"]).optional(),
    ...paginationFields,
  });
  const credentialsWrite = z.object({
    action: z.enum([
      "put_credential",
      "delete_credential",
      "create_cma_vault",
      "update_cma_vault",
      "delete_cma_vault",
      "archive_cma_vault",
      "create_cma_vault_credential",
      "update_cma_vault_credential",
      "delete_cma_vault_credential",
      "archive_cma_vault_credential",
      "create_openai_vault",
      "update_openai_vault",
      "delete_openai_vault",
      "create_openai_vault_credential",
      "update_openai_vault_credential",
      "delete_openai_vault_credential",
      "validate_cma_vault_credential",
    ]),
    confirm: z.boolean().optional(),
    key: z.string().min(1).optional(),
    createOnly: z.boolean().optional(),
    value: z.string().optional(),
    awsRoleArn: z.string().optional().describe("IAM role for AWS SigV4. Omit value and inject. Use exact regional AWS hosts."),
    envName: z.string().optional(),
    allowedHosts: z.array(z.string()).optional(),
    inject: z.array(z.enum(["header", "query", "body", "basic"])).optional(),
    description: z.string().nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).nullable().optional(),
    vaultId: z.string().min(1).optional(),
    credentialId: z.string().min(1).optional(),
    name: z.string().nullable().optional(),
    display_name: z.string().nullable().optional(),
    auth: z.record(z.string(), z.unknown()).optional(),
  });

  return {
    credentialsRead,
    credentialsWrite,
    adminCredentialsRead: credentialsRead.extend({
      action: z.enum([...credentialsRead.shape.action.options, "read_notify_secret"] as const),
    }),
    adminCredentialsWrite: credentialsWrite.extend({
      action: z.enum([...credentialsWrite.shape.action.options, "rotate_notify_secret", "regenerate_cma_webhook_secret", "rotate_cma_session_github_token"] as const),
      webhookId: z.string().min(1).optional(),
      sessionId: z.string().min(1).optional(),
      resourceId: z.string().min(1).optional(),
      authorizationToken: z.string().optional(),
    }),
    otelRead: z.strictObject(otelScope),
    otelWrite: z.strictObject(otelWrite),
    otelSet: z.strictObject({
      ...otelWrite,
      endpoint: z.string().min(1),
      headers: z.record(z.string(), z.string()).optional(),
    }),
    adminKeysRead: z.object({
      action: z.enum(["list_tokens", "list_repo_tokens", "list_agentcore_access_keys"]),
      repoId: z.string().min(1).optional(),
      includeRevoked: z.boolean().optional(),
      ...paginationFields,
    }),
    adminKeysWrite: z.object({
      action: z.enum([
        "create_token",
        "revoke_token",
        "create_repo_token",
        "revoke_repo_token",
        "create_agentcore_access_key",
        "delete_agentcore_access_key",
      ]),
      confirm: z.boolean().optional(),
      id: z.string().min(1).optional(),
      revokeSelf: z.boolean().optional(),
      name: z.string().optional(),
      scopes: z.array(z.string()).optional(),
      repoId: z.string().min(1).optional(),
      tokenId: z.string().min(1).optional(),
      mode: z.enum(["read", "read_write"]).optional(),
      label: z.string().optional(),
      ttlSeconds: z.number().int().positive().optional(),
      accessKeyId: z.string().min(1).optional(),
    }),
    adminProvidersRead: z.object({
      action: z.enum(["list_providers", "list_key_scope_providers", "get_context"]),
      scope: z.string().min(1).optional(),
      ...paginationFields,
    }),
    adminProvidersWrite: z.object({
      action: z.enum([
        "start_context_oauth",
        "disconnect_context_oauth",
        "put_provider",
        "delete_provider",
        "put_key_scope_provider",
        "delete_key_scope_provider",
        "delete_key_scope",
      ]),
      confirm: z.boolean().optional(),
      provider: z.string().min(1).optional(),
      scope: z.string().min(1).optional(),
      apiKey: z.string().optional(),
      baseUrl: z.string().nullable().optional(),
      modelAliases: z.record(z.string(), z.string()).optional(),
      headers: z.record(z.string(), z.string()).nullable().optional(),
      apiStyle: z.enum(["openai-chat", "openai-responses", "openai-codex", "anthropic", "gemini"]).nullable().optional(),
      models: z.record(z.string(), z.unknown()).optional(),
    }),
    adminTeamRead: z.object({
      ...paginationFields,
    }),
    adminTeamWrite: z.object({
      action: z.enum([
        "rename_team",
        "create_invites",
        "resend_invite",
        "revoke_invite",
        "update_member_role",
        "remove_member",
      ]),
      confirm: z.boolean().optional(),
      name: z.string().optional(),
      emails: z.array(z.string()).optional(),
      role: z.enum(["admin", "member"]).optional(),
      inviteId: z.string().min(1).optional(),
      accountId: z.string().min(1).optional(),
      revokeKeys: z.boolean().optional(),
    }),
    adminBillingWrite: z.object({
      action: z.enum([
        "update_billing",
        "create_checkout",
        "update_auto_top_up",
        "start_auto_top_up_card",
        "complete_auto_top_up_card",
        "remove_auto_top_up_card",
      ]),
      confirm: z.boolean().optional(),
      monthlyCapUsd: z.number().optional(),
      confirmCapEffect: z.boolean().optional(),
      amountUsd: z.number().optional(),
      requestId: z.string().optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
      enabled: z.boolean().optional(),
      thresholdUsd: z.number().optional(),
      revision: z.number().int().optional(),
      sessionId: z.string().optional(),
    }),
    adminImport: z.object({
      action: z.enum(["langgraph", "agentcore", "anthropic", "openai"]),
      confirm: z.boolean().optional(),
      payload: z.record(z.string(), z.unknown()),
    }),
  };
});

export function registerAdminTools(m: AdminMcpContext): void {
  const { env, auth, tenantStub, publicOrigin } = m;
  const schemas = adminToolSchemas();

  const reg = <S extends z.ZodRawShape>(
    name: string,
    title: string,
    description: string,
    inputSchema: z.ZodObject<S>,
    annotations: AdminToolAnn,
    fn: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
    opts: { scope: string | readonly string[]; sensitive?: boolean; credential?: boolean },
  ) => {
    m.register(
      name,
      title,
      description,
      inputSchema,
      annotations,
      async (args) => {
        try {
          return boundAdminJsonReply(await fn(args));
        } catch (err) {
          throw normalizeAdminError(err);
        }
      },
      { scope: opts.scope, disallowOAuth: !opts.credential, skipCap: true, sensitive: opts.sensitive },
    );
  };

  const cmaVaultCtx = () => ({
    env,
    auth,
    tenant: tenantStub as unknown as Parameters<typeof import("./compat/anthropic/vaults.ts").cmaVaultOps.listVaults>[0]["tenant"],
    exec: m.ctx,
  });

  const oaiVaultCtx = () => {
    const { dispatch, bearer, exec } = requireDispatch(m);
    return {
      env,
      exec,
      auth,
      bearer,
      origin: publicOrigin,
      tenant: tenantStub as unknown as Parameters<typeof import("./compat/openai/vaults.ts").oaiVaultOps.listVaults>[0]["tenant"],
      internal: (req: Request) => dispatch(req),
    };
  };

  const readCredentials = async (args: z.infer<typeof schemas.adminCredentialsRead>, admin = false) => {
    const authorize = (scope?: string) => {
      if (admin || (scope && auth.kind !== "oauth")) requireAdminScope(auth, scope ?? CREDENTIAL_SCOPES);
      else assertTenantScope(auth, CREDENTIAL_SCOPES);
    };
    const nctx = nativeCtx(env, auth, tenantStub);
    const limit = Math.min(100, Math.max(1, Math.floor(args.limit ?? 50)));
    switch (args.action) {
      case "list_credentials": {
        authorize();
        const page = await listCredentials(nctx, { limit, after: args.cursor });
        return pickDefined({
          credentials: page.credentials.map(renderCredential),
          nextCursor: page.next ?? undefined,
        });
      }
      case "get_credential": {
        authorize();
        const key = parseCredentialKey(requireField(args.key, "key"));
        return renderCredential(await getCredential(nctx, key));
      }
      case "list_credential_audit": {
        authorize();
        const key = parseCredentialKey(requireField(args.key, "key"));
        const page = await listAudit(nctx, key, { limit, after: args.cursor });
        return pickDefined({ events: page.events, nextCursor: page.next ?? undefined });
      }
      case "read_notify_secret": {
        requireAdminScope(auth);
        assertConfirmed(args.confirm, "read_notify_secret");
        return tenantStub.revealTaskNotifySecret();
      }
      case "list_cma_vaults":
      case "get_cma_vault":
      case "list_cma_vault_credentials":
      case "get_cma_vault_credential": {
        authorize("anthropic:read");
        const { cmaVaultListQuery, cmaVaultOps } = await import("./compat/anthropic/vaults.ts");
        const cmaCtx = cmaVaultCtx();
        if (args.action === "list_cma_vaults") {
          return cmaVaultOps.listVaults(cmaCtx, cmaVaultListQuery({ limit, cursor: args.cursor, includeArchived: args.includeArchived }));
        }
        const vid = requireField(args.vaultId, "vaultId");
        if (args.action === "get_cma_vault") return cmaVaultOps.getVault(cmaCtx, vid);
        if (args.action === "list_cma_vault_credentials") {
          return cmaVaultOps.listCredentials(
            cmaCtx,
            vid,
            cmaVaultListQuery({ limit, cursor: args.cursor, includeArchived: args.includeArchived }),
          );
        }
        return cmaVaultOps.getCredential(cmaCtx, vid, requireField(args.credentialId, "credentialId"));
      }
      case "list_openai_vaults":
      case "get_openai_vault":
      case "list_openai_vault_credentials":
      case "get_openai_vault_credential": {
        authorize("*");
        const oaiCtx = oaiVaultCtx();
        const { oaiVaultListQuery, oaiVaultOps } = await import("./compat/openai/vaults.ts");
        if (args.action === "list_openai_vaults") {
          return oaiVaultOps.listVaults(oaiCtx, oaiVaultListQuery({ limit, after: args.cursor, order: args.order }));
        }
        const vid = requireField(args.vaultId, "vaultId");
        if (args.action === "get_openai_vault") return oaiVaultOps.getVault(oaiCtx, vid);
        if (args.action === "list_openai_vault_credentials") {
          return oaiVaultOps.listCredentials(oaiCtx, vid, oaiVaultListQuery({ limit, after: args.cursor, order: args.order }));
        }
        return oaiVaultOps.getCredential(oaiCtx, vid, requireField(args.credentialId, "credentialId"));
      }
    }
  };

  const writeCredentials = async (args: z.infer<typeof schemas.adminCredentialsWrite>, admin = false) => {
    const authorize = (scope?: string) => {
      if (admin || (scope && auth.kind !== "oauth")) requireAdminScope(auth, scope ?? "credential:write");
      else assertTenantScope(auth, "credential:write");
    };
    assertConfirmed(args.confirm, args.action);
    const nctx = nativeCtx(env, auth, tenantStub);
    switch (args.action) {
      case "put_credential": {
        authorize();
        const key = parseCredentialKey(requireField(args.key, "key"));
        const input = parseCredentialPut(
          pickDefined({
            value: args.value,
            awsRoleArn: args.awsRoleArn,
            envName: args.envName,
            allowedHosts: args.allowedHosts,
            inject: args.inject,
            description: args.description,
            metadata: args.metadata,
          }),
        );
        const { record } = await putCredential(nctx, key, input, actorOf(auth), {
          createOnly: args.createOnly === true, oauth: auth.kind === "oauth",
        });
        return renderCredential(record);
      }
      case "delete_credential": {
        authorize();
        const key = parseCredentialKey(requireField(args.key, "key"));
        await deleteCredential(nctx, key, actorOf(auth));
        return { deleted: true, key };
      }
      case "rotate_notify_secret": {
        requireAdminScope(auth);
        return tenantStub.rotateTaskNotifySecret();
      }
      case "create_cma_vault":
      case "update_cma_vault":
      case "delete_cma_vault":
      case "archive_cma_vault":
      case "create_cma_vault_credential":
      case "update_cma_vault_credential":
      case "delete_cma_vault_credential":
      case "validate_cma_vault_credential":
      case "archive_cma_vault_credential": {
        authorize("anthropic:write");
        const { archiveCmaCredential, archiveCmaVault, validateCmaCredential, cmaVaultOps } = await import("./compat/anthropic/vaults.ts");
        const cmaCtx = cmaVaultCtx();
        const body = pickDefined({
          display_name: args.display_name ?? args.name,
          metadata: args.metadata,
          auth: args.auth,
        });
        if (args.action === "create_cma_vault") return cmaVaultOps.createVault(cmaCtx, body);
        const vid = requireField(args.vaultId, "vaultId");
        if (args.action === "update_cma_vault") return cmaVaultOps.updateVault(cmaCtx, vid, body);
        if (args.action === "delete_cma_vault") return cmaVaultOps.deleteVault(cmaCtx, vid);
        if (args.action === "archive_cma_vault") return archiveCmaVault(cmaCtx, vid);
        if (args.action === "create_cma_vault_credential") return cmaVaultOps.createCredential(cmaCtx, vid, body);
        const cid = requireField(args.credentialId, "credentialId");
        if (args.action === "update_cma_vault_credential") {
          const a = args.auth;
          if (auth.kind === "oauth" && a?.type === "environment_variable" && (a.networking || a.injection_location) && !a.secret_value) {
            throw apiError("invalid_request", "Changing vault network or injection policy over OAuth requires a replacement secret_value");
          }
          return cmaVaultOps.updateCredential(cmaCtx, vid, cid, body);
        }
        if (args.action === "delete_cma_vault_credential") return cmaVaultOps.deleteCredential(cmaCtx, vid, cid);
        if (args.action === "validate_cma_vault_credential") {
          const { status, validated_at } = await validateCmaCredential(cmaCtx, vid, cid);
          return { status, validated_at };
        }
        return archiveCmaCredential(cmaCtx, vid, cid);
      }
      case "create_openai_vault":
      case "update_openai_vault":
      case "delete_openai_vault":
      case "create_openai_vault_credential":
      case "update_openai_vault_credential":
      case "delete_openai_vault_credential": {
        authorize("*");
        const oaiCtx = oaiVaultCtx();
        const { oaiVaultOps } = await import("./compat/openai/vaults.ts");
        const body = pickDefined({
          name: args.name ?? args.display_name,
          metadata: args.metadata,
          auth: args.auth,
        });
        if (args.action === "create_openai_vault") return oaiVaultOps.createVault(oaiCtx, body);
        const vid = requireField(args.vaultId, "vaultId");
        if (args.action === "update_openai_vault") return oaiVaultOps.updateVault(oaiCtx, vid, body);
        if (args.action === "delete_openai_vault") return oaiVaultOps.deleteVault(oaiCtx, vid);
        if (args.action === "create_openai_vault_credential") return oaiVaultOps.createCredential(oaiCtx, vid, body);
        const cid = requireField(args.credentialId, "credentialId");
        if (args.action === "update_openai_vault_credential") return oaiVaultOps.updateCredential(oaiCtx, vid, cid, body);
        return oaiVaultOps.deleteCredential(oaiCtx, vid, cid);
      }
      case "regenerate_cma_webhook_secret": {
        requireAdminScope(auth, "*");
        const { regenerateCmaWebhookSecret } = await import("./compat/anthropic/webhook-routes.ts");
        const wid = requireField(args.webhookId, "webhookId");
        return regenerateCmaWebhookSecret(tenantStub, wid);
      }
      case "rotate_cma_session_github_token": {
        requireAdminScope(auth, "anthropic:write");
        const { dispatch, bearer, exec } = requireDispatch(m);
        const { rotateCmaSessionGitHubToken } = await import("./compat/anthropic/routes.ts");
        const sid = requireField(args.sessionId, "sessionId");
        const rid = requireField(args.resourceId, "resourceId");
        return rotateCmaSessionGitHubToken(
          { env, exec, auth, bearer, origin: publicOrigin, internal: (req: Request) => dispatch(req) },
          sid,
          rid,
          requireField(args.authorizationToken, "authorizationToken"),
        );
      }
    }
  };

  // Explicit allowlists. Never expose the admin schemas (including notify secrets) to OAuth.
  if (hasScope(auth, CREDENTIAL_SCOPES)) reg(
    "credentials_read", "Read credential and vault metadata",
    "List or get native credentials by key, audit events, and Anthropic or OpenAI vaults and credentials. Values are never returned.",
    schemas.credentialsRead, READ_ANN, (args) => readCredentials(args),
    { scope: CREDENTIAL_SCOPES, sensitive: true, credential: true },
  );
  if (hasScope(auth, "credential:write")) reg(
    "credentials_write", "Manage credentials and vaults",
    "Requires confirm: true. put_credential creates (key, value or awsRoleArn, envName, allowedHosts) or rotates (key, value). Use secure input, never paste secrets in chat. Vault credentials use vendor auth. Returns metadata only, including awsOidc for an IAM role.",
    schemas.credentialsWrite, WRITE_OPEN_ANN, (args) => writeCredentials(args),
    { scope: "credential:write", sensitive: true, credential: true },
  );
  if (auth.kind === "oauth") return;

  reg(
    "admin_credentials_read",
    "Read credentials and vaults",
    "Read native credentials/audit, Anthropic/OpenAI vaults, or webhook notify secret (read_notify_secret requires confirm: true).",
    schemas.adminCredentialsRead,
    READ_ANN,
    (args) => readCredentials(args, true),
    { scope: "admin", sensitive: true },
  );
  reg(
    "admin_credentials_write",
    "Write credentials and vaults",
    "Mutate native credentials, vaults/credentials, notify secret, CMA webhook secret, or session GitHub token (confirm: true).",
    schemas.adminCredentialsWrite,
    WRITE_ANN,
    (args) => writeCredentials(args, true),
    { scope: "admin", sensitive: true },
  );

  const otel = (...args: Parameters<TenantStub["otelExport"]>) =>
    callTenantRpcOrPending("otelExport", () => tenantStub.otelExport(...args));
  reg("get_otel_export", "Get OpenTelemetry export",
    "Read this scope's OTLP endpoint, masked headers, queue depth, failures, drops and latest delivery status.",
    schemas.otelRead, READ_ANN, ({ agentId }) => otel("get", agentId), { scope: "admin" });
  reg("set_otel_export", "Set OpenTelemetry export",
    "Replace the OTLP/HTTP endpoint and all headers. Sends run traces to this destination. Requires confirm: true.",
    schemas.otelSet, WRITE_OPEN_ANN, async ({ agentId, confirm, endpoint, headers }) => {
      assertConfirmed(confirm, "set_otel_export");
      return otel("set", agentId, { endpoint, headers });
    }, { scope: "admin", sensitive: true });
  reg("delete_otel_export", "Delete OpenTelemetry export",
    "Remove the account destination or an agent override. Removing an override restores inheritance. Requires confirm: true.",
    schemas.otelWrite, WRITE_ANN, async ({ agentId, confirm }) => {
      assertConfirmed(confirm, "delete_otel_export");
      return otel("delete", agentId);
    }, { scope: "admin" });
  reg("test_otel_export", "Test OpenTelemetry export",
    "Send a test span using this scope's stored OTLP endpoint and headers. Requires confirm: true.",
    schemas.otelWrite, { ...WRITE_OPEN_ANN, destructiveHint: false }, async ({ agentId, confirm }) => {
      assertConfirmed(confirm, "test_otel_export");
      return otel("test", agentId);
    }, { scope: "admin" });

  // 1. admin_keys_read
  reg(
    "admin_keys_read",
    "Read admin keys",
    "List tenant API keys, repository tokens (repoId required), or AgentCore SigV4 access keys.",
    schemas.adminKeysRead,
    READ_ANN,
    async ({ action, repoId, includeRevoked, limit, cursor }) => {
      switch (action) {
        case "list_tokens": {
          requireAdminScope(auth);
          const { tokens } = await listTenantTokens(env, auth);
          const page = paginateSlice(tokens, limit, cursor);
          return pickDefined({ tokens: page.items, nextCursor: page.nextCursor, total: page.total });
        }
        case "list_repo_tokens": {
          requireAdminScope(auth, "repo:write");
          const rid = requireField(repoId, "repoId").trim();
          const { tokens } = await listRepoTokens(env, auth, rid, { includeRevoked });
          const page = paginateSlice(tokens, limit, cursor);
          return pickDefined({ repoId: rid, tokens: page.items, nextCursor: page.nextCursor, total: page.total });
        }
        case "list_agentcore_access_keys": {
          requireAdminScope(auth);
          const { listAgentCoreAccessKeys } = await import("./compat/agentcore/routes.ts");
          const { accessKeys } = await listAgentCoreAccessKeys(env, auth);
          const page = paginateSlice(accessKeys, limit, cursor);
          return pickDefined({ accessKeys: page.items, nextCursor: page.nextCursor, total: page.total });
        }
      }
    },
    { scope: "admin" },
  );

  // 2. admin_keys_write
  reg(
    "admin_keys_write",
    "Write admin keys",
    "Create/revoke tenant API keys, repo tokens, or AgentCore access keys (confirm: true required; secrets returned once).",
    schemas.adminKeysWrite,
    WRITE_ANN,
    async (args) => {
      assertConfirmed(args.confirm, args.action);
      switch (args.action) {
        case "create_token": {
          requireAdminScope(auth);
          return createTenantToken(env, auth, { name: args.name, scopes: args.scopes });
        }
        case "revoke_token": {
          requireAdminScope(auth);
          const id = requireField(args.id, "id").trim();
          if (auth.kind === "tenant" && id === auth.keyId && args.revokeSelf !== true) {
            throw apiError(
              "cannot_revoke_active_key",
              "Refusing to revoke the currently authenticating API key without revokeSelf: true",
            );
          }
          return deleteTenantToken(env, auth, id);
        }
        case "create_repo_token": {
          requireAdminScope(auth, "repo:write");
          const rid = requireField(args.repoId, "repoId").trim();
          return createRepoToken(
            env,
            auth,
            rid,
            pickDefined({ mode: args.mode, label: args.label, ttlSeconds: args.ttlSeconds }),
          );
        }
        case "revoke_repo_token": {
          requireAdminScope(auth, "repo:write");
          const rid = requireField(args.repoId, "repoId").trim();
          const tid = requireField(args.tokenId ?? args.id, "tokenId").trim();
          return revokeRepoToken(env, auth, rid, tid);
        }
        case "create_agentcore_access_key": {
          requireAdminScope(auth);
          const { createAgentCoreAccessKey } = await import("./compat/agentcore/routes.ts");
          return createAgentCoreAccessKey(
            env,
            auth,
            pickDefined({ name: args.name, scopes: args.scopes }),
            publicOrigin,
          );
        }
        case "delete_agentcore_access_key": {
          requireAdminScope(auth);
          const { deleteAgentCoreAccessKey } = await import("./compat/agentcore/routes.ts");
          return deleteAgentCoreAccessKey(env, auth, requireField(args.accessKeyId ?? args.id, "accessKeyId"));
        }
      }
    },
    { scope: "admin", sensitive: true },
  );

  // 5. admin_providers_read
  reg(
    "admin_providers_read",
    "Read BYOK providers",
    "List configured tenant or key-scoped provider metadata (no plaintext keys).",
    schemas.adminProvidersRead,
    READ_ANN,
    async ({ action, scope, limit, cursor }) => {
      requireAdminScope(auth, "*");
      if (action === "get_context") return tenantStub.contextStatus();
      const cleanScope = action === "list_key_scope_providers" ? requireField(scope, "scope") : undefined;
      const res = await listProviders(env, auth, cleanScope);
      const page = paginateSlice(res.providers, limit, cursor);
      return pickDefined({
        scope: res.scope,
        providers: page.items,
        nextCursor: page.nextCursor,
        total: page.total,
      });
    },
    { scope: "*" },
  );

  // 6. admin_providers_write
  reg(
    "admin_providers_write",
    "Write BYOK providers",
    "Connect or disconnect Context.dev OAuth, set/delete BYOK provider keys (including context and firecrawl)/URLs or key-scope providers (SSRF-checked, confirm: true required).",
    schemas.adminProvidersWrite,
    WRITE_ANN,
    async (args) => {
      requireAdminScope(auth, "*");
      assertConfirmed(args.confirm, args.action);
      const providerUpsertBody = () =>
        pickDefined({
          apiKey: args.apiKey,
          baseUrl: args.baseUrl,
          modelAliases: args.modelAliases,
          headers: args.headers,
          apiStyle: args.apiStyle,
          models: args.models,
        });
      switch (args.action) {
        case "start_context_oauth": return tenantStub.startContextOAuth();
        case "disconnect_context_oauth": return tenantStub.disconnectContextOAuth();
        case "put_provider":
          return upsertProvider(env, auth, requireField(args.provider, "provider"), providerUpsertBody());
        case "delete_provider":
          return deleteProvider(env, auth, requireField(args.provider, "provider"));
        case "put_key_scope_provider":
          return upsertProvider(
            env,
            auth,
            requireField(args.provider, "provider"),
            providerUpsertBody(),
            requireField(args.scope, "scope"),
          );
        case "delete_key_scope_provider":
          return deleteProvider(env, auth, requireField(args.provider, "provider"), requireField(args.scope, "scope"));
        case "delete_key_scope":
          return deleteKeyScope(env, auth, requireField(args.scope, "scope"));
      }
    },
    { scope: "*", sensitive: true },
  );

  // 7. admin_team_read
  reg(
    "admin_team_read",
    "Read team roster",
    "Read team profile, members, pending invites, and limits (paginated).",
    schemas.adminTeamRead,
    READ_ANN,
    async ({ limit, cursor }) => {
      requireAdminScope(auth, "team:read");
      const view = await getTeamView(env, auth);
      const membersPage = paginateSlice(view.members, limit, cursor);
      const invitesPage = paginateSlice(view.invites, limit, cursor);
      return pickDefined({
        team: view.team,
        you: view.you,
        members: membersPage.items,
        membersTotal: membersPage.total,
        membersNextCursor: membersPage.nextCursor,
        invites: invitesPage.items.map(({ url: _url, ...invite }) => invite),
        invitesTotal: invitesPage.total,
        invitesNextCursor: invitesPage.nextCursor,
        limits: view.limits,
        emailEnabled: view.emailEnabled,
      });
    },
    { scope: "admin" },
  );

  // 8. admin_team_write
  reg(
    "admin_team_write",
    "Write team settings & members",
    "Rename team, create/resend/revoke invites, or change/remove team members (confirm: true required).",
    schemas.adminTeamWrite,
    WRITE_ANN,
    async (args) => {
      assertConfirmed(args.confirm, args.action);
      if (args.action === "remove_member") {
        const target = requireField(args.accountId, "accountId").trim();
        requireAdminScope(auth, auth.accountId && auth.accountId === target ? "team:read" : "team:write");
        await removeTeamMemberFor(env, auth, target, { revokeKeys: args.revokeKeys === true });
        return { removed: true, accountId: target };
      }
      requireAdminScope(auth, "team:write");
      switch (args.action) {
        case "rename_team":
          return renameTeamFor(env, auth, requireField(args.name, "name"));
        case "create_invites":
          return createTeamInvitesFor(env, auth, { emails: requireField(args.emails, "emails"), role: args.role });
        case "resend_invite": {
          const result = await resendTeamInviteFor(env, auth, requireField(args.inviteId, "inviteId"));
          if (result.retryAfter !== undefined) {
            throw apiError("team_invite_rate_limited", `Invite send limit reached; retry after ${result.retryAfter}s`);
          }
          return result;
        }
        case "revoke_invite": {
          const inviteId = requireField(args.inviteId, "inviteId").trim();
          await revokeTeamInviteFor(env, auth, inviteId);
          return { revoked: true, inviteId };
        }
        case "update_member_role":
          return updateTeamMemberRoleFor(env, auth, requireField(args.accountId, "accountId"), requireField(args.role, "role"));
      }
    },
    { scope: "admin", sensitive: true },
  );

  // 9. admin_billing_write
  reg(
    "admin_billing_write",
    "Write billing & top-up",
    "Update monthly cap, create Stripe checkout URL, or configure auto top-up settings/card (confirm: true required).",
    schemas.adminBillingWrite,
    WRITE_ANN,
    async (args) => {
      requireAdminScope(auth, "billing:write");
      assertConfirmed(args.confirm, args.action);
      switch (args.action) {
        case "update_billing": {
          const parsed = billingPatch({
            monthlyCapUsd: args.monthlyCapUsd,
            ...(args.confirmCapEffect !== false ? { confirm: true } : {}),
          });
          const result = await tenantStub.applyBillingPatch(parsed, auth.keyId ?? "");
          if ("effect" in result) {
            const effMsg =
              result.effect && typeof result.effect === "object" && typeof (result.effect as { message?: unknown }).message === "string"
                ? (result.effect as { message: string }).message
                : "Monthly cap change requires confirmCapEffect: true";
            throw new ApiError(409, "charge_unconfirmed", effMsg);
          }
          return result;
        }
        case "create_checkout":
          return createStripeCheckoutForAuth(
            env,
            auth,
            { amountUsd: args.amountUsd, requestId: args.requestId },
            `${publicOrigin}/v2/billing/checkout`,
          );
        case "update_auto_top_up":
        case "start_auto_top_up_card":
        case "complete_auto_top_up_card":
        case "remove_auto_top_up_card": {
          const autoAction =
            args.action === "update_auto_top_up"
              ? "settings"
              : args.action === "start_auto_top_up_card"
                ? "card"
                : args.action === "complete_auto_top_up_card"
                  ? "complete"
                  : "remove";
          const body =
            args.settings ??
            (autoAction === "complete"
              ? pickDefined({ sessionId: args.sessionId })
              : autoAction === "settings"
                ? pickDefined({
                    enabled: args.enabled,
                    thresholdUsd: args.thresholdUsd,
                    amountUsd: args.amountUsd,
                    revision: args.revision,
                  })
                : {});
          const res = await changeAutoTopUpForAuth(
            env,
            auth,
            autoAction,
            body,
            `${publicOrigin}/v2/billing/auto-top-up`,
          );
          if (res === null) throw apiError("not_found", "Auto top-up is not enabled");
          return res;
        }
      }
    },
    { scope: "admin", sensitive: true },
  );

  // 10. admin_import
  reg(
    "admin_import",
    "Import from external platform",
    "Run tenant import from LangGraph, AgentCore, Anthropic Managed Agents, or OpenAI Agents (confirm: true required).",
    schemas.adminImport,
    WRITE_OPEN_ANN,
    async ({ action, confirm, payload }) => {
      assertConfirmed(confirm, action);
      const { dispatch, bearer, exec } = requireDispatch(m);
      const authorization = `Bearer ${bearer}`;
      switch (action) {
        case "langgraph": {
          requireAdminScope(auth, "*");
          const { runLanggraphImportForAuth } = await import("./compat/langgraph/import.ts");
          const { report } = await runLanggraphImportForAuth(
            env,
            auth,
            payload,
            `${publicOrigin}/v2/import/langgraph`,
            authorization,
            dispatch,
          );
          return report;
        }
        case "agentcore": {
          requireAdminScope(auth, "agentcore:write");
          const { runAgentCoreImportForAuth } = await import("./compat/agentcore/routes.ts");
          return runAgentCoreImportForAuth(env, exec, auth, payload, publicOrigin, bearer, (req) => dispatch(req));
        }
        case "anthropic": {
          requireAdminScope(auth, "*");
          const { runAnthropicCompatImport } = await import("./compat/anthropic/routes.ts");
          return runAnthropicCompatImport(
            { env, exec, auth, bearer, origin: publicOrigin, internal: (req) => dispatch(req) },
            payload,
          );
        }
        case "openai": {
          requireAdminScope(auth, "*");
          const { runOpenAICompatImport } = await import("./compat/openai/routes.ts");
          return runOpenAICompatImport(
            { env, exec, auth, bearer, origin: publicOrigin, internal: (req) => dispatch(req) },
            payload,
          );
        }
      }
    },
    { scope: "admin", sensitive: true },
  );
}
