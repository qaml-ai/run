import { assertTenantScope, authenticateRequest, parseRequestCredentials } from "./auth.ts";
import { computeRawHmacHex, constantTimeEqual, randomId, sha256Hex } from "./crypto.ts";
import { readStreamBounded } from "./lib/reliable.ts";
import { isProductionRuntime } from "./lib/runtime-env.ts";
import { limits, template, type Acceptance } from "./preview-do.ts";
import { previewPage } from "./preview-page.ts";
import type { Env } from "./types.ts";
import type { upsertKeyedAgent } from "./index.ts";

type Verifier = (proof: string) => Promise<Acceptance | undefined>;
const identifier = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(v);

// An opaque receipt indexes server-controlled fixtures. No interpretation of ad clicks or UTM parameters.
function fixtures(raw: string): Verifier {
  return async (proof) => {
    const entries = JSON.parse(raw);
    if (Object.hasOwn(entries, proof)) return entries[proof];
  };
}

const cookie = "__Host-preview";
const attributes = "; Secure; HttpOnly; SameSite=Strict; Path=/";
const headers = { "Cache-Control": "no-store" };
function result(status: number, body: unknown = {}, set?: string) {
  return Response.json(body, { status, headers: { ...headers, ...(set ? { "Set-Cookie": set } : {}) } });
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

export async function previewRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  create: typeof upsertKeyedAgent,
  verify?: Verifier,
) {
  const { pathname, origin } = new URL(request.url);
  const secret = env.PREVIEW_PARTNER_SECRET;
  if (
    isProductionRuntime(env) ||
    env.PREVIEW_ENABLED !== "fixture" ||
    !env.PREVIEW_DO ||
    !identifier(env.PREVIEW_CAMPAIGN) ||
    !secret ||
    secret.trim().length < 32 ||
    (!env.PREVIEW_FIXTURES && !verify) ||
    !limits(env.PREVIEW_LIMITS)
  )
    return result(404);
  const ledger = env.PREVIEW_DO.getByName("freebuff:" + env.PREVIEW_CAMPAIGN);
  const post = request.method === "POST";
  if (pathname === "/v2/previews/page" && request.method === "GET") return previewPage();
  if (pathname === "/v2/previews/issue" && post) {
    if (!constantTimeEqual(request.headers.get("authorization") ?? "", "Bearer " + secret)) return result(401);
    const { proof, model } = await read(request);
    if (model !== undefined && model !== template.model) return result(400);
    const source = identifier(proof) && (await (verify ?? fixtures(env.PREVIEW_FIXTURES!))(proof));
    if (
      !source ||
      source.campaign !== env.PREVIEW_CAMPAIGN ||
      !identifier(source.variant) ||
      !identifier(source.acceptedRun)
    )
      return result(403);
    const issued = await ledger.issue(source);
    return issued ? result(201, issued) : result(409);
  }

  if (pathname === "/v2/previews/claim" && post) {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth, "agent:admin", { disallowOAuth: true });
    const { tenantId, id } = await read(request);
    const [session, code] = (request.headers.get("x-internal-preview") ?? "").split(".");
    if (auth.kind !== "tenant" || auth.tenantId !== tenantId || !code || session !== id) return result(403);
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
    const { ticket, prompt, id, requestId, model } = await read(request);
    if (model !== undefined || (requestId !== undefined && !identifier(requestId))) return result(400);
    if (identifier(ticket)) {
      const code = randomId("browser", 32);
      const ip = request.headers.get("x-internal-preview-ip");
      if (!ip || !/^[a-fA-F0-9:.]{3,45}$/.test(ip)) return result(403);
      const bucket = await computeRawHmacHex("preview-ip:" + ip, secret);
      const opened = await ledger.exchange(await sha256Hex(ticket), await sha256Hex(code), bucket);
      if (opened === "limited") return result(429);
      if (!opened) return result(410);
      return result(
        200,
        opened,
        cookie +
          "=" +
          opened.id +
          "." +
          code +
          attributes +
          "; Max-Age=" +
          Math.max(0, Math.ceil((opened.expires - Date.now()) / 1000)),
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
  const reply = await ledger.events(
    session[1],
    await sha256Hex(request.headers.get("x-api-key") ?? request.headers.get("authorization")?.slice(7) ?? ""),
    prompt,
    request.headers.get("idempotency-key") ?? undefined,
  );
  return result(reply.status, { data: reply.data, has_more: false, next_page: null });
}
