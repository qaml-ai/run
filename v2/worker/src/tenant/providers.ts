import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite } from "../effect/do-sqlite.ts";
import type { TenantState } from "./runtime.ts";
import { openSecret, sealSecret, vaultSecret } from "../crypto.ts";
import { type DeclaredModelSpec, type ProviderApiStyle, type ProviderCredentials } from "../types.ts";
import { requireProfile, readProfileOrNull } from "./profile.ts";

export type SealedProviderRow = {
  provider: string;
  sealed_api_key: string;
  base_url: string | null;
  model_aliases_json: string | null;
  sealed_headers_json?: string | null;
  api_style?: string | null;
  model_specs_json?: string | null;
  scope?: string | null;
};

// ---- 2. Provider Keys ----

export async function setProviderSecret(
  runtime: TenantState,
  provider: string,
  apiKey: string,
  baseUrl?: string | null,
  modelAliases?: Record<string, string>,
  options?: {
    scope?: string | null;
    headers?: Record<string, string> | null;
    apiStyle?: ProviderApiStyle | null;
    models?: Record<string, DeclaredModelSpec>;
  },
): Promise<{
  provider: string;
  scope?: string;
  baseUrl: string | null;
  apiStyle?: ProviderApiStyle | null;
  modelAliases?: Record<string, string>;
  updated: true;
}> {
  requireProfile(runtime);
  const norm = provider.toLowerCase();
  const scope = options?.scope?.trim() || null;
  const sealed = apiKey ? await sealSecret(apiKey, vaultSecret(runtime.env)) : "";
  const sealedHeaders = options?.headers !== undefined
    ? (options.headers && Object.keys(options.headers).length > 0
      ? await sealSecret(JSON.stringify(options.headers), vaultSecret(runtime.env))
      : null)
    : undefined;
  const apiStyle = options?.apiStyle === undefined ? undefined : (options.apiStyle ?? null);
  const now = runtime.now();
  if (scope) {
    runtime.sql.exec(
      `INSERT INTO scoped_provider_keys (scope, provider, sealed_api_key, base_url, updated_at, model_aliases_json, sealed_headers_json, api_style, model_specs_json)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?11)
       ON CONFLICT(scope, provider) DO UPDATE SET
         model_specs_json = coalesce(excluded.model_specs_json, scoped_provider_keys.model_specs_json),
         sealed_api_key = excluded.sealed_api_key,
         base_url = excluded.base_url,
         updated_at = excluded.updated_at,
         model_aliases_json = coalesce(excluded.model_aliases_json, scoped_provider_keys.model_aliases_json),
         sealed_headers_json = CASE WHEN ?9 = 1 THEN excluded.sealed_headers_json ELSE scoped_provider_keys.sealed_headers_json END,
         api_style = CASE WHEN ?10 = 1 THEN excluded.api_style ELSE scoped_provider_keys.api_style END`,
      scope,
      norm,
      sealed,
      baseUrl ?? null,
      now,
      modelAliases === undefined ? null : JSON.stringify(modelAliases),
      sealedHeaders ?? null,
      apiStyle ?? null,
      options?.headers !== undefined ? 1 : 0,
      options?.apiStyle !== undefined ? 1 : 0,
      options?.models === undefined ? null : JSON.stringify(options.models),
    );
  } else {
    runtime.sql.exec(
      `INSERT INTO provider_keys (provider, sealed_api_key, base_url, updated_at, model_aliases_json, sealed_headers_json, api_style, model_specs_json)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?10)
       ON CONFLICT(provider) DO UPDATE SET
         model_specs_json = coalesce(excluded.model_specs_json, provider_keys.model_specs_json),
         sealed_api_key = excluded.sealed_api_key,
         base_url = excluded.base_url,
         updated_at = excluded.updated_at,
         model_aliases_json = coalesce(excluded.model_aliases_json, provider_keys.model_aliases_json),
         sealed_headers_json = CASE WHEN ?8 = 1 THEN excluded.sealed_headers_json ELSE provider_keys.sealed_headers_json END,
         api_style = CASE WHEN ?9 = 1 THEN excluded.api_style ELSE provider_keys.api_style END`,
      norm,
      sealed,
      baseUrl ?? null,
      now,
      modelAliases === undefined ? null : JSON.stringify(modelAliases),
      sealedHeaders ?? null,
      apiStyle ?? null,
      options?.headers !== undefined ? 1 : 0,
      options?.apiStyle !== undefined ? 1 : 0,
      options?.models === undefined ? null : JSON.stringify(options.models),
    );
  }
  return {
    provider: norm,
    ...(scope ? { scope } : {}),
    baseUrl: baseUrl ?? null,
    ...(apiStyle !== undefined ? { apiStyle } : {}),
    ...(modelAliases && { modelAliases }),
    updated: true,
  };
}

export async function getProviderSecret(runtime: TenantState, provider: string, scope?: string | null): Promise<ProviderCredentials | null> {
  if (!readProfileOrNull(runtime)) return null;
  const row = findSealedProviderRow(runtime, [provider], scope);
  return row && await openProviderCredentials(runtime, row);
}

export async function openProviderCredentials(runtime: TenantState, row: SealedProviderRow): Promise<ProviderCredentials> {
  const headers = row.sealed_headers_json
    ? JSON.parse(await openSecret(row.sealed_headers_json, vaultSecret(runtime.env))) as Record<string, string>
    : undefined;
  return {
    provider: row.provider,
    apiKey: row.sealed_api_key ? await openSecret(row.sealed_api_key, vaultSecret(runtime.env)) : "",
    baseUrl: row.base_url,
    ...(row.model_aliases_json && { modelAliases: JSON.parse(row.model_aliases_json) as Record<string, string> }),
    ...(headers && Object.keys(headers).length > 0 && { headers }),
    ...(row.api_style && { apiStyle: row.api_style as ProviderApiStyle }),
    ...(row.model_specs_json && { models: JSON.parse(row.model_specs_json) as Record<string, DeclaredModelSpec> }),
    ...(row.scope && { scope: row.scope }),
  };
}

const ProviderListRow = Schema.Struct({
  provider: Schema.String,
  base_url: Schema.NullOr(Schema.String),
  api_style: Schema.NullOr(Schema.String),
  model_aliases_json: Schema.NullOr(Schema.String),
  model_specs_json: Schema.NullOr(Schema.String),
  updated_at: Schema.Number,
});
const listProviderRows = Effect.fn("TenantProviders.listProviderRows")(function*(scope: string | null) {
  const db = yield* DoSqlite;
  return yield* (scope
    ? db.queryDecoded(ProviderListRow,
      "SELECT provider, base_url, api_style, model_aliases_json, model_specs_json, updated_at FROM scoped_provider_keys WHERE scope = ?1 ORDER BY provider ASC", scope)
    : db.queryDecoded(ProviderListRow,
      "SELECT provider, base_url, api_style, model_aliases_json, model_specs_json, updated_at FROM provider_keys ORDER BY provider ASC"));
});

export async function listProviders(runtime: TenantState, scope?: string | null): Promise<
  Array<{
    provider: string;
    baseUrl: string | null;
    apiStyle: ProviderApiStyle | null;
    modelAliases?: Record<string, string>;
    models?: Record<string, DeclaredModelSpec>;
    updatedAt: number;
  }>
> {
  requireProfile(runtime);
  const rows = runtime.runSync(listProviderRows(scope?.trim() || null));
  return rows.map((r) => ({
    provider: r.provider,
    baseUrl: r.base_url,
    apiStyle: (r.api_style as ProviderApiStyle | null) ?? null,
    ...(r.model_aliases_json ? { modelAliases: JSON.parse(r.model_aliases_json) as Record<string, string> } : {}),
    ...(r.model_specs_json ? { models: JSON.parse(r.model_specs_json) as Record<string, DeclaredModelSpec> } : {}),
    updatedAt: r.updated_at,
  }));
}

export async function deleteProvider(runtime: TenantState, provider: string, scope?: string | null): Promise<void> {
  requireProfile(runtime);
  const normScope = scope?.trim() || null;
  if (normScope) {
    runtime.sql.exec(
      `DELETE FROM scoped_provider_keys WHERE scope = ?1 AND provider = ?2`,
      normScope,
      provider.toLowerCase(),
    );
  } else {
    runtime.sql.exec(
      `DELETE FROM provider_keys WHERE provider = ?1`,
      provider.toLowerCase(),
    );
  }
}

export async function deleteKeyScope(runtime: TenantState, scope: string): Promise<void> {
  requireProfile(runtime);
  const normScope = scope.trim();
  if (!normScope) return;
  runtime.sql.exec(`DELETE FROM scoped_provider_keys WHERE scope = ?1`, normScope);
}

// ---- 5. Agents Directory (`agents_index`) ----

export function findSealedProviderRow(runtime: TenantState, candidates: string[], scope?: string | null): SealedProviderRow | null {
  const normScope = scope?.trim() || null;
  if (normScope) {
    for (const candidate of candidates) {
      const row = runtime.sql
        .exec<SealedProviderRow>(
          `SELECT scope, provider, sealed_api_key, base_url, model_aliases_json, sealed_headers_json, api_style, model_specs_json
           FROM scoped_provider_keys WHERE scope = ?1 AND provider = ?2 LIMIT 1`,
          normScope,
          candidate.toLowerCase(),
        )
        .toArray()[0];
      if (row) return row;
    }
    return null;
  }
  for (const candidate of candidates) {
    const row = runtime.sql
      .exec<SealedProviderRow>(
        `SELECT provider, sealed_api_key, base_url, model_aliases_json, sealed_headers_json, api_style, model_specs_json
         FROM provider_keys WHERE provider = ?1 LIMIT 1`,
        candidate.toLowerCase(),
      )
      .toArray()[0];
    if (row) return row;
  }
  return null;
}
