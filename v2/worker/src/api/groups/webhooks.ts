import * as Layer from "effect/Layer";
import { assertTenantScope, authenticateRequest } from "../../auth.ts";
import { assertSafeWebhookUrl } from "../../lib/webhook-url.ts";
import { ApiError } from "../../types.ts";
import {
  createWebhookRecord,
  deleteWebhookRecord,
  listWebhookRecords,
  parseWebhookEvents,
  sendWebhookTest,
  updateWebhookRecord,
} from "../../webhooks.ts";
import { route } from "../routes.ts";
import { readJson, webJson } from "../support.ts";

export const webhooksRoutes = Layer.mergeAll(
  route("POST", "/v2/webhooks", async ({ request, env }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth);
    const body = await readJson<{
      url: string;
      events?: unknown;
      secret?: string;
    }>(request);
    assertSafeWebhookUrl(body.url, env);
    body.events = parseWebhookEvents(body.events);
    const created = await createWebhookRecord(env, auth.tenantId, body);
    return webJson(created, 201);
  }),
  route("GET", "/v2/webhooks", async ({ request, env }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth);
    const webhooks = await listWebhookRecords(env, auth.tenantId);
    return webJson({ webhooks });
  }),
  route("PATCH", "/v2/webhooks/:id", async ({ request, env, params }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth);
    const body = await readJson(request).catch(() => null);
    return webJson(await updateWebhookRecord(env, auth.tenantId, params.id, body));
  }),
  route("POST", "/v2/webhooks/:id/test", async ({ request, env, params }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth);
    const delivery = await sendWebhookTest(env, auth.tenantId, params.id);
    return webJson({ delivery });
  }),
  route("DELETE", "/v2/webhooks/:id", async ({ request, env, params }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth);
    const deleted = await deleteWebhookRecord(env, auth.tenantId, params.id);
    if (!deleted) {
      throw new ApiError(404, "not_found", "Webhook not found");
    }
    return webJson({ deleted: true });
  }),
);
