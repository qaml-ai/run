import * as Layer from "effect/Layer";
import { SVG_RENDER_LIMITS } from "../../../../svg-renderer/limits.ts";
import { assertTenantScope, authenticateRequest, hasScope } from "../../auth.ts";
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
import { ApiError, type Env } from "../../types.ts";
import { route } from "../routes.ts";
import { webJson } from "../support.ts";

const MEDIA_READ_SCOPES = ["media:read", "repo:read", "agent:read", "mcp"] as const;

async function getImage(env: Env, request: Request, id: string) {
  const search = new URL(request.url).searchParams;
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

export const mediaRoutes = Layer.mergeAll(
  route("POST", "/v2/transcriptions", async ({ request, env }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth);
    return handleTranscriptionRequest(env, auth.tenantId, request);
  }),
  route("POST", "/v2/speech", async ({ request, env }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth);
    return handleSpeechRequest(env, auth.tenantId, request);
  }),
  route("GET", "/v2/voices/search", async ({ request, env }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth);
    return handleVoiceSearchRequest(env, auth.tenantId, request);
  }),
  route("POST", "/v2/moderations/images", async ({ request, env }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth);
    return handleImageModerationRequest(env, auth.tenantId, request);
  }),
  route("POST", "/v2/images", async ({ request, env }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth);
    return handleImageGenerateRequest(env, auth.tenantId, request);
  }),
  route("POST", "/v2/media", async ({ request, env }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth);
    return handleMediaUploadRequest(env, auth.tenantId, request);
  }),
  route("DELETE", "/v2/media/:id", async ({ request, env, params }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth);
    return handleMediaDeleteRequest(env, auth.tenantId, params.id);
  }),
  route("POST", "/v2/images/render", async ({ request, env, executionCtx }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth);
    const body = await readSvgRequest(request);
    if (!body || typeof body !== "object" || body.format !== undefined && body.format !== "png") {
      throw new ApiError(400, "invalid_svg", "Supply an SVG and select PNG output");
    }
    const startedAt = Date.now();
    const deadline = {
      deadlineAt: startedAt + SVG_RENDER_LIMITS.renderTimeoutMs,
      timeoutMs: SVG_RENDER_LIMITS.renderTimeoutMs,
    };
    const tenantStub = getTenantStub(env, auth.tenantId);
    let rendered: Awaited<ReturnType<typeof renderSvg>>;
    try {
      const files = await resolveRenderFiles(env, auth.tenantId, body.files, deadline);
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
  }),
  route("GET", "/v2/images/:id", ({ request, env, params }) => getImage(env, request, params.id)),
  route("GET", "/v2/media/:id", ({ request, env, params }) => getImage(env, request, params.id)),
);
