import { importJWK, jwtVerify } from "jose";
import { assertTenantScope, authenticateRequest, parseRequestCredentials } from "./auth.ts";
import { computeRawHmacHex, constantTimeEqual, randomId, sha256Hex } from "./crypto.ts";
import { readStreamBounded } from "./lib/reliable.ts";
import { isProductionRuntime } from "./lib/runtime-env.ts";
import { limits, template, type Acceptance } from "./preview-do.ts";
import { previewPage } from "./preview-page.ts";
import { authRateLimitIp, verifyTurnstile } from "./signup-guard.ts";
import { ApiError, errorResponse, type Env } from "./types.ts";
import type { upsertKeyedAgent } from "./index.ts";

type Verifier = (proof: string) => Promise<Acceptance | undefined>;
const identifier = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(v);

// Internal synthetic protocol only. A live partner verifier needs a separately confirmed contract.
function fixtures(raw: string, invite = false): Verifier {
  return async (proof) => {
    try {
      const key = JSON.parse(raw);
      if (key.kty !== "EC" || key.crv !== "P-256" || "d" in key) return;
      const { payload } = await jwtVerify(proof, await importJWK(key, "ES256"), {
        algorithms: ["ES256"],
        typ: invite ? "preview-invite+jwt" : "preview-fixture+jwt",
        issuer: invite ? "urn:camelrun:invites" : "urn:camelrun:fixture",
        audience: "urn:camelrun:preview",
        requiredClaims: ["iat", "exp"],
        maxTokenAge: invite ? 3600 : 120,
      });
      const { partner, accepted, campaign, acceptedRun, variant } = payload;
      if (invite) {
        if (payload.scope !== "preview:redeem" || partner !== "camelrun") return;
      } else if (partner !== "freebuff" || accepted !== true) return;
      if (identifier(campaign) && identifier(acceptedRun) && identifier(variant)) return { campaign, acceptedRun, variant };
    } catch {
      // Missing, invalid, or stale fixture evidence cannot open a grant.
    }
  };
}

const cookie = "__Host-preview";
const attributes = "; Secure; HttpOnly; SameSite=Strict; Path=/";
const headers = { "Cache-Control": "no-store" };
function result(status: number, body: unknown = {}, set?: string) {
  return Response.json(body, { status, headers: { ...headers, ...(set ? { "Set-Cookie": set } : {}) } });
}

// Use the same SQLite sliding windows as account signup. A missing/unavailable guard must stop admission.
async function allowed(env: Env, key: string, limit: number, windowMs = 60_000) {
  if (!env.SIGNUP_GUARD_DO) throw new Error("Missing preview guard");
  return (await env.SIGNUP_GUARD_DO.getByName("preview:" + key).take(limit, windowMs)).allowed;
}

async function edgeBucket(request: Request, secret: string) {
  const ip = request.headers.get("x-internal-preview-ip");
  if (!ip || !/^[a-fA-F0-9:.]{3,45}$/.test(ip)) return;
  return computeRawHmacHex("preview-ip:" + authRateLimitIp(ip), secret);
}

async function humanGate(
  env: Env,
  request: Request,
  secret: string,
  action: "preview_activate" | "preview_claim",
  token: unknown,
): Promise<Response | string> {
  const bucket = await edgeBucket(request, secret);
  if (!bucket) return result(403);
  const ip = request.headers.get("x-internal-preview-ip")!;
  if (!(await allowed(env, action + ":hard:" + bucket, 12))) return result(429);
  const routine = await allowed(env, action + ":routine:" + bucket, 3);
  if (routine && token === undefined) return bucket;

  const sitekey = env.TURNSTILE_SITE_KEY;
  if (!sitekey?.trim() || !env.TURNSTILE_SECRET?.trim()) return result(503);
  const challenge = () => result(403, { error: "preview_challenge", action, sitekey });
  if (typeof token !== "string" || !token || token.length > 2048) return challenge();
  try {
    await verifyTurnstile(env, { token, ip, action, hostname: new URL(request.url).hostname });
  } catch (err) {
    return err instanceof ApiError && err.status === 403 ? challenge() : result(503);
  }
  // Also serialize successful redemptions during Siteverify's replication window.
  if (!(await allowed(env, "redeemed:" + (await sha256Hex(token)), 1, 300_000))) return challenge();
  return bucket;
}

async function read(request: Request) {
  try {
    const bytes = await readStreamBounded(request.body, request.headers.get("content-length"), 70000);
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    /* malformed or too large */
  }
  return {};
}

// Only the onboarding entry point installs this adapter. No dependency from the deployed Worker.
export function handlePreviewRequest(request: Request, env: Env, ctx: ExecutionContext, create: typeof upsertKeyedAgent) {
  if (env.PREVIEW_ENABLED !== "fixture") return;
  const path = new URL(request.url).pathname;
  const scoped =
    request.headers.get("x-api-key")?.startsWith("preview_") ||
    request.headers.get("authorization")?.startsWith("Bearer preview_");
  if (!path.startsWith("/v2/previews/") && !(scoped && path.startsWith("/anthropic/"))) return;
  return previewRequest(request, env, ctx, create).catch((err) =>
    errorResponse(err instanceof ApiError ? err.status : 503, "preview_unavailable", "Preview unavailable"),
  );
}

export async function previewRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  create: typeof upsertKeyedAgent,
  verify?: Verifier,
) {
  const { pathname, origin } = new URL(request.url);
  const secret = env.PREVIEW_IP_SECRET;
  if (
    isProductionRuntime(env) ||
    env.PREVIEW_ENABLED !== "fixture" ||
    !env.PREVIEW_DO ||
    !identifier(env.PREVIEW_CAMPAIGN) ||
    !secret ||
    secret.trim().length < 32 ||
    (!env.PREVIEW_INVITE_PUBLIC_KEY && !env.PREVIEW_FIXTURE_PUBLIC_KEY && !verify) ||
    !limits(env.PREVIEW_LIMITS)
  )
    return result(404);
  const ledger = env.PREVIEW_DO.getByName("preview:" + env.PREVIEW_CAMPAIGN);
  const post = request.method === "POST";
  if (pathname === "/v2/previews/page" && request.method === "GET") return previewPage();
  const redeem = pathname === "/v2/previews/redeem";
  if ((redeem || pathname === "/v2/previews/issue") && post) {
    const auth = request.headers.get("authorization") ?? "";
    let bucket: string | undefined;
    let source: Acceptance | undefined;
    if (redeem) {
      if (!env.PREVIEW_INVITE_PUBLIC_KEY) return result(404);
      bucket = await edgeBucket(request, secret);
      if (!bucket) return result(403);
      if (!(await allowed(env, "redeem:" + bucket, 12))) return result(429);
      if (!auth.startsWith("Bearer ") || auth.length > 2055) return result(401);
      if (request.headers.has("x-api-key")) return result(400);
      try {
        // A bodyless POST can arrive at the service binding as an empty stream.
        await readStreamBounded(request.body, request.headers.get("content-length"), 0);
      } catch {
        return result(400);
      }
      source = await fixtures(env.PREVIEW_INVITE_PUBLIC_KEY, true)(auth.slice(7));
    } else {
      const partner = env.PREVIEW_PARTNER_SECRET;
      if (!partner || partner.trim().length < 32 || (!env.PREVIEW_FIXTURE_PUBLIC_KEY && !verify)) return result(404);
      if (!constantTimeEqual(auth, "Bearer " + partner)) return result(401);
      if (!(await allowed(env, "issue:freebuff:" + env.PREVIEW_CAMPAIGN, 20))) return result(429);
      const { proof, model } = await read(request);
      if (model !== undefined && model !== template.model) return result(400);
      if (typeof proof === "string" && proof.length <= 2048)
        source = await (verify ?? fixtures(env.PREVIEW_FIXTURE_PUBLIC_KEY!))(proof);
    }
    if (
      !source ||
      source.campaign !== env.PREVIEW_CAMPAIGN ||
      !identifier(source.variant) ||
      !identifier(source.acceptedRun)
    )
      return result(403);
    const issued = await ledger.issue(source, bucket);
    if (issued === "full") return result(429);
    if (issued === "stopped") return result(503);
    return issued ? result(201, issued) : result(409);
  }

  if (pathname === "/v2/previews/claim" && post) {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth, "agent:admin", { disallowOAuth: true });
    const { tenantId, id, turnstileToken } = await read(request);
    const [session, code] = (request.headers.get("x-internal-preview") ?? "").split(".");
    if (auth.kind !== "tenant" || auth.tenantId !== tenantId || !code || session !== id) return result(403);
    const gate = await humanGate(env, request, secret, "preview_claim", turnstileToken);
    if (gate instanceof Response) return gate;
    const credentials = await parseRequestCredentials(env, request);
    if (!(await ledger.take(session, await sha256Hex(code), tenantId))) return result(410);
    const { body } = await create(
      env,
      ctx,
      credentials,
      "preview-" + session,
      { ...template, tools: [], builtins: [], mcpServers: [] },
      { createOnly: true },
    );
    await ledger.complete(session, tenantId, body.id);
    return result(201, { agentId: body.id }, cookie + "=" + attributes + "; Max-Age=0");
  }

  if (pathname === "/v2/previews/browser" && post) {
    if (request.headers.get("origin") !== origin || request.headers.get("x-agent-runtime-console") !== "1")
      return result(403);
    const body = await read(request);
    if (Object.keys(body).some((k) => !["ticket", "prompt", "id", "requestId", "turnstileToken"].includes(k)))
      return result(400);
    const { ticket, prompt, id, requestId, turnstileToken } = body;
    if (requestId !== undefined && !identifier(requestId)) return result(400);
    if (identifier(ticket)) {
      const bucket = await humanGate(env, request, secret, "preview_activate", turnstileToken);
      if (bucket instanceof Response) return bucket;
      const code = randomId("browser", 32);
      const opened = await ledger.exchange(await sha256Hex(ticket), await sha256Hex(code), bucket);
      if (opened === "limited") return result(429);
      if (!opened) return result(410);
      return result(
        200,
        { id: opened.id, expires: opened.expires },
        cookie + "=" + opened.id + "." + code + attributes + "; Max-Age=" + opened.maxAge,
      );
    }
    const match = request.headers.get("cookie")?.match(/(?:^|; *)__Host-preview=(sesn_[a-f0-9]+)\.(browser_[a-f0-9]+)/);
    if (!match || (id !== undefined && id !== match[1])) return result(410);
    if (prompt !== undefined && (typeof prompt !== "string" || !prompt.trim() || id === undefined)) return result(400);
    const reply = await ledger.events(match[1], await sha256Hex(match[2]), prompt, requestId);
    return result(reply.status, { id: match[1], data: reply.data });
  }

  const session = pathname.match(/^\/anthropic\/v1\/sessions\/(sesn_[a-f0-9]+)\/events$/);
  if (!session || (!post && request.method !== "GET")) return result(404);
  let prompt: string | undefined;
  if (post) {
    const body = await read(request);
    if (Object.keys(body).some((k) => k !== "events")) return result(400);
    const { events } = body;
    const event = events?.[0];
    const block = event?.content?.[0];
    if (
      Object.keys(event ?? {}).some((k) => k !== "type" && k !== "content") ||
      Object.keys(block ?? {}).some((k) => k !== "type" && k !== "text") ||
      !Array.isArray(events) ||
      events.length !== 1 ||
      event?.type !== "user.message" ||
      !Array.isArray(event.content) ||
      event.content.length !== 1 ||
      block?.type !== "text" ||
      typeof block.text !== "string" ||
      !block.text.trim()
    )
      return result(400);
    prompt = block.text;
  }
  if (request.headers.has("x-api-key") && request.headers.has("authorization")) return result(401);
  const reply = await ledger.events(
    session[1],
    await sha256Hex(request.headers.get("x-api-key") ?? request.headers.get("authorization")?.slice(7) ?? ""),
    prompt,
    request.headers.get("idempotency-key") ?? undefined,
  );
  return result(reply.status, { data: reply.data, has_more: false, next_page: null });
}
