import * as Layer from "effect/Layer";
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
import { tenantRoute } from "../routes.ts";
import { readJson, webJson } from "../support.ts";

export const webhooksRoutes = Layer.mergeAll(
  tenantRoute("POST", "/v2/webhooks", async ({ request, env, auth }) => {
    const body = await readJson<{
      url: string;
      events?: unknown;
      secret?: string;
    }>(request);
    assertSafeWebhookUrl(body.url, env);
    body.events = parseWebhookEvents(body.events);
    return webJson(await createWebhookRecord(env, auth.tenantId, body), 201);
  }),
  tenantRoute("GET", "/v2/webhooks", async ({ env, auth }) =>
    webJson({ webhooks: await listWebhookRecords(env, auth.tenantId) })),
  tenantRoute("PATCH", "/v2/webhooks/:id", async ({ request, env, params, auth }) => {
    const body = await readJson(request).catch(() => null);
    return webJson(await updateWebhookRecord(env, auth.tenantId, params.id, body));
  }),
  tenantRoute("POST", "/v2/webhooks/:id/test", async ({ env, params, auth }) =>
    webJson({ delivery: await sendWebhookTest(env, auth.tenantId, params.id) })),
  tenantRoute("DELETE", "/v2/webhooks/:id", async ({ env, params, auth }) => {
    if (!await deleteWebhookRecord(env, auth.tenantId, params.id)) {
      throw new ApiError(404, "not_found", "Webhook not found");
    }
    return webJson({ deleted: true });
  }),
);
