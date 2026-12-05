/**
 * One `compat_request` Analytics Engine point per request to a vendor facade (`/anthropic`, `/openai/v1`), so we can
 * see which vendor routes customers call, which ones fail, and what they ask for that camelRun does not support.
 *
 * A point holds the vendor, the route template Hono matched (never the raw path: ids stay out), the method, the HTTP
 * status, the error code and, for a not-supported answer, its reason with quoted values and numbers removed, the
 * verified tenant and the latency to the response's headers. Never a body, a header, a query string or content.
 * Columns: `analytics.ts` (`recordCompatRequest`), `v2/docs/MONITORING.md#vendor-facade-requests`.
 */
import { recordCamelRunAnalytics } from "../analytics.ts";
import { authenticateRequest } from "../auth.ts";
import type { Env } from "../types.ts";

export type CompatVendor = "anthropic" | "openai";

/** The error code of a not-supported answer, whichever vendor's facade gave it (OpenAI's own code is `unsupported_parameter`). */
export const NOT_SUPPORTED_CODE = "not_supported";
/** The error code of a request no facade route matched (the apps' catch-all 404). */
export const ROUTE_NOT_FOUND_CODE = "route_not_found";
/** The route template of such a request is its path with id-like segments replaced, after this prefix. */
export const UNMATCHED_PREFIX = "unmatched:";

interface CompatRequestFacts {
  tenantId?: string;
  errorCode?: string;
  reason?: string;
}

const facts = new WeakMap<Request, CompatRequestFacts>();

function factsOf(request: Request): CompatRequestFacts {
  let f = facts.get(request);
  if (!f) facts.set(request, (f = {}));
  return f;
}

/** The tenant whose key the facade verified for this request. Never call it with an unverified key's tenant. */
export function noteCompatTenant(request: Request, tenantId: string): void {
  factsOf(request).tenantId = tenantId;
}

/** The error this request was answered with: its code, and for a not-supported answer what was not supported. */
export function noteCompatError(request: Request, errorCode: string | null | undefined, notSupported?: string): void {
  const f = factsOf(request);
  if (notSupported !== undefined) {
    f.errorCode = NOT_SUPPORTED_CODE;
    f.reason = compatReason(notSupported);
  } else if (errorCode) {
    f.errorCode = errorCode;
  }
}

const KEPT_QUOTED = /^[a-z][a-z_.-]{0,39}$/;

/**
 * A not-supported reason as a low-cardinality label: ids (`agent_01…`), numbers and quoted values are replaced, except
 * quoted lowercase words (a content block type, a prebuilt skill name, a field) that say what was asked for.
 */
export function compatReason(text: string): string {
  return text
    .replace(/'([^']*)'/g, (_m, q: string) => (KEPT_QUOTED.test(q) ? `'${q}'` : "'*'"))
    .replace(/`([^`]*)`/g, (_m, q: string) => (/^[a-z][a-z_.[\]]{0,63}$/.test(q) ? `\`${q}\`` : "`*`"))
    .replace(/\b[a-z]+_[A-Za-z0-9]{8,}\b/g, ":id")
    .replace(/\d+/g, "N")
    .replace(/\s+/g, " ")
    .trim();
}

const KEPT_SEGMENT = /^(?:[a-z][a-z_-]{0,39}|v\d{1,2})$/;
const MAX_SEGMENTS = 8;

/** A path no route matched, with every segment that is not a plain lowercase word (or `v1`) replaced by `:id`. */
export function normalizeCompatPath(path: string): string {
  const segments = path.split("/").filter(Boolean);
  const kept = segments.slice(0, MAX_SEGMENTS).map((s) => (KEPT_SEGMENT.test(s) ? s : ":id"));
  return `/${kept.join("/")}${segments.length > MAX_SEGMENTS ? "/…" : ""}`;
}

/** The route Hono matched, or the normalized path after `unmatched:` when only a catch-all (`*`) did. */
export function compatRouteTemplate(routePath: string, path: string): string {
  if (!routePath || routePath === "*" || routePath === "/*") return `${UNMATCHED_PREFIX}${normalizeCompatPath(path)}`;
  return routePath;
}

export interface CompatRequestRecord {
  vendor: CompatVendor;
  request: Request;
  method: string;
  /** Hono's `routePath(c)` after the handler ran. */
  routePath: string;
  path: string;
  status: number;
  durationMs: number;
  /** The error code to record for a 4xx/5xx the facade noted no error for (`noteCompatError`). */
  fallbackErrorCode: (status: number) => string;
}

/** The `compat_request` point (`analytics.ts`). Best-effort: it never throws. */
export function compatRequestPoint(input: CompatRequestRecord, tenantId: string) {
  const f = facts.get(input.request) ?? {};
  const failed = input.status >= 400;
  return {
    event: "compat_request" as const,
    tenantId,
    agentId: input.vendor,
    runId: input.method.toUpperCase(),
    status: String(input.status) as `${number}`,
    model: compatRouteTemplate(input.routePath, input.path),
    errorCode: failed ? (f.errorCode ?? input.fallbackErrorCode(input.status)) : "",
    errorSummary: failed ? (f.reason ?? "") : "",
    durationMs: input.durationMs,
    httpStatus: input.status,
  };
}

/**
 * Writes the request's point. When the facade answered before verifying a key (a 404 or not-supported route needs
 * none) and the request carries a camelRun tenant key, the key is verified after the response (`waitUntil`) so the
 * point names the tenant that asked; an unverifiable key records no tenant.
 */
export function recordCompatRequest(
  env: Env,
  waitUntil: ((p: Promise<unknown>) => void) | undefined,
  input: CompatRequestRecord,
): void {
  try {
    const known = facts.get(input.request)?.tenantId;
    const point = compatRequestPoint(input, known ?? "");
    const bearer = known ? null : tenantBearer(input.request);
    const unanswered = point.errorCode === ROUTE_NOT_FOUND_CODE || point.errorCode === NOT_SUPPORTED_CODE || input.status === 404;
    if (bearer && unanswered && waitUntil) {
      waitUntil(
        authenticateRequest(env, new Request("https://compat.internal/", { headers: { authorization: `Bearer ${bearer}` } }))
          .then((auth) => (auth.kind === "tenant" ? auth.tenantId : ""), () => "")
          .then((tenantId) => recordCamelRunAnalytics(env, { ...point, tenantId })),
      );
      return;
    }
    recordCamelRunAnalytics(env, point);
  } catch {
    // Analytics never affects the response.
  }
}

function tenantBearer(request: Request): string | null {
  const auth = request.headers.get("authorization");
  const m = auth ? /^Bearer\s+(.+)$/i.exec(auth) : null;
  const token = (m?.[1] ?? request.headers.get("x-api-key") ?? "").trim();
  return token.startsWith("cr_live_") ? token : null;
}
