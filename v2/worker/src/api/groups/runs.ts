import * as Layer from "effect/Layer";
import { assertTenantScope, authenticateRequest } from "../../auth.ts";
import { randomId } from "../../crypto.ts";
import { runDecisionClassifier, type DecisionEndpointRequest } from "../../decisions.ts";
import { EGRESS_DEADLINES, withDeadline } from "../../lib/egress.ts";
import { languageInput } from "../../lib/language.ts";
import { executeStatelessRun, parseStatelessRunImages, type StatelessRunInput } from "../../stateless-run.ts";
import { getTenantStub } from "../../tenant-do.ts";
import { ApiError } from "../../types.ts";
import { route } from "../routes.ts";
import { readJson, webJson } from "../support.ts";

export const statelessRunRoutes = Layer.mergeAll(
  route("POST", "/v2/runs", async ({ request, env }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth, "agent:run");
    const body = (await readJson(request)) as StatelessRunInput;
    if ((body as { browserCredentials?: unknown }).browserCredentials !== undefined) {
      throw new ApiError(400, "invalid_request", "`browserCredentials` apply to an agent's browser sessions (POST /v2/agents/:id/runs); a stateless run has none");
    }
    if (body.language !== undefined) {
      body.language = languageInput(body.language);
    }
    // Same gate as an agent run: tenant rate limit and a busy slot for the run's duration. Balance and BYOK
    // resolution happen inside executeStatelessRun, before the first model call.
    const tenant = getTenantStub(env, auth.tenantId);
    const leaseId = randomId("srun", 8);
    await tenant.checkRateLimit("runs");
    const slot = await tenant.acquireSlot(leaseId, leaseId);
    try {
      const out = await executeStatelessRun(env, auth.tenantId, body, request.signal, false, undefined, slot.defaultModel);
      return webJson(out);
    } finally {
      // The lease expires on its own (600 s) if this release is lost; nothing about money depends on it.
      await tenant.releaseSlot(leaseId).catch((error) => {
        console.warn(JSON.stringify({ event: "stateless_run_slot_release_failed", leaseId, error: error instanceof Error ? error.message : String(error) }));
      });
    }
  }),

  route("POST", "/v2/runs/text", async ({ request, env }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth, "agent:run");
    if (auth.tenantId !== env.BUILDER_CUTOVER_CREDIT_TENANT_ID) {
      throw new ApiError(404, "not_found", "Text runs are unavailable for this tenant");
    }
    const key = request.headers.get("idempotency-key")?.toLowerCase();
    if (!key || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(key)) {
      throw new ApiError(400, "invalid_request", "Text runs require a UUID v4 Idempotency-Key");
    }
    const body = await readJson(request).catch(() => null) as {
      input?: string;
      instructions?: string;
      language?: unknown;
      outputSchema?: Record<string, unknown>;
      timeoutMs?: number;
      model?: string;
      images?: unknown;
    } | null;
    const { input, instructions, language, outputSchema, timeoutMs, model, images } = body ?? {};
    const trimmedModel = model === undefined ? undefined : (typeof model === "string" ? model.trim() : null);
    if (typeof input !== "string" || !input.trim() || (instructions !== undefined && typeof instructions !== "string") ||
        (trimmedModel !== undefined && !trimmedModel) ||
        typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000 ||
        (outputSchema !== undefined && (outputSchema?.type !== "object" || outputSchema.additionalProperties !== true ||
          Object.keys(outputSchema).length !== 2))) {
      throw new ApiError(400, "invalid_request", "Text runs need text, a deadline of at most 60000 ms, and optionally JSON object output");
    }
    const validatedLanguage = language !== undefined ? languageInput(language) : undefined;
    const validatedImages = parseStatelessRunImages(images);
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([request.signal, deadline]);
    const tenant = getTenantStub(env, auth.tenantId);
    const leaseId = randomId("srun", 8);
    let acquired = false;
    try {
      // New duplicate claims use their own name. Existing tenant objects can still be on an older
      // version during deferred upgrades, so they only receive the original billing and quota RPCs.
      await getTenantStub(env, `camelrun:text-run-admission:${auth.tenantId}`).claimTextRun(key);
      await tenant.checkRateLimit("runs");
      const slot = await tenant.acquireSlot(leaseId, leaseId, timeoutMs);
      acquired = true;
      signal.throwIfAborted();
      const reply = await executeStatelessRun(env, auth.tenantId, {
        input,
        instructions,
        ...(validatedLanguage !== undefined ? { language: validatedLanguage } : {}),
        outputSchema,
        model: trimmedModel ?? undefined,
        ...(validatedImages
          ? { images: validatedImages.map(({ contentType, base64 }) => ({ mediaType: contentType, data: base64 })) }
          : {}),
        maxSteps: 1,
      }, signal, true, undefined, slot.defaultModel);
      signal.throwIfAborted();
      return webJson(reply);
    } catch (error) {
      if (deadline.aborted) throw new ApiError(408, "deadline_exceeded", "The model exceeded its deadline");
      throw error;
    } finally {
      if (acquired) await tenant.releaseSlot(leaseId).catch(() => {});
    }
  }),

  route("POST", "/v2/decisions", async ({ request, env }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth, "agent:run");
    const body = await readJson(request).catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
    }
    const out = await runDecisionClassifier(
      env,
      auth.tenantId,
      body as DecisionEndpointRequest,
      withDeadline(EGRESS_DEADLINES.decisionsMs, request.signal),
    );
    return webJson(out);
  }),
);
