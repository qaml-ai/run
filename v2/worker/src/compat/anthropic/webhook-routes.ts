/**
 * `/anthropic/v1/_camelrun/webhooks`: registering Managed Agents webhook endpoints (a camelRun extension).
 *
 * Anthropic registers a workspace's Managed Agents endpoints in its Console only; it has no API for them. camelRun
 * has no Console page for them, so this API stands in. Its shapes are Anthropic's organization webhook endpoints API
 * (`client.beta.organization.webhooks` in `@anthropic-ai/sdk`: `id`, `url`, `name`, `description`, `enabled_events`,
 * `state`, `disabled_reason`, `created_at`, `updated_at`; `signing_secret` on create and regenerate only), with
 * Managed Agents event types in `enabled_events`, plus a `test` route and the latest delivery
 * (`camelrun_last_delivery`), both camelRun's.
 *
 * Endpoints are account configuration, so every route needs a full-access key (`*`), as `/v2/webhooks` does.
 */
import type { Context, Hono } from "hono";
import { sendCmaWebhookTest } from "../../webhooks.ts";
import { assertSafeWebhookUrl } from "../../lib/webhook-url.ts";
import { isMissingRpcMethod, type getTenantStub } from "../../tenant-rpc.ts";
import type { WebhookDelivery } from "../../tenant-do.ts";
import type { Env } from "../../types.ts";
import { CompatError, invalid, notFound } from "./errors.ts";
import { CMA_WEBHOOK_DESCRIPTION_MAX, CMA_WEBHOOK_NAME_MAX, type CmaWebhookEndpointView, type CmaWebhookPatch } from "./webhook-store.ts";
import { isCmaWebhookEventType } from "./webhook-events.ts";

type C = Context<{ Bindings: Env }>;
type Json = Record<string, unknown>;

interface WebhookCtx {
  env: Env;
  tenant: ReturnType<typeof getTenantStub>;
  auth: { tenantId: string };
}

interface Helpers {
  route: (scope: string, handler: (c: C, cma: WebhookCtx) => Promise<Response>) => (c: C) => Promise<Response>;
  /** The full-access scope (`*`). */
  ADMIN: string;
  readJson: (c: C) => Promise<Json>;
}

const ID_RE = /^whep_[0-9a-f]{24}$/;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function renderDelivery(d: WebhookDelivery | null): Json | null {
  if (!d) return null;
  return {
    at: iso(d.at), event_id: d.eventId, event_type: d.eventType, ok: d.ok, status: d.status, error: d.error,
    attempt: d.attempt, duration_ms: d.durationMs,
  };
}

export function renderCmaWebhookEndpoint(e: CmaWebhookEndpointView): Json {
  return {
    id: e.id,
    created_at: iso(e.createdAt),
    description: e.description,
    disabled_reason: e.disabledReason,
    enabled_events: e.enabledEvents,
    name: e.name,
    state: e.state,
    updated_at: iso(e.updatedAt),
    url: e.url,
    // camelRun extensions: the latest delivery attempt, and how many have failed in a row since one worked.
    camelrun_last_delivery: renderDelivery(e.lastDelivery),
    camelrun_consecutive_failures: e.consecutiveFailures,
  };
}

function unavailable(): CompatError {
  return new CompatError(503, "overloaded_error", "Managed Agents webhooks aren't available on this account yet. Try again later today.");
}

/** A TenantDO call that a TenantDO still on the release before this one does not have (deferred updates, up to 24 h). */
async function rpc<T>(method: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (isMissingRpcMethod(error, method)) throw unavailable();
    throw error;
  }
}

function rejectUnknown(body: Json, allowed: readonly string[]): void {
  for (const k of Object.keys(body)) {
    if (!allowed.includes(k)) throw invalid(`Failed to parse request body: unknown field "${k}"`);
  }
}

/** The SSRF guard (`assertSafeWebhookUrl`) and Anthropic's rule: HTTPS on port 443. */
function parseUrl(raw: unknown, env: Env): string {
  if (typeof raw !== "string" || !raw.trim()) throw invalid("url is required");
  let url: URL;
  try {
    url = assertSafeWebhookUrl(raw, env);
  } catch (error) {
    throw invalid(`url: ${error instanceof Error ? error.message : "invalid"}`);
  }
  if (url.protocol === "https:" && url.port !== "" && url.port !== "443") throw invalid("url: webhook endpoints must use HTTPS on port 443");
  return raw.trim();
}

function parseEvents(raw: unknown, required: boolean): string[] | undefined {
  if (raw === undefined || raw === null) {
    if (required) throw invalid("enabled_events is required: list at least one event type");
    return undefined;
  }
  if (!Array.isArray(raw)) throw invalid("enabled_events must be an array of event types");
  if (required && raw.length === 0) throw invalid("enabled_events must list at least one event type");
  raw.forEach((t, i) => {
    if (!isCmaWebhookEventType(t)) throw invalid(`enabled_events.${i}: unknown event type ${JSON.stringify(t).slice(0, 80)}`);
  });
  return [...new Set(raw as string[])];
}

function parseText(raw: unknown, field: string, max: number): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || raw.length > max) throw invalid(`${field} must be a string of at most ${max} characters`);
  return raw;
}

export async function regenerateCmaWebhookSecret(
  tenant: ReturnType<typeof getTenantStub>,
  rawId: string,
): Promise<{ signing_secret: string }> {
  const id = rawId.trim();
  if (!ID_RE.test(id)) throw notFound("Webhook endpoint", id);
  const secret = await rpc("regenerateCmaWebhookSecret", () => tenant.regenerateCmaWebhookSecret(id));
  if (secret === null) throw notFound("Webhook endpoint", id);
  return { signing_secret: secret };
}

export function registerCmaWebhookRoutes(app: Hono<{ Bindings: Env }>, h: Helpers): void {
  const { route, ADMIN } = h;
  const base = "/v1/_camelrun/webhooks";
  const eid = (c: C) => {
    const id = c.req.param("id") ?? "";
    if (!ID_RE.test(id)) throw notFound("Webhook endpoint", id);
    return id;
  };

  app.post(base, route(ADMIN, async (c, cma) => {
    const body = await h.readJson(c);
    rejectUnknown(body, ["url", "enabled_events", "name", "description"]);
    const input = {
      url: parseUrl(body.url, cma.env),
      enabledEvents: parseEvents(body.enabled_events, true)!,
      name: parseText(body.name, "name", CMA_WEBHOOK_NAME_MAX) ?? "",
      description: parseText(body.description, "description", CMA_WEBHOOK_DESCRIPTION_MAX) ?? "",
    };
    const created = await rpc("createCmaWebhookEndpoint", () => cma.tenant.createCmaWebhookEndpoint(input));
    return c.json({ ...renderCmaWebhookEndpoint(created.endpoint), signing_secret: created.signingSecret });
  }));

  app.get(base, route(ADMIN, async (c, cma) => {
    const order = c.req.query("order") ?? "desc";
    if (order !== "asc" && order !== "desc") throw invalid("order must be 'asc' or 'desc'");
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? 20 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid("limit must be 1..100");
    let all = await rpc("listCmaWebhookEndpoints", () => cma.tenant.listCmaWebhookEndpoints());
    if (order === "asc") all = all.reverse();
    const afterId = c.req.query("after_id");
    const beforeId = c.req.query("before_id");
    let start = 0;
    let end = all.length;
    if (afterId) start = all.findIndex((e) => e.id === afterId) + 1 || all.length;
    if (beforeId) end = Math.max(0, all.findIndex((e) => e.id === beforeId));
    let page = all.slice(start, end);
    const hasMore = page.length > limit;
    page = beforeId ? page.slice(-limit) : page.slice(0, limit);
    return c.json({
      data: page.map(renderCmaWebhookEndpoint),
      has_more: hasMore,
      first_id: page[0]?.id ?? null,
      last_id: page[page.length - 1]?.id ?? null,
    });
  }));

  app.get(`${base}/:id`, route(ADMIN, async (c, cma) => {
    const id = eid(c);
    const e = await rpc("getCmaWebhookEndpoint", () => cma.tenant.getCmaWebhookEndpoint(id));
    if (!e) throw notFound("Webhook endpoint", id);
    return c.json(renderCmaWebhookEndpoint(e));
  }));

  app.post(`${base}/:id`, route(ADMIN, async (c, cma) => {
    const id = eid(c);
    const body = await h.readJson(c);
    if ("signing_secret" in body) throw invalid("signing_secret can't be set: regenerate it with POST /v1/_camelrun/webhooks/{id}/regenerate_signing_secret");
    rejectUnknown(body, ["url", "enabled_events", "name", "description", "state"]);
    const patch: CmaWebhookPatch = {};
    if (body.url !== undefined && body.url !== null) patch.url = parseUrl(body.url, cma.env);
    const events = parseEvents(body.enabled_events, false);
    if (events) patch.enabledEvents = events;
    const name = parseText(body.name, "name", CMA_WEBHOOK_NAME_MAX);
    if (name !== undefined) patch.name = name;
    const description = parseText(body.description, "description", CMA_WEBHOOK_DESCRIPTION_MAX);
    if (description !== undefined) patch.description = description;
    if (body.state !== undefined && body.state !== null) {
      if (body.state !== "enabled" && body.state !== "disabled") throw invalid("state must be 'enabled' or 'disabled'");
      patch.state = body.state;
    }
    const e = await rpc("updateCmaWebhookEndpoint", () => cma.tenant.updateCmaWebhookEndpoint(id, patch));
    if (!e) throw notFound("Webhook endpoint", id);
    return c.json(renderCmaWebhookEndpoint(e));
  }));

  app.delete(`${base}/:id`, route(ADMIN, async (c, cma) => {
    const id = eid(c);
    const deleted = await rpc("deleteCmaWebhookEndpoint", () => cma.tenant.deleteCmaWebhookEndpoint(id));
    if (!deleted) throw notFound("Webhook endpoint", id);
    return c.json({ id, type: "webhook_endpoint_deleted" });
  }));

  app.post(`${base}/:id/regenerate_signing_secret`, route(ADMIN, async (c, cma) =>
    c.json(await regenerateCmaWebhookSecret(cma.tenant, c.req.param("id") ?? "")),
  ));

  app.post(`${base}/:id/test`, route(ADMIN, async (c, cma) => {
    const id = eid(c);
    const delivery = await rpc("getCmaWebhookTarget", () => sendCmaWebhookTest(cma.env, cma.auth.tenantId, id));
    if (!delivery) throw notFound("Webhook endpoint", id);
    return c.json({ delivery: renderDelivery(delivery) });
  }));
}
