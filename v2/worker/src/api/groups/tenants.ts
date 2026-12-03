import * as Layer from "effect/Layer";
import { verifyAdminHeader } from "../../auth.ts";
import { mintTenantApiKey, randomId } from "../../crypto.ts";
import { recordOpsTenantRegistration } from "../../ops-api.ts";
import { getTenantStub } from "../../tenant-do.ts";
import { ApiError } from "../../types.ts";
import { route, type RouteInput } from "../routes.ts";
import { readJson, webJson } from "../support.ts";

async function createTenant({ env, request }: RouteInput) {
  if (!verifyAdminHeader(env, request)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const body = (await readJson(request).catch(() => ({}))) as {
    name?: string;
    initialCreditsUsd?: number;
    tier?: string;
    monthlyCapUsd?: number;
    concurrencyLimit?: number;
    rateLimitRpm?: number;
    kind?: "self_serve" | "operator_made" | "operator";
  };
  const name = body.name?.trim();
  if (!name) {
    throw new ApiError(400, "invalid_request", "`name` is required");
  }

  const tenantId = randomId("tnt", 8);
  const minted = await mintTenantApiKey(tenantId);
  const profile = await getTenantStub(env, tenantId).initTenant({
    tenantId,
    name,
    tier: body.tier,
    initialCreditsUsd: body.initialCreditsUsd,
    monthlyCapUsd: body.monthlyCapUsd,
    concurrencyLimit: body.concurrencyLimit,
    rateLimitRpm: body.rateLimitRpm,
    keyId: minted.id,
    keyPrefix: minted.prefix,
    keyHash: minted.keyHash,
    // An operator tenant is one of our own products: internal billing, never prepaid (funding-guard.ts).
    billingMode: body.kind === "operator" ? "internal" : "prepaid",
  });

  await recordOpsTenantRegistration(env, {
    tenantId: profile.id,
    name: profile.name,
    kind: body.kind === "operator" || body.kind === "self_serve" ? body.kind : "operator_made",
    createdAt: profile.createdAt,
  });

  return webJson(
    {
      tenantId: profile.id,
      name: profile.name,
      apiKey: minted.token,
      balanceUsd: profile.balanceUsd,
    },
    201,
  );
}

export const tenantRoutes = Layer.mergeAll(
  route("POST", "/v2/tenants", createTenant),
  route("POST", "/v2/admin/tenants", createTenant),
);
