import type { Context } from "hono";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type AuthContext, type Env } from "./types.ts";

type C = Context<{ Bindings: Env }>;
type Json = Record<string, unknown>;
export type TenantRouteFn = (
  scope: string | readonly string[],
  fn: (c: C, auth: AuthContext) => Response | Promise<Response>,
) => (c: C) => Promise<Response>;

export function storeContext(c: C, auth: AuthContext) {
  return { env: c.env, tenantId: auth.tenantId, tenant: getTenantStub(c.env, auth.tenantId) };
}

export function parseBoolQuery(raw: string | undefined, def: boolean): boolean {
  if (raw === undefined || raw === "") return def;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new ApiError(400, "invalid_request", `Expected boolean query value, got '${raw}'`);
}

export function parseIntQuery(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new ApiError(400, "invalid_request", `'${name}' must be an integer`);
  return n;
}

export async function readBody(c: C, optional = false): Promise<Json> {
  const text = await c.req.text();
  if (!text.trim()) {
    if (optional) return {};
    throw new ApiError(400, "invalid_request", "JSON request body is required");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_json", "Request body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  return parsed as Json;
}

export function withStoreErrors(toApiError: (err: unknown) => ApiError) {
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      throw toApiError(err);
    }
  };
}
