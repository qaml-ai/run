import { apiError } from "../lib/error-codes.ts";
import { fetchChecked, FetchError } from "../lib/reliable.ts";
import { redactSecretPatterns } from "../lib/secret-patterns.ts";

export interface BasinSqlEnv {
  BASIN_SQL_WAREHOUSE?: string;
  BASIN_SQL_AUTH_TOKEN?: string;
  BASIN_SQL_ENDPOINT?: string;
}

export type BasinSqlColumn = { name: string; type: string };
export type BasinSqlMetrics = { bytesScanned: number; filesScanned: number; rowsRead: number; durationMs: number };
export type BasinSqlResult = {
  schema: BasinSqlColumn[];
  rows: Array<Record<string, unknown>>;
  metrics: BasinSqlMetrics;
};

function parseWarehouse(env: BasinSqlEnv) {
  const warehouse = env.BASIN_SQL_WAREHOUSE?.trim() ?? "";
  const split = warehouse.indexOf("_");
  const accountId = warehouse.slice(0, split);
  const bucketName = warehouse.slice(split + 1);
  const valid = /^[A-Za-z0-9_-]+$/;
  if (split < 1 || !valid.test(accountId) || !valid.test(bucketName)) return null;
  return { warehouse, accountId, bucketName };
}

export function isBasinSqlConfigured(env: BasinSqlEnv): boolean {
  return !!parseWarehouse(env) && !!env.BASIN_SQL_AUTH_TOKEN?.trim();
}

function unavailable(reason: string) {
  return apiError("analytics_backend_unavailable", `Analytics query backend unavailable: ${reason}`);
}

/** A bare origin uses /api/v1. Any other path is the API prefix, with trailing slashes removed. */
export function basinSqlUrl(env: BasinSqlEnv): { url: string; warehouse: string } {
  const parts = parseWarehouse(env);
  if (!parts) throw unavailable("invalid Basin SQL warehouse");
  const { warehouse, accountId, bucketName } = parts;
  let endpoint: URL | null = null;
  try {
    endpoint = new URL(env.BASIN_SQL_ENDPOINT?.trim() || "https://api.sql.cloudflarestorage.com");
  } catch {
    endpoint = null;
  }
  if (!endpoint || !["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw unavailable("invalid Basin SQL endpoint");
  }
  const prefix = endpoint.pathname === "/" ? "/api/v1" : endpoint.pathname.replace(/\/+$/, "");
  const path = `/accounts/${encodeURIComponent(accountId)}/basin-sql/query/${encodeURIComponent(bucketName)}`;
  return { url: endpoint.origin + prefix + path, warehouse };
}

type BasinResponse = {
  success: boolean;
  errors?: Array<{ code?: number | string; message?: string }>;
  result?: {
    schema: BasinSqlColumn[];
    rows: BasinSqlResult["rows"];
    metrics?: Record<string, number | string>;
  } | null;
};

function rejectionMessage(errors: BasinResponse["errors"], token: string): string {
  const message = errors?.find((error) => typeof error?.message === "string")?.message?.trim();
  // Never forward an echoed header, credential or URL from an upstream diagnostic.
  if (!message || message.includes(token) || /authorization|bearer\s|https?:\/\//i.test(message)) {
    return "Basin SQL rejected the query";
  }
  return redactSecretPatterns(message).replace(/\s+/g, " ").slice(0, 512);
}

export async function executeBasinSql(
  env: BasinSqlEnv,
  query: string,
  opts?: { timeoutMs?: number; maxBytes?: number },
): Promise<BasinSqlResult> {
  if (!isBasinSqlConfigured(env)) throw unavailable("Basin SQL warehouse or token is not configured");
  const { url, warehouse } = basinSqlUrl(env);
  const token = env.BASIN_SQL_AUTH_TOKEN!.trim();
  let response;
  try {
    response = await fetchChecked(url, {
      timeoutMs: opts?.timeoutMs ?? 25_000,
      maxBytes: opts?.maxBytes ?? 4 * 1024 * 1024,
      label: "basin sql query",
      okStatuses: [200, 400, 401, 403, 422],
      init: {
        method: "POST",
        redirect: "manual",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ warehouse, query }),
      },
    });
  } catch (error) {
    // FetchError diagnostics can contain upstream response bodies.
    const reason = error instanceof FetchError ? (error.status ? `HTTP ${error.status}` : error.kind) : "request failed";
    throw unavailable(reason);
  }

  const unauthorized = "unauthorized (check Basin SQL / R2 SQL permissions)";
  if (response.status === 401 || response.status === 403) throw unavailable(unauthorized);
  let parsed: BasinResponse;
  try {
    parsed = response.json<BasinResponse>();
  } catch {
    throw unavailable("invalid Basin SQL response");
  }
  const errors = Array.isArray(parsed?.errors) ? parsed.errors : [];
  if (errors.some((error) => Number(error?.code) === 80013)) throw unavailable(unauthorized);
  if ((response.status === 400 || response.status === 422) && parsed?.success === false) {
    throw apiError("sql_query_rejected", rejectionMessage(errors, token));
  }
  const result = parsed?.result;
  if (response.status !== 200 || parsed?.success !== true || !Array.isArray(result?.schema) || !Array.isArray(result.rows)) {
    throw unavailable("invalid Basin SQL response");
  }
  const m = result.metrics;
  return {
    schema: result.schema,
    rows: result.rows,
    metrics: {
      bytesScanned: Number(m?.bytes_scanned ?? 0),
      filesScanned: Number(m?.files_scanned ?? 0),
      rowsRead: Number(m?.rows_read ?? 0),
      durationMs: Number(m?.duration_ms ?? 0),
    },
  };
}
