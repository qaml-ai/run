import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { SVG_RENDER_LIMITS } from "../../../../svg-renderer/limits.ts";
import { authenticateRequest, hasScope } from "../../auth.ts";
import {
  handleImageGenerateRequest,
  handleImageGetRequest,
  handleImageModerationRequest,
  handleSpeechRequest,
  handleTranscriptionRequest,
  handleVoiceSearchRequest,
} from "../../media.ts";
import {
  handleMediaDeleteRequest,
  handleMediaUploadRequest,
  readSvgRequest,
  recordSvgRenderUsage,
  renderSvg,
  resolveRenderFiles,
} from "../../svg-render.ts";
import { getTenantStub } from "../../tenant-do.ts";
import type { DomainError } from "../../effect/errors.ts";
import { ApiError, type Env } from "../../types.ts";
import { route, tenantRoute } from "../routes.ts";
import { requestQuery, webJson } from "../support.ts";

const MEDIA_READ_SCOPES = ["media:read", "repo:read", "agent:read", "mcp"] as const;

async function getImage(env: Env, request: Request, id: string) {
  const search = requestQuery(request);
  const exp = search.get("exp") ?? undefined;
  const sig = search.get("sig") ?? undefined;
  const hasSignedParams = Boolean(exp && sig);
  let tenantId: string | undefined;
  let requireSignedUrl = false;

  if (request.headers.get("Authorization")) {
    let auth: Awaited<ReturnType<typeof authenticateRequest>> | null = null;
    try {
      auth = await authenticateRequest(env, request);
    } catch (err) {
      if (!hasSignedParams || !(err instanceof ApiError) || err.status !== 401) {
        throw err;
      }
      // A client may attach a default/unrelated Bearer header when fetching a signed URL;
      // fall through to signed URL verification below.
    }
    if (auth) {
      tenantId = auth.tenantId;
      if (auth.kind === "agent" || !hasScope(auth, MEDIA_READ_SCOPES)) {
        if (!hasSignedParams) {
          throw new ApiError(
            403,
            "forbidden",
            auth.kind === "agent"
              ? "Agent-scoped tokens require a signed URL to read media"
              : "Missing required scope: media:read",
          );
        }
        requireSignedUrl = true;
      }
    }
  }
  return handleImageGetRequest(env, id, tenantId, {
    exp,
    sig,
    requireSignedUrl,
  });
}

const isPng = Schema.is(Schema.Literal("png"));

function mediaRoute(
  method: "GET" | "POST",
  path: `/${string}`,
  handle: (env: Env, tenantId: string, request: Request) => Promise<Response> | Effect.Effect<Response, DomainError>,
) {
  return tenantRoute(method, path, ({ request, env, auth }) => handle(env, auth.tenantId, request));
}

export const mediaRoutes = Layer.mergeAll(
  mediaRoute("POST", "/v2/transcriptions", handleTranscriptionRequest),
  mediaRoute("POST", "/v2/speech", handleSpeechRequest),
  mediaRoute("GET", "/v2/voices/search", handleVoiceSearchRequest),
  mediaRoute("POST", "/v2/moderations/images", handleImageModerationRequest),
  mediaRoute("POST", "/v2/images", handleImageGenerateRequest),
  mediaRoute("POST", "/v2/media", handleMediaUploadRequest),
  tenantRoute("DELETE", "/v2/media/:id", ({ env, auth, params }) =>
    handleMediaDeleteRequest(env, auth.tenantId, params.id)),
  tenantRoute("POST", "/v2/images/render", ({ request, env, executionCtx, auth }) =>
    readSvgRequest(request).pipe(Effect.flatMap((value) => Effect.tryPromise({
      try: () => renderImage(value, env, auth.tenantId, executionCtx),
      catch: (error) => error,
    })))),
  route("GET", "/v2/images/:id", ({ request, env, params }) => getImage(env, request, params.id)),
  route("GET", "/v2/media/:id", ({ request, env, params }) => getImage(env, request, params.id)),
);

async function renderImage(value: unknown, env: Env, tenantId: string, executionCtx: ExecutionContext) {
  const body = value as { format?: unknown; files?: unknown; svg?: unknown } | null;
  if (!body || typeof body !== "object" || body.format !== undefined && !isPng(body.format)) {
    throw new ApiError(400, "invalid_svg", "Supply an SVG and select PNG output");
  }
  const startedAt = Date.now();
  const deadline = {
    deadlineAt: startedAt + SVG_RENDER_LIMITS.renderTimeoutMs,
    timeoutMs: SVG_RENDER_LIMITS.renderTimeoutMs,
  };
  const tenantStub = getTenantStub(env, tenantId);
  let rendered: Awaited<ReturnType<typeof renderSvg>>;
  try {
    const files = await resolveRenderFiles(env, tenantId, body.files, deadline);
    rendered = await renderSvg(env, body.svg, files, deadline);
  } catch (error) {
    executionCtx.waitUntil(recordSvgRenderUsage(tenantStub, Date.now() - startedAt, "POST /v2/images/render", {
      ok: false,
      code: error instanceof ApiError ? error.code : "internal_error",
    }));
    throw error;
  }
  // Usage is recorded off the response path: the caller gets the PNG without waiting on the TenantDO call.
  executionCtx.waitUntil(recordSvgRenderUsage(tenantStub, Date.now() - startedAt, "POST /v2/images/render"));
  const headers = rendered.fallbackScripts?.length
    ? { "X-Fallback-Scripts": rendered.fallbackScripts.join(",") }
    : undefined;
  return webJson(rendered, 200, headers);
}
