import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { randomId } from "../../crypto.ts";
import { runDecisionClassifier, type DecisionEndpointRequest } from "../../decisions.ts";
import { EGRESS_DEADLINES, withDeadline } from "../../lib/egress.ts";
import { languageInput } from "../../lib/language.ts";
import { executeStatelessRun, parseStatelessRunImages, type StatelessRunInput } from "../../stateless-run.ts";
import { getTenantStub } from "../../tenant-do.ts";
import { ApiError } from "../../types.ts";
import { tenantRoute } from "../routes.ts";
import { decodeOrBadRequest, readJson, webJson } from "../support.ts";

const idempotencyKey = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
);
const nonBlank = Schema.String.check(Schema.makeFilter((text) => !!text.trim()));
const object = Schema.Record(Schema.String, Schema.Unknown);
const textRunOutput = object.check(Schema.makeFilter((value) =>
  value.type === "object" && value.additionalProperties === true && Object.keys(value).length === 2));
const textRun = Schema.Struct({
  input: nonBlank,
  instructions: Schema.optionalKey(Schema.String),
  language: Schema.optionalKey(Schema.Unknown),
  outputSchema: Schema.optionalKey(textRunOutput),
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60_000 })),
  model: Schema.optionalKey(Schema.Trim.check(Schema.isNonEmpty())),
  images: Schema.optionalKey(Schema.Unknown),
});
const isObject = Schema.is(object);

export const statelessRunRoutes = Layer.mergeAll(
  tenantRoute("POST", "/v2/runs", async ({ request, env, auth }) => {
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
  }, "agent:run"),

  tenantRoute("POST", "/v2/runs/text", async ({ request, env, auth }) => {
    if (auth.tenantId !== env.BUILDER_CUTOVER_CREDIT_TENANT_ID) {
      throw new ApiError(404, "not_found", "Text runs are unavailable for this tenant");
    }
    const key = decodeOrBadRequest(
      idempotencyKey, request.headers.get("idempotency-key")?.toLowerCase(),
      "Text runs require a UUID v4 Idempotency-Key",
    );
    const { input, instructions, language, outputSchema, timeoutMs, model, images } = decodeOrBadRequest(
      textRun, await readJson(request).catch(() => null),
      "Text runs need text, a deadline of at most 60000 ms, and optionally JSON object output",
    );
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
        model,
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
  }, "agent:run"),

  tenantRoute("POST", "/v2/decisions", async ({ request, env, auth }) => {
    const body = await readJson<DecisionEndpointRequest>(request).catch(() => null);
    if (!isObject(body)) {
      throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
    }
    const out = await runDecisionClassifier(
      env,
      auth.tenantId,
      body,
      withDeadline(EGRESS_DEADLINES.decisionsMs, request.signal),
    );
    return webJson(out);
  }, "agent:run"),
);
