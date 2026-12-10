/**
 * Hosted MCP's account, usage, provider, credential metadata, team read, token metadata, and v1 migration tools:
 * - `account_read` (readOnlyHint: true)
 * - `account_settings_write` (readOnlyHint: false, destructiveHint: false)
 *
 * Thin adapter over shared Response-free domain functions; never accepts or returns plaintext secrets.
 */
import { z } from "zod";
import { getAccountSettings, updateAccountSettings } from "./account-settings.ts";
import { readAutoTopUp } from "./billing-stripe.ts";
import {
  getCredential,
  listAudit,
  listCredentials,
  parseCredentialKey,
  parseCredentialPageParams,
  renderCredential,
  type NativeCtx,
} from "./credentials/native.ts";
import { assertTenantScope } from "./auth.ts";
import { apiError } from "./lib/error-codes.ts";
import { CREDENTIAL_SCOPES } from "./lib/scopes.ts";
import { getTeamView, listMyTeams } from "./team-service.ts";
import { readTenantUsage } from "./tenant-usage.ts";
import {
  dismissV1Migration,
  getV1MigrationStatus,
  listTenantProviders,
  listTenantTokens,
} from "./tenant/account-view.ts";
import type { getTenantStub } from "./tenant-rpc.ts";
import type { AuthContext, Env } from "./types.ts";

type TenantStub = ReturnType<typeof getTenantStub>;
type ToolAnn = { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean; idempotentHint?: boolean };
type RegisterFn = <S extends z.ZodRawShape>(
  name: string,
  title: string,
  description: string,
  inputSchema: S,
  annotations: ToolAnn,
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
  options: { scope: string | readonly string[]; disallowOAuth?: boolean; skipCap?: boolean },
) => void;

export interface AccountToolDeps {
  env: Env;
  auth: AuthContext;
  tenantStub: TenantStub;
  publicOrigin: string;
  register: RegisterFn;
}

export const MAX_ACCOUNT_REPLY_BYTES = 40_000;

const ACCOUNT_REPLY_HEAD = [
  "action",
  "scope",
  "key",
  "total",
  "totalMembers",
  "totalInvites",
  "limit",
  "cursor",
  "nextCursor",
  "truncated",
] as const;

const utf8 = new TextEncoder();
const jsonBytes = (value: unknown) => utf8.encode(JSON.stringify(value)).byteLength;
const PAGE_DEFAULT = 50;
const PAGE_MAX = 200;

function parseOffsetCursor(cursor?: string): number {
  if (cursor === undefined || cursor === "") return 0;
  const trimmed = cursor.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw apiError("invalid_cursor", `Invalid pagination cursor '${cursor}'`);
  }
  return parsed;
}

function pageSlice<T>(items: readonly T[], limit?: number, cursor?: string) {
  const pageLimit = Math.min(PAGE_MAX, Math.max(1, Math.floor(limit ?? PAGE_DEFAULT)));
  const offset = parseOffsetCursor(cursor);
  const sliced = items.slice(offset, offset + pageLimit);
  const nextOffset = offset + sliced.length;
  return {
    limit: pageLimit,
    offset,
    total: items.length,
    items: sliced,
    nextCursor: nextOffset < items.length ? String(nextOffset) : undefined,
  };
}

export function assertAccountActionScope(
  auth: AuthContext,
  scope: string | readonly string[],
): void {
  assertTenantScope(auth, scope, { disallowOAuth: true });
}

/**
 * Bounds an account MCP reply to `maxBytes` of valid compact JSON. Fixed metadata and pagination keys come first so
 * readers always see totals and cursors before data arrays; oversized arrays/strings are halved until it fits.
 */
export function boundAccountReply(
  reply: Record<string, unknown>,
  restHint: string,
  opts?: { maxBytes?: number; offsetArrayKey?: string; offset?: number },
): Record<string, unknown> {
  const maxBytes = opts?.maxBytes ?? MAX_ACCOUNT_REPLY_BYTES;
  const head: Record<string, unknown> = {};
  const scalars: Record<string, unknown> = {};
  const arrays: Record<string, unknown[]> = {};
  const headSet = new Set<string>(ACCOUNT_REPLY_HEAD);

  for (const k of ACCOUNT_REPLY_HEAD) if (reply[k] !== undefined) head[k] = reply[k];
  for (const [k, v] of Object.entries(reply)) {
    if (headSet.has(k) || v === undefined) continue;
    if (Array.isArray(v)) arrays[k] = v;
    else scalars[k] = v;
  }

  const notes: Record<string, string> = { ...(head.truncated as Record<string, string> | undefined) };
  const assemble = () => {
    const out: Record<string, unknown> = {};
    for (const k of ACCOUNT_REPLY_HEAD) {
      if (k === "truncated") {
        if (Object.keys(notes).length) out.truncated = notes;
      } else if (head[k] !== undefined) {
        out[k] = head[k];
      }
    }
    return Object.assign(out, scalars, arrays);
  };

  const originalLen: Record<string, number> = {};
  while (jsonBytes(assemble()) > maxBytes) {
    const arrayKeys = Object.keys(arrays).filter((k) => arrays[k].length > 0);
    const scalarKeys = Object.keys(scalars);
    if (!arrayKeys.length && !scalarKeys.length) break;

    let targetKey = "";
    let targetIsArray = false;
    let maxSize = -1;
    for (const k of arrayKeys) {
      const sz = jsonBytes(arrays[k]);
      if (sz > maxSize) {
        maxSize = sz;
        targetKey = k;
        targetIsArray = true;
      }
    }
    for (const k of scalarKeys) {
      const sz = jsonBytes(scalars[k]);
      if (sz > maxSize) {
        maxSize = sz;
        targetKey = k;
        targetIsArray = false;
      }
    }
    if (!targetKey) break;

    if (targetIsArray) {
      const arr = arrays[targetKey]!;
      originalLen[targetKey] ??= arr.length;
      if (arr.length > 1) {
        const kept = arr.slice(0, Math.floor(arr.length / 2));
        arrays[targetKey] = kept;
        if (targetKey === opts?.offsetArrayKey && opts.offset !== undefined) {
          head.nextCursor = String(opts.offset + kept.length);
          notes[targetKey] = `kept first ${kept.length} of ${originalLen[targetKey]}; pass cursor or read ${restHint}`;
        } else {
          if (targetKey === "credentials" || targetKey === "events") delete head.nextCursor;
          notes[targetKey] = `kept first ${kept.length} of ${originalLen[targetKey]}; pass smaller limit or read ${restHint}`;
        }
      } else {
        arrays[targetKey] = [];
        if (targetKey === opts?.offsetArrayKey && opts.offset !== undefined) {
          head.nextCursor = String(opts.offset);
        } else if (targetKey === "credentials" || targetKey === "events") {
          delete head.nextCursor;
        }
        notes[targetKey] = `left out (too large for one reply); read ${restHint}`;
      }
      continue;
    }

    const val = scalars[targetKey];
    if (typeof val === "string" && val.length >= 120) {
      originalLen[targetKey] ??= val.length;
      scalars[targetKey] = `${val.slice(0, Math.floor(val.length / 2))}…`;
      notes[targetKey] = `kept first ${Math.floor(val.length / 2)} of ${originalLen[targetKey]} chars; read ${restHint}`;
    } else {
      delete scalars[targetKey];
      notes[targetKey] = `left out (too large for one reply); read ${restHint}`;
    }
  }

  return assemble();
}

export function registerAccountTools(d: AccountToolDeps): void {
  if (d.auth.kind === "oauth") return;
  const tenantId = d.auth.tenantId;
  const readAnn = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const writeAnn = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  const nativeCtx = (): NativeCtx => ({ env: d.env, tenantId, tenant: d.tenantStub });

  d.register(
    "account_read",
    "Read account configuration and metadata",
    "Read account configuration, usage, providers, credentials metadata, team roster/memberships, tokens metadata, and v1 migration status (tenant API keys only; never returns secrets or invite links).",
    {
      action: z.enum([
        "get_settings",
        "get_usage",
        "get_auto_top_up",
        "list_providers",
        "list_credentials",
        "get_credential",
        "credential_audit",
        "get_team",
        "list_my_teams",
        "list_tokens",
        "v1_migration",
      ]),
      days: z.number().int().min(1).max(365).optional().describe("get_usage: lookback days (1-365, default 30)"),
      by: z.enum(["agent"]).optional().describe("get_usage: pass 'agent' for per-agent breakdown"),
      agent: z.string().min(1).optional().describe("get_usage: filter to one agent id or key (not with by)"),
      keyScope: z.string().min(1).max(100).optional().describe("list_providers: optional BYOK key scope"),
      key: z.string().min(1).max(128).optional().describe("get_credential / credential_audit: credential key"),
      limit: z.number().int().min(1).max(PAGE_MAX).optional().describe("Page size (default 50, max 200; max 100 for credentials)"),
      cursor: z.string().min(1).optional().describe("Pagination cursor from previous nextCursor"),
    },
    readAnn,
    async (args) => {
      switch (args.action) {
        case "get_settings": {
          assertAccountActionScope(d.auth, "tenant:read");
          const settings = await getAccountSettings(d.env, tenantId);
          return boundAccountReply({ action: "get_settings", ...settings }, "GET /v2/settings");
        }
        case "get_usage": {
          assertAccountActionScope(d.auth, "billing:read");
          const pageLimit = Math.min(PAGE_MAX, Math.max(1, Math.floor(args.limit ?? PAGE_DEFAULT)));
          const offset = parseOffsetCursor(args.cursor);
          if (args.by === "agent") {
            const usage = await readTenantUsage(d.env, tenantId, {
              days: args.days,
              by: "agent",
              agent: args.agent,
              limit: Math.min(1000, offset + pageLimit),
            }) as {
              days: unknown[];
              agents: unknown[];
              otherAgents: { count: number } | null;
              unattributed: unknown;
              attributedSince: string | null;
            };
            const total = usage.agents.length + (usage.otherAgents?.count ?? 0);
            const page = usage.agents.slice(offset, offset + pageLimit);
            const nextOffset = offset + page.length;
            const nextCursor = nextOffset < total && nextOffset < 1000 ? String(nextOffset) : undefined;
            return boundAccountReply(
              {
                action: "get_usage",
                total,
                limit: pageLimit,
                ...(args.cursor ? { cursor: args.cursor } : {}),
                ...(nextCursor ? { nextCursor } : {}),
                attributedSince: usage.attributedSince,
                otherAgents: usage.otherAgents,
                unattributed: usage.unattributed,
                agents: page,
                days: usage.days,
              },
              "GET /v2/usage?by=agent",
              { offsetArrayKey: "agents", offset },
            );
          }
          const usage = (await readTenantUsage(d.env, tenantId, { days: args.days, agent: args.agent })) as { days: unknown[] };
          const page = pageSlice(usage.days, args.limit, args.cursor);
          return boundAccountReply(
            {
              action: "get_usage",
              total: page.total,
              limit: page.limit,
              ...(args.cursor ? { cursor: args.cursor } : {}),
              ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
              days: page.items,
            },
            "GET /v2/usage",
            { offsetArrayKey: "days", offset: page.offset },
          );
        }
        case "get_auto_top_up": {
          assertAccountActionScope(d.auth, "billing:read");
          const state = await readAutoTopUp(d.env, d.auth, `${d.publicOrigin}/v2/billing/auto-top-up`);
          if (state === null) throw apiError("not_found", "Auto top-up is not enabled for this account");
          return boundAccountReply({ action: "get_auto_top_up", ...state }, "GET /v2/billing/auto-top-up");
        }
        case "list_providers": {
          assertAccountActionScope(d.auth, "*");
          const res = await listTenantProviders(d.env, tenantId, args.keyScope);
          const page = pageSlice(res.providers, args.limit, args.cursor);
          const restHint = res.scope !== undefined ? `GET /v2/key-scopes/${res.scope}/providers` : "GET /v2/providers";
          return boundAccountReply(
            {
              action: "list_providers",
              ...(res.scope !== undefined ? { scope: res.scope } : {}),
              total: page.total,
              limit: page.limit,
              ...(args.cursor ? { cursor: args.cursor } : {}),
              ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
              providers: page.items,
            },
            restHint,
            { offsetArrayKey: "providers", offset: page.offset },
          );
        }
        case "list_credentials": {
          assertAccountActionScope(d.auth, CREDENTIAL_SCOPES);
          const pageParams = parseCredentialPageParams({ limit: args.limit, cursor: args.cursor });
          const page = await listCredentials(nativeCtx(), pageParams);
          return boundAccountReply(
            {
              action: "list_credentials",
              limit: pageParams.limit,
              ...(args.cursor ? { cursor: args.cursor } : {}),
              ...(page.next ? { nextCursor: page.next } : {}),
              credentials: page.credentials.map(renderCredential),
            },
            "GET /v2/credentials",
          );
        }
        case "get_credential": {
          assertAccountActionScope(d.auth, CREDENTIAL_SCOPES);
          if (!args.key) throw apiError("invalid_request", "Provide `key` (credential key name)");
          const key = parseCredentialKey(args.key);
          const cred = renderCredential(await getCredential(nativeCtx(), key));
          return boundAccountReply({ action: "get_credential", ...cred }, `GET /v2/credentials/${key}`);
        }
        case "credential_audit": {
          assertAccountActionScope(d.auth, CREDENTIAL_SCOPES);
          if (!args.key) throw apiError("invalid_request", "Provide `key` (credential key name)");
          const key = parseCredentialKey(args.key);
          const pageParams = parseCredentialPageParams({ limit: args.limit, cursor: args.cursor });
          const page = await listAudit(nativeCtx(), key, pageParams);
          return boundAccountReply(
            {
              action: "credential_audit",
              key,
              limit: pageParams.limit,
              ...(args.cursor ? { cursor: args.cursor } : {}),
              ...(page.next ? { nextCursor: page.next } : {}),
              events: page.events,
            },
            `GET /v2/credentials/${key}/audit`,
          );
        }
        case "get_team": {
          const view = await getTeamView(d.env, d.auth);
          const page = pageSlice(view.members, args.limit, args.cursor);
          const invites = view.invites.map(({ url: _url, ...invite }) => invite);
          return boundAccountReply(
            {
              action: "get_team",
              totalMembers: page.total,
              totalInvites: invites.length,
              limit: page.limit,
              ...(args.cursor ? { cursor: args.cursor } : {}),
              ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
              team: view.team,
              you: view.you,
              limits: view.limits,
              emailEnabled: view.emailEnabled,
              members: page.items,
              invites,
            },
            "GET /v2/team",
            { offsetArrayKey: "members", offset: page.offset },
          );
        }
        case "list_my_teams": {
          const res = await listMyTeams(d.env, d.auth);
          const page = pageSlice(res.teams, args.limit, args.cursor);
          return boundAccountReply(
            {
              action: "list_my_teams",
              total: page.total,
              limit: page.limit,
              ...(args.cursor ? { cursor: args.cursor } : {}),
              ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
              teams: page.items,
            },
            "GET /v2/me/teams",
            { offsetArrayKey: "teams", offset: page.offset },
          );
        }
        case "list_tokens": {
          assertAccountActionScope(d.auth, ["tokens:read", "tokens:write", "admin"]);
          const tokens = await listTenantTokens(d.env, d.auth);
          const page = pageSlice(tokens, args.limit, args.cursor);
          return boundAccountReply(
            {
              action: "list_tokens",
              total: page.total,
              limit: page.limit,
              ...(args.cursor ? { cursor: args.cursor } : {}),
              ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
              tokens: page.items,
            },
            "GET /v2/tokens",
            { offsetArrayKey: "tokens", offset: page.offset },
          );
        }
        case "v1_migration": {
          assertAccountActionScope(d.auth, "*");
          const status = await getV1MigrationStatus(d.env, tenantId);
          return boundAccountReply({ action: "v1_migration", ...status }, "GET /v2/me/v1-migration");
        }
      }
    },
    {
      scope: ["tenant:read", "billing:read", ...CREDENTIAL_SCOPES, "team:read", "tokens:read", "tokens:write", "admin", "*"],
      disallowOAuth: true,
      skipCap: true,
    },
  );

  d.register(
    "account_settings_write",
    "Update account settings",
    "Update account settings (update_settings: requires confirm: true, sets defaultModel or setup) or dismiss the v1 migration notice (dismiss_v1_migration). Tenant API keys only.",
    {
      action: z.enum(["update_settings", "dismiss_v1_migration"]),
      defaultModel: z.string().min(1).nullable().optional().describe("update_settings: account default model ID or null"),
      setup: z.enum(["skipped", "done"]).nullable().optional().describe("update_settings: onboarding setup state or null"),
      confirm: z.boolean().optional().describe("Required true for update_settings"),
    },
    writeAnn,
    async (args) => {
      switch (args.action) {
        case "update_settings": {
          assertAccountActionScope(d.auth, "*");
          if (args.confirm !== true) {
            throw apiError(
              "confirmation_required",
              "update_settings changes account-wide settings (such as defaultModel); call again with confirm: true to apply.",
            );
          }
          const patch: Record<string, unknown> = {};
          if (args.defaultModel !== undefined) patch.defaultModel = args.defaultModel;
          if (args.setup !== undefined) patch.setup = args.setup;
          const updated = await updateAccountSettings(d.env, tenantId, patch);
          return boundAccountReply({ action: "update_settings", ...updated }, "PATCH /v2/settings");
        }
        case "dismiss_v1_migration": {
          assertAccountActionScope(d.auth, "*");
          const res = await dismissV1Migration(d.env, tenantId);
          return boundAccountReply({ action: "dismiss_v1_migration", ...res }, "POST /v2/me/v1-migration/dismiss");
        }
      }
    },
    { scope: "*", disallowOAuth: true, skipCap: true },
  );
}
