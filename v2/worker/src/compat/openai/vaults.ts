import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import { randomId } from "../../crypto.ts";
import type { EgressSecretBinding } from "../../lib/egress-secrets.ts";
import type { McpServerSpec } from "../../types.ts";
import {
  bearerHeadersEffect,
  bindingFingerprint,
  bindSessionCredentialsEffect,
  bindSessionEnvCredentialsEffect,
  egressBindingsFor,
  envBindingFingerprint,
  MAX_SESSION_VAULTS,
  registerVaultCrudRoutes,
  resolveSessionVaultsEffect,
  runVault,
  vaultOAuthRefs,
  type VaultListQuery,
  type VaultScope,
} from "../vaults.ts";
import { invalid, notFound, OpenAICompatError } from "./errors.ts";
import { normalizeMetadata, type AgentConfigShape, type Json, type McpSecrets } from "./mapping.ts";
import type { Ctx, OpenAIRequest, OpenAIRoute } from "./routes.ts";

export function vaultScope(ctx: Ctx): VaultScope {
  return {
    env: ctx.env,
    tenantId: ctx.auth.tenantId,
    tenant: ctx.tenant,
    prefix: "oai",
    errors: {
      invalid: (m, param) => invalid(m, param ?? null),
      notFound: (kind, id) => notFound(kind === "vault" ? "vault" : "credential", id),
      conflict: (m, param) => new OpenAICompatError(409, "conflict_error", m, "conflict", param ?? null),
      unavailable: (m) => new OpenAICompatError(503, "server_error", m, "service_unavailable", null),
    },
  };
}

function vaultName(raw: unknown, param: string, required: boolean): string | null | undefined {
  if (raw === undefined) {
    if (required) throw invalid(`\`${param}\` is required.`, param);
    return undefined;
  }
  if (raw === null && !required) return null;
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || new TextEncoder().encode(name).length > 256) throw invalid(`\`${param}\` must be 1 to 256 bytes after trimming.`, param);
  return name;
}

function listQuery(c: OpenAIRequest): VaultListQuery {
  const rawLimit = c.url.searchParams.get("limit");
  const limit = rawLimit === null ? 20 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid("`limit` must be an integer from 1 to 100.", "limit");
  const order = c.url.searchParams.get("order") ?? "desc";
  if (order !== "asc" && order !== "desc") throw invalid("`order` must be asc or desc.", "order");
  const url = c.url;
  const statuses = new Set([...url.searchParams.getAll("status"), ...url.searchParams.getAll("status[]")]);
  for (const s of statuses) if (s !== "active" && s !== "archived") throw invalid("`status` must be active or archived.", "status");
  const metadata: Record<string, string> = {};
  for (const [k, v] of url.searchParams) {
    const m = /^metadata\[(.{1,64})\]$/.exec(k);
    if (m) metadata[m[1]!] = v;
  }
  return {
    afterId: url.searchParams.get("after") || null,
    limit, order,
    keep: (item) => {
      if (statuses.size > 0 && !statuses.has(item.archived_at ? "archived" : "active")) return false;
      return Object.entries(metadata).every(([k, v]) => item.metadata[k] === v);
    },
  };
}

export function registerVaultRoutes(
  route: OpenAIRoute,
  readBody: (c: OpenAIRequest) => Effect.Effect<Json, unknown>,
): void {
  registerVaultCrudRoutes<OpenAIRequest>((method, path, handle) => {
    route(method, path, (ctx, c) => handle(vaultScope(ctx), c));
  }, {
    readBody,
    id: (kind) => randomId(kind === "vault" ? "vault" : "cred", 12),
    name: (body, kind) => vaultName(body.name, "name", kind === "credential"),
    metadata: (raw) => normalizeMetadata(raw),
    json: HttpServerResponse.jsonUnsafe,
    listQuery,
  });
}

// ---- Sessions ----

/**
 * A session document's vaults and what its MCP tools are bound to (no secret). `ids` are all the vaults the session
 * uses: its stored environment's (`environment_ids`, first) and then its own `vault_ids`.
 */
export interface SessionVaults {
  ids: string[];
  bound: Record<string, string>;
  /** The vaults of the stored environment the session was created from (`environment_id`); kept on update. */
  environment_ids?: string[];
  /** MCP tool label → the `mcp_oauth` credential bound to it (no secret). */
  oauth?: Record<string, string>;
  /** `environment_variable` credentials in the session's sandbox: secret_name → credential id (`envBindingFingerprint`). */
  env?: Record<string, string>;
}

/** `vault_ids` on a session create or update: active vaults of this tenant (404 for an unknown one). */
export function sessionVaultIds(ctx: Ctx, raw: unknown): Promise<string[]> {
  return runVault(resolveSessionVaultsEffect(vaultScope(ctx), raw));
}

/** OpenAI's limit of vaults on a stored environment (`POST /agents/environments`). */
export const MAX_ENVIRONMENT_VAULTS = 10;

/**
 * `vault_ids` of `POST /agents/environments`: at most 10 (OpenAI's limit) active vaults of this tenant. An unknown
 * id, or another tenant's (which this tenant cannot see), is a 404; an archived vault a 400.
 */
export async function environmentVaultIds(ctx: Ctx, raw: unknown): Promise<string[]> {
  if (Array.isArray(raw) && new Set(raw).size > MAX_ENVIRONMENT_VAULTS) {
    throw invalid(`\`vault_ids\` holds at most ${MAX_ENVIRONMENT_VAULTS} vaults on an environment.`, "vault_ids");
  }
  return runVault(resolveSessionVaultsEffect(vaultScope(ctx), raw));
}

/**
 * A session's vaults: its stored environment's (checked again now: one deleted or archived since the environment was
 * created is a 404 or 400 naming `environment.environment_id`) and its own, without repeats, at most
 * `MAX_SESSION_VAULTS` in all. Undefined when there are none.
 */
export async function combineSessionVaults(ctx: Ctx, inherited: string[], own: string[], checkInherited: boolean): Promise<SessionVaults | undefined> {
  let envIds = inherited;
  if (inherited.length > 0 && checkInherited) {
    try {
      envIds = await runVault(resolveSessionVaultsEffect(vaultScope(ctx), inherited, "environment.environment_id"));
    } catch (err) {
      // A vault of the stored environment that is gone: OpenAI's 404, naming the environment.
      if (err instanceof OpenAICompatError && err.status === 404) {
        throw new OpenAICompatError(404, err.type, `${err.message} (a vault of the session's environment)`, err.code, "environment.environment_id");
      }
      throw err;
    }
  }
  const ids = [...new Set([...envIds, ...own])];
  if (ids.length > MAX_SESSION_VAULTS) {
    throw invalid(`A session uses at most ${MAX_SESSION_VAULTS} vaults, its environment's (${envIds.length}) and its own included.`, "vault_ids");
  }
  if (ids.length === 0) return undefined;
  return { ids, bound: {}, ...(envIds.length > 0 ? { environment_ids: envIds } : {}) };
}

function mcpTools(config: AgentConfigShape) {
  return config.tools
    .filter((t) => t.type === "mcp")
    .map((t) => ({
      name: t.server_label as string,
      url: (t.transport as Json).server_url as string,
      credentialId: (t.credential_id as string | null | undefined) ?? null,
    }));
}

/**
 * The MCP credentials of a session's config with its vault credentials applied (a bound tool's `Authorization` is the
 * vault's). `strict` refuses a `credential_id` that is not an attached credential for the tool's URL, and an ambiguous
 * match; when re-resolving before a turn it is false (such a tool then gets no vault credential). Records the binding
 * on `doc.vaults`. The result is used for the agent's config only: it is never sealed into the session document.
 */
export async function withVaultSecrets(
  ctx: Ctx,
  doc: { config: AgentConfigShape; vaults?: SessionVaults },
  secrets: McpSecrets,
  strict: boolean,
): Promise<McpSecrets> {
  const tools = mcpTools(doc.config);
  const ids = doc.vaults?.ids ?? [];
  const s = vaultScope(ctx);
  const bound = await runVault(bindSessionCredentialsEffect(s, ids, tools, { rule: "unique", strict, param: "agent.tools" }));
  const oauth = Object.fromEntries([...vaultOAuthRefs(s, bound)].map(([label, ref]) => [label, ref.credentialId]));
  if (doc.vaults) {
    const { oauth: _old, ...rest } = doc.vaults;
    doc.vaults = { ...rest, ids, bound: bindingFingerprint(bound), ...(Object.keys(oauth).length > 0 ? { oauth } : {}) };
  }
  if (bound.size === 0) return secrets;
  const out: McpSecrets = { ...secrets };
  for (const [label, value] of await runVault(bearerHeadersEffect(s, bound))) {
    const kept = Object.fromEntries(Object.entries(out[label] ?? {}).filter(([k]) => k.toLowerCase() !== "authorization"));
    out[label] = { ...kept, Authorization: value };
  }
  return out;
}

/**
 * The agent body's MCP servers with the `vaultOAuth` reference of each one bound to an `mcp_oauth` credential
 * (`doc.vaults.oauth`, recorded by `withVaultSecrets`), so the agent's MCP client refreshes its token on a 401.
 */
export function withVaultOAuthRefs<T extends { mcpServers: McpServerSpec[] }>(body: T, vaults: SessionVaults | undefined): T {
  const oauth = vaults?.oauth ?? {};
  return {
    ...body,
    mcpServers: body.mcpServers.map((m) => (oauth[m.name] && m.headers ? { ...m, vaultOAuth: { facade: "oai" as const, credentialId: oauth[m.name]! } } : m)),
  };
}

/** Whether a session's vault binding changed since it was recorded (a credential rotated, added or deleted). */
export async function vaultBindingChanged(ctx: Ctx, doc: { config: AgentConfigShape; vaults?: SessionVaults }): Promise<boolean> {
  if (!doc.vaults?.ids.length) return false;
  const bound = await runVault(bindSessionCredentialsEffect(vaultScope(ctx), doc.vaults.ids, mcpTools(doc.config), { rule: "unique", strict: false }));
  return JSON.stringify(bindingFingerprint(bound)) !== JSON.stringify(doc.vaults.bound);
}

/** What `withVaultEnv` needs of a session document. */
interface EnvSessionDoc {
  vaults?: SessionVaults;
  environment: { type: string; network?: unknown; env?: Record<string, string> };
}

/**
 * The session's `environment_variable` credentials as its agent's `egressSecrets` (placeholders kept from `previous`
 * for the same credential), recording the binding on `doc.vaults.env`; null when it has none. OpenAI's rules, `strict`
 * only (a create or update; when re-resolving before a turn a broken name is dropped): each `secret_name` is unique
 * among the attached credentials and is not also in `environment.env`; the environment's network is not `disabled`;
 * a credential with `unrestricted` networking needs `restricted` access with explicit `allowed_domains`.
 */
export async function withVaultEnv(ctx: Ctx, doc: EnvSessionDoc, previous: readonly EgressSecretBinding[], strict: boolean): Promise<EgressSecretBinding[] | null> {
  return Effect.runPromise(withVaultEnvEffect(ctx, doc, previous, strict));
}

const withVaultEnvEffect = Effect.fn("OpenAIVault.bindEnvironment")(function*(
  ctx: Ctx, doc: EnvSessionDoc, previous: readonly EgressSecretBinding[], strict: boolean,
) {
  const ids = doc.vaults?.ids ?? [];
  if (ids.length === 0) return null;
  const s = vaultScope(ctx);
  const bound = yield* bindSessionEnvCredentialsEffect(s, ids, { rule: "unique", strict, param: "vault_ids" });
  const net = (doc.environment.network ?? { access: "enabled" }) as { access?: string; allowed_domains?: string[] };
  for (const [name, c] of [...bound]) {
    const problem =
      Object.hasOwn(doc.environment.env ?? {}, name)
        ? [`\`environment.env\` also sets '${name}', the secret_name of vault credential '${c.id}'.`, "environment.env"]
        : doc.environment.type !== "openai_hosted"
          ? ["environment_variable vault credentials need an `openai_hosted` environment.", "environment"]
          : net.access === "disabled"
            ? [`\`network.access\` is disabled, so vault credential '${c.id}' (${name}) could never be used.`, "environment.network.access"]
            : c.networking?.type === "unrestricted" && !(net.access === "restricted" && (net.allowed_domains?.length ?? 0) > 0)
              ? [`Vault credential '${c.id}' (${name}) has unrestricted networking, which needs \`network.access: restricted\` with explicit \`allowed_domains\`.`, "environment.network"]
              : null;
    if (!problem) continue;
    if (strict) return yield* Effect.fail(invalid(problem[0]!, problem[1]!));
    bound.delete(name);
  }
  if (doc.vaults) doc.vaults = { ...doc.vaults, env: envBindingFingerprint(bound) };
  return bound.size > 0 ? egressBindingsFor(s, bound, previous) : null;
});

/** Whether the session's environment variable credentials changed since recorded (one added or deleted). */
export const vaultEnvChangedEffect = Effect.fn("OpenAIVault.environmentChanged")(function*(ctx: Ctx, doc: EnvSessionDoc) {
  if (!doc.vaults?.ids.length) return Object.keys(doc.vaults?.env ?? {}).length > 0;
  const copy: EnvSessionDoc = { vaults: { ...doc.vaults }, environment: doc.environment };
  yield* withVaultEnvEffect(ctx, copy, [], false);
  return JSON.stringify(copy.vaults!.env ?? {}) !== JSON.stringify(doc.vaults.env ?? {});
});
