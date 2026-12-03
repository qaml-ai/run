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
import { CONSOLE_ACCOUNTS_DO_NAME, getTenantStub, isScanLoginTenantId, platformCreditReserve } from "./tenant-do.ts";
import type { Env } from "./types.ts";

export const SCAN_LOGIN_ADMIN_PATH = "/__scan/admin";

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

async function hasAccountConflict(env: Env, tenantId: string): Promise<boolean> {
  const appTenants = env.APP_RUNTIME_CREDIT_TENANT_IDS?.split(",").map((id) => id.trim());
  return !!platformCreditReserve(env, tenantId) || !!appTenants?.includes(tenantId)
    || await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).hasScanLoginAccountConflict(tenantId);
}

// V2-L7: The route is reached via the dedicated edge Worker service binding.
export async function handleScanLogin(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const tenantId = configuredAccount(env);
  let settings: ReturnType<typeof loginSettings>;
  try {
    settings = loginSettings(env);
  } catch {
    // A secret SECRET_SOURCES reads from Secrets Store could not be read: a fixed response, as for every failure here.
    return scanLoginUnavailable();
  }
  if (request.method !== "GET" || !isPrimaryOrigin(url.origin, env) || !tenantId || !settings) {
    return scanLoginNotFound();
  }

  try {
    const handoff = await readScanLoginHandoff(request, settings.secret, settings.ips);
    if (!handoff || await hasAccountConflict(env, tenantId)) return scanLoginForbidden();
    const cookie = await getTenantStub(env, tenantId).redeemScanLoginToken(handoff.hash, handoff.ip, url.href);
    if (!cookie) return scanLoginForbidden();
    return new Response(null, {
      status: 303,
      headers: { ...SCAN_LOGIN_HEADERS, Location: "/console/", "Set-Cookie": cookie },
    });
  } catch {
    // Never put request headers, crypto errors or database errors in logs or responses.
    return scanLoginUnavailable();
  }
}

function adminJson(result: object, status = 200): Response {
  return Response.json(result, { status, headers: SCAN_LOGIN_HEADERS });
}

export async function handleScanLoginAdmin(request: Request, env: Env): Promise<Response> {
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

  const input: unknown = await request.json().catch(() => null);
  if (!input || typeof input !== "object" || Array.isArray(input) || !("action" in input)) {
    return adminJson({ error: "invalid_request" }, 400);
  }
  const { action, ...args } = input as Record<string, unknown>;
  if (action === "token_revoke"
    ? Object.keys(args).length !== 1 || typeof args.id !== "string" || !/^[a-f0-9]{32}$/.test(args.id)
    : Object.keys(args).length !== 0) {
    return adminJson({ error: "invalid_request" }, 400);
  }

  try {
    const tenant = getTenantStub(env, tenantId);
    if (action === "account_remove") return adminJson({ removed: await tenant.removeScanLoginAccount() });
    if (action === "token_revoke") return adminJson({ revoked: await tenant.revokeScanLoginToken(args.id as string) });
    if (await hasAccountConflict(env, tenantId)) return adminJson({ error: "account_conflict" }, 409);

    switch (action) {
      case "account_list":
        return adminJson(await tenant.listScanLoginAccounts());
      case "account_create": {
        const result = await tenant.createScanLoginAccount(tenantId);
        return result ? adminJson(result) : adminJson({ error: "account_conflict" }, 409);
      }
      case "token_mint": {
        const settings = loginSettings(env);
        if (!settings) return scanLoginNotFound();
        const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
        const id = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
        const hash = await scanLoginTokenHash(settings.secret, token);
        const expiresAt = await tenant.storeScanLoginToken(id, hash);
        return expiresAt ? adminJson({ id, token, expiresAt }) : scanLoginNotFound();
      }
      default:
        return adminJson({ error: "invalid_request" }, 400);
    }
  } catch {
    return scanLoginUnavailable();
  }
}
