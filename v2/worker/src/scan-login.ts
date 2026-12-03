import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  SCAN_LOGIN_HEADERS,
  parseScanLoginIps,
  readScanLoginHandoff,
  scanLoginForbidden,
  scanLoginNotFound,
  scanLoginTokenHash,
  scanLoginUnavailable,
} from "../../shared/scan-login.ts";
import { primaryHostname } from "../../shared/public-hosts.ts";
import { bytesToHex, constantTimeEqual, toBase64Url } from "./crypto.ts";
import { BadRequestError, ServiceUnavailableError, type DomainError } from "./effect/errors.ts";
import { CONSOLE_ACCOUNTS_DO_NAME, getTenantStub, isScanLoginTenantId, platformCreditReserve } from "./tenant-do.ts";
import type { Env } from "./types.ts";

export const SCAN_LOGIN_ADMIN_PATH = "/__scan/admin";

const decodeAdminInput = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Union([
  Schema.Struct({ action: Schema.Literal("token_revoke"), id: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)) }),
  Schema.Struct({ action: Schema.Unknown.check(Schema.makeFilter((action) => action !== "token_revoke")) }),
])), { onExcessProperty: "error" });

const invalidRequest = () => new BadRequestError({ code: "invalid_request", message: "Invalid scan login request" });

function scanOperation<A>(run: () => Promise<A>): Effect.Effect<A, ServiceUnavailableError> {
  return Effect.tryPromise({
    try: run,
    catch: () => new ServiceUnavailableError({ code: "scan_login_unavailable", message: "scan login unavailable" }),
  });
}

/** Scan login answers only on the primary public hostname (`PUBLIC_HOSTNAMES`); unset, it answers nowhere. */
function isPrimaryOrigin(origin: string, env: Env): boolean {
  const host = primaryHostname(env);
  return !!host && origin === `https://${host}`;
}

function configuredAccount(env: Env): string | null {
  const tenantId = env.SCAN_LOGIN_USER?.trim();
  return tenantId && isScanLoginTenantId(tenantId) ? tenantId : null;
}

function loginSettings(env: Env) {
  const secret = env.SCAN_LOGIN_SECRET?.trim();
  const ips = parseScanLoginIps(env.SCAN_LOGIN_IPS);
  return secret && ips.size && env.CONSOLE_SESSION_SECRET?.trim() ? { secret, ips } : null;
}

const hasAccountConflict = Effect.fn("ScanLogin.hasAccountConflict")(function*(env: Env, tenantId: string) {
  const appTenants = env.APP_RUNTIME_CREDIT_TENANT_IDS?.split(",").map((id) => id.trim());
  return !!platformCreditReserve(env, tenantId) || !!appTenants?.includes(tenantId) ||
    (yield* scanOperation(() => getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).hasScanLoginAccountConflict(tenantId)));
});

// V2-L7: The route is reached via the dedicated edge Worker service binding.
const redeemScanLogin = Effect.fn("ScanLogin.redeem")(function*(request: Request, env: Env) {
  const url = new URL(request.url);
  const tenantId = configuredAccount(env);
  const settings = loginSettings(env);
  if (request.method !== "GET" || !isPrimaryOrigin(url.origin, env) || !tenantId || !settings) {
    return scanLoginNotFound();
  }

  const handoff = yield* scanOperation(() => readScanLoginHandoff(request, settings.secret, settings.ips));
  if (!handoff || (yield* hasAccountConflict(env, tenantId))) return scanLoginForbidden();
  const cookie = yield* scanOperation(() => getTenantStub(env, tenantId).redeemScanLoginToken(handoff.hash, handoff.ip, url.href));
  if (!cookie) return scanLoginForbidden();
  return new Response(null, {
    status: 303,
    headers: { ...SCAN_LOGIN_HEADERS, Location: "/console/", "Set-Cookie": cookie },
  });
});

function adminJson(result: object, status = 200): Response {
  return Response.json(result, { status, headers: SCAN_LOGIN_HEADERS });
}

const scanLoginAdmin = Effect.fn("ScanLogin.admin")(function*(request: Request, env: Env) {
  const tenantId = configuredAccount(env);
  const adminToken = env.SCAN_LOGIN_ADMIN_TOKEN;
  if (!tenantId || !adminToken?.trim() || adminToken === env.ADMIN_SECRET
      || adminToken === env.SCAN_LOGIN_SECRET?.trim() || adminToken === env.CONSOLE_SESSION_SECRET
      || request.method !== "POST" || request.url.includes("?")
      || !isPrimaryOrigin(new URL(request.url).origin, env)) {
    return scanLoginNotFound();
  }
  const provided = /^Bearer ([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!provided || !constantTimeEqual(provided, adminToken)) {
    return adminJson({ error: "unauthorized" }, 401);
  }

  const body = yield* Effect.tryPromise({ try: () => request.text(), catch: invalidRequest });
  const input = yield* decodeAdminInput(body).pipe(Effect.mapError(invalidRequest));
  const tenant = getTenantStub(env, tenantId);
  if (input.action === "account_remove") return adminJson({ removed: yield* scanOperation(() => tenant.removeScanLoginAccount()) });
  if ("id" in input) return adminJson({ revoked: yield* scanOperation(() => tenant.revokeScanLoginToken(input.id)) });
  if (yield* hasAccountConflict(env, tenantId)) return adminJson({ error: "account_conflict" }, 409);

  switch (input.action) {
    case "account_list":
      return adminJson(yield* scanOperation(() => tenant.listScanLoginAccounts()));
    case "account_create": {
      const result = yield* scanOperation(() => tenant.createScanLoginAccount(tenantId));
      return result ? adminJson(result) : adminJson({ error: "account_conflict" }, 409);
    }
    case "token_mint": {
      const settings = loginSettings(env);
      if (!settings) return scanLoginNotFound();
      const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
      const id = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
      const hash = yield* scanOperation(() => scanLoginTokenHash(settings.secret, token));
      const expiresAt = yield* scanOperation(() => tenant.storeScanLoginToken(id, hash));
      return expiresAt ? adminJson({ id, token, expiresAt }) : scanLoginNotFound();
    }
    default:
      return yield* invalidRequest();
  }
});

function runScanLogin(effect: Effect.Effect<Response, DomainError>): Promise<Response> {
  return Effect.runPromise(effect.pipe(
    Effect.catchTag("BadRequestError", ({ code }) => Effect.sync(() => adminJson({ error: code }, 400))),
    // Never put request headers, crypto errors or database errors in logs or responses.
    Effect.catchCause(() => Effect.sync(scanLoginUnavailable)),
    Effect.withTracerEnabled(false),
  ));
}

export function handleScanLogin(request: Request, env: Env): Promise<Response> {
  return runScanLogin(redeemScanLogin(request, env));
}

export function handleScanLoginAdmin(request: Request, env: Env): Promise<Response> {
  return runScanLogin(scanLoginAdmin(request, env));
}
